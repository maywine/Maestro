package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
)

const replaySchema = `
CREATE TABLE IF NOT EXISTS replay_cases(id TEXT PRIMARY KEY, cwd TEXT NOT NULL, data BLOB NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS replay_projects ON replay_cases(cwd);
CREATE TABLE IF NOT EXISTS replay_batches(id TEXT PRIMARY KEY, cwd TEXT NOT NULL, started INTEGER NOT NULL, plan BLOB NOT NULL);
CREATE INDEX IF NOT EXISTS replay_history ON replay_batches(cwd,started);
CREATE TABLE IF NOT EXISTS replay_members(run TEXT PRIMARY KEY, batch TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS replay_members_batch ON replay_members(batch);
`

type replaySource struct {
	Before   string `json:"before"`
	Fixed    string `json:"fixed"`
	Tests    string `json:"tests"`
	Expected int    `json:"expected"`
}

type replayCase struct {
	replaySource
	ID         string `json:"id"`
	Issue      string `json:"issue"`
	Acceptance string `json:"acceptance"`
	Scope      string `json:"scope"`
	Command    string `json:"command"`
	Archived   bool   `json:"archived,omitempty"`
}

type replayVariant struct {
	Solo     bool   `json:"solo,omitempty"`
	Attempts int    `json:"attempts,omitempty"`
	Agent    string `json:"agent"`
	Model    string `json:"model"`
	Effort   string `json:"effort"`
}

type replayPlan struct {
	Cases    []string        `json:"cases"`
	Variants []replayVariant `json:"variants"`
	Limit    int             `json:"limit"`
}

type replayTrial struct {
	Solo bool `json:"solo,omitempty"`
	replaySource
	Batch  string `json:"batch"`
	Case   string `json:"caseId"`
	Slot   int    `json:"slot"`
	Model  string `json:"model"`
	Effort string `json:"effort"`
}

type replayBatch struct {
	ID      string     `json:"id"`
	Started int64      `json:"started"`
	Plan    replayPlan `json:"plan"`
}

type replayCatalog struct {
	Cases   []replayCase  `json:"cases"`
	Batches []replayBatch `json:"batches"`
}

type replayResult struct {
	fixSummary
	Case    string `json:"caseId"`
	Slot    int    `json:"slot"`
	Reworks int    `json:"reworks"`
	Outcome string `json:"outcome,omitempty"`
	Model   string `json:"model,omitempty"`
	Effort  string `json:"effort,omitempty"`
	Tokens  *int64 `json:"tokens,omitempty"`
}

var replayHash = regexp.MustCompile(`^[a-f0-9]{7,64}$`)
var errReplayInvalid = errors.New("验收命令未区分修复前后的版本，请检查案例和测试环境。")
var errReplayFailed = errors.New("自动返修次数已用完，此次回放未通过验收。")

func (p *replayPlan) valid() bool {
	if p == nil || len(p.Cases) < 1 || len(p.Cases) > 50 || len(p.Variants) < 1 || len(p.Variants) > 2 || p.Limit < 0 || p.Limit > 5 {
		return false
	}
	seen := map[string]bool{}
	for _, id := range p.Cases {
		if !fixIDPattern.MatchString(id) || seen[id] {
			return false
		}
		seen[id] = true
	}
	for i, v := range p.Variants {
		if v.Attempts < 0 || v.Attempts > 6 || (v.Agent != "codex" && v.Agent != "agy") || len(v.Model) > 256 || len(v.Effort) > 64 || strings.ContainsAny(v.Model+v.Effort, "\x00\r\n\t ") || (v.Model == "" && v.Effort != "") || (i > 0 && v == p.Variants[0]) {
			return false
		}
	}
	return true
}

func (c replayCase) trial(batch string, slot int, v replayVariant, limit int) fixSpec {
	if v.Attempts > 0 {
		limit = v.Attempts - 1
	}
	return fixSpec{
		Issue: c.Issue, Acceptance: c.Acceptance, Command: c.Command, Scope: c.Scope, Limit: limit, Agent: v.Agent,
		Replay: replayTrial{Solo: v.Solo, replaySource: c.replaySource, Batch: batch, Case: c.ID, Slot: slot, Model: v.Model, Effort: v.Effort},
	}
}

