package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
)

type directoryTree struct {
	ID     string `json:"id"`
	Cwd    string `json:"cwd"`
	Branch string `json:"branch"`
	Base   string `json:"base,omitempty"`
	Status string `json:"status,omitempty"`
}

type directoryEntry struct {
	ID           string         `json:"id"`
	Agent        string         `json:"agent"`
	Project      project        `json:"project"`
	Tree         *directoryTree `json:"tree,omitempty"`
	Title        string         `json:"title"`
	Rename       string         `json:"rename,omitempty"`
	Cursor       int64          `json:"cursor,omitempty"`
	ExistingOnly bool           `json:"existingOnly,omitempty"`
	Owner        bool           `json:"owner,omitempty"`
	Claimed      bool           `json:"claimed,omitempty"`
}

const directorySchema = `
CREATE TABLE IF NOT EXISTS session_directory(id TEXT PRIMARY KEY, agent TEXT NOT NULL, project BLOB NOT NULL, tree BLOB, title TEXT NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, named INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS directory_renames(operation TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS directory_version(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL);
INSERT OR IGNORE INTO directory_version VALUES(1,1);
CREATE TABLE IF NOT EXISTS deleted_sessions(id TEXT PRIMARY KEY, agent TEXT NOT NULL, cwd TEXT NOT NULL, native TEXT NOT NULL, revision INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS deleted_revision ON deleted_sessions(revision);
CREATE INDEX IF NOT EXISTS deleted_native ON deleted_sessions(agent,cwd,native) WHERE native<>'';
CREATE TRIGGER IF NOT EXISTS directory_tombstone AFTER INSERT ON deleted_sessions BEGIN UPDATE directory_version SET revision=revision+1; END;
CREATE TRIGGER IF NOT EXISTS reject_deleted_session BEFORE INSERT ON sessions WHEN EXISTS(SELECT 1 FROM deleted_sessions WHERE id=NEW.id)
 BEGIN SELECT RAISE(ABORT,'此 Maestro 会话已从开发机删除'); END;
CREATE TRIGGER IF NOT EXISTS directory_insert AFTER INSERT ON session_directory BEGIN UPDATE directory_version SET revision=revision+1; END;
CREATE TRIGGER IF NOT EXISTS directory_update AFTER UPDATE ON session_directory BEGIN UPDATE directory_version SET revision=revision+1; END;
CREATE TRIGGER IF NOT EXISTS directory_session_insert AFTER INSERT ON sessions BEGIN
 INSERT OR IGNORE INTO session_directory(id,agent,project,title) VALUES(NEW.id,NEW.agent,json_extract(CAST(NEW.meta AS TEXT),'$.project'),'');
END;
INSERT OR IGNORE INTO session_directory(id,agent,project,title)
 SELECT id,agent,json_extract(CAST(meta AS TEXT),'$.project'),COALESCE(NULLIF(json_extract(CAST(meta AS TEXT),'$.contextTitle'),''),
  (SELECT COALESCE(NULLIF(substr(trim(replace(json_extract(CAST(e.entry AS TEXT),'$.body'),char(10),' ')),1,48),''),'图片会话')
   FROM events e WHERE e.id=sessions.id AND json_extract(CAST(e.entry AS TEXT),'$.kind')='user' ORDER BY seq LIMIT 1),'') FROM sessions
 WHERE id NOT IN (SELECT id FROM session_directory) AND json_extract(CAST(meta AS TEXT),'$.project.cwd') IS NOT NULL;`

func defaultDirectoryEntry(tx *sql.Tx, s *session) error {
	projectJSON, err := json.Marshal(s.Project)
	if err != nil {
		return err
	}
	_, err = tx.Exec("INSERT OR IGNORE INTO session_directory(id,agent,project,title) VALUES(?,?,?,'')", s.ID, s.Agent, projectJSON)
	return err
}

