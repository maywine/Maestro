package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
)

const insightsSchema = `
CREATE TABLE IF NOT EXISTS intervention_log(run TEXT NOT NULL,reason TEXT NOT NULL,wait INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS intervention_run ON intervention_log(run);
CREATE TABLE IF NOT EXISTS effort_minutes(run TEXT PRIMARY KEY,minutes INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS evaluations(cwd TEXT PRIMARY KEY,project BLOB NOT NULL,batch TEXT NOT NULL,hours INTEGER NOT NULL,due INTEGER NOT NULL,latest TEXT NOT NULL,detail TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS evaluation_retries(cwd TEXT PRIMARY KEY,retry_at INTEGER NOT NULL,delay_ms INTEGER NOT NULL);
CREATE TRIGGER IF NOT EXISTS reset_evaluation_retry AFTER INSERT ON evaluations BEGIN DELETE FROM evaluation_retries WHERE cwd=NEW.cwd; END;
CREATE TRIGGER IF NOT EXISTS remove_evaluation_retry AFTER DELETE ON evaluations BEGIN DELETE FROM evaluation_retries WHERE cwd=OLD.cwd; END;
`

type evaluationSchedule struct {
	Batch  string `json:"batch"`
	Hours  int    `json:"hours"`
	Due    int64  `json:"due"`
	Latest string `json:"latest"`
	Detail string `json:"detail"`
}
type efficiencyRow struct {
	fixSummary
	Reworks  int            `json:"reworks"`
	Reason   string         `json:"reason,omitempty"`
	Decision string         `json:"decision,omitempty"`
	Wait     int64          `json:"wait"`
	Minutes  *int           `json:"minutes"`
	Reasons  map[string]int `json:"reasons"`
}

func intervention(tx *sql.Tx, id, reason string, since int64) error {
	var wait int64
	if since > 0 {
		wait = max(0, time.Now().UnixMilli()-since)
	}
	_, err := tx.Exec("INSERT INTO intervention_log VALUES(?,?,?)", id, reason, wait)
	return err
}
func (j *journal) efficiency(cwd string) ([]efficiencyRow, error) {
	out := []efficiencyRow{}
	err := j.transact(func(tx *sql.Tx) error {
		rows, err := tx.Query(`SELECT data,interventions,stopping FROM fix_runs WHERE cwd=? AND id NOT IN (SELECT run FROM replay_members) ORDER BY rowid DESC LIMIT 500`, cwd)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			f, err := readFix(rows)
			if err != nil {
				return err
			}
			row := efficiencyRow{fixSummary: f.summary(), Reworks: f.Reworks, Reasons: map[string]int{}}
			for _, step := range f.Steps {
				switch step.Phase {
				case "blocked":
					row.Reason = step.Detail
					row.Decision = ""
				case "decision":
					row.Decision = step.Detail
				}
			}
			out = append(out, row)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		index := map[string]*efficiencyRow{}
		for i := range out {
			index[out[i].ID] = &out[i]
		}
		records, err := tx.Query(`SELECT a.run,a.reason,count(*),sum(a.wait) FROM intervention_log a JOIN fix_runs f ON a.run=f.id WHERE f.cwd=? GROUP BY a.run,a.reason`, cwd)
		if err != nil {
			return err
		}
		defer records.Close()
		for records.Next() {
			var run, reason string
			var count int
			var wait int64
			if err := records.Scan(&run, &reason, &count, &wait); err != nil {
				return err
			}
			if item := index[run]; item != nil {
				item.Reasons[reason] = count
				item.Wait += wait
			}
		}
		if err := records.Err(); err != nil {
			return err
		}
		minutes, err := tx.Query("SELECT run,minutes FROM effort_minutes JOIN fix_runs ON run=id WHERE cwd=?", cwd)
		if err != nil {
			return err
		}
		defer minutes.Close()
		for minutes.Next() {
			var id string
			var value int
			if err := minutes.Scan(&id, &value); err != nil {
				return err
			}
			if row := index[id]; row != nil {
				row.Minutes = &value
			}
		}
		return minutes.Err()
	})
	return out, err
}
func (sv *server) insightsRequest(ctx context.Context, method string, p params) (any, error) {
	cwd := p.Project.Cwd
	if !filepath.IsAbs(cwd) {
		return nil, errors.New("项目目录无效。")
	}
	switch method {
	case "efficiency":
		return sv.j.efficiency(cwd)
	case "effortSave":
		if !p.Confirmed || p.Revision < 0 || p.Revision > 60000 {
			return nil, errors.New("请核对投入分钟数。")
		}
		r, err := sv.j.Exec("INSERT OR REPLACE INTO effort_minutes SELECT id,? FROM fix_runs WHERE id=? AND cwd=?", p.Revision, p.ID, cwd)
		if err != nil {
			return nil, err
		}
		n, err := r.RowsAffected()
		if n != 1 {
			return nil, errors.New("未找到任务。")
		}
		return true, err
	case "preventionScan":
		if len(p.CheckIDs) == 0 || len(p.CheckIDs) > 30 || !p.Confirmed {
			return nil, errors.New("请选择最多 30 个关键词。")
		}
		return sv.inspect(ctx, job{Mode: "preventionScan", params: params{Project: p.Project, CheckIDs: p.CheckIDs}})
	case "evaluationList":
		var current evaluationSchedule
		err := sv.j.QueryRow(`SELECT batch,hours,COALESCE(retry_at,due),latest,detail FROM evaluations
 LEFT JOIN evaluation_retries USING(cwd) WHERE cwd=?`, cwd).Scan(&current.Batch, &current.Hours, &current.Due, &current.Latest, &current.Detail)
		if errors.Is(err, sql.ErrNoRows) {
			return current, nil
		}
		return current, err
	case "evaluationSave":
		spec := p.Evaluation
		if !p.Confirmed || spec == nil || !slices.Contains([]int{0, 24, 168, 720}, spec.Hours) {
			return nil, errors.New("请核对原批次和评估周期。")
		}
		if spec.Hours == 0 {
			_, err := sv.j.Exec("DELETE FROM evaluations WHERE cwd=? AND batch=?", cwd, spec.Batch)
			return true, err
		}
		data, err := json.Marshal(p.Project)
		if err != nil {
			return nil, err
		}
		result, err := sv.j.Exec(`INSERT OR REPLACE INTO evaluations SELECT cwd,?,id,?,?,'','' FROM replay_batches WHERE id=? AND cwd=?`, data, spec.Hours, time.Now().Add(time.Duration(spec.Hours)*time.Hour).UnixMilli(), spec.Batch, cwd)
		if err != nil {
			return nil, err
		}
		n, err := result.RowsAffected()
		if n != 1 {
			return nil, errors.New("选择的评估批次无效。")
		}
		return true, err
	}
	return nil, errors.New("未知的统计操作。")
}
func (sv *server) runEvaluations() {
	id, err := sv.j.scheduleEvaluation()
	if err == nil {
		go sv.dispatchReplay(id)
	}
}

