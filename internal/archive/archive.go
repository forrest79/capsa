// Package archive keeps every version of every record in PostgreSQL forever: it copies the store's journal
// into one table and searches it for the history screen.
package archive

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	_ "github.com/lib/pq" // PostgreSQL driver

	"github.com/forrest79/capsa/internal/store"
)

// RetryInterval is how often the archiver tries again when PostgreSQL is not reachable.
const RetryInterval = time.Minute

// PageSize is the number of history results per request.
const PageSize = 100

// Kinds of archived records (the singular of the state's lists).
var Kinds = []string{"tab", "window", "group", "item", "feed", "entry", "ignored", "dial"}

const schema = `
CREATE TABLE IF NOT EXISTS versions (
	kind text NOT NULL,
	id text NOT NULL,
	rev bigint NOT NULL,
	at timestamptz NOT NULL,
	by text NOT NULL,
	data jsonb NOT NULL,
	PRIMARY KEY (kind, id, rev)
);
CREATE INDEX IF NOT EXISTS versions_rev ON versions (rev);
-- The latest version of each record, searched by the history screen (versions grows forever).
CREATE TABLE IF NOT EXISTS latest (
	kind text NOT NULL,
	id text NOT NULL,
	rev bigint NOT NULL,
	at timestamptz NOT NULL,
	data jsonb NOT NULL,
	PRIMARY KEY (kind, id)
);
CREATE INDEX IF NOT EXISTS latest_rev ON latest (rev);
-- filled from versions once (an archive from before the table)
INSERT INTO latest (kind, id, rev, at, data)
	SELECT DISTINCT ON (kind, id) kind, id, rev, at, data FROM versions
	WHERE NOT EXISTS (SELECT 1 FROM latest)
	ORDER BY kind, id, rev DESC
ON CONFLICT DO NOTHING;
`

// Archive is the PostgreSQL archive.
type Archive struct {
	db *sql.DB

	mu    sync.Mutex
	ready bool // the table exists
}

// Open prepares the archive. It does not connect yet: the server starts even when PostgreSQL is down.
func Open(dsn string) (*Archive, error) {
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		return nil, err
	}
	return &Archive{db: db}, nil
}

// init creates the table when missing (once per process).
func (a *Archive) init(ctx context.Context) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.ready {
		return nil
	}
	if _, err := a.db.ExecContext(ctx, schema); err != nil {
		return fmt.Errorf("archive: %w", err)
	}
	a.ready = true
	return nil
}

// Close closes the database connections.
func (a *Archive) Close() error {
	return a.db.Close()
}

// Run copies the journal to the archive at start, after every change of the store and every RetryInterval.
func (a *Archive) Run(ctx context.Context, st *store.Store) {
	changes, unsubscribe := st.Subscribe()
	defer unsubscribe()
	tick := time.NewTicker(RetryInterval)
	defer tick.Stop()
	failing := false
	for {
		err := a.Ship(ctx, st)
		if err != nil && !failing && ctx.Err() == nil {
			log.Printf("archive: %v (retrying every %s)", err, RetryInterval)
		} else if err == nil && failing {
			log.Print("archive: working again")
		}
		failing = err != nil
		select {
		case <-ctx.Done():
			return
		case <-changes:
		case <-tick.C:
		}
	}
}

// Ship writes the journal entries into the archive in one transaction and then trims them from the journal.
func (a *Archive) Ship(ctx context.Context, st *store.Store) error {
	entries, lines, err := st.ReadJournal()
	if err != nil || lines == 0 {
		return err
	}
	if err := a.Write(ctx, entries); err != nil {
		return err
	}
	return st.TrimJournal(lines)
}

