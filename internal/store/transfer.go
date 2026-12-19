package store

import (
	"cmp"
	"os"
	"strings"
)

// ExportFormat identifies an export file.
const (
	ExportFormat  = "capsa"
	ExportVersion = 1
)

// Export is the content of an export file: the live records (tabs open, groups, items, feeds, ignored sites and
// speed dials not deleted, the entries of those feeds and the windows of the tabs), without snapshots (they are fetched again).
type Export struct {
	Format   string    `json:"format"`
	Version  int       `json:"version"`
	Exported int64     `json:"exported"` // unix ms
	Windows  []Window  `json:"windows"`
	Tabs     []Tab     `json:"tabs"`
	Groups   []Group   `json:"groups"`
	Items    []Item    `json:"items"`
	Feeds    []Feed    `json:"feeds"`
	Entries  []Entry   `json:"entries"`
	Ignored  []Ignored `json:"ignored"`
	Dials    []Dial    `json:"dials"`
}

// Imported counts the records added by Import; Skipped those that were invalid or already present.
type Imported struct {
	Tabs    int `json:"tabs"`
	Groups  int `json:"groups"`
	Items   int `json:"items"`
	Feeds   int `json:"feeds"`
	Entries int `json:"entries"`
	Ignored int `json:"ignored"`
	Dials   int `json:"dials"`
	Skipped int `json:"skipped"`
}

// Export returns all live data.
func (s *Store) Export() Export {
	s.mu.Lock()
	defer s.mu.Unlock()
	e := Export{Format: ExportFormat, Version: ExportVersion, Exported: s.nowMs(),
		Windows: []Window{}, Tabs: []Tab{}, Groups: []Group{}, Items: []Item{}, Feeds: []Feed{}, Entries: []Entry{}, Ignored: []Ignored{}, Dials: []Dial{}}
	wins := map[string]bool{}
	for _, t := range sorted(s.tabs, func(t *Tab) string { return t.ID }) {
		if t.Closed == 0 {
			t.Snapshot, t.Rev, t.By = nil, 0, ""
			e.Tabs = append(e.Tabs, t)
			wins[t.Win] = true
		}
	}
	for _, w := range sorted(s.windows, func(w *Window) string { return w.ID }) {
		if wins[w.ID] {
			w.Rev, w.By = 0, ""
			e.Windows = append(e.Windows, w)
		}
	}
	for _, g := range sorted(s.groups, func(g *Group) string { return g.ID }) {
		if g.Deleted == 0 {
			g.Rev, g.By = 0, ""
			e.Groups = append(e.Groups, g)
		}
	}
	for _, it := range sorted(s.items, func(i *Item) string { return i.ID }) {
		if it.Deleted == 0 {
			it.Snapshot, it.Rev, it.By = nil, 0, ""
			e.Items = append(e.Items, it)
		}
	}
	for _, f := range sorted(s.feeds, func(f *Feed) string { return f.ID }) {
		if f.Deleted == 0 {
			f.Rev, f.By = 0, ""
			e.Feeds = append(e.Feeds, f)
		}
	}
	for _, en := range sorted(s.entries, func(e *Entry) string { return e.ID }) {
		if f := s.feeds[en.Feed]; f != nil && f.Deleted == 0 {
			en.Rev, en.By = 0, ""
			e.Entries = append(e.Entries, en)
		}
	}
	for _, ig := range sorted(s.ignored, func(i *Ignored) string { return i.ID }) {
		if ig.Deleted == 0 {
			ig.Rev, ig.By = 0, ""
			e.Ignored = append(e.Ignored, ig)
		}
	}
	for _, d := range sorted(s.dials, func(d *Dial) string { return d.ID }) {
		if d.Deleted == 0 {
			d.Rev, d.By = 0, ""
			e.Dials = append(e.Dials, d)
		}
	}
	return e
}

// Import adds the records of an export in one revision. With replace, all live data is deleted first (tabs closed,
// groups, items, feeds, ignored sites and speed dials deleted: like the operations, so every device follows).
// A record whose id is live is kept as it is (and so is a feed with the same URL, with its entries); a deleted one
// comes back with the imported values. Invalid records (bad id or URL, missing group or feed, a tab of an ignored
// site) are skipped. Without replace, imported positions follow the existing records.
func (s *Store) Import(device string, data Export, replace bool) (int64, Imported, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	a := applier{s: s, rev: s.rev + 1, now: s.nowMs(), by: device}
	if replace {
		a.clear()
	}
	n := a.importAll(data)
	purged := s.purgeLocked()
	if !a.changed && !purged {
		return s.rev, n, nil
	}
	if a.changed {
		s.rev = a.rev
		if err := s.journalLocked(s.rev); err != nil {
			return 0, Imported{}, err
		}
	}
	if err := s.saveLocked(); err != nil {
		return 0, Imported{}, err
	}
	for _, id := range a.dropped {
		os.Remove(s.snapshotPath(id))
	}
	if a.changed {
		s.notify(s.rev)
	}
	return s.rev, n, nil
}

