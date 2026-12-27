package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

type criterionResult struct {
	Index     int    `json:"index"`
	Criterion string `json:"criterion"`
	State     string `json:"state"`
	Evidence  string `json:"evidence"`
}

func (f *fixRun) criteria() []criterionResult {
	rows := []criterionResult{}
	for line := range strings.SplitSeq(f.Acceptance, "\n") {
		if text := strings.TrimSpace(line); text != "" {
			rows = append(rows, criterionResult{Index: len(rows) + 1, Criterion: text, State: "unverified"})
		}
	}
	return rows
}

func (f *fixRun) coveragePrompt() string {
	data, _ := json.Marshal(f.criteria())
	return "逐条判断以下验收条件。结论前用单独一行输出 MAESTRO_COVERAGE 加空格和 JSON 数组。示例 MAESTRO_COVERAGE [{\"index\":1,\"state\":\"passed\",\"evidence\":\"测试名和观察结果\"}]。每项一次。state 只允许 passed、failed、not_run、unverified。evidence 记录实际证据或缺口，不能仅写通过。缺少证据不得放行。\nMAESTRO_CRITERIA " + string(data) + "\n"
}

func (f *fixRun) recordCoverage(raw string) error {
	f.Coverage = f.criteria()
	var items []criterionResult
	found := false
	for line := range strings.SplitSeq(raw, "\n") {
		if data, ok := strings.CutPrefix(strings.TrimSpace(line), "MAESTRO_COVERAGE "); ok {
			if found || len(data) > 64000 || json.Unmarshal([]byte(data), &items) != nil {
				return errors.New("审阅证据格式不完整，请核对审阅会话。")
			}
			found = true
		}
	}
	seen := map[int]bool{}
	for _, item := range items {
		if item.Index <= 0 || item.Index > len(f.Coverage) || seen[item.Index] || !validFixText(item.Evidence, 1000) ||
			(item.State != "passed" && item.State != "failed" && item.State != "not_run" && item.State != "unverified") {
			return errors.New("验收证据缺少来源、序号重复或状态无效。")
		}
		if item.State == "passed" {
			switch strings.ToLower(strings.TrimSpace(item.Evidence)) {
			case "通过", "已通过", "pass", "passed", "ok", "成功", "true", "0":
				return errors.New("请提供实际的用例名称和观察结果。")
			}
		}
		seen[item.Index] = true
		item.Criterion = f.Coverage[item.Index-1].Criterion
		f.Coverage[item.Index-1] = item
	}
	for _, item := range f.Coverage {
		if item.State != "passed" {
			return fmt.Errorf("验收条件 %d 未获证实。%s", item.Index, item.Evidence)
		}
	}
	return nil
}
