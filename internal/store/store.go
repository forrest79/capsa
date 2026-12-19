// Package store keeps the synchronized state (tabs, windows, groups, items, feeds, ignored sites, speed dials, devices) in one JSON file
// and page snapshots (of tabs and items) in files next to it.
//
// Every change gets the next global revision; clients pull the records changed since the revision they know.
package store

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

var ErrNotFound = errors.New("not found")

// Tab is an open (or recently closed) tab of the shared session.
type Tab struct {
	ID      string  `json:"id"`
	URL     string  `json:"url"`
	Title   string  `json:"title"`
	Favicon string  `json:"favicon"`
	Win     string  `json:"win"` // window id; "" for tabs added on the phone and not opened on a desktop yet
	Pos     float64 `json:"pos"`
	Pinned  bool    `json:"pinned"`
	Page
	Closed  int64  `json:"closed"` // unix ms; 0 = open
	Created int64  `json:"created"`
	Updated int64  `json:"updated"`
	Rev     int64  `json:"rev"`
	By      string `json:"by"` // device id of the last change
}

// Window is a desktop browser window.
type Window struct {
	ID   string  `json:"id"`
	Name string  `json:"name"`
	Pos  float64 `json:"pos"`
	Rev  int64   `json:"rev"`
	By   string  `json:"by"`
}

// Group is a named, saved list of pages.
type Group struct {
	ID   string  `json:"id"`
	Name string  `json:"name"`
	Pos  float64 `json:"pos"`
	// OnlineOnly: its pages are not kept offline by default, only those saved offline on request (item.recapture).
	OnlineOnly bool `json:"onlineOnly"`
	// RSS: pages saved from RSS entries go to this group (at most one group; chosen in the web app's settings).
	RSS     bool   `json:"rss"`
	Deleted int64  `json:"deleted"`
	Created int64  `json:"created"`
	Updated int64  `json:"updated"`
	Rev     int64  `json:"rev"`
	By      string `json:"by"`
}

// Page is the offline copy of a tab's or an item's page. Every item of a group that keeps its pages offline
// (the default) gets a snapshot; a tab, or an item of an online-only group, only when saving it offline was asked for
// (WantSnapshot set by tab.recapture / item.recapture; cleared when a tab navigates elsewhere).
type Page struct {
	Snapshot     *Snapshot `json:"snapshot"`
	WantSnapshot int64     `json:"wantSnapshot"` // a new capture is wanted when newer than Snapshot.Captured
}

// Snapshot describes the stored offline copy of a page.
type Snapshot struct {
	Size     int64  `json:"size"`
	Captured int64  `json:"captured"`
	Source   string `json:"source"` // SourceExtension or SourceServer
}

// Snapshot sources: captured by the desktop extension (the rendered page), or fetched by the server.
const (
	SourceExtension = "extension"
	SourceServer    = "server"
)

// Item is a page saved in a group.
type Item struct {
	ID      string  `json:"id"`
	Group   string  `json:"group"`
	URL     string  `json:"url"`
	Title   string  `json:"title"`
	Favicon string  `json:"favicon"`
	Pos     float64 `json:"pos"`
	Page
	Deleted int64  `json:"deleted"`
	Created int64  `json:"created"`
	Updated int64  `json:"updated"`
	Rev     int64  `json:"rev"`
	By      string `json:"by"`
}

// Device is one login (a browser extension or the web app).
type Device struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	TokenHash string `json:"tokenHash"`
	Created   int64  `json:"created"`
	LastSeen  int64  `json:"lastSeen"`
}

// Changes are the records changed after a revision. Reset means the client must replace its whole state.
type Changes struct {
	Rev     int64     `json:"rev"`
	Reset   bool      `json:"reset"`
	Tabs    []Tab     `json:"tabs"`
	Windows []Window  `json:"windows"`
	Groups  []Group   `json:"groups"`
	Items   []Item    `json:"items"`
	Feeds   []Feed    `json:"feeds"`
	Entries []Entry   `json:"entries"`
	Ignored []Ignored `json:"ignored"`
	Dials   []Dial    `json:"dials"`
}

// file is the persisted form (sorted lists keep the file stable).
type file struct {
	Rev       int64     `json:"rev"`
	PurgedRev int64     `json:"purgedRev"`
	Tabs      []Tab     `json:"tabs"`
	Windows   []Window  `json:"windows"`
	Groups    []Group   `json:"groups"`
	Items     []Item    `json:"items"`
	Feeds     []Feed    `json:"feeds"`
	Entries   []Entry   `json:"entries"`
	Ignored   []Ignored `json:"ignored"`
	Dials     []Dial    `json:"dials"`
	Devices   []Device  `json:"devices"`
	// JournalStarted: the journal holds the whole state from the moment it was enabled (see EnableJournal).
	JournalStarted bool `json:"journalStarted"`
	// FeedKeys are the entry keys of each feed's last fetched document (purged entries still in it are not added again).
	FeedKeys map[string][]string `json:"feedKeys"`
}

