package main

import (
	"strings"
	"testing"
)

func TestFailureFindings(t *testing.T) {
	before := checkEvidence{ExitCode: 1, Output: "--- FAIL: TestDisk (0.01s)\n    disk_test.go:12: expected 5 got 3\nFAILED file.py::old - OSError\nFAILED file.py::changed - first"}
	after := checkEvidence{ExitCode: 1, Output: "--- FAIL: TestDisk (0.02s)\n    disk_test.go:18: expected 5 got 3\nFAILED file.py::changed - second\nnot ok 3 - new case"}
	rows := classifyFailures(&before, &after)
	if len(rows) != 5 || rows[0].Category != "existing" || rows[1].Category != "changed" || rows[2].Category != "new" || rows[3].Category != "absent" {
		t.Fatal(rows)
	}
}

func TestMetricEvidence(t *testing.T) {
	before := checkEvidence{Output: "MAESTRO_METRIC latency ms\n"}
	after := checkEvidence{Output: "MAESTRO_METRIC latency 11 ms\nMAESTRO_METRIC throughput 200 ops/s"}
	rules := "latency ms lower 10\nthroughput ops/s higher 5"
	for _, output := range []string{before.Output, "", "MAESTRO_METRIC latency NaN ms", "MAESTRO_METRIC latency 0 s"} {
		before.Output = output
		if _, err := compareChecks(&before, &after, "latency ms lower 10"); err == nil {
			t.Fatal(output)
		}
	}
	before.Output = "MAESTRO_METRIC latency 100 ms\nMAESTRO_METRIC latency 10 ms\nMAESTRO_METRIC latency 4 ms\nMAESTRO_METRIC throughput 220 ops/s"
	diff, err := compareChecks(&before, &after, rules)
	if err == nil || !strings.Contains(err.Error(), "throughput") || diff.Metrics[0].Before != 10 || diff.Metrics[0].Regressed || !diff.Metrics[1].Regressed {
		t.Fatal(diff, err)
	}
	for _, rule := range []string{"latency ms bad 10", "latency ms higher -1", "latency ms higher NaN", rules + "\n" + rules} {
		if _, err := parseMetricRules(rule); err == nil {
			t.Fatal(rule)
		}
	}
}
