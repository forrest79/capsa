package web

import (
	"io/fs"
	"strings"
	"testing"
)

// Every static file must be precached by the service worker, otherwise the app breaks offline.
func TestServiceWorkerCachesAllFiles(t *testing.T) {
	sw, err := fs.ReadFile(Static, "sw.js")
	if err != nil {
		t.Fatal(err)
	}
	err = fs.WalkDir(Static, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || p == "sw.js" {
			return err
		}
		url := "/" + p
		if p == "index.html" {
			url = "/"
		}
		if !strings.Contains(string(sw), "'"+url+"'") {
			t.Errorf("sw.js does not cache %s", url)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
