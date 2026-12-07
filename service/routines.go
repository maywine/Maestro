package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"path/filepath"
	"strings"
	"time"
)

type routineSpec struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Prompt  string `json:"prompt"`
	Agent   string `json:"agent"`
	Minutes int    `json:"minutes"`
}
type routineView struct {
	routineSpec
	Next int64 `json:"next"`
}
type routineRun struct {
	ID      string `json:"id"`
	Started int64  `json:"started"`
	State   string `json:"state"`
	Outcome string `json:"outcome"`
}

func (sv *server) routineRequest(method string, p params) (any, error) {
	if !filepath.IsAbs(p.Project.Cwd) {
		return nil, errors.New("项目目录无效")
	}
	switch method {
	case "routineList":
		return sv.listRoutines(p.Project.Cwd)
	case "routineSave":
		return sv.saveRoutine(p)
	case "routineDelete":
		_, err := sv.j.Exec("UPDATE routines SET removed=1,minutes=0,next=0,project='{}',spec='{}' WHERE id=? AND cwd=?", p.ID, p.Project.Cwd)
		return true, err
	case "routineHistory":
		return sv.routineHistory(p.ID, p.Project.Cwd)
	default:
		if p.Operation == "" {
			return nil, errors.New("缺少运行请求编号")
		}
		return sv.fireRoutine(p.ID, p.Project.Cwd, p.Operation, time.Now().UnixMilli())
	}
}

