package main

import (
	"cmp"
	"encoding/json"
	"regexp"
	"slices"
	"strings"
)

type verificationMethod struct {
	Source    string   `json:"source"`
	Topics    []string `json:"topics"`
	Command   string   `json:"command,omitempty"`
	Procedure []string `json:"procedure,omitempty"`
	Passed    int      `json:"passed"`
	Failed    int      `json:"failed"`
	Caught    int      `json:"caught"`
	Matches   []string `json:"matches,omitempty"`
}

var verificationTopics = []struct{ tag, terms string }{
	{"故障切换", "切主|故障转移|高可用|failover|switchover|重连|reconnect|cdc"},
	{"升级", "升级|upgrade|预检|precheck"},
	{"数据迁移", "迁移|migration|postgres|etcd"},
	{"磁盘", "磁盘|disk|盘符"},
	{"分页", "分页|pagination|paging"},
	{"并发", "并发|竞态|race|concurrent|goroutine"},
	{"性能", "性能|压测|吞吐|延迟|benchmark|latency"},
	{"集群", "节点|集群|cluster|node"},
	{"国际化", "国际化|i18n|翻译"},
}

func topicsFor(text string) []string {
	var tags []string
	lower := strings.ToLower(text)
	for _, topic := range verificationTopics {
		for term := range strings.SplitSeq(topic.terms, "|") {
			if strings.Contains(lower, term) {
				tags = append(tags, topic.tag)
				break
			}
		}
	}
	return tags
}

var reusableCommand = regexp.MustCompile(`^(?:go (?:test|vet)(?: (?:-(?:short|race|v|count=[0-9]+)|-run[ =]\^?Test[\w/]+\$?|\./[\w./-]+))+|\./run-ut\.sh [\w.-][\w./-]*_test\.go|make (?:unittest|validate|test|check|lint)|npm (?:test|run (?:lint|check|typecheck))|(?:python3 -m )?pytest [\w.-][\w./-]*\.py)$`)

func safeMethod(command string) string {
	if len(command) > 220 || strings.Contains(strings.ReplaceAll(command, "/...", ""), "..") || !reusableCommand.MatchString(command) {
		return ""
	}
	return command
}

func (r *fixRun) successfulMethod() (verificationMethod, bool) {
	var item verificationMethod
	if r.Phase != "passed" || r.Replay.Batch != "" || r.LocalCheck == nil || r.LocalCheck.ExitCode != 0 || len(r.Coverage) == 0 || r.Plan == nil || !r.Approved {
		return item, false
	}
	for _, row := range r.Coverage {
		if row.State != "passed" {
			return item, false
		}
	}
	item.Source = "maestro"
	item.Command = safeMethod(r.Command)
	item.Topics = topicsFor(r.Issue + "\n" + r.Acceptance + "\n" + r.Plan.Reproduce + "\n" + r.Command)
	item.Passed = 1
	if r.ParentCheck != nil {
		item.Procedure = append(item.Procedure, "对照 MR 第一父提交")
	}
	if r.Plan.Tests != "" {
		item.Procedure = append(item.Procedure, "在基准叠加回归用例")
	}
	if r.Baseline != nil && r.Baseline.ExitCode != 0 {
		item.Caught = 1
		item.Procedure = append(item.Procedure, "基准复现失败，修复后通过")
	}
	if r.Plan.Metrics != "" {
		item.Procedure = append(item.Procedure, "按指标比较多次采样的中位数")
	}
	for _, s := range r.Plan.Stages {
		step := "独立检查"
		if s.Mode == "compare" {
			step = "双版本对照"
		}
		if cmd := safeMethod(s.Command); cmd != "" {
			step += " " + cmd
		}
		item.Procedure = append(item.Procedure, step)
	}
	if r.LabCheck != nil {
		item.Procedure = append(item.Procedure, "单独授权环境回归")
		for _, s := range r.LabResults {
			if s.Parent {
				continue
			}
			if name := map[string]string{"inspect": "检查环境", "deploy": "部署", "restart": "重启", "inject": "故障注入", "verify": "核对部署版本", "restore": "恢复现场"}[s.Kind]; name != "" {
				item.Procedure = append(item.Procedure, name)
			}
		}
	}
	return item, item.Command != "" || len(item.Procedure) > 0
}

func (sv *server) verificationExperience(f *fixRun, inputs []verificationMethod) ([]verificationMethod, error) {
	rows, err := sv.j.Query("SELECT data,interventions,stopping FROM fix_runs WHERE cwd=? AND phase='passed' AND id!=? ORDER BY rowid DESC LIMIT 80", f.Project.Cwd, f.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		run, err := readFix(rows)
		if err != nil {
			return nil, err
		}
		if item, ok := run.successfulMethod(); ok {
			inputs = append(inputs, item)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return rankMethods(inputs, topicsFor(f.Issue+"\n"+f.Acceptance+"\n"+strings.Join(f.decisions(), "\n"))), nil
}

func rankMethods(input []verificationMethod, tags []string) []verificationMethod {
	var list []verificationMethod
	index := map[string]int{}
	for _, item := range input {
		if item.Passed < 1 || item.Command != "" && safeMethod(item.Command) == "" || item.Command == "" && len(item.Procedure) == 0 {
			continue
		}
		key := strings.Join([]string{item.Source, item.Command, strings.Join(item.Procedure, "\n"), strings.Join(item.Topics, "/")}, "\n")
		if i, ok := index[key]; ok {
			list[i].Passed += item.Passed
			list[i].Caught += item.Caught
			list[i].Failed += item.Failed
			continue
		}
		for _, tag := range tags {
			if slices.Contains(item.Topics, tag) {
				item.Matches = append(item.Matches, tag)
			}
		}
		index[key] = len(list)
		list = append(list, item)
	}
	slices.SortStableFunc(list, func(a, b verificationMethod) int {
		return cmp.Or(cmp.Compare(len(b.Matches), len(a.Matches)), cmp.Compare(b.Caught, a.Caught), cmp.Compare(b.Passed*(a.Passed+a.Failed), a.Passed*(b.Passed+b.Failed)), cmp.Compare(b.Passed, a.Passed))
	})
	return list[:min(8, len(list))]
}

func (f *fixRun) experienceContext() string {
	if len(f.Methods) == 0 {
		return "无已核对的历史成功记录。"
	}
	data, _ := json.Marshal(f.Methods)
	return "历史方法只作候选。matches 是场景匹配，passed 和 failed 是观察次数，caught 表示失败后成功的次数。检查本次代码及用例是否适用，说明复用依据。不得直接沿用范围、环境和权限。\n" + string(data)
}
