# Capsa

Desktop Chrome tabs synchronized with the phone, saved groups of pages, offline reading of saved pages (always) and of tabs saved offline on request.
Three parts: a single Go binary (server + embedded web app), the web app (installable PWA, the phone side),
and a Chrome MV3 extension (desktop tab mirroring, snapshots). Specification: `SPEC.md`.

## Development environment

- Requires Go and Node.js (see README, *Development*). Machine-specific setup goes in `CLAUDE.local.md` (not in git).
- Commits go to branch `master`. Every step is one atomic commit.

## Commands (run in the project dir)

- `make test` — Go vet + unit/integration tests and JS unit tests (PostgreSQL tests need `CAPSA_TEST_POSTGRES`, also for `make e2e`)
- `make e2e` — Playwright end-to-end tests (web app and the extension loaded into Chromium)
- `make build` — build `bin/capsa`
- `make shared` — copy the shared JS modules into the extension (a test fails when they differ)
- `make extension` — `dist/capsa-extension.zip`
- `make deploy` — cross-compile, upload to `HOST` from `deploy.mk` (not in git), replace `/usr/local/bin/capsa`, restart the service
- `npm run icons` — render the PNG icons from the SVGs

## Architecture

- `internal/store` — state in `state.json` (atomic writes) + `snapshots/{id}.html` (tabs and items share the embedded `Page` fields; `devices.go` `pageLocked`); operations (`ops.go`) with a global revision; changes since a revision; tombstones purged after `retentionDays`; ignored sites (`ignored.go`: host names whose tabs are never synchronized); speed dial tiles of the extension's new tab page (`dials.go`); export/import of all live data as JSON (`transfer.go`, optionally replacing everything); devices (token hashes)
- `internal/mhtml` — MHTML (from `chrome.pageCapture`) → one self-contained HTML (data: URIs), sanitized with `x/net/html`
- `internal/fetch` — HTTP client refusing non-public addresses (checked in the dialer, unless `allowPrivateNetworks`); `Page` downloads a page and inlines its CSS/images, then sanitizes it like a capture
- `internal/feed` — RSS 2.0 / RSS 1.0 / Atom parsing (`encoding/xml`, any charset); `store/feeds.go` adds new entries on refresh (`POST /api/feeds/refresh`), dedupes by guid per feed, remembers the keys of the last fetch so purged entries never come back
- `internal/archive` — optional PostgreSQL history (`lib/pq`): `store/journal.go` appends every committed revision to `journal.jsonl` (first line = whole state); the archiver copies it into `versions (kind, id, rev, at, by, data jsonb)` (+ the latest version per record in `latest`) and trims it; `GET /api/history` searches `latest`
- `internal/capture` — worker fetching server snapshots (`source: "server"`) for items and tabs saved offline that need one; never replaces an up-to-date extension capture (`store.ErrStale`)
- `internal/server` — JSON API (`X-Capsa` header on modifying requests = CSRF protection), WebSocket `/api/ws` sending `{"rev": N}`, snapshots served with a sandbox CSP, static files
- `internal/auth` — bcrypt password, login rate limit, device tokens (only SHA-256 hashes stored)
- `web/static/js/shared/` — `model.js` (state, the same operation rules as `ops.go`, applied optimistically) and `sync.js` (outbox, pull, WebSocket); **copied** to `extension/shared/`
- `web/static/js/` — plain JS web app, no framework, no bundler; three areas switched in the top bar (Tabs; Bookmarks: groups; RSS: `rss.js` new entries, `feeds.js`), History and Settings (OPML import and export, `opml.js`; data export/import, `transfer.js`) as top bar icons: views in `views/`, offline snapshots in `offline.js` (Cache Storage), service worker `sw.js` (every static file must be listed, checked by a Go test)
- `extension/lib/engine.js` — mirroring: all events and remote changes run in one serialized queue; browser tab id → synced id links in `chrome.storage.session`; reconciliation (`mirror.js` `matchTabs`) after a browser start, login and resume; tabs not open here (`missingTabs`) are only listed (badge, popup) and opened on request; closing a browser tab removes it from the server, closing it with its window (`isWindowClosing`, also a quitting browser) only unlinks it; capture queue over `pages()` (captured from loaded browser tabs; pages not open here in the minimized capture window, never synchronized, unless the `captureClosed` option is off; `needsCapture` also replaces server snapshots)
- `extension/newtab.js` — the new tab page (`chrome_url_overrides`): speed dial tiles (add, edit, drag to reorder), tabs not open here per device (`engine.newTab()`, `openHere` links the new tab to the server tab), groups; pages talk to the service worker by messages (`lib/page.js` `send`)

## Rules

- Operation semantics must stay the same in `internal/store/ops.go` and `web/static/js/shared/model.js`.
- Every kind of stored data is in the data export/import (`internal/store/transfer.go`, `web/static/js/transfer.js`): a new section or record kind must be added there too.
- Raise `version` in `extension/manifest.json` with every change of the extension (Chrome shows it, so an outdated build is visible).
- Closing a single tab in the browser removes it from the server; closing a window or quitting the browser must never remove tabs.
- Clean, simple code; stdlib first. Dependencies: Go `golang.org/x/crypto`, `golang.org/x/net` (+ `golang.org/x/text` for its charset conversion), `github.com/lib/pq` (history archive only); JS: none at runtime (Playwright for tests).
- Every function covered by unit/integration tests, every user scenario by Playwright.
