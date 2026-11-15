// Package feed downloads and parses RSS 2.0, RSS 1.0 (RDF) and Atom feeds.
package feed

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/net/html"
	"golang.org/x/net/html/charset"

	"github.com/forrest79/bookmarks/internal/fetch"
)

// MaxSize limits a feed document.
const MaxSize = 10 << 20

// MaxSummary limits an entry's summary (runes).
const MaxSummary = 500

// Feed is a parsed feed.
type Feed struct {
	Title   string
	Site    string // the feed's web page
	Entries []Entry
}

// Entry is one item of a feed.
type Entry struct {
	Key       string // guid / Atom id, or the link
	URL       string
	Title     string
	Summary   string // plain text
	Published int64  // unix ms; 0 = unknown
}

// Fetch downloads and parses a feed.
func Fetch(ctx context.Context, c *http.Client, feedURL string) (*Feed, error) {
	res, err := fetch.Get(ctx, c, feedURL, MaxSize)
	if err != nil {
		return nil, err
	}
	return Parse(res.Body, res.URL)
}

// The elements of all three formats, matched by local name (namespaces differ between versions).
type document struct {
	XMLName xml.Name
	Title   string `xml:"title"`
	Links   []link `xml:"link"`
	Channel *struct {
		Title string  `xml:"title"`
		Links []link  `xml:"link"`
		Items []entry `xml:"item"`
	} `xml:"channel"`
	Items   []entry `xml:"item"`  // RSS 1.0: items are siblings of the channel
	Entries []entry `xml:"entry"` // Atom
}

type link struct {
	Href string `xml:"href,attr"`
	Rel  string `xml:"rel,attr"`
	Text string `xml:",chardata"`
}

type entry struct {
	Title       string `xml:"title"`
	Links       []link `xml:"link"`
	GUID        string `xml:"guid"`
	ID          string `xml:"id"`
	About       string `xml:"about,attr"` // RSS 1.0 rdf:about
	Description string `xml:"description"`
	Summary     string `xml:"summary"`
	Content     string `xml:"content"`
	Encoded     string `xml:"encoded"` // content:encoded
	PubDate     string `xml:"pubDate"`
	Published   string `xml:"published"`
	Updated     string `xml:"updated"`
	Date        string `xml:"date"` // dc:date
}

// Parse parses a feed document located at base (relative links are resolved against it).
func Parse(body []byte, base *url.URL) (*Feed, error) {
	dec := xml.NewDecoder(bytes.NewReader(body))
	dec.CharsetReader = charset.NewReaderLabel
	dec.Strict = false
	dec.Entity = xml.HTMLEntity
	var doc document
	if err := dec.Decode(&doc); err != nil {
		return nil, fmt.Errorf("feed: %w", err)
	}
	f := &Feed{}
	var items []entry
	switch strings.ToLower(doc.XMLName.Local) {
	case "rss":
		if doc.Channel == nil {
			return nil, errors.New("feed: RSS without a channel")
		}
		f.Title, f.Site = doc.Channel.Title, siteLink(doc.Channel.Links)
		items = doc.Channel.Items
	case "rdf":
		if doc.Channel != nil {
			f.Title, f.Site = doc.Channel.Title, siteLink(doc.Channel.Links)
		}
		items = doc.Items
	case "feed":
		f.Title, f.Site = doc.Title, siteLink(doc.Links)
		items = doc.Entries
	default:
		return nil, fmt.Errorf("feed: not a feed (<%s>)", doc.XMLName.Local)
	}
	f.Title = strings.TrimSpace(f.Title)
	f.Site = resolve(base, f.Site)
	for _, it := range items {
		e := Entry{
			URL:       resolve(base, siteLink(it.Links)),
			Title:     PlainText(it.Title, 1000),
			Summary:   PlainText(first(it.Description, it.Summary, it.Content, it.Encoded), MaxSummary),
			Published: parseTime(first(it.PubDate, it.Published, it.Date, it.Updated)),
		}
		if e.URL == "" {
			if guid := resolve(base, it.GUID); guid != "" {
				e.URL = guid // RSS guids are often permalinks
			} else {
				continue
			}
		}
		e.Key = first(strings.TrimSpace(it.GUID), strings.TrimSpace(it.ID), strings.TrimSpace(it.About), e.URL)
		if e.Title == "" {
			e.Title = e.URL
		}
		f.Entries = append(f.Entries, e)
	}
	return f, nil
}

// siteLink returns the alternate (or first) link: Atom href attributes, or RSS element text.
func siteLink(links []link) string {
	var found string
	for _, l := range links {
		href := strings.TrimSpace(l.Href)
		if href == "" {
			href = strings.TrimSpace(l.Text)
		}
		if href == "" {
			continue
		}
		if l.Rel == "" || l.Rel == "alternate" {
			return href
		}
		if found == "" && l.Rel != "self" && l.Rel != "hub" && l.Rel != "enclosure" {
			found = href
		}
	}
	return found
}

// resolve makes a link absolute; only http(s) links are kept.
func resolve(base *url.URL, ref string) string {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return ""
	}
	u, err := base.Parse(ref)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return ""
	}
	return u.String()
}

func first(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

var timeLayouts = []string{
	time.RFC1123Z, time.RFC1123, time.RFC3339, time.RFC3339Nano,
	"Mon, 2 Jan 2006 15:04:05 -0700", "Mon, 2 Jan 2006 15:04:05 MST", "2 Jan 2006 15:04:05 -0700",
	"Mon, 02 Jan 2006 15:04 -0700", "Mon, 2 Jan 2006 15:04:05", "2006-01-02T15:04:05", "2006-01-02 15:04:05", "2006-01-02",
}

func parseTime(s string) int64 {
	s = strings.TrimSpace(s)
	for _, layout := range timeLayouts {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UnixMilli()
		}
	}
	return 0
}

// PlainText returns the text of an HTML fragment with collapsed whitespace, at most limit runes.
func PlainText(fragment string, limit int) string {
	var b strings.Builder
	z := html.NewTokenizer(strings.NewReader(fragment))
	skip := 0 // inside <script> or <style>
	for {
		tt := z.Next()
		if tt == html.ErrorToken {
			break // io.EOF, or broken markup: keep what was read
		}
		name, _ := z.TagName()
		switch tt {
		case html.StartTagToken:
			if string(name) == "script" || string(name) == "style" {
				skip++
			}
			b.WriteByte(' ')
		case html.EndTagToken:
			if (string(name) == "script" || string(name) == "style") && skip > 0 {
				skip--
			}
			b.WriteByte(' ')
		case html.TextToken:
			if skip == 0 {
				b.Write(z.Text())
			}
		}
	}
	text := strings.Join(strings.Fields(b.String()), " ")
	if utf8.RuneCountInString(text) > limit {
		text = strings.TrimSpace(string([]rune(text)[:limit-1])) + "…"
	}
	return text
}
