package main

import (
	"encoding/json"
	"testing"
)

func TestRepairSavedWithShipment(t *testing.T) {
	dir := t.TempDir()
	j, err := openJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { j.Close() }()
	initial := shipment{ID: "delivery", State: "poll", shipPolicy: shipPolicy{Limit: 1}, Project: project{Cwd: dir}}
	data, err := json.Marshal(initial)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = j.Exec("INSERT INTO shipments(id,cwd,data,due,busy) VALUES(?,?,?,1,1)", initial.ID, dir, data); err != nil {
		t.Fatal(err)
	}
	if _, err = j.Exec("CREATE TRIGGER fail_shipment BEFORE UPDATE ON shipments BEGIN SELECT RAISE(ABORT,'write error'); END;"); err != nil {
		t.Fatal(err)
	}
	f := fixRun{ID: "repair", Project: initial.Project}
	f.begin("preparing")
	next := initial
	next.newRepair = &f
	next.State = "repair"
	next.Repairs = []string{f.ID}
	next.Repair = f.ID
	if j.saveShipStep(&next, 1) == nil {
		t.Fatal("expected failure")
	}
	var count int
	if err = j.QueryRow("SELECT count(*) FROM fix_runs").Scan(&count); err != nil || count != 0 {
		t.Fatalf("orphan repair %d %v", count, err)
	}
	if _, err = j.Exec("DROP TRIGGER fail_shipment"); err != nil {
		t.Fatal(err)
	}
	if err = j.saveShipStep(&next, 1); err != nil {
		t.Fatal(err)
	}
	j.Close()
	j, err = openJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	recovered, err := readShip(j.QueryRow("SELECT data,busy,stopped FROM shipments WHERE id=?", initial.ID))
	if err != nil || recovered.State != "repair" || recovered.Repair != f.ID || len(recovered.Repairs) != 1 || recovered.Repairs[0] != f.ID || recovered.Busy {
		t.Fatalf("lost repair assignment %v %+v", err, recovered)
	}
	if err = j.QueryRow("SELECT count(*) FROM fix_runs WHERE id=?", recovered.Repair).Scan(&count); err != nil || count != 1 {
		t.Fatalf("missing repair %d %v", count, err)
	}
}

func TestShipmentWaitingStates(t *testing.T) {
	for _, state := range []string{"SCHEDULED", "WAITING_FOR_RESOURCE", "WAITING_FOR_CALLBACK", "SUCCESS"} {
		failures, waiting, err := shippingChecks([]checkStatus{{Name: "pipeline", State: state}})
		if err != nil || len(failures) > 0 || waiting != (state != "SUCCESS") {
			t.Fatalf("unexpected %s: %v %v %v", state, err, failures, waiting)
		}
	}
	if _, _, err := shippingChecks([]checkStatus{{State: "UNKNOWN"}}); err == nil {
		t.Fatal("unknown status accepted")
	}
}
