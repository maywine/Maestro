package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"time"
)

type message struct {
	Text   string          `json:"text"`
	Images json.RawMessage `json:"images"`
}

type modelPreference struct {
	Model  string `json:"model"`
	Effort string `json:"effort,omitempty"`
}

type params struct {
	Workflow   *workflow           `json:"workflow,omitempty"`
	Joint      *jointPlan          `json:"joint,omitempty"`
	Lab        *labOperation       `json:"lab,omitempty"`
	Permit     labPermit           `json:"permit,omitzero"`
	Plan       *verificationPlan   `json:"plan,omitempty"`
	Policy     *shipPolicy         `json:"policy,omitempty"`
	Evaluation *evaluationSchedule `json:"evaluation,omitempty"`

	CheckIDs           []string         `json:"checkIds,omitempty"`
	FixBatch           *fixBatchPlan    `json:"fixBatch,omitempty"`
	IncludeGit         bool             `json:"includeGit,omitempty"`
	CauseIDs           []string         `json:"causeIds,omitempty"`
	ReplayCase         *replayCase      `json:"replayCase,omitempty"`
	ReplayPlan         *replayPlan      `json:"replayPlan,omitempty"`
	Archived           bool             `json:"archived,omitempty"`
	Fix                *fixSpec         `json:"fix,omitempty"`
	Revision           int              `json:"revision,omitempty"`
	Directory          []directoryEntry `json:"directory,omitempty"`
	ExpectedNativeTurn string           `json:"expectedNativeTurn,omitempty"`
	Routine            *routineSpec     `json:"routine,omitempty"`
	Tree               *treeRequest     `json:"tree,omitempty"`
	Preference         *modelPreference `json:"preference,omitempty"`
	ID                 string           `json:"id"`
	Operation          string           `json:"operation"`
	Project            project          `json:"project"`
	Agent              string           `json:"agent"`
	Native             string           `json:"nativeId"`
	Turn               string           `json:"turn"`
	After              int64            `json:"after"`
	Key                string           `json:"key"`
	Answer             string           `json:"answer"`
	Confirmed          bool             `json:"confirmed"`
	Message            message          `json:"message"`
	PreviousText       string           `json:"previousText,omitempty"`
	Cursor             string           `json:"cursor,omitempty"`
}
type job struct {
	Shipping        *shipment           `json:"ship,omitempty"`
	Snapshots       []integrationSource `json:"snapshots,omitempty"`
	CauseSources    []string            `json:"-"`
	MeasureUsage    bool                `json:"measureUsage,omitempty"`
	LiteralPrompt   bool                `json:"literalPrompt,omitempty"`
	FromQueue       bool                `json:"-"`
	GoalAction      goalAction          `json:"goalAction,omitempty"`
	GoalResumeOnly  bool                `json:"goalResumeOnly,omitempty"`
	GoalNeedsResume bool                `json:"goalNeedsResume,omitempty"`
	GoalCheckpoint  *goalCheckpoint     `json:"goalCheckpoint,omitempty"`
	ServiceTier     string              `json:"serviceTier,omitempty"`
	params
	BusyDirectories []string     `json:"busyDirectories,omitempty"`
	Effort          string       `json:"effort,omitempty"`
	Model           string       `json:"model,omitempty"`
	CodexStatus     *codexStatus `json:"codexStatus,omitempty"`
	AgyStatus       *agentStatus `json:"agyStatus,omitempty"`
	Mode            string       `json:"mode"`
	NativeTurn      string       `json:"nativeTurn,omitempty"`
	Inspect         bool         `json:"inspectNative,omitempty"`
}
type packet struct {
	NewRun         bool            `json:"newRun,omitempty"`
	Release        bool            `json:"release,omitempty"`
	Entries        []entry         `json:"entries,omitempty"`
	GoalCheckpoint *goalCheckpoint `json:"goalCheckpoint,omitempty"`
	Note           string          `json:"note,omitempty"`
	ServiceTier    string          `json:"serviceTier,omitempty"`
	Key            string          `json:"key"`
	Model          string          `json:"model,omitempty"`
	CodexStatus    *codexStatus    `json:"codexStatus,omitempty"`
	AgyStatus      *agentStatus    `json:"agyStatus,omitempty"`
	Type           string          `json:"type"`
	Native         string          `json:"nativeId"`
	NativeTurn     string          `json:"nativeTurn"`
	Entry          entry           `json:"entry"`
	Question       question        `json:"question"`
	Result         json.RawMessage `json:"result"`
	Error          string          `json:"error"`
	Uncertain      bool            `json:"uncertain"`
}
type control struct {
	Preference *modelPreference `json:"preference,omitempty"`
	NativeTurn string           `json:"nativeTurn,omitempty"`
	Message    *message         `json:"message,omitempty"`
	Type       string           `json:"type"`
	Key        string           `json:"key,omitempty"`
	Answer     string           `json:"answer,omitempty"`
}
type pendingSteer struct {
	message
	queuedKey  string
	preference *modelPreference
}
type task struct {
	finished chan struct{}
	queueKey string
	steers   map[string]pendingSteer
	input    chan control
	cancel   context.CancelFunc
}
type server struct {
	j          *journal
	worker     string
	mu         sync.Mutex
	tasks      map[string]*task
	agyOpening sync.Map
}

