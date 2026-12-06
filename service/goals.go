package main

import "strings"

type goalAction string

func parseGoalAction(text string) goalAction {
	text = strings.TrimSpace(text)
	fields := strings.Fields(text)
	if len(fields) == 0 || fields[0] != "/goal" {
		return ""
	}
	arg := strings.TrimSpace(strings.TrimPrefix(text, "/goal"))
	switch arg {
	case "", "status":
		return "status"
	case "pause", "resume", "clear":
		return goalAction(arg)
	}
	if len(fields) > 1 && fields[1] == "edit" {
		return "edit"
	}
	return "start"
}

func (a goalAction) executes() bool {
	return a == "start" || a == "resume"
}

func (a goalAction) manages() bool {
	return a != "" && !a.executes()
}

type goalCheckpoint struct {
	Native string `json:"nativeId"`
	Turn   string `json:"turnId"`
	After  bool   `json:"after"`
}

func (s *session) applyGoalStatus(status string) {
	switch status {
	case "active":
		s.GoalNeedsResume = true
		s.Outcome = "goalNeedsResume"
	case "complete":
		s.GoalNeedsResume = false
		s.Outcome = "completed"
	case "paused", "blocked", "budgetLimited", "usageLimited", "cleared":
		s.GoalNeedsResume = false
		s.Outcome = "interrupted"
	default:
		s.Outcome = "interrupted"
	}
}

type turnResult struct {
	Note       string
	GoalStatus string
	Failed     bool
}

func (s *session) finishTurn(result turnResult) entry {
	if s.GoalAction == "" {
		s.Outcome = "completed"
		if result.Note == "已停止。" {
			s.Outcome = "interrupted"
		}
	} else if !(s.GoalAction == "status" && result.GoalStatus == "cleared" && !s.GoalNeedsResume) {
		s.applyGoalStatus(result.GoalStatus)
		if result.GoalStatus != "complete" {
			s.QueuePaused = true
		}
	}
	if result.Failed {
		s.Outcome = "failed"
		return entry{Kind: "error", Body: result.Note}
	}
	if result.Note != "" {
		return entry{Kind: "notice", Body: result.Note}
	}
	return entry{}
}
