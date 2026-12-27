package main

import (
	"database/sql"
	"strings"
	"testing"
)

func TestFixPromptsKeepDecisionsAcrossRework(t *testing.T) {
	f := &fixRun{}
	f.begin("decision")
	f.end("保留原始记录")
	f.begin("checking")
	f.end("旧验收输出")
	f.begin("decision")
	f.end("只显示当前版本")
	for _, phase := range []string{"implementing", "reviewing", "implementing"} {
		f.begin(phase)
		prompt := f.prompt("本轮记录")
		if !strings.Contains(prompt, "保留原始记录\n只显示当前版本") || strings.Count(prompt, "只显示当前版本") != 1 ||
			strings.Contains(prompt, "旧验收输出") || !strings.Contains(prompt, "本轮记录") {
			t.Fatalf("unexpected %s context %q", phase, prompt)
		}
		f.end("完成")
	}
}

func TestFixVerdictRequiresSeparateFinalLine(t *testing.T) {
	for _, text := range []string{
		"", "MAESTRO_PASS", "说明 MAESTRO_PASS", "评审\nMAESTRO_PASS\nMAESTRO_REWORK", "评审\nMAESTRO_PASS\n补充",
		"说明\nMAESTRO_READY\nMAESTRO_READY", "说明\r\n  MAESTRO_BLOCKED \r\nMAESTRO_PASS",
		"变更\nMAESTRO_REWORK\nMAESTRO_READY", "说明\nMAESTRO_HOST",
	} {
		if verdict, _ := fixVerdict(text); verdict != "" {
			t.Fatalf("unexpected verdict for %q", text)
		}
	}
}

func TestFixVerdictAllowsEnvironmentNames(t *testing.T) {
	for _, example := range []struct{ summary, verdict string }{
		{"已复现并修复 MAESTRO_HOST 读取问题", "MAESTRO_READY"},
		{"原因\r\n已经复现", "MAESTRO_READY"},
		{"已检查 MAESTRO_READY_TIMEOUT 和 MAESTRO_DATA", "MAESTRO_PASS"},
		{"MAESTRO_HOST\n缺少对应的测试", "MAESTRO_REWORK"},
		{"无法读取 MAESTRO_HELPER", "MAESTRO_BLOCKED"},
	} {
		verdict, summary := fixVerdict(example.summary + "\r\n" + example.verdict + "\r\n")
		if verdict != example.verdict || summary != example.summary {
			t.Errorf("unexpected response %q: %q", verdict, summary)
		}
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

func TestVerificationPlanHonorsOriginalLimits(t *testing.T) {
	s := fixSpec{Issue: "issue", Acceptance: "保留原要求", Scope: "src", Agent: "codex", Planning: planningOptions{Kind: "fix"}}
	base := verificationPlan{Kind: "fix", Repository: "current", Reproduce: "复现", Acceptance: "检查异常分支",
		Scope: "src/api", Command: "go test ./src/api", Tests: "src/api/change_test.go", External: "升级后复测"}
	run := fixRun{fixSpec: s, Plan: &base}
	run.rememberRequest()
	for name, change := range map[string]func(*verificationPlan){
		"no check":        func(p *verificationPlan) { p.Command = "true" },
		"other project":   func(p *verificationPlan) { p.Repository = "another" },
		"other path":      func(p *verificationPlan) { p.Scope = "src2" },
		"all paths":       func(p *verificationPlan) { p.Scope = "." },
		"outside":         func(p *verificationPlan) { p.Tests = "src/other_test.go" },
		"production file": func(p *verificationPlan) { p.Tests = "src/api/change.go" },
		"drop lab":        func(p *verificationPlan) { p.External = "" },
	} {
		altered := base
		change(&altered)
		if run.approvePlan(&altered) == nil || run.Approved || run.fixSpec != s {
			t.Fatalf("accepted %s", name)
		}
	}
	if err := run.approvePlan(&base); err != nil || !run.needsLab() || run.original() != s || run.Acceptance != "保留原要求\n检查异常分支" {
		t.Fatalf("approved plan lost evidence or constraints: %v", err)
	}
	if run.approvePlan(&base) == nil {
		t.Fatal("accepted duplicate authorization")
	}
}

func TestVerificationPlanCheckCoverage(t *testing.T) {
	for _, output := range []string{"ok  example 0.1s [no tests to run]", "? example [no test files]", "Ran 0 tests in 0s", "no tests collected"} {
		if !noTestsRan(output) {
			t.Fatal(output)
		}
	}
	if noTestsRan("? example/cli [no test files]\nok  example/api 0.1s") {
		t.Fatal("ignored successful package")
	}
}

func TestAIAcceptanceRequiresSeparateCurrentExecutions(t *testing.T) {
	j, err := openJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.Close()
	sv := &server{j: j}
	s := session{ID: "fix", Turn: "current"}
	task := job{params: params{ID: s.ID, Turn: s.Turn}}
	f := &fixRun{fixSpec: fixSpec{AIAcceptance: true}, Phase: "implementing"}
	output := func(key, command, text string, failed bool) {
		t.Helper()
		err := j.transact(func(tx *sql.Tx) error {
			return add(tx, &s, entry{Key: key, Kind: "tool", Body: command + "\n" + text, Execution: &commandExecution{OutputBytes: len(text), Failed: failed}})
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	before, after := "缺少第 2 条记录", "完整返回 2 条记录"
	summary := "**验收方案**：检查分页\n修复前输出：" + before + "\n修复后输出：" + after
	reject := func() {
		t.Helper()
		if err := sv.checkAcceptanceEvidence(f, task, summary); err == nil || f.Reproduction != "" {
			t.Fatal("accepted unrelated or unsuccessful evidence")
		}
	}
	output("old/1", "run", before, true)
	output("current/1", "run", after, false)
	reject()
	output("current/2", "run", before, true)
	output("old/2", "run", after, false)
	output("current/2", "run", after, false)
	output("current/3", after, "无关输出", false)
	output("current/4", "run", after, true)
	output("current/empty", "run", after+"\nno tests collected", false)
	reject()
	output("current/5", "run", after, false)
	if err := sv.checkAcceptanceEvidence(f, task, summary); err != nil || f.Reproduction != before {
		t.Fatalf("missing evidence %v, %q", err, f.Reproduction)
	}
	task.Turn = "next"
	if err := sv.checkAcceptanceEvidence(f, task, summary); err == nil {
		t.Fatal("reused previous verification output")
	}
	output("next/1", "run", after, false)
	if err := sv.checkAcceptanceEvidence(f, task, "验收方案：检查分页\n修复后输出："+after); err != nil {
		t.Fatal(err)
	}
}
