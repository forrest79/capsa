package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"
)

func TestHashPassword(t *testing.T) {
	var out bytes.Buffer
	if err := run(context.Background(), []string{"hash-password"}, strings.NewReader("secret\n"), &out); err != nil {
		t.Fatal(err)
	}
	if bcrypt.CompareHashAndPassword([]byte(strings.TrimSpace(out.String())), []byte("secret")) != nil {
		t.Errorf("hash %q does not match", out.String())
	}
	if err := run(context.Background(), []string{"hash-password"}, strings.NewReader(""), io.Discard); err == nil {
		t.Error("empty password must fail")
	}
}

func TestRunErrors(t *testing.T) {
	if err := run(context.Background(), []string{"-config", "/nonexistent.json"}, nil, io.Discard); err == nil {
		t.Error("missing config must fail")
	}
	if err := run(context.Background(), []string{"-unknown"}, nil, io.Discard); err == nil {
		t.Error("unknown flag must fail")
	}
	cfgPath := filepath.Join(t.TempDir(), "config.json")
	os.WriteFile(cfgPath, []byte(`{"listen":"bad:address:x","dataDir":"`+t.TempDir()+`","username":"u","passwordHash":"h"}`), 0o600)
	if err := run(context.Background(), []string{"-config", cfgPath}, nil, io.Discard); err == nil {
		t.Error("invalid listen address must fail")
	}
}

// TestServe starts the whole application, logs in and applies an operation.
func TestServe(t *testing.T) {
	dir := t.TempDir()
	var hash bytes.Buffer
	run(context.Background(), []string{"hash-password"}, strings.NewReader("pw"), &hash)
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	ln.Close()
	cfg, _ := json.Marshal(map[string]any{
		"listen": addr, "dataDir": dir, "username": "u", "passwordHash": strings.TrimSpace(hash.String()), "insecureCookie": true,
	})
	cfgPath := filepath.Join(dir, "config.json")
	os.WriteFile(cfgPath, cfg, 0o600)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error)
	go func() { done <- run(ctx, []string{"-config", cfgPath}, nil, io.Discard) }()

	base := "http://" + addr
	var res *http.Response
	var err error
	for range 100 {
		if res, err = http.Get(base + "/"); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()

	post := func(path, token, body string) map[string]any {
		req, _ := http.NewRequest("POST", base+path, strings.NewReader(body))
		req.Header.Set("X-Bookmarks", "1")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var out map[string]any
		json.NewDecoder(res.Body).Decode(&out)
		return out
	}
	login := post("/api/login", "", `{"username":"u","password":"pw","device":{"name":"Test","kind":"extension"}}`)
	token, _ := login["token"].(string)
	if token == "" {
		t.Fatalf("login = %v", login)
	}
	if out := post("/api/ops", token, `{"ops":[{"op":"tab.put","id":"a","url":"https://a.cz/"}]}`); out["rev"] != 1.0 {
		t.Errorf("ops = %v", out)
	}

	cancel()
	if err := <-done; err != nil {
		t.Errorf("run = %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "state.json")); err != nil {
		t.Errorf("state not saved: %v", err)
	}
}
