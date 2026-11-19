package store

import (
	"crypto/rand"
	"slices"
	"strings"
)

// Feed is an RSS/Atom source.
type Feed struct {
	ID      string  `json:"id"`
	URL     string  `json:"url"`
	Name    string  `json:"name"`  // set by the user; "" = Title
	Title   string  `json:"title"` // from the feed document
	Site    string  `json:"site"`  // the feed's web page
	Pos     float64 `json:"pos"`
	Fetched int64   `json:"fetched"` // last fetch attempt
	Error   string  `json:"error"`   // of the last fetch
	Deleted int64   `json:"deleted"`
	Created int64   `json:"created"`
	Updated int64   `json:"updated"`
	Rev     int64   `json:"rev"`
	By      string  `json:"by"`
}

// Entry is a link from a feed, created by the server when the feed is fetched.
type Entry struct {
	ID        string `json:"id"`
	Feed      string `json:"feed"`
	Key       string `json:"guid"` // guid / Atom id / link: unique within the feed
	URL       string `json:"url"`
	Title     string `json:"title"`
	Summary   string `json:"summary"`
	Image     string `json:"image"`     // preview image URL; "" = none
	Published int64  `json:"published"` // 0 = unknown
	State     string `json:"state"`     // EntryNew, EntryAdded or EntryDismissed
	Created   int64  `json:"created"`
	Updated   int64  `json:"updated"`
	Rev       int64  `json:"rev"`
	By        string `json:"by"`
}

// Entry states.
const (
	EntryNew       = "new"
	EntryAdded     = "added"
	EntryDismissed = "dismissed"
)

const (
	maxSummary      = 500
	maxError        = 500
	maxFetchEntries = 200 // new entries taken from one fetch of a feed
)

func validEntryState(s string) bool {
	return s == EntryNew || s == EntryAdded || s == EntryDismissed
}

func (a *applier) putFeed(op Op) bool {
	f := a.s.feeds[op.ID]
	if f == nil {
		if op.URL == nil || !validURL(*op.URL) {
			return false
		}
		pos := -1.0
		for _, other := range a.s.feeds {
			pos = max(pos, other.Pos)
		}
		f = &Feed{ID: op.ID, Created: a.now, Pos: pos + 1}
		a.s.feeds[op.ID] = f
	} else if f.Deleted != 0 {
		return false
	}
	if op.URL != nil {
		if !validURL(*op.URL) {
			return false
		}
		f.URL = *op.URL
	}
	setString(&f.Name, op.Name, maxName)
	if op.Pos != nil {
		f.Pos = *op.Pos
	}
	f.Updated, f.Rev, f.By = a.now, a.rev, a.by
	a.changed = true
	return true
}

// FeedSource is a feed to fetch.
type FeedSource struct {
	ID  string
	URL string
}

// FeedsToFetch returns the feeds with the given ids (all when ids is empty), deleted ones left out.
func (s *Store) FeedsToFetch(ids []string) []FeedSource {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []FeedSource{}
	for _, f := range sorted(s.feeds, func(f *Feed) string { return f.ID }) {
		if f.Deleted == 0 && (len(ids) == 0 || slices.Contains(ids, f.ID)) {
			out = append(out, FeedSource{ID: f.ID, URL: f.URL})
		}
	}
	return out
}

// FetchedEntry is an entry of a fetched feed document.
type FetchedEntry struct {
	Key       string
	URL       string
	Title     string
	Summary   string
	Image     string
	Published int64
}

// FetchResult is the outcome of fetching one feed: its document, or an error.
type FetchResult struct {
	Feed    string // id
	URL     string // the URL that was fetched
	Title   string
	Site    string
	Entries []FetchedEntry
	Err     error
}

// FeedsFetched records fetched feeds in one revision: new entries are added (state "new"), known entries
// without a preview image get one, the feeds' title, site, fetch time and error are updated. Results for feeds deleted (or moved to another URL) meanwhile are ignored.
// It returns the revision and the number of new entries.
func (s *Store) FeedsFetched(results []FetchResult) (rev int64, added int, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	a := applier{s: s, rev: s.rev + 1, now: s.nowMs(), by: ServerDevice}
	known := map[string]*Entry{} // feed id + key
	for _, e := range s.entries {
		known[e.Feed+"\n"+e.Key] = e
	}
	for _, r := range results {
		f := s.feeds[r.Feed]
		if f == nil || f.Deleted != 0 || f.URL != r.URL {
			continue
		}
		f.Fetched, f.Updated, f.Rev, f.By = a.now, a.now, a.rev, a.by
		a.changed = true
		if r.Err != nil {
			setString(&f.Error, ptrTo(r.Err.Error()), maxError)
			continue
		}
		f.Error = ""
		setString(&f.Title, &r.Title, maxName)
		if validURL(r.Site) {
			f.Site = r.Site
		}
		keys := make([]string, 0, len(r.Entries))
		taken := 0
		for _, fe := range r.Entries {
			key := truncate(strings.TrimSpace(fe.Key), maxURL)
			if key == "" || !validURL(fe.URL) || slices.Contains(keys, key) {
				continue
			}
			keys = append(keys, key)
			image := ""
			if validURL(fe.Image) {
				image = fe.Image
			}
			if e := known[f.ID+"\n"+key]; e != nil {
				if e.Image == "" && image != "" { // entries from before images were kept
					e.Image, e.Updated, e.Rev, e.By = image, a.now, a.rev, a.by
				}
				continue
			}
			if taken >= maxFetchEntries {
				continue
			}
			e := &Entry{ID: rand.Text()[:16], Feed: f.ID, Key: key, URL: fe.URL, Image: image, Published: fe.Published, State: EntryNew,
				Created: a.now, Updated: a.now, Rev: a.rev, By: a.by}
			setString(&e.Title, &fe.Title, maxTitle)
			setString(&e.Summary, &fe.Summary, maxSummary)
			s.entries[e.ID] = e
			known[f.ID+"\n"+key] = e
			taken++
		}
		s.feedKeys[f.ID] = keys
		added += taken
	}
	if !a.changed {
		return s.rev, 0, nil
	}
	s.rev = a.rev
	if err := s.journalLocked(s.rev); err != nil {
		return 0, 0, err
	}
	if err := s.saveLocked(); err != nil {
		return 0, 0, err
	}
	s.notify(s.rev)
	return s.rev, added, nil
}

func ptrTo(s string) *string { return &s }

func truncate(s string, limit int) string {
	if len(s) > limit {
		return s[:limit]
	}
	return s
}
