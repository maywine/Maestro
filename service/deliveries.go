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
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
)

const deliverySchema = `
CREATE TABLE IF NOT EXISTS fix_deliveries(
 check_id TEXT PRIMARY KEY, tree_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL,
 session TEXT NOT NULL DEFAULT '', tree BLOB, created INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT ''
);
CREATE TRIGGER IF NOT EXISTS skip_unverified_delivery AFTER UPDATE OF state ON fix_integrations
 WHEN NEW.state NOT IN ('waiting','running','passed') BEGIN
 UPDATE fix_deliveries SET state='skipped' WHERE check_id=NEW.id AND state='waiting';
END;
CREATE TRIGGER IF NOT EXISTS unlink_delivery_session AFTER DELETE ON session_directory BEGIN
 UPDATE fix_deliveries SET session='' WHERE session=OLD.id;
END;
`

type deliveryInfo struct {
	State   string         `json:"state"`
	Session string         `json:"session,omitempty"`
	Tree    *directoryTree `json:"tree,omitempty"`
	Created int64          `json:"created,omitempty"`
	Detail  string         `json:"detail,omitempty"`
}

func readDelivery(tx *sql.Tx, id string) (*deliveryInfo, error) {
	var d deliveryInfo
	var tree []byte
	err := tx.QueryRow("SELECT state,session,tree,created,detail FROM fix_deliveries WHERE check_id=?", id).Scan(&d.State, &d.Session, &tree, &d.Created, &d.Detail)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if len(tree) > 0 {
		if err := json.Unmarshal(tree, &d.Tree); err != nil {
			return nil, err
		}
	}
	return &d, nil
}

func reserveDelivery(tx *sql.Tx, checkID, state string) (string, error) {
	id := uuid.NewString()
	_, err := tx.Exec("INSERT INTO fix_deliveries(check_id,tree_id,state) VALUES(?,?,?)", checkID, id, state)
	return id, err
}

func (sv *server) deliveryRequest(ctx context.Context, p params, verify bool) (any, error) {
	var work job
	var expected *directoryTree
	var treeID string
	var launch bool
	err := sv.j.transact(func(tx *sql.Tx) error {
		var raw []byte
		err := tx.QueryRow(`SELECT i.result FROM fix_integrations i JOIN fix_batches b ON b.id=i.batch
 WHERE b.cwd=? AND b.id=? AND i.id=? AND i.state='passed'`, p.Project.Cwd, p.ID, p.Operation).Scan(&raw)
		if errors.Is(err, sql.ErrNoRows) {
			return errors.New("请选择本批次已通过的集成验收记录。")
		}
		if err != nil {
			return err
		}
		var result integrationResult
		if err := json.Unmarshal(raw, &result); err != nil {
			return err
		}
		if result.State != "passed" || len(result.Fingerprint) != 64 || result.Fingerprint != p.Key {
			return errors.New("验收内容已变化，请刷新批次。")
		}
		var state string
		err = tx.QueryRow("SELECT tree_id,state FROM fix_deliveries WHERE check_id=?", p.Operation).Scan(&treeID, &state)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if state == "cleaned" {
			return errors.New("交付工作树已清理。请重新集成验收。")
		}
		if verify {
			if state != "ready" {
				return errors.New("交付工作树尚未就绪。")
			}
			d, err := readDelivery(tx, p.Operation)
			if err != nil {
				return err
			}
			runs, err := batchRuns(tx, p.ID, false, 1)
			if err != nil {
				return err
			}
			if len(runs) != 1 || d == nil || d.Tree == nil || d.Tree.ID != treeID {
				return errors.New("缺少交付工作树的基准记录。")
			}
			expected = d.Tree
			work = job{Mode: "fixDeliveryVerify", params: params{Project: runs[0].Project, Operation: treeID, Key: p.Key, Tree: &treeRequest{Head: runs[0].BaseHead, Base: d.Tree.Base}}}
			return nil
		}
		if state == "creating" || state == "ready" {
			return nil
		}
		if err := integrationIdle(tx, p.ID); err != nil {
			return err
		}
		if state == "" {
			treeID, err = reserveDelivery(tx, p.Operation, "creating")
		} else {
			_, err = tx.Exec("UPDATE fix_deliveries SET state='creating',detail='' WHERE check_id=?", p.Operation)
		}
		launch = err == nil
		return err
	})
	if err != nil {
		return nil, err
	}
	if verify {
		raw, err := sv.inspect(ctx, work)
		if err != nil {
			return nil, err
		}
		var verified deliveryInfo
		if json.Unmarshal(raw, &verified) != nil || verified.State != "ready" || verified.Tree == nil || *verified.Tree != *expected {
			return nil, errors.New("无法确认交付工作树的版本和目录。")
		}
		return true, nil
	}
	if launch {
		go sv.runDelivery(p.Operation)
	}
	return treeID, nil
}

