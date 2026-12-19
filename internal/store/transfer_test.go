package store

import (
	"os"
	"testing"
)

// filled is a store with a tab (saved offline, with a snapshot), a closed tab, a group with an item, a deleted group,
// a feed with two entries, a deleted feed, an ignored site, a speed dial and a deleted one.
func filled(t *testing.T) *Store {
	t.Helper()
	s, _ := open(t, t.TempDir())
	apply(t, s,
		Op{Op: "window.put", ID: "w", Name: ptr("Work")},
		Op{Op: "window.put", ID: "w-empty"},
		Op{Op: "tab.put", ID: "t", URL: ptr("https://a.cz/"), Title: ptr("A"), Win: ptr("w"), Pinned: ptr(true)},
		Op{Op: "tab.recapture", ID: "t"},
		Op{Op: "tab.put", ID: "t-closed", URL: ptr("https://closed.cz/")},
		Op{Op: "tab.close", ID: "t-closed"},
		Op{Op: "group.put", ID: "g", Name: ptr("Read"), OnlineOnly: ptr(true), RSS: ptr(true)},
		Op{Op: "item.put", ID: "i", Group: ptr("g"), URL: ptr("https://b.cz/"), Title: ptr("B")},
		Op{Op: "group.put", ID: "g-deleted", Name: ptr("Gone")},
		Op{Op: "group.delete", ID: "g-deleted"},
		Op{Op: "feed.put", ID: "f", URL: ptr("https://blog.cz/rss"), Name: ptr("Blog")},
		Op{Op: "feed.put", ID: "f-deleted", URL: ptr("https://gone.cz/rss")},
		Op{Op: "feed.delete", ID: "f-deleted"},
		Op{Op: "site.ignore", ID: "ig", URL: ptr("https://mail.cz/inbox")},
		Op{Op: "dial.put", ID: "d", URL: ptr("https://dial.cz/"), Title: ptr("Dial"), Icon: ptr("https://dial.cz/i.png")},
		Op{Op: "dial.put", ID: "d-deleted", URL: ptr("https://gone.cz/")},
		Op{Op: "dial.delete", ID: "d-deleted"},
	)
	if _, _, err := s.FeedsFetched([]FetchResult{{Feed: "f", URL: "https://blog.cz/rss", Title: "Blog title",
		Entries: []FetchedEntry{{Key: "1", URL: "https://blog.cz/1", Title: "One"}, {Key: "2", URL: "https://blog.cz/2"}}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SaveSnapshot("dev1", "t", []byte("<p>A</p>")); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestExport(t *testing.T) {
	s := filled(t)
	e := s.Export()
	if e.Format != ExportFormat || e.Version != ExportVersion || e.Exported == 0 {
		t.Errorf("header = %+v", e)
	}
	if len(e.Tabs) != 1 || len(e.Windows) != 1 || len(e.Groups) != 1 || len(e.Items) != 1 || len(e.Feeds) != 1 || len(e.Entries) != 2 || len(e.Ignored) != 1 || len(e.Dials) != 1 {
		t.Fatalf("export = %+v", e)
	}
	tab := e.Tabs[0]
	if tab.ID != "t" || tab.Snapshot != nil || tab.WantSnapshot == 0 || !tab.Pinned || tab.Rev != 0 || tab.By != "" || e.Windows[0].Name != "Work" {
		t.Errorf("tab = %+v, windows = %+v", tab, e.Windows)
	}
	if g := e.Groups[0]; !g.OnlineOnly || !g.RSS || e.Items[0].Group != "g" || e.Feeds[0].Title != "Blog title" || e.Ignored[0].Host != "mail.cz" || e.Dials[0].Icon != "https://dial.cz/i.png" || e.Dials[0].Rev != 0 {
		t.Errorf("export = %+v", e)
	}
	if s.tabs["t"].Snapshot == nil {
		t.Error("export must not change the state")
	}
}

func TestImportIntoEmpty(t *testing.T) {
	data := filled(t).Export()
	s, _ := open(t, t.TempDir())
	ch, cancel := s.Subscribe()
	defer cancel()
	rev, n, err := s.Import("dev2", data, false)
	if err != nil || rev != 1 || n != (Imported{Tabs: 1, Groups: 1, Items: 1, Feeds: 1, Entries: 2, Ignored: 1, Dials: 1}) {
		t.Fatalf("import = %d %+v %v", rev, n, err)
	}
	if got := <-ch; got != 1 {
		t.Errorf("notified %d", got)
	}
	tab, g, it, f := s.tabs["t"], s.groups["g"], s.items["i"], s.feeds["f"]
	if tab.URL != "https://a.cz/" || tab.Title != "A" || tab.Win != "w" || !tab.Pinned || tab.WantSnapshot == 0 || tab.Snapshot != nil || tab.By != "dev2" || tab.Rev != 1 {
		t.Errorf("tab = %+v", tab)
	}
	if s.windows["w"].Name != "Work" || !g.RSS || !g.OnlineOnly || it.Group != "g" || it.Title != "B" || f.Name != "Blog" || f.Title != "Blog title" {
		t.Errorf("windows = %+v, group = %+v, item = %+v, feed = %+v", s.windows, g, it, f)
	}
	if e := s.entries[data.Entries[0].ID]; e == nil || e.Feed != "f" || e.State != EntryNew {
		t.Errorf("entry = %+v", e)
	}
	if !s.ignoredURL("https://mail.cz/") {
		t.Error("site not ignored")
	}
	if d := s.dials["d"]; d == nil || d.Title != "Dial" || d.Icon != "https://dial.cz/i.png" || d.By != "dev2" || d.Rev != 1 {
		t.Errorf("dial = %+v", d)
	}
	if len(s.WantedSnapshots()) != 1 { // the tab saved offline (the item is in an online-only group)
		t.Errorf("wanted = %+v", s.WantedSnapshots())
	}

	// importing again adds nothing: every record is there
	rev, n, err = s.Import("dev2", data, false)
	if err != nil || rev != 1 || n != (Imported{Skipped: 8}) {
		t.Errorf("again = %d %+v %v", rev, n, err)
	}
}

func TestImportMerge(t *testing.T) {
	data := Export{Format: ExportFormat, Version: ExportVersion,
		Tabs: []Tab{
			{ID: "new", URL: "https://new.cz/", Pos: 0},
			{ID: "t", URL: "https://other.cz/"},          // live id: kept
			{ID: "t-closed", URL: "https://again.cz/"},   // closed: comes back
			{ID: "bad", URL: "javascript:alert(1)"},      // invalid
			{ID: "mail", URL: "https://mail.cz/x"},       // ignored site
			{ID: "x/y", URL: "https://x.cz/"},            // bad id
			{ID: "wx", URL: "https://x.cz/", Win: "a b"}, // bad window
		},
		Groups: []Group{{ID: "g2", Name: " New ", RSS: true}, {ID: "noname", Name: " "}, {ID: "g-deleted", Name: "Back"}},
		Items: []Item{
			{ID: "i2", Group: "g", URL: "https://c.cz/"},       // into an existing group
			{ID: "i3", Group: "g2", URL: "https://d.cz/"},      // into an imported group
			{ID: "i4", Group: "missing", URL: "https://e.cz/"}, // no group
			{ID: "i5", Group: "g-deleted", URL: "https://f.cz/", Pos: 3},
		},
		Feeds: []Feed{{ID: "f2", URL: "https://blog.cz/rss"}, {ID: "f3", URL: "https://news.cz/rss", Site: "javascript:x"}},
		Entries: []Entry{
			{ID: "e1", Feed: "f2", Key: "a", URL: "https://blog.cz/a", State: EntryNew},   // feed skipped
			{ID: "e2", Feed: "f3", Key: "a", URL: "https://news.cz/a", State: EntryAdded}, // ok
			{ID: "e3", Feed: "f3", Key: "a", URL: "https://news.cz/b", State: EntryNew},   // same key
			{ID: "e4", Feed: "f3", Key: "b", URL: "https://news.cz/b", State: "bogus"},
		},
		Ignored: []Ignored{{ID: "ig2", Host: "MAIL.cz"}, {ID: "ig3", Host: "bad host/"}, {ID: "ig4", Host: "Ads.cz"}},
		Dials: []Dial{
			{ID: "d", URL: "https://other.cz/"},                // live id: kept
			{ID: "d-deleted", URL: "https://back.cz/", Pos: 1}, // deleted: comes back
			{ID: "d2", URL: "https://new.cz/", Icon: "javascript:x"},
			{ID: "d3", URL: "javascript:alert(1)"},
		},
	}
	s := filled(t)
	before := s.Rev()
	rev, n, err := s.Import("dev2", data, false)
	if err != nil || rev != before+1 || n != (Imported{Tabs: 2, Groups: 2, Items: 3, Feeds: 1, Entries: 1, Ignored: 1, Dials: 2, Skipped: 15}) {
		t.Fatalf("import = %d %+v %v", rev, n, err)
	}
	if s.tabs["t"].URL != "https://a.cz/" || s.tabs["t"].Snapshot == nil || s.tabs["t-closed"].Closed != 0 || s.tabs["t-closed"].URL != "https://again.cz/" {
		t.Errorf("tabs = %+v %+v", s.tabs["t"], s.tabs["t-closed"])
	}
	if s.tabs["new"].Pos != s.tabs["t"].Pos+1 { // after the existing tabs
		t.Errorf("new tab pos = %v", s.tabs["new"].Pos)
	}
	if s.groups["g"].RSS || !s.groups["g2"].RSS || s.groups["g2"].Name != "New" || s.groups["g-deleted"].Deleted != 0 || s.groups["g2"].Pos != 1 {
		t.Errorf("groups = %+v %+v %+v", s.groups["g"], s.groups["g2"], s.groups["g-deleted"])
	}
	if s.items["i2"].Pos != 1 || s.items["i3"].Pos != 0 || s.items["i5"].Pos != 3 {
		t.Errorf("items = %+v %+v %+v", s.items["i2"], s.items["i3"], s.items["i5"])
	}
	if s.feeds["f2"] != nil || s.feeds["f3"].Site != "" || s.feeds["f3"].Pos != 1 || s.entries["e2"].State != EntryAdded {
		t.Errorf("feeds = %+v, entries = %+v", s.feeds, s.entries)
	}
	if s.ignored["ig4"].Host != "ads.cz" {
		t.Errorf("ignored = %+v", s.ignored["ig4"])
	}
	if s.dials["d"].URL != "https://dial.cz/" || s.dials["d-deleted"].Deleted != 0 || s.dials["d-deleted"].Pos != 2 || s.dials["d2"].Icon != "" || s.dials["d2"].Pos != 1 {
		t.Errorf("dials = %+v %+v %+v", s.dials["d"], s.dials["d-deleted"], s.dials["d2"])
	}
}

func TestImportReplace(t *testing.T) {
	s := filled(t)
	data := s.Export()
	apply(t, s,
		Op{Op: "tab.put", ID: "later", URL: ptr("https://later.cz/")},
		Op{Op: "group.put", ID: "g-later", Name: ptr("Later")},
		Op{Op: "item.put", ID: "i-later", Group: ptr("g-later"), URL: ptr("https://later.cz/")},
		Op{Op: "feed.put", ID: "f-later", URL: ptr("https://later.cz/rss")},
		Op{Op: "site.ignore", ID: "ig-later", URL: ptr("https://ads.cz/")},
		Op{Op: "dial.put", ID: "d-later", URL: ptr("https://later.cz/")},
	)
	data.Tabs = append(data.Tabs, Tab{ID: "t2", URL: "https://ads.cz/"}) // not ignored any more
	rev, n, err := s.Import("dev2", data, true)
	if err != nil || n != (Imported{Tabs: 2, Groups: 1, Items: 1, Feeds: 1, Entries: 0, Ignored: 1, Dials: 1, Skipped: 2}) { // the entries are still there
		t.Fatalf("import = %+v %v", n, err)
	}
	if s.tabs["later"].Closed == 0 || s.groups["g-later"].Deleted == 0 || s.items["i-later"].Deleted == 0 || s.feeds["f-later"].Deleted == 0 || s.ignored["ig-later"].Deleted == 0 || s.dials["d-later"].Deleted == 0 {
		t.Error("the current data must be deleted")
	}
	tab := s.tabs["t"]
	if tab.Closed != 0 || tab.Rev != rev || tab.Snapshot == nil || s.tabs["t2"].Closed != 0 || s.groups["g"].Deleted != 0 || s.items["i"].Deleted != 0 || s.feeds["f"].Deleted != 0 || s.ignored["ig"].Deleted != 0 || s.dials["d"].Deleted != 0 {
		t.Errorf("the imported records must be live: %+v", tab)
	}
	if _, err := os.Stat(s.snapshotPath("t")); err != nil {
		t.Errorf("snapshot of the same page kept: %v", err)
	}

	// a page that comes back with another URL loses its snapshot
	data.Tabs = []Tab{{ID: "t", URL: "https://changed.cz/"}}
	if _, _, err := s.Import("dev2", data, true); err != nil {
		t.Fatal(err)
	}
	if s.tabs["t"].Snapshot != nil {
		t.Error("snapshot of another page kept")
	}
	if _, err := os.Stat(s.snapshotPath("t")); !os.IsNotExist(err) {
		t.Errorf("snapshot file: %v", err)
	}

	// replacing with nothing deletes everything
	if _, _, err := s.Import("dev2", Export{}, true); err != nil {
		t.Fatal(err)
	}
	if e := s.Export(); len(e.Tabs)+len(e.Groups)+len(e.Items)+len(e.Feeds)+len(e.Entries)+len(e.Ignored)+len(e.Dials) != 0 {
		t.Errorf("left = %+v", e)
	}
	// nothing to delete, nothing to import: no new revision
	before := s.Rev()
	if rev, _, _ := s.Import("dev2", Export{}, true); rev != before {
		t.Errorf("rev %d → %d", before, rev)
	}
}