func (sv *server) workerCommand(ctx context.Context) *exec.Cmd {
	if runtime := os.Getenv("MAESTRO_ELECTRON"); runtime != "" {
		cmd := exec.CommandContext(ctx, runtime, sv.worker)
		cmd.Env = append(os.Environ(), "ELECTRON_RUN_AS_NODE=1")
		return cmd
	}
	return exec.CommandContext(ctx, "node", "--experimental-strip-types", sv.worker)
}

func (sv *server) inspect(ctx context.Context, j job) (json.RawMessage, error) {
	timeout := 90 * time.Second
	if j.Mode == "fixBatchDeliver" || strings.HasPrefix(j.Mode, "release") {
		timeout = 6 * time.Minute
	}
	if j.Mode == "jointCheck" {
		timeout = 80 * time.Minute
	}
	if j.Mode == "fixBatchCheck" || j.Mode == "fixInspect" && runsCheck(j.Key) {
		timeout = 32 * time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := sv.workerCommand(ctx)
	data, err := json.Marshal(j)
	if err != nil {
		return nil, err
	}
	cmd.Stdin = bytes.NewReader(append(data, '\n'))
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	output, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("协议适配器退出: %w %s", err, stderr.String())
	}
	var p packet
	if err = json.Unmarshal(output, &p); err != nil {
		return nil, err
	}
	if p.Type != "done" {
		return nil, errors.New(p.Error)
	}
	return p.Result, nil
}

func (sv *server) receipt(id string) (string, string, string, error) {
	var sid, method, digest string
	err := sv.j.QueryRow("SELECT session,method,digest FROM operations WHERE id=?", id).Scan(&sid, &method, &digest)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", "", nil
	}
	return sid, method, digest, err
}
func active(state string) bool {
	return slices.Contains([]string{"connecting", "waiting", "running", "stopping", "recovering"}, state)
}

func (sv *server) steerResult(ctx context.Context, op string) (string, error) {
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		var result sql.NullString
		if err := sv.j.QueryRowContext(ctx, "SELECT error FROM steer_results WHERE operation=?", op).Scan(&result); err != nil {
			return "", err
		}
		if result.Valid {
			return result.String, nil
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-ticker.C:
		}
	}
}
func mutationSession(q queryer, method string, p params) (session, error) {
	s, err := load(q, p.ID)
	if errors.Is(err, sql.ErrNoRows) && (method == "send" || method == "clear" || method == "agyGoal") {
		s = session{ID: p.ID, Agent: p.Agent, Project: p.Project, Native: p.Native, State: "idle", Imported: p.Native != ""}
	} else if err != nil {
		return s, err
	}
	if s.Project.Cwd != p.Project.Cwd || s.Agent != p.Agent {
		return s, errors.New("项目或 Agent 与原会话不同")
	}
	if method != "withdraw" && method != "editQueued" && s.Turn != p.Turn {
		return s, errors.New("轮次已变化，请查看当前状态")
	}
	return s, nil
}

func (sv *server) hasOperation(p params, method, digest string) (bool, error) {
	id, m, d, err := sv.receipt(p.Operation)
	if id != "" && (id != p.ID || m != method || d != digest) {
		return false, errors.New("操作 ID 冲突")
	}
	return id != "", err
}

