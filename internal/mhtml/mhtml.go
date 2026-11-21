// Package mhtml converts an MHTML page capture (Chrome's chrome.pageCapture.saveAsMHTML) into one
// self-contained, script-free HTML document: all resources are inlined as data: URIs.
package mhtml

import (
	"bytes"
	"cmp"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/mail"
	"slices"
	"strings"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

// ErrTooLarge is returned when the converted document exceeds the limit.
var ErrTooLarge = errors.New("snapshot too large")

type part struct {
	contentType string
	location    string // Content-Location
	cid         string // Content-ID without <>
	body        []byte
}

// Convert reads an MHTML document and returns the HTML; the result is limited to limit bytes.
func Convert(r io.Reader, limit int64) ([]byte, error) {
	msg, err := mail.ReadMessage(r)
	if err != nil {
		return nil, fmt.Errorf("mhtml: %w", err)
	}
	mediaType, params, err := mime.ParseMediaType(msg.Header.Get("Content-Type"))
	if err != nil || !strings.HasPrefix(mediaType, "multipart/") || params["boundary"] == "" {
		return nil, errors.New("mhtml: not a multipart document")
	}
	parts, err := readParts(multipart.NewReader(msg.Body, params["boundary"]), limit)
	if err != nil {
		return nil, err
	}
	main := mainPart(parts, msg.Header.Get("Snapshot-Content-Location"))
	if main == nil {
		return nil, errors.New("mhtml: no HTML part")
	}

	// Inline in dependency order: plain resources, then stylesheets (twice, for @import), then frames.
	refs := map[string]string{}
	add := func(p *part, body []byte) {
		uri := dataURI(p.contentType, body)
		if p.location != "" {
			refs[p.location] = uri
		}
		if p.cid != "" {
			refs["cid:"+p.cid] = uri
		}
	}
	for _, p := range parts {
		if !isCSS(p) && !isHTML(p) {
			add(p, p.body)
		}
	}
	for range 2 {
		replace := replacer(refs)
		for _, p := range parts {
			if isCSS(p) {
				add(p, []byte(replace.Replace(string(p.body))))
			}
		}
	}
	replace := replacer(refs)
	for _, p := range parts {
		if isHTML(p) && p != main {
			frame, err := sanitize(string(p.body), false, replace)
			if err != nil {
				return nil, err
			}
			add(p, frame)
		}
	}
	out, err := sanitize(string(main.body), true, replacer(refs))
	if err != nil {
		return nil, err
	}
	if int64(len(out)) > limit {
		return nil, ErrTooLarge
	}
	return out, nil
}

func readParts(mr *multipart.Reader, limit int64) ([]*part, error) {
	var parts []*part
	var total int64
	for {
		p, err := mr.NextPart() // decodes quoted-printable transparently
		if err == io.EOF {
			return parts, nil
		}
		if err != nil {
			return nil, fmt.Errorf("mhtml: %w", err)
		}
		body, err := io.ReadAll(io.LimitReader(p, limit-total+1))
		if err != nil {
			return nil, fmt.Errorf("mhtml: %w", err)
		}
		if strings.EqualFold(strings.TrimSpace(p.Header.Get("Content-Transfer-Encoding")), "base64") {
			body, err = io.ReadAll(base64.NewDecoder(base64.StdEncoding, newlineStripper(body)))
			if err != nil {
				return nil, fmt.Errorf("mhtml: base64: %w", err)
			}
		}
		total += int64(len(body))
		if total > limit {
			return nil, ErrTooLarge
		}
		ct, _, _ := mime.ParseMediaType(p.Header.Get("Content-Type"))
		parts = append(parts, &part{
			contentType: cmp.Or(ct, "application/octet-stream"),
			location:    strings.TrimSpace(p.Header.Get("Content-Location")),
			cid:         strings.Trim(strings.TrimSpace(p.Header.Get("Content-ID")), "<>"),
			body:        body,
		})
	}
}

func newlineStripper(b []byte) io.Reader {
	return strings.NewReader(strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r == ' ' || r == '\t' {
			return -1
		}
		return r
	}, string(b)))
}

func mainPart(parts []*part, location string) *part {
	for _, p := range parts {
		if isHTML(p) && location != "" && p.location == location {
			return p
		}
	}
	for _, p := range parts {
		if isHTML(p) {
			return p
		}
	}
	return nil
}

func isCSS(p *part) bool  { return p.contentType == "text/css" }
func isHTML(p *part) bool { return p.contentType == "text/html" }

func dataURI(contentType string, body []byte) string {
	if strings.HasPrefix(contentType, "text/") {
		contentType += ";charset=utf-8"
	}
	return "data:" + contentType + ";base64," + base64.StdEncoding.EncodeToString(body)
}

// replacer replaces every reference with its data URI. Longer references go first, so a URL never matches
// as a prefix of a longer one.
func replacer(refs map[string]string) *strings.Replacer {
	keys := make([]string, 0, len(refs))
	for k := range refs {
		keys = append(keys, k)
	}
	slices.SortFunc(keys, func(a, b string) int { return cmp.Or(cmp.Compare(len(b), len(a)), strings.Compare(a, b)) })
	pairs := make([]string, 0, 2*len(keys))
	for _, k := range keys {
		pairs = append(pairs, k, refs[k])
	}
	return strings.NewReplacer(pairs...)
}

// Sanitize cleans a whole HTML document like the main part of a capture: no scripts, event handlers,
// refreshes or <base>, uncaptured stylesheet links dropped, and <base target="_blank"> added.
func Sanitize(doc string) ([]byte, error) {
	return sanitize(doc, true, nil)
}

