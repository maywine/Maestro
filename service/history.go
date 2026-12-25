package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
)

func nativeSession(q queryer, p params) (string, error) {
	if p.ID != "" {
		var deleted bool
		err := q.QueryRow("SELECT EXISTS(SELECT 1 FROM deleted_sessions WHERE id=? OR (agent=? AND cwd=? AND native=?))", p.ID, p.Agent, p.Project.Cwd, p.Native).Scan(&deleted)
		if err != nil {
			return "", err
		}
		if deleted {
			return "", errDeletedSession
		}
	}
	var id string
	err := q.QueryRow("SELECT id FROM sessions WHERE agent=? AND native=?", p.Agent, p.Native).Scan(&id)
	if err != nil {
		return "", err
	}
	s, err := load(q, id)
	if err == nil && s.Project.Cwd != p.Project.Cwd {
		err = errors.New("原生会话属于另一项目")
	}
	return id, err
}

type snapshot struct {
	MissingThread             string
	ClearedWithMissingAnchor  bool
	CodexStatus               *codexStatus
	AgyStatus                 *agentStatus
	Entries                   []entry
	Status, Error, GoalStatus string
	Active                    bool
}

func (sv *server) commandCatalog(ctx context.Context, p params) (json.RawMessage, error) {
	if p.Agent == "codex" {
		return sv.inspect(ctx, job{params: p, Mode: "commands"})
	}
	if p.Agent != "agy" || p.ID == "" {
		return nil, errors.New("缺少有效的会话或 Agent")
	}
	s, err := load(sv.j, p.ID)
	fresh := errors.Is(err, sql.ErrNoRows)
	if fresh {
		s = session{ID: p.ID, Project: p.Project, Agent: p.Agent, Native: p.Native, State: "idle", Imported: p.Native != ""}
	} else if err != nil {
		return nil, err
	}
	if s.Agent != p.Agent || s.Project.Cwd != p.Project.Cwd {
		return nil, errors.New("会话所属项目不同")
	}
	if active(s.State) {
		return nil, errors.New("请在当前轮次结束后读取 agy 命令")
	}
	p.Native = s.Native
	data, err := sv.inspect(ctx, job{params: p, Mode: "commands"})
	if err != nil {
		return nil, err
	}
	var result struct {
		Native string `json:"nativeId"`
	}
	if err = json.Unmarshal(data, &result); err != nil {
		return nil, err
	}
	if result.Native == "" || (s.Native != "" && s.Native != result.Native) {
		return nil, errors.New("原生会话 ID 不匹配")
	}
	if fresh || s.Native == "" {
		err = sv.j.transact(func(tx *sql.Tx) error {
			current, err := load(tx, s.ID)
			if fresh && errors.Is(err, sql.ErrNoRows) {
				current = s
			} else if err != nil {
				return err
			} else if current.Agent != s.Agent || current.Project.Cwd != s.Project.Cwd || current.Native != "" ||
				current.Turn != s.Turn || current.State != s.State || current.Seq != s.Seq {
				return errors.New("会话已变化，请重新读取 agy 命令。")
			}
			current.Native = result.Native
			return save(tx, &current)
		})
	}
	return data, err
}

func (sv *server) readAgentStatus(ctx context.Context, id, agent string) error {
	needsStatus := func(s session) bool {
		if s.Agent != agent || s.Native == "" || active(s.State) {
			return false
		}
		if agent == "agy" {
			return s.AgyStatus == nil
		}
		return s.CodexStatus == nil
	}
	s, err := load(sv.j, id)
	if err != nil || !needsStatus(s) {
		return err
	}
	p := params{ID: id, Project: s.Project, Agent: s.Agent, Native: s.Native}
	data, err := sv.inspect(ctx, job{params: p, Mode: agent + "Status"})
	if err != nil {
		return err
	}
	var h snapshot
	if err = json.Unmarshal(data, &h); err != nil {
		return err
	}
	return sv.change(id, func(tx *sql.Tx, current *session) error {
		if current.Turn == s.Turn && needsStatus(*current) {
			if agent == "agy" {
				current.AgyStatus = h.AgyStatus
			} else {
				current.CodexStatus = h.CodexStatus
			}
			return recordState(tx, current)
		}
		return nil
	})
}