// clear deletes all live data.
func (a *applier) clear() {
	for _, t := range a.s.tabs {
		if t.Closed == 0 {
			t.Closed = a.now
			a.touchTab(t)
		}
	}
	for _, g := range a.s.groups {
		if g.Deleted == 0 {
			g.Deleted, g.Updated, g.Rev, g.By = a.now, a.now, a.rev, a.by
			a.changed = true
		}
	}
	for _, it := range a.s.items {
		if it.Deleted == 0 {
			a.deleteItem(it)
			a.changed = true
		}
	}
	for _, f := range a.s.feeds {
		if f.Deleted == 0 {
			f.Deleted, f.Updated, f.Rev, f.By = a.now, a.now, a.rev, a.by
			a.changed = true
		}
	}
	for _, ig := range a.s.ignored {
		if ig.Deleted == 0 {
			ig.Deleted, ig.Updated, ig.Rev, ig.By = a.now, a.now, a.rev, a.by
			a.changed = true
		}
	}
	for _, d := range a.s.dials {
		if d.Deleted == 0 {
			d.Deleted, d.Updated, d.Rev, d.By = a.now, a.now, a.rev, a.by
			a.changed = true
		}
	}
}

func (a *applier) importAll(data Export) Imported {
	var n Imported
	skip := func(ok bool, count *int) {
		if ok {
			*count++
			a.changed = true
		} else {
			n.Skipped++
		}
	}
	// Ignored sites first: tabs of them are not imported.
	for _, ig := range data.Ignored {
		skip(a.importIgnored(ig), &n.Ignored)
	}
	for _, w := range data.Windows {
		if idPattern.MatchString(w.ID) && a.s.windows[w.ID] == nil {
			nw := &Window{ID: w.ID, Pos: w.Pos, Rev: a.rev, By: a.by}
			setString(&nw.Name, &w.Name, maxName)
			a.s.windows[w.ID] = nw
			a.changed = true
		}
	}
	tabPos := nextPos(a.s.tabs, func(t *Tab) (float64, bool) { return t.Pos, t.Closed == 0 })
	for _, t := range data.Tabs {
		skip(a.importTab(t, tabPos), &n.Tabs)
	}
	groupPos := nextPos(a.s.groups, func(g *Group) (float64, bool) { return g.Pos, g.Deleted == 0 })
	for _, g := range data.Groups {
		skip(a.importGroup(g, groupPos), &n.Groups)
	}
	itemPos := map[string]float64{} // per group, taken before the first imported item of the group
	for _, it := range data.Items {
		if _, ok := itemPos[it.Group]; !ok {
			itemPos[it.Group] = nextPos(a.s.items, func(i *Item) (float64, bool) { return i.Pos, i.Deleted == 0 && i.Group == it.Group })
		}
		skip(a.importItem(it, itemPos[it.Group]), &n.Items)
	}
	feedPos := nextPos(a.s.feeds, func(f *Feed) (float64, bool) { return f.Pos, f.Deleted == 0 })
	imported := map[string]bool{} // feeds whose entries are imported
	for _, f := range data.Feeds {
		ok := a.importFeed(f, feedPos)
		imported[f.ID] = ok
		skip(ok, &n.Feeds)
	}
	known := map[string]bool{} // feed id + key
	for _, e := range a.s.entries {
		known[e.Feed+"\n"+e.Key] = true
	}
	for _, e := range data.Entries {
		ok := imported[e.Feed] && a.importEntry(e, known)
		skip(ok, &n.Entries)
	}
	dialPos := nextPos(a.s.dials, func(d *Dial) (float64, bool) { return d.Pos, d.Deleted == 0 })
	for _, d := range data.Dials {
		skip(a.importDial(d, dialPos), &n.Dials)
	}
	return n
}

// nextPos is the position after the live records (0 when there are none).
func nextPos[T any](m map[string]*T, pos func(*T) (float64, bool)) float64 {
	p := -1.0
	for _, v := range m {
		if at, live := pos(v); live {
			p = max(p, at)
		}
	}
	return p + 1
}

func (a *applier) importIgnored(ig Ignored) bool {
	host := strings.ToLower(strings.TrimSpace(ig.Host))
	old := a.s.ignored[ig.ID]
	if !idPattern.MatchString(ig.ID) || host == "" || hostOf("https://"+host+"/") != host || old != nil && old.Deleted == 0 || a.s.ignoredURL("https://"+host+"/") {
		return false
	}
	a.s.ignored[ig.ID] = &Ignored{ID: ig.ID, Host: host, Created: cmp.Or(ig.Created, a.now), Updated: a.now, Rev: a.rev, By: a.by}
	return true
}

