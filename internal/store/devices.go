package store

import (
	"cmp"
	"crypto/rand"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// AddDevice registers a new login and returns it.
func (s *Store) AddDevice(name, kind, tokenHash string) (Device, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	name = strings.TrimSpace(name)
	if name == "" {
		name = "Device"
	}
	setString(&name, &name, maxName)
	if kind != "extension" {
		kind = "pwa"
	}
	now := s.nowMs()
	d := &Device{ID: rand.Text()[:16], Name: name, Kind: kind, TokenHash: tokenHash, Created: now, LastSeen: now}
	s.devices[d.ID] = d
	return *d, s.saveLocked()
}

// DeviceByToken finds the device of a token hash and records that it was seen.
func (s *Store) DeviceByToken(tokenHash string) (Device, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, d := range s.devices {
		if d.TokenHash == tokenHash {
			now := s.nowMs()
			// Saved at most once an hour per device; the value is informative only.
			if now-d.LastSeen > time.Hour.Milliseconds() {
				d.LastSeen = now
				s.saveLocked()
			}
			return *d, true
		}
	}
	return Device{}, false
}

// Devices lists the devices, the most recently seen first.
func (s *Store) Devices() []Device {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := sorted(s.devices, func(d *Device) string { return d.ID })
	slices.SortStableFunc(out, func(a, b Device) int { return cmp.Compare(b.LastSeen, a.LastSeen) })
	return out
}

// DeleteDevice revokes a device.
func (s *Store) DeleteDevice(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.devices[id] == nil {
		return ErrNotFound
	}
	delete(s.devices, id)
	return s.saveLocked()
}

func (s *Store) snapshotPath(id string) string {
	return filepath.Join(s.dir, "snapshots", id+".html")
}

// ErrStale is returned when a server snapshot is no longer wanted (the tab or item changed meanwhile).
var ErrStale = errors.New("snapshot no longer wanted")

// ServerDevice is the "by" of changes made by the server itself.
const ServerDevice = "server"

// page is a tab or an item seen through its offline copy.
type page struct {
	*Page
	id    string
	url   string
	live  bool // an open tab, an item not deleted
	asked bool // kept offline only when asked for (recapture): a tab, an item of an online-only group
	touch func(now, rev int64, by string)
}

// pageLocked returns the tab or the item with the id.
func (s *Store) pageLocked(id string) (page, bool) {
	if !idPattern.MatchString(id) {
		return page{}, false
	}
	if t := s.tabs[id]; t != nil {
		return page{&t.Page, id, t.URL, t.Closed == 0, true, func(now, rev int64, by string) { t.Updated, t.Rev, t.By = now, rev, by }}, true
	}
	if it := s.items[id]; it != nil {
		asked := s.groups[it.Group] != nil && s.groups[it.Group].OnlineOnly
		return page{&it.Page, id, it.URL, it.Deleted == 0, asked, func(now, rev int64, by string) { it.Updated, it.Rev, it.By = now, rev, by }}, true
	}
	return page{}, false
}

// wants is the rule of needsSnapshot in model.js: a live item of a group keeping its pages offline without a snapshot,
// a live tab or item saved offline on request without one, or a capture asked for after the last snapshot.
func (p page) wants() bool {
	if !p.live {
		return false
	}
	if p.Snapshot == nil {
		return !p.asked || p.WantSnapshot != 0
	}
	return p.WantSnapshot > p.Snapshot.Captured
}

// SaveSnapshot stores the snapshot HTML of a tab or an item captured by a device (the extension).
func (s *Store) SaveSnapshot(device, id string, html []byte) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.pageLocked(id)
	if !ok || !p.live {
		return 0, ErrNotFound
	}
	return s.saveSnapshotLocked(device, p, html, SourceExtension)
}

// SaveServerSnapshot stores a snapshot the server fetched from url. It returns ErrStale when the tab was closed,
// the item deleted, its URL changed, or it got an up-to-date snapshot meanwhile (an extension capture is never replaced).
func (s *Store) SaveServerSnapshot(id, url string, html []byte) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.pageLocked(id)
	if !ok || p.url != url || !p.wants() {
		return 0, ErrStale
	}
	return s.saveSnapshotLocked(ServerDevice, p, html, SourceServer)
}

func (s *Store) saveSnapshotLocked(device string, p page, html []byte, source string) (int64, error) {
	if err := writeAtomic(s.snapshotPath(p.id), html); err != nil {
		return 0, err
	}
	now := s.nowMs()
	s.rev++
	p.Snapshot = &Snapshot{Size: int64(len(html)), Captured: now, Source: source}
	p.touch(now, s.rev, device)
	if err := s.journalLocked(s.rev); err != nil {
		return 0, err
	}
	if err := s.saveLocked(); err != nil {
		return 0, err
	}
	s.notify(s.rev)
	return s.rev, nil
}

// SnapshotRequest is a tab or an item the server should fetch a snapshot of.
type SnapshotRequest struct {
	ID   string
	URL  string
	Want int64 // the WantSnapshot when it was queued
}

// WantedSnapshots lists the items, then the open tabs saved offline, that need a snapshot.
func (s *Store) WantedSnapshots() []SnapshotRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []SnapshotRequest{}
	ids := append(sortedIDs(s.items), sortedIDs(s.tabs)...)
	for _, id := range ids {
		if p, ok := s.pageLocked(id); ok && p.wants() {
			out = append(out, SnapshotRequest{ID: id, URL: p.url, Want: p.WantSnapshot})
		}
	}
	return out
}

func sortedIDs[T any](m map[string]*T) []string {
	ids := slices.Collect(maps.Keys(m))
	slices.Sort(ids)
	return ids
}

// OpenSnapshot opens the snapshot file of a tab (also a recently closed one) or an item.
func (s *Store) OpenSnapshot(id string) (*os.File, error) {
	s.mu.Lock()
	p, ok := s.pageLocked(id)
	ok = ok && p.Snapshot != nil && (p.live || s.tabs[id] != nil)
	s.mu.Unlock()
	if !ok {
		return nil, ErrNotFound
	}
	return os.Open(s.snapshotPath(id))
}
