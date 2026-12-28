package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
)

const fixBatchSchema = `
CREATE TABLE IF NOT EXISTS fix_batches(
 id TEXT PRIMARY KEY, cwd TEXT NOT NULL, name TEXT NOT NULL, started INTEGER NOT NULL, parallel INTEGER NOT NULL,
 digest BLOB NOT NULL, paused INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS fix_batch_projects ON fix_batches(cwd,started);
CREATE TABLE IF NOT EXISTS fix_batch_members(run TEXT PRIMARY KEY, batch TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS fix_batch_index ON fix_batch_members(batch);
`

type fixBatchBase struct {
	Head   string `json:"head"`
	Branch string `json:"branch"`
}

type batchIssue struct {
	Issue      string `json:"issue"`
	Acceptance string `json:"acceptance"`
	Scope      string `json:"scope"`
}

type fixBatchPlan struct {
	Compare      bool         `json:"compare,omitempty"`
	AIAcceptance bool         `json:"aiAcceptance,omitempty"`
	Automatic    bool         `json:"automatic,omitempty"`
	AutoDeliver  bool         `json:"autoDeliver,omitempty"`
	AutoCheck    bool         `json:"autoCheck,omitempty"`
	Name         string       `json:"name"`
	Base         fixBatchBase `json:"base"`
	Parallel     int          `json:"parallel"`
	Agent        string       `json:"agent"`
	Command      string       `json:"command"`
	Limit        int          `json:"limit"`
	Items        []batchIssue `json:"items"`
}

func (plan *fixBatchPlan) spec(item batchIssue) fixSpec {
	if plan.Automatic {
		return fixSpec{Issue: item.Issue, Acceptance: item.Acceptance, Scope: item.Scope, Agent: plan.Agent, Limit: plan.Limit, Planning: planningOptions{Kind: "fix"}}
	}
	return fixSpec{Issue: item.Issue, Acceptance: item.Acceptance, Scope: item.Scope, Agent: plan.Agent, AIAcceptance: plan.AIAcceptance, Command: plan.Command, Limit: plan.Limit}
}

func (plan *fixBatchPlan) validate() error {
	if plan == nil || !validFixText(plan.Name, 80) || !commitPattern.MatchString(plan.Base.Head) || plan.Parallel < 1 || plan.Parallel > 3 || len(plan.Items) < 2 || len(plan.Items) > 20 {
		return errors.New("请核对批次名称、基准、并发数和缺陷数量。每批可安排 2 至 20 个缺陷，并发数为 1 至 3。")
	}
	if plan.AIAcceptance && (plan.Automatic || plan.AutoCheck || plan.AutoDeliver) {
		return errors.New("AI 自主验收不能同时启用逐项规划或集成验收。")
	}
	if plan.Automatic && (plan.AutoCheck && plan.Command == "" || plan.Command != "" && !validFixText(plan.Command, 16000) || plan.AutoDeliver && !plan.AutoCheck) {
		return errors.New("自动集成验收需要单独选择批次命令。")
	}
	if plan.Compare && (plan.Parallel != 2 || len(plan.Items) != 2 || plan.Items[0] != plan.Items[1] || plan.Agent != "codex" || plan.Automatic || plan.AutoCheck || plan.AutoDeliver || plan.AIAcceptance) {
		return errors.New("两个方案必须使用相同的需求、范围和固定验收命令。")
	}
	seen := map[string]int{}
	for i, item := range plan.Items {
		spec := plan.spec(item)
		if plan.Automatic && !spec.canPlan() || !plan.Automatic && !spec.valid() || !plan.Compare && strings.ContainsAny(item.Issue, "\r\n") {
			return fmt.Errorf("请检查第 %d 项的缺陷描述、验收条件、修改范围和运行设置。", i+1)
		}
		key := strings.ToLower(strings.TrimSpace(item.Issue))
		if previous := seen[key]; previous != 0 && !plan.Compare {
			return fmt.Errorf("第 %d 项和第 %d 项重复。", previous, i+1)
		}
		seen[key] = i + 1
	}
	return nil
}

