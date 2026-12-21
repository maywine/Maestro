package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"

	"golang.org/x/mod/semver"
	"golang.org/x/sys/unix"
)

type localUpdateStatus struct {
	Phase   string `json:"phase,omitempty"`
	Version string `json:"version,omitempty"`
	Detail  string `json:"detail,omitempty"`
}

func init() { localUpgradeCommand = localUpgrade }

func saveLocalUpdate(dir, phase, detail string) error {
	file, err := os.CreateTemp(dir, ".local-update-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	err = json.NewEncoder(file).Encode(localUpdateStatus{phase, serviceVersion, detail})
	closeErr := file.Close()
	if err != nil || closeErr != nil {
		return errors.Join(err, closeErr)
	}
	return os.Rename(file.Name(), filepath.Join(dir, "local-update.json"))
}

func localUpgrade(dir, action string) error {
	if action == "run" {
		lock := os.NewFile(3, "local-update.lock")
		if lock == nil {
			return errors.New("缺少升级锁")
		}
		defer lock.Close()
		inherited, err := lock.Stat()
		if err != nil {
			return err
		}
		expected, err := os.Stat(filepath.Join(dir, "local-update.lock"))
		if err != nil {
			return err
		}
		if !os.SameFile(inherited, expected) {
			return errors.New("本机升级锁不匹配")
		}
		if err := unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
			return err
		}
		unix.CloseOnExec(3)
		if err := switchLocalService(dir); err != nil {
			return errors.Join(err, saveLocalUpdate(dir, "failed", err.Error()))
		}
		return saveLocalUpdate(dir, "done", "")
	}
	index, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer index.Close()
	if err := unix.Flock(int(index.Fd()), unix.LOCK_EX); err != nil {
		return err
	}
	lock, err := os.OpenFile(filepath.Join(dir, "local-update.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	err = unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB)
	locked := err == nil
	if !locked && !errors.Is(err, unix.EWOULDBLOCK) {
		return err
	}
	var status localUpdateStatus
	raw, err := os.ReadFile(filepath.Join(dir, "local-update.json"))
	if err == nil {
		if err = json.Unmarshal(raw, &status); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	switch action {
	case "status":
		if locked && (status.Phase == "waiting" || status.Phase == "installing") {
			status.Phase, status.Detail = "failed", "本机升级任务已退出，可以重新安排升级。"
		}
		return json.NewEncoder(os.Stdout).Encode(status)
	case "schedule":
		if !locked {
			if status.Version == serviceVersion {
				return nil
			}
			return errors.New("本机已有升级任务，请稍后重试")
		}
		helper, err := os.Executable()
		if err != nil {
			return err
		}
		if err := saveLocalUpdate(dir, "waiting", ""); err != nil {
			return err
		}
		cmd := exec.Command(helper, "local-upgrade", "run")
		cmd.ExtraFiles = []*os.File{lock}
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		if err := cmd.Start(); err != nil {
			return errors.Join(err, saveLocalUpdate(dir, "failed", err.Error()))
		}
		return cmd.Process.Release()
	default:
		return errors.New("未知的本机升级操作")
	}
}

func localServiceValue(conn *net.UnixConn, method string) (string, error) {
	if err := conn.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		return "", err
	}
	if _, err := fmt.Fprintf(conn, "{\"id\":1,\"method\":%q,\"params\":{}}\n", method); err != nil {
		return "", err
	}
	var reply struct {
		Result string
		Error  *struct{ Message string }
	}
	if err := json.NewDecoder(conn).Decode(&reply); err != nil {
		return "", err
	}
	if reply.Error != nil {
		return "", errors.New(reply.Error.Message)
	}
	if reply.Result == "" {
		return "", fmt.Errorf("本机服务未返回 %s", method)
	}
	return reply.Result, nil
}

func switchLocalService(dir string) error {
	helper, err := os.Executable()
	if err != nil {
		return err
	}
	bundled, err := os.Stat(helper)
	if err != nil {
		return err
	}
	socket := filepath.Join(dir, "service.sock")
	conn, err := dialService(socket, true)
	if err != nil {
		return err
	}
	defer conn.Close()
	version, err := localServiceValue(conn, "version")
	if err != nil || version == serviceVersion {
		return err
	}
	if !semver.IsValid("v"+version) || !semver.IsValid("v"+serviceVersion) || semver.Compare("v"+version, "v"+serviceVersion) > 0 {
		return fmt.Errorf("无法从本机服务 %s 升级到 %s，请检查桌面端版本", version, serviceVersion)
	}
	identity, err := localServiceValue(conn, "hello")
	if err != nil {
		return err
	}
	path, err := filepath.Abs(filepath.Join(dir, "sessions.db"))
	if err != nil {
		return err
	}
	dsn := url.URL{Scheme: "file", Path: path, RawQuery: "mode=rw&_txlock=immediate&_pragma=busy_timeout(5000)"}
	db, err := sql.Open("sqlite", dsn.String())
	if err != nil {
		return err
	}
	defer db.Close()
	activity := `SELECT EXISTS(SELECT 1 FROM sessions WHERE COALESCE(json_extract(CAST(meta AS TEXT),'$.state'),'unknown')!='idle') OR EXISTS(SELECT 1 FROM queued_messages)`
	var hasFixes, hasBatches, hasChecks, hasDeliveries bool
	if err := db.QueryRow(`SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='fix_runs'),
 EXISTS(SELECT 1 FROM sqlite_master WHERE name='fix_batches'),
 EXISTS(SELECT 1 FROM sqlite_master WHERE name='fix_integrations'),
 EXISTS(SELECT 1 FROM sqlite_master WHERE name='fix_deliveries')`).Scan(&hasFixes, &hasBatches, &hasChecks, &hasDeliveries); err != nil {
		return err
	}
	var hasShipments bool
	if err := db.QueryRow("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='shipments')").Scan(&hasShipments); err != nil {
		return err
	}
	if hasShipments {
		activity += " OR EXISTS(SELECT 1 FROM shipments WHERE busy=1)"
	}
	if hasDeliveries {
		activity += " OR EXISTS(SELECT 1 FROM fix_deliveries WHERE state='creating')"
	}
	if hasChecks {
		activity += " OR EXISTS(SELECT 1 FROM fix_integrations WHERE state='running')"
	}
	if hasFixes {
		activity += " OR EXISTS(SELECT 1 FROM fix_runs WHERE phase NOT IN ('passed','closed','blocked')"
		if hasBatches {
			activity += ` AND NOT (phase='queued' AND id IN (
 SELECT m.run FROM fix_batch_members m JOIN fix_batches b ON m.batch=b.id WHERE b.paused=1))`
		}
		activity += ")"
	}
	for {
		var busy bool
		if err := db.QueryRow(activity).Scan(&busy); err != nil {
			return err
		}
		if !busy {
			tx, err := db.Begin()
			if err != nil {
				return err
			}
			err = tx.QueryRow(activity).Scan(&busy)
			if err == nil && !busy {
				current, statErr := os.Stat(helper)
				switch {
				case statErr != nil:
					err = statErr
				case !os.SameFile(bundled, current):
					err = errors.New("桌面端已更换，请重新安排升级")
				default:
					err = stopLocalService(dir, conn, tx, identity)
				}
			}
			rollbackErr := tx.Rollback()
			if err != nil || rollbackErr != nil {
				return errors.Join(err, rollbackErr)
			}
			if !busy {
				break
			}
		}
		time.Sleep(2 * time.Second)
	}
	next, err := dialService(socket, true)
	if err != nil {
		return err
	}
	defer next.Close()
	nextID, err := localServiceValue(next, "hello")
	if err != nil {
		return err
	}
	nextVersion, err := localServiceValue(next, "version")
	if err != nil {
		return err
	}
	if nextID != identity || nextVersion != serviceVersion {
		return errors.New("切换后本机服务的数据或版本不匹配")
	}
	return nil
}

func stopLocalService(dir string, conn *net.UnixConn, tx *sql.Tx, identity string) error {
	var dbID string
	if err := tx.QueryRow("SELECT identity FROM service").Scan(&dbID); err != nil {
		return err
	}
	current, err := localServiceValue(conn, "hello")
	if err != nil {
		return err
	}
	if dbID != identity || current != identity {
		return errors.New("本机服务数据目录已更换")
	}
	raw, err := conn.SyscallConn()
	if err != nil {
		return err
	}
	var pid int
	var peerErr error
	if err = raw.Control(func(fd uintptr) { pid, peerErr = unix.GetsockoptInt(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERPID) }); err != nil {
		return err
	}
	if peerErr != nil {
		return peerErr
	}
	if pid <= 1 {
		return errors.New("无法确认本机服务进程")
	}
	if err = saveLocalUpdate(dir, "installing", ""); err != nil {
		return err
	}
	if err = unix.Kill(pid, unix.SIGTERM); err != nil {
		return err
	}
	var buf [1]byte
	if _, err := conn.Read(buf[:]); !errors.Is(err, io.EOF) && !errors.Is(err, unix.ECONNRESET) {
		return fmt.Errorf("无法确认旧服务已退出：%v", err)
	}
	return nil
}
