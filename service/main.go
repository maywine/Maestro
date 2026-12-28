package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

var serviceVersion = "dev"

func waitsForSteerReceipt(method string) bool {
	return method == "steer" || method == "promoteQueued" || method == "codexCommand" || method == "answerQuestion" || method == "switchModel"
}

func (sv *server) lockAgyOpening(ctx context.Context, id string) (func(), error) {
	done := make(chan struct{})
	for {
		wait, busy := sv.agyOpening.LoadOrStore(id, done)
		if !busy {
			return func() { sv.agyOpening.Delete(id); close(done) }, nil
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-wait.(chan struct{}):
		}
	}
}

func (sv *server) dispatch(ctx context.Context, method string, p params) (any, error) {
	if name, ok := strings.CutPrefix(method, "control.v1."); ok {
		return sv.controlRequest(ctx, name, p)
	}
	if p.Agent == "agy" && (method == "deleteSession" || method == "commands" || method == "agyGoal" || method == "send" || method == "clear" || method == "resumeQueue" || method == "enqueue" || method == "readAgyStatus") {
		unlock, err := sv.lockAgyOpening(ctx, p.ID)
		if err != nil {
			return nil, err
		}
		defer unlock()
	}
	switch method {
	case "jointPreview", "jointStart", "jointList", "jointFix":
		return sv.jointRequest(ctx, method, p)
	case "manageLabs":
		return sv.manageLabs(p)
	case "projectCapabilities":
		return sv.capabilities(ctx, p.Project, "", p.Key == "refresh")
	case "shipPreview", "shipList", "shipStart", "shipControl":
		return sv.shipRequest(ctx, method, p)
	case "efficiency", "effortSave", "evaluationSave", "evaluationList", "preventionScan":
		return sv.insightsRequest(ctx, method, p)
	case "solutionStart", "fixBatchStartAI", "fixBatchPlanStart", "fixBatchDeliveryStart", "fixBatchDeliver", "fixDeliveryVerify", "fixBatchBase", "fixBatchStart", "fixBatchAutoStart", "fixBatchCheck", "fixBatchSkipCheck", "fixBatches", "fixBatchReport", "fixBatchChange":
		return sv.fixBatchRequest(ctx, method, p)
	case "causeHistory", "causeAnalyze":
		return sv.causeRequest(ctx, method, p)
	case "replayCompare", "replayCommits", "replayResolve", "replaySave", "replayCatalog", "replayArchive", "replayStart", "replayResults", "replayCancel":
		return sv.replayRequest(ctx, method, p)
	case "fixStartAI", "fixPlanStart", "fixStartAdvanced", "fixStart", "fixStartFromMR", "fixStartWithGuidance", "fixList", "fixReport", "fixDecision":
		return sv.fixRequest(method, p)
	case "routineList", "routineSave", "routineDelete", "routineRun", "routineHistory":
		return sv.routineRequest(method, p)
	case "treeInspect", "treeClean":
		return sv.treeRequest(ctx, method, p)
	case "version":
		return serviceVersion, nil
	case "hello":
		return sv.j.identity, nil
	case "deleteSession":
		return true, sv.deleteSession(p)
	case "sessionDirectory":
		return sv.j.sessionDirectory(p)
	case "sync":
		return sv.j.sync(p.ID, p.After)
	case "readCodexStatus":
		return nil, sv.readAgentStatus(ctx, p.ID, "codex")
	case "readAgyStatus":
		return nil, sv.readAgentStatus(ctx, p.ID, "agy")
	case "agyQuota":
		if p.Agent != "agy" {
			return nil, errors.New("请选择 Antigravity 会话")
		}
		return sv.inspect(ctx, job{params: p, Mode: "agyQuota"})
	case "operation":
		id, method, _, err := sv.receipt(p.Operation)
		receipt := map[string]string{"id": id, "method": method}
		if err == nil && waitsForSteerReceipt(method) {
			receipt["error"], err = sv.steerResult(ctx, p.Operation)
		}
		return receipt, err
	case "agentDiagnostics", "diagnostics":
		return sv.inspect(ctx, job{params: p, Mode: "diagnostics"})
	case "list", "probe", "models", "questionHistory":
		return sv.inspect(ctx, job{params: p, Mode: method})
	case "commands":
		return sv.commandCatalog(ctx, p)
	case "open":
		return sv.open(ctx, p)
	case "queuedText":
		item, err := readQueued(sv.j, p.ID, p.Key)
		return item.Message.Text, err
	case "agyGoal", "editQueued", "promoteQueued", "send", "clear", "stop", "answer", "steer", "codexCommand", "switchModel", "answerQuestion", "enqueue", "withdraw", "resumeQueue", "acknowledge":
		if !filepath.IsAbs(p.Project.Cwd) || (p.Agent != "codex" && p.Agent != "agy") {
			return nil, errors.New("无效的项目或 Agent")
		}
		if err := sv.mutate(ctx, method, p); err != nil {
			return nil, err
		}
		if waitsForSteerReceipt(method) {
			reason, err := sv.steerResult(ctx, p.Operation)
			if err != nil {
				return nil, err
			}
			if reason != "" {
				return nil, errors.New(reason)
			}
		}
		return true, nil
	default:
		return nil, errors.New("未知的服务请求")
	}
}

