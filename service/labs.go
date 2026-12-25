package main

import (
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"
)

const labSchema = `
CREATE TABLE IF NOT EXISTS lab_profiles(
 name TEXT COLLATE NOCASE PRIMARY KEY, nodes TEXT NOT NULL, description TEXT NOT NULL,
 restore TEXT NOT NULL, revision TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lab_slots(
 id TEXT PRIMARY KEY, name TEXT COLLATE NOCASE NOT NULL, cwd TEXT NOT NULL, task TEXT NOT NULL,
 starts INTEGER NOT NULL, ends INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS lab_windows ON lab_slots(name,starts,ends);
CREATE TABLE IF NOT EXISTS lab_uses(
 name TEXT COLLATE NOCASE PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL,
 detail TEXT NOT NULL, updated INTEGER NOT NULL
);
`

type labProfile struct {
	Name        string `json:"name"`
	Nodes       string `json:"nodes"`
	Description string `json:"description"`
	Restore     string `json:"restore"`
	Revision    string `json:"revision"`
}
type labSlot struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Starts int64  `json:"starts"`
	Ends   int64  `json:"ends"`
	Task   string `json:"task"`
	Mine   bool   `json:"mine"`
}
type labUsage struct {
	Name    string `json:"name"`
	Owner   string `json:"owner"`
	State   string `json:"state"`
	Detail  string `json:"detail"`
	Updated int64  `json:"updated"`
}
type labCatalog struct {
	Profiles []labProfile `json:"profiles"`
	Slots    []labSlot    `json:"slots"`
	Usage    []labUsage   `json:"usage"`
}
type labOperation struct {
	Action string `json:"action"`
	labProfile
	Slot  labSlot `json:"slot"`
	Owner string  `json:"owner"`
	Note  string  `json:"note"`
}
type labPermit struct {
	PlanID   string `json:"planId,omitempty"`
	Revision string `json:"revision"`
	Restore  string `json:"restore"`
}

func (sv *server) manageLabs(p params) (labCatalog, error) {
	var catalog labCatalog
	if !filepath.IsAbs(p.Project.Cwd) || p.Lab == nil {
		return catalog, errors.New("请选择项目和测试环境。")
	}
	err := sv.j.transact(func(tx *sql.Tx) error {
		now := time.Now().UnixMilli()
		if p.Lab.Action != "list" {
			if !p.Confirmed || !validEnvironment(p.Lab.Name) {
				return errors.New("请确认环境名称和操作。")
			}
			if err := changeLab(tx, p.Lab, p.Project.Cwd, now); err != nil {
				return err
			}
		}
		catalog = labCatalog{[]labProfile{}, []labSlot{}, []labUsage{}}
		profiles, err := tx.Query("SELECT name,nodes,description,restore,revision FROM lab_profiles ORDER BY name")
		if err != nil {
			return err
		}
		defer profiles.Close()
		for profiles.Next() {
			var row labProfile
			if err = profiles.Scan(&row.Name, &row.Nodes, &row.Description, &row.Restore, &row.Revision); err != nil {
				return err
			}
			catalog.Profiles = append(catalog.Profiles, row)
		}
		if err = profiles.Err(); err != nil {
			return err
		}
		slots, err := tx.Query("SELECT id,name,starts,ends,task,cwd=? FROM lab_slots WHERE ends>? ORDER BY starts", p.Project.Cwd, now)
		if err != nil {
			return err
		}
		defer slots.Close()
		for slots.Next() {
			var row labSlot
			if err = slots.Scan(&row.ID, &row.Name, &row.Starts, &row.Ends, &row.Task, &row.Mine); err != nil {
				return err
			}
			catalog.Slots = append(catalog.Slots, row)
		}
		if err = slots.Err(); err != nil {
			return err
		}
		uses, err := tx.Query("SELECT name,owner,state,detail,updated FROM lab_uses ORDER BY updated DESC")
		if err != nil {
			return err
		}
		defer uses.Close()
		for uses.Next() {
			var row labUsage
			if err = uses.Scan(&row.Name, &row.Owner, &row.State, &row.Detail, &row.Updated); err != nil {
				return err
			}
			catalog.Usage = append(catalog.Usage, row)
		}
		return uses.Err()
	})
	return catalog, err
}

