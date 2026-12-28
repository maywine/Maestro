package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"slices"
	"time"

	"github.com/google/uuid"
)

const integrationSchema = `
CREATE TABLE IF NOT EXISTS fix_integrations(
 id TEXT PRIMARY KEY,batch TEXT NOT NULL,state TEXT NOT NULL,automatic INTEGER NOT NULL,
 sources BLOB NOT NULL,started INTEGER NOT NULL,ended INTEGER NOT NULL DEFAULT 0,result BLOB
);
CREATE INDEX IF NOT EXISTS integration_history ON fix_integrations(batch,started);
CREATE UNIQUE INDEX IF NOT EXISTS integration_active ON fix_integrations(batch) WHERE state='running';
`

type integrationSource struct {
	ID          string `json:"id"`
	Scope       string `json:"scope"`
	Fingerprint string `json:"fingerprint"`
}

type integrationResult struct {
	State       string   `json:"state"`
	Detail      string   `json:"detail,omitempty"`
	Source      string   `json:"source,omitempty"`
	Conflicts   []string `json:"conflicts,omitempty"`
	Count       int      `json:"count,omitempty"`
	ExitCode    *int     `json:"exitCode,omitempty"`
	Output      string   `json:"output,omitempty"`
	Fingerprint string   `json:"fingerprint,omitempty"`
}

type integrationCheck struct {
	Delivery *deliveryInfo `json:"delivery,omitempty"`
	integrationResult
	ID        string   `json:"id"`
	Automatic bool     `json:"automatic"`
	Sources   []string `json:"sources"`
	Started   int64    `json:"started"`
	Ended     int64    `json:"ended,omitempty"`
}

func scheduleIntegration(tx *sql.Tx, batch string, ids []string, deliver bool) error {
	sources, err := json.Marshal(ids)
	if err != nil {
		return err
	}
	id := uuid.NewString()
	_, err = tx.Exec("INSERT INTO fix_integrations(id,batch,state,automatic,sources,started) VALUES(?,?,'waiting',1,?,?)", id, batch, sources, time.Now().UnixMilli())
	if err == nil && deliver {
		_, err = reserveDelivery(tx, id, "waiting")
	}
	return err
}

