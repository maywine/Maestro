package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

type goalAction string

func parseGoalAction(text string) goalAction {
	text = strings.TrimSpace(text)
	fields := strings.Fields(text)
	if len(fields) == 0 || fields[0] != "/goal" {
		return ""
	}
	arg := strings.TrimSpace(strings.TrimPrefix(text, "/goal"))
	switch arg {
	case "", "status":
		return "status"
	case "pause", "resume", "clear":
		return goalAction(arg)
	}
	if len(fields) > 1 && fields[1] == "edit" {
		return "edit"
	}
	return "start"
}

func (a goalAction) executes() bool {
	return a == "start" || a == "resume"
}

func (a goalAction) manages() bool {
	return a != "" && !a.executes()
}

type goalCheckpoint struct {
	Checked    bool   `json:"checked,omitempty"`
	Owner      string `json:"owner,omitempty"`
	LegacyKeys bool   `json:"legacyKeys,omitempty"`
	Native     string `json:"nativeId"`
	Turn       string `json:"turnId"`
	After      bool   `json:"after"`
}

func (c *goalCheckpoint) advancePast(turn string) {
	c.Turn, c.After, c.LegacyKeys, c.Checked = turn, true, false, false
}

func (s *session) hasRetainedGoalHistory() bool {
	return s.GoalCheckpoint != nil && s.GoalCheckpoint.Owner != ""
}

func (s *session) goalNativeID() string {
	if s.Native != "" || s.GoalCheckpoint == nil {
		return s.Native
	}
	if s.GoalNeedsResume || s.hasRetainedGoalHistory() || s.State != "idle" || s.Outcome == "checked" {
		return s.GoalCheckpoint.Native
	}
	return ""
}

func (s *session) unboundGoal() string {
	if s.Native != "" {
		return ""
	}
	return s.goalNativeID()
}

func (s *session) forgetGoal() {
	s.GoalNeedsResume = false
	s.GoalCheckpoint = nil
	s.QueuePaused = true
}

func (s *session) goalEntryTurn() string {
	if s.hasRetainedGoalHistory() {
		return s.GoalCheckpoint.Owner
	}
	return s.Turn
}

func (s *session) retainGoalCheckpoint(tx *sql.Tx) error {
	if s.GoalCheckpoint == nil {
		var state []byte
		err := tx.QueryRow(`SELECT json_extract(CAST(entry AS TEXT),'$.body') FROM events WHERE id=? AND seq>=? AND json_extract(CAST(entry AS TEXT),'$.kind')='state'
			AND json_extract(json_extract(CAST(entry AS TEXT),'$.body'),'$.nativeId')=?
			AND (json_extract(json_extract(CAST(entry AS TEXT),'$.body'),'$.goalCheckpoint.nativeId')=? OR json_extract(json_extract(CAST(entry AS TEXT),'$.body'),'$.nativeTurn')!='')
			ORDER BY seq DESC LIMIT 1`, s.ID, s.ContextStart, s.Native, s.Native).Scan(&state)
		switch {
		case err == nil:
			var prior session
			if err := json.Unmarshal(state, &prior); err != nil {
				return err
			}
			s.GoalCheckpoint = prior.GoalCheckpoint
			if s.GoalCheckpoint == nil {
				var prompt string
				err := tx.QueryRow(`SELECT json_extract(CAST(entry AS TEXT),'$.body') FROM events WHERE id=? AND json_extract(CAST(entry AS TEXT),'$.key')=? LIMIT 1`, s.ID, prior.Turn+"/user").Scan(&prompt)
				if err != nil && !errors.Is(err, sql.ErrNoRows) {
					return err
				}
				legacyGoal := parseGoalAction(prompt).executes()
				s.GoalCheckpoint = &goalCheckpoint{Native: s.Native, Turn: prior.NativeTurn, After: !legacyGoal, LegacyKeys: legacyGoal}
			}
			if s.GoalCheckpoint.Owner == "" {
				s.GoalCheckpoint.Owner = prior.Turn
			}
		case !errors.Is(err, sql.ErrNoRows):
			return err
		case s.Imported:
			var key string
			err := tx.QueryRow(`SELECT json_extract(CAST(entry AS TEXT),'$.key') FROM events WHERE id=? AND seq>=? AND json_extract(CAST(entry AS TEXT),'$.key') LIKE 'history/%' ORDER BY seq DESC LIMIT 1`, s.ID, s.ContextStart).Scan(&key)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			turn, _, _ := strings.Cut(strings.TrimPrefix(key, "history/"), "/")
			s.GoalCheckpoint = &goalCheckpoint{Native: s.Native, Turn: turn, After: true}
		default:
			return errors.New("无法定位上次同步的 Codex 轮次。请先核对原生历史，再暂停或清除目标")
		}
	}
	if s.GoalCheckpoint.Owner == "" {
		s.GoalCheckpoint.Owner = s.Turn
	}
	return nil
}

func (s *session) applyGoalStatus(status string) {
	s.QueueReason = ""
	switch status {
	case "active":
		s.GoalNeedsResume = true
		s.Outcome = "goalNeedsResume"
	case "complete":
		s.GoalNeedsResume = false
		s.Outcome = "completed"
	case "paused", "blocked", "budgetLimited", "usageLimited", "cleared":
		s.QueueReason = status
		s.GoalNeedsResume = false
		s.Outcome = "interrupted"
	default:
		s.Outcome = "interrupted"
	}
}

type turnResult struct {
	Note       string
	GoalStatus string
	Failed     bool
}

type goalObservation struct {
	Note          string
	MissingThread string
}

func (sv *server) readGoal(ctx context.Context, s session, p params) (goalObservation, error) {
	if len(p.Message.Images) != 0 && string(p.Message.Images) != "[]" && string(p.Message.Images) != "null" {
		return goalObservation{}, errors.New("请先移除图片，再使用会话命令")
	}
	p.Native = s.goalNativeID()
	if p.Native == "" {
		return goalObservation{Note: "此会话没有目标。"}, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	data, err := sv.inspect(ctx, job{params: p, Mode: "goalStatus"})
	if err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return goalObservation{Note: "查询目标状态超时，请稍后重试。"}, nil
		}
		return goalObservation{Note: "查询目标状态失败。" + err.Error()}, nil
	}
	var result goalObservation
	if err := json.Unmarshal(data, &result); err != nil {
		return result, err
	}
	if result.Note == "" {
		return result, errors.New("Codex 未返回目标状态")
	}
	return result, nil
}

func (s *session) finishTurn(result turnResult, native string) entry {
	if s.GoalAction == "" {
		s.Outcome = "completed"
		if result.Note == "已停止。" {
			s.Outcome = "interrupted"
		}
	} else if s.GoalAction != "status" {
		s.applyGoalStatus(result.GoalStatus)
		if s.Agent == "codex" && result.GoalStatus != "" && result.GoalStatus != "unknown" {
			if s.Native == "" && result.GoalStatus != "cleared" {
				s.Native = native
			}
			if result.GoalStatus == "cleared" || (s.GoalAction.executes() && result.GoalStatus == "complete") {
				s.GoalCheckpoint = nil
			} else if s.GoalCheckpoint != nil && !s.hasRetainedGoalHistory() {
				s.GoalCheckpoint.Owner = s.Turn
			}
		}
		if result.GoalStatus != "complete" {
			s.QueuePaused = true
		}
	}
	if result.Failed {
		s.Outcome = "failed"
		return entry{Kind: "error", Body: result.Note}
	}
	if result.Note != "" {
		return entry{Kind: "notice", Body: result.Note}
	}
	return entry{}
}