func (sv *server) replayRequest(ctx context.Context, method string, p params) (any, error) {
	cwd := p.Project.Cwd
	if !filepath.IsAbs(cwd) {
		return nil, errors.New("请选择项目目录")
	}
	switch method {
	case "replayCommits":
		return sv.inspect(ctx, job{Mode: "replayCommits", params: params{Project: p.Project}})
	case "replayCatalog":
		return sv.j.replayCatalog(cwd)
	case "replayResults":
		return sv.j.replayResults(cwd, p.ID)
	case "replayResolve", "replaySave":
		c := p.ReplayCase
		if c == nil || !replayHash.MatchString(c.Fixed) || c.Before != "" && !replayHash.MatchString(c.Before) ||
			c.Tests != "" && !validFixScope(c.Tests) {
			return nil, errors.New("请输入 7 至 64 位提交哈希和有效的测试文件路径。")
		}
		raw, err := sv.inspect(ctx, job{Mode: "replayResolve", params: params{Project: p.Project, Tree: &treeRequest{Replay: c.replaySource}}})
		if err != nil {
			return nil, err
		}
		if method == "replayResolve" {
			return raw, nil
		}
		var resolved replaySource
		if err = json.Unmarshal(raw, &resolved); err != nil {
			return nil, err
		}
		spec := c.trial("", 0, replayVariant{Agent: "codex"}, 0)
		if !spec.valid() || !fixIDPattern.MatchString(c.ID) || c.Archived || c.Before != resolved.Before || c.Fixed != resolved.Fixed || c.Expected < 1 || c.Expected > 125 {
			return nil, errors.New("请核对完整提交、案例内容、验收命令和预期失败退出码。")
		}
		data, err := json.Marshal(c)
		if err != nil {
			return nil, err
		}
		result, err := sv.j.Exec("INSERT OR IGNORE INTO replay_cases(id,cwd,data) VALUES(?,?,?)", c.ID, cwd, data)
		if err != nil {
			return nil, err
		}
		if count, _ := result.RowsAffected(); count == 0 {
			var same bool
			if err = sv.j.QueryRow("SELECT cwd=? AND data=? AND archived=0 FROM replay_cases WHERE id=?", cwd, data, c.ID).Scan(&same); err != nil {
				return nil, err
			}
			if !same {
				return nil, errors.New("案例编号已使用，请新建案例。")
			}
		}
		return c.ID, nil
	case "replayArchive":
		result, err := sv.j.Exec("UPDATE replay_cases SET archived=? WHERE cwd=? AND id=?", p.Archived, cwd, p.ID)
		if err != nil {
			return nil, err
		}
		if count, _ := result.RowsAffected(); count != 1 {
			return nil, errors.New("当前项目没有该案例。")
		}
		return true, nil
	case "replayStart", "replayCompare":
		return sv.startReplay(p)
	case "replayCancel":
		if !p.Confirmed {
			return nil, errors.New("请确认取消未开始的回放。")
		}
		return true, sv.cancelQueuedReplays(cwd, p.ID)
	}
	return nil, errors.New("未知的回放请求")
}

func (j *journal) replayCatalog(cwd string) (replayCatalog, error) {
	result := replayCatalog{Cases: []replayCase{}, Batches: []replayBatch{}}
	err := j.transact(func(tx *sql.Tx) error {
		cases, err := tx.Query("SELECT data,archived FROM replay_cases WHERE cwd=? ORDER BY rowid DESC", cwd)
		if err != nil {
			return err
		}
		defer cases.Close()
		for cases.Next() {
			var data []byte
			var archived bool
			var item replayCase
			if err = cases.Scan(&data, &archived); err != nil {
				return err
			}
			if err = json.Unmarshal(data, &item); err != nil {
				return err
			}
			item.Archived = archived
			result.Cases = append(result.Cases, item)
		}
		if err = cases.Err(); err != nil {
			return err
		}
		batches, err := tx.Query("SELECT id,started,plan FROM replay_batches WHERE cwd=? ORDER BY started DESC,rowid DESC", cwd)
		if err != nil {
			return err
		}
		defer batches.Close()
		for batches.Next() {
			var batch replayBatch
			var data []byte
			if err = batches.Scan(&batch.ID, &batch.Started, &data); err != nil {
				return err
			}
			if err = json.Unmarshal(data, &batch.Plan); err != nil {
				return err
			}
			result.Batches = append(result.Batches, batch)
		}
		return batches.Err()
	})
	return result, err
}