func getLab(tx queryer, name string) (labProfile, error) {
	lab := labProfile{Name: name}
	err := tx.QueryRow("SELECT name,nodes,description,restore,revision FROM lab_profiles WHERE name=?", name).Scan(&lab.Name, &lab.Nodes, &lab.Description, &lab.Restore, &lab.Revision)
	if errors.Is(err, sql.ErrNoRows) {
		return lab, nil
	}
	return lab, err
}

func changeLab(tx *sql.Tx, op *labOperation, cwd string, now int64) error {
	name := op.Name
	if op.Action == "recover" {
		if !validFixText(op.Note, 1000) || op.Owner == "" {
			return errors.New("需要核对任务并填写恢复证据。")
		}
		result, err := tx.Exec("UPDATE lab_uses SET state='ready',detail=?,updated=? WHERE name=? AND owner=? AND state='recovery'", op.Note, now, name, op.Owner)
		if err != nil {
			return err
		}
		if n, _ := result.RowsAffected(); n != 1 {
			return errors.New("恢复记录已变化。")
		}
		return nil
	}
	var busy bool
	if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM lab_uses WHERE name=? AND state!='ready')", name).Scan(&busy); err != nil {
		return err
	}
	if busy {
		return errors.New("环境正在使用或等待恢复。")
	}
	lab, err := getLab(tx, name)
	if err != nil {
		return err
	}
	if lab.Revision != op.Revision {
		return errors.New("环境配置已变化，请刷新。")
	}
	if _, err = tx.Exec("DELETE FROM lab_slots WHERE ends<=?", now); err != nil {
		return err
	}
	switch op.Action {
	case "save", "delete":
		var reserved bool
		if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM lab_slots WHERE name=?)", name).Scan(&reserved); err != nil {
			return err
		}
		if reserved {
			return errors.New("请先取消该环境的有效预约。")
		}
		if op.Action == "delete" {
			if _, err = tx.Exec("DELETE FROM lab_uses WHERE name=?", name); err != nil {
				return err
			}
			_, err = tx.Exec("DELETE FROM lab_profiles WHERE name=?", name)
			return err
		}
		if !validFixText(op.Nodes, 1500) || len([]rune(op.Description)) > 1000 || op.Restore != "" && (!validFixText(op.Restore, 16000) || emptyCheck(op.Restore)) {
			return errors.New("请核对节点清单、用途和恢复命令。")
		}
		_, err = tx.Exec("INSERT OR REPLACE INTO lab_profiles VALUES(?,?,?,?,?)", name, op.Nodes, op.Description, op.Restore, rand.Text())
	case "reserve":
		s := op.Slot
		if lab.Revision == "" || s.Starts < now-60000 || s.Ends <= now || s.Ends <= s.Starts || s.Ends-s.Starts > int64(7*24*time.Hour/time.Millisecond) {
			return errors.New("请选择已登记的环境和未来七天以内的预约时长。")
		}
		if s.Task != "" {
			var valid bool
			if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM fix_runs WHERE cwd=? AND id=? AND phase NOT IN ('passed','closed'))", cwd, s.Task).Scan(&valid); err != nil {
				return err
			}
			if !valid {
				return errors.New("请选择本项目未结束的任务。")
			}
		}
		if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM lab_slots WHERE name=? AND starts<? AND ends>?)", name, s.Ends, s.Starts).Scan(&busy); err != nil {
			return err
		}
		if busy {
			return errors.New("预约时间冲突。")
		}
		_, err = tx.Exec("INSERT INTO lab_slots VALUES(?,?,?,?,?,?)", rand.Text(), name, cwd, s.Task, s.Starts, s.Ends)
	case "cancel":
		result, e := tx.Exec("DELETE FROM lab_slots WHERE id=? AND name=? AND cwd=?", op.Slot.ID, name, cwd)
		if e != nil {
			return e
		}
		if n, _ := result.RowsAffected(); n != 1 {
			return errors.New("本项目的预约已变化。")
		}
	default:
		return errors.New("未知的环境操作。")
	}
	return err
}

