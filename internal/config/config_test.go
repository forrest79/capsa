package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func load(t *testing.T, content string) (Config, error) {
	t.Helper()
	p := filepath.Join(t.TempDir(), "config.json")
	os.WriteFile(p, []byte(content), 0o600)
	return Load(p)
}

func TestDefaults(t *testing.T) {
	cfg, err := load(t, `{"dataDir": "/d", "username": "u", "passwordHash": "h"}`)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Title != "Capsa" || cfg.Listen != "127.0.0.1:8080" || cfg.MaxSnapshotMB != 50 || cfg.RetentionDays != 30 || cfg.InsecureCookie ||
		cfg.AllowPrivateNetworks {
		t.Errorf("cfg = %+v", cfg)
	}
}

func TestFull(t *testing.T) {
	cfg, err := load(t, `{"title": "Tabs", "listen": ":9000", "dataDir": "/d", "username": "u", "passwordHash": "h",
		"maxSnapshotMB": 5, "retentionDays": 7, "insecureCookie": true, "serverSnapshots": false, "allowPrivateNetworks": true,
		"postgres": "postgres://u@h/db"}`)
	if err != nil {
		t.Fatal(err) // serverSnapshots is ignored, but still accepted (older config files)
	}
	if cfg.Title != "Tabs" || cfg.Listen != ":9000" || cfg.MaxSnapshotMB != 5 || cfg.RetentionDays != 7 || !cfg.InsecureCookie ||
		!cfg.AllowPrivateNetworks || cfg.Postgres != "postgres://u@h/db" {
		t.Errorf("cfg = %+v", cfg)
	}
}

func TestErrors(t *testing.T) {
	for content, want := range map[string]string{
		`{`: "unexpected EOF",
		`{"dataDir": "/d", "username": "u", "passwordHash": "h", "typo": 1}`:           "unknown field",
		`{"dataDir": "", "username": "u", "passwordHash": "h"}`:                        "dataDir is required",
		`{"dataDir": "/d", "username": "u"}`:                                           "passwordHash are required",
		`{"title": "", "dataDir": "/d", "username": "u", "passwordHash": "h"}`:         "title",
		`{"dataDir": "/d", "username": "u", "passwordHash": "h", "retentionDays": 0}`:  "positive",
		`{"dataDir": "/d", "username": "u", "passwordHash": "h", "maxSnapshotMB": -1}`: "positive",
	} {
		if _, err := load(t, content); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: err = %v, want %q", content, err, want)
		}
	}
	if _, err := Load("/nonexistent.json"); err == nil {
		t.Error("missing file must fail")
	}
}
