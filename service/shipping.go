package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/url"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

const shippingSchema = `
CREATE TABLE IF NOT EXISTS shipments(id TEXT PRIMARY KEY,cwd TEXT NOT NULL,data BLOB NOT NULL,due INTEGER NOT NULL,busy INTEGER DEFAULT 0,stopped INTEGER DEFAULT 0);
UPDATE shipments SET stopped=1,busy=0 WHERE busy=1;
`

type shipPolicy struct {
	Metadata  mrMetadata `json:"metadata,omitzero"`
	Title     string     `json:"title"`
	Target    string     `json:"target"`
	Branch    string     `json:"branch"`
	Repo      string     `json:"repo"`
	RemoteKey string     `json:"remoteKey"`
	Push      bool       `json:"push"`
	Jenkins   string     `json:"jenkins"`
	Trigger   bool       `json:"trigger"`
	Review    bool       `json:"review"`
	Reply     bool       `json:"reply"`
	Resolve   bool       `json:"resolve"`
	Limit     int        `json:"limit"`
	Archive   bool       `json:"archive"`
}
type shipNote struct {
	ID            string `json:"id"`
	Note          int64  `json:"note"`
	Line          int    `json:"line,omitempty"`
	Last          int64  `json:"last"`
	ReplyID       int64  `json:"replyId,omitempty"`
	ReplyBody     string `json:"replyBody,omitempty"`
	ReplyAuthorID int64  `json:"replyAuthorId,omitempty"`
	Text          string `json:"text,omitempty"`
	Path          string `json:"path,omitempty"`
	Previous      bool   `json:"previous,omitempty"`
}
type checkStatus struct {
	Name     string `json:"name"`
	State    string `json:"state"`
	URL      string `json:"url"`
	Optional bool   `json:"optional"`
}
type shipment struct {
	LastChecked     int64             `json:"lastChecked,omitempty"`
	OpenThreads     int               `json:"openThreads"`
	MetadataKey     string            `json:"metadataKey,omitempty"`
	MetadataApplied bool              `json:"metadataApplied,omitempty"`
	Recheck         *verificationPlan `json:"recheck,omitempty"`
	shipPolicy
	newRepair *fixRun
	newCase   *replayCase
	Decisions []string `json:"decisions,omitempty"`

	ID       string            `json:"id"`
	Base     string            `json:"base"`
	Snapshot integrationSource `json:"snapshot"`
	Paths    []string          `json:"paths,omitempty"`
	Count    int               `json:"count"`
	MR       gitLabVersion     `json:"mr,omitzero"`
	Local    string            `json:"local,omitempty"`
	Commit   string            `json:"commit,omitempty"`
	State    string            `json:"state"`
	Detail   string            `json:"detail"`
	Stopped  bool              `json:"stopped"`
	Busy     bool              `json:"busy"`
	Updated  int64             `json:"updated"`
	Repair   string            `json:"repair,omitempty"`
	Repairs  []string          `json:"repairs"`
	Pending  []shipNote        `json:"pending"`
	Handled  []int64           `json:"handled"`
	Checks   []checkStatus     `json:"checks"`
	Errors   int               `json:"errors"`
	History  []string          `json:"history"`
	Project  project           `json:"project"`
	Template fixSpec           `json:"template"`

	JenkinsQueueID     int64  `json:"jenkinsQueueId,omitempty"`
	JenkinsBuild       int64  `json:"jenkinsBuild,omitempty"`
	PushDisabledReason string `json:"pushDisabledReason,omitempty"`
	NeedsLab           bool   `json:"needsLab,omitempty"`
	CanPublishCommit   bool   `json:"canPublishCommit,omitempty"`
}

