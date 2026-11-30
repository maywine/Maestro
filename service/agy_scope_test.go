package main

import (
	"database/sql"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func TestAgyScopeResolvesTerminalDirectoryBeforeListing(t *testing.T) {
	dir := t.TempDir()
	db, err := sql.Open("sqlite", filepath.Join(dir, "conversation_summaries.db"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`CREATE TABLE conversation_summaries(conversation_id TEXT,workspace_uris TEXT);
 INSERT INTO conversation_summaries VALUES ('acp','["file:///project%20A"]'),('terminal',''),('older',''),('cached','[]'),('unknown','');`)
	if err != nil {
		t.Fatal(err)
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	lines := `{"conversationId":"terminal","workspace":"/project A","display":"ignored"}
{"conversationId":"older","workspace":"/project B","display":"ignored"}
{"conversationId":"terminal","workspace":"/project B","display":"resumed"}
`
	if err = os.WriteFile(filepath.Join(dir, "history.jsonl"), []byte(lines), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Mkdir(filepath.Join(dir, "cache"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(dir, "cache", "last_conversations.json"), []byte(`{"/project A":"cached"}`), 0600); err != nil {
		t.Fatal(err)
	}
	ids := []string{"acp", "terminal", "older", "cached", "unknown", "protocol-only"}
	for cwd, want := range map[string]map[string]bool{
		"/project A": {"acp": true, "terminal": true, "older": false, "cached": true, "unknown": false},
		"/project B": {"acp": false, "terminal": false, "older": true, "cached": false, "unknown": false},
	} {
		got, err := agyScope(dir, cwd, ids)
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s: got %v, want %v", cwd, got, want)
		}
	}
}

func TestAgySessionRequiresOneWriter(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "conversations"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "conversations", "original.db"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	owner, err := acquireAgySession(dir, "original", 0)
	if err != nil || owner == nil {
		t.Fatalf("acquire: %v", err)
	}
	if extra, err := acquireAgySession(dir, "original", 100*time.Millisecond); err == nil || extra != nil {
		t.Fatal("second owner admitted")
	}
	time.AfterFunc(50*time.Millisecond, func() { owner.Close() })
	next, err := acquireAgySession(dir, "original", time.Second)
	if err != nil || next == nil {
		t.Fatalf("reacquire: %v", err)
	}
	next.Close()
}
