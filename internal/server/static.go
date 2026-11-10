package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"html/template"
	"io/fs"
	"log"
	"mime"
	"net/http"
)

// DefaultTitle is the application name used when none is configured.
const DefaultTitle = "Bookmarks"

func init() {
	mime.AddExtensionType(".webmanifest", "application/manifest+json")
}

// staticRoutes serves the web app. index.html and the manifest carry the configured title;
// index.html also carries the app version (see appVersion). Every app route (/, /share, …)
// is the same single page.
func (s *Server) staticRoutes(static fs.FS) {
	index := template.Must(template.ParseFS(static, "index.html"))
	version, err := appVersion(static)
	if err != nil {
		panic(err)
	}
	s.version = version
	files := http.FileServerFS(static)

	page := func(w http.ResponseWriter, r *http.Request) {
		appHeaders(w)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		if err := index.Execute(w, struct{ Title, Version string }{s.Title, s.version}); err != nil {
			log.Printf("error: index: %v", err)
		}
	}
	s.mux.HandleFunc("GET /{$}", page)
	s.mux.HandleFunc("GET /share", page)
	s.mux.HandleFunc("GET /manifest.webmanifest", func(w http.ResponseWriter, r *http.Request) {
		s.manifest(w, static)
	})
	s.mux.Handle("GET /", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		appHeaders(w)
		files.ServeHTTP(w, r)
	}))
}

// appVersion identifies the web app files: a hash of all their names and contents.
func appVersion(static fs.FS) (string, error) {
	h := sha256.New()
	err := fs.WalkDir(static, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := fs.ReadFile(static, p)
		if err != nil {
			return err
		}
		h.Write([]byte(p + "\x00"))
		h.Write(b)
		h.Write([]byte("\x00"))
		return nil
	})
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil))[:12], nil
}

// manifest serves the web app manifest with the configured title as the app name.
func (s *Server) manifest(w http.ResponseWriter, static fs.FS) {
	b, err := fs.ReadFile(static, "manifest.webmanifest")
	var manifest map[string]any
	if err == nil {
		err = json.Unmarshal(b, &manifest)
	}
	if err != nil {
		log.Printf("error: manifest: %v", err)
		http.NotFound(w, nil)
		return
	}
	manifest["name"] = s.Title
	manifest["short_name"] = s.Title
	appHeaders(w)
	w.Header().Set("Content-Type", "application/manifest+json")
	json.NewEncoder(w).Encode(manifest)
}

// appHeaders sets caching and the content security policy of the app.
// Favicons of pages come from anywhere; snapshots are framed from /api/snapshots.
func appHeaders(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-cache") // always revalidate; the service worker keeps the offline copy
	w.Header().Set("Content-Security-Policy",
		"default-src 'self'; img-src 'self' data: https: http:; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
}
