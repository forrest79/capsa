package fetch

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"
)

func TestPublic(t *testing.T) {
	for addr, want := range map[string]bool{
		"8.8.8.8":           true,
		"2a00:1450::1":      true,
		"127.0.0.1":         false,
		"10.1.2.3":          false,
		"172.16.0.1":        false,
		"192.168.1.1":       false,
		"169.254.169.254":   false,
		"100.64.0.1":        false,
		"0.0.0.0":           false,
		"::1":               false,
		"fd00::1":           false,
		"fe80::1":           false,
		"::ffff:127.0.0.1":  false,
		"64:ff9b::7f00:1":   false,
		"224.0.0.1":         false,
		"255.255.255.255":   false,
		"198.18.0.1":        false,
		"::ffff:8.8.8.8":    true,
		"2001:db8::1":       true, // documentation range, harmless
		"100.128.0.1":       true,
		"192.0.2.1":         true, // TEST-NET, harmless
		"203.0.113.10":      true,
		"240.0.0.1":         false,
		"192.0.0.1":         false,
		"172.32.0.1":        true,
		"11.0.0.1":          true,
		"[::]":              false,
		"169.254.0.1":       false,
		"fc00::1":           false,
		"ff02::1":           false,
		"2606:4700::6810:1": true,
	} {
		ip, err := netip.ParseAddr(strings.Trim(addr, "[]"))
		if err != nil {
			t.Fatal(err)
		}
		if got := Public(ip); got != want {
			t.Errorf("Public(%s) = %v, want %v", addr, got, want)
		}
	}
}

func TestPrivateAddressesRefused(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) }))
	defer srv.Close()
	_, err := Get(context.Background(), NewClient(false, 5*time.Second), srv.URL, 100)
	if !errors.Is(err, ErrForbiddenAddress) {
		t.Errorf("loopback: %v", err)
	}
	res, err := Get(context.Background(), NewClient(true, 5*time.Second), srv.URL, 100)
	if err != nil || string(res.Body) != "ok" {
		t.Errorf("allowed: %v %v", res, err)
	}
}

func TestGet(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/redirect":
			http.Redirect(w, r, "/plain", http.StatusFound)
		case "/plain":
			for k, v := range headers {
				if r.Header.Get(k) != v {
					t.Errorf("header %s: %q", k, r.Header.Get(k))
				}
			}
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Write([]byte("hello"))
		case "/sniff":
			w.Header()["Content-Type"] = nil
			w.Write([]byte("<html><body>x</body></html>"))
		case "/loop":
			http.Redirect(w, r, "/loop", http.StatusFound)
		case "/ftp":
			http.Redirect(w, r, "ftp://example.com/", http.StatusFound)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	c := NewClient(true, 5*time.Second)
	ctx := context.Background()

	res, err := Get(ctx, c, srv.URL+"/redirect", 100)
	if err != nil || string(res.Body) != "hello" || res.MediaType != "text/plain" || res.URL.Path != "/plain" {
		t.Errorf("redirect: %+v %v", res, err)
	}
	if res, err := Get(ctx, c, srv.URL+"/sniff", 100); err != nil || res.MediaType != "text/html" {
		t.Errorf("sniff: %+v %v", res, err)
	}
	for _, path := range []string{"/missing", "/loop", "/ftp"} {
		if _, err := Get(ctx, c, srv.URL+path, 100); err == nil {
			t.Errorf("%s: no error", path)
		}
	}
	if _, err := Get(ctx, c, srv.URL+"/plain", 3); !errors.Is(err, ErrTooLarge) {
		t.Errorf("limit: %v", err)
	}
	for _, bad := range []string{"ftp://x/", "/relative", "http://", ":"} {
		if _, err := Get(ctx, c, bad, 100); err == nil {
			t.Errorf("%q: no error", bad)
		}
	}
}