func (sv *server) mutate(ctx context.Context, method string, p params) error {
	if p.Operation == "" || p.ID == "" {
		return errors.New("缺少会话或操作 ID")
	}
	encoded, _ := json.Marshal(p)
	digest := fmt.Sprintf("%x", sha256.Sum256(encoded))
	var goalNote, missingThread string
	statusQuery := method == "send" && parseGoalAction(p.Message.Text) == "status"
	if p.Agent == "codex" && (statusQuery || (method == "acknowledge" && p.Confirmed) || method == "clear") {
		if seen, err := sv.hasOperation(p, method, digest); seen || err != nil {
			return err
		}
		s, err := mutationSession(sv.j, method, p)
		if err != nil {
			return err
		}
		if statusQuery || (s.unboundGoal() != "" && (method == "acknowledge" || s.State == "idle")) {
			result, err := sv.readGoal(ctx, s, p)
			if err != nil {
				return err
			}
			if statusQuery {
				goalNote = result.Note
			} else {
				missingThread = result.MissingThread
			}
		}
	}
	sv.mu.Lock()
	defer sv.mu.Unlock()
	if seen, err := sv.hasOperation(p, method, digest); seen || err != nil {
		return err
	}
	var next job
	var command control
	t := sv.tasks[p.ID]
	err := sv.j.transact(func(tx *sql.Tx) error {
		s, err := mutationSession(tx, method, p)
		if err != nil {
			return err
		}
		if err := checkFixMutation(tx, s, method); err != nil {
			return err
		}
		if t != nil && (method == "withdraw" || method == "editQueued" || method == "promoteQueued") {
			if t.queueKey == p.Key && p.Key != "" {
				return errors.New("正在核对这条队首消息，请等待回执或先停止生成")
			}
			for _, pending := range t.steers {
				if pending.queuedKey == p.Key {
					return errors.New("此消息正在追加到当前轮次")
				}
			}
		}
		switch method {
		case "clear":
			if candidate := s.unboundGoal(); candidate != "" && candidate != missingThread {
				return errors.New("请先核对原生目标，使用 /goal pause 暂停或 /goal clear 清除目标后再重置上下文")
			}
			if s.State != "idle" || t != nil || (s.Imported && !p.Confirmed) {
				return errors.New("请先结束或核对当前任务，再重置上下文")
			}
			var waiting bool
			if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM queued_messages WHERE id=?)", s.ID).Scan(&waiting); err != nil {
				return err
			}
			if waiting {
				return errors.New("请先处理排队消息，再重置上下文")
			}
			if p.Message.Text != "" {
				if err := defaultDirectoryEntry(tx, &s); err != nil {
					return err
				}
				if _, err := tx.Exec("UPDATE session_directory SET title=?,named=1 WHERE id=?", p.Message.Text, s.ID); err != nil {
					return err
				}
			}
			s = session{ID: s.ID, Project: s.Project, Agent: s.Agent, State: "idle", Model: s.Model, Effort: s.Effort, ServiceTier: s.ServiceTier,
				Turn: p.Operation, Seq: s.Seq, ContextStart: s.Seq + 1, ContextTitle: p.Message.Text}
		case "send", "agyGoal":
			if goalNote != "" {
				if err := add(tx, &s, entry{Key: p.Operation + "/user", Kind: "user", Body: p.Message.Text}); err != nil {
					return err
				}
				err = add(tx, &s, entry{Key: p.Operation + "/goal", Kind: "notice", Body: goalNote})
			} else {
				next, command, err = dispatchSessionMessage(tx, &s, p, t, method)
			}
			if err != nil {
				return err
			}
		case "enqueue":
			if active(s.State) && s.GoalAction.manages() {
				s.QueuePaused = true
			}
			if s.State == "unknown" || (s.Imported && !active(s.State) && !p.Confirmed) {
				return errors.New("请先核对远端任务")
			}
			var images []json.RawMessage
			if len(p.Message.Images) > 0 {
				if err := json.Unmarshal(p.Message.Images, &images); err != nil {
					return err
				}
			}
			if strings.TrimSpace(p.Message.Text) == "" && len(images) == 0 {
				return errors.New("缺少消息")
			}
			if _, err := tx.Exec("INSERT INTO queued_messages VALUES(?,?,?,?,?)", s.ID, p.Operation, encoded, queuePreview(p.Message.Text), len(images)); err != nil {
				return err
			}
		case "editQueued":
			item, err := readQueued(tx, s.ID, p.Key)
			if err != nil {
				return err
			}
			if item.Message.Text != p.PreviousText {
				return errors.New("消息已被修改，请重新打开编辑")
			}
			item.Message.Text = strings.TrimSpace(p.Message.Text)
			if item.Message.Text == "" && (len(item.Message.Images) == 0 || string(item.Message.Images) == "[]" || string(item.Message.Images) == "null") {
				return errors.New("缺少消息")
			}
			payload, err := json.Marshal(item)
			if err != nil {
				return err
			}
			if _, err := tx.Exec("UPDATE queued_messages SET payload=?,preview=? WHERE id=? AND operation=?", payload, queuePreview(item.Message.Text), s.ID, p.Key); err != nil {
				return err
			}
		case "withdraw":
			result, err := tx.Exec("DELETE FROM queued_messages WHERE id=? AND operation=?", s.ID, p.Key)
			if err != nil {
				return err
			}
			n, err := result.RowsAffected()
			if err != nil {
				return err
			}
			if n == 0 {
				return errors.New("此消息已开始或已撤回")
			}
		case "acknowledge":
			if !p.Confirmed || s.State != "unknown" {
				return errors.New("请先检查远端任务")
			}
			s.State = "idle"
			acknowledgeAgyGoal(&s)
			note := "已手动核对远端任务。"
			if missingThread != "" && s.unboundGoal() == missingThread {
				s.forgetGoal()
				note = "Codex 已确认原生会话不存在。已解除关联，可以继续聊天或重置上下文。"
			} else if s.GoalCheckpoint != nil {
				s.GoalCheckpoint.Checked = true
			}
			s.Outcome = "checked"
			if s.GoalNeedsResume {
				s.Outcome = "goalNeedsResume"
			}
			if err := add(tx, &s, entry{Kind: "notice", Body: note}); err != nil {
				return err
			}
		case "resumeQueue":
			if s.GoalNeedsResume {
				return errors.New("请先使用 /goal resume 恢复目标，或使用 /goal pause 暂停目标后继续队列")
			}
			if s.Imported && !p.Confirmed {
				return errors.New("请先核对原生会话")
			}
			if s.State != "idle" && !(s.State == "unknown" && p.Confirmed) {
				return errors.New("请先核对远端轮次")
			}
			if s.State == "unknown" {
				acknowledgeAgyGoal(&s)
				s.State = "idle"
			}
			s.QueuePaused = false
			s.QueueReason = ""
		case "steer", "promoteQueued", "codexCommand", "answerQuestion", "switchModel":
			if method == "switchModel" {
				if p.ExpectedNativeTurn == "" || p.ExpectedNativeTurn != s.NativeTurn || p.Native != s.Native {
					return errors.New("原生轮次已变化，未切换本轮模型")
				}
				if p.Preference == nil || strings.TrimSpace(p.Preference.Model) == "" {
					return errors.New("请选择模型")
				}
			}
			if method == "answerQuestion" && (p.ExpectedNativeTurn == "" || p.ExpectedNativeTurn != s.NativeTurn) {
				return errors.New("原生轮次已变化，请核对当前任务后再提交回答")
			}
			if t == nil || s.Agent != "codex" || (method != "codexCommand" && s.NativeTurn == "") || s.Compacting || (s.State != "running" && s.State != "waiting") {
				return errors.New("此轮已结束或尚不能追加消息")
			}
			if len(t.steers) >= cap(t.input) || len(t.input) == cap(t.input) {
				return errors.New("请等待上一条追加消息的回执")
			}
			if method == "promoteQueued" {
				item, err := readQueued(tx, s.ID, p.Key)
				if err != nil {
					return err
				}
				p.Message = item.Message
			}
			if _, err := tx.Exec("INSERT INTO steer_results(operation) VALUES(?)", p.Operation); err != nil {
				return err
			}
			command = control{Type: "steer", Key: p.Operation, NativeTurn: s.NativeTurn, Message: &p.Message}
			if method == "codexCommand" {
				command.Type = method
			} else if method == "switchModel" {
				command.Type = "codexCommand"
				command.Preference = p.Preference
			}
		case "answer":
			if t == nil || s.State != "waiting" {
				return errors.New("请求已经结束")
			}
			i := slices.IndexFunc(s.Requests, func(q question) bool { return q.Key == p.Key })
			if i < 0 {
				return errors.New("请求已经处理")
			}
			q := s.Requests[i]
			valid := q.FreeText && len(p.Answer) <= 64000
			for _, opt := range q.Options {
				valid = valid || opt.ID == p.Answer
			}
			if !valid {
				return errors.New("请选择有效回答")
			}
			s.Requests = slices.Delete(s.Requests, i, i+1)
			if len(s.Requests) == 0 {
				s.State = "running"
			}
			command = control{Type: "answer", Key: p.Key, Answer: p.Answer}
		case "stop":
			if t == nil || s.State == "stopping" {
				return errors.New("本轮已经结束或正在停止")
			}
			if p.Key != "" && !slices.ContainsFunc(s.Requests, func(q question) bool { return q.Key == p.Key && q.Picker }) {
				return errors.New("该选择已结束")
			}
			command = stopSession(&s)
		}
		if goalNote == "" {
			if err := recordState(tx, &s); err != nil {
				return err
			}
		}
		if err := save(tx, &s); err != nil {
			return err
		}
		_, err = tx.Exec("INSERT INTO operations VALUES(?,?,?,?)", p.Operation, p.ID, method, digest)
		return err
	})
	if err != nil {
		return err
	}
	if next.Mode == "send" {
		sv.launch(next)
	} else if method == "enqueue" || method == "resumeQueue" || method == "withdraw" || method == "editQueued" {
		return sv.drainLocked(p.ID)
	} else if command.Type != "" {
		if command.Type == "steer" || command.Type == "codexCommand" {
			pending := pendingSteer{message: p.Message, preference: command.Preference}
			if method == "promoteQueued" {
				pending.queuedKey = p.Key
			}
			t.steers[p.Operation] = pending
		}
		sv.deliver(t, command)
	}
	return nil
}

