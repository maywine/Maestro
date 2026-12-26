package main

import "testing"

func TestGoalQueueReason(t *testing.T) {
	for _, reason := range []string{"blocked", "paused", "cleared", "budgetLimited", "usageLimited"} {
		s := session{GoalAction: "start", Agent: "codex"}
		s.finishTurn(turnResult{GoalStatus: reason}, "native")
		if !s.QueuePaused || s.QueueReason != reason {
			t.Fatalf("%s: queue paused=%v reason=%s", reason, s.QueuePaused, s.QueueReason)
		}
		s.applyGoalStatus("complete")
		if s.QueueReason != "" {
			t.Fatal("completed goal retained pause reason")
		}
	}
}
