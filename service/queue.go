package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
)

type queuedMessage struct {
	ID     string `json:"id"`
	Text   string `json:"text"`
	Images int    `json:"images"`
}

func queued(tx *sql.Tx, id string) ([]queuedMessage, error) {
	rows, err := tx.Query("SELECT operation,preview,images FROM queued_messages WHERE id=? ORDER BY rowid", id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var items []queuedMessage
	for rows.Next() {
		var item queuedMessage
		if err := rows.Scan(&item.ID, &item.Text, &item.Images); err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

func queuePreview(text string) string {
	characters := []rune(text)
	if len(characters) > 200 {
		return string(characters[:200]) + "…"
	}
	return text
}

func readQueued(db queryer, id, key string) (params, error) {
	var item params
	var payload []byte
	err := db.QueryRow("SELECT payload FROM queued_messages WHERE id=? AND operation=?", id, key).Scan(&payload)
	if errors.Is(err, sql.ErrNoRows) {
		return item, errors.New("此消息已开始或已撤回")
	}
	if err == nil {
		err = json.Unmarshal(payload, &item)
	}
	return item, err
}

func dispatchSessionMessage(tx *sql.Tx, s *session, p params, t *task, method string) (job, control, error) {
	fields := strings.Fields(p.Message.Text)
	if method == "agyGoal" || (s.Agent == "agy" && len(fields) > 0 && fields[0] == "/goal") {
		return applyAgyGoal(tx, s, p, t)
	}
	next, err := startSessionMessage(tx, s, p, t)
	return next, control{}, err
}

func startSessionMessage(tx *sql.Tx, s *session, p params, t *task) (job, error) {
	if active(s.State) || t != nil {
		return job{}, errors.New("请等待本轮结束或先停止生成")
	}
	if (s.State == "unknown" || s.Imported) && !p.Confirmed {
		return job{}, errors.New("请先检查原任务并确认终端已结束本轮")
	}
	if strings.TrimSpace(p.Message.Text) == "" && (len(p.Message.Images) == 0 || string(p.Message.Images) == "[]") {
		return job{}, errors.New("缺少消息")
	}
	var count int
	if err := tx.QueryRow("SELECT count(*) FROM queued_messages WHERE id=?", s.ID).Scan(&count); err != nil {
		return job{}, err
	}
	action := parseGoalAction(p.Message.Text)
	resumeOnly := count > 0 && action == "start" && s.Agent == "codex" && s.QueueReason == "paused" && s.Native != "" && !s.GoalNeedsResume
	if count > 0 && (action == "" || action == "start" && !resumeOnly) {
		return job{}, errors.New("请先继续或撤回已排队的消息")
	}
	if s.GoalNeedsResume && action == "" && !strings.HasPrefix(strings.TrimSpace(p.Message.Text), "/") {
		return job{}, errors.New("请先使用 /goal resume 恢复目标，或使用 /goal pause 暂停目标后发送消息")
	}
	if s.State == "unknown" && p.Confirmed {
		acknowledgeAgyGoal(s)
		if action == "clear" && s.GoalCheckpoint != nil {
			s.GoalCheckpoint.Checked = true
		}
	}
	next, err := prepareTurn(tx, s, p, false)
	next.GoalResumeOnly = resumeOnly
	return next, err
}

func prepareTurn(tx *sql.Tx, s *session, p params, fromQueue bool) (job, error) {
	s.Project = p.Project
	s.GoalAction = parseGoalAction(p.Message.Text)
	s.QueueReason = ""
	if s.GoalNeedsResume && (s.GoalAction == "resume" || s.GoalCheckpoint != nil) {
		if err := s.retainGoalCheckpoint(tx); err != nil {
			return job{}, err
		}
	} else if !s.hasRetainedGoalHistory() {
		s.GoalCheckpoint = nil
	}
	s.Turn = p.Operation
	s.NativeTurn = ""
	s.Compacting = s.Agent == "codex" && strings.TrimSpace(p.Message.Text) == "/compact"
	s.State = "connecting"
	s.Requests = nil
	if !s.GoalAction.manages() {
		s.Outcome = ""
		s.QueuePaused = false
	}
	if !fromQueue {
		if err := recordUserMessage(tx, s, p.Message); err != nil {
			return job{}, err
		}
	}
	if p.Preference != nil {
		s.Model, s.Effort = p.Preference.Model, p.Preference.Effort
	}
	next := job{params: p, FromQueue: fromQueue, GoalAction: s.GoalAction, GoalNeedsResume: s.GoalNeedsResume, Mode: "send", ServiceTier: s.ServiceTier, Inspect: s.Imported, CodexStatus: s.CodexStatus, AgyStatus: s.AgyStatus, Model: s.Model, Effort: s.Effort}
	if s.hasRetainedGoalHistory() {
		next.GoalCheckpoint = s.GoalCheckpoint
	}
	next.Native, next.Turn = s.goalNativeID(), s.Turn
	return next, nil
}

func recordUserMessage(tx *sql.Tx, s *session, m message) error {
	return add(tx, s, entry{Key: s.Turn + "/user", Kind: "user", Body: m.Text, Images: m.Images})
}

func acceptQueuedMessage(tx *sql.Tx, s *session, j job) error {
	result, err := tx.Exec("DELETE FROM queued_messages WHERE id=? AND operation=?", s.ID, j.Operation)
	if err != nil {
		return err
	}
	count, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if count != 1 || s.Turn != j.Turn {
		return errors.New("当前轮次的队首消息已变化")
	}
	return recordUserMessage(tx, s, j.Message)
}

func (sv *server) launch(next job) {
	ctx, cancel := context.WithCancel(context.Background())
	t := &task{finished: make(chan struct{}), input: make(chan control, 32), cancel: cancel, steers: make(map[string]pendingSteer)}
	if next.FromQueue {
		t.queueKey = next.Operation
	}
	sv.tasks[next.ID] = t
	go sv.run(ctx, t, next)
}

func (sv *server) drainLocked(id string) error {
	if sv.tasks[id] != nil {
		return nil
	}
	var next job
	err := sv.j.transact(func(tx *sql.Tx) error {
		s, err := load(tx, id)
		if err != nil {
			return err
		}
		if s.State != "idle" || s.QueuePaused || s.GoalNeedsResume {
			return nil
		}
		var data []byte
		err = tx.QueryRow("SELECT payload FROM queued_messages WHERE id=? ORDER BY rowid LIMIT 1", id).Scan(&data)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		var p params
		if err = json.Unmarshal(data, &p); err != nil {
			return err
		}
		next, err = prepareTurn(tx, &s, p, true)
		if err != nil {
			return err
		}
		if err = recordState(tx, &s); err != nil {
			return err
		}
		return save(tx, &s)
	})
	if err == nil && next.Mode == "send" {
		sv.launch(next)
	}
	return err
}

func (sv *server) resumeQueues() error {
	sv.mu.Lock()
	defer sv.mu.Unlock()
	rows, err := sv.j.Query("SELECT DISTINCT id FROM queued_messages")
	if err != nil {
		return err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		ids = append(ids, id)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	for _, id := range ids {
		if err := sv.drainLocked(id); err != nil {
			return err
		}
	}
	return nil
}
