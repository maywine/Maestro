package main

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
)

type activity struct {
	ID       string     `json:"id"`
	Agent    string     `json:"agent"`
	Title    string     `json:"title"`
	Cwd      string     `json:"cwd"`
	Root     string     `json:"root"`
	State    string     `json:"state"`
	Outcome  string     `json:"outcome"`
	Turn     string     `json:"turn"`
	Seq      int64      `json:"seq"`
	Fix      string     `json:"fix,omitempty"`
	Requests []question `json:"requests,omitempty"`
}

func (j *journal) activities(root string) ([]activity, error) {
	rows, err := j.Query(`SELECT d.title,json_extract(CAST(d.project AS TEXT),'$.cwd'),s.meta
 FROM sessions s JOIN session_directory d ON d.id=s.id
 WHERE ?='' OR json_extract(CAST(d.project AS TEXT),'$.cwd')=? ORDER BY s.rowid DESC`, root, root)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []activity{}
	for rows.Next() {
		var a activity
		var sRaw []byte
		var s session
		if err = rows.Scan(&a.Title, &a.Root, &sRaw); err != nil {
			return nil, err
		}
		if err = json.Unmarshal(sRaw, &s); err != nil {
			return nil, err
		}
		a.ID, a.Agent, a.Cwd, a.State, a.Outcome = s.ID, s.Agent, s.Project.Cwd, s.State, s.Outcome
		a.Turn, a.Seq, a.Fix = s.Turn, s.Seq, s.FixID
		if s.State == "waiting" {
			a.Requests = s.Requests
		}
		items = append(items, a)
	}
	return items, rows.Err()
}

func (sv *server) controlRequest(ctx context.Context, method string, p params) (any, error) {
	switch method {
	case "workflows":
		p.Workflow = nil
		return sv.workflows(p)
	case "run":
		if p.Workflow == nil {
			return nil, errors.New("缺少工作流")
		}
		return sv.workflows(p)
	case "list":
		return sv.j.activities(p.Project.Cwd)
	case "events":
		return sv.j.sync(p.ID, p.After)
	case "start":
		if !filepath.IsAbs(p.Project.Cwd) || strings.TrimSpace(p.Message.Text) == "" || p.Operation == "" {
			return nil, errors.New("请指定项目、任务和操作 ID")
		}
		if strings.TrimSpace(p.Project.Name) == "" {
			p.Project.Name = filepath.Base(p.Project.Cwd)
		}
		id := "task-" + p.Operation
		_, err := sv.dispatch(ctx, "send", params{ID: id, Operation: p.Operation, Project: p.Project, Agent: p.Agent, Message: message{Text: p.Message.Text}})
		return id, err
	case "answer", "stop", "send":
		s, err := load(sv.j, p.ID)
		if err != nil {
			return nil, err
		}
		if p.Turn == "" {
			return nil, errors.New("缺少轮次 ID")
		}
		return sv.dispatch(ctx, method, params{ID: p.ID, Project: s.Project, Agent: s.Agent, Turn: p.Turn, Operation: p.Operation, Key: p.Key, Answer: p.Answer, Message: message{Text: p.Message.Text}})
	}
	return nil, errors.New("未知控制方法")
}