func (sv *server) listRoutines(cwd string) ([]routineView, error) {
	rows, err := sv.j.Query("SELECT spec,next FROM routines WHERE cwd=? AND removed=0 ORDER BY rowid", cwd)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []routineView{}
	for rows.Next() {
		var item routineView
		var data []byte
		if err := rows.Scan(&data, &item.Next); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(data, &item.routineSpec); err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

func (sv *server) saveRoutine(p params) (bool, error) {
	spec := p.Routine
	if spec == nil || spec.ID == "" || len(spec.ID) > 100 ||
		strings.TrimSpace(spec.Name) == "" || len([]rune(spec.Name)) > 80 ||
		strings.TrimSpace(spec.Prompt) == "" || len([]rune(spec.Prompt)) > 16000 ||
		(spec.Agent != "codex" && spec.Agent != "agy") || spec.Minutes < 0 || spec.Minutes > 525600 {
		return false, errors.New("请检查任务名称、说明、Agent 和运行间隔")
	}
	data, err := json.Marshal(spec)
	if err != nil {
		return false, err
	}
	projectData, err := json.Marshal(p.Project)
	if err != nil {
		return false, err
	}
	var next int64
	if spec.Minutes > 0 {
		next = time.Now().Add(time.Duration(spec.Minutes) * time.Minute).UnixMilli()
	}
	result, err := sv.j.Exec(`INSERT INTO routines(id,cwd,project,spec,minutes,next) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET project=excluded.project,spec=excluded.spec,
   next=CASE WHEN routines.minutes=excluded.minutes THEN routines.next ELSE excluded.next END,minutes=excluded.minutes WHERE routines.cwd=excluded.cwd AND routines.removed=0`, spec.ID, p.Project.Cwd, projectData, data, spec.Minutes, next)
	if err != nil {
		return false, err
	}
	count, err := result.RowsAffected()
	if count == 0 {
		return false, errors.New("任务已删除或属于其他项目")
	}
	return true, err
}

func (sv *server) routineHistory(id, cwd string) ([]routineRun, error) {
	rows, err := sv.j.Query(`SELECT r.session,r.started,s.meta FROM routine_runs r JOIN routines d ON d.id=r.routine JOIN sessions s ON s.id=r.session WHERE d.id=? AND d.cwd=? AND d.removed=0 ORDER BY r.started DESC,r.rowid DESC LIMIT 30`, id, cwd)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []routineRun{}
	for rows.Next() {
		var item routineRun
		var data []byte
		var s session
		if err := rows.Scan(&item.ID, &item.Started, &data); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(data, &s); err != nil {
			return nil, err
		}
		item.State = s.State
		item.Outcome = s.Outcome
		items = append(items, item)
	}
	return items, rows.Err()
}

func (sv *server) fireRoutine(id, cwd, operation string, now int64) (string, error) {
	sv.mu.Lock()
	defer sv.mu.Unlock()
	var next job
	var sessionID string
	err := sv.j.transact(func(tx *sql.Tx) error {
		var projectData, specData []byte
		var minutes int
		var due int64
		err := tx.QueryRow("SELECT project,spec,minutes,next FROM routines WHERE id=? AND cwd=? AND removed=0", id, cwd).Scan(&projectData, &specData, &minutes, &due)
		if errors.Is(err, sql.ErrNoRows) {
			return errors.New("项目任务已删除")
		}
		if err != nil {
			return err
		}
		if operation == "" {
			if due == 0 || due > now {
				return nil
			}
			period := int64(minutes) * time.Minute.Milliseconds()
			if _, err := tx.Exec("UPDATE routines SET next=? WHERE id=?", now+period, id); err != nil {
				return err
			}
			if now-due >= period {
				return nil
			}
		} else {
			var source string
			err := tx.QueryRow("SELECT routine,session FROM routine_triggers WHERE operation=?", operation).Scan(&source, &sessionID)
			if err == nil {
				if source != id {
					return errors.New("运行请求编号冲突")
				}
				return nil
			}
			if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}
		err = tx.QueryRow(`SELECT r.session FROM routine_runs r JOIN sessions s ON s.id=r.session
      WHERE r.routine=? AND (json_extract(CAST(s.meta AS TEXT),'$.state')!='idle'
        OR json_extract(CAST(s.meta AS TEXT),'$.goalNeedsResume')=1
        OR json_extract(CAST(s.meta AS TEXT),'$.outcome') IN ('goalNeedsResume','goalActive')
        OR EXISTS(SELECT 1 FROM queued_messages q WHERE q.id=s.id)) ORDER BY r.rowid DESC LIMIT 1`, id).Scan(&sessionID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if sessionID == "" {
			var proj project
			var spec routineSpec
			if err := json.Unmarshal(projectData, &proj); err != nil {
				return err
			}
			if err := json.Unmarshal(specData, &spec); err != nil {
				return err
			}
			sessionID = rand.Text()
			s := session{ID: sessionID, Project: proj, Agent: spec.Agent, State: "idle"}
			p := params{ID: sessionID, Project: proj, Agent: spec.Agent, Operation: rand.Text(), Message: message{Text: spec.Prompt}}
			next, _, err = dispatchSessionMessage(tx, &s, p, nil, "send")
			if err != nil {
				return err
			}
			if err = recordState(tx, &s); err != nil {
				return err
			}
			if err = save(tx, &s); err != nil {
				return err
			}
			if _, err = tx.Exec("INSERT INTO routine_runs VALUES(?,?,?)", sessionID, id, now); err != nil {
				return err
			}
		}
		if operation != "" {
			_, err = tx.Exec("INSERT INTO routine_triggers VALUES(?,?,?)", operation, id, sessionID)
			return err
		}
		return nil
	})
	if err == nil && next.Mode == "send" {
		sv.launch(next)
	}
	return sessionID, err
}
func (sv *server) skipMissedRoutines() error {
	now := time.Now().UnixMilli()
	_, err := sv.j.Exec("UPDATE routines SET next=?+minutes*60000 WHERE next>0 AND next<=?", now, now)
	return err
}
func (sv *server) tickRoutines(now int64) error {
	rows, err := sv.j.Query("SELECT id,cwd FROM routines WHERE next>0 AND next<=? ORDER BY next", now)
	if err != nil {
		return err
	}
	var due [][2]string
	for rows.Next() {
		var item [2]string
		if err := rows.Scan(&item[0], &item[1]); err != nil {
			rows.Close()
			return err
		}
		due = append(due, item)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	for _, item := range due {
		if _, err := sv.fireRoutine(item[0], item[1], "", now); err != nil {
			log.Printf("定时运行任务失败: %v", err)
		}
	}
	return nil
}
func (sv *server) scheduleRoutines(ctx context.Context) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			if err := sv.tickRoutines(now.UnixMilli()); err != nil {
				log.Printf("读取项目任务失败: %v", err)
			}
		}
	}
}
