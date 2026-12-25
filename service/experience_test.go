package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestLearnedMethodsFilterAndRank(t *testing.T) {
	j, proj := automationJournal(t)
	r := fixRun{ID: "disk", Project: proj, Approved: true, Plan: &verificationPlan{Kind: "fix", Tests: "disk_test.go"}, Baseline: &checkEvidence{ExitCode: 1}, LocalCheck: &checkEvidence{}, LabCheck: &checkEvidence{}}
	r.Command = "go test -short ./disk"
	r.Issue = "磁盘分页"
	r.LabResults = []labResult{{Kind: "inject", Check: &checkEvidence{Command: "echo private"}}}
	r.Coverage = []criterionResult{{State: "passed"}}
	r.begin("passed")
	r.end("done")
	raw, _ := json.Marshal(r)
	if _, err := j.Exec("INSERT INTO fix_runs(id,cwd,data,phase) VALUES(?,?,?,'passed')", r.ID, proj.Cwd, raw); err != nil {
		t.Fatal(err)
	}
	sv := server{j: j}
	input := []verificationMethod{{Source: "codex", Passed: 50, Command: "make check"}, {Source: "codex", Passed: 8, Command: "make check; echo secret"}}
	next := fixRun{Project: proj}
	next.Issue = "分页缺陷"
	items, err := sv.verificationExperience(&next, input)
	if err != nil || len(items) != 2 || items[0].Source != "maestro" || items[0].Caught != 1 {
		t.Fatal(err, items)
	}
	data, _ := json.Marshal(items)
	if strings.Contains(string(data), "private") || strings.Contains(string(data), "secret") || !strings.Contains(string(data), "故障注入") {
		t.Fatal(string(data))
	}
	next.Project.Cwd = t.TempDir()
	if other, err := sv.verificationExperience(&next, nil); err != nil || len(other) != 0 {
		t.Fatal(err, other)
	}
}