func shipSource(tx *sql.Tx, p params) (shipment, error) {
	var r shipment
	r.ID = p.ID
	if p.Key == "delivery" {
		var raw, sourceIDs, tree []byte
		var name, batch string
		err := tx.QueryRow(`SELECT i.result,i.sources,d.tree,b.name,b.id FROM fix_integrations i JOIN fix_batches b ON b.id=i.batch JOIN fix_deliveries d ON d.check_id=i.id WHERE i.id=? AND b.cwd=? AND d.state='ready' AND i.state='passed'`, p.ID, p.Project.Cwd).Scan(&raw, &sourceIDs, &tree, &name, &batch)
		if err != nil {
			return r, errors.New("请先创建已通过验收的交付工作树。")
		}
		var result integrationResult
		var ids []string
		var location directoryTree
		if json.Unmarshal(raw, &result) != nil || json.Unmarshal(sourceIDs, &ids) != nil || json.Unmarshal(tree, &location) != nil {
			return r, errors.New("交付记录不完整。")
		}
		runs, err := batchRuns(tx, batch, false, -1)
		if err != nil || len(runs) == 0 {
			return r, errors.New("找不到批次。")
		}
		f := runs[0]
		r.Base = f.BaseHead
		r.Target = strings.TrimPrefix(f.BaseBranch, "refs/heads/")
		r.Project = f.Project
		r.Snapshot = integrationSource{ID: location.ID, Scope: ".", Fingerprint: result.Fingerprint}
		var scopes, goals []string
		seen := make(map[string]bool)
		for _, item := range runs {
			if slices.Contains(ids, item.ID) {
				r.NeedsLab = r.NeedsLab || item.needsLab()
				for path := range strings.SplitSeq(item.Scope, "\n") {
					if !seen[path] {
						scopes = append(scopes, path)
						seen[path] = true
					}
				}
				goals = append(goals, item.Issue+" "+item.Acceptance)
				for _, decision := range item.decisions() {
					r.Decisions = append(r.Decisions, item.Issue+" · "+decision)
				}
			}
		}
		r.Template = fixSpec{Agent: f.Agent, Limit: f.Limit, Command: f.integrationCommand(), Scope: strings.Join(scopes, "\n"), Issue: name, Acceptance: strings.Join(goals, "\n")}
	} else {
		f, err := readFix(tx.QueryRow("SELECT data,interventions,stopping FROM fix_runs WHERE cwd=? AND id=?", p.Project.Cwd, p.ID))
		if err != nil || f.Replay.Batch != "" {
			return r, errors.New("请选择已通过的常规修复。")
		}
		r.Snapshot, err = verifiedSource(f, f, f.Batch)
		if err != nil {
			return r, err
		}
		r.Base = f.BaseHead
		r.Target = strings.TrimPrefix(f.Tree.Base, "refs/heads/")
		r.MR = f.GitLab
		r.Project = f.Project
		r.Template = f.fixSpec
		if f.Plan != nil && f.Plan.MR != nil {
			r.Metadata = *f.Plan.MR
		}
		if f.Plan != nil && (len(f.Plan.Stages) > 0 || f.Plan.Metrics != "") {
			r.Recheck = &verificationPlan{Kind: "fix", Repository: "current", Command: f.Command, Scope: f.Scope, Reproduce: f.Plan.Reproduce, Metrics: f.Plan.Metrics, Stages: f.Plan.Stages}
		}
		r.NeedsLab = f.needsLab()
		r.Decisions = f.decisions()
	}
	r.Title = "fix: " + strings.Join(strings.Fields(r.Template.Issue), " ")
	if title := []rune(r.Title); len(title) > 120 {
		r.Title = string(title[:120])
	}
	r.Branch = "maestro-release/" + r.Snapshot.ID
	return r, nil
}
func (sv *server) shipInspect(ctx context.Context, r shipment, mode string, out any) error {
	raw, err := sv.inspect(ctx, job{Mode: mode, Shipping: &r, params: params{Project: r.Project}})
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, out)
}
func readShip(row fixScanner) (shipment, error) {
	var r shipment
	var data []byte
	var busy, stopped bool
	if err := row.Scan(&data, &busy, &stopped); err != nil {
		return r, err
	}
	err := json.Unmarshal(data, &r)
	r.Busy = busy
	r.Stopped = stopped
	return r, err
}
func (r shipment) view() shipment {
	r.CanPublishCommit = r.canPublishCommit()
	r.Pending = nil
	r.Decisions = nil
	r.Project = project{}
	r.Template = fixSpec{Scope: r.Template.Scope, AIAcceptance: r.Template.AIAcceptance, Command: r.Template.Command, Extra: r.Template.Extra}
	return r
}
func (r shipment) canPublishCommit() bool {
	if r.Busy || r.Commit == "" || r.Repair != "" {
		return false
	}
	return !r.Push && r.State == "done" || r.Push && r.MR.URL == "" && r.Stopped && (r.State == "push" || r.State == "done")
}