type fixBatchSummary struct {
	DeliveryState string `json:"deliveryState,omitempty"`
	CheckState    string `json:"checkState,omitempty"`
	CheckSize     int    `json:"checkSize,omitempty"`
	ID            string `json:"id"`
	Name          string `json:"name"`
	Started       int64  `json:"started"`
	Parallel      int    `json:"parallel"`
	Paused        bool   `json:"paused"`
	Revision      int    `json:"revision"`
	Total         int    `json:"total"`
	Completed     int    `json:"completed"`
	Queued        int    `json:"queued"`
	Blocked       int    `json:"blocked"`
}

type fixChanges struct {
	Paths   []string `json:"paths,omitempty"`
	Omitted int      `json:"omitted,omitempty"`
}

type fixBatchItem struct {
	Candidate string `json:"candidate,omitempty"`
	fixSummary
	fixChanges
	Reworks int    `json:"reworks"`
	Reason  string `json:"reason,omitempty"`
	Waiting string `json:"waiting,omitempty"`
}

type fixBatchReport struct {
	AIAcceptance bool               `json:"aiAcceptance,omitempty"`
	CheckCommand string             `json:"checkCommand"`
	Checks       []integrationCheck `json:"checks"`
	fixBatchSummary
	Base  fixBatchBase   `json:"base"`
	Items []fixBatchItem `json:"items"`
}

func (sv *server) fixBatchRequest(ctx context.Context, method string, p params) (any, error) {
	if !filepath.IsAbs(p.Project.Cwd) {
		return nil, errors.New("请选择有效的项目目录。")
	}
	switch method {
	case "fixBatchBase":
		return sv.batchBase(ctx, p.Project)
	case "fixBatches":
		return readFixBatches(sv.j, p.Project.Cwd, "")
	}
	if !fixIDPattern.MatchString(p.ID) {
		return nil, errors.New("批次编号无效。")
	}
	if method == "fixBatchReport" {
		return sv.j.batchReport(p.Project.Cwd, p.ID)
	}
	if method == "fixDeliveryVerify" {
		return sv.deliveryRequest(ctx, p, true)
	}
	if !p.Confirmed {
		return nil, errors.New("请核对批次和授权范围。")
	}
	switch method {
	case "fixBatchDeliver":
		return sv.deliveryRequest(ctx, p, false)
	case "fixBatchPlanStart":
		if p.FixBatch == nil || !p.FixBatch.Automatic {
			return nil, errors.New("请核对逐项规划方式。")
		}
		return sv.startFixBatch(ctx, p)
	case "solutionStart":
		if p.FixBatch == nil || !p.FixBatch.Compare {
			return nil, errors.New("请核对双方案设置。")
		}
		return sv.startFixBatch(ctx, p)
	case "fixBatchStartAI":
		if p.FixBatch == nil || !p.FixBatch.AIAcceptance {
			return nil, errors.New("请核对 AI 自主验收的授权。")
		}
		return sv.startFixBatch(ctx, p)
	case "fixBatchStart", "fixBatchAutoStart", "fixBatchDeliveryStart":
		if p.FixBatch == nil || p.FixBatch.Automatic || p.FixBatch.AIAcceptance || p.FixBatch.AutoCheck != (method != "fixBatchStart") || p.FixBatch.AutoDeliver != (method == "fixBatchDeliveryStart") {
			return nil, errors.New("请核对自动集成验收的授权。")
		}
		return sv.startFixBatch(ctx, p)
	case "fixBatchCheck":
		return sv.startIntegration(p, false)
	case "fixBatchSkipCheck":
		return sv.skipIntegration(p)
	}
	return true, sv.changeFixBatch(p)
}

func (sv *server) batchBase(ctx context.Context, project project) (fixBatchBase, error) {
	var base fixBatchBase
	data, err := sv.inspect(ctx, job{Mode: "fixBatchBase", params: params{Project: project}})
	if err != nil {
		return base, err
	}
	if err = json.Unmarshal(data, &base); err != nil || !commitPattern.MatchString(base.Head) {
		return base, errors.New("请确认项目有可用的 Git 提交。")
	}
	return base, nil
}

