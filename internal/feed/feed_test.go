package feed

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/forrest79/capsa/internal/fetch"
)

var base, _ = url.Parse("https://blog.example.com/feed/rss.xml")

func parse(t *testing.T, doc string) *Feed {
	t.Helper()
	f, err := Parse([]byte(doc), base)
	if err != nil {
		t.Fatal(err)
	}
	return f
}

func TestRSS2(t *testing.T) {
	f := parse(t, `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel>
	<title> My blog </title>
	<atom:link rel="self" href="https://blog.example.com/feed/rss.xml"/>
	<link>https://blog.example.com/</link>
	<item>
		<title>First &amp; best</title>
		<link>/posts/1</link>
		<guid isPermaLink="false">post-1</guid>
		<pubDate>Tue, 10 Nov 2026 08:30:00 +0100</pubDate>
		<description><![CDATA[<p>Hello <b>world</b>&nbsp;!</p><script>x()</script>]]></description>
	</item>
	<item>
		<title>Only content</title>
		<link>https://blog.example.com/posts/2</link>
		<dc:date>2026-11-11T10:00:00Z</dc:date>
		<content:encoded>&lt;p&gt;Encoded&lt;/p&gt;</content:encoded>
	</item>
	<item><title>Permalink guid</title><guid>https://blog.example.com/posts/3</guid></item>
	<item><title>No link</title><description>skipped</description></item>
	<item><title>Bad link</title><link>javascript:alert(1)</link></item>
	<item><link>https://blog.example.com/posts/4</link></item>
</channel>
</rss>`)
	if f.Title != "My blog" || f.Site != "https://blog.example.com/" {
		t.Errorf("feed = %q %q", f.Title, f.Site)
	}
	want := []Entry{
		{Key: "post-1", URL: "https://blog.example.com/posts/1", Title: "First & best", Summary: "Hello world !",
			Published: time.Date(2026, 11, 10, 7, 30, 0, 0, time.UTC).UnixMilli()},
		{Key: "https://blog.example.com/posts/2", URL: "https://blog.example.com/posts/2", Title: "Only content", Summary: "Encoded",
			Published: time.Date(2026, 11, 11, 10, 0, 0, 0, time.UTC).UnixMilli()},
		{Key: "https://blog.example.com/posts/3", URL: "https://blog.example.com/posts/3", Title: "Permalink guid"},
		{Key: "https://blog.example.com/posts/4", URL: "https://blog.example.com/posts/4", Title: "https://blog.example.com/posts/4"},
	}
	if len(f.Entries) != len(want) {
		t.Fatalf("entries = %+v", f.Entries)
	}
	for i := range want {
		if f.Entries[i] != want[i] {
			t.Errorf("entry %d = %+v, want %+v", i, f.Entries[i], want[i])
		}
	}
}

func TestAtom(t *testing.T) {
	f := parse(t, `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
	<title type="text">Atom site</title>
	<link rel="self" href="/feed.atom"/>
	<link rel="alternate" type="text/html" href="https://atom.example.com/"/>
	<entry>
		<title type="html">A &lt;em&gt;post&lt;/em&gt;</title>
		<link rel="replies" href="https://atom.example.com/1#comments"/>
		<link href="https://atom.example.com/1"/>
		<id>tag:atom.example.com,2026:1</id>
		<published>2026-11-12T09:00:00+01:00</published>
		<updated>2026-11-13T09:00:00+01:00</updated>
		<summary>Short</summary>
		<content type="html">&lt;p&gt;Long&lt;/p&gt;</content>
	</entry>
	<entry>
		<title>Updated only</title>
		<link rel="related" href="https://other.example.com/x"/>
		<id>tag:2</id>
		<updated>2026-11-13T09:00:00Z</updated>
	</entry>
</feed>`)
	if f.Title != "Atom site" || f.Site != "https://atom.example.com/" || len(f.Entries) != 2 {
		t.Fatalf("feed = %+v", f)
	}
	e := f.Entries[0]
	if e.Key != "tag:atom.example.com,2026:1" || e.URL != "https://atom.example.com/1" || e.Title != "A post" || e.Summary != "Short" ||
		e.Published != time.Date(2026, 11, 12, 8, 0, 0, 0, time.UTC).UnixMilli() {
		t.Errorf("entry = %+v", e)
	}
	if e := f.Entries[1]; e.URL != "https://other.example.com/x" || e.Published != time.Date(2026, 11, 13, 9, 0, 0, 0, time.UTC).UnixMilli() {
		t.Errorf("entry = %+v", e)
	}
}

