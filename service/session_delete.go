package main

import (
	"database/sql"
	"errors"
	"path/filepath"
)

var errDeletedSession = errors.New("此 Maestro 会话已从开发机删除")

type deletedSession struct {
	ID     string `json:"id"`
	Agent  string `json:"agent"`
	Cwd    string `json:"cwd"`
	Native string `json:"nativeId,omitempty"`
}

func (sv *server) deleteSession(p params) error {
	if p.ID == "" || !filepath.IsAbs(p.Project.Cwd) || (p.Agent != "codex" && p.Agent != "agy") {
		return errors.New("请选择要删除的开发机会话")
	}
	sv.mu.Lock()
	defer sv.mu.Unlock()
	return sv.j.transact(func(tx *sql.Tx) error {
		id := p.ID
		s, err := load(tx, id)
		if errors.Is(err, errDeletedSession) {
			return nil
		}
		if errors.Is(err, sql.ErrNoRows) && p.Native != "" {
			matched, lookupErr := nativeSession(tx, p)
			if lookupErr == nil {
				id = matched
				s, err = load(tx, id)
			} else if !errors.Is(lookupErr, sql.ErrNoRows) && !errors.Is(lookupErr, errDeletedSession) {
				return lookupErr
			}
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err == nil {
			if s.Project.Cwd != p.Project.Cwd || s.Agent != p.Agent {
				return errors.New("会话所属目录或 Agent 已变化")
			}
			if locked, err := activeFix(tx, s); err != nil {
				return err
			} else if locked {
				return errors.New("请先结束缺陷修复任务")
			}
			if sv.tasks[id] != nil || active(s.State) {
				return errors.New("请先结束当前轮次，再删除开发机会话")
			}
			if s.State != "idle" || s.GoalNeedsResume || s.unboundGoal() != "" {
				return errors.New("请先核对远端任务并暂停或清除待恢复的目标")
			}
			var queued bool
			if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM queued_messages WHERE id=?)", id).Scan(&queued); err != nil {
				return err
			}
			if queued {
				return errors.New("请先等待队列完成或撤回消息")
			}
			p.Native = s.Native
		}
		for _, target := range []string{id, p.ID} {
			if _, err := tx.Exec("INSERT OR IGNORE INTO deleted_sessions(id,agent,cwd,native,revision) SELECT ?,?,?,?,revision+1 FROM directory_version WHERE id=1", target, p.Agent, p.Project.Cwd, p.Native); err != nil {
				return err
			}
		}
		for _, query := range []string{
			"DELETE FROM steer_results WHERE operation IN (SELECT id FROM operations WHERE session=?)",
			"DELETE FROM operations WHERE session=?",
			"DELETE FROM cause_findings WHERE analysis=?",
			"DELETE FROM cause_analyses WHERE session=?",
			"DELETE FROM events WHERE id=?",
			"DELETE FROM routine_runs WHERE session=?",
			"DELETE FROM session_directory WHERE id=?",
			"DELETE FROM sessions WHERE id=?",
		} {
			if _, err := tx.Exec(query, id); err != nil {
				return err
			}
		}
		return nil
	})
}
