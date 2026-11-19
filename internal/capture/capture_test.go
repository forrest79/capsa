package capture

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/forrest79/capsa/internal/store"
)

func ptr[T any](v T) *T { return &v }

func setup(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(t.TempDir(), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	_, _, err = st.Apply("d", []store.Op{
		{Op: "group.put", ID: "g", Name: ptr("G")},
		{Op: "item.put", ID: "ok", Group: ptr("g"), URL: ptr("https://ok.cz/")},
		{Op: "item.put", ID: "bad", Group: ptr("g"), URL: ptr("https://bad.cz/")},
	})
	if err != nil {
		t.Fatal(err)
	}
	return st
}

func tab(st *store.Store, id string) store.Tab {
	for _, t := range st.State().Tabs {
		if t.ID == id {
			return t
		}
	}
	return store.Tab{}
}

func item(st *store.Store, id string) store.Item {
	for _, it := range st.State().Items {
		if it.ID == id {
			return it
		}
	}
	return store.Item{}
}

func TestRunOnce(t *testing.T) {
	st := setup(t)
	calls := map[string]int{}
	w := &Worker{Store: st, Page: func(ctx context.Context, url string) ([]byte, error) {
		calls[url]++
		if url == "https://bad.cz/" {
			return nil, errors.New("down")
		}
		return []byte("<p>" + url + "</p>"), nil
	}}
	w.RunOnce(context.Background())
	if s := item(st, "ok").Snapshot; s == nil || s.Source != store.SourceServer {
		t.Errorf("ok snapshot = %+v", s)
	}
	if item(st, "bad").Snapshot != nil || calls["https://bad.cz/"] != 1 {
		t.Errorf("bad: %d calls", calls["https://bad.cz/"])
	}
	// a failed page is tried MaxAttempts times, then again only after a new recapture request
	for range 3 {
		w.RunOnce(context.Background())
	}
	if calls["https://bad.cz/"] != MaxAttempts || calls["https://ok.cz/"] != 1 {
		t.Errorf("calls = %v", calls)
	}
	time.Sleep(2 * time.Millisecond) // a new wantSnapshot timestamp
	st.Apply("d", []store.Op{{Op: "item.recapture", ID: "bad"}})
	w.RunOnce(context.Background())
	if calls["https://bad.cz/"] != MaxAttempts+1 {
		t.Errorf("after recapture: calls = %v", calls)
	}
}

func TestStaleResultIsDropped(t *testing.T) {
	st := setup(t)
	w := &Worker{Store: st, Page: func(ctx context.Context, url string) ([]byte, error) {
		// the extension uploads its capture while the server is fetching
		st.SaveSnapshot("ext", map[string]string{"https://ok.cz/": "ok", "https://bad.cz/": "bad"}[url], []byte("<p>ext</p>"))
		return []byte("<p>server</p>"), nil
	}}
	w.RunOnce(context.Background())
	for _, id := range []string{"ok", "bad"} {
		if s := item(st, id).Snapshot; s == nil || s.Source != store.SourceExtension {
			t.Errorf("%s snapshot = %+v", id, s)
		}
	}
	if len(w.attempts) != 0 {
		t.Errorf("attempts = %v", w.attempts)
	}
}

func TestRun(t *testing.T) {
	st := setup(t)
	var mu sync.Mutex
	urls := []string{}
	w := &Worker{Store: st, Page: func(ctx context.Context, url string) ([]byte, error) {
		mu.Lock()
		urls = append(urls, url)
		mu.Unlock()
		return []byte("<p>x</p>"), nil
	}}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { w.Run(ctx); close(done) }()
	waitFor(t, func() bool { return item(st, "ok").Snapshot != nil && item(st, "bad").Snapshot != nil })
	// a new item is captured after the change; a tab once saving it offline is asked for
	st.Apply("d", []store.Op{{Op: "item.put", ID: "new", Group: ptr("g"), URL: ptr("https://new.cz/")}})
	waitFor(t, func() bool { return item(st, "new").Snapshot != nil })
	st.Apply("d", []store.Op{{Op: "tab.put", ID: "t", URL: ptr("https://tab.cz/")}, {Op: "tab.recapture", ID: "t"}})
	waitFor(t, func() bool { return tab(st, "t").Snapshot != nil })
	cancel()
	<-done
	mu.Lock()
	defer mu.Unlock()
	if len(urls) != 4 {
		t.Errorf("urls = %v", urls)
	}
}

func TestCancelled(t *testing.T) {
	st := setup(t)
	ctx, cancel := context.WithCancel(context.Background())
	w := &Worker{Store: st, Page: func(ctx context.Context, url string) ([]byte, error) {
		cancel()
		return nil, ctx.Err()
	}}
	w.RunOnce(ctx)
	if len(w.attempts) != 0 {
		t.Errorf("a shutdown counted as a failure: %v", w.attempts)
	}
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	for range 200 {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timeout")
}
