package main

import (
	"database/sql"
	"errors"
	"strings"
)

type agyGoal struct {
	Objective string `json:"objective"`
	Status    string `json:"status"`
	Turn      string `json:"turn"`
}

func (g *agyGoal) summary() string {
	if g == nil {
		return "此会话没有 Maestro 保存的 Antigravity 目标。"
	}
	label := map[string]string{"starting": "启动中", "resuming": "恢复中", "running": "执行中", "pausing": "正在暂停", "paused": "已暂停", "complete": "已完成", "clearing": "正在清除", "unknown": "执行情况待核对"}[g.Status]
	return "目标" + label + " · " + g.Objective
}

func applyAgyGoal(tx *sql.Tx, s *session, p params, t *task) (job, control, error) {
	text := strings.TrimSpace(p.Message.Text)
	parts := strings.Fields(text)
	if s.Agent != "agy" || len(parts) == 0 || parts[0] != "/goal" || (len(p.Message.Images) > 0 && string(p.Message.Images) != "[]" && string(p.Message.Images) != "null") {
		return job{}, control{}, errors.New("请在 Antigravity 会话中单独使用 /goal")
	}
	arg := strings.TrimSpace(strings.TrimPrefix(text, "/goal"))
	editing := len(parts) > 1 && parts[1] == "edit"
	g := s.AgyGoal
	var cmd control
	note := ""
	switch {
	case arg == "" || arg == "status":
		note = g.summary()
	case g == nil && (arg == "pause" || arg == "clear" || arg == "resume" || editing):
		note = g.summary()
	case arg == "pause" || arg == "clear":
		if g.Status == "unknown" || s.State == "recovering" {
			return job{}, control{}, errors.New("请先核对远端的目标执行情况")
		}
		if t != nil && g.Turn == s.Turn {
			if arg == "clear" {
				g.Status = "clearing"
			} else if g.Status != "clearing" {
				g.Status = "pausing"
			}
			if s.State != "stopping" {
				cmd = stopSession(s)
			}
			note = "正在停止 Antigravity 目标。"
		} else if arg == "clear" {
			s.AgyGoal = nil
			s.QueueReason = "cleared"
			note = "目标已清除。"
		} else {
			note = g.summary()
		}
	case editing:
		objective := strings.TrimSpace(strings.TrimPrefix(arg, "edit"))
		if objective == "" {
			return job{}, control{}, errors.New("用法为 /goal edit 新目标")
		}
		if g.Status != "paused" && g.Status != "complete" {
			return job{}, control{}, errors.New("请先暂停目标并核对执行情况，再修改目标")
		}
		g.Objective, g.Status = objective, "paused"
		s.QueueReason = "paused"
		note = g.summary()
	default:
		objective := arg
		if arg == "resume" {
			if g.Status == "unknown" {
				return job{}, control{}, errors.New("请先核对远端的目标执行情况")
			}
			objective = g.Objective
		} else if g != nil {
			return job{}, control{}, errors.New("此会话已有目标。使用 /goal edit 修改，或先执行 /goal clear。")
		}
		next, err := startSessionMessage(tx, s, p, t)
		if err != nil {
			return job{}, control{}, err
		}
		status := "starting"
		if g != nil {
			status = "resuming"
		}
		s.AgyGoal = &agyGoal{Objective: objective, Status: status, Turn: s.Turn}
		next.Message.Text = "/goal " + objective
		return next, control{}, nil
	}
	if err := add(tx, s, entry{Key: p.Operation + "/user", Kind: "user", Body: text}); err != nil {
		return job{}, control{}, err
	}
	return job{}, cmd, add(tx, s, entry{Key: p.Operation + "/goal", Kind: "notice", Body: note})
}

func acknowledgeAgyGoal(s *session) {
	if s.AgyGoal != nil && s.AgyGoal.Status == "unknown" {
		s.AgyGoal.Status = "paused"
	}
}

func finishAgyGoal(s *session, turn string) {
	g := s.AgyGoal
	if g == nil || g.Turn != turn {
		return
	}
	switch {
	case s.State == "recovering" || s.State == "unknown":
		g.Status = "unknown"
	case g.Status == "starting" && s.Outcome == "failed":
		s.AgyGoal = nil
	case g.Status == "clearing" && (s.Outcome == "completed" || s.Outcome == "interrupted"):
		s.QueueReason = "cleared"
		s.AgyGoal = nil
	case g.Status == "pausing":
		g.Status = "paused"
	case s.Outcome == "completed":
		g.Status = "complete"
	default:
		g.Status = "paused"
	}
}