func (sv *server) startFixBatch(ctx context.Context, p params) (string, error) {
	plan := p.FixBatch
	if err := plan.validate(); err != nil {
		return "", err
	}
	request, err := json.Marshal(struct {
		Project project
		Plan    *fixBatchPlan
	}{p.Project, plan})
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(request)
	exists := func(q queryer) (bool, error) {
		var same bool
		err := q.QueryRow("SELECT digest=? FROM fix_batches WHERE id=?", digest[:], p.ID).Scan(&same)
		if errors.Is(err, sql.ErrNoRows) {
			return false, nil
		}
		if err == nil && !same {
			return false, errors.New("批次编号已用于其他请求。")
		}
		return same, err
	}
	if found, err := exists(sv.j); found || err != nil {
		return p.ID, err
	}
	base, err := sv.batchBase(ctx, p.Project)
	if err != nil {
		return "", err
	}
	if plan.Base != base {
		return "", errors.New("项目基准已改变，请刷新并重新核对。")
	}
	err = sv.j.transact(func(tx *sql.Tx) error {
		if found, err := exists(tx); found || err != nil {
			return err
		}
		if _, err := tx.Exec("INSERT INTO fix_batches(id,cwd,name,started,parallel,digest) VALUES(?,?,?,?,?,?)", p.ID, p.Project.Cwd, plan.Name, time.Now().UnixMilli(), plan.Parallel, digest[:]); err != nil {
			return err
		}
		var ids []string
		for i, item := range plan.Items {
			f := fixRun{ID: uuid.NewString(), Project: p.Project, fixSpec: plan.spec(item), Batch: p.ID, BaseHead: base.Head, BaseBranch: base.Branch, Candidate: plan.Compare}
			if plan.Compare && i == 1 {
				f.Agent = "agy"
			}
			f.rememberRequest()
			if plan.Automatic {
				f.BatchCommand = plan.Command
			}
			ids = append(ids, f.ID)
			f.begin("queued")
			if err := f.insert(tx); err != nil {
				return err
			}
			if _, err := tx.Exec("INSERT INTO fix_batch_members(run,batch) VALUES(?,?)", f.ID, p.ID); err != nil {
				return err
			}
		}
		if plan.AutoCheck {
			return scheduleIntegration(tx, p.ID, ids, plan.AutoDeliver)
		}
		return nil
	})
	if err == nil {
		sv.dispatchBatch(p.ID)
	}
	return p.ID, err
}

type batchReader interface {
	Query(string, ...any) (*sql.Rows, error)
}

