package store

import (
	"errors"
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
		Op{Op: "group.put", ID: "g2", Name: ptr("Other")},
		Op{Op: "item.put", ID: "i1", Group: ptr("g1"), URL: ptr("https://a.cz/"), Title: ptr("A")},
		Op{Op: "item.put", ID: "i2", Group: ptr("g1"), URL: ptr("https://b.cz/")},
	)
	if s.groups["g2"].Pos != 1 || s.items["i2"].Pos != 1 {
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

func TestOnlineOnlyGroup(t *testing.T) {
	s, _ := open(t, t.TempDir())
	apply(t, s,
		Op{Op: "group.put", ID: "g", Name: ptr("G"), OnlineOnly: ptr(true)},
		Op{Op: "group.put", ID: "o", Name: ptr("O")},
		Op{Op: "item.put", ID: "i1", Group: ptr("g"), URL: ptr("https://a.cz/")},
		Op{Op: "item.put", ID: "i2", Group: ptr("g"), URL: ptr("https://b.cz/")},
		Op{Op: "item.put", ID: "i3", Group: ptr("o"), URL: ptr("https://c.cz/")},
	)
	ids := func() []string {
		var out []string
		for _, r := range s.WantedSnapshots() {
			out = append(out, r.ID)
		}
		return out
	}
	// pages of an online-only group get a snapshot only when saved offline on request
	if !s.groups["g"].OnlineOnly || s.groups["o"].OnlineOnly {
		t.Errorf("groups = %+v %+v", s.groups["g"], s.groups["o"])
	}
	if got := ids(); !slices.Equal(got, []string{"i3"}) {
		t.Errorf("wanted = %v", got)
	}
	if _, err := s.SaveServerSnapshot("i1", "https://a.cz/", []byte("x")); err != ErrStale {
		t.Errorf("item not saved offline: %v", err)
	}
	apply(t, s, Op{Op: "item.recapture", ID: "i1"})
	if got := ids(); !slices.Equal(got, []string{"i1", "i3"}) {
		t.Errorf("wanted after save offline = %v", got)
	}
	// a rename keeps the setting; turning it off keeps every page offline again
	apply(t, s, Op{Op: "group.put", ID: "g", Name: ptr("Renamed")})
	if !s.groups["g"].OnlineOnly {
		t.Error("rename changed onlineOnly")
	}
	apply(t, s, Op{Op: "group.put", ID: "g", OnlineOnly: ptr(false)})
	if got := ids(); !slices.Equal(got, []string{"i1", "i2", "i3"}) {
		t.Errorf("wanted after offline again = %v", got)
	}
}

func TestRSSGroup(t *testing.T) {
	s, _ := open(t, t.TempDir())
	apply(t, s,
		Op{Op: "group.put", ID: "a", Name: ptr("A"), RSS: ptr(true)},
		Op{Op: "group.put", ID: "b", Name: ptr("B")},
	)
	if !s.groups["a"].RSS || s.groups["b"].RSS {
		t.Errorf("rss = %v %v", s.groups["a"].RSS, s.groups["b"].RSS)
	}
	rev := apply(t, s, Op{Op: "group.put", ID: "b", RSS: ptr(true)}) // only one group is the RSS group
	if a, b := s.groups["a"], s.groups["b"]; a.RSS || !b.RSS || a.Rev != rev || b.Name != "B" {
		t.Errorf("rss moved: %+v %+v", a, b)
	}
	apply(t, s, Op{Op: "group.put", ID: "b", RSS: ptr(false)})
	if s.groups["a"].RSS || s.groups["b"].RSS {
		t.Error("rss not cleared")
	}
	apply(t, s, Op{Op: "group.put", ID: "a", RSS: ptr(true)}, Op{Op: "group.delete", ID: "a"}) // an ordinary group
	if s.groups["a"].Deleted == 0 {
		t.Error("the RSS group must be deletable")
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
	if _, err := os.Stat(s.snapshotPath("i")); !os.IsNotExist(err) {
		t.Errorf("snapshot file of another URL: %v", err)
	}
}

func TestTabSnapshots(t *testing.T) {
	s, clk := open(t, t.TempDir())
	apply(t, s, Op{Op: "tab.put", ID: "t", URL: ptr("https://a.cz/")})
	if _, err := s.SaveSnapshot("d", "t", []byte("<p>tab</p>")); err != nil {
		t.Fatal(err)
	}
	if tab := s.tabs["t"]; tab.Snapshot == nil || tab.Snapshot.Source != SourceExtension || tab.By != "d" {
		t.Errorf("tab = %+v", tab)
	}
	// a recently closed tab keeps its snapshot readable, but takes no new one
	apply(t, s, Op{Op: "tab.close", ID: "t"})
	f, err := s.OpenSnapshot("t")
	if err != nil {
		t.Fatal(err)
	}
	f.Close()
	if _, err := s.SaveSnapshot("d", "t", []byte("x")); err != ErrNotFound {
		t.Errorf("closed tab: %v", err)
	}
	if _, skipped, _ := s.Apply("d", []Op{{Op: "tab.recapture", ID: "t"}, {Op: "tab.recapture", ID: "missing"}}); skipped != 2 {
		t.Errorf("recapture of a closed or missing tab: %d skipped", skipped)
	}
	apply(t, s, Op{Op: "tab.restore", ID: "t"})
	clk.t = clk.t.Add(time.Second)
	apply(t, s, Op{Op: "tab.recapture", ID: "t"})
	if s.tabs["t"].WantSnapshot <= s.tabs["t"].Snapshot.Captured {
		t.Error("recapture not recorded")
	}
	// navigating to another page drops the snapshot and the request to keep it offline
	apply(t, s, Op{Op: "tab.put", ID: "t", URL: ptr("https://b.cz/")})
	if s.tabs["t"].Snapshot != nil || s.tabs["t"].WantSnapshot != 0 {
		t.Error("snapshot kept for another URL")
	}
	if _, err := os.Stat(s.snapshotPath("t")); !os.IsNotExist(err) {
		t.Errorf("snapshot file of another URL: %v", err)
	}
	if len(s.WantedSnapshots()) != 0 {
		t.Error("the new page is wanted without a request")
	}
	// purging the closed tab removes its file
	s.SaveSnapshot("d", "t", []byte("<p>b</p>"))
	apply(t, s, Op{Op: "tab.close", ID: "t"})
	clk.t = clk.t.Add(31 * 24 * time.Hour)
	apply(t, s, Op{Op: "tab.put", ID: "other", URL: ptr("https://c.cz/")})
	if _, err := os.Stat(s.snapshotPath("t")); !os.IsNotExist(err) {
		t.Errorf("snapshot file of a purged tab: %v", err)
	}
}

func TestServerSnapshots(t *testing.T) {
	s, clk := open(t, t.TempDir())
	apply(t, s,
		Op{Op: "group.put", ID: "g", Name: ptr("G")},
		Op{Op: "item.put", ID: "i1", Group: ptr("g"), URL: ptr("https://a.cz/")},
		Op{Op: "item.put", ID: "i2", Group: ptr("g"), URL: ptr("https://b.cz/")},
		Op{Op: "tab.put", ID: "t1", URL: ptr("https://c.cz/")},
		Op{Op: "tab.put", ID: "t2", URL: ptr("https://d.cz/")},
		Op{Op: "tab.close", ID: "t2"},
	)
	ids := func() []string {
		var out []string
		for _, r := range s.WantedSnapshots() {
			out = append(out, r.ID+" "+r.URL)
		}
		return out
	}
	// every item; a tab only when saving it offline is asked for (not when closed), after the items
	if got := ids(); !slices.Equal(got, []string{"i1 https://a.cz/", "i2 https://b.cz/"}) {
		t.Errorf("wanted = %v", got)
	}
	if _, err := s.SaveServerSnapshot("t1", "https://c.cz/", []byte("x")); err != ErrStale {
		t.Errorf("tab not saved offline: %v", err)
	}
	apply(t, s, Op{Op: "tab.recapture", ID: "t1"})
	if got := ids(); !slices.Equal(got, []string{"i1 https://a.cz/", "i2 https://b.cz/", "t1 https://c.cz/"}) {
		t.Errorf("wanted = %v", got)
	}

	rev, err := s.SaveServerSnapshot("i1", "https://a.cz/", []byte("<p>server</p>"))
	if err != nil {
		t.Fatal(err)
	}
	if it := s.items["i1"]; it.Snapshot.Source != SourceServer || it.By != ServerDevice || it.Rev != rev {
		t.Errorf("item = %+v", it)
	}
	if _, err := s.SaveServerSnapshot("t1", "https://c.cz/", []byte("<p>server</p>")); err != nil {
		t.Fatal(err)
	}
	if tab := s.tabs["t1"]; tab.Snapshot.Source != SourceServer || tab.By != ServerDevice {
		t.Errorf("tab = %+v", tab)
	}
	// the extension's capture of i2 wins over a server fetch that finishes later
	if _, err := s.SaveSnapshot("d", "i2", []byte("<p>ext</p>")); err != nil {
		t.Fatal(err)
	}
	if s.items["i2"].Snapshot.Source != SourceExtension {
		t.Errorf("source = %q", s.items["i2"].Snapshot.Source)
	}
	if _, err := s.SaveServerSnapshot("i2", "https://b.cz/", []byte("x")); err != ErrStale {
		t.Errorf("over an extension snapshot: %v", err)
	}
	if got := ids(); len(got) != 0 {
		t.Errorf("wanted after capture = %v", got)
	}

	// a recapture asks the server again; a changed URL makes the result stale
	clk.t = clk.t.Add(time.Second)
	apply(t, s, Op{Op: "item.recapture", ID: "i1"}, Op{Op: "item.recapture", ID: "i2"}, Op{Op: "tab.recapture", ID: "t1"})
	if got := ids(); !slices.Equal(got, []string{"i1 https://a.cz/", "i2 https://b.cz/", "t1 https://c.cz/"}) {
		t.Errorf("wanted after recapture = %v", got)
	}
	apply(t, s, Op{Op: "item.put", ID: "i1", URL: ptr("https://moved.cz/")}, Op{Op: "tab.put", ID: "t1", URL: ptr("https://moved.cz/")})
	for _, id := range []string{"i1", "t1"} {
		if _, err := s.SaveServerSnapshot(id, "https://a.cz/", []byte("x")); err != ErrStale {
			t.Errorf("%s changed URL: %v", id, err)
		}
	}
	apply(t, s, Op{Op: "item.delete", ID: "i1"}, Op{Op: "group.delete", ID: "g"}, Op{Op: "tab.close", ID: "t1"})
	for _, id := range []string{"i1", "i2", "t1", "t2", "missing"} {
		if _, err := s.SaveServerSnapshot(id, "https://b.cz/", []byte("x")); err != ErrStale {
			t.Errorf("%s: %v", id, err)
		}
	}
	if got := ids(); len(got) != 0 {
		t.Errorf("wanted after delete = %v", got)
	}
}

func TestFeeds(t *testing.T) {
	dir := t.TempDir()
	s, clk := open(t, dir)
	apply(t, s,
		Op{Op: "feed.put", ID: "f", URL: ptr("https://blog.cz/rss"), Name: ptr(" My blog ")},
		Op{Op: "feed.put", ID: "f2", URL: ptr("https://other.cz/atom")},
	)
	for _, bad := range []Op{
		{Op: "feed.put", ID: "x", URL: ptr("ftp://x.cz/")},
		{Op: "feed.put", ID: "x"},
		{Op: "feed.put", ID: "f", URL: ptr("nope")},
		{Op: "feed.delete", ID: "missing"},
		{Op: "entry.state", ID: "missing", State: ptr("added")},
	} {
		if _, skipped, _ := s.Apply("d", []Op{bad}); skipped != 1 {
			t.Errorf("%+v not skipped", bad)
		}
	}
	if f := s.feeds["f"]; f.Name != "My blog" || f.Pos != 0 || s.feeds["f2"].Pos != 1 {
		t.Errorf("feed = %+v", f)
	}
	if got := s.FeedsToFetch(nil); len(got) != 2 || got[0] != (FeedSource{ID: "f", URL: "https://blog.cz/rss"}) {
		t.Errorf("FeedsToFetch = %v", got)
	}
	if got := s.FeedsToFetch([]string{"f2", "missing"}); len(got) != 1 || got[0].ID != "f2" {
		t.Errorf("FeedsToFetch(f2) = %v", got)
	}

	ch, cancel := s.Subscribe()
	defer cancel()
	entries := []FetchedEntry{
		{Key: "1", URL: "https://blog.cz/1", Title: "One", Summary: "S", Published: 5},
		{Key: "2", URL: "https://blog.cz/2", Title: "Two"},
		{Key: "2", URL: "https://blog.cz/2", Title: "Duplicate"},
		{Key: "", URL: "https://blog.cz/x"},
		{Key: "bad", URL: "javascript:x"},
	}
	rev, added, err := s.FeedsFetched([]FetchResult{
		{Feed: "f", URL: "https://blog.cz/rss", Title: "Blog", Site: "https://blog.cz/", Entries: entries},
		{Feed: "f2", URL: "https://other.cz/atom", Err: errors.New("HTTP 500")},
		{Feed: "missing", URL: "https://x.cz/"},
		{Feed: "f", URL: "https://old.cz/rss"}, // the feed's URL changed meanwhile
	})
	if err != nil || added != 2 || <-ch != rev {
		t.Fatalf("FeedsFetched = %d %d %v", rev, added, err)
	}
	if f := s.feeds["f"]; f.Title != "Blog" || f.Site != "https://blog.cz/" || f.Fetched == 0 || f.Error != "" || f.Rev != rev || f.By != ServerDevice {
		t.Errorf("feed = %+v", f)
	}
	if f := s.feeds["f2"]; f.Error != "HTTP 500" {
		t.Errorf("failed feed = %+v", f)
	}
	byKey := map[string]*Entry{}
	for _, e := range s.entries {
		byKey[e.Key] = e
	}
	if e := byKey["1"]; e == nil || e.Title != "One" || e.Summary != "S" || e.Published != 5 || e.State != EntryNew || e.Feed != "f" {
		t.Errorf("entry 1 = %+v", e)
	}
	if c := s.Changes(rev - 1); len(c.Entries) != 2 || len(c.Feeds) != 2 {
		t.Errorf("changes = %+v", c)
	}

	// known keys are not added again; new ones are
	_, added, _ = s.FeedsFetched([]FetchResult{{Feed: "f", URL: "https://blog.cz/rss", Entries: append(entries[:2:2], FetchedEntry{Key: "3", URL: "https://blog.cz/3"})}})
	if added != 1 || len(s.entries) != 3 {
		t.Errorf("second fetch: added %d, %d entries", added, len(s.entries))
	}
	if rev, added, _ := s.FeedsFetched(nil); added != 0 || rev != s.rev {
		t.Error("nothing fetched must not change anything")
	}

	apply(t, s, Op{Op: "entry.state", ID: byKey["1"].ID, State: ptr("added")}, Op{Op: "entry.state", ID: byKey["2"].ID, State: ptr("dismissed")})
	if _, skipped, _ := s.Apply("d", []Op{{Op: "entry.state", ID: byKey["1"].ID, State: ptr("read")}}); skipped != 1 {
		t.Error("invalid state accepted")
	}
	if byKey["1"].State != EntryAdded || byKey["2"].State != EntryDismissed {
		t.Errorf("states = %s %s", byKey["1"].State, byKey["2"].State)
	}

	// persisted, including the keys of the last fetch
	s2, clk2 := open(t, dir)
	if len(s2.feeds) != 2 || len(s2.entries) != 3 || !slices.Equal(s2.feedKeys["f"], []string{"1", "2", "3"}) {
		t.Errorf("reloaded: %d feeds, %d entries, keys %v", len(s2.feeds), len(s2.entries), s2.feedKeys)
	}

	// purge: done entries no longer in the feed go after the retention; new ones and ones still in the feed stay
	_, _, _ = s2.FeedsFetched([]FetchResult{{Feed: "f", URL: "https://blog.cz/rss", Entries: entries[1:2]}}) // only key 2 left
	clk2.t = clk.t.Add(31 * 24 * time.Hour)
	apply(t, s2, Op{Op: "feed.delete", ID: "f2"})
	var left []string
	for _, e := range s2.entries {
		left = append(left, e.Key)
	}
	slices.Sort(left)
	if !slices.Equal(left, []string{"2", "3"}) {
		t.Errorf("entries after purge = %v", left)
	}
	// a deleted feed is purged with its entries
	clk2.t = clk2.t.Add(31 * 24 * time.Hour)
	apply(t, s2, Op{Op: "feed.put", ID: "f3", URL: ptr("https://third.cz/")}, Op{Op: "feed.delete", ID: "f"})
	clk2.t = clk2.t.Add(31 * 24 * time.Hour)
	apply(t, s2, Op{Op: "feed.put", ID: "f3", Name: ptr("x")})
	if len(s2.feeds) != 1 || len(s2.entries) != 0 || s2.feedKeys["f"] != nil {
		t.Errorf("after deleting: %d feeds, %d entries", len(s2.feeds), len(s2.entries))
	}
	if _, skipped, _ := s2.Apply("d", []Op{{Op: "feed.put", ID: "f3"}, {Op: "feed.delete", ID: "f3"}, {Op: "feed.put", ID: "f3", Name: ptr("y")}}); skipped != 1 {
		t.Errorf("update of a deleted feed: skipped %d", skipped)
	}
}

func TestEntryImages(t *testing.T) {
	s, _ := open(t, t.TempDir())
	apply(t, s, Op{Op: "feed.put", ID: "f", URL: ptr("https://blog.cz/rss")})
	fetched := func(entries ...FetchedEntry) int64 {
		rev, _, err := s.FeedsFetched([]FetchResult{{Feed: "f", URL: "https://blog.cz/rss", Entries: entries}})
		if err != nil {
			t.Fatal(err)
		}
		return rev
	}
	image := func(key string) string {
		for _, e := range s.entries {
			if e.Key == key {
				return e.Image
			}
		}
		t.Fatalf("no entry %s", key)
		return ""
	}
	fetched(FetchedEntry{Key: "1", URL: "https://blog.cz/1", Image: "https://blog.cz/1.jpg"},
		FetchedEntry{Key: "2", URL: "https://blog.cz/2"},
		FetchedEntry{Key: "3", URL: "https://blog.cz/3", Image: "javascript:x"})
	if image("1") != "https://blog.cz/1.jpg" || image("2") != "" || image("3") != "" {
		t.Errorf("images = %q %q %q", image("1"), image("2"), image("3"))
	}
	// a known entry without an image gets one; an image is never replaced
	rev := fetched(FetchedEntry{Key: "1", URL: "https://blog.cz/1", Image: "https://blog.cz/new.jpg"},
		FetchedEntry{Key: "2", URL: "https://blog.cz/2", Image: "https://blog.cz/2.jpg"})
	if image("1") != "https://blog.cz/1.jpg" || image("2") != "https://blog.cz/2.jpg" {
		t.Errorf("images = %q %q", image("1"), image("2"))
	}
	if c := s.Changes(rev - 1); len(c.Entries) != 1 || c.Entries[0].Key != "2" {
		t.Errorf("changes = %+v", c.Entries)
	}
}

func TestJournal(t *testing.T) {
	dir := t.TempDir()
	s, _ := open(t, dir)
	apply(t, s, Op{Op: "tab.put", ID: "before", URL: ptr("https://before.cz/")})
	if e, n, err := s.ReadJournal(); len(e) != 0 || n != 0 || err != nil {
		t.Fatalf("disabled journal = %v %d %v", e, n, err)
	}
	if err := s.EnableJournal(); err != nil {
		t.Fatal(err)
	}
	if err := s.EnableJournal(); err != nil { // no second dump
		t.Fatal(err)
	}
	apply(t, s, Op{Op: "group.put", ID: "g", Name: ptr("G")}, Op{Op: "item.put", ID: "i", Group: ptr("g"), URL: ptr("https://i.cz/")})
	s.SaveSnapshot("d", "i", []byte("x"))
	s.Apply("d", []Op{{Op: "feed.put", ID: "f", URL: ptr("https://f.cz/")}})
	s.FeedsFetched([]FetchResult{{Feed: "f", URL: "https://f.cz/", Entries: []FetchedEntry{{Key: "k", URL: "https://f.cz/1"}}}})
	s.Apply("d", []Op{{Op: "tab.close", ID: "missing"}}) // nothing changed: no line

	entries, n, err := s.ReadJournal()
	if err != nil || len(entries) != 5 || n != 5 {
		t.Fatalf("journal: %d entries, %d lines, %v", len(entries), n, err)
	}
	if e := entries[0]; !e.Reset || len(e.Tabs) != 1 || e.Tabs[0].ID != "before" || e.At == 0 {
		t.Errorf("first entry (the whole state) = %+v", e)
	}
	if e := entries[1]; e.Rev != 2 || len(e.Groups) != 1 || len(e.Items) != 1 || len(e.Tabs) != 0 {
		t.Errorf("ops entry = %+v", e)
	}
	if e := entries[2]; len(e.Items) != 1 || e.Items[0].Snapshot == nil {
		t.Errorf("snapshot entry = %+v", e)
	}
	if e := entries[4]; len(e.Entries) != 1 || len(e.Feeds) != 1 {
		t.Errorf("feed entry = %+v", e)
	}

	// trimmed after archiving; a line cut by a crash is skipped
	if err := s.TrimJournal(3); err != nil {
		t.Fatal(err)
	}
	f, _ := os.OpenFile(filepath.Join(dir, "journal.jsonl"), os.O_WRONLY|os.O_APPEND, 0)
	f.WriteString(`{"rev":99,"tabs":[`)
	f.Close()
	s2, _ := open(t, dir) // a restart: the journal stays enabled, no new dump
	if err := s2.EnableJournal(); err != nil {
		t.Fatal(err)
	}
	apply(t, s2, Op{Op: "tab.close", ID: "before"})
	entries, n, _ = s2.ReadJournal()
	if len(entries) != 3 || n != 4 || entries[2].Tabs[0].Closed == 0 {
		t.Fatalf("after trim and crash: %d entries, %d lines", len(entries), n)
	}
	if err := s2.TrimJournal(n); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "journal.jsonl")); !os.IsNotExist(err) {
		t.Errorf("empty journal not removed: %v", err)
	}
	if err := s2.TrimJournal(1); err == nil {
		t.Error("trimming a missing journal must fail")
	}

	// disabled for a while: enabling again starts with the whole state
	s3, _ := open(t, dir)
	apply(t, s3, Op{Op: "tab.restore", ID: "before"})
	s4, _ := open(t, dir)
	if err := s4.EnableJournal(); err != nil {
		t.Fatal(err)
	}
	if entries, _, _ := s4.ReadJournal(); len(entries) != 1 || !entries[0].Reset || len(entries[0].Tabs) != 1 {
		t.Errorf("after re-enabling = %+v", entries)
	}
}

func TestWriteAtomic(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "f.json")
	if err := writeAtomic(path, []byte("1")); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(path); string(b) != "1" {
		t.Errorf("content %q", b)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Errorf("temporary file left: %v", entries)
	}
	if err := writeAtomic(filepath.Join(dir, "missing", "f.json"), []byte("1")); err == nil {
		t.Error("no error for a missing directory")
	}
	if err := syncDir(filepath.Join(dir, "missing")); err == nil {
		t.Error("syncDir of a missing directory")
	}
}
