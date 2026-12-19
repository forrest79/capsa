package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"golang.org/x/net/websocket"

	"github.com/forrest79/capsa/internal/archive"
	"github.com/forrest79/capsa/internal/auth"
	"github.com/forrest79/capsa/internal/fetch"
	"github.com/forrest79/capsa/internal/store"
)

type env struct {
	t      *testing.T
	url    string
	client *http.Client // with a cookie jar (the web app)
	store  *store.Store
	srv    *Server
	cancel context.CancelFunc
}

func setup(t *testing.T) *env {
	t.Helper()
	st, err := store.Open(t.TempDir(), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	hash, _ := auth.HashPassword("secret")
	static := fstest.MapFS{
		"index.html":           {Data: []byte("<title>{{.Title}}</title>{{.Version}}")},
		"manifest.webmanifest": {Data: []byte(`{"name": "x", "display": "standalone"}`)},
		"css/app.css":          {Data: []byte("body{}")},
	}
	e := &env{t: t, store: st}
	e.srv = New(st, auth.New("jakub", hash), static)
	e.srv.SecureCookie = false
	ctx, cancel := context.WithCancel(context.Background())
	e.srv.Done, e.cancel = ctx, cancel
	srv := httptest.NewServer(e.srv)
	t.Cleanup(func() { cancel(); srv.Close() })
	jar, _ := cookiejar.New(nil)
	e.url, e.client = srv.URL, &http.Client{Jar: jar}
	return e
}

// do sends a request; token "" uses the cookie jar.
func (e *env) do(method, path, token, body string) (int, map[string]any, string) {
	e.t.Helper()
	req, _ := http.NewRequest(method, e.url+path, strings.NewReader(body))
	if method != "GET" {
		req.Header.Set(CSRFHeader, "1")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := e.client.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	var out map[string]any
	json.Unmarshal(b, &out)
	return res.StatusCode, out, string(b)
}

func (e *env) login(kind string) string {
	e.t.Helper()
	code, out, body := e.do("POST", "/api/login", "", `{"username":"jakub","password":"secret","device":{"name":"Dev","kind":"`+kind+`"}}`)
	if code != 200 {
		e.t.Fatalf("login: %d %s", code, body)
	}
	return out["token"].(string)
}

func TestStatic(t *testing.T) {
	e := setup(t)
	for _, path := range []string{"/", "/share?url=x"} {
		res, _ := http.Get(e.url + path)
		b, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if !strings.Contains(string(b), "<title>Capsa</title>"+e.srv.version) || !strings.Contains(res.Header.Get("Content-Security-Policy"), "frame-ancestors 'none'") {
			t.Errorf("%s: %s %v", path, b, res.Header)
		}
	}
	res, _ := http.Get(e.url + "/manifest.webmanifest")
	var m map[string]any
	json.NewDecoder(res.Body).Decode(&m)
	res.Body.Close()
	if m["name"] != "Capsa" || m["display"] != "standalone" || res.Header.Get("Content-Type") != "application/manifest+json" {
		t.Errorf("manifest = %v", m)
	}
	res, _ = http.Get(e.url + "/css/app.css")
	res.Body.Close()
	if res.StatusCode != 200 || res.Header.Get("Cache-Control") != "no-cache" {
		t.Errorf("css: %d %v", res.StatusCode, res.Header)
	}
}

func TestAuth(t *testing.T) {
	e := setup(t)
	if code, _, _ := e.do("GET", "/api/state", "", ""); code != 401 {
		t.Errorf("no auth: %d", code)
	}
	if code, _, _ := e.do("GET", "/api/state", "bogus", ""); code != 401 {
		t.Errorf("bad token: %d", code)
	}
	if code, _, _ := e.do("POST", "/api/login", "", `{"username":"jakub","password":"x"}`); code != 401 {
		t.Errorf("bad password: %d", code)
	}
	if code, _, _ := e.do("POST", "/api/login", "", `{`); code != 400 {
		t.Errorf("bad JSON: %d", code)
	}
	// CSRF header
	req, _ := http.NewRequest("POST", e.url+"/api/login", strings.NewReader(`{}`))
	res, _ := http.DefaultClient.Do(req)
	res.Body.Close()
	if res.StatusCode != 403 {
		t.Errorf("without CSRF header: %d", res.StatusCode)
	}

	// extension: bearer token, no cookie
	token := e.login("extension")
	u, _ := http.NewRequest("GET", e.url, nil)
	if len(e.client.Jar.Cookies(u.URL)) != 0 {
		t.Error("extension login must not set a cookie")
	}
	if code, out, _ := e.do("GET", "/api/status", token, ""); code != 200 || out["device"].(map[string]any)["kind"] != "extension" {
		t.Errorf("status: %d %v", code, out)
	}

	// web app: cookie
	e.login("pwa")
	if code, out, _ := e.do("GET", "/api/status", "", ""); code != 200 || out["device"].(map[string]any)["kind"] != "pwa" || out["version"] != e.srv.version {
		t.Errorf("cookie status: %d %v", code, out)
	}

	// devices: list, revoke the extension, logout the web app
	_, _, body := e.do("GET", "/api/devices", "", "")
	var devices []map[string]any
	json.Unmarshal([]byte(body), &devices)
	if len(devices) != 2 {
		t.Fatalf("devices = %s", body)
	}
	for _, d := range devices {
		if d["kind"] == "extension" {
			if d["current"] != false || d["tokenHash"] != nil {
				t.Errorf("device = %v", d)
			}
			if code, _, _ := e.do("DELETE", "/api/devices/"+d["id"].(string), "", ""); code != 200 {
				t.Errorf("revoke: %d", code)
			}
		}
	}
	if code, _, _ := e.do("GET", "/api/status", token, ""); code != 401 {
		t.Errorf("revoked token: %d", code)
	}
	if code, _, _ := e.do("DELETE", "/api/devices/missing", "", ""); code != 404 {
		t.Errorf("revoke missing: %d", code)
	}
	if code, _, _ := e.do("POST", "/api/logout", "", ""); code != 200 {
		t.Errorf("logout: %d", code)
	}
	if code, _, _ := e.do("GET", "/api/status", "", ""); code != 401 {
		t.Errorf("after logout: %d", code)
	}
}

func TestRateLimit(t *testing.T) {
	e := setup(t)
	for range auth.MaxFailures {
		e.do("POST", "/api/login", "", `{"username":"jakub","password":"x"}`)
	}
	if code, _, _ := e.do("POST", "/api/login", "", `{"username":"jakub","password":"secret"}`); code != 429 {
		t.Errorf("rate limited login: %d", code)
	}
}

func TestClientIP(t *testing.T) {
	for _, c := range []struct{ remote, fwd, want string }{
		{"1.2.3.4:5", "9.9.9.9", "1.2.3.4"},
		{"127.0.0.1:5", "8.8.8.8, 9.9.9.9", "9.9.9.9"},
		{"127.0.0.1:5", "", "127.0.0.1"},
		{"bad", "", "bad"},
	} {
		r := httptest.NewRequest("GET", "/", nil)
		r.RemoteAddr = c.remote
		if c.fwd != "" {
			r.Header.Set("X-Forwarded-For", c.fwd)
		}
		if got := clientIP(r); got != c.want {
			t.Errorf("%v → %s", c, got)
		}
	}
}

func TestSameOrigin(t *testing.T) {
	for _, c := range []struct {
		origin string
		want   bool
	}{
		{"", true},
		{"https://capsa.example.com", true},
		{"https://Capsa.Example.COM", true},
		{"https://evil.example", false},
		{"capsa.example.com", false},
	} {
		r := httptest.NewRequest("GET", "/api/ws", nil)
		r.Host = "capsa.example.com"
		if c.origin != "" {
			r.Header.Set("Origin", c.origin)
		}
		if got := sameOrigin(r); got != c.want {
			t.Errorf("%q → %v", c.origin, got)
		}
	}
}

func TestOpsAndChanges(t *testing.T) {
	e := setup(t)
	token := e.login("extension")
	code, out, body := e.do("POST", "/api/ops", token, `{"ops":[
		{"op":"tab.put","id":"a","url":"https://a.cz/","title":"A"},
		{"op":"tab.put","id":"b","url":"chrome://x"}]}`)
	if code != 200 || out["rev"] != 1.0 || out["skipped"] != 1.0 {
		t.Fatalf("ops: %d %s", code, body)
	}
	if code, _, _ := e.do("POST", "/api/ops", token, `{"ops":`); code != 400 {
		t.Errorf("bad JSON: %d", code)
	}
	_, state, _ := e.do("GET", "/api/state", token, "")
	if state["reset"] != true || len(state["tabs"].([]any)) != 1 {
		t.Errorf("state = %v", state)
	}
	_, ch, _ := e.do("GET", "/api/changes?since=1", token, "")
	if ch["reset"] != false || len(ch["tabs"].([]any)) != 0 || ch["rev"] != 1.0 {
		t.Errorf("changes = %v", ch)
	}
	if code, _, _ := e.do("GET", "/api/changes?since=x", token, ""); code != 400 {
		t.Errorf("bad since: %d", code)
	}
}

func TestExportImport(t *testing.T) {
	e := setup(t)
	token := e.login("pwa")
	e.do("POST", "/api/ops", token, `{"ops":[
		{"op":"tab.put","id":"a","url":"https://a.cz/"},
		{"op":"group.put","id":"g","name":"G"},
		{"op":"item.put","id":"i","group":"g","url":"https://b.cz/"}]}`)

	req, _ := http.NewRequest("GET", e.url+"/api/export", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := e.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	exported, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 || !strings.HasPrefix(res.Header.Get("Content-Disposition"), `attachment; filename="capsa-`) || !strings.Contains(string(exported), `"format": "capsa"`) {
		t.Fatalf("export: %d %v %s", res.StatusCode, res.Header, exported)
	}

	e.do("POST", "/api/ops", token, `{"ops":[{"op":"tab.put","id":"later","url":"https://later.cz/"}]}`)
	code, out, body := e.do("POST", "/api/import?replace=1", token, string(exported))
	if code != 200 || out["rev"] != 3.0 {
		t.Fatalf("import: %d %s", code, body)
	}
	if n := out["imported"].(map[string]any); n["tabs"] != 1.0 || n["groups"] != 1.0 || n["items"] != 1.0 || n["skipped"] != 0.0 {
		t.Errorf("imported = %v", n)
	}
	if tabs := e.store.Export().Tabs; len(tabs) != 1 || tabs[0].ID != "a" {
		t.Errorf("tabs = %+v", tabs)
	}
	// without replace: everything is already there
	if _, out, _ := e.do("POST", "/api/import", token, string(exported)); out["rev"] != 3.0 || out["imported"].(map[string]any)["skipped"] != 3.0 {
		t.Errorf("merge = %v", out)
	}

	for _, bad := range []string{`{`, `{"format":"other","version":1}`, `{"format":"capsa","version":2}`} {
		if code, _, body := e.do("POST", "/api/import", token, bad); code != 400 {
			t.Errorf("%s: %d %s", bad, code, body)
		}
	}
	if code, _, _ := e.do("GET", "/api/export", "bogus", ""); code != 401 {
		t.Errorf("export without auth: %d", code)
	}
}

const mhtmlDoc = "Content-Type: multipart/related; boundary=b\r\n\r\n--b\r\nContent-Type: text/html\r\n\r\n<p>Saved <script>x()</script>\r\n--b--\r\n"

func TestSnapshots(t *testing.T) {
	e := setup(t)
	token := e.login("extension")
	e.do("POST", "/api/ops", token, `{"ops":[{"op":"group.put","id":"g","name":"G"},{"op":"item.put","id":"i","group":"g","url":"https://a.cz/"}]}`)

	if code, _, _ := e.do("GET", "/api/snapshots/i", token, ""); code != 404 {
		t.Errorf("missing snapshot: %d", code)
	}
	if code, _, body := e.do("PUT", "/api/snapshots/i", token, "garbage"); code != 400 {
		t.Errorf("bad MHTML: %d %s", code, body)
	}
	if code, _, _ := e.do("PUT", "/api/snapshots/missing", token, mhtmlDoc); code != 404 {
		t.Errorf("missing item: %d", code)
	}
	code, out, body := e.do("PUT", "/api/snapshots/i", token, mhtmlDoc)
	if code != 200 || out["rev"] != 2.0 {
		t.Fatalf("save: %d %s", code, body)
	}

	req, _ := http.NewRequest("GET", e.url+"/api/snapshots/i", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	res, _ := http.DefaultClient.Do(req)
	b, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if !strings.Contains(string(b), "<p>Saved </p>") || strings.Contains(string(b), "script") ||
		res.Header.Get("Content-Security-Policy") != SnapshotCSP || res.Header.Get("Content-Type") != "text/html; charset=utf-8" {
		t.Errorf("snapshot: %s %v", b, res.Header)
	}

	e.srv.MaxSnapshot = 10
	if code, _, _ := e.do("PUT", "/api/snapshots/i", token, mhtmlDoc); code != 413 {
		t.Errorf("too large: %d", code)
	}
}

func dial(t *testing.T, e *env, origin string, header http.Header) *websocket.Conn {
	t.Helper()
	cfg, _ := websocket.NewConfig("ws"+strings.TrimPrefix(e.url, "http")+"/api/ws", origin)
	cfg.Header = header
	c, err := websocket.DialConfig(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	c.SetDeadline(time.Now().Add(5 * time.Second))
	return c
}

func receiveRev(t *testing.T, c *websocket.Conn) int64 {
	t.Helper()
	var msg struct {
		Rev   int64  `json:"rev"`
		Error string `json:"error"`
	}
	if err := websocket.JSON.Receive(c, &msg); err != nil {
		t.Fatal(err)
	}
	if msg.Error != "" {
		t.Fatal(msg.Error)
	}
	return msg.Rev
}

func TestWebSocket(t *testing.T) {
	e := setup(t)
	token := e.login("extension")

	// extension: token as the first message
	c := dial(t, e, "chrome-extension://abc", nil)
	websocket.JSON.Send(c, map[string]string{"token": token})
	if rev := receiveRev(t, c); rev != 0 {
		t.Errorf("initial rev = %d", rev)
	}
	e.do("POST", "/api/ops", token, `{"ops":[{"op":"tab.put","id":"a","url":"https://a.cz/"}]}`)
	if rev := receiveRev(t, c); rev != 1 {
		t.Errorf("rev after change = %d", rev)
	}
	websocket.Message.Send(c, "ping")

	// bad token
	bad := dial(t, e, "chrome-extension://abc", nil)
	websocket.JSON.Send(bad, map[string]string{"token": "bogus"})
	var msg map[string]string
	if websocket.JSON.Receive(bad, &msg); msg["error"] != "unauthorized" {
		t.Errorf("bad token: %v", msg)
	}

	// web app: cookie from the same origin
	e.login("pwa")
	u, _ := http.NewRequest("GET", e.url, nil)
	header := http.Header{}
	for _, ck := range e.client.Jar.Cookies(u.URL) {
		header.Add("Cookie", ck.Name+"="+ck.Value)
	}
	app := dial(t, e, e.url, header)
	if rev := receiveRev(t, app); rev != 1 {
		t.Errorf("cookie ws rev = %d", rev)
	}

	// the cookie is ignored from another origin: the server waits for a token
	other := dial(t, e, "https://evil.example", header)
	websocket.JSON.Send(other, map[string]string{"token": ""})
	var data []byte
	if err := websocket.Message.Receive(other, &data); err == nil {
		t.Errorf("cross-origin socket got %s", data)
	}

	// shutdown closes sockets
	e.cancel()
	if err := websocket.Message.Receive(app, &data); err == nil {
		t.Error("socket still open after shutdown")
	}
}

func TestRefreshFeeds(t *testing.T) {
	e := setup(t)
	feeds := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/rss" {
			http.Error(w, "gone", http.StatusGone)
			return
		}
		w.Header().Set("Content-Type", "application/rss+xml")
		w.Write([]byte(`<rss version="2.0"><channel><title>Blog</title><link>/</link>` +
			`<item><title>One</title><link>/1</link></item><item><title>Two</title><link>/2</link></item></channel></rss>`))
	}))
	defer feeds.Close()
	token := e.login("pwa")
	e.do("POST", "/api/ops", token, `{"ops":[{"op":"feed.put","id":"ok","url":"`+feeds.URL+`/rss"},{"op":"feed.put","id":"bad","url":"`+feeds.URL+`/x"}]}`)

	// private addresses are refused by default
	code, out, body := e.do("POST", "/api/feeds/refresh", token, `{"ids":["ok"]}`)
	if code != 200 || out["added"] != 0.0 || !strings.Contains(body, "address not allowed") {
		t.Errorf("default client: %d %s", code, body)
	}

	e.srv.Fetch = fetch.NewClient(true, 5*time.Second)
	code, out, body = e.do("POST", "/api/feeds/refresh", token, `{}`)
	if code != 200 || out["added"] != 2.0 || !strings.Contains(body, `"bad":"`) || strings.Contains(body, `"ok":`) {
		t.Errorf("refresh: %d %s", code, body)
	}
	st := e.store.State()
	if len(st.Entries) != 2 || st.Entries[0].Feed != "ok" {
		t.Errorf("entries = %+v", st.Entries)
	}
	for _, f := range st.Feeds {
		if f.ID == "ok" && (f.Title != "Blog" || f.Error != "") || f.ID == "bad" && !strings.Contains(f.Error, "410") {
			t.Errorf("feed = %+v", f)
		}
	}
	if _, out, _ := e.do("POST", "/api/feeds/refresh", token, `{"ids":["ok"]}`); out["added"] != 0.0 {
		t.Errorf("second refresh = %v", out)
	}
	if code, _, _ := e.do("POST", "/api/feeds/refresh", token, `{`); code != 400 {
		t.Errorf("bad JSON: %d", code)
	}
}

type fakeHistory struct {
	q   archive.Query
	err error
}

func (f *fakeHistory) History(ctx context.Context, q archive.Query) ([]archive.Version, string, error) {
	f.q = q
	if f.err != nil {
		return nil, "", f.err
	}
	return []archive.Version{{Kind: "tab", ID: "t", Rev: 3, At: 5, Record: json.RawMessage(`{"id":"t"}`)}}, "3/tab/t", nil
}

func TestHistory(t *testing.T) {
	e := setup(t)
	token := e.login("pwa")
	if code, _, _ := e.do("GET", "/api/history", token, ""); code != 404 {
		t.Errorf("without an archive: %d", code)
	}
	if _, out, _ := e.do("GET", "/api/status", token, ""); out["history"] != false {
		t.Errorf("status = %v", out)
	}
	h := &fakeHistory{}
	e.srv.History = h
	if _, out, _ := e.do("GET", "/api/status", token, ""); out["history"] != true {
		t.Errorf("status = %v", out)
	}
	code, _, body := e.do("GET", "/api/history?q=abc&kind=tab&cursor=9/tab/x", token, "")
	if code != 200 || body != `{"next":"3/tab/t","versions":[{"kind":"tab","id":"t","rev":3,"at":5,"record":{"id":"t"}}]}`+"\n" ||
		h.q != (archive.Query{Text: "abc", Kind: "tab", Cursor: "9/tab/x"}) {
		t.Errorf("history: %d %s %+v", code, body, h.q)
	}
	h.err = archive.ErrBadQuery
	if code, _, _ := e.do("GET", "/api/history?kind=x", token, ""); code != 400 {
		t.Errorf("bad query: %d", code)
	}
	h.err = errors.New("database down")
	if code, _, _ := e.do("GET", "/api/history", token, ""); code != 500 {
		t.Errorf("failure: %d", code)
	}
}
