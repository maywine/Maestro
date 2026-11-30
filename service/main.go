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
	"path/filepath"
	"sync"
	"syscall"
)

func (sv *server) dispatch(ctx context.Context, method string, p params) (any, error) {
	switch method {
	case "hello":
		return sv.j.identity, nil
	case "sync":
		return sv.j.sync(p.ID, p.After)
	case "readCodexStatus":
		return nil, sv.readCodexStatus(ctx, p.ID)
	case "operation":
		id, method, _, err := sv.receipt(p.Operation)
		return map[string]string{"id": id, "method": method}, err
	case "list", "probe", "models":
		return sv.inspect(ctx, job{params: p, Mode: method})
	case "open":
		return sv.open(ctx, p)
	case "send", "stop", "answer":
		if !filepath.IsAbs(p.Project.Cwd) || (p.Agent != "codex" && p.Agent != "agy") {
			return nil, errors.New("无效的项目或 Agent")
		}
		return true, sv.mutate(method, p)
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
	socket := filepath.Join(dir, "service.sock")
	if len(os.Args) == 2 && os.Args[1] == "bridge" {
		conn, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: socket, Net: "unix"})
		if err != nil {
			return fmt.Errorf("无法连接 Maestro 服务: %w", err)
		}
		defer conn.Close()
		go func() { io.Copy(conn, os.Stdin); conn.CloseWrite() }()
		_, err = io.Copy(os.Stdout, conn)
		return err
	}
	if len(os.Args) != 2 || os.Args[1] != "serve" {
		return errors.New("用法: maestro serve | bridge")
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
		worker = "src/service/worker.mjs"
	}
	sv := &server{j: j, worker: worker, tasks: make(map[string]*task)}
	if err = sv.recoverTasks(); err != nil {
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
