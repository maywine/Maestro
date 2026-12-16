package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func put(t *testing.T, path, value string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(value), 0644); err != nil {
		t.Fatal(err)
	}
}

func expect(t *testing.T, path, value string) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil || string(data) != value {
		t.Fatalf("%s: %q, %v", path, data, err)
	}
}

func TestInstallWindowsFiles(t *testing.T) {
	for _, failure := range []string{"success", "file conflict", "launch failed"} {
		t.Run(failure, func(t *testing.T) {
			root := t.TempDir()
			stage := filepath.Join(root, ".maestro-update-test")
			for _, name := range []string{"Maestro.exe", "resources/app.asar"} {
				put(t, filepath.Join(root, name), "old")
				put(t, filepath.Join(stage, "unpacked", name), "new")
			}
			put(t, filepath.Join(root, "resources", "notes.txt"), "keep")
			put(t, filepath.Join(stage, "unpacked", "new", "extra.dat"), "extra")
			if failure == "file conflict" {
				put(t, filepath.Join(root, "resources", "conflict", "personal"), "keep")
				put(t, filepath.Join(stage, "unpacked", "resources", "conflict"), "file")
			}
			launched := false
			result := installWindowsFiles(stage, root, func() error {
				launched = true
				expect(t, filepath.Join(root, "Maestro.exe"), "new")
				if failure == "launch failed" {
					return errors.New("launch failed")
				}
				return nil
			})
			if (result.err == nil) != (failure == "success") || result.recovery != nil || launched != (failure != "file conflict") {
				t.Fatal(result, launched)
			}
			want := "new"
			if failure != "success" {
				want = "old"
				if _, err := os.Stat(filepath.Join(root, "new")); !os.IsNotExist(err) {
					t.Fatal("unexpected new directory", err)
				}
			}
			for _, name := range []string{"Maestro.exe", "resources/app.asar"} {
				expect(t, filepath.Join(root, name), want)
			}
			expect(t, filepath.Join(root, "resources", "notes.txt"), "keep")
		})
	}
}
