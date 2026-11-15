// Package config loads the JSON configuration file.
package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
)

// Config is the application configuration.
type Config struct {
	Title          string `json:"title"`
	Listen         string `json:"listen"`
	DataDir        string `json:"dataDir"` // state.json and snapshots/
	Username       string `json:"username"`
	PasswordHash   string `json:"passwordHash"`
	MaxSnapshotMB  int64  `json:"maxSnapshotMB"`
	RetentionDays  int    `json:"retentionDays"`  // closed tabs and deleted groups/items are kept this long
	InsecureCookie bool   `json:"insecureCookie"` // only for plain-HTTP development
	// ServerSnapshots: the server fetches snapshots itself (replaced by the extension's captures).
	ServerSnapshots bool `json:"serverSnapshots"`
	// AllowPrivateNetworks lets the server fetch pages and feeds from loopback and private addresses.
	AllowPrivateNetworks bool `json:"allowPrivateNetworks"`
	// Postgres is the connection string of the history archive; "" = no archive.
	Postgres string `json:"postgres"`
}

// Load reads the configuration file, applies defaults and validates it.
func Load(path string) (Config, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return Config{}, err
	}
	cfg := Config{
		Title:         "Bookmarks",
		Listen:        "127.0.0.1:8080",
		MaxSnapshotMB: 50,
		RetentionDays: 30,

		ServerSnapshots: true,
	}
	// Unknown keys are errors: typos must not be ignored silently.
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return Config{}, fmt.Errorf("%s: %w", path, err)
	}
	return cfg, cfg.validate()
}

func (c Config) validate() error {
	switch {
	case c.Title == "":
		return errors.New("config: title must not be empty")
	case c.DataDir == "":
		return errors.New("config: dataDir is required")
	case c.Username == "" || c.PasswordHash == "":
		return errors.New("config: username and passwordHash are required (create the hash with `bookmarks hash-password`)")
	case c.MaxSnapshotMB < 1 || c.RetentionDays < 1:
		return errors.New("config: maxSnapshotMB and retentionDays must be positive")
	}
	return nil
}
