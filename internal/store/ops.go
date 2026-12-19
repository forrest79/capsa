package store

import (
	"net/url"
	"os"
	"regexp"
	"strings"
	"unicode/utf8"
)

// Op is one change sent by a client. Pointer fields that are nil keep the current value.
type Op struct {
	Op      string   `json:"op"`
	ID      string   `json:"id"`
	IDs     []string `json:"ids"`
	URL     *string  `json:"url"`
	Title   *string  `json:"title"`
	Favicon *string  `json:"favicon"`
	Win     *string  `json:"win"`
	Pinned  *bool    `json:"pinned"`
	Name    *string  `json:"name"`
	Pos     *float64 `json:"pos"`
	Group   *string  `json:"group"`
	State   *string  `json:"state"`
	// OnlineOnly (group.put): the group's pages are not kept offline by default.
	OnlineOnly *bool `json:"onlineOnly"`
	// RSS (group.put): the group RSS entries are saved to; true clears it on every other group.
	RSS *bool `json:"rss"`
	// Icon (dial.put): the tile's icon URL; empty = the page's favicon.
	Icon *string `json:"icon"`
}

const (
	maxURL     = 8192
	maxTitle   = 1000
	maxName    = 200
	maxFavicon = 32 << 10
)

var idPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// Apply applies the operations of one device in order and saves the state.
// Invalid operations (unknown op, bad id or URL, missing record) are skipped and counted, so a client
// never gets stuck retrying them. All changed records share one new revision.
func (s *Store) Apply(device string, ops []Op) (rev int64, skipped int, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	a := applier{s: s, rev: s.rev + 1, now: s.nowMs(), by: device}
	for _, op := range ops {
		if !a.apply(op) {
			skipped++
		}
	}
	purged := s.purgeLocked()
	if !a.changed && !purged {
		return s.rev, skipped, nil
	}
	if a.changed {
		s.rev = a.rev
		if err := s.journalLocked(s.rev); err != nil {
			return 0, 0, err
		}
	}
	if err := s.saveLocked(); err != nil {
		return 0, 0, err
	}
	for _, id := range a.dropped {
		os.Remove(s.snapshotPath(id)) // only once the state no longer refers to it
	}
	if a.changed {
		s.notify(s.rev)
	}
	return s.rev, skipped, nil
}

type applier struct {
	s       *Store
	rev     int64
	now     int64
	by      string
	changed bool
	dropped []string // ids whose snapshot file is no longer used
}

func (a *applier) apply(op Op) bool {
	if op.Op != "tabs.order" && !idPattern.MatchString(op.ID) {
		return false
	}
	switch op.Op {
	case "tab.put":
		return a.putTab(op)
	case "tab.close", "tab.restore":
		t := a.s.tabs[op.ID]
		if t == nil {
			return false
		}
		if op.Op == "tab.close" && t.Closed == 0 {
			t.Closed = a.now
		} else if op.Op == "tab.restore" && t.Closed != 0 && !a.s.ignoredURL(t.URL) {
			t.Closed = 0
		} else {
			return true // already in that state (or a tab of an ignored site, which stays closed)
		}
		a.touchTab(t)
		return true
	case "tabs.order":
		for i, id := range op.IDs {
			if t := a.s.tabs[id]; t != nil && t.Pos != float64(i) {
				t.Pos = float64(i)
				t.Rev, t.By = a.rev, a.by
				a.changed = true
			}
		}
		return true
	case "window.put":
		w := a.s.windows[op.ID]
		if w == nil {
			w = &Window{ID: op.ID, Pos: float64(len(a.s.windows))}
			a.s.windows[op.ID] = w
		}
		setString(&w.Name, op.Name, maxName)
		if op.Pos != nil {
			w.Pos = *op.Pos
		}
		w.Rev, w.By = a.rev, a.by
		a.changed = true
		return true
	case "group.put":
		return a.putGroup(op)
	case "group.delete":
		g := a.s.groups[op.ID]
		if g == nil {
			return false
		}
		if g.Deleted == 0 {
			g.Deleted, g.Updated, g.Rev, g.By = a.now, a.now, a.rev, a.by
			for _, it := range a.s.items {
				if it.Group == g.ID && it.Deleted == 0 {
					a.deleteItem(it)
				}
			}
			a.changed = true
		}
		return true
	case "item.put":
		return a.putItem(op)
	case "item.delete":
		it := a.s.items[op.ID]
		if it == nil {
			return false
		}
		if it.Deleted == 0 {
			a.deleteItem(it)
			a.changed = true
		}
		return true
	case "feed.put":
		return a.putFeed(op)
	case "feed.delete":
		f := a.s.feeds[op.ID]
		if f == nil {
			return false
		}
		if f.Deleted == 0 {
			f.Deleted, f.Updated, f.Rev, f.By = a.now, a.now, a.rev, a.by
			a.changed = true
		}
		return true
	case "entry.state":
		e := a.s.entries[op.ID]
		if e == nil || op.State == nil || !validEntryState(*op.State) {
			return false
		}
		if e.State != *op.State {
			e.State, e.Updated, e.Rev, e.By = *op.State, a.now, a.rev, a.by
			a.changed = true
		}
		return true
	case "tab.recapture":
		t := a.s.tabs[op.ID]
		if t == nil || t.Closed != 0 {
			return false
		}
		t.WantSnapshot = a.now
		a.touchTab(t)
		return true
	case "site.ignore":
		return a.ignoreSite(op)
	case "site.unignore":
		return a.unignoreSite(op)
	case "dial.put":
		return a.putDial(op)
	case "dial.delete":
		return a.deleteDial(op)
	case "item.recapture":
		it := a.s.items[op.ID]
		if it == nil || it.Deleted != 0 {
			return false
		}
		it.WantSnapshot, it.Updated, it.Rev, it.By = a.now, a.now, a.rev, a.by
		a.changed = true
		return true
	}
	return false
}

