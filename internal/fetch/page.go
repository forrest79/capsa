package fetch

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
	"golang.org/x/net/html/charset"

	"github.com/forrest79/capsa/internal/mhtml"
)

const (
	maxResources = 400 // per page
	maxCSSDepth  = 4   // nested @import
)

// Page downloads an HTML page with its stylesheets and images and returns one self-contained, sanitized
// HTML document (resources as data: URIs, no scripts), at most limit bytes. Resources that fail to load
// or do not fit into the limit are left out.
func Page(ctx context.Context, c *http.Client, pageURL string, limit int64) ([]byte, error) {
	res, err := Get(ctx, c, pageURL, limit)
	if err != nil {
		return nil, err
	}
	if res.MediaType != "text/html" && res.MediaType != "application/xhtml+xml" {
		return nil, fmt.Errorf("not an HTML page (%s)", res.MediaType)
	}
	utf8, err := charset.NewReader(bytes.NewReader(res.Body), res.ContentType)
	if err != nil {
		return nil, err
	}
	// Without scripting, <noscript> content is parsed as elements: it is what a snapshot (no scripts) shows.
	doc, err := html.ParseWithOptions(utf8, html.ParseOptionEnableScripting(false))
	if err != nil {
		return nil, err
	}
	in := &inliner{ctx: ctx, c: c, budget: limit - int64(len(res.Body)), cache: map[string]string{}, base: res.URL}
	if base := find(doc, atom.Base); base != nil {
		if u, err := res.URL.Parse(attr(base, "href")); err == nil && attr(base, "href") != "" {
			in.base = u
		}
	}
	in.walk(doc)
	var buf bytes.Buffer
	if err := html.Render(&buf, doc); err != nil {
		return nil, err
	}
	out, err := mhtml.Sanitize(buf.String())
	if err != nil {
		return nil, err
	}
	if int64(len(out)) > limit {
		return nil, ErrTooLarge
	}
	return out, nil
}

type inliner struct {
	ctx    context.Context
	c      *http.Client
	base   *url.URL
	budget int64             // bytes left for resources
	cache  map[string]string // absolute URL → data URI ("" = failed)
	count  int
}

// Attributes with the real image of lazy-loading pages.
var lazySrc = []string{"data-src", "data-lazy-src", "data-original"}

func (in *inliner) walk(n *html.Node) {
	for c := n.FirstChild; c != nil; {
		next := c.NextSibling
		if c.Type == html.ElementNode {
			if c.DataAtom == atom.Iframe || c.DataAtom == atom.Frame || c.DataAtom == atom.Source {
				n.RemoveChild(c) // frames are not captured; <source> would override the inlined <img>
				c = next
				continue
			}
			in.element(c)
		}
		in.walk(c)
		c = next
	}
}

func (in *inliner) element(n *html.Node) {
	if style := attr(n, "style"); style != "" {
		setAttr(n, "style", in.css(style, in.base, 0))
	}
	switch n.DataAtom {
	case atom.Link:
		// A preloaded stylesheet is switched to rel="stylesheet" by a script (onload) the snapshot does not have.
		if rel := attr(n, "rel"); hasToken(rel, "preload") && strings.EqualFold(attr(n, "as"), "style") {
			setAttr(n, "rel", "stylesheet")
			removeAttr(n, "as")
		}
		if hasToken(attr(n, "rel"), "stylesheet") {
			if uri := in.resource(attr(n, "href"), in.base, 0); uri != "" {
				setAttr(n, "href", uri)
			}
		}
	case atom.Style:
		if t := n.FirstChild; t != nil && t.Type == html.TextNode {
			t.Data = in.css(t.Data, in.base, 0)
		}
	case atom.Img:
		src := attr(n, "src")
		for _, key := range lazySrc {
			if lazy := attr(n, key); lazy != "" && (src == "" || strings.HasPrefix(src, "data:")) {
				src = lazy
			}
		}
		if src == "" {
			src = firstCandidate(attr(n, "srcset"))
		}
		removeAttr(n, "srcset")
		if uri := in.resource(src, in.base, 0); uri != "" {
			setAttr(n, "src", uri)
		}
	case atom.Meta:
		// The document is converted to UTF-8.
		if attr(n, "charset") != "" {
			setAttr(n, "charset", "utf-8")
		} else if strings.EqualFold(attr(n, "http-equiv"), "content-type") {
			setAttr(n, "content", "text/html; charset=utf-8")
		}
	case atom.Video:
		if uri := in.resource(attr(n, "poster"), in.base, 0); uri != "" {
			setAttr(n, "poster", uri)
		}
	}
}

