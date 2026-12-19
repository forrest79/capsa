// Package server exposes the store over a JSON API, notifies clients over a WebSocket and serves the web app.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/forrest79/capsa/internal/archive"
	"github.com/forrest79/capsa/internal/auth"
	"github.com/forrest79/capsa/internal/feed"
	"github.com/forrest79/capsa/internal/fetch"
	"github.com/forrest79/capsa/internal/mhtml"
	"github.com/forrest79/capsa/internal/store"
)

// CSRFHeader must be sent with every modifying API request. Browsers cannot add custom
// headers to cross-site requests without CORS, which this server never allows.
const CSRFHeader = "X-Capsa"

// CookieName is the session cookie of the web app; it carries the device token.
const CookieName = "capsa_session"

// Chrome limits cookie lifetime to 400 days; the cookie is renewed by /api/status.
const cookieMaxAge = 400 * 24 * 60 * 60

const (
	maxJSONBody   = 16 << 20
	maxImportBody = 64 << 20 // an export with many favicons (data: URLs)
)

// Server handles HTTP requests.
type Server struct {
	store        *store.Store
	auth         *auth.Auth
	Title        string // application name in the page and the manifest
	MaxSnapshot  int64  // bytes
	SecureCookie bool
	Fetch        *http.Client // fetches feeds
	History      History      // the history archive; nil = not configured
	// Done closes open WebSockets (http.Server.Shutdown does not close hijacked connections).
	Done    context.Context
	version string // of the web app files, see appVersion
	mux     *http.ServeMux
}

type ctxKey struct{}

// New creates the HTTP handler.
func New(st *store.Store, a *auth.Auth, static fs.FS) *Server {
	s := &Server{store: st, auth: a, Title: DefaultTitle, MaxSnapshot: 50 << 20, SecureCookie: true, Done: context.Background(), mux: http.NewServeMux(),
		Fetch: fetch.NewClient(false, feedTimeout)}

	s.staticRoutes(static)
	s.mux.HandleFunc("POST /api/login", s.login)
	s.mux.HandleFunc("GET /api/ws", s.websocket)

	s.handle("POST /api/logout", s.logout)
	s.handle("GET /api/status", s.status)
	s.handle("GET /api/state", s.state)
	s.handle("GET /api/changes", s.changes)
	s.handle("POST /api/ops", s.ops)
	s.handle("PUT /api/snapshots/{id}", s.saveSnapshot)
	s.handle("GET /api/snapshots/{id}", s.snapshot)
	s.handle("POST /api/feeds/refresh", s.refreshFeeds)
	s.handle("GET /api/history", s.history)
	s.handle("GET /api/export", s.export)
	s.handle("POST /api/import", s.importData)
	s.handle("GET /api/devices", s.devices)
	s.handle("DELETE /api/devices/{id}", s.deleteDevice)
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if strings.HasPrefix(r.URL.Path, "/api/") {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet && r.Header.Get(CSRFHeader) == "" {
			writeError(w, http.StatusForbidden, "missing "+CSRFHeader+" header")
			return
		}
	}
	s.mux.ServeHTTP(w, r)
}

// handle registers an API endpoint that requires a device token (Authorization header or cookie).
func (s *Server) handle(pattern string, h http.HandlerFunc) {
	s.mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		d, ok := s.authenticate(r)
		if !ok {
			writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		h(w, r.WithContext(context.WithValue(r.Context(), ctxKey{}, d)))
	})
}

func (s *Server) authenticate(r *http.Request) (store.Device, bool) {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		c, err := r.Cookie(CookieName)
		if err != nil {
			return store.Device{}, false
		}
		token = c.Value
	}
	if token == "" {
		return store.Device{}, false
	}
	return s.store.DeviceByToken(auth.HashToken(token))
}

func device(r *http.Request) store.Device {
	d, _ := r.Context().Value(ctxKey{}).(store.Device)
	return d
}

type loginRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
	Device   struct {
		Name string `json:"name"`
		Kind string `json:"kind"`
	} `json:"device"`
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) {
	var req loginRequest
	if !readJSON(w, r, &req) {
		return
	}
	switch err := s.auth.Check(clientIP(r), req.Username, req.Password); err {
	case nil:
	case auth.ErrRateLimited:
		writeError(w, http.StatusTooManyRequests, err.Error())
		return
	default:
		writeError(w, http.StatusUnauthorized, err.Error())
		return
	}
	token, hash := auth.NewToken()
	d, err := s.store.AddDevice(req.Device.Name, req.Device.Kind, hash)
	if s.fail(w, err) {
		return
	}
	if d.Kind == "pwa" {
		s.setCookie(w, token, cookieMaxAge)
	}
	writeJSON(w, map[string]any{"token": token, "device": publicDevice(d)})
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request) {
	s.store.DeleteDevice(device(r).ID)
	s.setCookie(w, "", -1)
	writeJSON(w, map[string]bool{"ok": true})
}

