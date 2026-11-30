package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)

func acquireAgySession(dir, id string, wait time.Duration) (*os.File, error) {
	if id == "" || filepath.Base(id) != id {
		return nil, nil
	}
	if _, err := os.Stat(filepath.Join(dir, "conversations", id+".db")); errors.Is(err, os.ErrNotExist) {
		return nil, nil
	} else if err != nil {
		return nil, err
	}
	presence := filepath.Join(dir, "presence")
	if err := os.MkdirAll(presence, 0700); err != nil {
		return nil, err
	}
	owner, err := os.OpenFile(filepath.Join(presence, id+".lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(wait)
	for {
		err = syscall.Flock(int(owner.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		remaining := time.Until(deadline)
		if !errors.Is(err, syscall.EWOULDBLOCK) || remaining <= 0 {
			break
		}
		time.Sleep(min(remaining, 75*time.Millisecond))
	}
	if err != nil {
		owner.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, errors.New("原终端或其他进程正在使用该 agy 会话。请退出原会话后续聊。")
		}
		return nil, err
	}
	return owner, nil
}

func resumeAgy(id, bin string) error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	owner, err := acquireAgySession(filepath.Join(home, ".gemini", "antigravity-cli"), id, 4*time.Second)
	if err != nil {
		return err
	}
	if owner != nil {
		defer owner.Close()
	}
	cmd := exec.Command(bin, "acp")
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGHUP}
	return cmd.Run()
}