func TestImages(t *testing.T) {
	f := parse(t, `<?xml version="1.0"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:content="http://purl.org/rss/1.0/modules/content/"
	xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
<channel><title>Images</title>
	<item><link>https://x.example/thumb</link>
		<media:content url="https://cdn.example/video.mp4" type="video/mp4"/>
		<media:thumbnail url="/t.jpg"/></item>
	<item><link>https://x.example/content</link>
		<media:content url="https://cdn.example/clip.mp4"/>
		<media:content url="https://cdn.example/big" medium="image"/></item>
	<item><link>https://x.example/group</link>
		<media:group><media:content url="https://cdn.example/g.webp?w=600"/></media:group></item>
	<item><link>https://x.example/enclosure</link>
		<enclosure url="https://cdn.example/audio.mp3" type="audio/mpeg"/>
		<enclosure url="https://cdn.example/e.png" type="image/png"/></item>
	<item><link>https://x.example/itunes</link><itunes:image href="https://cdn.example/cover.jpg"/></item>
	<item><link>https://x.example/posts/html</link>
		<description><![CDATA[<img src="https://track.example/p.gif" width="1" height="1"><img src="data:image/png;base64,x"><p><img src="img/a.jpg" alt=""></p>]]></description></item>
	<item><link>https://x.example/encoded</link><description>&lt;img src="https://cdn.example/d.jpg"&gt;</description>
		<content:encoded><![CDATA[<img src="https://cdn.example/c.jpg">]]></content:encoded></item>
	<item><link>https://x.example/none</link><description>No image &lt;img src="javascript:x"&gt;</description></item>
</channel></rss>`)
	want := []string{
		"https://blog.example.com/t.jpg",
		"https://cdn.example/big",
		"https://cdn.example/g.webp?w=600",
		"https://cdn.example/e.png",
		"https://cdn.example/cover.jpg",
		"https://x.example/posts/img/a.jpg",
		"https://cdn.example/c.jpg",
		"",
	}
	if len(f.Entries) != len(want) {
		t.Fatalf("entries = %+v", f.Entries)
	}
	for i, w := range want {
		if f.Entries[i].Image != w {
			t.Errorf("%s: image = %q, want %q", f.Entries[i].URL, f.Entries[i].Image, w)
		}
	}

	atom := parse(t, `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
	<entry><id>1</id><link href="https://a.example/1"/><link rel="enclosure" type="image/jpeg" href="https://cdn.example/a.jpg"/>
		<content type="html">&lt;p&gt;Text&lt;/p&gt;</content></entry>
	<entry><id>2</id><link href="https://a.example/2"/><content type="html">&lt;img src="/i.png"&gt;</content>
		<media:content url="https://cdn.example/v.mp4" medium="video"/></entry>
</feed>`)
	if e := atom.Entries[0]; e.Image != "https://cdn.example/a.jpg" || e.Summary != "Text" {
		t.Errorf("atom entry 1 = %+v", e)
	}
	if e := atom.Entries[1]; e.Image != "https://a.example/i.png" {
		t.Errorf("atom entry 2 = %+v", e)
	}
}

func TestRSS1(t *testing.T) {
	f := parse(t, `<?xml version="1.0" encoding="ISO-8859-2"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/">
	<channel rdf:about="https://rdf.example.com/"><title>RDF `+"\xb9t\xec"+`</title><link>https://rdf.example.com/</link></channel>
	<item rdf:about="https://rdf.example.com/a"><title>A</title><link>https://rdf.example.com/a</link></item>
</rdf:RDF>`)
	if f.Title != "RDF ště" || f.Site != "https://rdf.example.com/" || len(f.Entries) != 1 || f.Entries[0].Key != "https://rdf.example.com/a" {
		t.Errorf("feed = %+v", f)
	}
}

func TestParseErrors(t *testing.T) {
	for name, doc := range map[string]string{
		"not xml":    "hello",
		"html":       "<html><body>x</body></html>",
		"no channel": `<rss version="2.0"></rss>`,
		"broken":     `<rss><channel><title>x`,
	} {
		if _, err := Parse([]byte(doc), base); err == nil {
			t.Errorf("%s: no error", name)
		}
	}
	// RSS 1.0 without a channel is still readable
	if f, err := Parse([]byte(`<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"></rdf:RDF>`), base); err != nil || len(f.Entries) != 0 {
		t.Errorf("empty RDF: %v %v", f, err)
	}
}

func TestPlainText(t *testing.T) {
	for in, want := range map[string]string{
		"plain":            "plain",
		"<p>a</p><p>b</p>": "a b",
		"  a \n\t b ":      "a b",
		"<style>p{}</style>text<script>x</script>": "text",
		"<b>broken":               "broken",
		strings.Repeat("ab ", 10): "ab ab ab…",
	} {
		if got := PlainText(in, 9); got != want {
			t.Errorf("PlainText(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestParseTime(t *testing.T) {
	for in, want := range map[string]time.Time{
		"Mon, 02 Jan 2006 15:04:05 GMT": time.Date(2006, 1, 2, 15, 4, 5, 0, time.UTC),
		"2 Jan 2006 15:04:05 +0000":     time.Date(2006, 1, 2, 15, 4, 5, 0, time.UTC),
		"2006-01-02":                    time.Date(2006, 1, 2, 0, 0, 0, 0, time.UTC),
		"2006-01-02T15:04:05.123Z":      time.Date(2006, 1, 2, 15, 4, 5, 123e6, time.UTC),
	} {
		if got := parseTime(in); got != want.UnixMilli() {
			t.Errorf("parseTime(%q) = %d, want %d", in, got, want.UnixMilli())
		}
	}
	if parseTime("yesterday") != 0 {
		t.Error("unparseable time")
	}
}

func TestFetch(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/rss" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/rss+xml")
		w.Write([]byte(`<rss version="2.0"><channel><title>T</title><item><title>I</title><link>/i</link></item></channel></rss>`))
	}))
	defer srv.Close()
	c := fetch.NewClient(true, 5*time.Second)
	f, err := Fetch(context.Background(), c, srv.URL+"/rss")
	if err != nil || f.Title != "T" || f.Entries[0].URL != srv.URL+"/i" {
		t.Errorf("Fetch = %+v, %v", f, err)
	}
	if _, err := Fetch(context.Background(), c, srv.URL+"/missing"); err == nil {
		t.Error("404 accepted")
	}
}