func (sv *server) acquireLab(f *fixRun) error {
	return sv.j.transact(func(tx *sql.Tx) error {
		name := f.Planning.Environment
		lab, err := getLab(tx, name)
		if err != nil {
			return err
		}
		if lab.Revision != f.LabPermit.Revision || lab.Restore != f.LabPermit.Restore && (lab.Restore != "" || f.LabPermit.PlanID == "" || f.LabPlan == nil || f.LabPermit.Restore != f.LabPlan.Restore) {
			return errors.New("环境或恢复命令已变化，请重新授权。")
		}
		now := time.Now().UnixMilli()
		window := int64(30 * time.Minute / time.Millisecond)
		count := 1
		if f.LabPermit.PlanID != "" {
			count = len(f.LabPlan.Steps)
		}
		if f.LabPermit.Restore != "" {
			count++
		}
		if f.LabPermit.PlanID != "" && f.LabPlan.CompareParent {
			count *= 2
		}
		window *= int64(count)
		var busy bool
		if err = tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM lab_slots WHERE name=? AND ends>? AND starts<? AND
 (cwd!=? OR (task!='' AND task!=?) OR starts>? OR ends<?))`, name, now, now+window, f.Project.Cwd, f.ID, now, now+window).Scan(&busy); err != nil {
			return err
		}
		if busy {
			return errors.New("环境已预约或剩余时间不足。请预留每条命令 30 分钟。")
		}
		result, err := tx.Exec(`INSERT INTO lab_uses VALUES(?,?,'running','',?)
 ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,state='running',detail='',updated=excluded.updated WHERE lab_uses.state='ready'`, name, f.ID, now)
		if err != nil {
			return err
		}
		if n, _ := result.RowsAffected(); n != 1 {
			return errors.New("测试环境正在使用或待恢复，请核对环境状态。")
		}
		f.LabProfile = &lab
		return nil
	})
}

func (sv *server) releaseLab(f *fixRun, recovery bool, detail string) error {
	state := "ready"
	if recovery {
		state = "recovery"
	}
	result, err := sv.j.Exec("UPDATE lab_uses SET state=?,detail=?,updated=? WHERE name=? AND owner=? AND state='running'", state, detail, time.Now().UnixMilli(), f.Planning.Environment, f.ID)
	if err != nil {
		return err
	}
	if n, _ := result.RowsAffected(); n != 1 {
		return errors.New("环境锁状态不一致，请人工核对。")
	}
	return nil
}

func (sv *server) restoreLab(f *fixRun) error {
	probe := *f
	probe.LabCommand = f.LabPermit.Restore
	check, err := sv.inspectFixAt(&probe, f.LocalCheck.Fingerprint)
	if err != nil {
		return err
	}
	if check.ExitCode == nil || check.Fingerprint != f.LocalCheck.Fingerprint {
		return errors.New("无法确认恢复结果。")
	}
	f.RestoreCheck = &checkEvidence{probe.LabCommand, clipFixText(check.Output), *check.ExitCode, check.Fingerprint}
	if *check.ExitCode != 0 {
		return fmt.Errorf("恢复命令退出码 %d，请先恢复环境。", *check.ExitCode)
	}
	return nil
}

func (f *fixRun) labContext() string {
	if f.LabProfile == nil {
		return ""
	}
	return strings.Join([]string{"环境", f.LabProfile.Name, f.LabProfile.Description, f.LabProfile.Nodes}, " ") + "\n"
}