func stopSession(s *session) control {
	s.QueuePaused = true
	s.State = "stopping"
	s.Requests = nil
	return control{Type: "stop"}
}

func (sv *server) deliver(t *task, c control) {
	select {
	case t.input <- c:
	default:
		t.cancel()
	}
}
func (sv *server) change(id string, fn func(*sql.Tx, *session) error) error {
	return sv.j.transact(func(tx *sql.Tx) error {
		s, err := load(tx, id)
		if err != nil {
			return err
		}
		if err = fn(tx, &s); err != nil {
			return err
		}
		return save(tx, &s)
	})
}
func (sv *server) process(j job, t *task, p packet) error {
	sv.mu.Lock()
	defer sv.mu.Unlock()
	admit := t.queueKey != "" && (p.Type == "native" || p.Type == "goalCheckpoint")
	err := sv.change(j.ID, func(tx *sql.Tx, s *session) error {
		if admit {
			if s.State == "stopping" {
				return errors.New("队首消息已停止发送")
			}
			if err := acceptQueuedMessage(tx, s, j); err != nil {
				return err
			}
		}
		switch p.Type {
		case "steered":
			msg, ok := t.steers[p.Key]
			if !ok {
				return nil
			}
			if p.Error == "" && msg.preference != nil {
				s.Model, s.Effort = msg.preference.Model, msg.preference.Effort
				if err := recordState(tx, s); err != nil {
					return err
				}
			} else if p.Error == "" {
				if err := add(tx, s, entry{Key: s.Turn + "/steer/" + p.Key, Kind: "user", Body: msg.Text, Images: msg.Images}); err != nil {
					return err
				}
			}
			if p.Error == "" && p.Note != "" {
				if err := add(tx, s, entry{Key: s.Turn + "/command/" + p.Key, Kind: "notice", Body: p.Note}); err != nil {
					return err
				}
			}
			if msg.queuedKey != "" {
				if p.Error != "" {
					s.QueuePaused = true
					s.QueueReason = "rejected"
				} else if _, err := tx.Exec("DELETE FROM queued_messages WHERE id=? AND operation=?", s.ID, msg.queuedKey); err != nil {
					return err
				}
				if err := recordState(tx, s); err != nil {
					return err
				}
			}
			_, err := tx.Exec("UPDATE steer_results SET error=? WHERE operation=?", p.Error, p.Key)
			return err
		case "model":
			if s.Turn == j.Turn && s.State != "stopping" {
				s.Model, s.Effort = p.Model, ""
			}
		case "agyStatus":
			if s.Agent == "agy" && s.Turn == j.Turn {
				s.AgyStatus = p.AgyStatus
			}
		case "serviceTier":
			if s.Agent == "codex" && s.Turn == j.Turn {
				s.ServiceTier = p.ServiceTier
			}
		case "codexStatus":
			if s.Agent == "codex" && s.Turn == j.Turn {
				s.CodexStatus = p.CodexStatus
			}
		case "entry":
			e := p.Entry
			if e.Key == "" {
				e.Key = rand.Text()
			}
			turn := s.Turn
			if strings.HasPrefix(e.Key, "native-turn:") || strings.HasPrefix(e.Key, "turn-diff:") {
				turn = s.goalEntryTurn()
			}
			e.Key = turn + "/" + e.Key
			return add(tx, s, e)
		case "goalHistory":
			c := s.GoalCheckpoint
			if j.GoalCheckpoint == nil || c == nil || c.Owner == "" {
				return errors.New("缺少待恢复目标的历史位置")
			}
			s.Native = c.Native
			for _, e := range p.Entries {
				e.Key = c.Owner + "/" + e.Key
				if err := add(tx, s, e); err != nil {
					return err
				}
			}
			if p.Release {
				s.GoalCheckpoint = nil
			} else {
				if p.NativeTurn != "" {
					c.advancePast(p.NativeTurn)
				}
				if p.NewRun && c.After {
					c.Owner = s.Turn
				}
			}
		case "goalCheckpoint":
			c := p.GoalCheckpoint
			if (!s.GoalAction.executes() && s.GoalAction != "edit") || c == nil || c.Native == "" || (s.Native != "" && s.Native != c.Native) {
				return errors.New("原生目标历史位置无效")
			}
			s.GoalCheckpoint = c
		case "native":
			if p.Native == "" || (s.Native != "" && s.Native != p.Native) {
				return errors.New("原生会话 ID 不匹配")
			}
			s.Native = p.Native
			if s.GoalAction.executes() {
				s.GoalNeedsResume = false
				if s.GoalCheckpoint != nil {
					s.GoalCheckpoint.Checked = false
				}
			}
			if s.State != "stopping" {
				s.State = "running"
			}
		case "started":
			s.NativeTurn = p.NativeTurn
			if s.GoalCheckpoint != nil && !s.hasRetainedGoalHistory() && p.NativeTurn != "" {
				s.GoalCheckpoint.Turn, s.GoalCheckpoint.After = p.NativeTurn, false
			}
			if g := s.AgyGoal; g != nil && g.Turn == j.Turn && (g.Status == "starting" || g.Status == "resuming") {
				g.Status = "running"
			}
		case "question":
			if s.State != "stopping" {
				if len(s.Requests) == 0 {
					s.WaitingSince = time.Now().UnixMilli()
				}
				if p.Question.GoalEdit && s.GoalAction == "start" {
					s.GoalAction = "edit"
					s.QueuePaused = true
				}
				s.Requests = append(s.Requests, p.Question)
				s.State = "waiting"
			}
		default:
			return errors.New("未知的适配器事件")
		}
		return recordState(tx, s)
	})
	if err == nil && admit {
		t.queueKey = ""
	}
	if err == nil && (p.Type == "native" || p.Type == "goalCheckpoint" || p.Type == "goalHistory") {
		sv.deliver(t, control{Type: "ready"})
	}
	if err == nil && p.Type == "steered" {
		delete(t.steers, p.Key)
	}
	return err
}
func (sv *server) run(ctx context.Context, t *task, j job) {
	defer close(t.finished)
	p, err := sv.exchange(ctx, t, j)
	t.cancel()
	sv.mu.Lock()
	defer sv.mu.Unlock()
	var lost *session
	err = sv.change(j.ID, func(tx *sql.Tx, s *session) error {
		for op, pending := range t.steers {
			if pending.queuedKey != "" {
				s.QueuePaused = true
				s.QueueReason = "unconfirmed"
			}
			if _, updateErr := tx.Exec("UPDATE steer_results SET error=? WHERE operation=? AND error IS NULL", "未收到 Codex 的追加回执，请核对原会话。", op); updateErr != nil {
				return updateErr
			}
		}
		var e entry
		s.State = "idle"
		s.Compacting = false
		switch {
		case err != nil:
			s.State = "recovering"
			lost = s
			e = entry{Kind: "error", Body: err.Error()}
		case p.Type == "failure":
			s.Outcome = "failed"
			if p.Uncertain || (j.GoalAction == "clear" && s.unboundGoal() != "") {
				s.State = "recovering"
				lost = s
			}
			e = entry{Kind: "error", Body: p.Error}
		default:
			var out turnResult
			if err := json.Unmarshal(p.Result, &out); err != nil {
				return err
			}
			if t.queueKey != "" && !out.Failed && out.Note != "已停止。" {
				if err := acceptQueuedMessage(tx, s, j); err != nil {
					return err
				}
				t.queueKey = ""
			}
			e = s.finishTurn(out, j.Native)
		}
		if s.State == "idle" && s.GoalAction == "" && s.NativeTurn != "" && s.hasRetainedGoalHistory() {
			s.GoalCheckpoint.advancePast(s.NativeTurn)
		}
		if g := s.AgyGoal; g != nil && g.Turn == j.Turn {
			finishAgyGoal(s, j.Turn)
			if e.Kind == "notice" && s.Outcome == "interrupted" {
				if s.AgyGoal == nil {
					e.Body = "目标已清除。"
				} else {
					e.Body = g.summary()
				}
			}
		}
		if s.GoalNeedsResume && s.State == "idle" {
			s.Outcome = "goalNeedsResume"
		}
		s.Requests = nil
		if t.queueKey != "" || (!s.GoalAction.manages() && s.Outcome != "completed") || s.GoalNeedsResume || s.State != "idle" {
			s.QueuePaused = true
		}
		if e.Kind != "" {
			if e.Kind == "error" {
				e.Key = s.Turn + "/error"
			}
			if err := add(tx, s, e); err != nil {
				return err
			}
		}
		if len(j.CauseSources) > 0 {
			if err := finishCauseAnalysis(tx, s, j); err != nil {
				return err
			}
		}
		return recordState(tx, s)
	})
	delete(sv.tasks, j.ID)
	if err != nil {
		log.Fatalf("保存轮次结果失败: %v", err)
	}
	if lost != nil {
		go sv.reconcile(*lost)
	} else if err := sv.drainLocked(j.ID); err != nil {
		log.Printf("处理排队消息: %v", err)
	}
}
func (sv *server) exchange(ctx context.Context, t *task, j job) (packet, error) {
	cmd := sv.workerCommand(ctx)
	input, err := cmd.StdinPipe()
	if err != nil {
		return packet{}, err
	}
	defer input.Close()
	output, err := cmd.StdoutPipe()
	if err != nil {
		return packet{}, err
	}
	cmd.Stderr = os.Stderr
	if err = cmd.Start(); err != nil {
		return packet{}, err
	}
	defer func() {
		input.Close()
		timer := time.AfterFunc(2*time.Second, t.cancel)
		cmd.Wait()
		timer.Stop()
		t.cancel()
	}()
	go func() {
		encoder := json.NewEncoder(input)
		if encoder.Encode(j) != nil {
			t.cancel()
			return
		}
		for {
			select {
			case <-ctx.Done():
				return
			case c := <-t.input:
				if encoder.Encode(c) != nil {
					t.cancel()
					return
				}
			}
		}
	}()
	reader := json.NewDecoder(bufio.NewReader(output))
	for {
		var p packet
		if err = reader.Decode(&p); err != nil {
			if errors.Is(err, io.EOF) {
				err = errors.New("适配器连接已中断，请检查远端任务")
			}
			return p, err
		}
		if p.Type == "done" || p.Type == "failure" {
			return p, nil
		}
		if err = sv.process(j, t, p); err != nil {
			return p, err
		}
	}
}
