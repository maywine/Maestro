package main

import (
	"path/filepath"

	"golang.org/x/sys/unix"
)

func init() {
	installDesktop = func(stage, destination string, launch func() error) installResult {
		bundle := filepath.Join(stage, "unpacked", "Maestro.app")
		swap := func() error { return unix.RenamexNp(bundle, destination, unix.RENAME_SWAP) }
		if err := swap(); err != nil {
			return installResult{err: err}
		}
		if err := launch(); err != nil {
			return installResult{err, swap()}
		}
		return installResult{}
	}
}