func integrationHistory(tx *sql.Tx, batch string) ([]integrationCheck, error) {
	rows, err := tx.Query(`SELECT id,state,automatic,sources,started,ended,result FROM fix_integrations WHERE batch=?
 ORDER BY state='running' DESC,state='waiting' DESC,started DESC,rowid DESC LIMIT 10`, batch)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	history := []integrationCheck{}
	for rows.Next() {
		var check integrationCheck
		var sources, result []byte
		if err := rows.Scan(&check.ID, &check.State, &check.Automatic, &sources, &check.Started, &check.Ended, &result); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(sources, &check.Sources); err != nil {
			return nil, err
		}
		if result != nil {
			if err := json.Unmarshal(result, &check.integrationResult); err != nil {
				return nil, err
			}
		}
		history = append(history, check)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range history {
		history[i].Delivery, err = readDelivery(tx, history[i].ID)
		if err != nil {
			return nil, err
		}
	}
	return history, nil
}

func integrationIdle(tx *sql.Tx, batch string) error {
	var active bool
	if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM fix_integrations WHERE batch=? AND state='running')", batch).Scan(&active); err != nil {
		return err
	}
	if active {
		return errors.New("本批次正在集成验收，请等待验收结束。")
	}
	if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM fix_deliveries d JOIN fix_integrations i ON d.check_id=i.id WHERE i.batch=? AND d.state='creating')`, batch).Scan(&active); err != nil {
		return err
	}
	if active {
		return errors.New("本批次正在创建交付工作树，请稍后再试。")
	}
	return nil
}

func (sv *server) skipIntegration(p params) (bool, error) {
	result, err := sv.j.Exec(`UPDATE fix_integrations SET state='skipped',ended=? WHERE id=? AND batch=? AND state='waiting'
 AND EXISTS(SELECT 1 FROM fix_batches WHERE id=? AND cwd=?)`, time.Now().UnixMilli(), p.Operation, p.ID, p.ID, p.Project.Cwd)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	if err == nil && n != 1 {
		return false, errors.New("验收状态已变化，请刷新批次。")
	}
	return true, err
}

func (sv *server) triggerIntegration(batch string) {
	var operation string
	err := sv.j.QueryRow("SELECT id FROM fix_integrations WHERE batch=? AND state='waiting'", batch).Scan(&operation)
	if errors.Is(err, sql.ErrNoRows) {
		return
	}
	if err == nil {
		_, err = sv.startIntegration(params{ID: batch, Operation: operation}, true)
	}
	if err != nil {
		log.Printf("安排批次 %s 的集成验收失败: %v", batch, err)
	}
}

func verifiedSource(f, base fixRun, batch string) (integrationSource, error) {
	if f.readOnly() || f.Phase != "passed" || f.Batch != batch || f.Project != base.Project || f.BaseHead != base.BaseHead || f.integrationCommand() != base.integrationCommand() || f.Tree == nil || f.Tree.ID != f.ID || len(f.Steps) < 2 {
		return integrationSource{}, errors.New("修复基准或验收记录不一致，请检查单项报告。")
	}
	verified := f.Steps[len(f.Steps)-2]
	if verified.Phase != "verifying" || len(verified.Fingerprint) != 64 {
		return integrationSource{}, errors.New("缺少已通过的工作树复核记录。")
	}
	return integrationSource{ID: f.ID, Scope: f.Scope, Fingerprint: verified.Fingerprint}, nil
}

func (sv *server) startIntegration(p params, automatic bool) (string, error) {
	if !automatic && (!fixIDPattern.MatchString(p.Operation) || len(p.CheckIDs) < 2 || len(p.CheckIDs) > 20 || !validFixText(p.Message.Text, 16000)) {
		return "", errors.New("请选择至少两项已通过的修复，并核对批次验收命令。")
	}
	var work job
	err := sv.j.transact(func(tx *sql.Tx) error {
		runs, err := batchRuns(tx, p.ID, false, -1)
		if err != nil {
			return err
		}
		if len(runs) < 2 || runs[0].Candidate || runs[0].integrationCommand() == "" || !automatic && (runs[0].Project.Cwd != p.Project.Cwd || runs[0].integrationCommand() != p.Message.Text) {
			return errors.New("请核对项目、批次和原始验收命令。")
		}
		head, command := runs[0].BaseHead, runs[0].integrationCommand()
		var selected []integrationSource
		var ids []string
		var unfinished, closed bool
		for _, f := range runs {
			if f.Phase == "closed" {
				closed = true
			}
			if f.Phase != "passed" && f.Phase != "closed" && f.Phase != "blocked" {
				unfinished = true
			}
			if f.Phase != "passed" || !automatic && !slices.Contains(p.CheckIDs, f.ID) {
				continue
			}
			source, err := verifiedSource(f, runs[0], p.ID)
			if err != nil {
				return err
			}
			ids = append(ids, f.ID)
			selected = append(selected, source)
		}
		now := time.Now().UnixMilli()
		if automatic {
			if closed {
				_, err := tx.Exec("UPDATE fix_integrations SET state='skipped',ended=? WHERE id=? AND state='waiting'", now, p.Operation)
				return err
			}
			if len(selected) != len(runs) {
				return nil
			}
			result, err := tx.Exec(`UPDATE fix_integrations SET state='running',started=? WHERE id=? AND batch=? AND state='waiting'
 AND NOT EXISTS (SELECT 1 FROM fix_integrations WHERE batch=? AND state='running')`, now, p.Operation, p.ID, p.ID)
			if err != nil {
				return err
			}
			n, err := result.RowsAffected()
			if err != nil || n != 1 {
				return err
			}
		} else {
			if len(ids) != len(p.CheckIDs) {
				return errors.New("所选修复未通过验收、重复或不属于此批次。")
			}
			encoded, err := json.Marshal(ids)
			if err != nil {
				return err
			}
			var same bool
			err = tx.QueryRow("SELECT batch=? AND sources=? AND automatic=0 FROM fix_integrations WHERE id=?", p.ID, encoded, p.Operation).Scan(&same)
			if err == nil {
				if same {
					return nil
				}
				return errors.New("此验收编号已用于其他请求。")
			}
			if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			if unfinished {
				return errors.New("请等待批次中运行和排队的修复结束。")
			}
			if !slices.ContainsFunc(runs, func(f fixRun) bool { return f.Phase != "passed" }) {
				var scheduled bool
				if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM fix_integrations WHERE batch=? AND state='waiting')", p.ID).Scan(&scheduled); err != nil {
					return err
				}
				if scheduled {
					return errors.New("本批次已安排自动集成验收，请等待结果。")
				}
			}
			if err := integrationIdle(tx, p.ID); err != nil {
				return err
			}
			if _, err := tx.Exec("INSERT INTO fix_integrations(id,batch,state,automatic,sources,started) VALUES(?,?,'running',0,?,?)", p.Operation, p.ID, encoded, now); err != nil {
				return err
			}
		}
		work = job{Mode: "fixBatchCheck", Snapshots: selected, params: params{Project: runs[0].Project, ID: p.ID, Tree: &treeRequest{Head: head}, Message: message{Text: command}}}
		return nil
	})
	if err == nil && work.Mode != "" {
		go sv.runIntegration(p.Operation, work, automatic)
	}
	return p.Operation, err
}

func (sv *server) runIntegration(id string, work job, automatic bool) {
	raw, err := sv.inspect(context.Background(), work)
	var result integrationResult
	if err == nil {
		err = json.Unmarshal(raw, &result)
	}
	if err != nil {
		result = integrationResult{State: "invalid", Detail: clipFixText(err.Error())}
	} else {
		switch result.State {
		case "passed", "failed":
			if result.ExitCode == nil || (*result.ExitCode == 0) != (result.State == "passed") || len(result.Fingerprint) != 64 || result.Count < 1 {
				result = integrationResult{State: "invalid", Detail: "集成验收结果不完整。"}
			}
		case "stale", "conflict", "invalid":
		default:
			result = integrationResult{State: "invalid", Detail: "无法确认集成验收结果。"}
		}
		result.Output = clipFixText(result.Output)
		result.Detail = clipFixText(result.Detail)
	}
	data, err := json.Marshal(result)
	var deliver bool
	if err == nil {
		err = sv.j.transact(func(tx *sql.Tx) error {
			update, err := tx.Exec("UPDATE fix_integrations SET state=?,ended=?,result=? WHERE id=? AND state='running'", result.State, time.Now().UnixMilli(), data, id)
			if err != nil || result.State != "passed" {
				return err
			}
			if n, err := update.RowsAffected(); err != nil || n != 1 {
				return err
			}
			update, err = tx.Exec("UPDATE fix_deliveries SET state='creating' WHERE check_id=? AND state='waiting'", id)
			if err != nil {
				return err
			}
			count, err := update.RowsAffected()
			deliver = count == 1
			return err
		})
	}
	if err == nil && deliver {
		sv.runDelivery(id)
	}
	if err == nil && !automatic {
		sv.triggerIntegration(work.ID)
	}
	if err != nil {
		log.Printf("保存集成验收 %s 失败: %v", id, err)
	}
}