func (sv *server) serve(c net.Conn) {
	defer c.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var output sync.Mutex
	writer := json.NewEncoder(c)
	reader := bufio.NewScanner(c)
	reader.Buffer(make([]byte, 65536), 32<<20)
	pending := make(chan struct{}, 32)
	for reader.Scan() {
		var request struct {
			ID     int64
			Method string
			Params params
		}
		if err := json.Unmarshal(reader.Bytes(), &request); err != nil {
			return
		}
		pending <- struct{}{}
		go func() {
			defer func() { <-pending }()
			result, err := sv.dispatch(ctx, request.Method, request.Params)
			response := map[string]any{"jsonrpc": "2.0", "id": request.ID}
			if err != nil {
				response["error"] = map[string]any{"code": -32000, "message": err.Error()}
			} else {
				response["result"] = result
			}
			output.Lock()
			defer output.Unlock()
			if err := writer.Encode(response); err != nil {
				c.Close()
			}
		}()
	}
}

var localUpgradeCommand func(string, string) error

func dialService(socket string, startLocal bool) (*net.UnixConn, error) {
	addr := &net.UnixAddr{Name: socket, Net: "unix"}
	conn, err := net.DialUnix("unix", nil, addr)
	if startLocal && (errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ECONNREFUSED)) {
		helper, lookupErr := os.Executable()
		if lookupErr != nil {
			return nil, lookupErr
		}
		cmd := exec.Command(helper, "serve")
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		if err := cmd.Start(); err != nil {
			return nil, err
		}
		go cmd.Wait()
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			conn, err = net.DialUnix("unix", nil, addr)
			if err == nil {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		if err != nil {
			return nil, fmt.Errorf("本机服务启动失败: %w", err)
		}
	}
	return conn, err
}

func run() error {
	if len(os.Args) == 4 && os.Args[1] == "resume-agy" {
		return resumeAgy(os.Args[2], os.Args[3])
	}
	if len(os.Args) == 2 && os.Args[1] == "agy-scope" {
		return checkAgyScope()
	}
	dir := os.Getenv("MAESTRO_DATA")
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return err
		}
		dir = filepath.Join(home, ".local", "state", "maestro")
	}
	if len(os.Args) == 3 && os.Args[1] == "local-upgrade" && localUpgradeCommand != nil {
		return localUpgradeCommand(dir, os.Args[2])
	}
	socket := filepath.Join(dir, "service.sock")
	if len(os.Args) > 1 && os.Args[1] == "mobile" {
		return serveMobile(socket, os.Args[2:])
	}
	if len(os.Args) > 1 && os.Args[1] == "ctl" {
		return controlCLI(socket, os.Args[2:], os.Stdin, os.Stdout)
	}
	if len(os.Args) == 2 && (os.Args[1] == "bridge" || os.Args[1] == "local-bridge") {
		conn, err := dialService(socket, os.Args[1] == "local-bridge")
		if err != nil {
			return fmt.Errorf("无法连接 Maestro 服务: %w", err)
		}
		defer conn.Close()
		go func() { io.Copy(conn, os.Stdin); conn.CloseWrite() }()
		_, err = io.Copy(os.Stdout, conn)
		return err
	}
	if len(os.Args) != 2 || os.Args[1] != "serve" {
		return errors.New("用法: maestro serve | bridge | ctl | mobile")
	}
	syscall.Umask(0077)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	lock, err := os.OpenFile(filepath.Join(dir, "service.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return fmt.Errorf("数据卷已有服务实例: %w", err)
	}
	j, err := openJournal(dir)
	if err != nil {
		return err
	}
	defer j.Close()
	worker := os.Getenv("MAESTRO_WORKER")
	if worker == "" {
		worker = "src/service/worker.ts"
	}
	sv := &server{j: j, worker: worker, tasks: make(map[string]*task)}
	if err = sv.recoverFixes(); err != nil {
		return err
	}
	if err = sv.recoverTasks(); err != nil {
		return err
	}
	if err = sv.resumeQueues(); err != nil {
		return err
	}
	if err = os.Remove(socket); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	listener, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	defer listener.Close()
	schedulerCtx, cancelScheduler := context.WithCancel(context.Background())
	defer cancelScheduler()
	if err := sv.skipMissedRoutines(); err != nil {
		return err
	}
	go sv.scheduleRoutines(schedulerCtx)
	go sv.scheduleWorkflows(schedulerCtx)
	go sv.scheduleShipping(schedulerCtx)
	for {
		c, err := listener.Accept()
		if err != nil {
			return err
		}
		go sv.serve(c)
	}
}
func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
