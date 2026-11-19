// Package capture fetches snapshots on the server for the tabs and items that need one, so every page gets
// a copy at once, even when no desktop with the extension is running.
package capture

import (
	"context"
	"errors"
	"log"
	"time"

	"github.com/forrest79/capsa/internal/store"
)

// MaxAttempts is how many times a page is tried for one recapture request.
const MaxAttempts = 2

// Timeout limits the capture of one page (with its resources).
const Timeout = 2 * time.Minute

// Worker captures the wanted snapshots one at a time.
type Worker struct {
	Store *store.Store
	Page  func(ctx context.Context, url string) ([]byte, error) // downloads a page as one HTML document

	attempts map[string]attempt // tab or item id → failures
}

type attempt struct {
	want  int64 // the recapture request the failures belong to
	count int
}

// Run captures until ctx is done: at start and after every change of the store.
func (w *Worker) Run(ctx context.Context) {
	changes, unsubscribe := w.Store.Subscribe()
	defer unsubscribe()
	for {
		w.RunOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-changes:
		}
	}
}

// RunOnce captures every wanted snapshot that has not failed MaxAttempts times yet.
func (w *Worker) RunOnce(ctx context.Context) {
	if w.attempts == nil {
		w.attempts = map[string]attempt{}
	}
	tried := map[string]bool{}
	for ctx.Err() == nil {
		req, ok := w.next(tried)
		if !ok {
			return
		}
		tried[req.ID] = true
		pageCtx, cancel := context.WithTimeout(ctx, Timeout)
		html, err := w.Page(pageCtx, req.URL)
		cancel()
		if err == nil {
			_, err = w.Store.SaveServerSnapshot(req.ID, req.URL, html)
		}
		switch {
		case err == nil, errors.Is(err, store.ErrStale):
			delete(w.attempts, req.ID)
		case ctx.Err() != nil:
			return
		default:
			a := w.attempts[req.ID]
			if a.want != req.Want {
				a = attempt{want: req.Want}
			}
			a.count++
			w.attempts[req.ID] = a
			log.Printf("capture: %s: %v (attempt %d)", req.URL, err, a.count)
		}
	}
}

// next returns a wanted snapshot not tried in this run and not given up on.
func (w *Worker) next(tried map[string]bool) (store.SnapshotRequest, bool) {
	for _, req := range w.Store.WantedSnapshots() {
		a, failed := w.attempts[req.ID]
		if tried[req.ID] || failed && a.want == req.Want && a.count >= MaxAttempts {
			continue
		}
		return req, true
	}
	return store.SnapshotRequest{}, false
}
