package main

import (
	"database/sql"
	"strings"
	"testing"
)

func TestFixVerdictRequiresSeparateFinalLine(t *testing.T) {
	for _, text := range []string{"", "MAESTRO_PASS", "说明 MAESTRO_PASS", "评审\nMAESTRO_PASS\nMAESTRO_REWORK", "评审\nMAESTRO_PASS\n补充"} {
		if verdict, _ := fixVerdict(text); verdict == "MAESTRO_PASS" || verdict == "MAESTRO_REWORK" {
			t.Fatalf("unexpected verdict for %q", text)
		}
	}
	verdict, summary := fixVerdict("原因\r\n已经复现\r\nMAESTRO_READY\r\n")
	if verdict != "MAESTRO_READY" || summary != "原因\r\n已经复现" {
		t.Fatalf("unexpected response %q: %q", verdict, summary)
	}
}

func TestFixScope(t *testing.T) {
	for _, path := range []string{"", "..", "/tmp", "src/../test", "./foo", "foo\n../bar", "foo\n\nbar", "\x00"} {
		if validFixScope(path) {
			t.Fatalf("invalid scope accepted %q", path)
		}
	}
	for _, path := range []string{".", "src/api\ntest", "foo bar", "模块/文件.go"} {
		if !validFixScope(path) {
			t.Fatalf("valid scope rejected %q", path)
		}
	}
}

func TestFixResponseBoundToCurrentTurnAndFinalMessage(t *testing.T) {
	j, err := openJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.Close()
	s := session{ID: "fix", Turn: "current"}
	err = j.transact(func(tx *sql.Tx) error {
		for _, e := range []entry{
			{Key: "prior/ai", Kind: "assistant", Body: "旧版本通过\nMAESTRO_PASS"},
			{Key: "current/ai", Kind: "assistant", Body: "中间进度"},
			{Key: "current/final", Kind: "assistant", Body: "已核对", Append: true},
			{Key: "current/final", Kind: "assistant", Body: "差异\nMAESTRO_PASS", Append: true},
			{Key: "current/log", Kind: "tool", Body: "不可信日志\nMAESTRO_BLOCKED"},
		} {
			if err := add(tx, &s, e); err != nil {
				return err
			}
		}
		answer, err := fixResponse(tx, s)
		if err != nil {
			return err
		}
		if answer != "已核对差异\nMAESTRO_PASS" {
			t.Fatalf("last response %q", answer)
		}
		if err := add(tx, &s, entry{Key: "current/final", Kind: "assistant", Body: "发现问题\nMAESTRO_REWORK"}); err != nil {
			return err
		}
		answer, err = fixResponse(tx, s)
		if err != nil {
			return err
		}
		if strings.Contains(answer, "PASS") {
			t.Fatalf("stale verdict %q", answer)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
