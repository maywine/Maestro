package main

import (
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	_ "embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"time"
)

//go:embed mobile.html
var mobilePage []byte

//go:embed mobile.js
var mobileScript []byte

func mobileGateway(socket, token string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Write(mobilePage)
	})
	mux.HandleFunc("GET /mobile.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Write(mobileScript)
	})
	mux.HandleFunc("POST /{method}", func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+token)) != 1 || token == "" {
			http.Error(w, "连接码无效", 401)
			return
		}
		method := r.PathValue("method")
		var p params
		switch method {
		case "list":
		case "answer":
			var input struct{ ID, Turn, Key, Answer, Operation string }
			decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 128<<10))
			decoder.DisallowUnknownFields()
			if decoder.Decode(&input) != nil || input.Key == "" || input.ID == "" || input.Turn == "" || input.Operation == "" {
				http.Error(w, "请刷新后重试", 400)
				return
			}
			p = params{ID: input.ID, Turn: input.Turn, Key: input.Key, Answer: input.Answer, Operation: input.Operation}
		default:
			http.NotFound(w, r)
			return
		}
		result, err := callControl(socket, method, p)
		if err != nil {
			http.Error(w, err.Error(), 409)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write(result)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		mux.ServeHTTP(w, r)
	})
}

func serveMobile(socket string, args []string) error {
	f := flag.NewFlagSet("maestro mobile", flag.ContinueOnError)
	addr := f.String("listen", "127.0.0.1:8765", "监听地址")
	cert := f.String("cert", "", "HTTPS 证书")
	key := f.String("key", "", "HTTPS 私钥")
	if err := f.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if f.NArg() != 0 {
		return errors.New("请核对启动参数")
	}
	host, _, err := net.SplitHostPort(*addr)
	if err != nil {
		return err
	}
	if (*cert == "") != (*key == "") || *cert == "" && !net.ParseIP(host).IsLoopback() {
		return errors.New("外部访问需要同时指定 --cert 和 --key")
	}
	token := rand.Text()
	server := &http.Server{Addr: *addr, Handler: mobileGateway(socket, token), TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12}, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 100 * time.Second, IdleTimeout: 30 * time.Second}
	if _, err = callControl(socket, "list", params{}); err != nil {
		return err
	}
	if !isTerminal() {
		return errors.New("请在交互终端中启动手机入口，避免连接码写入日志")
	}
	fmt.Fprintln(os.Stderr, "手机入口", *addr, "连接码", token, "\n按 Ctrl+C 关闭。8 小时后自动关闭。")
	timer := time.AfterFunc(8*time.Hour, func() { server.Close() })
	defer timer.Stop()
	if *cert != "" {
		err = server.ListenAndServeTLS(*cert, *key)
	} else {
		err = server.ListenAndServe()
	}
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func isTerminal() bool {
	info, err := os.Stderr.Stat()
	return err == nil && info.Mode()&os.ModeCharDevice != 0
}
