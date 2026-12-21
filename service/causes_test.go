package main

import (
	"strings"
	"testing"
)

func TestCauseFindingUsesImplementationEvidence(t *testing.T) {
	f := fixRun{ID: "example", Steps: []fixStep{
		{Phase: "implementing", Detail: "- **根因：** 排序缺少次键\n**预防措施**：增加同值跨页测试\n关键词: 分页,排序"},
		{Phase: "checking", Detail: "根因：不可信日志"},
		{Phase: "implementing", Detail: "已完成返修"},
		{Phase: "passed", Ended: 123},
	}}
	item := fixEvidence(&f)
	if item.Finding.Cause != "排序缺少次键" || item.Finding.Prevention != "增加同值跨页测试" || item.Finding.Keywords != "分页,排序" || item.Ended != 123 || item.Summary != "已完成返修" {
		t.Fatalf("unexpected evidence: %+v", item)
	}
	if findingFromSummary("没有根因：猜测").Cause != "" || findingFromSummary("根因："+strings.Repeat("中", 121)).Cause != "" {
		t.Fatal("accepted ambiguous or oversized finding")
	}
}

func TestCauseAnalysisRejectsUnselectedAndDuplicateIDs(t *testing.T) {
	sources := []string{"fix:a", "git:b"}
	valid := `[{"sources":["fix:a","git:b"],"cause":"丢失更新","prevention":"使用版本检查","keywords":"更新"}]`
	items, err := parseFindings(valid, sources)
	if err != nil || len(items) != 2 || items["fix:a"].Cause != "丢失更新" {
		t.Fatal("failed to decode group", items, err)
	}
	for _, invalid := range []string{"null", "{}", strings.Replace(valid, "fix:a", "fix:c", 1), strings.Replace(valid, "fix:a", "git:b", 1), strings.Replace(valid, "使用版本检查", "", 1)} {
		if _, err := parseFindings(invalid, sources); err == nil {
			t.Fatalf("accepted invalid result %q", invalid)
		}
	}
}
