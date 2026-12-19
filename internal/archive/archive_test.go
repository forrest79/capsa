package archive

import (
	"context"
	"encoding/json"
	"os"
	"testing"
	"time"

	"github.com/forrest79/capsa/internal/store"
)

func ptr[T any](v T) *T { return &v }

// open connects to the test database (CAPSA_TEST_POSTGRES) with an empty table, or skips the test.
func open(t *testing.T) *Archive {
	t.Helper()
	dsn := os.Getenv("CAPSA_TEST_POSTGRES")
	if dsn == "" {
		t.Skip("CAPSA_TEST_POSTGRES is not set")
	}
	a, err := Open(dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.Close() })
	if err := a.init(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := a.db.Exec("TRUNCATE versions, latest"); err != nil {
		t.Fatal(err)
	}
	return a
}

// An unreachable database: nothing is lost, the journal stays for the next attempt.
func TestUnreachable(t *testing.T) {
	a, err := Open("postgres://nobody@127.0.0.1:1/x?sslmode=disable&connect_timeout=1")
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	st, _ := store.Open(t.TempDir(), time.Hour)
	st.EnableJournal()
	if err := a.Ship(context.Background(), st); err == nil {
		t.Error("shipping to an unreachable database succeeded")
	}
	if _, n, _ := st.ReadJournal(); n != 1 {
		t.Errorf("journal lines = %d", n)
	}
	if _, _, err := a.History(context.Background(), Query{}); err == nil {
		t.Error("history from an unreachable database")
	}
	if _, _, err := a.History(context.Background(), Query{Kind: "device"}); err != ErrBadQuery {
		t.Errorf("bad kind: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { a.Run(ctx, st); close(done) }()
	time.Sleep(50 * time.Millisecond)
	cancel()
	<-done
}

func TestShipAndHistory(t *testing.T) {
	a := open(t)
	ctx := context.Background()
	st, err := store.Open(t.TempDir(), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	st.Apply("d", []store.Op{{Op: "tab.put", ID: "t1", URL: ptr("https://first.cz/"), Title: ptr("First page")}})
	if err := st.EnableJournal(); err != nil {
		t.Fatal(err)
	}
	st.Apply("d", []store.Op{
		{Op: "tab.put", ID: "t1", Title: ptr("First page renamed")},
		{Op: "group.put", ID: "g", Name: ptr("Reading 100%")},
		{Op: "item.put", ID: "i", Group: ptr("g"), URL: ptr("https://item.cz/"), Title: ptr("An item")},
		{Op: "dial.put", ID: "d", URL: ptr("https://dial.cz/"), Title: ptr("A dial")},
	})
	st.Apply("d", []store.Op{{Op: "tab.close", ID: "t1"}, {Op: "group.delete", ID: "g"}})
	if err := a.Ship(ctx, st); err != nil {
		t.Fatal(err)
	}
	if e, n, _ := st.ReadJournal(); len(e) != 0 || n != 0 {
		t.Errorf("journal not trimmed: %d", n)
	}
	if err := a.Ship(ctx, st); err != nil { // nothing to do
		t.Fatal(err)
	}
	var count int
	a.db.QueryRow("SELECT count(*) FROM versions WHERE kind = 'tab' AND id = 't1'").Scan(&count)
	if count != 3 {
		t.Errorf("tab versions = %d", count)
	}
	a.db.QueryRow("SELECT count(*) FROM versions WHERE kind = 'dial' AND id = 'd'").Scan(&count)
	if count != 1 {
		t.Errorf("dial versions = %d", count)
	}
	// shipping the same versions again (a crash before the trim) adds nothing
	all := st.State()
	if err := a.Write(ctx, []store.JournalEntry{{Changes: all, At: 1}}); err != nil {
		t.Fatal(err)
	}
	a.db.QueryRow("SELECT count(*) FROM versions").Scan(&count)
	if count != 7 { // tab ×3, group ×2, item ×2
		t.Errorf("versions = %d", count)
	}

	list, next, err := a.History(ctx, Query{})
	if err != nil || next != "" || len(list) != 3 {
		t.Fatalf("History = %v %q %v", list, next, err)
	}
	var tab store.Tab
	json.Unmarshal(list[0].Record, &tab)
	if list[0].Kind != "group" && list[0].Kind != "tab" || tab.ID == "t1" && (tab.Closed == 0 || tab.Title != "First page renamed") {
		t.Errorf("latest = %+v %+v", list[0], tab)
	}
	for q, want := range map[Query]int{
		{Text: "renamed"}:                1,
		{Text: "item.cz"}:                1,
		{Text: "100%"}:                   1,
		{Text: "1_0"}:                    0,
		{Text: "first", Kind: "item"}:    0,
		{Kind: "tab"}:                    1,
		{Kind: "window"}:                 0,
		{Text: "page", Kind: "tab"}:      1,
		{Text: "nothing like this"}:      0,
		{Text: "READING", Kind: "group"}: 1,
	} {
		if list, _, err := a.History(ctx, q); err != nil || len(list) != want {
			t.Errorf("%+v: %d results, %v", q, len(list), err)
		}
	}
	for _, bad := range []Query{{Kind: "device"}, {Cursor: "x"}, {Cursor: "1/tab"}} {
		if _, _, err := a.History(ctx, bad); err != ErrBadQuery {
			t.Errorf("%+v: %v", bad, err)
		}
	}
}

// An archive from before the latest table: it is filled from versions once.
func TestLatestFilled(t *testing.T) {
	a := open(t)
	ctx := context.Background()
	for rev, title := range map[int]string{1: "old", 2: "new"} {
		if _, err := a.db.Exec(`INSERT INTO versions (kind, id, rev, at, by, data) VALUES ('tab', 't', $1, now(), 'd', $2)`,
			rev, `{"id":"t","title":"`+title+`"}`); err != nil {
			t.Fatal(err)
		}
	}
	a.ready = false
	if err := a.init(ctx); err != nil {
		t.Fatal(err)
	}
	list, _, err := a.History(ctx, Query{})
	if err != nil || len(list) != 1 || list[0].Rev != 2 {
		t.Fatalf("History = %v %v", list, err)
	}
	// an older version written later does not replace the latest one
	if err := a.Write(ctx, []store.JournalEntry{{At: 1, Changes: store.Changes{Tabs: []store.Tab{{ID: "t", Rev: 1}}}}}); err != nil {
		t.Fatal(err)
	}
	if list, _, _ := a.History(ctx, Query{Text: "new"}); len(list) != 1 {
		t.Errorf("latest replaced by an older version: %v", list)
	}
}

func TestPaging(t *testing.T) {
	a := open(t)
	ctx := context.Background()
	var tabs []store.Tab
	for i := range PageSize + 5 {
		tabs = append(tabs, store.Tab{ID: "t" + string(rune('A'+i/26)) + string(rune('a'+i%26)), URL: "https://x.cz/", Rev: int64(1 + i/10)})
	}
	if err := a.Write(ctx, []store.JournalEntry{{Changes: store.Changes{Tabs: tabs}, At: time.Now().UnixMilli()}}); err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	cursor := ""
	for page := 0; ; page++ {
		list, next, err := a.History(ctx, Query{Cursor: cursor})
		if err != nil {
			t.Fatal(err)
		}
		for _, v := range list {
			if seen[v.ID] {
				t.Errorf("%s twice", v.ID)
			}
			seen[v.ID] = true
		}
		if next == "" {
			break
		}
		if page > 2 {
			t.Fatal("too many pages")
		}
		cursor = next
	}
	if len(seen) != PageSize+5 {
		t.Errorf("%d results", len(seen))
	}
}

func TestRun(t *testing.T) {
	a := open(t)
	st, _ := store.Open(t.TempDir(), time.Hour)
	st.EnableJournal()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { a.Run(ctx, st); close(done) }()
	st.Apply("d", []store.Op{{Op: "tab.put", ID: "live", URL: ptr("https://live.cz/")}})
	for range 200 {
		if list, _, _ := a.History(context.Background(), Query{Text: "live.cz"}); len(list) == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	<-done
	if list, _, _ := a.History(context.Background(), Query{Text: "live.cz"}); len(list) != 1 {
		t.Error("not archived while running")
	}
}