// Store is the state, safe for concurrent use.
type Store struct {
	dir       string
	retention time.Duration
	now       func() time.Time

	mu        sync.Mutex
	rev       int64
	purgedRev int64 // changes older than this cannot be served incrementally
	tabs      map[string]*Tab
	windows   map[string]*Window
	groups    map[string]*Group
	items     map[string]*Item
	feeds     map[string]*Feed
	entries   map[string]*Entry
	ignored   map[string]*Ignored
	dials     map[string]*Dial
	feedKeys  map[string][]string
	devices   map[string]*Device

	journal        bool // write the journal (history archive configured)
	journalStarted bool

	subMu sync.Mutex
	subs  map[chan int64]struct{}
}

// Open loads the state from dir (state.json, snapshots/), creating them when missing.
func Open(dir string, retention time.Duration) (*Store, error) {
	if err := os.MkdirAll(filepath.Join(dir, "snapshots"), 0o700); err != nil {
		return nil, err
	}
	s := &Store{
		dir: dir, retention: retention, now: time.Now,
		tabs: map[string]*Tab{}, windows: map[string]*Window{}, groups: map[string]*Group{},
		items: map[string]*Item{}, feeds: map[string]*Feed{}, entries: map[string]*Entry{}, ignored: map[string]*Ignored{}, dials: map[string]*Dial{}, feedKeys: map[string][]string{},
		devices: map[string]*Device{}, subs: map[chan int64]struct{}{},
	}
	b, err := os.ReadFile(s.statePath())
	if errors.Is(err, fs.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	var f file
	if err := json.Unmarshal(b, &f); err != nil {
		return nil, fmt.Errorf("%s: %w", s.statePath(), err)
	}
	s.rev, s.purgedRev, s.journalStarted = f.Rev, f.PurgedRev, f.JournalStarted
	fill(s.tabs, f.Tabs, func(t Tab) string { return t.ID })
	fill(s.windows, f.Windows, func(w Window) string { return w.ID })
	fill(s.groups, f.Groups, func(g Group) string { return g.ID })
	fill(s.items, f.Items, func(i Item) string { return i.ID })
	fill(s.feeds, f.Feeds, func(f Feed) string { return f.ID })
	fill(s.entries, f.Entries, func(e Entry) string { return e.ID })
	fill(s.ignored, f.Ignored, func(i Ignored) string { return i.ID })
	fill(s.dials, f.Dials, func(d Dial) string { return d.ID })
	if f.FeedKeys != nil {
		s.feedKeys = f.FeedKeys
	}
	fill(s.devices, f.Devices, func(d Device) string { return d.ID })
	return s, nil
}

func fill[T any](m map[string]*T, list []T, id func(T) string) {
	for i := range list {
		m[id(list[i])] = &list[i]
	}
}

func (s *Store) statePath() string { return filepath.Join(s.dir, "state.json") }

func (s *Store) nowMs() int64 { return s.now().UnixMilli() }

// Rev returns the current revision.
func (s *Store) Rev() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.rev
}

// State returns everything (including tombstones), with Reset set.
func (s *Store) State() Changes {
	s.mu.Lock()
	defer s.mu.Unlock()
	c := s.changesLocked(-1)
	c.Reset = true
	return c
}

// Changes returns the records changed after since, or the whole state with Reset
// when since is older than the oldest purged record.
func (s *Store) Changes(since int64) Changes {
	s.mu.Lock()
	defer s.mu.Unlock()
	if since < s.purgedRev || since > s.rev {
		c := s.changesLocked(-1)
		c.Reset = true
		return c
	}
	return s.changesLocked(since)
}

func (s *Store) changesLocked(since int64) Changes {
	return Changes{
		Rev:     s.rev,
		Tabs:    changed(s.tabs, since, func(t *Tab) int64 { return t.Rev }),
		Windows: changed(s.windows, since, func(w *Window) int64 { return w.Rev }),
		Groups:  changed(s.groups, since, func(g *Group) int64 { return g.Rev }),
		Items:   changed(s.items, since, func(i *Item) int64 { return i.Rev }),
		Feeds:   changed(s.feeds, since, func(f *Feed) int64 { return f.Rev }),
		Entries: changed(s.entries, since, func(e *Entry) int64 { return e.Rev }),
		Ignored: changed(s.ignored, since, func(i *Ignored) int64 { return i.Rev }),
		Dials:   changed(s.dials, since, func(d *Dial) int64 { return d.Rev }),
	}
}

