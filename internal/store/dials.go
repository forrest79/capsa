package store

import "cmp"

// Dial is a tile of the speed dial on the desktop extension's new tab page: a page with an optional icon URL
// (empty = the page's favicon).
type Dial struct {
	ID      string  `json:"id"`
	URL     string  `json:"url"`
	Title   string  `json:"title"`
	Icon    string  `json:"icon"`
	Pos     float64 `json:"pos"`
	Deleted int64   `json:"deleted"`
	Created int64   `json:"created"`
	Updated int64   `json:"updated"`
	Rev     int64   `json:"rev"`
	By      string  `json:"by"`
}

// putDial (dial.put {id, url, title, icon, pos}) creates or updates a tile; a deleted one is not changed.
func (a *applier) putDial(op Op) bool {
	d := a.s.dials[op.ID]
	if d != nil && d.Deleted != 0 || d == nil && op.URL == nil || op.URL != nil && !validURL(*op.URL) {
		return false
	}
	if d == nil {
		d = &Dial{ID: op.ID, Created: a.now, Pos: nextPos(a.s.dials, func(d *Dial) (float64, bool) { return d.Pos, d.Deleted == 0 })}
		a.s.dials[op.ID] = d
	}
	if op.URL != nil {
		d.URL = *op.URL
	}
	setString(&d.Title, op.Title, maxTitle)
	setFavicon(&d.Icon, op.Icon)
	if op.Pos != nil {
		d.Pos = *op.Pos
	}
	d.Updated, d.Rev, d.By = a.now, a.rev, a.by
	a.changed = true
	return true
}

// deleteDial (dial.delete {id}) removes a tile.
func (a *applier) deleteDial(op Op) bool {
	d := a.s.dials[op.ID]
	if d == nil {
		return false
	}
	if d.Deleted == 0 {
		d.Deleted, d.Updated, d.Rev, d.By = a.now, a.now, a.rev, a.by
		a.changed = true
	}
	return true
}

func (a *applier) importDial(d Dial, offset float64) bool {
	old := a.s.dials[d.ID]
	if !idPattern.MatchString(d.ID) || !validURL(d.URL) || old != nil && old.Deleted == 0 {
		return false
	}
	nd := &Dial{ID: d.ID, URL: d.URL, Pos: offset + d.Pos, Created: cmp.Or(d.Created, a.now), Updated: a.now, Rev: a.rev, By: a.by}
	setString(&nd.Title, &d.Title, maxTitle)
	setFavicon(&nd.Icon, &d.Icon)
	a.s.dials[d.ID] = nd
	return true
}
