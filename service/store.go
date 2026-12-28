package main

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

type project struct {
	Name     string `json:"name"`
	Cwd      string `json:"cwd"`
	CodexBin string `json:"codexBin"`
	AgyBin   string `json:"agyBin"`
}
type question struct {
	Picker  bool   `json:"picker,omitempty"`
	Key     string `json:"key"`
	Title   string `json:"title"`
	Details string `json:"details"`
	Options []struct {
		ID          string `json:"id"`
		Label       string `json:"label"`
		Description string `json:"description,omitempty"`
	} `json:"options"`
	FreeText bool `json:"freeText"`
	GoalEdit bool `json:"goalEdit,omitempty"`
}
type agentStatus struct {
	Model   string `json:"model,omitempty"`
	Effort  string `json:"effort,omitempty"`
	Cwd     string `json:"cwd,omitempty"`
	Branch  string `json:"branch,omitempty"`
	Version string `json:"version,omitempty"`
	Context *struct {
		Tokens int64 `json:"tokens"`
		Window int64 `json:"window,omitempty"`
	} `json:"context,omitempty"`
}
type codexStatus struct {
	TotalTokens *int64 `json:"totalTokens,omitempty"`
	agentStatus
	ServiceTier string `json:"serviceTier,omitempty"`
	Weekly      *struct {
		Remaining float64 `json:"remaining"`
		ResetsAt  int64   `json:"resetsAt,omitempty"`
	} `json:"weekly,omitempty"`
}
type session struct {
	WaitingSince    int64           `json:"waitingSince,omitempty"`
	DeliveryID      string          `json:"deliveryId,omitempty"`
	FixMain         bool            `json:"fixMain,omitempty"`
	FixID           string          `json:"fixId,omitempty"`
	FixPhase        string          `json:"fixPhase,omitempty"`
	GoalNeedsResume bool            `json:"goalNeedsResume,omitempty"`
	GoalCheckpoint  *goalCheckpoint `json:"goalCheckpoint,omitempty"`
	GoalAction      goalAction      `json:"goalAction,omitempty"`
	AgyGoal         *agyGoal        `json:"agyGoal,omitempty"`
	ServiceTier     string          `json:"serviceTier,omitempty"`
	ContextStart    int64           `json:"contextStart,omitempty"`
	ContextTitle    string          `json:"contextTitle,omitempty"`
	QueueReason     string          `json:"queueReason,omitempty"`
	QueuePaused     bool            `json:"queuePaused,omitempty"`
	Queue           []queuedMessage `json:"queue,omitempty"`
	Compacting      bool            `json:"compacting,omitempty"`
	Effort          string          `json:"effort,omitempty"`
	Model           string          `json:"model,omitempty"`
	CodexStatus     *codexStatus    `json:"codexStatus,omitempty"`
	AgyStatus       *agentStatus    `json:"agyStatus,omitempty"`
	Outcome         string          `json:"outcome,omitempty"`
	ID              string          `json:"id"`
	Project         project         `json:"project"`
	Agent           string          `json:"agent"`
	Native          string          `json:"nativeId"`
	State           string          `json:"state"`
	Turn            string          `json:"turn"`
	NativeTurn      string          `json:"nativeTurn"`
	Requests        []question      `json:"requests"`
	Seq             int64           `json:"seq"`
	Imported        bool            `json:"imported"`
}
type entry struct {
	Execution   *commandExecution `json:"execution,omitempty"`
	Progress    json.RawMessage   `json:"progress,omitempty"`
	NativeTurn  string            `json:"nativeTurn,omitempty"`
	FileChanges json.RawMessage   `json:"fileChanges,omitempty"`
	Questions   json.RawMessage   `json:"questions,omitempty"`
	Key         string            `json:"key"`
	Kind        string            `json:"kind"`
	Label       string            `json:"label,omitempty"`
	Body        string            `json:"body"`
	Append      bool              `json:"append,omitempty"`
	Images      json.RawMessage   `json:"images,omitempty"`
	Time        int64             `json:"time"`
}
type journal struct {
	*sql.DB
	identity string
}

