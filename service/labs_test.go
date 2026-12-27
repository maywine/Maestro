package main

import (
	"testing"
	"time"
)

func TestLabReservationAndCrashRecovery(t *testing.T) {
	j, proj := automationJournal(t)
	sv := &server{j: j}
	profile := labProfile{Name: "lab-1", Nodes: "n1\nn2"}
	change := func(action string, slot labSlot) (labCatalog, error) {
		return sv.manageLabs(params{Project: proj, Confirmed: true, Lab: &labOperation{Action: action, labProfile: profile, Slot: slot}})
	}
	catalog, err := change("save", labSlot{})
	if err != nil {
		t.Fatal(err)
	}
	profile = catalog.Profiles[0]
	task := fixRun{ID: "task", Project: proj, LabPermit: labPermit{Revision: profile.Revision}}
	task.Planning.Environment = profile.Name
	now := time.Now()
	_, err = change("reserve", labSlot{Starts: now.UnixMilli(), Ends: now.Add(2 * time.Hour).UnixMilli()})
	if err != nil {
		t.Fatal(err)
	}
	foreign := task
	foreign.Project.Cwd = t.TempDir()
	if sv.acquireLab(&foreign) == nil {
		t.Fatal("cross-project reservation ignored")
	}
	if err = sv.acquireLab(&task); err != nil {
		t.Fatal(err)
	}
	if err = sv.recoverFixes(); err != nil {
		t.Fatal(err)
	}
	if sv.acquireLab(&task) == nil {
		t.Fatal("reused after interrupted lab command")
	}
	catalog, err = change("list", labSlot{})
	if err != nil || catalog.Usage[0].State != "recovery" {
		t.Fatal(err, catalog)
	}
	if _, err = change("delete", labSlot{}); err == nil {
		t.Fatal("deleted pending lab")
	}
}

func TestRecoveryAfterCheckFailure(t *testing.T) {
	j, proj := automationJournal(t)
	sv := &server{j: j}
	task := fixRun{ID: "task", Project: proj}
	task.Planning.Environment = "test-1"
	if err := sv.acquireLab(&task); err != nil {
		t.Fatal(err)
	}
	if err := sv.releaseLab(&task, true, "failed"); err != nil {
		t.Fatal(err)
	}
	action := labOperation{Action: "recover", Owner: task.ID, labProfile: labProfile{Name: task.Planning.Environment}, Note: "service restored"}
	if _, err := sv.manageLabs(params{Project: proj, Confirmed: true, Lab: &action}); err != nil {
		t.Fatal(err)
	}
	if err := sv.acquireLab(&task); err != nil {
		t.Fatal(err)
	}
}
