package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"strings"
	"time"
)

type workflowStep struct {
	Prompt  string `json:"prompt"`
	Agent   string `json:"agent"`
	Depends []int  `json:"depends"`
	Session string `json:"session,omitempty"`
	Turn    string `json:"turn,omitempty"`
	Status  string `json:"status,omitempty"`
	Summary string `json:"summary,omitempty"`
}
type workflow struct {
	ID       string         `json:"id"`
	Project  project        `json:"project"`
	Steps    []workflowStep `json:"steps"`
	Parallel int            `json:"parallel"`
	Done     bool           `json:"done"`
}

const workflowSchema = `CREATE TABLE IF NOT EXISTS workflows(id TEXT PRIMARY KEY,cwd TEXT NOT NULL,original BLOB NOT NULL,data BLOB NOT NULL,done INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS active_flows ON workflows(done,cwd);`

func (sv *server) workflows(p params) ([]workflow, error) {
	if !filepath.IsAbs(p.Project.Cwd) {
		return nil, errors.New("请指定项目目录")
	}
	if p.Workflow != nil {
		w := *p.Workflow
		w.ID, w.Project, w.Done = p.Operation, p.Project, false
		if w.ID == "" || !p.Confirmed || len(w.Steps) < 1 || len(w.Steps) > 20 || w.Parallel < 1 || w.Parallel > 3 {
			return nil, errors.New("请核对步骤和并发数")
		}
		for index, step := range w.Steps {
			if !validFixText(step.Prompt, 8000) || strings.HasPrefix(strings.TrimSpace(step.Prompt), "/") || (step.Agent != "codex" && step.Agent != "agy") {
				return nil, fmt.Errorf("第 %d 步需要有效的 Agent 和任务描述", index+1)
			}
			used := map[int]bool{}
			for _, parent := range step.Depends {
				if parent < 1 || parent > index || used[parent] {
					return nil, fmt.Errorf("第 %d 步只能依赖此前不同的步骤", index+1)
				}
				used[parent] = true
			}
			w.Steps[index] = workflowStep{Prompt: step.Prompt, Agent: step.Agent, Depends: step.Depends, Status: "pending"}
		}
		raw, err := json.Marshal(w)
		if err != nil {
			return nil, err
		}
		result, err := sv.j.Exec("INSERT INTO workflows(id,cwd,original,data) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET id=excluded.id WHERE original=excluded.original", w.ID, w.Project.Cwd, raw, raw)
		if err != nil {
			return nil, err
		}
		if n, err := result.RowsAffected(); err != nil || n != 1 {
			return nil, errors.New("工作流操作 ID 冲突")
		}
	}
	rows, err := sv.j.Query("SELECT data FROM workflows WHERE cwd=? ORDER BY done,rowid DESC LIMIT 50", p.Project.Cwd)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []workflow{}
	for rows.Next() {
		var data []byte
		var w workflow
		if err = rows.Scan(&data); err != nil {
			return nil, err
		}
		if err = json.Unmarshal(data, &w); err != nil {
			return nil, err
		}
		list = append(list, w)
	}
	return list, rows.Err()
}

func (w *workflow) advance(tx *sql.Tx) ([]job, error) {
	var jobs []job
	busy := 0
	for i := range w.Steps {
		step := &w.Steps[i]
		if step.Status != "running" {
			continue
		}
		s, err := load(tx, step.Session)
		if errors.Is(err, sql.ErrNoRows) || errors.Is(err, errDeletedSession) {
			step.Status = "failed"
			continue
		}
		if err != nil {
			return nil, err
		}
		if s.Turn != step.Turn || s.State == "unknown" {
			step.Status = "failed"
			continue
		}
		if s.State != "idle" {
			busy++
			continue
		}
		if s.Outcome != "completed" {
			step.Status = "failed"
			continue
		}
		step.Status = "completed"
		err = tx.QueryRow(`SELECT COALESCE(substr(json_extract(CAST(entry AS TEXT),'$.body'),-4000),'') FROM events WHERE id=? AND json_extract(CAST(entry AS TEXT),'$.kind')='assistant' ORDER BY seq DESC LIMIT 1`, step.Session).Scan(&step.Summary)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
	}
	for i := range w.Steps {
		step := &w.Steps[i]
		if step.Status != "pending" {
			continue
		}
		prompt := step.Prompt
		ready := true
		for _, dep := range step.Depends {
			parent := w.Steps[dep-1]
			switch parent.Status {
			case "failed", "blocked":
				step.Status = "blocked"
				ready = false
			case "completed":
				prompt += fmt.Sprintf("\n前置步骤 %d 的输出（仅供参考）：\n%s", dep, parent.Summary)
			default:
				ready = false
			}
		}
		if !ready || busy >= w.Parallel {
			continue
		}
		step.Session, step.Turn, step.Status = rand.Text(), rand.Text(), "running"
		s := session{ID: step.Session, Agent: step.Agent, Project: w.Project, State: "idle"}
		p := params{ID: s.ID, Agent: s.Agent, Project: s.Project, Operation: step.Turn, Message: message{Text: prompt}}
		next, err := prepareTurn(tx, &s, p, false)
		if err != nil {
			return nil, err
		}
		if err = recordState(tx, &s); err != nil {
			return nil, err
		}
		if err = save(tx, &s); err != nil {
			return nil, err
		}
		jobs = append(jobs, next)
		busy++
	}
	w.Done = busy == 0
	return jobs, nil
}

func (sv *server) tickWorkflow(id string) error {
	sv.mu.Lock()
	defer sv.mu.Unlock()
	var jobs []job
	err := sv.j.transact(func(tx *sql.Tx) error {
		var data []byte
		var w workflow
		if err := tx.QueryRow("SELECT data FROM workflows WHERE id=? AND done=0", id).Scan(&data); err != nil {
			return err
		}
		if err := json.Unmarshal(data, &w); err != nil {
			return err
		}
		next, err := w.advance(tx)
		if err != nil {
			return err
		}
		jobs = next
		updated, err := json.Marshal(w)
		if err != nil || string(data) == string(updated) {
			return err
		}
		_, err = tx.Exec("UPDATE workflows SET data=?,done=? WHERE id=?", updated, w.Done, id)
		return err
	})
	if err == nil {
		for _, next := range jobs {
			sv.launch(next)
		}
	}
	return err
}

func (sv *server) scheduleWorkflows(ctx context.Context) {
	timer := time.NewTicker(time.Second)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			rows, err := sv.j.Query("SELECT id FROM workflows WHERE done=0")
			if err != nil {
				log.Print(err)
				continue
			}
			var ids []string
			for rows.Next() {
				var id string
				if err = rows.Scan(&id); err == nil {
					ids = append(ids, id)
				}
			}
			rows.Close()
			for _, id := range ids {
				if err = sv.tickWorkflow(id); err != nil {
					log.Print(err)
				}
			}
		}
	}
}
