package mhtml

import (
	"encoding/base64"
	"strings"
	"testing"
)

// A capture in the format Chrome writes: quoted-printable HTML and CSS, base64 binaries,
// stylesheets and frames referenced by cid:.
const capture = "From: <Saved by Blink>\r\n" +
	"Snapshot-Content-Location: https://example.com/article?a=1&b=2\r\n" +
	"Subject: Article\r\n" +
	"MIME-Version: 1.0\r\n" +
	"Content-Type: multipart/related;\r\n\ttype=\"text/html\";\r\n\tboundary=\"----MultipartBoundary--abc----\"\r\n" +
	"\r\n\r\n" +
	"------MultipartBoundary--abc----\r\n" +
	"Content-Type: text/html\r\n" +
	"Content-ID: <frame-1@mhtml.blink>\r\n" +
	"Content-Transfer-Encoding: quoted-printable\r\n" +
	"Content-Location: https://example.com/article?a=1&b=2\r\n" +
	"\r\n" +
	"<!DOCTYPE html><html><head><meta http-equiv=3D\"refresh\" content=3D\"5\">" +
	"<base href=3D\"https://example.com/\">" +
	"<link rel=3D\"stylesheet\" href=3D\"cid:css-1@mhtml.blink\">" +
	"<link rel=3D\"preload\" href=3D\"https://example.com/font.woff2\">" +
	"<script>alert(1)</script></head>\r\n" +
	"<body onload=3D\"evil()\"><h1>Hello =C5=BElu=C5=A5ou=C4=8Dk=C3=BD</h1>" +
	"<img src=3D\"https://example.com/a.png?x=3D1&amp;y=3D2\">" +
	"<img src=3D\"https://example.com/missing.png\" srcset=3D\"https://example.com/b.png 2x\" loading=3D\"lazy\">" +
	"<picture><source srcset=3D\"https://example.com/b.png 1x\"><img src=3D\"https://example.com/none.png\"></picture>" +
	"<a href=3D\"javascript:evil()\">x</a><a href=3D\"https://example.com/next\">next</a>" +
	"<a href=3D\"https://example.com/b.png\"><img src=3D\"https://example.com/b.png\"></a><p>see https://example.com/b.png</p>" +
	"<noscript><img src=3D\"https://example.com/b.png\" alt=3D\"ns\"></noscript>" +
	"<iframe src=3D\"cid:frame-2@mhtml.blink\"></iframe></body></html>\r\n" +
	"------MultipartBoundary--abc----\r\n" +
	"Content-Type: text/css\r\n" +
	"Content-Transfer-Encoding: quoted-printable\r\n" +
	"Content-Location: cid:css-1@mhtml.blink\r\n" +
	"\r\n" +
	"body { background: url(\"https://example.com/a.png?x=3D1&y=3D2\"); }\r\n" +
	"------MultipartBoundary--abc----\r\n" +
	"Content-Type: image/png\r\n" +
	"Content-Transfer-Encoding: base64\r\n" +
	"Content-Location: https://example.com/a.png?x=1&y=2\r\n" +
	"\r\n" +
	"iVBORw0K\r\nGgo=\r\n" +
	"------MultipartBoundary--abc----\r\n" +
	"Content-Type: image/png\r\n" +
	"Content-Transfer-Encoding: base64\r\n" +
	"Content-Location: https://example.com/b.png\r\n" +
	"\r\n" +
	"AAAA\r\n" +
	"------MultipartBoundary--abc----\r\n" +
	"Content-Type: text/html\r\n" +
	"Content-ID: <frame-2@mhtml.blink>\r\n" +
	"Content-Transfer-Encoding: quoted-printable\r\n" +
	"\r\n" +
	"<p onclick=3D\"x()\">frame</p><script>bad()</script>\r\n" +
	"------MultipartBoundary--abc------\r\n"

