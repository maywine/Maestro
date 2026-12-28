package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/google/uuid"
)

func callControl(socket, method string, p params) (json.RawMessage, error) {
	conn, err := dialService(socket, false)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	if err = conn.SetDeadline(time.Now().Add(90 * time.Second)); err != nil {
		return nil, err
	}
	request := map[string]any{"jsonrpc": "2.0", "id": 1, "method": "control.v1." + method, "params": p}
	if err = json.NewEncoder(conn).Encode(request); err != nil {
		return nil, err
	}
	var response struct {
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err = json.NewDecoder(conn).Decode(&response); err != nil {
		return nil, err
	}
	if response.Error != nil {
		return nil, errors.New(response.Error.Message)
	}
	return response.Result, nil
}

func controlCLI(socket string, args []string, in io.Reader, out io.Writer) error {
	const usage = "maestro ctl list | start | send | events | stop | answer | run | workflows"
	if len(args) == 0 || args[0] == "help" || args[0] == "--help" {
		_, err := fmt.Fprintln(out, usage)
		return err
	}
	method := args[0]
	f := flag.NewFlagSet("maestro ctl "+method, flag.ContinueOnError)
	var p params
	f.StringVar(&p.Project.Cwd, "project", "", "项目绝对路径")
	f.StringVar(&p.Agent, "agent", "codex", "codex 或 agy")
	f.StringVar(&p.ID, "id", "", "会话 ID")
	f.StringVar(&p.Turn, "turn", "", "轮次 ID")
	f.StringVar(&p.Operation, "operation", uuid.NewString(), "重试时使用同一操作 ID")
	f.StringVar(&p.Key, "key", "", "请求 key")
	f.StringVar(&p.Answer, "answer", "", "选项 ID 或文字")
	f.StringVar(&p.Message.Text, "text", "", "消息，可从标准输入读取")
	f.Int64Var(&p.After, "after", 0, "上次读取的事件序号")
	if err := f.Parse(args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if f.NArg() != 0 {
		return errors.New(usage)
	}
	switch method {
	case "list", "workflows":
	case "start", "send":
		if p.Message.Text == "" {
			data, err := io.ReadAll(io.LimitReader(in, 800001))
			if err != nil {
				return err
			}
			if len(data) > 800000 {
				return errors.New("消息过长")
			}
			p.Message.Text = string(data)
		}
	case "events", "stop", "answer":
	case "run":
		raw, err := io.ReadAll(io.LimitReader(in, 1048577))
		if err != nil {
			return err
		}
		if len(raw) > 1048576 || json.Unmarshal(raw, &p.Workflow) != nil || p.Workflow == nil {
			return errors.New("请从标准输入提供工作流 JSON")
		}
		p.Confirmed = true
	default:
		return errors.New(usage)
	}
	if method == "start" || method == "run" || method == "workflows" {
		if !filepath.IsAbs(p.Project.Cwd) {
			return errors.New("请用 --project 指定绝对路径")
		}
		p.Project.Name = filepath.Base(p.Project.Cwd)
		p.Project.CodexBin, p.Project.AgyBin = "codex", "agy"
	} else if method != "list" && p.ID == "" {
		return errors.New("缺少 --id")
	}
	if method != "events" && method != "list" && method != "workflows" {
		fmt.Fprintln(os.Stderr, "operation", p.Operation)
	}
	result, err := callControl(socket, method, p)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(out, string(result))
	return err
}
