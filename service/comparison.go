package main

import (
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

type failureFinding struct {
	Case     string `json:"case"`
	Reason   string `json:"reason"`
	Category string `json:"category"`
}

type metricRule struct {
	Name      string  `json:"name"`
	Unit      string  `json:"unit"`
	Direction string  `json:"direction"`
	Tolerance float64 `json:"tolerance"`
}

type metricComparison struct {
	metricRule
	Before    float64 `json:"before"`
	After     float64 `json:"after"`
	Regressed bool    `json:"regressed"`
}

type checkComparison struct {
	Failures []failureFinding   `json:"failures"`
	Metrics  []metricComparison `json:"metrics"`
}

var casePatterns = []*regexp.Regexp{
	regexp.MustCompile(`^--- FAIL: (.+?)(?: \([0-9.]+s\))?$`),
	regexp.MustCompile(`^(?:FAILED|ERROR) (\S+)(?: - (.*))?$`),
	regexp.MustCompile(`^not ok [0-9]+ - (.+)$`),
	regexp.MustCompile(`^FAIL: (\S+)(?: \((.+)\))?$`),
}
var resultNoise = regexp.MustCompile(`^(?:FAIL(?:\s|$)|=== |--- PASS: |ok\s|\? +\S+ +\[no test files\]|duration_ms: |# (?:duration_ms|tests|fail|pass|suites|skipped|cancelled|todo) |MAESTRO_METRIC )`)
var testTime = regexp.MustCompile(`\s+\([0-9.]+(?:ms|s)\)$`)
var assertLine = regexp.MustCompile(`^(\S+\.(?:go|py|ts|js)):\d+(:\d+)?:\s*`)
var logTimestamp = regexp.MustCompile(`^\d{4}[-/]\d\d[-/]\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?Z?\s+`)

func failuresOf(c *checkEvidence) []failureFinding {
	findings := []failureFinding{}
	if c.ExitCode == 0 {
		return findings
	}
	var current *failureFinding
	var fallback []string
	for line := range strings.SplitSeq(c.Output, "\n") {
		line = logTimestamp.ReplaceAllString(strings.TrimSpace(line), "")
		if line == "" || resultNoise.MatchString(line) {
			continue
		}
		var match []string
		for _, pattern := range casePatterns {
			if match = pattern.FindStringSubmatch(line); match != nil {
				break
			}
		}
		if match != nil {
			entry := failureFinding{Case: match[1]}
			if len(match) > 2 {
				entry.Reason = match[2]
			}
			findings = append(findings, entry)
			current = &findings[len(findings)-1]
			continue
		}
		line = assertLine.ReplaceAllString(testTime.ReplaceAllString(line, ""), "$1: ")
		if current == nil {
			fallback = append(fallback, line)
		} else {
			current.Reason = strings.TrimSpace(current.Reason + "\n" + line)
		}
	}
	if len(findings) == 0 {
		findings = append(findings, failureFinding{Case: fmt.Sprintf("exit %d", c.ExitCode), Reason: strings.Join(fallback, "\n")})
	}
	return findings
}

func classifyFailures(before, after *checkEvidence) []failureFinding {
	left, right := failuresOf(before), failuresOf(after)
	for i, item := range right {
		right[i].Category = "new"
		index := slices.Index(left, item)
		if index >= 0 {
			right[i].Category = "existing"
			left = slices.Delete(left, index, index+1)
		} else if before.ExitCode != 0 && (strings.HasPrefix(item.Case, "exit ") || slices.ContainsFunc(left, func(f failureFinding) bool { return f.Case == item.Case || strings.HasPrefix(f.Case, "exit ") })) {
			right[i].Category = "changed"
		}
	}
	for _, item := range left {
		item.Category = "absent"
		right = append(right, item)
	}
	return right
}

var metricToken = regexp.MustCompile(`^[\p{L}\p{N}_.%/-]{1,64}$`)

func parseMetricRules(text string) ([]metricRule, error) {
	var rules []metricRule
	seen := map[string]bool{}
	for line := range strings.SplitSeq(strings.TrimSpace(text), "\n") {
		row := strings.Fields(line)
		if len(row) == 0 {
			continue
		}
		if len(row) != 4 || !metricToken.MatchString(row[0]) || !metricToken.MatchString(row[1]) || seen[row[0]] || row[2] != "lower" && row[2] != "higher" || len(rules) >= 16 {
			return nil, errors.New("每行填写指标名、单位、lower 或 higher、容许退化百分比。名称不得重复，最多 16 项。")
		}
		tol, err := strconv.ParseFloat(row[3], 64)
		if err != nil || math.IsNaN(tol) || tol < 0 || tol > 10000 || row[2] == "higher" && tol > 100 {
			return nil, errors.New("请核对性能指标容许退化百分比。")
		}
		seen[row[0]] = true
		rules = append(rules, metricRule{row[0], row[1], row[2], tol})
	}
	return rules, nil
}

func metricValue(output string, rule metricRule) (float64, error) {
	var samples []float64
	for line := range strings.SplitSeq(output, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 || fields[0] != "MAESTRO_METRIC" || fields[1] != rule.Name {
			continue
		}
		if len(fields) != 4 || fields[3] != rule.Unit {
			return 0, fmt.Errorf("指标 %s 格式或单位不一致。", rule.Name)
		}
		value, err := strconv.ParseFloat(fields[2], 64)
		if err != nil || math.IsNaN(value) || math.IsInf(value, 0) || value < 0 {
			return 0, fmt.Errorf("指标 %s 数值无效。", rule.Name)
		}
		samples = append(samples, value)
	}
	if len(samples) == 0 {
		return 0, fmt.Errorf("缺少指标 %s，请核对实际输出。", rule.Name)
	}
	slices.Sort(samples)
	i := len(samples) / 2
	if len(samples)%2 == 0 {
		return samples[i-1] + (samples[i]-samples[i-1])/2, nil
	}
	return samples[i], nil
}

func compareChecks(before, after *checkEvidence, metrics string) (*checkComparison, error) {
	diff := &checkComparison{Failures: classifyFailures(before, after), Metrics: []metricComparison{}}
	rules, err := parseMetricRules(metrics)
	if err != nil {
		return diff, err
	}
	var warnings []error
	for _, rule := range rules {
		old, err := metricValue(before.Output, rule)
		if err != nil {
			warnings = append(warnings, fmt.Errorf("对照版本%w", err))
			continue
		}
		value, err := metricValue(after.Output, rule)
		if err != nil {
			warnings = append(warnings, fmt.Errorf("当前版本%w", err))
			continue
		}
		regressed := value > old*(1+rule.Tolerance/100)
		if rule.Direction == "higher" {
			regressed = value < old*(1-rule.Tolerance/100)
		}
		diff.Metrics = append(diff.Metrics, metricComparison{rule, old, value, regressed})
		if regressed {
			warnings = append(warnings, fmt.Errorf("性能退化 %s 从 %g 到 %g %s，超过 %g%% 容差。", rule.Name, old, value, rule.Unit, rule.Tolerance))
		}
	}
	return diff, errors.Join(warnings...)
}

func (diff *checkComparison) summary() string {
	if diff == nil {
		return ""
	}
	var rows []string
	for _, f := range diff.Failures {
		kind := map[string]string{"existing": "基准已有", "new": "新增失败", "changed": "原因待确认", "absent": "本轮未出现"}[f.Category]
		rows = append(rows, kind+" "+f.Case+" "+f.Reason)
	}
	for _, m := range diff.Metrics {
		rows = append(rows, fmt.Sprintf("%s %g → %g %s (%s，容差 %g%%，退化 %t)", m.Name, m.Before, m.After, m.Unit, m.Direction, m.Tolerance, m.Regressed))
	}
	return strings.Join(rows, "\n")
}

func (f *fixRun) assessCandidate() error {
	var err error
	f.Analysis, err = assessPair(f.Baseline, f.LocalCheck, f.Plan.Metrics, f.Plan.Tests != "" || f.Plan.Failure != "")
	return err
}

func assessPair(before, after *checkEvidence, metrics string, expectedFailure bool) (*checkComparison, error) {
	if before == nil || after == nil {
		return nil, errors.New("缺少基准或本轮验收证据。")
	}
	diff, err := compareChecks(before, after, metrics)
	if err != nil {
		return diff, err
	}
	if after.ExitCode != 0 && before.ExitCode != 0 && !expectedFailure {
		for _, item := range diff.Failures {
			if item.Category == "existing" {
				return diff, errors.New("基准和修复版本出现相同失败。已记录基准问题，未启动自动返修。")
			}
			if item.Category == "changed" {
				return diff, errors.New("两版均有失败，无法确认原因。请核对归因后继续。")
			}
		}
	}
	return diff, nil
}
