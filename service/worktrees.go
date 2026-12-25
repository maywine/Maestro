package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
)

type treeRequest struct {
	Nodes               string `json:"nodes,omitempty"`
	Parent              bool   `json:"parent,omitempty"`
	Environment         string `json:"environment,omitempty"`
	History             bool   `json:"history,omitempty"`
	BaselineTests       string `json:"baselineTests,omitempty"`
	ExpectedFingerprint string `json:"expectedFingerprint,omitempty"`

	TestPath string        `json:"testPath,omitempty"`
	Replay   replaySource  `json:"replay,omitzero"`
	GitLab   gitLabVersion `json:"gitlab,omitzero"`
	Scope    string        `json:"scope,omitempty"`
	Base     string        `json:"base"`
	Head     string        `json:"head,omitempty"`
	BaseHead string        `json:"baseHead,omitempty"`
}

func (sv *server) treeRequest(ctx context.Context, method string, p params) (any, error) {
	if p.Tree == nil || !filepath.IsAbs(p.Project.Cwd) {
		return nil, errors.New("工作树信息不完整")
	}
	if method == "treeInspect" {
		return sv.inspect(ctx, job{params: p, Mode: method})
	}
	if !p.Confirmed {
		return nil, errors.New("请先检查并确认清理工作树")
	}
	sv.mu.Lock()
	defer sv.mu.Unlock()
	rows, err := sv.j.Query(`SELECT DISTINCT json_extract(CAST(meta AS TEXT),'$.project.cwd') FROM sessions s
   WHERE json_extract(CAST(meta AS TEXT),'$.state')!='idle' OR EXISTS(SELECT 1 FROM queued_messages q WHERE q.id=s.id)
   UNION SELECT cwd FROM routines WHERE minutes>0
   UNION SELECT json_extract(CAST(data AS TEXT),'$.tree.cwd') FROM fix_runs
   WHERE phase NOT IN ('passed','closed') AND json_extract(CAST(data AS TEXT),'$.tree.cwd') IS NOT NULL`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	next := job{params: p, Mode: method}
	for rows.Next() {
		var cwd string
		if err = rows.Scan(&cwd); err != nil {
			return nil, err
		}
		next.BusyDirectories = append(next.BusyDirectories, cwd)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	result, err := sv.inspect(ctx, next)
	if err != nil {
		return nil, err
	}
	var tree struct{ Missing bool }
	if err = json.Unmarshal(result, &tree); err != nil {
		return nil, err
	}
	if tree.Missing {
		err = sv.j.transact(func(tx *sql.Tx) error {
			if _, err := tx.Exec(`UPDATE session_directory SET tree=json_set(tree,'$.status','cleaned')
			WHERE json_extract(tree,'$.id')=? AND json_extract(project,'$.cwd')=?`, p.ID, p.Project.Cwd); err != nil {
				return err
			}
			_, err := tx.Exec(`UPDATE fix_deliveries SET state='cleaned' WHERE tree_id=? AND check_id IN (
    SELECT i.id FROM fix_integrations i JOIN fix_batches b ON b.id=i.batch WHERE b.cwd=?)`, p.ID, p.Project.Cwd)
			return err
		})
	}
	return result, err
}
