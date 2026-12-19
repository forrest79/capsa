package store

import (
	"testing"
	"time"
)

func TestDials(t *testing.T) {
	dir := t.TempDir()
	s, c := open(t, dir)
	rev := apply(t, s,
		Op{Op: "dial.put", ID: "a", URL: ptr("https://a.cz/"), Title: ptr(" A "), Icon: ptr("https://a.cz/icon.png")},
		Op{Op: "dial.put", ID: "b", URL: ptr("https://b.cz/")},
	)
	a, b := s.dials["a"], s.dials["b"]
	if a.URL != "https://a.cz/" || a.Title != "A" || a.Icon != "https://a.cz/icon.png" || a.Pos != 0 || a.Rev != rev || a.By != "dev1" || a.Created == 0 {
		t.Fatalf("dial a = %+v", a)
	}
	if b.Pos != 1 || b.Title != "" || b.Icon != "" {
		t.Errorf("dial b = %+v", b)
	}
	if ch := s.Changes(rev - 1); len(ch.Dials) != 2 {
		t.Errorf("changes = %+v", ch.Dials)
	}

	// fields not sent stay; an icon that is not an image URL is cleared
	apply(t, s, Op{Op: "dial.put", ID: "a", Pos: ptr(1.5), Icon: ptr("javascript:alert(1)")})
	if a.URL != "https://a.cz/" || a.Title != "A" || a.Icon != "" || a.Pos != 1.5 {
		t.Errorf("updated dial = %+v", a)
	}
	apply(t, s, Op{Op: "dial.put", ID: "a", Icon: ptr("data:image/png;base64,AAAA")})
	if a.Icon != "data:image/png;base64,AAAA" {
		t.Errorf("data icon = %q", a.Icon)
	}

	// invalid: no URL for a new tile, a bad URL, an unknown tile
	_, skipped, _ := s.Apply("dev1", []Op{
		{Op: "dial.put", ID: "c"},
		{Op: "dial.put", ID: "c", URL: ptr("file:///etc/passwd")},
		{Op: "dial.put", ID: "a", URL: ptr("ftp://a.cz/")},
		{Op: "dial.delete", ID: "missing"},
	})
	if skipped != 4 || s.dials["c"] != nil || a.URL != "https://a.cz/" {
		t.Errorf("skipped %d, dials = %+v", skipped, s.dials)
	}

	// deleted: no more changes; deleting again changes nothing
	rev = apply(t, s, Op{Op: "dial.delete", ID: "b"})
	if b.Deleted == 0 || b.Rev != rev {
		t.Errorf("deleted dial = %+v", b)
	}
	if r := apply(t, s, Op{Op: "dial.delete", ID: "b"}); r != rev {
		t.Errorf("second delete: rev %d → %d", rev, r)
	}
	if _, skipped, _ := s.Apply("dev1", []Op{{Op: "dial.put", ID: "b", Title: ptr("Back")}}); skipped != 1 || b.Title != "" {
		t.Errorf("put on a deleted dial: skipped %d, %+v", skipped, b)
	}
	// a new tile goes after the live ones
	apply(t, s, Op{Op: "dial.put", ID: "c", URL: ptr("https://c.cz/")})
	if s.dials["c"].Pos != 2.5 {
		t.Errorf("new dial pos = %v", s.dials["c"].Pos)
	}

	// persisted; the deleted one is purged after the retention period
	s2, c2 := open(t, dir)
	if s2.dials["a"] == nil || s2.dials["a"].Icon != a.Icon || s2.dials["b"].Deleted == 0 {
		t.Fatalf("reloaded dials = %+v", s2.dials)
	}
	c2.t = c.t.Add(31 * 24 * time.Hour)
	apply(t, s2, Op{Op: "dial.put", ID: "a", Title: ptr("A2")})
	if s2.dials["b"] != nil || s2.dials["a"] == nil {
		t.Errorf("purge: %+v", s2.dials)
	}
}
