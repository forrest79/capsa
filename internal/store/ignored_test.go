package store

import (
	"testing"
	"time"
)

func TestHostOf(t *testing.T) {
	for in, want := range map[string]string{
		"https://Mail.Google.com/mail/u/0/#inbox": "mail.google.com",
		"http://a.cz:8080/x":                      "a.cz",
		"%zz":                                     "",
	} {
		if got := hostOf(in); got != want {
			t.Errorf("hostOf(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestIgnoredSites(t *testing.T) {
	dir := t.TempDir()
	s, c := open(t, dir)
	apply(t, s,
		Op{Op: "tab.put", ID: "mail", URL: ptr("https://mail.google.com/mail/u/0/")},
		Op{Op: "tab.put", ID: "mail2", URL: ptr("https://MAIL.google.com/other")},
		Op{Op: "tab.put", ID: "docs", URL: ptr("https://docs.google.com/")},
		Op{Op: "tab.put", ID: "a", URL: ptr("https://a.cz/")},
	)

	// ignoring closes every open tab of the site (the host only, case-insensitive)
	rev := apply(t, s, Op{Op: "site.ignore", ID: "ig", URL: ptr("https://mail.google.com/mail/u/0/#inbox")})
	ig := s.ignored["ig"]
	if ig == nil || ig.Host != "mail.google.com" || ig.Rev != rev || ig.By != "dev1" || ig.Created == 0 {
		t.Fatalf("ignored = %+v", ig)
	}
	if s.tabs["mail"].Closed == 0 || s.tabs["mail2"].Closed == 0 || s.tabs["mail"].Rev != rev || s.tabs["docs"].Closed != 0 {
		t.Errorf("tabs = %+v %+v %+v", s.tabs["mail"], s.tabs["mail2"], s.tabs["docs"])
	}
	if ch := s.Changes(rev - 1); len(ch.Ignored) != 1 || len(ch.Tabs) != 2 {
		t.Errorf("changes = %+v", ch)
	}

	// ignoring it again (another device, another id) adds nothing
	if r := apply(t, s, Op{Op: "site.ignore", ID: "ig2", URL: ptr("https://mail.google.com/")}); r != rev || s.ignored["ig2"] != nil {
		t.Errorf("second ignore: rev %d, %+v", r, s.ignored["ig2"])
	}

	// no new tab on the site; a tab navigating there leaves the session with its last page; a closed one is not restored
	_, skipped, _ := s.Apply("dev1", []Op{
		{Op: "tab.put", ID: "new", URL: ptr("https://mail.google.com/")},
		{Op: "site.ignore", ID: "bad", URL: ptr("chrome://newtab")},
		{Op: "site.ignore", ID: "ig", URL: ptr("https://other.cz/")}, // the id is taken
		{Op: "site.unignore", ID: "missing"},
	})
	if skipped != 4 || s.tabs["new"] != nil {
		t.Errorf("skipped %d, new = %+v", skipped, s.tabs["new"])
	}
	apply(t, s,
		Op{Op: "tab.put", ID: "a", URL: ptr("https://mail.google.com/x"), Title: ptr("Mail")},
		Op{Op: "tab.restore", ID: "mail"},
	)
	if a := s.tabs["a"]; a.Closed == 0 || a.URL != "https://a.cz/" || a.Title != "" {
		t.Errorf("a = %+v", a)
	}
	if s.tabs["mail"].Closed == 0 {
		t.Error("a tab of an ignored site must not be restored")
	}

	// unignoring: the site's tabs are synchronized again
	rev = apply(t, s, Op{Op: "site.unignore", ID: "ig"})
	if ig.Deleted == 0 || ig.Rev != rev {
		t.Errorf("ignored = %+v", ig)
	}
	if r := apply(t, s, Op{Op: "site.unignore", ID: "ig"}); r != rev {
		t.Errorf("unignoring twice changed the revision: %d", r)
	}
	apply(t, s, Op{Op: "tab.put", ID: "new", URL: ptr("https://mail.google.com/")}, Op{Op: "tab.restore", ID: "mail"})
	if s.tabs["new"] == nil || s.tabs["mail"].Closed != 0 {
		t.Errorf("new = %+v, mail = %+v", s.tabs["new"], s.tabs["mail"])
	}

	// kept in state.json; the tombstone is purged
	s2, c2 := open(t, dir)
	if s2.ignored["ig"] == nil || s2.ignored["ig"].Deleted == 0 {
		t.Fatalf("reloaded = %+v", s2.ignored)
	}
	c2.t = c.t.Add(31 * 24 * time.Hour)
	apply(t, s2, Op{Op: "tab.put", ID: "docs", Title: ptr("Docs")})
	if len(s2.ignored) != 0 {
		t.Errorf("not purged: %+v", s2.ignored)
	}
}