func (sv *server) open(ctx context.Context, p params) (string, error) {
	if p.Native == "" {
		return "", errors.New("请选择原生会话")
	}
	id, err := nativeSession(sv.j, p)
	if !errors.Is(err, sql.ErrNoRows) {
		return id, err
	}
	data, err := sv.inspect(ctx, job{params: p, Mode: "read"})
	if err != nil {
		return "", err
	}
	var h snapshot
	if err = json.Unmarshal(data, &h); err != nil {
		return "", err
	}
	err = sv.j.transact(func(tx *sql.Tx) error {
		var err error
		id, err = nativeSession(tx, p)
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		id = rand.Text()
		s := session{ID: id, Project: p.Project, Agent: p.Agent, Native: p.Native, State: "idle", Imported: true, CodexStatus: h.CodexStatus, AgyStatus: h.AgyStatus}
		for _, e := range h.Entries {
			e.Key = "history/" + e.Key
			if err := add(tx, &s, e); err != nil {
				return err
			}
		}
		return save(tx, &s)
	})
	return id, err
}

func (sv *server) recoverTasks() error {
	rows, err := sv.j.Query("SELECT meta FROM sessions")
	if err != nil {
		return err
	}
	var lost, unconfirmed []session
	for rows.Next() {
		var data []byte
		var s session
		if err = rows.Scan(&data); err == nil {
			err = json.Unmarshal(data, &s)
		}
		if err != nil {
			rows.Close()
			return err
		}
		if active(s.State) {
			lost = append(lost, s)
		} else if !s.GoalNeedsResume && s.Native == "" && s.goalNativeID() != "" {
			s.GoalNeedsResume, s.QueuePaused = true, true
			if s.State == "idle" {
				s.Outcome = "goalNeedsResume"
			}
			unconfirmed = append(unconfirmed, s)
		}
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	for _, s := range unconfirmed {
		if err := sv.j.transact(func(tx *sql.Tx) error {
			if err := recordState(tx, &s); err != nil {
				return err
			}
			return save(tx, &s)
		}); err != nil {
			return err
		}
	}
	for _, s := range lost {
		err = sv.change(s.ID, func(tx *sql.Tx, current *session) error {
			current.State = "recovering"
			finishAgyGoal(current, s.Turn)
			for _, q := range current.Requests {
				if err := add(tx, current, entry{Kind: "notice", Body: "服务重启前的待处理请求：" + q.Title + "\n" + q.Details}); err != nil {
					return err
				}
			}
			current.Requests = nil
			return nil
		})
		if err != nil {
			return err
		}
		go sv.reconcile(s)
	}
	return nil
}
func lastRecordedNativeTurn(q queryer, id, turn string) (string, error) {
	var nativeTurn string
	err := q.QueryRow(`SELECT json_extract(json_extract(CAST(entry AS TEXT),'$.body'),'$.nativeTurn') FROM events
		WHERE id=? AND json_extract(CAST(entry AS TEXT),'$.key')=? AND json_extract(json_extract(CAST(entry AS TEXT),'$.body'),'$.nativeTurn') != ''
		ORDER BY seq DESC LIMIT 1`, id, turn+"/state").Scan(&nativeTurn)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return nativeTurn, err
}

func (sv *server) reconcile(s session) {
	var h snapshot
	var err error
	native := s.goalNativeID()
	checkpoint := s.GoalCheckpoint
	action := s.GoalAction
	if native != "" {
		p := params{ID: s.ID, Project: s.Project, Native: native, Agent: s.Agent}
		var data json.RawMessage
		if s.Agent == "codex" && s.GoalAction == "" {
			err = sv.j.QueryRow(`SELECT json_extract(CAST(entry AS TEXT),'$.body') FROM events
				WHERE id=? AND json_extract(CAST(entry AS TEXT),'$.key')=? LIMIT 1`, s.ID, s.Turn+"/user").Scan(&p.Message.Text)
			if errors.Is(err, sql.ErrNoRows) {
				err = nil
			}
		}
		if err == nil && action == "" && p.Message.Text == "" && s.Agent == "codex" && s.hasRetainedGoalHistory() {
			var awaitingDispatch bool
			err = sv.j.QueryRow("SELECT EXISTS(SELECT 1 FROM queued_messages WHERE id=? AND operation=?)", s.ID, s.Turn).Scan(&awaitingDispatch)
			if awaitingDispatch {
				action = "resume"
			}
		}
		if action == "" {
			action = parseGoalAction(p.Message.Text)
			if action == "" {
				checkpoint = nil
			}
		}
		if err == nil && s.Agent == "codex" && checkpoint == nil && s.NativeTurn == "" && action.executes() {
			s.NativeTurn, err = lastRecordedNativeTurn(sv.j, s.ID, s.Turn)
		}
		if err == nil {
			data, err = sv.inspect(context.Background(), job{params: p, Mode: "recover", GoalAction: action, NativeTurn: s.NativeTurn, GoalCheckpoint: checkpoint})
		}
		if err == nil {
			err = json.Unmarshal(data, &h)
		}
	}
	reason := "CLI 连接已中断。请检查原终端的执行情况，再决定是否继续。"
	if err != nil {
		reason += "\n" + err.Error()
	}
	err = sv.change(s.ID, func(tx *sql.Tx, current *session) error {
		if current.Turn != s.Turn || current.State != "recovering" {
			return nil
		}
		current.QueuePaused = true
		current.State = "unknown"
		current.Outcome = "unknown"
		if s.Agent == "codex" && native != "" && (action.executes() || (action == "edit" && checkpoint != nil)) {
			current.GoalNeedsResume = true
			if current.GoalCheckpoint != nil && !current.hasRetainedGoalHistory() {
				current.GoalCheckpoint.Owner = s.Turn
			}
		}
		if s.Agent == "codex" && s.hasRetainedGoalHistory() && action == "" && s.NativeTurn == "" {
			current.GoalNeedsResume = true
		}
		if s.Agent == "codex" && (s.NativeTurn != "" || checkpoint != nil) {
			owner := s.Turn
			if checkpoint != nil {
				owner = s.goalEntryTurn()
			}
			for _, e := range h.Entries {
				e.Key = owner + "/" + e.Key
				if err := add(tx, current, e); err != nil {
					return err
				}
			}
			if h.Status == "completed" || h.Status == "failed" || h.Status == "interrupted" {
				current.State = "idle"
				current.Outcome = h.Status
				if action == "" && s.NativeTurn != "" && current.hasRetainedGoalHistory() {
					current.GoalCheckpoint.advancePast(s.NativeTurn)
				}
				reason = map[string]string{"completed": "已从原生记录确认本轮完成。", "failed": "原生记录显示本轮失败。", "interrupted": "原生记录显示本轮已停止。"}[h.Status] + h.Error
			}
		}
		if h.GoalStatus != "" {
			current.State = "idle"
			current.applyGoalStatus(h.GoalStatus)
			if current.GoalNeedsResume && current.GoalCheckpoint == nil && s.NativeTurn != "" {
				current.GoalCheckpoint = &goalCheckpoint{Native: native, Turn: s.NativeTurn, Owner: s.Turn, LegacyKeys: true}
			}
			if current.Native == "" && h.GoalStatus != "cleared" && h.GoalStatus != "unknown" {
				current.Native = native
			}
			switch {
			case h.Active || h.GoalStatus == "unknown":
				current.State, current.Outcome = "unknown", "unknown"
				reason = "请先核对 Codex 原生目标和正在执行的轮次，再决定是否恢复。" + h.Error
			case h.GoalStatus == "active":
				reason = "连接已中断，原生目标仍为执行中。发送 /goal resume 继续执行，或发送 /goal pause 暂停目标。"
			case h.GoalStatus == "complete":
				if action.executes() {
					current.GoalCheckpoint = nil
				}
				reason = "已从 Codex 原生目标确认完成。"
			case h.GoalStatus == "cleared":
				if action.executes() || action == "clear" {
					current.GoalCheckpoint = nil
				}
				reason = "Codex 原生目标已清除。"
			default:
				reason = "Codex 目标已停止推进。发送 /goal status 查看状态，准备继续时发送 /goal resume。"
			}
		}
		if h.MissingThread != "" && h.MissingThread == current.unboundGoal() {
			reason = "Codex 未找到首次创建时的原生会话。请核对后标记空闲以解除关联。"
			if current.GoalCheckpoint.Checked {
				current.forgetGoal()
				current.State, current.Outcome = "idle", "checked"
				reason = "已核对原生会话不存在。已解除关联，可以继续聊天或重置上下文。"
			}
		}
		if h.ClearedWithMissingAnchor {
			reason = h.Error + " 核对后可发送 /goal clear 结束回放。"
			if current.GoalCheckpoint != nil && current.GoalCheckpoint.Checked {
				current.Native = native
				current.forgetGoal()
				current.State, current.Outcome = "idle", "interrupted"
				reason = "目标已清除。历史同步位置已失效，未回放的记录请在原生会话中查看。"
			}
		}

		if err := add(tx, current, entry{Kind: "notice", Body: reason}); err != nil {
			return err
		}
		return recordState(tx, current)
	})
	if err != nil {
		log.Fatalf("核对远端记录失败: %v", err)
	}
}
