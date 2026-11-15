package store

import (
	"cmp"
	"crypto/rand"
	"errors"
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

func (s *Store) snapshotPath(itemID string) string {
	return filepath.Join(s.dir, "snapshots", itemID+".html")
}

// ErrStale is returned when a server snapshot is no longer wanted (the item changed meanwhile).
var ErrStale = errors.New("snapshot no longer wanted")

// ServerDevice is the "by" of changes made by the server itself.
const ServerDevice = "server"

// SaveSnapshot stores the snapshot HTML of an item captured by a device (the extension).
func (s *Store) SaveSnapshot(device, itemID string, html []byte) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	it := s.items[itemID]
	if it == nil || it.Deleted != 0 || !idPattern.MatchString(itemID) {
		return 0, ErrNotFound
	}
	return s.saveSnapshotLocked(device, it, html, SourceExtension)
}

// SaveServerSnapshot stores a snapshot the server fetched from url. It returns ErrStale when the item
// was deleted, its URL changed, or it got an up-to-date snapshot meanwhile (an extension capture is never replaced).
func (s *Store) SaveServerSnapshot(itemID, url string, html []byte) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	it := s.items[itemID]
	if it == nil || it.URL != url || !s.wantsSnapshotLocked(it) {
		return 0, ErrStale
	}
	return s.saveSnapshotLocked(ServerDevice, it, html, SourceServer)
}

func (s *Store) saveSnapshotLocked(device string, it *Item, html []byte, source string) (int64, error) {
	if err := writeAtomic(s.snapshotPath(it.ID), html); err != nil {
		return 0, err
	}
	now := s.nowMs()
	s.rev++
	it.Snapshot = &Snapshot{Size: int64(len(html)), Captured: now, Source: source}
	it.Updated, it.Rev, it.By = now, s.rev, device
	if err := s.journalLocked(s.rev); err != nil {
		return 0, err
	}
	if err := s.saveLocked(); err != nil {
		return 0, err
	}
	s.notify(s.rev)
	return s.rev, nil
}

// SnapshotRequest is an item the server should fetch a snapshot of.
type SnapshotRequest struct {
	ID   string
	URL  string
	Want int64 // the item's WantSnapshot when it was queued
}

// WantedSnapshots lists the items that need a snapshot: in an offline group without one,
// or with a recapture asked for after the last snapshot.
func (s *Store) WantedSnapshots() []SnapshotRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []SnapshotRequest{}
	for _, it := range sorted(s.items, func(i *Item) string { return i.ID }) {
		if s.wantsSnapshotLocked(&it) {
			out = append(out, SnapshotRequest{ID: it.ID, URL: it.URL, Want: it.WantSnapshot})
		}
	}
	return out
}

// wantsSnapshotLocked is the rule of needsSnapshot in model.js.
func (s *Store) wantsSnapshotLocked(it *Item) bool {
	g := s.groups[it.Group]
	if it.Deleted != 0 || g == nil || g.Deleted != 0 {
		return false
	}
	if it.WantSnapshot != 0 && (it.Snapshot == nil || it.WantSnapshot > it.Snapshot.Captured) {
		return true
	}
	return it.Snapshot == nil && g.Offline
}

// OpenSnapshot opens the snapshot file of an item.
func (s *Store) OpenSnapshot(itemID string) (*os.File, error) {
	s.mu.Lock()
	it := s.items[itemID]
	ok := it != nil && it.Deleted == 0 && it.Snapshot != nil && idPattern.MatchString(itemID)
	s.mu.Unlock()
	if !ok {
		return nil, ErrNotFound
	}
	return os.Open(s.snapshotPath(itemID))
}
