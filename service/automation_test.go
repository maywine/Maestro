package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func automationJournal(t *testing.T) (*journal, project) {
	t.Helper()
	dir := t.TempDir()
	j, err := openJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { j.Close() })
	return j, project{Cwd: dir}
}

func TestArchiveAndShipmentCommitTogether(t *testing.T) {
	j, project := automationJournal(t)
	r := shipment{ID: "release", Project: project, State: "commit", Template: fixSpec{Scope: "src"}}
	data, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = j.Exec("INSERT INTO shipments(id,cwd,data,due,busy) VALUES(?,?,?,1,1)", r.ID, project.Cwd, data); err != nil {
		t.Fatal(err)
	}
	if _, err = j.Exec("CREATE TRIGGER fail_step BEFORE UPDATE ON shipments BEGIN SELECT RAISE(ABORT,'write error'); END"); err != nil {
		t.Fatal(err)
	}
	r.State, r.Commit = "done", strings.Repeat("a", 40)
	r.archiveCandidate([]string{"src/a_test.go"})
	if j.saveShipStep(&r, 0) == nil {
		t.Fatal("expected write failure")
	}
	var count int
	if err = j.QueryRow("SELECT count(*) FROM replay_cases").Scan(&count); err != nil || count != 0 {
		t.Fatalf("orphan archive %d %v", count, err)
	}
	if _, err = j.Exec("DROP TRIGGER fail_step"); err != nil {
		t.Fatal(err)
	}
	r.archiveCandidate([]string{"src/a_test.go"})
	if err = j.saveShipStep(&r, 0); err != nil {
		t.Fatal(err)
	}
	catalog, err := j.replayCatalog(project.Cwd)
	if err != nil || len(catalog.Cases) != 1 || catalog.Cases[0].Fixed != r.Commit || catalog.Cases[0].Tests != "src/a_test.go" {
		t.Fatalf("invalid archive %+v %v", catalog.Cases, err)
	}
}