func readFixBatches(q batchReader, cwd, id string) ([]fixBatchSummary, error) {
	rows, err := q.Query(`SELECT b.id,b.name,b.started,b.parallel,b.paused,b.revision,count(*),
 sum(f.phase IN ('passed','closed')),sum(f.phase='queued'),sum(f.phase='blocked'),
 coalesce(c.state,''),coalesce(json_array_length(CAST(c.sources AS TEXT)),0),coalesce(d.state,'')
 FROM fix_batches b JOIN fix_batch_members m ON m.batch=b.id JOIN fix_runs f ON f.id=m.run
 LEFT JOIN fix_integrations c ON c.rowid=(SELECT rowid FROM fix_integrations WHERE batch=b.id ORDER BY started DESC,rowid DESC LIMIT 1)
 LEFT JOIN fix_deliveries d ON d.check_id=c.id
 WHERE b.cwd=? AND (?='' OR b.id=?) GROUP BY b.id
 HAVING ?<>'' OR c.state='running' OR d.state='creating' OR sum(f.phase NOT IN ('passed','closed'))>0 OR b.id IN
 (SELECT id FROM fix_batches WHERE cwd=? ORDER BY started DESC,rowid DESC LIMIT 30)
 ORDER BY b.started DESC,b.rowid DESC`, cwd, id, id, id, cwd)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []fixBatchSummary{}
	for rows.Next() {
		var b fixBatchSummary
		if err := rows.Scan(&b.ID, &b.Name, &b.Started, &b.Parallel, &b.Paused, &b.Revision, &b.Total, &b.Completed, &b.Queued, &b.Blocked, &b.CheckState, &b.CheckSize, &b.DeliveryState); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

func batchRuns(tx *sql.Tx, id string, queued bool, limit int) ([]fixRun, error) {
	rows, err := tx.Query(`SELECT f.data,f.interventions,f.stopping FROM fix_batch_members m JOIN fix_runs f ON f.id=m.run
 WHERE m.batch=? AND (NOT ? OR f.phase='queued') ORDER BY m.rowid LIMIT ?`, id, queued, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var runs []fixRun
	for rows.Next() {
		f, err := readFix(rows)
		if err != nil {
			return nil, err
		}
		runs = append(runs, f)
	}
	return runs, rows.Err()
}

func (j *journal) batchReport(cwd, id string) (fixBatchReport, error) {
	var report fixBatchReport
	err := j.transact(func(tx *sql.Tx) error {
		list, err := readFixBatches(tx, cwd, id)
		if err != nil {
			return err
		}
		if len(list) == 0 {
			return errors.New("当前项目没有该批次。")
		}
		report.fixBatchSummary = list[0]
		runs, err := batchRuns(tx, id, false, -1)
		if err != nil {
			return err
		}
		report.Checks, err = integrationHistory(tx, id)
		if err != nil {
			return err
		}
		for _, f := range runs {
			report.AIAcceptance = f.AIAcceptance
			report.CheckCommand = f.integrationCommand()
			report.Base = fixBatchBase{Head: f.BaseHead, Branch: f.BaseBranch}
			item := fixBatchItem{fixSummary: f.summary(), Reworks: f.Reworks}
			if f.Candidate {
				item.Candidate = f.Agent
			}
			switch f.Phase {
			case "passed":
				item.fixChanges = f.fixChanges
			case "blocked", "closed":
				item.Reason = f.last().Detail
			case "implementing", "reviewing", "planning", "labPlanning":
				sessionID := f.Main
				if f.Phase == "reviewing" {
					sessionID = f.Reviewer
				}
				s, err := load(tx, sessionID)
				if err != nil {
					return err
				}
				if s.State == "waiting" {
					item.Waiting = sessionID
					if len(s.Requests) > 0 {
						item.Reason = s.Requests[0].Title
					}
				}
			}
			report.Items = append(report.Items, item)
		}
		return nil
	})
	return report, err
}

func batchSlots(tx *sql.Tx, id string) (int, bool, error) {
	var free int
	var paused bool
	err := tx.QueryRow(`SELECT parallel-(SELECT count(*) FROM fix_batch_members m JOIN fix_runs f ON m.run=f.id
 WHERE m.batch=b.id AND f.phase NOT IN ('passed','closed','queued','blocked')),paused FROM fix_batches b WHERE id=?`, id).Scan(&free, &paused)
	return free, paused, err
}

func (sv *server) dispatchBatch(id string) {
	var next []fixRun
	err := sv.j.transact(func(tx *sql.Tx) error {
		free, paused, err := batchSlots(tx, id)
		if err != nil || paused || free <= 0 {
			return err
		}
		next, err = batchRuns(tx, id, true, free)
		if err != nil {
			return err
		}
		for i := range next {
			f := &next[i]
			f.end("")
			f.begin("preparing")
			if err := f.save(tx); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		log.Printf("批量修复调度失败 %s: %v", id, err)
		return
	}
	for _, f := range next {
		go sv.driveFix(f)
	}
	if len(next) == 0 {
		sv.triggerIntegration(id)
	}
}

func (sv *server) changeFixBatch(p params) error {
	err := sv.j.transact(func(tx *sql.Tx) error {
		if p.Key != "pause" && p.Key != "resume" && p.Key != "cancel" {
			return errors.New("未知的批次操作。")
		}
		result, err := tx.Exec(`UPDATE fix_batches SET paused=?,revision=revision+1 WHERE id=? AND cwd=? AND revision=?
 AND (paused=? OR ?='cancel') AND EXISTS(SELECT 1 FROM fix_batch_members m JOIN fix_runs f ON f.id=m.run WHERE m.batch=? AND f.phase='queued')`,
			p.Key == "pause", p.ID, p.Project.Cwd, p.Revision, p.Key == "resume", p.Key, p.ID)
		if err != nil {
			return err
		}
		n, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if n != 1 {
			return errors.New("批次已变化或没有排队任务，请刷新。")
		}
		if p.Key != "cancel" {
			return nil
		}
		queued, err := batchRuns(tx, p.ID, true, -1)
		if err != nil {
			return err
		}
		for _, f := range queued {
			f.conclude("closed", "已取消排队，未执行此修复。")
			if err := f.save(tx); err != nil {
				return err
			}
		}
		return nil
	})
	if err == nil && p.Key == "resume" {
		sv.dispatchBatch(p.ID)
	}
	if err == nil && p.Key == "cancel" {
		sv.triggerIntegration(p.ID)
	}
	return err
}
