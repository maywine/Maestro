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
	CodexStatus   *codexStatus
	Entries       []entry
	Status, Error string
}

func (sv *server) readCodexStatus(ctx context.Context, id string) error {
	s, err := load(sv.j, id)
	if err != nil || s.CodexStatus != nil || s.Agent != "codex" || s.Native == "" || active(s.State) {
		return err
	}
	p := params{ID: id, Project: s.Project, Agent: s.Agent, Native: s.Native}
	data, err := sv.inspect(ctx, job{params: p, Mode: "codexStatus"})
	if err != nil {
		return err
	}
	var h snapshot
	if err = json.Unmarshal(data, &h); err != nil {
		return err
	}
	return sv.change(id, func(tx *sql.Tx, current *session) error {
		if current.CodexStatus == nil && current.Turn == s.Turn && !active(current.State) {
			current.CodexStatus = h.CodexStatus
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
		s := session{ID: id, Project: p.Project, Agent: p.Agent, Native: p.Native, State: "idle", Imported: true, CodexStatus: h.CodexStatus}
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
	var lost []session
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
		}
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	for _, s := range lost {
		err = sv.change(s.ID, func(tx *sql.Tx, current *session) error {
			current.State = "recovering"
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
func (sv *server) reconcile(s session) {
	var h snapshot
	var err error
	if s.Native != "" {
		p := params{ID: s.ID, Project: s.Project, Native: s.Native, Agent: s.Agent}
		var data json.RawMessage
		data, err = sv.inspect(context.Background(), job{params: p, Mode: "recover", NativeTurn: s.NativeTurn})
		if err == nil {
			err = json.Unmarshal(data, &h)
		}
	}
	reason := "CLI 连接已中断。请检查原终端的执行情况，再决定是否继续。"
	if err != nil {
		reason += "\n" + err.Error()
	}
	err = sv.change(s.ID, func(tx *sql.Tx, current *session) error {
		current.State = "unknown"
		current.Outcome = "unknown"
		if s.Agent == "codex" && s.NativeTurn != "" {
			for _, e := range h.Entries {
				e.Key = s.Turn + "/" + e.Key
				if err := add(tx, current, e); err != nil {
					return err
				}
			}
			if h.Status == "completed" || h.Status == "failed" || h.Status == "interrupted" {
				current.State = "idle"
				current.Outcome = h.Status
				reason = map[string]string{"completed": "已从原生记录确认本轮完成。", "failed": "原生记录显示本轮失败。", "interrupted": "原生记录显示本轮已停止。"}[h.Status] + h.Error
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