func changed[T any](m map[string]*T, since int64, rev func(*T) int64) []T {
	out := []T{}
	for _, v := range m {
		if rev(v) > since {
			out = append(out, *v)
		}
	}
	slices.SortFunc(out, func(a, b T) int { return cmp.Compare(rev(&a), rev(&b)) })
	return out
}

// Subscribe returns a channel that receives the new revision after every change
// (only the latest revision is kept when the receiver is slow) and a function to unsubscribe.
func (s *Store) Subscribe() (<-chan int64, func()) {
	ch := make(chan int64, 1)
	s.subMu.Lock()
	s.subs[ch] = struct{}{}
	s.subMu.Unlock()
	return ch, func() {
		s.subMu.Lock()
		delete(s.subs, ch)
		s.subMu.Unlock()
	}
}

func (s *Store) notify(rev int64) {
	s.subMu.Lock()
	defer s.subMu.Unlock()
	for ch := range s.subs {
		select {
		case <-ch: // drop the older revision
		default:
		}
		ch <- rev
	}
}

// saveLocked writes the state atomically (temporary file, fsync, rename, fsync of the directory).
func (s *Store) saveLocked() error {
	f := file{
		Rev: s.rev, PurgedRev: s.purgedRev,
		Tabs:     sorted(s.tabs, func(t *Tab) string { return t.ID }),
		Windows:  sorted(s.windows, func(w *Window) string { return w.ID }),
		Groups:   sorted(s.groups, func(g *Group) string { return g.ID }),
		Items:    sorted(s.items, func(i *Item) string { return i.ID }),
		Feeds:    sorted(s.feeds, func(f *Feed) string { return f.ID }),
		Entries:  sorted(s.entries, func(e *Entry) string { return e.ID }),
		Ignored:  sorted(s.ignored, func(i *Ignored) string { return i.ID }),
		Dials:    sorted(s.dials, func(d *Dial) string { return d.ID }),
		Devices:  sorted(s.devices, func(d *Device) string { return d.ID }),
		FeedKeys: s.feedKeys,
		// Without the journal, changes are not recorded: enabling it again must start with the whole state.
		JournalStarted: s.journal && s.journalStarted,
	}
	b, err := json.MarshalIndent(f, "", "\t")
	if err != nil {
		return err
	}
	return writeAtomic(s.statePath(), b)
}

func sorted[T any](m map[string]*T, id func(*T) string) []T {
	out := make([]T, 0, len(m))
	for _, v := range m {
		out = append(out, *v)
	}
	slices.SortFunc(out, func(a, b T) int { return cmp.Compare(id(&a), id(&b)) })
	return out
}

func writeAtomic(path string, b []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(b); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return err
	}
	return syncDir(filepath.Dir(path))
}

// syncDir makes a rename in the directory durable (a crash right after it could lose it otherwise).
func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// purgeLocked removes tombstones older than the retention period; it reports whether anything was removed.
func (s *Store) purgeLocked() bool {
	limit := s.nowMs() - s.retention.Milliseconds()
	purged := false
	drop := func(rev int64) {
		purged = true
		s.purgedRev = max(s.purgedRev, rev)
	}
	emptied := map[string]bool{}
	for id, t := range s.tabs {
		if t.Closed != 0 && t.Closed < limit {
			delete(s.tabs, id)
			os.Remove(s.snapshotPath(id))
			emptied[t.Win] = true
			drop(t.Rev)
		}
	}
	for id, g := range s.groups {
		if g.Deleted != 0 && g.Deleted < limit {
			delete(s.groups, id)
			drop(g.Rev)
		}
	}
	for id, it := range s.items {
		if it.Deleted != 0 && it.Deleted < limit {
			delete(s.items, id)
			os.Remove(s.snapshotPath(id))
			drop(it.Rev)
		}
	}
	for id, f := range s.feeds {
		if f.Deleted != 0 && f.Deleted < limit {
			delete(s.feeds, id)
			delete(s.feedKeys, id)
			drop(f.Rev)
		}
	}
	for id, e := range s.entries {
		if s.feeds[e.Feed] == nil || e.State != EntryNew && e.Updated < limit && !slices.Contains(s.feedKeys[e.Feed], e.Key) {
			delete(s.entries, id)
			drop(e.Rev)
		}
	}
	for id, ig := range s.ignored {
		if ig.Deleted != 0 && ig.Deleted < limit {
			delete(s.ignored, id)
			drop(ig.Rev)
		}
	}
	for id, d := range s.dials {
		if d.Deleted != 0 && d.Deleted < limit {
			delete(s.dials, id)
			drop(d.Rev)
		}
	}
	// Windows whose last tab was purged are forgotten (clients only show windows with tabs).
	for _, t := range s.tabs {
		delete(emptied, t.Win)
	}
	for id := range emptied {
		delete(s.windows, id)
	}
	return purged
}