// sanitize inlines the captured resources (replace, may be nil), then removes scripts, event handlers,
// refreshes and <base>; resources that were not captured are dropped from srcset. The main document gets
// <base target="_blank">, so links open outside the reader.
func sanitize(doc string, isMain bool, replace *strings.Replacer) ([]byte, error) {
	// A snapshot is shown without scripts: <noscript> content is parsed as elements, as the reader shows it.
	root, err := html.ParseWithOptions(strings.NewReader(doc), html.ParseOptionEnableScripting(false))
	if err != nil {
		return nil, fmt.Errorf("mhtml: %w", err)
	}
	if replace != nil {
		inline(root, replace)
	}
	clean(root)
	if isMain {
		if head := find(root, atom.Head); head != nil {
			base := &html.Node{Type: html.ElementNode, Data: "base", DataAtom: atom.Base,
				Attr: []html.Attribute{{Key: "target", Val: "_blank"}}}
			head.InsertBefore(base, head.FirstChild)
		}
	}
	var buf bytes.Buffer
	if err := html.Render(&buf, root); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// inline replaces resource references in attributes (src, srcset, href of <link>, style, …) and in <style>.
// Links (<a>, <area>) and the text keep their URLs, also when they point to a captured resource.
func inline(n *html.Node, replace *strings.Replacer) {
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		switch c.Type {
		case html.ElementNode:
			link := c.DataAtom == atom.A || c.DataAtom == atom.Area
			for i, a := range c.Attr {
				if !link || !strings.EqualFold(a.Key, "href") {
					c.Attr[i].Val = replace.Replace(a.Val)
				}
			}
		case html.TextNode:
			if n.Type == html.ElementNode && n.DataAtom == atom.Style {
				c.Data = replace.Replace(c.Data)
			}
		}
		inline(c, replace)
	}
}

func clean(n *html.Node) {
	for c := n.FirstChild; c != nil; {
		next := c.NextSibling
		if c.Type == html.ElementNode && removeElement(c) {
			n.RemoveChild(c)
		} else {
			if c.Type == html.ElementNode && c.DataAtom == atom.Picture {
				cleanPicture(c)
			}
			if c.Type == html.ElementNode {
				cleanAttrs(c)
			}
			clean(c)
		}
		c = next
	}
}

func removeElement(n *html.Node) bool {
	switch n.DataAtom {
	case atom.Script, atom.Base, atom.Object, atom.Embed:
		return true
	case atom.Link:
		// Captured stylesheets are data: URIs by now; preloads, prefetches and icons are not needed.
		return !strings.HasPrefix(attr(n, "href"), "data:")
	case atom.Meta:
		equiv := strings.ToLower(attr(n, "http-equiv"))
		return equiv == "refresh" || equiv == "content-security-policy"
	}
	return false
}

func cleanAttrs(n *html.Node) {
	attrs := n.Attr[:0]
	var dataSrcset string
	for _, a := range n.Attr {
		key := strings.ToLower(a.Key)
		val := strings.TrimSpace(strings.ToLower(a.Val))
		switch {
		case strings.HasPrefix(key, "on"):
			continue
		case (key == "href" || key == "src" || key == "action" || key == "formaction") && strings.HasPrefix(val, "javascript:"):
			continue
		case key == "srcset" || key == "sizes":
			if key == "srcset" {
				dataSrcset = firstDataCandidate(a.Val)
			}
			continue
		case key == "loading":
			continue
		}
		attrs = append(attrs, a)
	}
	n.Attr = attrs
	// The captured image of a srcset is the one the page displayed; use it when src was not captured.
	if dataSrcset != "" && n.DataAtom == atom.Img && !strings.HasPrefix(attr(n, "src"), "data:") {
		setAttr(n, "src", dataSrcset)
	}
}

// cleanPicture removes <source> elements; a captured (data:) source becomes the <img> src.
func cleanPicture(n *html.Node) {
	var img *html.Node
	var captured string
	for c := n.FirstChild; c != nil; {
		next := c.NextSibling
		if c.Type == html.ElementNode && c.DataAtom == atom.Source {
			if captured == "" {
				captured = firstDataCandidate(attr(c, "srcset"))
			}
			n.RemoveChild(c)
		} else if c.Type == html.ElementNode && c.DataAtom == atom.Img {
			img = c
		}
		c = next
	}
	if img != nil && captured != "" && !strings.HasPrefix(attr(img, "src"), "data:") {
		setAttr(img, "src", captured)
	}
}

// firstDataCandidate returns the first data: URI of a srcset. A data URI has one comma
// (after the header) and no spaces, so it ends at a space or at the following comma.
func firstDataCandidate(srcset string) string {
	i := strings.Index(srcset, "data:")
	if i < 0 {
		return ""
	}
	uri := srcset[i:]
	if j := strings.IndexAny(uri, " \t\r\n"); j >= 0 {
		uri = uri[:j]
	}
	if header := strings.IndexByte(uri, ','); header >= 0 {
		if end := strings.IndexByte(uri[header+1:], ','); end >= 0 {
			uri = uri[:header+1+end]
		}
	}
	return uri
}

func attr(n *html.Node, key string) string {
	for _, a := range n.Attr {
		if strings.EqualFold(a.Key, key) {
			return a.Val
		}
	}
	return ""
}

func setAttr(n *html.Node, key, val string) {
	for i, a := range n.Attr {
		if a.Key == key {
			n.Attr[i].Val = val
			return
		}
	}
	n.Attr = append(n.Attr, html.Attribute{Key: key, Val: val})
}

func find(n *html.Node, a atom.Atom) *html.Node {
	if n.Type == html.ElementNode && n.DataAtom == a {
		return n
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if f := find(c, a); f != nil {
			return f
		}
	}
	return nil
}
