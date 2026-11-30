package main

import (
	"bufio"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"path/filepath"
)

func agyScope(dir, cwd string, ids []string) (map[string]bool, error) {
	scope := make(map[string]bool)
	pending := make(map[string]bool, len(ids))
	for _, id := range ids {
		pending[id] = true
	}
	if err := readAgySummaries(dir, cwd, ids, scope, pending); err != nil {
		return nil, err
	}
	if len(pending) > 0 {
		if err := readAgyInputDirectories(filepath.Join(dir, "history.jsonl"), cwd, scope, pending); err != nil {
			return nil, err
		}
	}
	if len(pending) > 0 {
		var last map[string]string
		data, err := os.ReadFile(filepath.Join(dir, "cache", "last_conversations.json"))
		switch {
		case err == nil:
			if err = json.Unmarshal(data, &last); err != nil {
				return nil, err
			}
		case !errors.Is(err, os.ErrNotExist):
			return nil, err
		}
		for path, id := range last {
			if pending[id] && filepath.IsAbs(path) {
				scope[id] = scope[id] || filepath.Clean(path) == cwd
			}
		}
		for id := range pending {
			if _, known := scope[id]; known || filepath.Base(id) != id {
				continue
			}
			_, err := os.Stat(filepath.Join(dir, "conversations", id+".db"))
			if err == nil {
				scope[id] = false
			} else if !errors.Is(err, os.ErrNotExist) {
				return nil, err
			}
		}
	}
	return scope, nil
}

func readAgySummaries(dir, cwd string, ids []string, scope, pending map[string]bool) error {
	index := filepath.Join(dir, "conversation_summaries.db")
	if _, err := os.Stat(index); errors.Is(err, os.ErrNotExist) {
		return nil
	} else if err != nil {
		return err
	}
	uri := url.URL{Scheme: "file", Path: index, RawQuery: "mode=ro"}
	db, err := sql.Open("sqlite", uri.String())
	if err != nil {
		return err
	}
	defer db.Close()
	data, err := json.Marshal(ids)
	if err != nil {
		return err
	}
	rows, err := db.Query("SELECT conversation_id, workspace_uris FROM conversation_summaries WHERE conversation_id IN (SELECT value FROM json_each(?))", string(data))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var raw sql.NullString
		if err := rows.Scan(&id, &raw); err != nil {
			return err
		}
		scope[id] = false
		var uris []string
		if raw.String == "" || json.Unmarshal([]byte(raw.String), &uris) != nil || len(uris) == 0 {
			continue
		}
		delete(pending, id)
		for _, value := range uris {
			u, err := url.Parse(value)
			if err == nil && u.Scheme == "file" && (u.Host == "" || u.Host == "localhost") && filepath.Clean(u.Path) == cwd {
				scope[id] = true
				break
			}
		}
	}
	return rows.Err()
}

func readAgyInputDirectories(path, cwd string, scope, pending map[string]bool) error {
	file, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer file.Close()
	reader := bufio.NewReader(file)
	for len(pending) > 0 {
		line, err := reader.ReadBytes('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		var row struct {
			ConversationID string `json:"conversationId"`
			Workspace      string `json:"workspace"`
		}
		if json.Unmarshal(line, &row) == nil && pending[row.ConversationID] && filepath.IsAbs(row.Workspace) {
			scope[row.ConversationID] = filepath.Clean(row.Workspace) == cwd
			delete(pending, row.ConversationID)
		}
		if err != nil {
			break
		}
	}
	return nil
}

func checkAgyScope() error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	cwd, err := os.Getwd()
	if err != nil {
		return err
	}
	var ids []string
	if err = json.NewDecoder(os.Stdin).Decode(&ids); err != nil {
		return err
	}
	scope, err := agyScope(filepath.Join(home, ".gemini", "antigravity-cli"), cwd, ids)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(scope)
}
