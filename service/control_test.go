package main

import (
	"database/sql"
	"testing"
)

func TestControlScopeAndTurn(t *testing.T) {
	j, project := automationJournal(t)
	sv := server{j: j}
	s := session{ID: "one", Agent: "codex", Project: project, State: "waiting", Turn: "now", Requests: []question{{Key: "request"}}}
	if err := j.transact(func(tx *sql.Tx) error { return save(tx, &s) }); err != nil {
		t.Fatal(err)
	}
	data, err := sv.dispatch(t.Context(), "control.v1.list", params{Project: project})
	if err != nil || len(data.([]activity)) != 1 || data.([]activity)[0].Requests[0].Key != "request" {
		t.Fatal(data, err)
	}
	if rows, err := j.activities("/other"); err != nil || len(rows) != 0 {
		t.Fatal(rows, err)
	}
	if _, err := sv.dispatch(t.Context(), "control.v1.answer", params{ID: s.ID, Turn: "old", Operation: "a"}); err == nil {
		t.Fatal("stale answer")
	}
	if _, err := sv.dispatch(t.Context(), "control.v1.deleteSession", params{ID: s.ID}); err == nil {
		t.Fatal("unlisted method")
	}
}
