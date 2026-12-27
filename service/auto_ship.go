package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"time"
)

type mrMetadata struct {
	Title        string `json:"title,omitempty"`
	Description  string `json:"description,omitempty"`
	Reviewers    string `json:"reviewers,omitempty"`
	Assignees    string `json:"assignees,omitempty"`
	Labels       string `json:"labels,omitempty"`
	Milestone    string `json:"milestone,omitempty"`
	RemoveSource bool   `json:"removeSource,omitempty"`
	Squash       bool   `json:"squash,omitempty"`
}

func (m mrMetadata) valid() bool {
	for i, value := range []string{m.Title, m.Milestone, m.Reviewers, m.Assignees, m.Labels} {
		limit := []int{240, 240, 500, 500, 500}[i]
		if value != "" && (!validFixText(value, limit) || strings.ContainsAny(value, "\n\r")) {
			return false
		}
	}
	for _, names := range []string{m.Reviewers, m.Assignees, m.Labels} {
		if names == "" {
			continue
		}
		if strings.Count(names, ",") >= 12 {
			return false
		}
		for part := range strings.SplitSeq(names, ",") {
			if strings.TrimSpace(part) == "" {
				return false
			}
		}
	}
	return m.Description == "" || validFixText(m.Description, 8000)
}

func (sv *server) proposeDelivery(f *fixRun) {
	if f.Plan == nil || f.readOnly() || f.Plan.Repository != "current" || f.Batch != "" || f.Team != "" || f.Planning.Delivery != "mr" && f.Plan.MR == nil {
		return
	}
	draft := shipment{Project: f.Project, Base: f.BaseHead, MR: f.GitLab}
	draft.Branch = "maestro-release/" + f.ID
	if err := sv.shipInspect(context.Background(), draft, "releaseOrigin", &draft); err != nil || draft.Repo == "" || draft.RemoteKey == "" || draft.PushDisabledReason != "" {
		f.DeliveryProblem = "无法确认可推送的 GitLab origin。通过验收后可手动核对。"
		return
	}
	title := []rune(strings.Join(strings.Fields(f.Issue), " "))
	draft.Title = "fix: " + string(title[:min(len(title), 120)])
	if f.Plan.MR != nil {
		draft.Metadata = *f.Plan.MR
	}
	draft.Push = true
	f.Destination = &draft.shipPolicy
}

func (f *fixRun) authorizeDelivery(policy *shipPolicy) error {
	dest := f.Destination
	if policy == nil || dest == nil || !policy.Push || policy.Branch != dest.Branch || policy.RemoteKey != dest.RemoteKey || policy.Repo != dest.Repo || dest.Target != "" && dest.Target != policy.Target ||
		!validFixText(policy.Target, 240) || !validFixText(policy.Title, 160) || strings.ContainsAny(policy.Target+policy.Title, "\r\n") || !policy.Metadata.valid() || policy.Limit != 0 || policy.Review || policy.Reply || policy.Resolve || policy.Archive {
		return errors.New("请核对自动交付目标、提交说明和 MR 属性。")
	}
	if policy.Trigger && policy.Jenkins == "" {
		return errors.New("触发构建需要 Jenkins 地址。")
	}
	if policy.Jenkins != "" {
		u, err := url.Parse(policy.Jenkins)
		if err != nil || u.User != nil || u.Hostname() == "" || u.RawQuery != "" || u.Fragment != "" || u.Scheme != "https" && u.Scheme != "http" || !strings.Contains(u.Path, "/job/") {
			return errors.New("请检查 Jenkins 任务地址。")
		}
	}
	f.AutoShip = policy
	return nil
}

func (f *fixRun) enqueueDelivery(tx *sql.Tx) error {
	r, err := shipSource(tx, params{ID: f.ID, Project: f.Project})
	if err != nil {
		return err
	}
	r.shipPolicy = *f.AutoShip
	r.State = "preflight"
	r.Detail = "已通过验收，等待复核发布授权。"
	r.Updated = time.Now().UnixMilli()
	data, err := json.Marshal(r)
	if err != nil {
		return err
	}
	_, err = tx.Exec("INSERT INTO shipments(id,cwd,data,due) VALUES(?,?,?,1)", r.ID, r.Project.Cwd, data)
	return err
}

func (sv *server) verifyDelivery(r *shipment) error {
	var target struct{ MetadataKey string }
	if err := sv.shipInspect(context.Background(), *r, "releaseTarget", &target); err != nil {
		return err
	}
	r.MetadataKey = target.MetadataKey
	if r.Jenkins != "" {
		return sv.shipInspect(context.Background(), *r, "releasePreflight", &struct{}{})
	}
	return nil
}

func (sv *server) preflightDelivery(r *shipment) error {
	destination := *r
	destination.Repo = ""
	destination.RemoteKey = ""
	if err := sv.shipInspect(context.Background(), *r, "releaseOrigin", &destination); err != nil {
		return err
	}
	if destination.PushDisabledReason != "" || r.RemoteKey == "" || r.Repo != destination.Repo || r.RemoteKey != destination.RemoteKey || r.Branch != destination.Branch || r.Target != destination.Target {
		return errors.New("仓库或分支与授权不符，已停止自动发布。")
	}
	if err := sv.verifyDelivery(r); err != nil {
		return err
	}
	r.State = "commit"
	r.Detail = "目标和 MR 属性已核对，等待签署提交。"
	return nil
}
