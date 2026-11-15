package store

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func ptr[T any](v T) *T { return &v }

type clock struct{ t time.Time }

func (c *clock) now() time.Time { return c.t }

func open(t *testing.T, dir string) (*Store, *clock) {
	t.Helper()
	s, err := Open(dir, 30*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	c := &clock{time.Unix(1_000_000, 0)}
	s.now = c.now
	return s, c
}

func apply(t *testing.T, s *Store, ops ...Op) int64 {
	t.Helper()
	rev, skipped, err := s.Apply("dev1", ops)
	if err != nil || skipped != 0 {
		t.Fatalf("apply: skipped %d, %v", skipped, err)
	}
	return rev
}

func TestTabs(t *testing.T) {
	s, _ := open(t, t.TempDir())
	rev := apply(t, s,
		Op{Op: "tab.put", ID: "a", URL: ptr("https://a.cz/"), Title: ptr(" A "), Win: ptr("w1")},
		Op{Op: "tab.put", ID: "b", URL: ptr("https://b.cz/")},
	)
	if rev != 1 {
		t.Errorf("rev = %d", rev)
	}
	c := s.Changes(0)
	if len(c.Tabs) != 2 || c.Reset {
		t.Fatalf("changes = %+v", c)
	}
	a := s.tabs["a"]
	if a.Title != "A" || a.Win != "w1" || a.Pos != 0 || s.tabs["b"].Pos != 1 || a.By != "dev1" || a.Created == 0 {
		t.Errorf("a = %+v, b = %+v", a, s.tabs["b"])
	}

	// update keeps unspecified fields
	apply(t, s, Op{Op: "tab.put", ID: "a", Title: ptr("A2")})
	if a.URL != "https://a.cz/" || a.Title != "A2" || a.Rev != 2 {
		t.Errorf("a = %+v", a)
	}
	if c := s.Changes(1); len(c.Tabs) != 1 || c.Tabs[0].ID != "a" || c.Rev != 2 {
		t.Errorf("changes since 1 = %+v", c)
	}
	if c := s.Changes(2); len(c.Tabs) != 0 {
		t.Errorf("no changes expected: %+v", c)
	}

	// closed tab ignores late updates, restore reopens
	apply(t, s, Op{Op: "tab.close", ID: "a"})
	apply(t, s, Op{Op: "tab.put", ID: "a", URL: ptr("https://late.cz/")})
	if a.Closed == 0 || a.URL != "https://a.cz/" {
		t.Errorf("closed a = %+v", a)
	}
	apply(t, s, Op{Op: "tab.restore", ID: "a"})
	if a.Closed != 0 {
		t.Error("restore failed")
	}

	apply(t, s, Op{Op: "tabs.order", IDs: []string{"b", "a", "unknown"}})
	if s.tabs["b"].Pos != 0 || a.Pos != 1 {
		t.Errorf("order: a %v b %v", a.Pos, s.tabs["b"].Pos)
	}
}

func TestNoChange(t *testing.T) {
	s, _ := open(t, t.TempDir())
	apply(t, s, Op{Op: "tab.put", ID: "a", URL: ptr("https://a.cz/")})
	apply(t, s, Op{Op: "tab.close", ID: "a"})
	if rev := apply(t, s, Op{Op: "tab.close", ID: "a"}); rev != 2 {
		t.Errorf("closing a closed tab must not change the revision: %d", rev)
	}
}

func TestInvalidOpsSkipped(t *testing.T) {
	s, _ := open(t, t.TempDir())
	_, skipped, err := s.Apply("d", []Op{
		{Op: "unknown", ID: "x"},
		{Op: "tab.put", ID: "bad id!", URL: ptr("https://a.cz/")},
		{Op: "tab.put", ID: "c", URL: ptr("chrome://newtab")},
		{Op: "tab.put", ID: "d"},
		{Op: "tab.close", ID: "missing"},
		{Op: "group.put", ID: "g"},
		{Op: "item.put", ID: "i", Group: ptr("missing"), URL: ptr("https://a.cz/")},
		{Op: "tab.put", ID: "ok", URL: ptr("https://ok.cz/"), Favicon: ptr("javascript:alert(1)"), Win: ptr("bad win!")},
	})
	if err != nil || skipped != 7 {
		t.Errorf("skipped %d, %v", skipped, err)
	}
	if ok := s.tabs["ok"]; ok == nil || ok.Favicon != "" || ok.Win != "" {
		t.Errorf("ok = %+v", ok)
	}
}

func TestGroupsAndItems(t *testing.T) {
	s, _ := open(t, t.TempDir())
	apply(t, s,
		Op{Op: "group.put", ID: "g1", Name: ptr("Read later")},
		Op{Op: "group.put", ID: "g2", Name: ptr("Other"), Offline: ptr(true)},
		Op{Op: "item.put", ID: "i1", Group: ptr("g1"), URL: ptr("https://a.cz/"), Title: ptr("A")},
		Op{Op: "item.put", ID: "i2", Group: ptr("g1"), URL: ptr("https://b.cz/")},
	)
	if s.groups["g2"].Pos != 1 || !s.groups["g2"].Offline || s.items["i2"].Pos != 1 {
		t.Errorf("groups/items = %+v %+v", s.groups["g2"], s.items["i2"])
	}
	// move to another group goes to its end
	apply(t, s, Op{Op: "item.put", ID: "i2", Group: ptr("g2")})
	if i2 := s.items["i2"]; i2.Group != "g2" || i2.Pos != 0 || i2.URL != "https://b.cz/" {
		t.Errorf("moved i2 = %+v", i2)
	}
	apply(t, s, Op{Op: "item.recapture", ID: "i1"})
	if s.items["i1"].WantSnapshot == 0 {
		t.Error("recapture not recorded")
	}
	apply(t, s, Op{Op: "group.delete", ID: "g1"})
	if s.groups["g1"].Deleted == 0 || s.items["i1"].Deleted == 0 || s.items["i2"].Deleted != 0 {
		t.Errorf("delete: %+v %+v %+v", s.groups["g1"], s.items["i1"], s.items["i2"])
	}
	if _, skipped, _ := s.Apply("d", []Op{{Op: "item.put", ID: "i3", Group: ptr("g1"), URL: ptr("https://c.cz/")}}); skipped != 1 {
		t.Error("item in a deleted group must be skipped")
	}
	apply(t, s, Op{Op: "item.delete", ID: "i2"})
	if s.items["i2"].Deleted == 0 {
		t.Error("item not deleted")
	}
}

func TestPersistenceAndPurge(t *testing.T) {
	dir := t.TempDir()
	s, c := open(t, dir)
	apply(t, s,
		Op{Op: "window.put", ID: "w1", Name: ptr("Work")},
		Op{Op: "tab.put", ID: "a", URL: ptr("https://a.cz/"), Win: ptr("w1")},
		Op{Op: "tab.put", ID: "b", URL: ptr("https://b.cz/")},
		Op{Op: "group.put", ID: "g", Name: ptr("G")},
		Op{Op: "item.put", ID: "i", Group: ptr("g"), URL: ptr("https://a.cz/")},
	)
	if _, err := s.SaveSnapshot("d", "i", []byte("<html>")); err != nil {
		t.Fatal(err)
	}
	apply(t, s, Op{Op: "tab.close", ID: "a"}, Op{Op: "group.delete", ID: "g"})

	s2, c2 := open(t, dir)
	if s2.Rev() != s.Rev() || len(s2.tabs) != 2 || s2.windows["w1"].Name != "Work" || s2.items["i"].Snapshot == nil {
		t.Fatalf("reloaded state differs: %+v", s2.State())
	}

	c2.t = c.t.Add(31 * 24 * time.Hour)
	apply(t, s2, Op{Op: "tab.put", ID: "b", Title: ptr("B")})
	if s2.tabs["a"] != nil || s2.groups["g"] != nil || s2.items["i"] != nil || s2.windows["w1"] != nil {
		t.Errorf("not purged: %+v", s2.State())
	}
	if _, err := os.Stat(filepath.Join(dir, "snapshots", "i.html")); !os.IsNotExist(err) {
		t.Errorf("snapshot file not removed: %v", err)
	}
	if c := s2.Changes(1); !c.Reset || len(c.Tabs) != 1 {
		t.Errorf("old revision must reset: %+v", c)
	}
	if c := s2.Changes(s2.Rev()); c.Reset {
		t.Error("current revision must not reset")
	}
	if c := s2.Changes(s2.Rev() + 5); !c.Reset {
		t.Error("future revision (server state lost) must reset")
	}
}

func TestOpenErrors(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "state.json"), []byte("{"), 0o600)
	if _, err := Open(dir, time.Hour); err == nil {
		t.Error("corrupt state must fail")
	}
}