func openJournal(dir string) (*journal, error) {
	db, err := sql.Open("sqlite", filepath.Join(dir, "sessions.db"))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	j := &journal{DB: db}
	_, err = db.Exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS routines(id TEXT PRIMARY KEY,cwd TEXT NOT NULL,project BLOB NOT NULL,spec BLOB NOT NULL,minutes INTEGER NOT NULL,next INTEGER NOT NULL,removed INTEGER NOT NULL DEFAULT 0);
 CREATE INDEX IF NOT EXISTS routine_schedule ON routines(next) WHERE next>0;
 CREATE TABLE IF NOT EXISTS routine_runs(session TEXT PRIMARY KEY,routine TEXT NOT NULL,started INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS routine_history ON routine_runs(routine,started DESC);
 CREATE TABLE IF NOT EXISTS routine_triggers(operation TEXT PRIMARY KEY,routine TEXT NOT NULL,session TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS service(identity TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,agent TEXT,native TEXT,meta BLOB NOT NULL, UNIQUE(agent,native));
 CREATE TABLE IF NOT EXISTS events(id TEXT,seq INTEGER,entry BLOB NOT NULL,PRIMARY KEY(id,seq));
 CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY,session TEXT NOT NULL,method TEXT NOT NULL,digest TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS queued_messages(id TEXT NOT NULL, operation TEXT PRIMARY KEY, payload BLOB NOT NULL, preview TEXT NOT NULL, images INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS queued_session ON queued_messages(id);
 CREATE TABLE IF NOT EXISTS steer_results(operation TEXT PRIMARY KEY,error TEXT);
 UPDATE steer_results SET error='服务重启前未收到追加回执，请核对原会话。' WHERE error IS NULL;`)
	if err == nil {
		_, err = db.Exec(workflowSchema + jointSchema + labSchema + capabilitySchema + directorySchema + shippingSchema + insightsSchema + fixSchema + fixBatchSchema + integrationSchema + deliverySchema + replaySchema + causeSchema)
	}
	if err == nil {
		_, err = db.Exec("INSERT INTO service SELECT ? WHERE NOT EXISTS (SELECT 1 FROM service)", rand.Text())
	}
	if err == nil {
		err = db.QueryRow("SELECT identity FROM service").Scan(&j.identity)
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	return j, nil
}

type queryer interface{ QueryRow(string, ...any) *sql.Row }

func load(q queryer, id string) (session, error) {
	var data []byte
	var s session
	err := q.QueryRow("SELECT meta FROM sessions WHERE id=?", id).Scan(&data)
	if errors.Is(err, sql.ErrNoRows) {
		var deleted bool
		if lookupErr := q.QueryRow("SELECT EXISTS(SELECT 1 FROM deleted_sessions WHERE id=?)", id).Scan(&deleted); lookupErr != nil {
			return s, lookupErr
		}
		if deleted {
			return s, errDeletedSession
		}
	}
	if err == nil {
		err = json.Unmarshal(data, &s)
		if s.Outcome == "goalNeedsResume" || (s.State == "idle" && s.Outcome == "goalActive") {
			s.GoalNeedsResume, s.QueuePaused, s.Outcome = true, true, "goalNeedsResume"
		}
	}
	return s, err
}
func save(tx *sql.Tx, s *session) error {
	data, err := json.Marshal(s)
	if err != nil {
		return err
	}
	_, err = tx.Exec(`INSERT INTO sessions VALUES(?,?,NULLIF(?,''),?) ON CONFLICT(id) DO UPDATE SET native=excluded.native,meta=excluded.meta`, s.ID, s.Agent, s.Native, data)
	return err
}
func recordState(tx *sql.Tx, s *session) error {
	data, err := json.Marshal(s)
	if err != nil {
		return err
	}
	return add(tx, s, entry{Kind: "state", Key: s.Turn + "/state", Body: string(data)})
}

func add(tx *sql.Tx, s *session, e entry) error {
	if e.Kind == "" {
		return errors.New("事件缺少类型")
	}
	if e.Kind == "user" {
		if err := defaultDirectoryEntry(tx, s); err != nil {
			return err
		}
		title := []rune(strings.Join(strings.Fields(e.Body), " "))
		if len(title) > 48 {
			title = title[:48]
		}
		if len(title) == 0 {
			title = []rune("图片会话")
		}
		if _, err := tx.Exec("UPDATE session_directory SET title=? WHERE id=? AND title=''", string(title), s.ID); err != nil {
			return err
		}
	}
	if e.Key == "" {
		e.Key = rand.Text()
	}
	if e.Time == 0 {
		e.Time = time.Now().UnixMilli()
	}
	data, err := json.Marshal(e)
	if err != nil {
		return err
	}
	s.Seq++
	_, err = tx.Exec("INSERT INTO events VALUES(?,?,?)", s.ID, s.Seq, data)
	return err
}
func (j *journal) transact(fn func(*sql.Tx) error) error {
	tx, err := j.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

type event struct {
	Seq   int64           `json:"seq"`
	Entry json.RawMessage `json:"entry"`
}

func (j *journal) sync(id string, after int64) (any, error) {
	var s session
	var title string
	var revision int64
	entries := []event{}
	err := j.transact(func(tx *sql.Tx) error {
		var err error
		s, err = load(tx, id)
		if err != nil {
			return err
		}
		err = tx.QueryRow("SELECT d.title,v.revision FROM session_directory d CROSS JOIN directory_version v WHERE d.id=?", id).Scan(&title, &revision)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if s.FixID != "" {
			if err = tx.QueryRow("SELECT phase FROM fix_runs WHERE id=?", s.FixID).Scan(&s.FixPhase); err != nil {
				return err
			}
		}
		s.Queue, err = queued(tx, id)
		if err != nil {
			return err
		}
		if after < 0 || after > s.Seq {
			return fmt.Errorf("事件序号 %d 超出范围", after)
		}
		rows, err := tx.Query("SELECT seq,entry FROM events WHERE id=? AND seq>? ORDER BY seq LIMIT 100", id, after)
		if err != nil {
			return err
		}
		defer rows.Close()
		size := 0
		for rows.Next() {
			var e event
			var data []byte
			if err := rows.Scan(&e.Seq, &data); err != nil {
				return err
			}
			e.Entry = data
			entries = append(entries, e)
			size += len(data)
			if size > 1024*1024 {
				break
			}
		}
		return rows.Err()
	})
	if errors.Is(err, errDeletedSession) {
		return map[string]any{"missing": true, "deleted": true}, nil
	}
	if errors.Is(err, sql.ErrNoRows) {
		return map[string]any{"missing": true}, nil
	}
	return map[string]any{"session": s, "events": entries, "directoryTitle": title, "directoryRevision": revision}, err
}