func (j *journal) scheduleEvaluation() (string, error) {
	return j.scheduleEvaluationAt(time.Now())
}

func (j *journal) scheduleEvaluationAt(now time.Time) (string, error) {
	var plan replayPlan
	var project project
	var batch, id, cwd string
	var due, delay int64
	err := j.transact(func(tx *sql.Tx) error {
		var raw, data []byte
		var hours int
		err := tx.QueryRow(`SELECT e.cwd,e.project,e.batch,e.hours,e.due,b.plan,COALESCE(r.delay_ms,0)
 FROM evaluations e JOIN replay_batches b ON b.id=e.batch AND b.cwd=e.cwd LEFT JOIN evaluation_retries r ON r.cwd=e.cwd
 WHERE COALESCE(r.retry_at,e.due)<=? AND NOT EXISTS(
 SELECT 1 FROM replay_members m JOIN fix_runs f ON m.run=f.id WHERE f.cwd=e.cwd AND f.phase NOT IN ('closed','passed'))
 ORDER BY COALESCE(r.retry_at,e.due),e.due,e.cwd LIMIT 1`, now.UnixMilli()).Scan(&cwd, &raw, &batch, &hours, &due, &data, &delay)
		if err != nil {
			return err
		}
		if json.Unmarshal(raw, &project) != nil || project.Cwd != cwd || json.Unmarshal(data, &plan) != nil {
			return errors.New("评估数据无效")
		}
		id = uuid.NewString()
		if err := insertReplay(tx, params{Project: project, ID: id, ReplayPlan: &plan, Confirmed: true}); err != nil {
			return err
		}
		updated, err := tx.Exec("UPDATE evaluations SET due=?,latest=?,detail='' WHERE cwd=? AND batch=? AND due=?", now.Add(time.Duration(hours)*time.Hour).UnixMilli(), id, cwd, batch, due)
		if err != nil {
			return err
		}
		if n, err := updated.RowsAffected(); err != nil || n != 1 {
			return errors.New("评估计划已变化。")
		}
		_, err = tx.Exec("DELETE FROM evaluation_retries WHERE cwd=?", cwd)
		return err
	})
	if err != nil {
		if cwd != "" {
			delay = min(max(delay*2, (30*time.Second).Milliseconds()), time.Hour.Milliseconds())
			retryErr := j.transact(func(tx *sql.Tx) error {
				updated, updateErr := tx.Exec("UPDATE evaluations SET detail=? WHERE cwd=? AND batch=? AND due=?", err.Error(), cwd, batch, due)
				if updateErr != nil {
					return updateErr
				}
				if n, updateErr := updated.RowsAffected(); updateErr != nil || n == 0 {
					return updateErr
				}
				_, updateErr = tx.Exec("INSERT OR REPLACE INTO evaluation_retries(cwd,retry_at,delay_ms) VALUES(?,?,?)", cwd, now.UnixMilli()+delay, delay)
				return updateErr
			})
			return "", errors.Join(err, retryErr)
		}
		return "", err
	}
	return id, nil
}
func (r *shipment) archiveCandidate(tests []string) {
	if !validFixScope(r.Template.Scope) {
		r.Detail += " 回放案例未保存。请核对修改范围及 2000 字符限制。"
		return
	}
	c := replayCase{ID: uuid.NewString(), Issue: r.Template.Issue, Acceptance: r.Template.Acceptance, Command: r.Template.Command, Scope: r.Template.Scope,
		replaySource: replaySource{Before: r.Base, Fixed: r.Commit, Expected: 1}}
	if joined := strings.Join(tests, "\n"); validFixScope(joined) {
		c.Tests = joined
	}
	r.newCase = &c
	r.Detail += " 已保存回放案例。"
}
