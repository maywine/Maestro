package main

import (
	"errors"
	"fmt"
	"strings"
)

type verificationStage struct {
	Name    string `json:"name"`
	Command string `json:"command"`
	Mode    string `json:"mode"`
	Metrics string `json:"metrics,omitempty"`
}

type stageRun struct {
	Name         string           `json:"name"`
	Parent       *checkEvidence   `json:"parent,omitempty"`
	Baseline     *checkEvidence   `json:"baseline,omitempty"`
	Candidate    *checkEvidence   `json:"candidate,omitempty"`
	MRComparison *checkComparison `json:"mrComparison,omitempty"`
	Analysis     *checkComparison `json:"analysis,omitempty"`
}

func (p *verificationPlan) validateStages(mr bool) error {
	if len(p.Stages) > 7 {
		return errors.New("最多可添加七个后续检查。")
	}
	used := map[string]bool{}
	commands := map[string]bool{strings.TrimSpace(p.Command): true}
	total := len(p.Command)
	for _, s := range p.Stages {
		total += len(s.Command)
		if !validFixText(s.Name, 64) || s.Name != strings.TrimSpace(s.Name) || strings.ContainsAny(s.Name, "\n\r") || used[s.Name] || !validFixText(s.Command, 16000) || emptyCheck(s.Command) || commands[strings.TrimSpace(s.Command)] || total > 48000 {
			return errors.New("请核对后续检查。名称和命令必须唯一，命令合计不能超过 48000 字节。")
		}
		if s.Mode != "compare" && (s.Mode != "candidate" || p.Kind != "fix") {
			return errors.New("仅修复任务可选择只检查修复版。")
		}
		if s.Metrics != "" && (s.Mode != "compare" || p.Kind != "fix" && !mr) {
			return errors.New("性能指标需要两个可对照的版本。")
		}
		if _, err := parseMetricRules(s.Metrics); err != nil {
			return err
		}
		used[s.Name], commands[strings.TrimSpace(s.Command)] = true, true
	}
	return nil
}

func (f *fixRun) resetStages() {
	f.StageRuns = nil
	for _, s := range f.Plan.Stages {
		f.StageRuns = append(f.StageRuns, stageRun{Name: s.Name})
	}
}

func (sv *server) stageCheck(f *fixRun, stage verificationStage, phase, expected string) (*checkEvidence, error) {
	f.stageName = stage.Name
	_, _, err := sv.startFixStage(f, phase, "")
	f.stageName = ""
	if err != nil {
		return nil, err
	}
	probe := *f
	probe.Command = stage.Command
	result, err := sv.inspectFixAt(&probe, expected)
	if err != nil {
		return nil, err
	}
	if result.ExitCode == nil || *result.ExitCode < 0 || result.Fingerprint == "" {
		return nil, errors.New("缺少有效退出码或版本。")
	}
	if phase == "parent" && (f.ParentCheck == nil || result.Fingerprint != f.ParentCheck.Fingerprint) ||
		phase == "baseline" && (f.Baseline == nil || result.Fingerprint != f.Baseline.Fingerprint) ||
		phase == "checking" && result.Fingerprint != expected {
		return nil, errors.New("阶段之间的受验版本不一致。")
	}
	f.last().Fingerprint = result.Fingerprint
	f.last().ExitCode = result.ExitCode
	f.end(result.Output)
	c := &checkEvidence{stage.Command, f.last().Detail, *result.ExitCode, result.Fingerprint}
	switch c.ExitCode {
	case 75, 126, 127:
		return c, errors.New("检查环境或命令不可用。")
	}
	if c.ExitCode == 0 && noTestsRan(result.Output) {
		return c, errors.New("没有执行目标用例。")
	}
	return c, nil
}

func (sv *server) baselineStages(f *fixRun, expected string) error {
	for i, stage := range f.Plan.Stages {
		if stage.Mode == "candidate" {
			continue
		}
		row := &f.StageRuns[i]
		var err error
		if f.ParentCheck != nil {
			row.Parent, err = sv.stageCheck(f, stage, "parent", expected)
			if err != nil {
				return fmt.Errorf("%s 父提交检查失败。%w", stage.Name, err)
			}
		}
		row.Baseline, err = sv.stageCheck(f, stage, "baseline", expected)
		if err != nil {
			return fmt.Errorf("%s 基准检查失败。%w", stage.Name, err)
		}
		if row.Parent != nil {
			row.MRComparison, err = compareChecks(row.Parent, row.Baseline, stage.Metrics)
			if err != nil && f.readOnly() {
				return fmt.Errorf("%s：%w", stage.Name, err)
			}
		}
		if f.readOnly() && row.Baseline.ExitCode != 0 {
			return fmt.Errorf("%s 核查失败，请查看执行记录。", stage.Name)
		}
	}
	return nil
}

func (sv *server) candidateStages(f *fixRun) (bool, error) {
	if len(f.StageRuns) != len(f.Plan.Stages) {
		return false, errors.New("阶段与验收方案不一致。")
	}
	for i, stage := range f.Plan.Stages {
		row := &f.StageRuns[i]
		var err error
		row.Candidate, err = sv.stageCheck(f, stage, "checking", f.LocalCheck.Fingerprint)
		if err != nil {
			return false, fmt.Errorf("%s：%w", stage.Name, err)
		}
		if stage.Mode == "compare" {
			row.Analysis, err = assessPair(row.Baseline, row.Candidate, stage.Metrics, false)
			if err != nil {
				return false, fmt.Errorf("%s：%w", stage.Name, err)
			}
		}
		if row.Candidate.ExitCode != 0 {
			return false, nil
		}
	}
	return true, nil
}

func (f *fixRun) stageEvidence() string {
	var lines []string
	for _, row := range f.StageRuns {
		lines = append(lines, "阶段 "+row.Name)
		for _, item := range []struct {
			name  string
			check *checkEvidence
		}{{"第一父提交", row.Parent}, {"基准", row.Baseline}, {"修复后", row.Candidate}} {
			if c := item.check; c != nil {
				lines = append(lines, fmt.Sprintf("%s命令 %s\n退出码 %d\n%s", item.name, c.Command, c.ExitCode, c.Output))
			}
		}
		lines = append(lines, row.MRComparison.summary(), row.Analysis.summary())
	}
	return strings.Join(lines, "\n")
}
