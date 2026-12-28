package main

import (
	"net"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestMobileRestrictedRPC(t *testing.T) {
	if err := serveMobile("", []string{"--listen", "0.0.0.0:8080"}); err == nil || !strings.Contains(err.Error(), "cert") {
		t.Fatal(err)
	}
	j, _ := automationJournal(t)
	sv := server{j: j}
	socket := filepath.Join(t.TempDir(), "s")
	l, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	go func() {
		conn, err := l.Accept()
		if err == nil {
			sv.serve(conn)
		}
	}()
	h := mobileGateway(socket, "secret")
	for _, tc := range []struct {
		path, key string
		status    int
	}{{"list", "", 401}, {"start", "secret", 404}, {"answer", "secret", 400}, {"list", "secret", 200}} {
		req := httptest.NewRequest("POST", "/"+tc.path, nil)
		req.Header.Set("Authorization", "Bearer "+tc.key)
		result := httptest.NewRecorder()
		h.ServeHTTP(result, req)
		if result.Code != tc.status || strings.Contains(result.Body.String(), "secret") {
			t.Fatal(result)
		}
	}
}