func TestConvert(t *testing.T) {
	out, err := Convert(strings.NewReader(capture), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	doc := string(out)
	png := "data:image/png;base64," + base64.StdEncoding.EncodeToString([]byte("\x89PNG\r\n\x1a\n"))
	b := "data:image/png;base64,AAAA"
	css := "body { background: url(\"" + png + "\"); }" // the CRLF before a boundary belongs to the boundary
	frame := "<p>frame</p>"

	for _, want := range []string{
		`<head><base target="_blank"/>`,
		"Hello žluťoučký",
		`<img src="` + png + `"/>`,
		`<img src="` + b + `"/>`, // srcset candidate replaces the missing src
		`<picture><img src="` + b + `"/></picture>`,
		`<link rel="stylesheet" href="data:text/css;charset=utf-8;base64,` + base64.StdEncoding.EncodeToString([]byte(css)) + `"/>`,
		`<a href="https://example.com/next">next</a>`,
		`<a href="https://example.com/b.png"><img src="` + b + `"/></a>`, // a link keeps its URL
		`<p>see https://example.com/b.png</p>`,                           // and so does the text
		`<noscript><img src="` + b + `" alt="ns"/></noscript>`,
		`<iframe src="data:text/html;charset=utf-8;base64,`,
	} {
		if !strings.Contains(doc, want) {
			t.Errorf("missing %q in\n%s", want, doc)
		}
	}
	for _, unwanted := range []string{"<script", "alert", "onload", "evil", "refresh", "preload", "https://example.com/\"", "srcset", "lazy"} {
		if strings.Contains(doc, unwanted) {
			t.Errorf("unwanted %q in\n%s", unwanted, doc)
		}
	}
	// the frame is converted (sanitized) too
	start := strings.Index(doc, `<iframe src="data:text/html;charset=utf-8;base64,`) + len(`<iframe src="data:text/html;charset=utf-8;base64,`)
	encoded := doc[start : start+strings.Index(doc[start:], `"`)]
	frameHTML, _ := base64.StdEncoding.DecodeString(encoded)
	if !strings.Contains(string(frameHTML), frame) || strings.Contains(string(frameHTML), "script") || strings.Contains(string(frameHTML), "base target") {
		t.Errorf("frame = %s", frameHTML)
	}
}

func TestConvertErrors(t *testing.T) {
	for name, input := range map[string]string{
		"not a message":    "",
		"not multipart":    "Content-Type: text/html\r\n\r\n<p>x",
		"no boundary":      "Content-Type: multipart/related\r\n\r\n",
		"no html":          "Content-Type: multipart/related; boundary=b\r\n\r\n--b\r\nContent-Type: image/png\r\n\r\nx\r\n--b--\r\n",
		"broken base64":    "Content-Type: multipart/related; boundary=b\r\n\r\n--b\r\nContent-Type: image/png\r\nContent-Transfer-Encoding: base64\r\n\r\n!!!\r\n--b--\r\n",
		"broken multipart": "Content-Type: multipart/related; boundary=b\r\n\r\n--b\r\nContent-Type: text/html\r\n",
	} {
		if _, err := Convert(strings.NewReader(input), 1<<20); err == nil {
			t.Errorf("%s: no error", name)
		}
	}
	if _, err := Convert(strings.NewReader(capture), 100); err != ErrTooLarge {
		t.Errorf("limit: %v", err)
	}
	out, _ := Convert(strings.NewReader(capture), 1<<20)
	if _, err := Convert(strings.NewReader(capture), int64(len(out)-1)); err != ErrTooLarge {
		t.Errorf("limit of the output: %v", err)
	}
}

func TestFirstDataCandidate(t *testing.T) {
	for srcset, want := range map[string]string{
		"a.png 1x, data:image/png;base64,AB== 2x": "data:image/png;base64,AB==",
		"data:image/png;base64,AB==,b.png 2x":     "data:image/png;base64,AB==",
		"data:image/png;base64,AB==":              "data:image/png;base64,AB==",
		"a.png 1x":                                "",
	} {
		if got := firstDataCandidate(srcset); got != want {
			t.Errorf("%q → %q, want %q", srcset, got, want)
		}
	}
}

func TestSanitize(t *testing.T) {
	out, err := Sanitize(`<html><head><script>x()</script><link rel="stylesheet" href="https://a.cz/s.css"></head><body onload="y()"><p>ok</p></body></html>`)
	if err != nil {
		t.Fatal(err)
	}
	got := string(out)
	for _, bad := range []string{"<script", "s.css", "onload"} {
		if strings.Contains(got, bad) {
			t.Errorf("contains %q: %s", bad, got)
		}
	}
	if !strings.Contains(got, `<base target="_blank"/>`) || !strings.Contains(got, "<p>ok</p>") {
		t.Errorf("Sanitize = %s", got)
	}
}