func (a *applier) touchTab(t *Tab) {
	t.Updated, t.Rev, t.By = a.now, a.rev, a.by
	a.changed = true
}

func (a *applier) putTab(op Op) bool {
	t := a.s.tabs[op.ID]
	if t == nil {
		if op.URL == nil || !validURL(*op.URL) || a.s.ignoredURL(*op.URL) {
			return false
		}
		t = &Tab{ID: op.ID, Created: a.now, Pos: a.nextTabPos()}
		a.s.tabs[op.ID] = t
	} else if t.Closed != 0 {
		return true // closing on another device wins over a late update
	}
	if op.URL != nil {
		if !validURL(*op.URL) {
			return false
		}
		if a.s.ignoredURL(*op.URL) { // navigated to an ignored site: the tab leaves the session, keeping its last page
			t.Closed = a.now
			a.touchTab(t)
			return true
		}
		if t.URL != "" && t.URL != *op.URL {
			if t.Snapshot != nil {
				a.dropped = append(a.dropped, t.ID)
			}
			t.Snapshot, t.WantSnapshot = nil, 0 // saving offline was asked for another page
		}
		t.URL = *op.URL
	}
	setString(&t.Title, op.Title, maxTitle)
	setFavicon(&t.Favicon, op.Favicon)
	if op.Win != nil && (*op.Win == "" || idPattern.MatchString(*op.Win)) {
		t.Win = *op.Win
	}
	if op.Pinned != nil {
		t.Pinned = *op.Pinned
	}
	if op.Pos != nil {
		t.Pos = *op.Pos
	}
	a.touchTab(t)
	return true
}

func (a *applier) nextTabPos() float64 {
	pos := -1.0
	for _, t := range a.s.tabs {
		pos = max(pos, t.Pos)
	}
	return pos + 1
}

func (a *applier) putGroup(op Op) bool {
	g := a.s.groups[op.ID]
	if g == nil {
		if op.Name == nil || strings.TrimSpace(*op.Name) == "" {
			return false
		}
		pos := -1.0
		for _, other := range a.s.groups {
			pos = max(pos, other.Pos)
		}
		g = &Group{ID: op.ID, Created: a.now, Pos: pos + 1}
		a.s.groups[op.ID] = g
	} else if g.Deleted != 0 {
		return false
	}
	if op.Name != nil && strings.TrimSpace(*op.Name) != "" {
		setString(&g.Name, op.Name, maxName)
	}
	if op.Pos != nil {
		g.Pos = *op.Pos
	}
	if op.OnlineOnly != nil {
		g.OnlineOnly = *op.OnlineOnly
	}
	if op.RSS != nil {
		g.RSS = *op.RSS
		for _, other := range a.s.groups {
			if g.RSS && other != g && other.RSS { // only one group is the RSS group
				other.RSS, other.Updated, other.Rev, other.By = false, a.now, a.rev, a.by
			}
		}
	}
	g.Updated, g.Rev, g.By = a.now, a.rev, a.by
	a.changed = true
	return true
}

func (a *applier) putItem(op Op) bool {
	it := a.s.items[op.ID]
	group := ""
	if op.Group != nil {
		group = *op.Group
	} else if it != nil {
		group = it.Group
	}
	if g := a.s.groups[group]; g == nil || g.Deleted != 0 {
		return false
	}
	if it == nil {
		if op.URL == nil || !validURL(*op.URL) {
			return false
		}
		it = &Item{ID: op.ID, Created: a.now, Pos: a.nextItemPos(group)}
		a.s.items[op.ID] = it
	} else if it.Deleted != 0 {
		return false
	}
	if op.URL != nil {
		if !validURL(*op.URL) {
			return false
		}
		if it.URL != "" && it.URL != *op.URL {
			if it.Snapshot != nil {
				a.dropped = append(a.dropped, it.ID)
			}
			it.Snapshot = nil // the snapshot was of another page
		}
		it.URL = *op.URL
	}
	if it.Group != group && op.Pos == nil {
		it.Pos = a.nextItemPos(group)
	}
	it.Group = group
	setString(&it.Title, op.Title, maxTitle)
	setFavicon(&it.Favicon, op.Favicon)
	if op.Pos != nil {
		it.Pos = *op.Pos
	}
	it.Updated, it.Rev, it.By = a.now, a.rev, a.by
	a.changed = true
	return true
}

func (a *applier) nextItemPos(group string) float64 {
	pos := -1.0
	for _, it := range a.s.items {
		if it.Group == group {
			pos = max(pos, it.Pos)
		}
	}
	return pos + 1
}

func (a *applier) deleteItem(it *Item) {
	it.Deleted, it.Updated, it.Rev, it.By = a.now, a.now, a.rev, a.by
}

// validURL accepts absolute http(s) URLs only.
func validURL(s string) bool {
	if len(s) > maxURL {
		return false
	}
	u, err := url.Parse(s)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != ""
}

func setString(dst *string, v *string, limit int) {
	if v == nil {
		return
	}
	s := strings.TrimSpace(*v)
	if utf8.RuneCountInString(s) > limit {
		s = string([]rune(s)[:limit])
	}
	*dst = s
}

// setFavicon accepts http(s) URLs and small data:image URLs; anything else clears the favicon.
func setFavicon(dst *string, v *string) {
	if v == nil {
		return
	}
	s := *v
	if len(s) > maxFavicon || !(validURL(s) || strings.HasPrefix(s, "data:image/")) {
		s = ""
	}
	*dst = s
}