func (sv *server) runDelivery(checkID string) {
	if err := sv.createDelivery(checkID); err != nil {
		_, saveErr := sv.j.Exec("UPDATE fix_deliveries SET state='failed',detail=? WHERE check_id=? AND state='creating'", clipFixText(err.Error()), checkID)
		if saveErr != nil {
			log.Printf("保存交付失败记录 %s: %v", checkID, saveErr)
		}
	}
}

func (sv *server) createDelivery(checkID string) error {
	var work job
	var title, agent, summary string
	sourceIssues := map[string]string{}
	err := sv.j.transact(func(tx *sql.Tx) error {
		var batch, name, treeID string
		var sources, raw []byte
		err := tx.QueryRow(`SELECT b.id,b.name,d.tree_id,i.sources,i.result FROM fix_deliveries d
 JOIN fix_integrations i ON i.id=d.check_id JOIN fix_batches b ON b.id=i.batch
 WHERE d.check_id=? AND d.state='creating' AND i.state='passed'`, checkID).Scan(&batch, &name, &treeID, &sources, &raw)
		if err != nil {
			return err
		}
		var ids []string
		var result integrationResult
		if err := json.Unmarshal(sources, &ids); err != nil {
			return err
		}
		if err := json.Unmarshal(raw, &result); err != nil {
			return err
		}
		runs, err := batchRuns(tx, batch, false, -1)
		if err != nil {
			return err
		}
		if len(runs) < 2 || len(ids) < 2 || result.State != "passed" || len(result.Fingerprint) != 64 {
			return errors.New("缺少已通过的集成验收记录。")
		}
		base := runs[0]
		work = job{Mode: "fixBatchDeliver", params: params{ID: batch, Operation: treeID, Project: base.Project, Key: result.Fingerprint, Tree: &treeRequest{Head: base.BaseHead, Base: base.BaseBranch}}}
		var issues []string
		for _, f := range runs {
			if !slices.Contains(ids, f.ID) {
				continue
			}
			source, err := verifiedSource(f, base, batch)
			if err != nil {
				return err
			}
			work.Snapshots = append(work.Snapshots, source)
			sourceIssues[f.ID] = f.Issue
			issues = append(issues, "- "+f.Issue)
		}
		if len(issues) != len(ids) {
			return errors.New("批次与验收记录的任务不一致。")
		}
		agent = base.Agent
		title = fmt.Sprintf("交付 · %s · %d/%d", name, len(ids), len(runs))
		summary = fmt.Sprintf("%s\n基准提交 %s\n已通过集成验收的修复\n%s\n验收命令\n%s\n集成内容指纹 %s\n改动保留在工作树中，尚未提交。提交前请核对变更和目标分支。", title, base.BaseHead, strings.Join(issues, "\n"), base.integrationCommand(), result.Fingerprint)
		return nil
	})
	if err != nil {
		return err
	}
	raw, err := sv.inspect(context.Background(), work)
	if err != nil {
		return err
	}
	var result struct {
		deliveryInfo
		Source string `json:"source"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return err
	}
	if result.State == "stale" {
		return fmt.Errorf("请核对「%s」的来源工作树。%s", sourceIssues[result.Source], result.Detail)
	}
	if result.State == "conflict" {
		return errors.New("重建时发现冲突，请重新集成验收。")
	}
	tree := result.Tree
	if result.State != "ready" || tree == nil || tree.ID != work.Operation || tree.Branch != "maestro/"+tree.ID || tree.Base != work.Tree.Base || !filepath.IsAbs(tree.Cwd) {
		return errors.New("无法核对交付工作树。")
	}
	data, err := json.Marshal(tree)
	if err != nil {
		return err
	}
	return sv.j.transact(func(tx *sql.Tx) error {
		sid := rand.Text()
		entryData := directoryEntry{ID: sid, Project: work.Project, Agent: agent, Tree: tree, Owner: true, Title: title}
		if err := registerDirectoryEntry(tx, entryData); err != nil {
			return err
		}
		s, err := load(tx, sid)
		if err != nil {
			return err
		}
		s.DeliveryID = checkID
		if err := add(tx, &s, entry{Kind: "notice", Body: summary}); err != nil {
			return err
		}
		if err := save(tx, &s); err != nil {
			return err
		}
		_, err = tx.Exec("UPDATE fix_deliveries SET state='ready',tree=?,session=?,created=? WHERE check_id=?", data, sid, time.Now().UnixMilli(), checkID)
		return err
	})
}