var (
	cssImport = regexp.MustCompile(`@import\s+(['"])([^'"]+)['"]`)
	cssURL    = regexp.MustCompile(`url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]*))\s*\)`)
)

// css inlines url(…) references (and @import "…") of a stylesheet located at base.
func (in *inliner) css(text string, base *url.URL, depth int) string {
	text = cssImport.ReplaceAllString(text, `@import url($1$2$1)`)
	return cssURL.ReplaceAllStringFunc(text, func(m string) string {
		g := cssURL.FindStringSubmatch(m)
		ref := g[1] + g[2] + g[3]
		if uri := in.resource(ref, base, depth); uri != "" {
			return `url("` + uri + `")`
		}
		return m
	})
}

// resource downloads a reference (relative to base) and returns it as a data URI, or "" when it cannot
// be inlined. Stylesheets are inlined recursively.
func (in *inliner) resource(ref string, base *url.URL, depth int) string {
	ref = strings.TrimSpace(ref)
	if ref == "" || strings.HasPrefix(ref, "data:") || strings.HasPrefix(ref, "#") {
		return ""
	}
	u, err := base.Parse(ref)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return ""
	}
	u.Fragment = ""
	key := u.String()
	if uri, ok := in.cache[key]; ok {
		return uri
	}
	in.cache[key] = ""
	if in.count >= maxResources || in.budget <= 0 || in.ctx.Err() != nil {
		return ""
	}
	in.count++
	res, err := Get(in.ctx, in.c, key, in.budget)
	if err != nil {
		return ""
	}
	body := res.Body
	if res.MediaType == "text/css" {
		if depth >= maxCSSDepth {
			return ""
		}
		if r, err := charset.NewReader(bytes.NewReader(body), res.ContentType); err == nil {
			var buf bytes.Buffer
			if _, err := buf.ReadFrom(r); err == nil {
				body = buf.Bytes()
			}
		}
		body = []byte(in.css(string(body), res.URL, depth+1))
	}
	uri := dataURI(res.MediaType, body)
	if int64(len(uri)) > in.budget {
		in.budget = 0
		return ""
	}
	in.budget -= int64(len(uri))
	in.cache[key] = uri
	return uri
}

func dataURI(mediaType string, body []byte) string {
	if strings.HasPrefix(mediaType, "text/") {
		mediaType += ";charset=utf-8"
	}
	return "data:" + mediaType + ";base64," + base64.StdEncoding.EncodeToString(body)
}

// firstCandidate returns the URL of the first srcset candidate. A URL runs up to whitespace (it may contain
// commas, e.g. CDN transformations "w_800,c_limit"), a trailing comma ends the candidate.
func firstCandidate(srcset string) string {
	ref := strings.TrimLeft(srcset, " \t\n\r\f,")
	if end := strings.IndexAny(ref, " \t\n\r\f"); end >= 0 {
		ref = ref[:end]
	}
	return strings.TrimRight(ref, ",")
}

func hasToken(list, token string) bool {
	for _, t := range strings.Fields(strings.ToLower(list)) {
		if t == token {
			return true
		}
	}
	return false
}

func attr(n *html.Node, key string) string {
	for _, a := range n.Attr {
		if a.Namespace == "" && strings.EqualFold(a.Key, key) {
			return a.Val
		}
	}
	return ""
}

func setAttr(n *html.Node, key, val string) {
	for i, a := range n.Attr {
		if a.Namespace == "" && strings.EqualFold(a.Key, key) {
			n.Attr[i].Val = val
			return
		}
	}
	n.Attr = append(n.Attr, html.Attribute{Key: key, Val: val})
}

func removeAttr(n *html.Node, key string) {
	attrs := n.Attr[:0]
	for _, a := range n.Attr {
		if !strings.EqualFold(a.Key, key) {
			attrs = append(attrs, a)
		}
	}
	n.Attr = attrs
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
