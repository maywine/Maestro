package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"time"
)

const capabilitySchema = `
CREATE TABLE IF NOT EXISTS verification_capabilities(
 cwd TEXT NOT NULL, head TEXT NOT NULL, data BLOB NOT NULL,
 PRIMARY KEY(cwd,head)
);
`

type projectCapability struct {
	Category string `json:"category"`
	Label    string `json:"label"`
	Source   string `json:"source"`
	Command  string `json:"command"`
}

type projectCapabilities struct {
	Head    string              `json:"head"`
	Scanned int64               `json:"scanned"`
	Items   []projectCapability `json:"items"`
	Tools   []string            `json:"tools"`
}

func (sv *server) capabilities(ctx context.Context, project project, head string, refresh bool) (projectCapabilities, error) {
	var info projectCapabilities
	if !filepath.IsAbs(project.Cwd) {
		return info, errors.New("项目目录无效。")
	}
	if head == "" {
		base, err := sv.batchBase(ctx, project)
		if err != nil {
			return info, err
		}
		head = base.Head
	}
	if !commitPattern.MatchString(head) {
		return info, errors.New("无法确认项目提交。")
	}
	if !refresh {
		var raw []byte
		err := sv.j.QueryRow("SELECT data FROM verification_capabilities WHERE cwd=? AND head=?", project.Cwd, head).Scan(&raw)
		if err == nil && json.Unmarshal(raw, &info) == nil && info.Head == head {
			return info, nil
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return info, err
		}
	}
	data, err := sv.inspect(ctx, job{Mode: "projectCapabilities", params: params{Project: project, Tree: &treeRequest{Head: head}}})
	if err != nil {
		return info, err
	}
	if json.Unmarshal(data, &info) != nil || info.Head != head || info.Items == nil || len(info.Items) > 80 {
		return info, errors.New("无法核对项目验证能力的版本。")
	}
	info.Scanned = time.Now().UnixMilli()
	raw, err := json.Marshal(info)
	if err != nil {
		return info, err
	}
	err = sv.j.transact(func(tx *sql.Tx) error {
		if _, err := tx.Exec("INSERT OR REPLACE INTO verification_capabilities(cwd,head,data) VALUES(?,?,?)", project.Cwd, head, raw); err != nil {
			return err
		}
		_, err := tx.Exec("DELETE FROM verification_capabilities WHERE rowid IN (SELECT rowid FROM verification_capabilities WHERE cwd=? ORDER BY rowid DESC LIMIT -1 OFFSET 20)", project.Cwd)
		return err
	})
	return info, err
}

func (f *fixRun) capabilityContext() string {
	if f.Capabilities == nil {
		return ""
	}
	data, _ := json.Marshal(f.Capabilities)
	return "当前提交的验证入口和依赖线索（只读提取，未授权执行）。先核实脚本参数、依赖和实际适用范围。不得将实机、部署或故障注入脚本当作本地命令。\n" + string(data) + "\n"
}
