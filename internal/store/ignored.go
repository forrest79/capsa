package store

import (
	"net/url"
	"strings"
)

// Ignored is a site (a host name) whose tabs are never synchronized: desktops do not send them, the server refuses
// new tabs on it and closes the tabs that navigate there.
type Ignored struct {
	ID      string `json:"id"`
	Host    string `json:"host"`
	Deleted int64  `json:"deleted"`
	Created int64  `json:"created"`
	Updated int64  `json:"updated"`
	Rev     int64  `json:"rev"`
	By      string `json:"by"`
}

// hostOf returns the lower-case host name of a URL ("" when it has none).
func hostOf(s string) string {
	u, err := url.Parse(s)
	if err != nil {
		return ""
	}
	return strings.ToLower(u.Hostname())
}

// ignoredURL reports whether a URL is on an ignored site.
func (s *Store) ignoredURL(u string) bool {
	host := hostOf(u)
	for _, ig := range s.ignored {
		if ig.Deleted == 0 && ig.Host == host {
			return true
		}
	}
	return false
}

// ignoreSite (site.ignore {id, url}) ignores the URL's site and closes its open tabs; a site already ignored is
// left as it is.
func (a *applier) ignoreSite(op Op) bool {
	if op.URL == nil || !validURL(*op.URL) {
		return false
	}
	if !a.s.ignoredURL(*op.URL) {
		if a.s.ignored[op.ID] != nil {
			return false
		}
		a.s.ignored[op.ID] = &Ignored{ID: op.ID, Host: hostOf(*op.URL), Created: a.now, Updated: a.now, Rev: a.rev, By: a.by}
		a.changed = true
	}
	for _, t := range a.s.tabs {
		if t.Closed == 0 && a.s.ignoredURL(t.URL) {
			t.Closed = a.now
			a.touchTab(t)
		}
	}
	return true
}

// unignoreSite (site.unignore {id}) synchronizes the site's tabs again.
func (a *applier) unignoreSite(op Op) bool {
	ig := a.s.ignored[op.ID]
	if ig == nil {
		return false
	}
	if ig.Deleted == 0 {
		ig.Deleted, ig.Updated, ig.Rev, ig.By = a.now, a.now, a.rev, a.by
		a.changed = true
	}
	return true
}
