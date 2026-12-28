package main

import (
	"database/sql"
	"strings"
	"testing"
)

func TestWorkflowDependencies(t *testing.T) {
	j, proj := automationJournal(t)
	sv := server{j: j}
	node := workflowStep{Prompt: "test", Agent: "codex"}
	join := workflowStep{Prompt: "join", Agent: "agy", Depends: []int{1, 2}}
	p := params{Operation: "one", Confirmed: true, Project: proj, Workflow: &workflow{Parallel: 2, Steps: []workflowStep{node, node, join}}}
	list, err := sv.workflows(p)
	if err != nil {
		t.Fatal(err)
	}
	w := list[0]
	err = j.transact(func(tx *sql.Tx) error {
		jobs, err := w.advance(tx)
		if err != nil || len(jobs) != 2 || w.Steps[2].Session != "" {
			t.Fatalf("%v %v", jobs, err)
		}
		for _, job := range jobs {
			s, err := load(tx, job.ID)
			if err != nil {
				return err
			}
			s.State, s.Outcome = "idle", "completed"
			if err = add(tx, &s, entry{Kind: "assistant", Body: "summary"}); err != nil {
				return err
			}
			if err = save(tx, &s); err != nil {
				return err
			}
		}
		jobs, err = w.advance(tx)
		if err != nil || len(jobs) != 1 || strings.Count(jobs[0].Message.Text, "summary") != 2 {
			t.Fatalf("%v %v", jobs, err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	p.Workflow.Steps[0].Depends = []int{1}
	if _, err := sv.workflows(p); err == nil {
		t.Fatal("cycle")
	}
	w = workflow{Steps: []workflowStep{{Status: "failed"}, {Status: "pending", Depends: []int{1}}}}
	if jobs, err := w.advance(nil); err != nil || len(jobs) != 0 || w.Steps[1].Status != "blocked" || !w.Done {
		t.Fatal(w)
	}
}
