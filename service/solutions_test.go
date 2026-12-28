package main

import (
	"strings"
	"testing"
)

func TestSolutionPlansMatch(t *testing.T) {
	item := batchIssue{Issue: "Implement search", Scope: "src", Acceptance: "Test"}
	p := fixBatchPlan{Compare: true, Agent: "codex", Name: "pair", Base: fixBatchBase{Head: strings.Repeat("a", 40)}, Command: "go test ./...", Parallel: 2, Items: []batchIssue{item, item}}
	if err := p.validate(); err != nil {
		t.Fatal(err)
	}
	p.Items[1].Scope = "."
	if p.validate() == nil {
		t.Fatal("different scope")
	}
	p.Items[1] = item
	p.AutoCheck = true
	if p.validate() == nil {
		t.Fatal("cannot integrate competing solutions")
	}
}