// Write stores the records of journal entries; versions that are already archived are skipped.
func (a *Archive) Write(ctx context.Context, entries []store.JournalEntry) error {
	if err := a.init(ctx); err != nil {
		return err
	}
	tx, err := a.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	stmt, err := tx.PrepareContext(ctx, `INSERT INTO versions (kind, id, rev, at, by, data) VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT DO NOTHING`)
	if err != nil {
		return err
	}
	defer stmt.Close()
	latest, err := tx.PrepareContext(ctx, `INSERT INTO latest (kind, id, rev, at, data) VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (kind, id) DO UPDATE SET rev = EXCLUDED.rev, at = EXCLUDED.at, data = EXCLUDED.data
		WHERE latest.rev < EXCLUDED.rev`)
	if err != nil {
		return err
	}
	defer latest.Close()
	for _, e := range entries {
		at := time.UnixMilli(e.At)
		for _, r := range records(e.Changes) {
			data, err := json.Marshal(r.data)
			if err != nil {
				return err
			}
			if _, err := stmt.ExecContext(ctx, r.kind, r.id, r.rev, at, r.by, data); err != nil {
				return err
			}
			if _, err := latest.ExecContext(ctx, r.kind, r.id, r.rev, at, data); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

type record struct {
	kind, id, by string
	rev          int64
	data         any
}

func records(c store.Changes) []record {
	var out []record
	for _, v := range c.Tabs {
		out = append(out, record{"tab", v.ID, v.By, v.Rev, v})
	}
	for _, v := range c.Windows {
		out = append(out, record{"window", v.ID, v.By, v.Rev, v})
	}
	for _, v := range c.Groups {
		out = append(out, record{"group", v.ID, v.By, v.Rev, v})
	}
	for _, v := range c.Items {
		out = append(out, record{"item", v.ID, v.By, v.Rev, v})
	}
	for _, v := range c.Feeds {
		out = append(out, record{"feed", v.ID, v.By, v.Rev, v})
	}
	for _, v := range c.Entries {
		out = append(out, record{"entry", v.ID, v.By, v.Rev, v})
	}
	for _, v := range c.Ignored {
		out = append(out, record{"ignored", v.ID, v.By, v.Rev, v})
	}
	for _, v := range c.Dials {
		out = append(out, record{"dial", v.ID, v.By, v.Rev, v})
	}
	return out
}

// Query selects history results.
type Query struct {
	Text   string // in the title, name or URL
	Kind   string // one of Kinds; "" = tabs, items, groups, feeds and entries
	Cursor string // Next of the previous page
}

// Version is the latest archived version of a record.
type Version struct {
	Kind   string          `json:"kind"`
	ID     string          `json:"id"`
	Rev    int64           `json:"rev"`
	At     int64           `json:"at"` // unix ms of the change
	Record json.RawMessage `json:"record"`
}

// ErrBadQuery is returned for an unknown kind or a broken cursor.
var ErrBadQuery = errors.New("archive: invalid query")

// History returns the latest version of each matching record, the most recently changed first, and the cursor
// of the next page ("" when there is none).
func (a *Archive) History(ctx context.Context, q Query) ([]Version, string, error) {
	kinds := []string{"tab", "item", "group", "feed", "entry"}
	if q.Kind != "" {
		if !slices.Contains(Kinds, q.Kind) {
			return nil, "", ErrBadQuery
		}
		kinds = []string{q.Kind}
	}
	curRev, curKind, curID := int64(1<<62), "", ""
	if q.Cursor != "" {
		parts := strings.SplitN(q.Cursor, "/", 3)
		rev, err := strconv.ParseInt(parts[0], 10, 64)
		if len(parts) != 3 || err != nil {
			return nil, "", ErrBadQuery
		}
		curRev, curKind, curID = rev, parts[1], parts[2]
	}
	if err := a.init(ctx); err != nil {
		return nil, "", err
	}
	pattern := "%" + likeEscaper.Replace(strings.TrimSpace(q.Text)) + "%"
	rows, err := a.db.QueryContext(ctx, `
		SELECT kind, id, rev, at, data FROM latest
		WHERE kind = ANY(string_to_array($1, ','))
			AND (data->>'title' ILIKE $2 OR data->>'name' ILIKE $2 OR data->>'url' ILIKE $2)
			AND (rev, kind, id) < ($3, $4, $5)
		ORDER BY rev DESC, kind DESC, id DESC
		LIMIT $6`,
		strings.Join(kinds, ","), pattern, curRev, curKind, curID, PageSize+1)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()
	out := []Version{}
	for rows.Next() {
		var v Version
		var at time.Time
		var data []byte
		if err := rows.Scan(&v.Kind, &v.ID, &v.Rev, &at, &data); err != nil {
			return nil, "", err
		}
		v.At, v.Record = at.UnixMilli(), data
		out = append(out, v)
	}
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	next := ""
	if len(out) > PageSize {
		out = out[:PageSize]
		last := out[len(out)-1]
		next = fmt.Sprintf("%d/%s/%s", last.Rev, last.Kind, last.ID)
	}
	return out, next, nil
}

var likeEscaper = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