func TestPage(t *testing.T) {
	png := []byte("\x89PNG\r\n\x1a\nfake")
	b64 := base64.StdEncoding.EncodeToString(png)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/article":
			w.Header().Set("Content-Type", "text/html; charset=windows-1250")
			// "Žluťoučký" in windows-1250
			w.Write([]byte(`<!doctype html><html><head><meta charset="windows-1250">` +
				`<base href="/sub/"><link rel="stylesheet" href="main.css"><link rel="preload" href="x.js">` +
				`<link rel="preload" href="late.css" as="style" media="screen" onload="this.rel='stylesheet'">` +
				`<style>h1 { background: url('../img/a.png#frag') }</style><script>evil()</script></head>` +
				`<body onload="x()"><h1>` + "\x8elu\x9dou\xe8k\xfd" + `</h1>` +
				`<img src="../img/a.png" srcset="../img/big.png 2x"><img src="data:image/gif;base64,R0lG" data-src="/img/a.png">` +
				`<img srcset="/img/a.png 1x, /img/big.png 2x"><img src="/img/missing.png">` +
				`<picture><source srcset="/img/big.png"><img src="/img/a.png"></picture>` +
				`<p style="background:url(/img/a.png)">x</p><video poster="/img/a.png"></video>` +
				`<iframe src="/frame"></iframe><noscript><img src="/img/a.png" alt="ns"></noscript></body></html>`))
		case "/sub/main.css":
			w.Header().Set("Content-Type", "text/css")
			w.Write([]byte(`@import "nested.css"; body { color: red; background: url(data:image/png;base64,AA==) }`))
		case "/sub/late.css":
			w.Header().Set("Content-Type", "text/css")
			w.Write([]byte(`h2 { color: blue }`))
		case "/sub/nested.css":
			w.Header().Set("Content-Type", "text/css")
			w.Write([]byte(`p { background: url("/img/a.png") }`))
		case "/img/a.png", "/img/big.png":
			w.Header().Set("Content-Type", "image/png")
			w.Write(png)
		case "/json":
			w.Header().Set("Content-Type", "application/json")
			w.Write([]byte(`{}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	c := NewClient(true, 5*time.Second)
	out, err := Page(context.Background(), c, srv.URL+"/article", 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	got := string(out)
	img := "data:image/png;base64," + b64
	for _, want := range []string{
		"Žluťoučký",
		`<meta charset="utf-8"/>`,
		`<base target="_blank"/>`,
		`<img src="` + img + `"/>`,
		`h1 { background: url("` + img + `") }`,
		`<p style="background:url(&#34;` + img + `&#34;)">`,
		`poster="` + img + `"`,
		`<img src="` + img + `" alt="ns"/>`,
		`/img/missing.png`,
		`<link rel="stylesheet" href="data:text/css;charset=utf-8;base64,`,
		// a preloaded stylesheet becomes a stylesheet (its onload script is removed)
		`<link rel="stylesheet" href="data:text/css;charset=utf-8;base64,` + base64.StdEncoding.EncodeToString([]byte(`h2 { color: blue }`)) + `" media="screen"/>`,
	} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in\n%s", want, got)
		}
	}
	for _, bad := range []string{"<script", "onload", "x.js", "srcset", "<iframe", "<source", `href="/sub/`, "big.png"} {
		if strings.Contains(got, bad) {
			t.Errorf("contains %q:\n%s", bad, got)
		}
	}
	// the stylesheet: @import inlined recursively, data: URIs kept
	start := strings.Index(got, "data:text/css;charset=utf-8;base64,") + len("data:text/css;charset=utf-8;base64,")
	end := strings.IndexByte(got[start:], '"')
	css, _ := base64.StdEncoding.DecodeString(got[start : start+end])
	if !strings.Contains(string(css), `@import url("data:text/css;charset=utf-8;base64,`) || !strings.Contains(string(css), "url(data:image/png;base64,AA==)") {
		t.Errorf("css = %s", css)
	}

	if _, err := Page(context.Background(), c, srv.URL+"/json", 1<<20); err == nil {
		t.Error("JSON accepted as a page")
	}
	if _, err := Page(context.Background(), c, srv.URL+"/missing", 1<<20); err == nil {
		t.Error("404 accepted")
	}
	if _, err := Page(context.Background(), c, srv.URL+"/article", 100); !errors.Is(err, ErrTooLarge) {
		t.Errorf("limit: %v", err)
	}
	// a small limit leaves resources out instead of failing
	limit := int64(len(out)) - 200
	small, err := Page(context.Background(), c, srv.URL+"/article", limit)
	if err != nil || int64(len(small)) > limit || !strings.Contains(string(small), "Žluťoučký") {
		t.Errorf("small limit: %d bytes, %v", len(small), err)
	}
}

func TestFirstCandidate(t *testing.T) {
	for srcset, want := range map[string]string{
		"":                              "",
		"a.png":                         "a.png",
		" a.png 1x, b.png 2x":           "a.png",
		"a.png, b.png 2x":               "a.png",
		"\n  a.png\t480w,b.png 800w":    "a.png",
		"/fetch/w_800,c_limit/x.jpg 1x": "/fetch/w_800,c_limit/x.jpg",
		", a.png":                       "a.png",
	} {
		if got := firstCandidate(srcset); got != want {
			t.Errorf("%q → %q, want %q", srcset, got, want)
		}
	}
}
