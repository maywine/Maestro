package main

import (
	"net"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLIUsesServiceSocket(t *testing.T) {
	j, _ := automationJournal(t)
	sv := server{j: j}
	socket := filepath.Join(t.TempDir(), "s")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		conn, err := listener.Accept()
		if err == nil {
			sv.serve(conn)
		}
	}()
	var result strings.Builder
	if err = controlCLI(socket, []string{"list"}, strings.NewReader(""), &result); err != nil || result.String() != "[]\n" {
		t.Fatal(err, result.String())
	}
	if controlCLI(socket, []string{"run", "--project", "/tmp"}, strings.NewReader("invalid"), &result) == nil {
		t.Fatal("invalid plan")
	}
}