func registerDirectoryEntry(tx *sql.Tx, entry directoryEntry) error {
	cwd := entry.Project.Cwd
	if entry.Tree != nil {
		if entry.Tree.ID == "" || !filepath.IsAbs(entry.Tree.Cwd) {
			return errors.New("会话工作树无效")
		}
		cwd = entry.Tree.Cwd
	}
	if entry.ID == "" || !filepath.IsAbs(entry.Project.Cwd) || (entry.Agent != "codex" && entry.Agent != "agy") || len([]rune(entry.Title)) > 100 {
		return errors.New("会话目录信息无效")
	}
	s, err := load(tx, entry.ID)
	if errors.Is(err, errDeletedSession) {
		return nil
	}
	if errors.Is(err, sql.ErrNoRows) {
		if entry.ExistingOnly {
			return nil
		}
		s = session{ID: entry.ID, Agent: entry.Agent, Project: entry.Project, State: "idle"}
		s.Project.Cwd = cwd
		if err = save(tx, &s); err != nil {
			return err
		}
	} else if err != nil {
		return err
	}
	if s.Project.Cwd != cwd || s.Agent != entry.Agent {
		return errors.New("会话所属目录或 Agent 已变化")
	}
	projectJSON, err := json.Marshal(entry.Project)
	if err != nil {
		return err
	}
	treeJSON, err := json.Marshal(entry.Tree)
	if err != nil {
		return err
	}
	title := strings.TrimSpace(entry.Title)
	seedTitle := title
	if entry.Cursor < s.ContextStart && s.ContextTitle != "" {
		seedTitle = ""
	}
	level := 1
	if entry.Owner {
		level = 2
	}
	_, err = tx.Exec(`UPDATE session_directory SET project=?,tree=?,claimed=?,title=CASE WHEN named=1 OR ? IN ('','新会话') THEN title ELSE ? END WHERE id=? AND claimed<?`, projectJSON, treeJSON, level, seedTitle, seedTitle, entry.ID, level)
	if err != nil || entry.Rename == "" {
		return err
	}
	result, err := tx.Exec("INSERT OR IGNORE INTO directory_renames VALUES(?)", entry.Rename)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil || n == 0 {
		return err
	}
	_, err = tx.Exec("UPDATE session_directory SET title=?,named=1 WHERE id=? AND (title<>? OR named=0)", title, entry.ID, title)
	return err
}

type blockedFix struct {
	ID    string `json:"id"`
	Cwd   string `json:"cwd"`
	Issue string `json:"issue"`
}

func (j *journal) sessionDirectory(p params) (any, error) {
	result := struct {
		BlockedFixes []blockedFix     `json:"blockedFixes,omitempty"`
		Deleted      []deletedSession `json:"deleted,omitempty"`
		Revision     int64            `json:"revision"`
		Sessions     []directoryEntry `json:"sessions"`
	}{}
	err := j.transact(func(tx *sql.Tx) error {
		for _, entry := range p.Directory {
			if err := registerDirectoryEntry(tx, entry); err != nil {
				return err
			}
		}
		if err := tx.QueryRow("SELECT revision FROM directory_version WHERE id=1").Scan(&result.Revision); err != nil {
			return err
		}
		blocked, err := tx.Query(`SELECT id,cwd,json_extract(CAST(data AS TEXT),'$.issue') FROM fix_runs
 WHERE phase='blocked' AND COALESCE(json_extract(CAST(data AS TEXT),'$.main'),'')='' ORDER BY rowid`)
		if err != nil {
			return err
		}
		defer blocked.Close()
		for blocked.Next() {
			var f blockedFix
			if err := blocked.Scan(&f.ID, &f.Cwd, &f.Issue); err != nil {
				return err
			}
			result.BlockedFixes = append(result.BlockedFixes, f)
		}
		if err := blocked.Err(); err != nil {
			return err
		}
		if result.Revision == p.After && len(p.Directory) == 0 {
			return nil
		}
		rows, err := tx.Query("SELECT id,agent,project,tree,title,claimed>0 FROM session_directory ORDER BY rowid")
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var e directoryEntry
			var projectJSON, treeJSON []byte
			if err := rows.Scan(&e.ID, &e.Agent, &projectJSON, &treeJSON, &e.Title, &e.Claimed); err != nil {
				return err
			}
			if err := json.Unmarshal(projectJSON, &e.Project); err != nil {
				return err
			}
			if len(treeJSON) > 0 {
				if err := json.Unmarshal(treeJSON, &e.Tree); err != nil {
					return err
				}
			}
			result.Sessions = append(result.Sessions, e)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		after := p.After
		if len(p.Directory) != 0 || after > result.Revision {
			after = 0
		}
		removed, err := tx.Query("SELECT id,agent,cwd,native FROM deleted_sessions WHERE revision>?", after)
		if err != nil {
			return err
		}
		defer removed.Close()
		for removed.Next() {
			var d deletedSession
			if err := removed.Scan(&d.ID, &d.Agent, &d.Cwd, &d.Native); err != nil {
				return err
			}
			result.Deleted = append(result.Deleted, d)
		}
		return removed.Err()
	})
	return result, err
}