func TestSubscribe(t *testing.T) {
	s, _ := open(t, t.TempDir())
	ch, cancel := s.Subscribe()
	apply(t, s, Op{Op: "tab.put", ID: "a", URL: ptr("https://a.cz/")})
	apply(t, s, Op{Op: "tab.put", ID: "b", URL: ptr("https://b.cz/")})
	if rev := <-ch; rev != 2 {
		t.Errorf("latest revision = %d", rev)
	}
	cancel()
	apply(t, s, Op{Op: "tab.close", ID: "a"})
	select {
	case rev := <-ch:
		t.Errorf("unsubscribed but got %d", rev)
	default:
	}
}

func TestDevices(t *testing.T) {
	dir := t.TempDir()
	s, c := open(t, dir)
	d, err := s.AddDevice("  ", "weird", "hash1")
	if err != nil || d.Name != "Device" || d.Kind != "pwa" {
		t.Fatalf("device = %+v, %v", d, err)
	}
	e, _ := s.AddDevice("Chrome", "extension", "hash2")
	if got, ok := s.DeviceByToken("hash2"); !ok || got.ID != e.ID {
		t.Errorf("by token = %+v %v", got, ok)
	}
	c.t = c.t.Add(2 * time.Hour)
	s.DeviceByToken("hash2")
	if list := s.Devices(); len(list) != 2 || list[0].ID != e.ID {
		t.Errorf("devices = %+v", list)
	}
	if err := s.DeleteDevice(d.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteDevice(d.ID); err != ErrNotFound {
		t.Errorf("second delete = %v", err)
	}
	s2, _ := open(t, dir)
	if _, ok := s2.DeviceByToken("hash1"); ok {
		t.Error("revoked device still valid")
	}
	if got, ok := s2.DeviceByToken("hash2"); !ok || got.LastSeen != c.t.UnixMilli() {
		t.Errorf("reloaded device = %+v", got)
	}
}

func TestSnapshots(t *testing.T) {
	s, _ := open(t, t.TempDir())
	apply(t, s, Op{Op: "group.put", ID: "g", Name: ptr("G")}, Op{Op: "item.put", ID: "i", Group: ptr("g"), URL: ptr("https://a.cz/")})
	if _, err := s.OpenSnapshot("i"); err != ErrNotFound {
		t.Errorf("no snapshot yet: %v", err)
	}
	if _, err := s.SaveSnapshot("d", "missing", []byte("x")); err != ErrNotFound {
		t.Errorf("missing item: %v", err)
	}
	ch, cancel := s.Subscribe()
	defer cancel()
	rev, err := s.SaveSnapshot("d", "i", []byte("<p>hi</p>"))
	if err != nil || <-ch != rev {
		t.Fatal(err)
	}
	f, err := s.OpenSnapshot("i")
	if err != nil {
		t.Fatal(err)
	}
	f.Close()
	if it := s.items["i"]; it.Snapshot.Size != 9 || it.Rev != rev {
		t.Errorf("item = %+v", it)
	}
	// a different URL invalidates the snapshot
	apply(t, s, Op{Op: "item.put", ID: "i", URL: ptr("https://other.cz/")})
	if s.items["i"].Snapshot != nil {
		t.Error("snapshot kept for another URL")
	}
}

func TestServerSnapshots(t *testing.T) {
	s, clk := open(t, t.TempDir())
	apply(t, s,
		Op{Op: "group.put", ID: "g", Name: ptr("G")},
		Op{Op: "group.put", ID: "off", Name: ptr("Offline"), Offline: ptr(true)},
		Op{Op: "item.put", ID: "plain", Group: ptr("g"), URL: ptr("https://a.cz/")},
		Op{Op: "item.put", ID: "o1", Group: ptr("off"), URL: ptr("https://b.cz/")},
		Op{Op: "item.put", ID: "o2", Group: ptr("off"), URL: ptr("https://c.cz/")},
	)
	ids := func() []string {
		var out []string
		for _, r := range s.WantedSnapshots() {
			out = append(out, r.ID+" "+r.URL)
		}
		return out
	}
	if got := ids(); !slices.Equal(got, []string{"o1 https://b.cz/", "o2 https://c.cz/"}) {
		t.Errorf("wanted = %v", got)
	}

	rev, err := s.SaveServerSnapshot("o1", "https://b.cz/", []byte("<p>server</p>"))
	if err != nil {
		t.Fatal(err)
	}
	if it := s.items["o1"]; it.Snapshot.Source != SourceServer || it.By != ServerDevice || it.Rev != rev {
		t.Errorf("item = %+v", it)
	}
	// the extension's capture of o2 wins over a server fetch that finishes later
	if _, err := s.SaveSnapshot("d", "o2", []byte("<p>ext</p>")); err != nil {
		t.Fatal(err)
	}
	if s.items["o2"].Snapshot.Source != SourceExtension {
		t.Errorf("source = %q", s.items["o2"].Snapshot.Source)
	}
	if _, err := s.SaveServerSnapshot("o2", "https://c.cz/", []byte("x")); err != ErrStale {
		t.Errorf("over an extension snapshot: %v", err)
	}
	if got := ids(); len(got) != 0 {
		t.Errorf("wanted after capture = %v", got)
	}

	// a recapture asks the server again (also outside offline groups); a changed URL makes the result stale
	clk.t = clk.t.Add(time.Second)
	apply(t, s, Op{Op: "item.recapture", ID: "plain"}, Op{Op: "item.recapture", ID: "o2"})
	if got := ids(); !slices.Equal(got, []string{"o2 https://c.cz/", "plain https://a.cz/"}) {
		t.Errorf("wanted after recapture = %v", got)
	}
	apply(t, s, Op{Op: "item.put", ID: "plain", URL: ptr("https://moved.cz/")})
	if _, err := s.SaveServerSnapshot("plain", "https://a.cz/", []byte("x")); err != ErrStale {
		t.Errorf("changed URL: %v", err)
	}
	apply(t, s, Op{Op: "item.delete", ID: "plain"}, Op{Op: "group.delete", ID: "off"})
	for _, id := range []string{"plain", "o2", "missing"} {
		if _, err := s.SaveServerSnapshot(id, "https://c.cz/", []byte("x")); err != ErrStale {
			t.Errorf("%s: %v", id, err)
		}
	}
	if got := ids(); len(got) != 0 {
		t.Errorf("wanted after delete = %v", got)
	}
}
