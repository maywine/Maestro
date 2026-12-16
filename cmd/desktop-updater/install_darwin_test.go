package main

import (
	"errors"
	"path/filepath"
	"testing"
)

func TestMacBundleSwap(t *testing.T) {
	for _, success := range []bool{true, false} {
		root := t.TempDir()
		stage := filepath.Join(root, ".maestro-update-test")
		target := filepath.Join(root, "Renamed Maestro.app")
		put(t, filepath.Join(target, "version"), "old")
		put(t, filepath.Join(stage, "unpacked", "Maestro.app", "version"), "new")
		result := installDesktop(stage, target, func() error {
			expect(t, filepath.Join(target, "version"), "new")
			if !success {
				return errors.New("launch failed")
			}
			return nil
		})
		if result.recovery != nil || (result.err == nil) != success {
			t.Fatal(result)
		}
		if !success {
			expect(t, filepath.Join(target, "version"), "old")
		}
	}
}