func TestEvaluationScheduleOnlyAdvancesWithReplay(t *testing.T) {
	j, project := automationJournal(t)
	c := replayCase{ID: uuid.NewString(), Acceptance: "test"}
	plan := replayPlan{Cases: []string{c.ID}, Variants: []replayVariant{{Agent: "codex"}}}
	encoded := func(v any) []byte {
		data, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	exec := func(query string, args ...any) {
		if _, err := j.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO replay_cases(id,cwd,data) VALUES(?,?,?)", c.ID, project.Cwd, encoded(c))
	exec("INSERT INTO replay_batches VALUES('original',?,1,?)", project.Cwd, encoded(plan))
	exec("INSERT INTO evaluations VALUES(?,?,'original',24,1,'original','')", project.Cwd, encoded(project))
	now := time.Now()
	for _, operation := range []string{"INSERT ON replay_members", "UPDATE OF latest ON evaluations"} {
		exec("CREATE TRIGGER fail_evaluation BEFORE " + operation + " BEGIN SELECT RAISE(ABORT,'write error'); END")
		if _, err := j.scheduleEvaluationAt(now); err == nil || !strings.Contains(err.Error(), "write error") {
			t.Fatal("expected failure", operation)
		}
		var intact bool
		err := j.QueryRow(`SELECT latest='original' AND due=1 AND detail!='' AND (SELECT count(*) FROM replay_batches)=1
 AND NOT EXISTS(SELECT 1 FROM fix_runs) AND NOT EXISTS(SELECT 1 FROM replay_members) FROM evaluations`).Scan(&intact)
		if err != nil || !intact {
			t.Fatalf("partial evaluation %s %v", operation, err)
		}
		exec("DROP TRIGGER fail_evaluation")
		now = now.Add(time.Hour)
	}
	id, err := j.scheduleEvaluationAt(now)
	if err != nil {
		t.Fatal(err)
	}
	var linked bool
	err = j.QueryRow(`SELECT e.latest=? AND e.due>1 AND e.detail='' FROM evaluations e
 JOIN replay_batches b ON b.id=e.latest JOIN replay_members m ON m.batch=b.id JOIN fix_runs f ON f.id=m.run`, id).Scan(&linked)
	if err != nil || !linked {
		t.Fatalf("missing evaluation %s %v", id, err)
	}
	if _, err = j.scheduleEvaluation(); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("duplicate evaluation", err)
	}
}

func TestFailedEvaluationDoesNotStarveOtherProjects(t *testing.T) {
	j, a := automationJournal(t)
	b := project{Cwd: t.TempDir()}
	exec := func(query string, args ...any) {
		if _, err := j.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	for i, p := range []project{a, b} {
		c := replayCase{ID: uuid.NewString(), Acceptance: "test"}
		batch := uuid.NewString()
		data, _ := json.Marshal(c)
		plan, _ := json.Marshal(replayPlan{Cases: []string{c.ID}, Variants: []replayVariant{{Agent: "codex"}}})
		raw, _ := json.Marshal(p)
		exec("INSERT INTO replay_cases(id,cwd,data,archived) VALUES(?,?,?,1)", c.ID, p.Cwd, data)
		exec("INSERT INTO replay_batches VALUES(?,?,1,?)", batch, p.Cwd, plan)
		exec("INSERT INTO evaluations VALUES(?,?,?,24,?,'','')", p.Cwd, raw, batch, i+1)
	}
	now := time.Now()
	for range 2 {
		if _, err := j.scheduleEvaluationAt(now); err == nil || !strings.Contains(err.Error(), "归档") {
			t.Fatalf("expected archived case: %v", err)
		}
	}
	exec("UPDATE replay_cases SET archived=0 WHERE cwd=?", b.Cwd)
	if _, err := j.scheduleEvaluationAt(now.Add(29 * time.Second)); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("retried too early: %v", err)
	}
	now = now.Add(30 * time.Second)
	if _, err := j.scheduleEvaluationAt(now); err == nil || !strings.Contains(err.Error(), "归档") {
		t.Fatalf("expected first project to fail again: %v", err)
	}
	id, err := j.scheduleEvaluationAt(now)
	if err != nil {
		t.Fatal(err)
	}
	var cwd string
	if err := j.QueryRow("SELECT cwd FROM replay_batches WHERE id=?", id).Scan(&cwd); err != nil || cwd != b.Cwd {
		t.Fatalf("wrong project %q %v", cwd, err)
	}
	var retry int64
	if err := j.QueryRow("SELECT cwd,retry_at FROM evaluation_retries").Scan(&cwd, &retry); err != nil || cwd != a.Cwd || retry != now.Add(time.Minute).UnixMilli() {
		t.Fatalf("unexpected retry %q %d %v", cwd, retry, err)
	}
	var count int
	if err := j.QueryRow("SELECT count(*) FROM evaluation_retries").Scan(&count); err != nil || count != 1 {
		t.Fatalf("unexpected retry count %d %v", count, err)
	}
}

func TestWaitingAutomaticIntegrationHasPriorityOverSubset(t *testing.T) {
	j, project := automationJournal(t)
	sv := server{j: j}
	batch := uuid.NewString()
	ids := []string{uuid.NewString(), uuid.NewString(), uuid.NewString()}
	err := j.transact(func(tx *sql.Tx) error {
		for _, id := range ids {
			f := fixRun{ID: id, Batch: batch, Project: project, Tree: &directoryTree{ID: id}, fixSpec: fixSpec{Command: "true"}}
			f.begin("verifying")
			f.last().Fingerprint = strings.Repeat("a", 64)
			f.conclude("passed", "ok")
			if err := f.insert(tx); err != nil {
				return err
			}
			if _, err := tx.Exec("INSERT INTO fix_batch_members VALUES(?,?)", id, batch); err != nil {
				return err
			}
		}
		return scheduleIntegration(tx, batch, ids, true)
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = j.Exec("CREATE TRIGGER reject_manual BEFORE INSERT ON fix_integrations BEGIN SELECT RAISE(ABORT,'manual started'); END"); err != nil {
		t.Fatal(err)
	}
	p := params{ID: batch, Operation: uuid.NewString(), Project: project, CheckIDs: ids[:2], Message: message{Text: "true"}}
	if _, err = sv.startIntegration(p, false); err == nil || !strings.Contains(err.Error(), "已安排自动集成验收") {
		t.Fatal("manual check preempted scheduled integration", err)
	}
}

func TestOnlyEarlierBuildsOfTriggeredJobAreSuperseded(t *testing.T) {
	job := "https://ci.test/jenkins/job/team/job/unit/"
	for link, want := range map[string]bool{
		job + "2/console": true, job + "3/": false, job + "4/": false,
		"https://other.test/jenkins/job/team/job/unit/2/": false,
		job + "job/other/2/":                              false, job + "lastFailedBuild": false,
	} {
		if earlierJenkinsBuild(job, link, 3) != want {
			t.Error(link)
		}
	}
}