func (s *Server) setCookie(w http.ResponseWriter, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name: CookieName, Value: value, Path: "/", MaxAge: maxAge,
		HttpOnly: true, Secure: s.SecureCookie, SameSite: http.SameSiteLaxMode,
	})
}

func (s *Server) status(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(CookieName); err == nil && r.Header.Get("Authorization") == "" {
		s.setCookie(w, c.Value, cookieMaxAge) // renew
	}
	writeJSON(w, map[string]any{"version": s.version, "title": s.Title, "rev": s.store.Rev(), "device": publicDevice(device(r)),
		"history": s.History != nil})
}

func (s *Server) state(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, s.store.State())
}

func (s *Server) changes(w http.ResponseWriter, r *http.Request) {
	since, err := strconv.ParseInt(r.URL.Query().Get("since"), 10, 64)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid since")
		return
	}
	writeJSON(w, s.store.Changes(since))
}

func (s *Server) ops(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Ops []store.Op `json:"ops"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	rev, skipped, err := s.store.Apply(device(r).ID, req.Ops)
	if s.fail(w, err) {
		return
	}
	if skipped > 0 {
		log.Printf("ops: %s: skipped %d invalid operations", device(r).Name, skipped)
	}
	writeJSON(w, map[string]any{"rev": rev, "skipped": skipped})
}

func (s *Server) saveSnapshot(w http.ResponseWriter, r *http.Request) {
	body := http.MaxBytesReader(w, r.Body, s.MaxSnapshot*2) // MHTML is larger than the result (encoding)
	doc, err := mhtml.Convert(body, s.MaxSnapshot)
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge) || errors.Is(err, mhtml.ErrTooLarge):
		writeError(w, http.StatusRequestEntityTooLarge, "snapshot too large")
		return
	case err != nil:
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	rev, err := s.store.SaveSnapshot(device(r).ID, r.PathValue("id"), doc)
	if s.fail(w, err) {
		return
	}
	writeJSON(w, map[string]any{"rev": rev, "size": len(doc)})
}

// SnapshotCSP keeps snapshots (untrusted HTML) without scripts, in an opaque origin and offline.
const SnapshotCSP = "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; " +
	"img-src data:; style-src 'unsafe-inline' data:; font-src data:; media-src data:; frame-src data:; frame-ancestors 'self'"

func (s *Server) snapshot(w http.ResponseWriter, r *http.Request) {
	f, err := s.store.OpenSnapshot(r.PathValue("id"))
	if s.fail(w, err) {
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Security-Policy", SnapshotCSP)
	io.Copy(w, f)
}

const (
	feedTimeout     = 30 * time.Second // one feed
	feedConcurrency = 4
)

// refreshFeeds fetches the requested feeds (all when no ids are given), a few at a time, and records the results.
func (s *Server) refreshFeeds(w http.ResponseWriter, r *http.Request) {
	var req struct {
		IDs []string `json:"ids"`
	}
	if !readJSON(w, r, &req) {
		return
	}
	sources := s.store.FeedsToFetch(req.IDs)
	results := make([]store.FetchResult, len(sources))
	var wg sync.WaitGroup
	limit := make(chan struct{}, feedConcurrency)
	for i, src := range sources {
		wg.Go(func() {
			limit <- struct{}{}
			defer func() { <-limit }()
			results[i] = s.fetchFeed(r.Context(), src)
		})
	}
	wg.Wait()
	rev, added, err := s.store.FeedsFetched(results)
	if s.fail(w, err) {
		return
	}
	errs := map[string]string{}
	for _, res := range results {
		if res.Err != nil {
			errs[res.Feed] = res.Err.Error()
		}
	}
	writeJSON(w, map[string]any{"rev": rev, "added": added, "errors": errs})
}

func (s *Server) fetchFeed(ctx context.Context, src store.FeedSource) store.FetchResult {
	res := store.FetchResult{Feed: src.ID, URL: src.URL}
	f, err := feed.Fetch(ctx, s.Fetch, src.URL)
	if err != nil {
		res.Err = err
		return res
	}
	res.Title, res.Site = f.Title, f.Site
	for _, e := range f.Entries {
		res.Entries = append(res.Entries, store.FetchedEntry{Key: e.Key, URL: e.URL, Title: e.Title, Summary: e.Summary, Image: e.Image, Published: e.Published})
	}
	return res
}

// History searches the archived versions of records (implemented by archive.Archive).
type History interface {
	History(ctx context.Context, q archive.Query) ([]archive.Version, string, error)
}

func (s *Server) history(w http.ResponseWriter, r *http.Request) {
	if s.History == nil {
		writeError(w, http.StatusNotFound, "no history archive configured")
		return
	}
	p := r.URL.Query()
	list, next, err := s.History.History(r.Context(), archive.Query{Text: p.Get("q"), Kind: p.Get("kind"), Cursor: p.Get("cursor")})
	if errors.Is(err, archive.ErrBadQuery) {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if s.fail(w, err) {
		return
	}
	writeJSON(w, map[string]any{"versions": list, "next": next})
}

// export downloads all live data as capsa-<date>.json (see store.Export).
func (s *Server) export(w http.ResponseWriter, r *http.Request) {
	data := s.store.Export()
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Disposition", `attachment; filename="capsa-`+time.UnixMilli(data.Exported).Format("2006-01-02")+`.json"`)
	enc := json.NewEncoder(w)
	enc.SetIndent("", "\t")
	enc.Encode(data)
}

// importData adds the records of an export file (the body); ?replace=1 deletes all current data first.
func (s *Server) importData(w http.ResponseWriter, r *http.Request) {
	var data store.Export
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxImportBody)).Decode(&data); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	if data.Format != store.ExportFormat || data.Version != store.ExportVersion {
		writeError(w, http.StatusBadRequest, "not a Capsa export file")
		return
	}
	rev, n, err := s.store.Import(device(r).ID, data, r.URL.Query().Get("replace") == "1")
	if s.fail(w, err) {
		return
	}
	writeJSON(w, map[string]any{"rev": rev, "imported": n})
}

func (s *Server) devices(w http.ResponseWriter, r *http.Request) {
	list := []map[string]any{}
	for _, d := range s.store.Devices() {
		pd := publicDevice(d)
		pd["current"] = d.ID == device(r).ID
		list = append(list, pd)
	}
	writeJSON(w, list)
}

func (s *Server) deleteDevice(w http.ResponseWriter, r *http.Request) {
	if s.fail(w, s.store.DeleteDevice(r.PathValue("id"))) {
		return
	}
	writeJSON(w, map[string]bool{"ok": true})
}

func publicDevice(d store.Device) map[string]any {
	return map[string]any{"id": d.ID, "name": d.Name, "kind": d.Kind, "created": d.Created, "lastSeen": d.LastSeen}
}

// clientIP is the address of the client; behind a local proxy (nginx) the forwarded address.
func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		if fwd := r.Header.Get("X-Forwarded-For"); fwd != "" {
			parts := strings.Split(fwd, ",")
			return strings.TrimSpace(parts[len(parts)-1])
		}
	}
	return host
}

func (s *Server) fail(w http.ResponseWriter, err error) bool {
	switch {
	case err == nil:
		return false
	case errors.Is(err, store.ErrNotFound):
		writeError(w, http.StatusNotFound, "not found")
	default:
		log.Printf("error: %v", err)
		writeError(w, http.StatusInternalServerError, "internal error")
	}
	return true
}

func readJSON(w http.ResponseWriter, r *http.Request, v any) bool {
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxJSONBody)).Decode(v); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

// websocket notifies a client of new revisions: {"rev": N} on connect and after every change.
// The web app is authenticated by its cookie (same origin only); the extension sends {"token": "…"} first.
// Clients send anything (a ping) at least every 60 s.
func (s *Server) websocket(w http.ResponseWriter, r *http.Request) {
	_, cookieAuth := s.authenticate(r)
	if cookieAuth && !sameOrigin(r) {
		cookieAuth = false // never trust the cookie from another site
	}
	wsServer(func(c *wsConn) {
		if !cookieAuth {
			var hello struct {
				Token string `json:"token"`
			}
			c.SetReadDeadline(time.Now().Add(10 * time.Second))
			if c.ReadJSON(&hello) != nil || hello.Token == "" {
				return
			}
			if _, ok := s.store.DeviceByToken(auth.HashToken(hello.Token)); !ok {
				c.WriteJSON(map[string]string{"error": "unauthorized"})
				return
			}
		}
		revs, unsubscribe := s.store.Subscribe()
		defer unsubscribe()
		closed := make(chan struct{})
		go func() {
			defer close(closed)
			for {
				c.SetReadDeadline(time.Now().Add(60 * time.Second))
				if c.ReadMessage() != nil {
					return
				}
			}
		}()
		if c.WriteJSON(map[string]int64{"rev": s.store.Rev()}) != nil {
			return
		}
		for {
			select {
			case rev := <-revs:
				if c.WriteJSON(map[string]int64{"rev": rev}) != nil {
					return
				}
			case <-closed:
				return
			case <-s.Done.Done():
				return
			}
		}
	}).ServeHTTP(w, r)
}

func sameOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true // not a browser
	}
	i := strings.Index(origin, "://")
	return i >= 0 && strings.EqualFold(origin[i+3:], r.Host) // host names are case-insensitive
}
