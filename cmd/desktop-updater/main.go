package main

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

type installResult struct {
	err      error
	recovery error
}

var installDesktop = installWindowsFiles

func renameFile(from, to string) error {
	for deadline := time.Now().Add(8 * time.Second); ; {
		err := os.Rename(from, to)
		if runtime.GOOS != "windows" || time.Now().After(deadline) || !(errors.Is(err, os.ErrPermission) || errors.Is(err, syscall.Errno(32))) {
			return err
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func installWindowsFiles(stage, destination string, launch func() error) installResult {
	incoming := filepath.Join(stage, "unpacked")
	backup := filepath.Join(stage, "previous")
	var undo []func() error
	backupFile := func(name string) error {
		target := filepath.Join(destination, name)
		info, err := os.Lstat(target)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("安装路径不是普通文件：%s", target)
		}
		old := filepath.Join(backup, name)
		if err := os.MkdirAll(filepath.Dir(old), 0700); err != nil {
			return err
		}
		if err := renameFile(target, old); err != nil {
			return err
		}
		undo = append(undo, func() error { return renameFile(old, target) })
		return nil
	}
	moveNew := func(name string) error {
		target := filepath.Join(destination, name)
		if err := renameFile(filepath.Join(incoming, name), target); err != nil {
			return err
		}
		undo = append(undo, func() error { return os.Remove(target) })
		return nil
	}
	const exe = "Maestro.exe"
	err := backupFile(exe)
	if err == nil {
		err = fs.WalkDir(os.DirFS(incoming), ".", func(path string, entry fs.DirEntry, err error) error {
			if err != nil || path == "." || path == exe {
				return err
			}
			name := filepath.FromSlash(path)
			target := filepath.Join(destination, name)
			if entry.IsDir() {
				err := os.Mkdir(target, 0755)
				if errors.Is(err, os.ErrExist) {
					info, err := os.Lstat(target)
					if err != nil {
						return err
					}
					if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
						return fmt.Errorf("安装目录无效：%s", target)
					}
					return nil
				}
				if err == nil {
					undo = append(undo, func() error { return os.Remove(target) })
				}
				return err
			}
			if !entry.Type().IsRegular() {
				return fmt.Errorf("桌面包包含无效文件：%s", name)
			}
			if err := backupFile(name); err != nil {
				return err
			}
			return moveNew(name)
		})
	}
	if err == nil {
		err = moveNew(exe)
	}
	if err == nil {
		err = launch()
	}
	var recovery error
	if err != nil {
		for i := len(undo) - 1; i >= 0; i-- {
			recovery = errors.Join(recovery, undo[i]())
		}
	}
	return installResult{err, recovery}
}

func run() error {
	if len(os.Args) != 4 {
		return errors.New("缺少桌面更新路径")
	}
	stage, destination, report := os.Args[1], os.Args[2], os.Args[3]
	parent := destination
	if runtime.GOOS == "darwin" {
		parent = filepath.Dir(destination)
	}
	if !filepath.IsAbs(destination) || filepath.Dir(stage) != parent || !strings.HasPrefix(filepath.Base(stage), ".maestro-update-") {
		return errors.New("桌面更新路径无效")
	}
	action, err := io.ReadAll(io.LimitReader(os.Stdin, 8))
	if err != nil || string(action) != "install" {
		return errors.New("客户端未确认安装")
	}
	launch := func() error {
		cmd := exec.Command(filepath.Join(destination, "Maestro.exe"))
		if runtime.GOOS == "darwin" {
			cmd = exec.Command("/usr/bin/open", "-n", destination)
			return cmd.Run()
		}
		cmd.Dir = destination
		if err := cmd.Start(); err != nil {
			return err
		}
		cmd.Process.Release()
		return nil
	}
	result := installDesktop(stage, destination, launch)
	if result.recovery != nil {
		result.recovery = fmt.Errorf("请保留备份目录 %s。%w", stage, result.recovery)
	} else {
		os.RemoveAll(stage)
	}
	if result.err != nil {
		err := errors.Join(result.err, result.recovery)
		writeErr := os.WriteFile(report, []byte(err.Error()), 0600)
		if result.recovery == nil {
			return errors.Join(err, writeErr, launch())
		}
		return errors.Join(err, writeErr)
	}
	return nil
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