func (j *journal) replayResults(cwd, id string) ([]replayResult, error) {
	rows, err := j.Query(`SELECT f.data,f.interventions,f.stopping FROM fix_runs f JOIN replay_members r ON f.id=r.run WHERE f.cwd=? AND r.batch=? ORDER BY r.rowid`, cwd, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	results := []replayResult{}
	for rows.Next() {
		f, err := readFix(rows)
		if err != nil {
			return nil, err
		}
		summary := f.summary()
		for _, s := range f.Steps {
			if s.Phase == "reproducing" {
				summary.Started = s.Started
				break
			}
		}
		results = append(results, replayResult{fixSummary: summary, Case: f.Replay.Case, Slot: f.Replay.Slot, Reworks: f.Reworks, Outcome: f.Evaluation, Model: f.ReportedModel, Effort: f.ReportedEffort, Tokens: f.Tokens})
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	if len(results) == 0 {
		return nil, errors.New("当前项目没有该批次。")
	}
	return results, nil
}

func (sv *server) startReplay(p params) (string, error) {
	err := sv.j.transact(func(tx *sql.Tx) error {
		return insertReplay(tx, p)
	})
	if err == nil {
		go sv.dispatchReplay(p.ID)
	}
	return p.ID, err
}

func insertReplay(tx *sql.Tx, p params) error {
	if !p.Confirmed || !fixIDPattern.MatchString(p.ID) || !p.ReplayPlan.valid() {
		return errors.New("请选择 1 至 50 个案例和一至两组不同的运行配置，并确认授权。")
	}
	plan, err := json.Marshal(p.ReplayPlan)
	if err != nil {
		return err
	}
	var same bool
	err = tx.QueryRow("SELECT cwd=? AND plan=? FROM replay_batches WHERE id=?", p.Project.Cwd, plan, p.ID).Scan(&same)
	if err == nil {
		if same {
			return nil
		}
		return errors.New("批次编号已用于其他回放。")
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if _, err = tx.Exec("INSERT INTO replay_batches(id,cwd,started,plan) VALUES(?,?,?,?)", p.ID, p.Project.Cwd, time.Now().UnixMilli(), plan); err != nil {
		return err
	}
	for _, id := range p.ReplayPlan.Cases {
		var data []byte
		var c replayCase
		if err = tx.QueryRow("SELECT data FROM replay_cases WHERE id=? AND cwd=? AND archived=0", id, p.Project.Cwd).Scan(&data); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return errors.New("案例已归档或不属于当前项目。")
			}
			return err
		}
		if err = json.Unmarshal(data, &c); err != nil {
			return err
		}
		if !validFixText(c.Acceptance, maxFixAcceptance) {
			return fmt.Errorf("案例「%s」的验收条件必须为 1 至 %d 个字符。请拆分案例后再回放。", c.Issue, maxFixAcceptance)
		}
		for slot, v := range p.ReplayPlan.Variants {
			f := fixRun{ID: uuid.NewString(), Project: p.Project, fixSpec: c.trial(p.ID, slot, v, p.ReplayPlan.Limit)}
			f.begin("queued")
			if err = f.insert(tx); err != nil {
				return err
			}
			if _, err = tx.Exec("INSERT INTO replay_members(run,batch) VALUES(?,?)", f.ID, p.ID); err != nil {
				return err
			}
		}
	}
	return nil
}

func replayBusy(tx *sql.Tx, batch string) (bool, error) {
	var busy bool
	err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM replay_members m JOIN fix_runs f ON m.run=f.id
 WHERE m.batch=? AND f.phase NOT IN ('queued','passed','closed','blocked'))`, batch).Scan(&busy)
	return busy, err
}

func (sv *server) dispatchReplay(batch string) {
	var f fixRun
	err := sv.j.transact(func(tx *sql.Tx) error {
		busy, err := replayBusy(tx, batch)
		if err != nil || busy {
			return err
		}
		f, err = readFix(tx.QueryRow(`SELECT f.data,f.interventions,f.stopping FROM replay_members m JOIN fix_runs f ON m.run=f.id
 WHERE m.batch=? AND f.phase='queued' ORDER BY m.rowid LIMIT 1`, batch))
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		f.end("")
		f.begin("reproducing")
		return f.save(tx)
	})
	if err != nil {
		log.Printf("启动回放失败: %v", err)
	} else if f.ID != "" {
		go sv.driveFix(f)
	}
}

func (sv *server) cancelQueuedReplays(cwd, batch string) error {
	return sv.j.transact(func(tx *sql.Tx) error {
		rows, err := tx.Query(`SELECT f.data,f.interventions,f.stopping FROM fix_runs f JOIN replay_members r ON f.id=r.run WHERE f.cwd=? AND r.batch=? AND f.phase='queued'`, cwd, batch)
		if err != nil {
			return err
		}
		defer rows.Close()
		var queued []fixRun
		for rows.Next() {
			f, err := readFix(rows)
			if err != nil {
				return err
			}
			queued = append(queued, f)
		}
		if err = rows.Err(); err != nil {
			return err
		}
		for _, f := range queued {
			f.conclude("closed", "已取消排队，未执行此回放。")
			if err = f.save(tx); err != nil {
				return err
			}
		}
		return nil
	})
}

func (sv *server) replayControls(f *fixRun) error {
	for _, next := range []string{"reference", "preparing"} {
		check, err := sv.inspectFix(f)
		if err != nil {
			return err
		}
		f.last().ExitCode = check.ExitCode
		f.end(check.Output)
		expected := 0
		if f.Phase == "reproducing" {
			expected = f.Replay.Expected
		}
		if check.ExitCode == nil || *check.ExitCode < 0 {
			return errors.New("未获得有效的退出码，请检查验收命令。")
		}
		if *check.ExitCode != expected {
			return errReplayInvalid
		}
		if err := sv.j.transact(func(tx *sql.Tx) error {
			var stopping bool
			if err := tx.QueryRow("SELECT stopping FROM fix_runs WHERE id=?", f.ID).Scan(&stopping); err != nil {
				return err
			}
			if stopping {
				return errors.New("已按要求暂停。")
			}
			f.begin(next)
			return f.save(tx)
		}); err != nil {
			return err
		}
	}
	return nil
}