func (sv *server) shipRequest(ctx context.Context, method string, p params) (any, error) {
	if !filepath.IsAbs(p.Project.Cwd) {
		return nil, errors.New("项目目录无效。")
	}
	if method == "shipList" {
		rows, err := sv.j.Query("SELECT data,busy,stopped FROM shipments WHERE cwd=? ORDER BY rowid DESC", p.Project.Cwd)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		list := []shipment{}
		for rows.Next() {
			r, err := readShip(rows)
			if err != nil {
				return nil, err
			}
			list = append(list, r.view())
		}
		return list, rows.Err()
	}
	if !fixIDPattern.MatchString(p.ID) {
		return nil, errors.New("任务编号无效。")
	}
	if method == "shipControl" {
		if !p.Confirmed || !slices.Contains([]string{"stop", "continue", "refresh", "abandon"}, p.Key) {
			return nil, errors.New("请确认发布操作。")
		}
		err := sv.j.transact(func(tx *sql.Tx) error {
			r, err := readShip(tx.QueryRow("SELECT data,busy,stopped FROM shipments WHERE id=? AND cwd=?", p.ID, p.Project.Cwd))
			if err != nil {
				return err
			}
			if r.Updated != p.After || r.State == "done" || r.Busy && p.Key != "stop" || r.Stopped && p.Key == "refresh" {
				return errors.New("状态已变化，请刷新。")
			}
			if p.Key == "abandon" {
				r.State = "done"
				r.Detail = "已结束跟踪，不撤销已执行的操作。"
			}
			r.Errors = 0
			r.Updated = max(r.Updated+1, time.Now().UnixMilli())
			data, err := json.Marshal(r)
			if err != nil {
				return err
			}
			_, err = tx.Exec("UPDATE shipments SET data=?,stopped=?,due=1 WHERE id=?", data, p.Key == "stop" || p.Key == "abandon", p.ID)
			return err
		})
		return true, err
	}
	var r shipment
	err := sv.j.transact(func(tx *sql.Tx) error {
		prior, err := readShip(tx.QueryRow("SELECT data,busy,stopped FROM shipments WHERE id=? AND cwd=?", p.ID, p.Project.Cwd))
		if err == nil && prior.State == "preflight" && prior.Stopped && !prior.Busy && prior.Commit == "" {
			r = prior
			return nil
		}
		if err == nil && prior.canPublishCommit() {
			r = prior
			r.Branch = "maestro-release/" + prior.Snapshot.ID
			return nil
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		r, err = shipSource(tx, p)
		return err
	})
	if err != nil {
		return nil, err
	}
	if method == "shipPreview" || r.Commit != "" || r.State == "preflight" {
		if err = sv.shipInspect(ctx, r, "releasePreview", &r); err != nil {
			return nil, err
		}
	}
	if method == "shipPreview" {
		if err = sv.shipInspect(ctx, r, "releaseOrigin", &r); err != nil {
			r.Repo, r.RemoteKey, r.Push = "", "", false
			r.PushDisabledReason = "远端核对失败，仅支持本地提交。" + clipFixText(err.Error())
		}
		return r.view(), nil
	}
	policy := p.Policy
	if !p.Confirmed || policy == nil || !policy.Metadata.valid() || p.Answer != r.Snapshot.Fingerprint || !validFixText(policy.Title, 160) || strings.ContainsAny(policy.Title, "\r\n") || policy.Limit < 0 || policy.Limit > 5 || policy.Resolve && !policy.Reply || policy.Reply && !policy.Review || policy.Trigger && policy.Jenkins == "" {
		return nil, errors.New("请重新核对发布内容和授权。")
	}
	if policy.Jenkins != "" {
		j, err := url.Parse(policy.Jenkins)
		if err != nil || j.User != nil || j.Hostname() == "" || j.RawQuery != "" || j.Fragment != "" || (j.Scheme != "https" && j.Scheme != "http") || !strings.Contains(j.Path, "/job/") {
			return nil, errors.New("请提供无凭据和查询参数的 Jenkins 任务地址。")
		}
	}
	if policy.Archive && r.Template.AIAcceptance {
		return nil, errors.New("自主验收未设置固定命令。请在历史回放中手动添加案例。")
	}
	if policy.Archive && r.Commit == "" && !validFixScope(r.Template.Scope) {
		return nil, errors.New("合并后的修改范围无效或超过 2000 个字符，无法归档。请拆分交付或取消保存回放案例。")
	}
	if policy.Push {
		if err = sv.shipInspect(ctx, r, "releaseOrigin", &r); err != nil {
			return nil, err
		}
		if r.PushDisabledReason != "" {
			return nil, errors.New(r.PushDisabledReason)
		}
		if policy.RemoteKey == "" || policy.RemoteKey != r.RemoteKey || policy.Repo != r.Repo || policy.Branch != r.Branch || !validFixText(policy.Target, 240) || r.MR.URL != "" && r.Target != policy.Target {
			return nil, errors.New("请重新核对仓库和分支。")
		}
		if policy.Limit > 0 && r.NeedsLab {
			return nil, errors.New("此任务需要实机验证，请关闭远端自动返修并逐次核对环境。")
		}
		if policy.Limit > 0 && !validFixScope(r.Template.Scope) {
			return nil, errors.New("修改范围过长，请关闭自动返修。")
		}
	}
	r.shipPolicy = *policy
	if r.Push {
		if err := sv.verifyDelivery(&r); err != nil {
			return nil, err
		}
	}
	previousUpdated := r.Updated
	replacePreflight := r.State == "preflight"
	r.Stopped = false
	r.Errors = 0
	r.State = "commit"
	r.Detail = "已授权，等待核对验收内容。"
	r.Updated = time.Now().UnixMilli()
	data, err := json.Marshal(r)
	if err != nil {
		return nil, err
	}
	err = sv.j.transact(func(tx *sql.Tx) error {
		prior, err := readShip(tx.QueryRow("SELECT data,busy,stopped FROM shipments WHERE id=?", p.ID))
		if err == nil {
			if replacePreflight {
				if prior.State != "preflight" || !prior.Stopped || prior.Busy || prior.Commit != "" || prior.Project.Cwd != r.Project.Cwd || prior.Updated != previousUpdated || prior.Snapshot != r.Snapshot {
					return errors.New("发布记录已变化。")
				}
				_, err = tx.Exec("UPDATE shipments SET data=?,stopped=0,due=1 WHERE id=?", data, r.ID)
				return err
			}
			if prior.Project.Cwd == r.Project.Cwd && prior.canPublishCommit() && r.Push && prior.Title == r.Title && prior.Snapshot == r.Snapshot && prior.Commit == r.Commit && prior.Updated == previousUpdated && prior.Archive == r.Archive {
				prior.shipPolicy = r.shipPolicy
				prior.MetadataKey = r.MetadataKey
				prior.Template = r.Template
				prior.State = "push"
				prior.Stopped = false
				prior.Errors = 0
				prior.Detail = "已授权推送原本地提交。"
				prior.Updated = time.Now().UnixMilli()
				payload, err := json.Marshal(prior)
				if err != nil {
					return err
				}
				_, err = tx.Exec("UPDATE shipments SET data=?,due=1,stopped=0 WHERE id=?", payload, r.ID)
				return err
			}
			if prior.Project.Cwd != r.Project.Cwd || prior.shipPolicy != r.shipPolicy {
				return errors.New("已存在发布任务，请查看发布记录。")
			}
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		_, err = tx.Exec("INSERT INTO shipments(id,cwd,data,due) VALUES(?,?,?,1)", r.ID, r.Project.Cwd, data)
		return err
	})
	if err == nil {
		go sv.stepShip(p.ID)
	}
	return p.ID, err
}

func (sv *server) scheduleShipping(ctx context.Context) {
	ticker := time.NewTicker(3 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		rows, err := sv.j.Query("SELECT id FROM shipments WHERE due>0 AND due<=? AND busy=0 AND stopped=0 ORDER BY due LIMIT 8", time.Now().UnixMilli())
		if err != nil {
			continue
		}
		var ids []string
		for rows.Next() {
			var id string
			if rows.Scan(&id) == nil {
				ids = append(ids, id)
			}
		}
		rows.Close()
		for _, id := range ids {
			go sv.stepShip(id)
		}
		sv.runEvaluations()
	}
}
func (sv *server) stepShip(id string) {
	var r shipment
	err := sv.j.transact(func(tx *sql.Tx) error {
		var err error
		r, err = readShip(tx.QueryRow("SELECT data,busy,stopped FROM shipments WHERE id=? AND due>0 AND due<=? AND busy=0 AND stopped=0", id, time.Now().UnixMilli()))
		if err != nil {
			return err
		}
		_, err = tx.Exec("UPDATE shipments SET busy=1 WHERE id=?", id)
		return err
	})
	if err != nil {
		return
	}
	previous := r.State
	wait, actionErr := sv.advanceShip(&r)
	if actionErr != nil {
		r.Detail = clipFixText(actionErr.Error())
		r.Errors++
		wait = 30
		if previous != "poll" || r.Errors >= 3 {
			r.Stopped = true
		}
	} else {
		r.Errors = 0
	}
	r.Updated = time.Now().UnixMilli()
	if previous != r.State || actionErr != nil {
		r.History = append(r.History, fmt.Sprintf("%s · %s", time.Now().Format("01-02 15:04"), r.Detail))
		if len(r.History) > 30 {
			r.History = r.History[len(r.History)-30:]
		}
	}
	due := r.Updated + int64(wait)*1000
	if r.State == "done" {
		due = 0
	}
	if err := sv.j.saveShipStep(&r, due); err != nil {
		_, _ = sv.j.Exec("UPDATE shipments SET busy=0,stopped=1 WHERE id=? AND busy=1", id)
		log.Printf("保存发布记录失败 %v", err)
		return
	}
	if r.newRepair != nil {
		go sv.driveFix(*r.newRepair)
	}
	if !r.Stopped && wait == 0 && due != 0 {
		go sv.stepShip(id)
	}
}

func (j *journal) saveShipStep(r *shipment, due int64) error {
	data, err := json.Marshal(r)
	if err != nil {
		return err
	}
	return j.transact(func(tx *sql.Tx) error {
		if c := r.newCase; c != nil {
			encoded, err := json.Marshal(c)
			if err != nil {
				return err
			}
			if _, err := tx.Exec("INSERT INTO replay_cases(id,cwd,data) VALUES(?,?,?)", c.ID, r.Project.Cwd, encoded); err != nil {
				return err
			}
		}
		if r.newRepair != nil {
			if err := r.newRepair.insert(tx); err != nil {
				return err
			}
		}
		result, err := tx.Exec("UPDATE shipments SET data=?,busy=0,stopped=stopped OR ?,due=? WHERE id=? AND busy=1 AND (stopped=0 OR ?)", data, r.Stopped, due, r.ID, r.newRepair == nil)
		if err != nil {
			return err
		}
		if n, err := result.RowsAffected(); err != nil || n != 1 {
			return errors.New("发布任务已暂停或状态已改变。")
		}
		return nil
	})
}

func earlierJenkinsBuild(job, link string, number int64) bool {
	base, err := url.Parse(job)
	if err != nil || base.Host == "" {
		return false
	}
	build, err := url.Parse(link)
	if err != nil || build.Scheme != base.Scheme || !strings.EqualFold(build.Host, base.Host) {
		return false
	}
	suffix, ok := strings.CutPrefix(build.EscapedPath(), strings.TrimRight(base.EscapedPath(), "/")+"/")
	if !ok {
		return false
	}
	id, _, _ := strings.Cut(suffix, "/")
	n, err := strconv.ParseInt(id, 10, 64)
	return err == nil && n > 0 && n < number
}

func shippingChecks(checks []checkStatus) ([]string, bool, error) {
	var reasons []string
	running, required := false, 0
	for _, c := range checks {
		if c.Optional || c.State == "SKIPPED" {
			continue
		}
		required++
		switch c.State {
		case "SUCCESS":
		case "FAILURE", "FAILED", "UNSTABLE":
			reasons = append(reasons, c.Name+" "+c.State+" "+c.URL)
		case "QUEUED", "IN_PROGRESS", "PENDING", "PREPARING", "CREATED", "RUNNING", "SCHEDULED", "WAITING_FOR_RESOURCE", "WAITING_FOR_CALLBACK":
			running = true
		default:
			return nil, false, fmt.Errorf("需核对检查 %s 的状态 %s", c.Name, c.State)
		}
	}
	return reasons, required == 0 || running, nil
}

func (sv *server) advanceShip(r *shipment) (int, error) {
	call := func(mode string, out any) error { return sv.shipInspect(context.Background(), *r, mode, out) }
	switch r.State {
	case "preflight":
		return 0, sv.preflightDelivery(r)
	case "commit":
		var info struct {
			Commit, Local string
			Tests         []string
		}
		if err := call("releaseCommit", &info); err != nil {
			return 0, err
		}
		if !commitPattern.MatchString(info.Commit) {
			return 0, errors.New("无法确认提交。")
		}
		if info.Local != "maestro-release/"+r.Snapshot.ID {
			return 0, errors.New("发布分支与修复记录不一致。")
		}
		r.Commit, r.Local = info.Commit, info.Local
		r.State = "done"
		r.Detail = "已签署提交 " + r.Commit
		if r.Push {
			r.State = "push"
		}
		if r.Archive && r.Repair == "" {
			r.archiveCandidate(info.Tests)
		}
		return 0, nil
	case "push":
		var info struct{ URL string }
		if err := call("releasePush", &info); err != nil {
			return 0, err
		}
		r.MR = gitLabVersion{URL: info.URL, Head: r.Commit}
		r.MetadataApplied = true
		r.LastChecked = 0
		r.Checks = nil
		r.JenkinsQueueID, r.JenkinsBuild = 0, 0
		r.State = "poll"
		r.Detail = "已推送 " + r.Commit
		if r.Trigger {
			r.State = "trigger"
		} else if r.Reply && len(r.Pending) > 0 {
			r.State = "reply"
		}
		return 0, nil
	case "trigger":
		if err := call("releaseValidate", &struct{}{}); err != nil {
			return 0, err
		}
		var info struct{ QueueID int64 }
		if err := call("releaseTrigger", &info); err != nil {
			return 0, err
		}
		if info.QueueID <= 0 {
			return 0, errors.New("未能确认 Jenkins 队列项，请核对构建记录。")
		}
		r.JenkinsQueueID = info.QueueID
		r.State = "poll"
		r.Detail = fmt.Sprintf("已请求 Jenkins 构建，队列编号 %d。", info.QueueID)
		if r.Reply && len(r.Pending) > 0 {
			r.State = "reply"
		}
		return 0, nil
	case "reply":
		if !r.Reply || len(r.Pending) == 0 {
			return 0, errors.New("没有已授权的待回复讨论。")
		}
		note := &r.Pending[0]
		var result struct {
			ReplyID       int64
			ReplyBody     string
			ReplyAuthorID int64
			Resolved      bool
		}
		if err := call("releaseReply", &result); err != nil {
			return 0, err
		}
		if note.ReplyID == 0 {
			if result.ReplyID <= 0 || result.Resolved {
				return 0, errors.New("无法确认讨论回复编号，请核对。")
			}
			note.ReplyID = result.ReplyID
			note.ReplyBody = result.ReplyBody
			note.ReplyAuthorID = result.ReplyAuthorID
			r.Handled = append(r.Handled, result.ReplyID)
			if r.Resolve {
				if note.ReplyBody == "" || note.ReplyAuthorID <= 0 {
					return 0, errors.New("已发送回复，但无法确认正文或作者，请手动核对讨论。")
				}
				r.Detail = "已回复讨论 " + note.ID + "，等待核对并标记为已解决。"
				return 0, nil
			}
		} else if !result.Resolved || result.ReplyID != note.ReplyID {
			return 0, errors.New("无法确认讨论已解决，请核对。")
		}
		r.Pending = r.Pending[1:]
		r.Detail = "已处理讨论 " + note.ID + "。"
		if len(r.Pending) == 0 {
			r.State = "poll"
			r.Detail = "已回复本轮处理的讨论。"
		}
		return 0, nil
	case "poll":
		var result struct {
			MR       gitLabVersion
			Checks   []checkStatus
			Threads  []shipNote
			Warnings []string
		}
		if err := call("releasePoll", &result); err != nil {
			return 0, err
		}
		if result.MR.Head != r.Commit || !result.MR.valid() {
			return 0, errors.New("MR 版本不一致。")
		}
		r.MR = result.MR
		r.OpenThreads = len(result.Threads)
		r.LastChecked = time.Now().UnixMilli()
		r.Checks = result.Checks
		if len(result.Warnings) > 0 {
			return 0, errors.New(strings.Join(result.Warnings, " "))
		}
		if r.Jenkins != "" {
			if r.Trigger && r.JenkinsQueueID <= 0 {
				return 0, errors.New("缺少本次 Jenkins 队列编号，请核对构建记录。")
			}
			var status struct {
				checkStatus
				QueueID int64
				Number  int64
			}
			if err := call("releaseJenkins", &status); err != nil {
				return 0, err
			}
			if r.Trigger {
				if status.QueueID != r.JenkinsQueueID || r.JenkinsBuild > 0 && status.Number != r.JenkinsBuild ||
					status.State != "QUEUED" && status.Number <= 0 {
					return 0, errors.New("无法确认 Jenkins 队列和构建编号，请核对。")
				}
				r.JenkinsBuild = status.Number
				r.Checks = slices.DeleteFunc(r.Checks, func(check checkStatus) bool {
					return earlierJenkinsBuild(r.Jenkins, check.URL, status.Number)
				})
			}
			status.Name = "Jenkins"
			r.Checks = append(r.Checks, status.checkStatus)
			if r.Trigger && (status.State == "QUEUED" || status.State == "IN_PROGRESS") {
				r.Detail = "等待本次提交的 Jenkins 构建完成。"
				return 60, nil
			}
		}
		reasons, waiting, err := shippingChecks(r.Checks)
		if err != nil {
			return 0, err
		}
		var pending []shipNote
		seenNotes := make(map[int64]bool)
		seenThreads := make(map[string]bool)
		for _, n := range result.Threads {
			if n.Previous || slices.Contains(r.Handled, n.Last) {
				continue
			}
			if !r.Review {
				continue
			}
			if n.ID == "" || n.Note <= 0 || n.Last <= 0 || n.Line < 0 || seenNotes[n.Note] || seenThreads[n.ID] {
				r.Stopped = true
				r.Detail = "无法唯一确认讨论和原始评论，请核对。"
				return 0, nil
			}
			seenNotes[n.Note], seenThreads[n.ID] = true, true
			location := n.Path
			if location == "" {
				location = "一般讨论"
			}
			if n.Line > 0 {
				location += fmt.Sprintf(":%d", n.Line)
			}
			pending = append(pending, n)
			reasons = append(reasons, fmt.Sprintf("讨论 %s · %s · %s#note_%d\n%s", n.ID, location, r.MR.URL, n.Note, n.Text))
		}
		if len(reasons) == 0 {
			r.Detail = "检查通过，等待人工确认合并。持续跟踪中。"
			if len(result.Threads) > 0 {
				r.Detail = "请核对未解决讨论。"
			} else if waiting {
				r.Detail = "等待本次提交的检查结果。"
			}
			return 60, nil
		}
		if len(r.Repairs) >= r.Limit {
			r.Detail = "需要决策，已达远端返修上限。" + clipFixText(strings.Join(reasons, "\n"))
			r.Stopped = true
			return 0, nil
		}
		spec := r.Template
		spec.GitLab = r.MR
		feedback := "请核实并修复以下 CI 或审阅问题。无法确认时暂停，不得修改外部系统。\n" + strings.Join(reasons, "\n") + "\n原始条件\n" + spec.Acceptance
		if !validFixText(feedback, maxFixAcceptance) {
			r.Stopped = true
			r.Detail = fmt.Sprintf("远端反馈和原始验收条件合计超过 %d 字符，已暂停自动返修。请拆分任务后重试。", maxFixAcceptance)
			return 0, nil
		}
		if strings.Contains(feedback, "…请打开原讨论查看全文。") {
			r.Stopped = true
			r.Detail = "远端信息过长，需人工核对完整讨论。"
			return 0, nil
		}
		spec.Acceptance = feedback
		f := fixRun{ID: uuid.NewString(), Project: r.Project, fixSpec: spec, InheritedDecisions: r.Decisions}
		if r.Recheck != nil {
			f.rememberRequest()
			f.Plan = r.Recheck
			f.Approved = true
			f.resetStages()
		}
		f.begin("preparing")
		r.newRepair = &f
		r.Pending = pending
		for _, n := range pending {
			r.Handled = append(r.Handled, n.Last)
		}
		r.Repair = f.ID
		r.Repairs = append(r.Repairs, f.ID)
		r.State = "repair"
		r.Detail = "已创建独立返修任务。"
		return 5, nil
	case "repair":
		f, err := readFix(sv.j.QueryRow("SELECT data,interventions,stopping FROM fix_runs WHERE id=? AND cwd=?", r.Repair, r.Project.Cwd))
		if err != nil {
			return 0, err
		}
		if f.Phase == "closed" {
			r.Stopped = true
			r.State = "done"
			r.Detail = "返修已结束，未推送。"
			return 0, nil
		}
		if f.Phase != "passed" {
			r.Detail = "等待返修通过验收。"
			if f.Phase == "blocked" {
				r.Detail = "返修需要人工决策。"
			}
			return 5, nil
		}
		r.Snapshot, err = verifiedSource(f, f, "")
		if err != nil {
			return 0, err
		}
		r.Base = f.BaseHead
		r.Decisions = f.decisions()
		r.State = "commit"
		r.Detail = "返修和独立审阅已通过。"
		return 0, nil
	}
	return 0, errors.New("发布状态无效。")
}