func (a *applier) importTab(t Tab, offset float64) bool {
	old := a.s.tabs[t.ID]
	if !idPattern.MatchString(t.ID) || !validURL(t.URL) || a.s.ignoredURL(t.URL) || old != nil && old.Closed == 0 || t.Win != "" && !idPattern.MatchString(t.Win) {
		return false
	}
	nt := &Tab{ID: t.ID, URL: t.URL, Win: t.Win, Pos: offset + t.Pos, Pinned: t.Pinned, Page: Page{WantSnapshot: t.WantSnapshot},
		Created: cmp.Or(t.Created, a.now), Updated: a.now, Rev: a.rev, By: a.by}
	setString(&nt.Title, &t.Title, maxTitle)
	setFavicon(&nt.Favicon, &t.Favicon)
	if old != nil {
		nt.Snapshot = a.keepSnapshot(old.ID, old.URL, old.Snapshot, t.URL)
	}
	a.s.tabs[t.ID] = nt
	return true
}

func (a *applier) importGroup(g Group, offset float64) bool {
	old := a.s.groups[g.ID]
	name := strings.TrimSpace(g.Name)
	if !idPattern.MatchString(g.ID) || name == "" || old != nil && old.Deleted == 0 {
		return false
	}
	ng := &Group{ID: g.ID, Pos: offset + g.Pos, OnlineOnly: g.OnlineOnly, RSS: g.RSS, Created: cmp.Or(g.Created, a.now), Updated: a.now, Rev: a.rev, By: a.by}
	setString(&ng.Name, &name, maxName)
	if ng.RSS { // only one group is the RSS group: the imported one
		for _, other := range a.s.groups {
			if other.RSS {
				other.RSS, other.Updated, other.Rev, other.By = false, a.now, a.rev, a.by
			}
		}
	}
	a.s.groups[g.ID] = ng
	return true
}

func (a *applier) importItem(it Item, offset float64) bool {
	old := a.s.items[it.ID]
	g := a.s.groups[it.Group]
	if !idPattern.MatchString(it.ID) || !validURL(it.URL) || g == nil || g.Deleted != 0 || old != nil && old.Deleted == 0 {
		return false
	}
	ni := &Item{ID: it.ID, Group: it.Group, URL: it.URL, Pos: offset + it.Pos, Page: Page{WantSnapshot: it.WantSnapshot},
		Created: cmp.Or(it.Created, a.now), Updated: a.now, Rev: a.rev, By: a.by}
	setString(&ni.Title, &it.Title, maxTitle)
	setFavicon(&ni.Favicon, &it.Favicon)
	if old != nil {
		ni.Snapshot = a.keepSnapshot(old.ID, old.URL, old.Snapshot, it.URL)
	}
	a.s.items[it.ID] = ni
	return true
}

// keepSnapshot keeps the snapshot of a deleted record that comes back with the same URL; otherwise its file is dropped.
func (a *applier) keepSnapshot(id, oldURL string, snap *Snapshot, url string) *Snapshot {
	if snap == nil || oldURL == url {
		return snap
	}
	a.dropped = append(a.dropped, id)
	return nil
}

func (a *applier) importFeed(f Feed, offset float64) bool {
	old := a.s.feeds[f.ID]
	if !idPattern.MatchString(f.ID) || !validURL(f.URL) || old != nil && old.Deleted == 0 {
		return false
	}
	for _, other := range a.s.feeds {
		if other.Deleted == 0 && other.URL == f.URL {
			return false
		}
	}
	nf := &Feed{ID: f.ID, URL: f.URL, Pos: offset + f.Pos, Fetched: f.Fetched, Created: cmp.Or(f.Created, a.now), Updated: a.now, Rev: a.rev, By: a.by}
	setString(&nf.Name, &f.Name, maxName)
	setString(&nf.Title, &f.Title, maxName)
	setString(&nf.Error, &f.Error, maxError)
	if validURL(f.Site) {
		nf.Site = f.Site
	}
	a.s.feeds[f.ID] = nf
	return true
}

// importEntry adds an entry of an imported feed, unless its id or its key in the feed is already present.
// Its Updated is now, so a saved or dismissed entry is not purged before the feed's next fetch records its keys.
func (a *applier) importEntry(e Entry, known map[string]bool) bool {
	key := truncate(strings.TrimSpace(e.Key), maxURL)
	if !idPattern.MatchString(e.ID) || a.s.entries[e.ID] != nil || key == "" || known[e.Feed+"\n"+key] || !validURL(e.URL) || !validEntryState(e.State) {
		return false
	}
	ne := &Entry{ID: e.ID, Feed: e.Feed, Key: key, URL: e.URL, Published: e.Published, State: e.State,
		Created: cmp.Or(e.Created, a.now), Updated: a.now, Rev: a.rev, By: a.by}
	if validURL(e.Image) {
		ne.Image = e.Image
	}
	setString(&ne.Title, &e.Title, maxTitle)
	setString(&ne.Summary, &e.Summary, maxSummary)
	a.s.entries[e.ID] = ne
	known[e.Feed+"\n"+key] = true
	return true
}
