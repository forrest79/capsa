# Capsa — specification

Keep the open tabs of desktop Chrome synchronized with a phone, save tabs into groups, read saved pages (and tabs saved on request) offline on the phone, and pick new links from RSS feeds.

Single user, self-hosted, same stack and conventions as GoNotes.

## 1. Constraints that shape the design

- **Chrome on Android has no extensions** and no web page or app can read or control its tabs. The phone side is therefore an **installable PWA that holds the synced tab list**: tapping a tab opens it in Chrome; pages get into the list via Android *Share → Capsa*. The PWA cannot see what you do inside Chrome afterwards.
- **Desktop Chrome** runs a **Manifest V3 extension** that sends the browser's tabs to the server and follows changes coming from the server (navigates and closes tabs deleted elsewhere); tabs added elsewhere are listed in its popup and opened on request.
- The **server** is the single source of truth.

## 2. Components

| component | technology | role |
|---|---|---|
| server `capsa` | single Go binary (stdlib + `golang.org/x/crypto`, `golang.org/x/net`, optionally `github.com/lib/pq`), JSON state file, snapshot files | API, realtime notifications, MHTML → HTML conversion, server-side page snapshots, RSS fetching, optional PostgreSQL history archive, serves the PWA |
| PWA | plain JS ES modules, no framework, embedded in the binary | phone UI (works on desktop too), offline |
| extension | MV3, plain JS ES modules, no bundler | desktop tab mirroring, saving to groups, page snapshots |

Deployment exactly like GoNotes: systemd service, nginx with HTTPS in front (required for PWA and service worker), config in `/etc/capsa/config.json`, data in `/var/lib/capsa`.

## 3. Concepts

- **Tabs**: the one shared list of open tabs ("the session"). Every tab belongs to a **window** (a desktop browser window), or to no window when it was added on the phone and no desktop has opened it yet. Closing a tab in a browser removes it from the session, like *Delete* (the app's ✕ / *Close*, the popup's *Delete*, *close after saving* to a group); closing a window or the browser does not.
- **Ignored sites**: host names (e.g. `mail.google.com`, exact match) whose tabs are never synchronized, chosen in the PWA (a tab's ⋮ → *Ignore this site*). Ignoring a site removes its open tabs from the session (desktops keep them open, only unlinked); no tab of it can be added or restored, and a tab navigating there leaves the session. Removing it from the list (Settings) synchronizes the site's open desktop tabs again.
- **Recently removed**: deleted tabs (`closed` set) are kept 30 days and can be restored from any device.
- **Groups**: named, ordered, saved lists of pages (**items**), independent of the open tabs. Saving tabs to a group can optionally close them. One group can be the **RSS group** (`rss` flag, chosen in Settings or at the first save of an entry): it receives the pages saved from feed entries; otherwise it is an ordinary group.
- **Snapshots** (offline copies): every page in a group gets a **snapshot**, a self-contained HTML copy of the page; there is nothing to switch on, unless the group is set to **online only** (the group setting *Keep pages offline*, on by default): then only its pages saved offline on request (*Save offline*) get one. A tab gets one only when asked for (*Save offline*), because tabs include whatever you browse (mail, banking); the request belongs to that page, so a tab navigating elsewhere stops being saved. The server fetches a first copy itself right away; the desktop extension captures the rendered page (logged-in content too) and that copy replaces the server's. The PWA downloads all snapshots of the pages and open tabs kept offline to the phone.
- **Speed dial**: tiles of chosen pages (with an optional icon URL) on the desktop extension's new tab page, the same in every connected browser; not shown in the web app.
- **Feeds** (RSS/Atom): sources added in the PWA. *Refresh* fetches them on the server; new links become **entries**, which you save to the RSS group one by one, or dismiss.
- **History** (optional, PostgreSQL): every version of every tab, group, item, feed and entry is archived forever, also after the tombstones are purged from the live state. The PWA can search it.
- **Device**: each login (extension or PWA) is a device with its own token; devices can be listed and revoked.

## 4. Data model (server)

All ids are client-generated UUIDs (works offline, makes operations idempotent). Every record carries `rev`, the global revision at which it last changed, and `by`, the device that changed it.

```
Tab     { id, url, title, favicon, win, pos, pinned:false, snapshot, wantSnapshot, closed: null|timestamp, created, updated, rev, by }
Window  { id, name, pos, rev }                    // name optional ("Work"), defaults to "Window N"
Group   { id, name, pos, onlineOnly: false, rss: false, deleted: null|timestamp, created, updated, rev, by }
Item    { id, group, url, title, favicon, pos, snapshot: null|{size, captured, source: "extension"|"server"},
          wantSnapshot: null|timestamp, deleted: null|timestamp, created, updated, rev, by }
Feed    { id, url, name, title, site, pos, fetched: timestamp, error, deleted: null|timestamp, created, updated, rev, by }
Entry   { id, feed, guid, url, title, summary, image, published, state: "new"|"added"|"dismissed", created, updated, rev, by }
Ignored { id, host, deleted: null|timestamp, created, updated, rev, by }
Dial    { id, url, title, icon, pos, deleted: null|timestamp, created, updated, rev, by }
Device  { id, name, kind: "extension"|"pwa", tokenHash, created, lastSeen }
```

- `pos` is a float; lists are sorted by `pos`, then `created`.
- `snapshot` and `wantSnapshot` are the same on tabs and items. A snapshot is dropped when the URL changes; a tab's `wantSnapshot` too (a tab navigated). A page is **kept offline** when it is an item of a group that is not `onlineOnly`, or an item or an open tab with `wantSnapshot` set (saved offline on request; an item keeps it when moved to another group). A live page kept offline **needs a snapshot** when it has none; both when `wantSnapshot` is newer than the snapshot. A closed tab keeps its snapshot until it is purged.
- `Dial.icon` is an http(s) or a small `data:image` URL (empty = the page's favicon); `title` empty = the domain.
- `Feed.name` is set by the user (empty = use `title` from the feed document); `site` is the feed's web page. Entries are created by the server only; `summary` is plain text, at most 500 characters; `image` is a preview image URL (empty = none).
- Tombstones (`closed`, `deleted`) are purged after 30 days, and so are the entries of purged feeds and non-new entries older than that which are no longer in their feed's last fetched document (so they never come back as new). The server remembers `purgedRev`; a client asking for changes older than that gets a full reset.
- Storage: `state.json` (atomic write: temp file + fsync + rename, after every accepted batch) and `snapshots/<id>.html` (tab or item id).

## 5. API

Authentication: `Authorization: Bearer <token>`, or the `capsa_session` HttpOnly cookie that carries the same token (the PWA uses the cookie, so iframes and the WebSocket are authenticated automatically). Every modifying request must carry the `X-Capsa` header (CSRF protection: browsers cannot add it to cross-site requests without CORS, which the server never allows).

| method & path | |
|---|---|
| `POST /api/login` `{username, password, device:{name, kind}}` | → `{token, device}`; for `kind: "pwa"` also sets the cookie. Login attempts are rate limited. |
| `POST /api/logout` | revokes the current device |
| `GET /api/state` | → `{rev, tabs, windows, groups, items, feeds, entries, ignored, dials}` (including tombstones) |
| `GET /api/changes?since=<rev>` | → records with `rev > since`, plus `rev`; `{reset: true, …full state}` if `since < purgedRev` |
| `POST /api/ops` `{ops:[…]}` | applies operations in order, → `{rev, skipped}`; invalid operations are skipped (a client never gets stuck retrying them) |
| `GET /api/ws` | WebSocket; the server sends `{"rev": N}` on connect and after every change; the client pulls `/api/changes`. The client may authenticate with a first message `{"token": "…"}`; it pings every 20 s (keeps the MV3 service worker alive) |
| `PUT /api/snapshots/{id}` | id of an open tab or a live item; body: MHTML from `chrome.pageCapture`; converted to one HTML file, stored, `snapshot` set |
| `GET /api/snapshots/{id}` | the snapshot, served with `Content-Security-Policy: sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline' data:; font-src data:; media-src data:; frame-src data:; frame-ancestors 'self'` (no scripts, opaque origin, no network) |
| `POST /api/feeds/refresh` `{ids?:[…]}` | fetches the given feeds (default: all), adds new entries, → `{rev, added, errors}`; a failed feed keeps its error in `feed.error` |
| `GET /api/history?q=&kind=&cursor=` | (PostgreSQL only) → `{versions: [{kind, id, rev, at, record}], next}`: the latest archived version of matching records, newest change first, 100 per page; `kind` = `tab` / `window` / `item` / `group` / `feed` / `entry` / `ignored` / `dial` (default all but windows, ignored sites and speed dials), `q` searches title, name and URL, `cursor` = `next` of the previous page. 404 when no archive is configured |
| `GET /api/export` | → all live data as a download (`capsa-<date>.json`): `{format: "capsa", version: 1, exported, windows, tabs, groups, items, feeds, entries, ignored, dials}`: open tabs and their windows, groups, items, feeds, ignored sites and speed dials not deleted, the entries of those feeds; no snapshots and no tombstones |
| `POST /api/import[?replace=1]` | body: an export file; adds its records in one revision, → `{rev, imported: {tabs, groups, items, feeds, entries, ignored, dials, skipped}}`. With `replace=1`, all live data is deleted first (tabs closed, groups, items, feeds, ignored sites and speed dials deleted, so every device follows: desktops close the tabs that are not in the file). A record whose id is live stays as it is (a feed also when its URL is already there, with the entries of the file), a deleted one comes back with the imported values (keeping its snapshot when the URL is the same); invalid records (bad id or URL, missing group or feed, a tab of an ignored site) are skipped. Without `replace`, imported positions follow the existing records. Snapshots are fetched again (7a) |
| `GET /api/status` | app version, revision, current device, `history: bool` (renews the cookie) |
| `GET /api/devices`, `DELETE /api/devices/{id}` | device management |

### Operations

| op | effect |
|---|---|
| `tab.put {id, url, title, favicon, win, pinned}` | create or update. **Ignored for a closed tab** (closing on another device wins over a late update). A new tab on an ignored site is refused; an open tab navigating to one is closed instead (keeping its last page) |
| `tab.close {id}` | `closed = now` |
| `tab.restore {id}` | `closed = null` (it reappears everywhere; desktops open it); not for a tab of an ignored site |
| `tab.recapture {id}` | `wantSnapshot = now` (open tabs only): *Save offline* / *Capture again*; the server and a desktop capture it |
| `tabs.order {ids:[…]}` | sets `pos` of the given tabs to their index (the desktop sends its full order) |
| `window.put {id, name, pos}` | |
| `group.put {id, name, pos, onlineOnly, rss}` | create or update; `onlineOnly`: its pages are not kept offline unless saved offline; `rss: true` makes it the RSS group (clears the flag on any other group), `false` clears it |
| `group.delete {id}` | deletes the group and its items |
| `item.put {id, group, url, title, favicon, pos}` | create or update (also moves between groups) |
| `item.delete {id}` | |
| `item.recapture {id}` | `wantSnapshot = now`: *Capture again*, or *Save offline* in an online-only group; the server and a desktop capture it (again) |
| `feed.put {id, url, name, pos}` | create or update a feed |
| `feed.delete {id}` | deletes the feed (its entries are hidden and purged with it) |
| `entry.state {id, state}` | `new` / `added` / `dismissed` |
| `site.ignore {id, url}` | ignores the URL's host (nothing new when it is already ignored) and closes the open tabs of ignored sites |
| `site.unignore {id}` | `deleted = now`: the site's tabs are synchronized again |
| `dial.put {id, url, title, icon, pos}` | create or update a speed dial tile (a new one goes last); not for a deleted one |
| `dial.delete {id}` | |

Fields that are not present in a `put` stay unchanged. Within a batch, operations are applied in order and the batch is saved as one revision step per record.

## 6. Desktop extension

### Setup (options page)

Server URL, username, password and device name (default `Chrome on <OS>`) → login → token in `chrome.storage.local`. The extension asks for host permission for the server URL. Settings:

- *Include pinned tabs* (default: off; pinned tabs are usually permanent apps like mail)
- *Open all tabs not open here unloaded* (default: on; *Open all* discards them right after creation, like Chrome's lazy session restore)
- *Capture also pages not open here* (default: on; see Snapshots)
- *Pause sync* (also in the popup)
- *Speed dial tiles per row on the new tab page* (default: automatic, as many as fit; or 3–12, filling the row; this browser only)

### What is synced

Tabs with `http(s)` URLs in normal (not incognito) windows, except tabs of ignored sites. Tabs on other schemes (`chrome://`, new tab page, …) are not synced until they navigate to an `http(s)` page. Tabs in the extension's own capture window are never synced.

### Mirroring — local → server

All event handling runs through one serialized queue, so the extension's own actions never echo back as new operations.

- Tab created, or navigated to a new URL, title or favicon → `tab.put` (debounced 500 ms per tab).
- Tab moved, attached or detached → `tabs.order` (and `tab.put` with the new `win`), debounced 1 s.
- Tab closed → `tab.close` (not while paused).
- Tab closed with its window (`isWindowClosing`: a closed window, its last tab closed, a quitting browser) → nothing is sent: the tab stays in the session and is only **not open here** any more. A closed window cannot be told from a quitting browser.
- A new local tab showing the URL (ignoring `#fragment`) of a tab not open here (e.g. one of a closed window) is linked to that server tab instead of adding a duplicate (one of the same window first).
- Tab pinned with *Include pinned tabs* off → it leaves the session (`tab.close`).
- Tab navigated to an ignored site → it leaves the session (`tab.close`), the browser tab stays open.
- Operations go to an outbox in `chrome.storage.local` and are sent immediately, or retried when the server is reachable again (offline work is kept).

### Mirroring — server → local

On every `{"rev"}` notification (and every 5 minutes via `chrome.alarms` as a fallback), pull the changes and apply them:

- open tab deleted elsewhere → close the local tab; removed because its site is ignored → only unlinked, the local tab stays open
- ignored sites changed → the local tabs not linked yet are synchronized (a site no longer ignored)
- new or restored tab not open locally → **not opened**: the open server tabs without a local tab are the **tabs not open here**; their number is shown on the toolbar icon (badge) and the popup lists them
- URL changed by another device, with no pending local operation for that tab → navigate the local tab

Tabs not open here are opened from the popup: *Open* opens one in the background (loaded) in the window mapped to its `win`, else in the last focused window; *Open all* opens all of them, the tabs of another known desktop window in a new window (so its windows come back), unloaded when the option is on — discarded as soon as their URL is committed (discarding earlier would lose the URL).

### Browser start and first install (reconciliation)

Tab ids change across browser restarts, so the extension pairs local tabs with server tabs again:

1. Send the outbox.
2. Pull the full state.
3. Match local tabs to open server tabs by URL (ignoring `#fragment`), first within the same window, then globally. Matched tabs are linked.
4. Unmatched local tabs → `tab.put` (new in the session).
5. Unmatched open server tabs → listed as not open here (*Open all* brings them back, also when Chrome isn't set to *Continue where you left off*).

A second desktop computer merges the same way and shares the same session: the tabs of the other computer are listed as not open here. Resuming after *Pause sync* reconciles the same way.

### Popup

- Status: connected / offline / paused, number of synced tabs, pending operations
- **This tab**: whether the active tab is saved offline; *Save offline* (or *Capture again*) captures it right away from the loaded tab; *Delete* removes it from the session and closes it
- **Not open in this browser (n)**: the tabs not open here, each with *Open* and *Delete*; *Open all*
- **Save to group**: current tab / selected (highlighted) tabs / all tabs in the window → existing or new group; *close after saving* checkbox (closes and deletes the tabs). The saved pages are captured immediately while their tabs are loaded.
- Groups: open all items as tabs (in this window / a new window), number of captured pages
- Recently removed: *Restore* (it is opened here too)
- Link to the web app

Context menu on pages and links: *Save to group ▸ (groups…, New group…)*; *New group…* opens the popup to ask for the name. *Add to speed dial* adds the page (or the link) as a tile.

### New tab page

The extension replaces the browser's new tab page (`chrome_url_overrides`). It is drawn from the extension's local state (works offline) and follows every change at once.

- Header: *Capsa* opens the web app, the connection status, + (add a speed dial tile), *Options* (a gear icon); *Set up* when not connected
- **Speed dial**: the tiles (icon and title; a click opens the page in this tab); when there are none, a hint how to add them. + in the header and ✎ (edit) open a dialog: URL (`https://` is added when missing; web pages only), title (empty = the domain), icon URL (empty = the page's own large icon: the SVG, `apple-touch-icon` or sized icons its HTML declares, then `/apple-touch-icon.png`, found by fetching the page once and kept a week on this device; an icon that fails to load is replaced by the next one, the last being the small icon the browser has for the page, through the `favicon` permission); *Delete* in the edit dialog. Tiles are reordered by dragging (a line shows where the tile lands) or with *Move left* / *Move right* in the edit dialog, which stays open (`dial.put pos`, between the neighbours)
- Two columns (one on a narrow window), filling the rest of the window: the page never scrolls, a longer list scrolls inside its box (device names stay on top):
  - **Other tabs**: the tabs not open in this browser, in sections per device (named from `GET /api/devices`), the phone's last; each device's *Open all* (an icon) opens its tabs here like the popup's *Open all*. A click opens the tab in this tab, which takes the server tab over (no duplicate); with a modifier key the browser opens a new tab, which takes it over by its URL; × (shown on hover) removes a tab from the session (it goes to *Recently removed*)
  - **Groups**: name · number of pages, collapsible with a +/− box (remembered), with their pages as links; *Open all* (an icon) opens the pages in new tabs; × (shown on hover) deletes a page from its group

### Snapshots (capture)

- `chrome.pageCapture.saveAsMHTML(tab)` → `PUT /api/snapshots/{id}`. MHTML captures the rendered page with its CSS, images and fonts, including logged-in content.
- Pages kept offline (items, tabs saved offline) that need a snapshot, and those whose snapshot came from the server, go to a **capture queue** (tabs first). A synced tab is captured from its own browser tab once that has loaded (a tab still loading waits; a finished load runs the queue again). Other pages open in a loaded tab are captured from there. Otherwise, with the option *Capture also pages not open here* (default: on), it's opened in a minimized *capture window* (one page at a time, 3 s after load, 60 s timeout), captured and closed; with the option off it keeps the server's copy until you open it.
- A failed capture is retried at most 3 times. The popup shows per group the number of pages, *online only*, the captured pages of those kept offline and the failed ones.

## 7. Server: MHTML → HTML

Parse the MIME multipart (`mime/multipart`, quoted-printable and base64 parts). Take the main HTML part. Replace references to other parts (`cid:` and `Content-Location` URLs, in HTML and CSS, recursively for frames) with `data:` URIs. Remove `<script>`, `on*` attributes and `<meta http-equiv=refresh>`. Add `<base target="_blank">` so links open in the browser. Size limit `maxSnapshotMB` (default 50).

## 7a. Server-side snapshots

When a page kept offline needs a snapshot (items first), the server fetches the page right away, so a copy exists even when no desktop is running:

- `GET` the URL (generic user agent, 30 s timeout, redirects followed, `text/html` only); the charset is converted to UTF-8.
- Stylesheets (`<link rel=stylesheet>`, `@import`, recursively), images (`src`, the first `srcset` candidate, lazy-loading `data-src`), `url(…)` in CSS and `style` attributes, and video posters are fetched and inlined as `data:` URIs. Frames are dropped. The result is sanitized exactly like an MHTML capture. The whole snapshot is limited by `maxSnapshotMB`.
- Saved with `source: "server"`. A server snapshot never replaces an extension snapshot that is up to date (captured after `wantSnapshot`), nor one taken while the URL changed (or the tab was closed).
- One page at a time; a failed page is tried at most twice per `wantSnapshot` (logged).
- The server never connects to loopback, private, link-local or otherwise non-public addresses (checked for every connection, so redirects and DNS cannot get around it) unless `allowPrivateNetworks` is set. The same rule applies to feeds.

Limits: pages behind a login and pages rendered by JavaScript come out incomplete; the extension's capture replaces them.

## 7b. Feeds

- RSS 2.0, RSS 1.0 (RDF) and Atom, parsed with `encoding/xml` (any charset). Relative links are resolved against the feed URL; entries without an `http(s)` link are skipped. The entry key is `guid` / Atom `id`, or the link. The preview image is the first of: `media:thumbnail`, an image `media:content` (also in `media:group`), an image enclosure, `itunes:image`, the first `<img>` of the content (tracking pixels and `data:` skipped, relative to the entry link).
- Refresh fetches at most 4 feeds at once. New keys become `new` entries; known ones are left alone (titles are not updated), except that an entry without an image gets one. The feed's `title`, `site`, `fetched` and `error` are updated.
- Fetching is only done on request (*Refresh* in the PWA, and right after a feed is added).

## 7c. History archive (optional PostgreSQL)

With `postgres` set in the config:

- Every committed revision (operations, snapshots, refresh) appends its changed records to `journal.jsonl` in the data directory (fsynced, before `state.json` is replaced). The first start with the archive enabled writes the whole current state to the journal.
- A background archiver copies the journal into PostgreSQL and then removes the copied lines; it retries every minute, so the app keeps working when PostgreSQL is down.
- Table `versions (kind, id, rev, at, by, data jsonb, primary key (kind, id, rev))` with every version and table `latest (kind, id, rev, at, data, primary key (kind, id))` with the latest one (searched by the history; filled from `versions` when it is new), created on first use (the server starts even when PostgreSQL is down). Records are kept forever; purging only affects `state.json`. Snapshot files are not archived.

## 8. PWA (phone)

Installable (manifest, service worker, HTTPS), light/dark theme following the system by default, or chosen per device in Settings (System / Light / Dark), usable on desktop as well.

### Screens

Three sections, switched in the top bar: **Tabs**, **Bookmarks** (Groups) and **RSS** (bottom navigation: New, Feeds). A section with a single page (Tabs, Bookmarks) has no bottom navigation. **History** (when the archive is configured, clock icon) and **Settings** (gear icon), pages for the whole app, open from the icons in the top bar next to the online/offline status (the bottom navigation of the current section stays).

- **Tabs**: one section per desktop device (the device that created the tab's window, by its device name: "Chrome on Windows · 23 tabs"; *Desktop* for a revoked device), then *From phone* at the bottom. Each row shows the favicon, title and domain. Tapping opens the URL in Chrome; 📄 opens the snapshot of a tab saved offline (*saving offline…* until it exists). The × button or a swipe closes the tab, with an *Undo* snackbar; ⋮ offers open, read the snapshot, save to group, copy link, *Save offline* (or *Capture again*), *Ignore this site* (its tabs leave, with *Undo*). A filter field searches title and URL. **Select mode** (the *Select* button) lets you close the tabs or save them to a group. **+** adds a URL. *Recently removed* sits at the bottom (restore; a tab of an ignored site shows *ignored site* instead).
- **Groups**: list with item count and offline state (✓ all downloaded / n of m / capturing; *Online only* for an online-only group without pages saved offline). The group view shows the offline state (*Offline: n of m on this device · k waiting for capture · j as the server's copy*; of an online-only group *Online only: pages are kept offline only when saved offline*, followed by the state of those saved offline, which are marked *saved offline*) and its items: tapping opens online, 📄 opens the snapshot. Item actions: move to tabs (it appears on the desktop), move to another group (existing or new, with *Undo*; the snapshot goes with it), remove, capture again (*Save offline* for a page of an online-only group not saved offline). Group actions: *Online only (do not keep pages offline)* / *Keep pages offline* (with *Undo*), rename, delete, *Open all as tabs* (sends all items to the session).
- **Reader**: the snapshot in a sandboxed iframe (`sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"`) with a top bar (back, title, open original). `allow-same-origin` is needed only so the service worker can answer the request offline (Chrome bypasses service workers for opaque-origin frames); scripts never run (no `allow-scripts`) and the response's CSP `sandbox` makes the document's origin opaque.
- **History**: search field and kind filter (tabs, pages in groups, groups, feeds, entries); each result shows its title, URL, kind, state (open / closed / deleted, or the group) and the time of its last change. Tapping opens the URL; ⋮ offers *Send to tabs*, *Save to group*, copy link. Online only; more results load at the bottom.
- **RSS · New**: new entries of all feeds, newest first, filterable by feed: a filter button in the toolbar (highlighted while a feed is picked; only with 2+ feeds) opens the feed chips with counts, picking one closes them (one swipeable row on touch, wrapped on desktop); the heading shows the picked feed. Each row: title, feed name, date, summary (two lines), preview image (when the feed has one; hidden when it does not load). Tapping opens the link. Large buttons below: **Save** (to the RSS group; when none is chosen, the first save asks for one (existing or new), which becomes it; entry → `added`), **✕ Dismiss** (with *Undo*). Toolbar: **Refresh** (online only, shows the number of new entries and errors), **Dismiss all** (the shown entries, with *Undo*). *Done* at the bottom lists the last 100 saved or dismissed entries (can be set back to new).
- **RSS · Feeds**: list (name, site, number of new entries, last fetch, error), **Add feed** (URL, optional name; refreshed at once), rename, delete.
- **Settings**: devices (revoke), theme, ignored sites (*Remove* synchronizes a site again), RSS: **Save entries to group** (the RSS group, or *Choose when saving*), **Import OPML** (a file of RSS feeds; feeds whose URL is already present are skipped), **Export OPML** (downloads `capsa-feeds.opml` with all feeds, for another reader; only with feeds), **Data**: *Export data* (downloads the export file), *Import data* (an export file; *Delete all current data before importing* checkbox; a dialog says what the file holds, and with the checkbox that all current data is deleted, before anything is imported; online only), offline copies on the phone (n of m pages kept offline in groups and tabs saved offline), storage used, logout.
- **Share target** (`share_target` in the manifest): sharing a page from Chrome opens a small sheet: *Add to tabs* (default) or *Save to group ▸*. The URL is taken from `url`, or extracted from `text` (Android Chrome often puts it there).

### Offline

- The service worker caches the app shell. State and the outbox live in IndexedDB. The UI renders from local state with pending operations applied, so everything works offline (close, save to group, add, restore) and syncs on reconnect.
- The snapshots of all pages kept offline (in groups, except pages of online-only groups not saved offline) and of open tabs saved offline are stored in Cache Storage (`navigator.storage.persist()` is requested). They're downloaded when a snapshot appears or changes, and removed when the tab is closed, the page deleted or its group set to online only.
- Realtime: WebSocket while the app is open, plus a pull on start, on focus and on reconnect.

## 9. Security

- Single user, bcrypt password hash (`capsa hash-password`), random 256-bit device tokens; only SHA-256 hashes are stored.
- Cookie `HttpOnly; Secure; SameSite=Lax`, renewed by `/api/status` (Chrome caps cookies at 400 days); `insecureCookie` for development only. Modifying API calls must carry the `X-Capsa` header (CSRF protection). The WebSocket accepts the cookie only from the same origin; the extension authenticates with its token as the first message.
- Snapshots are untrusted HTML: served with a sandbox CSP and shown in a sandboxed iframe, so they never run with the app's origin.
- Login rate limit: 5 failures per minute per IP.

## 10. Configuration

```json
{
  "title": "Capsa",
  "listen": "127.0.0.1:8080",
  "dataDir": "/var/lib/capsa",
  "username": "me",
  "passwordHash": "output of: capsa hash-password",
  "maxSnapshotMB": 50,
  "retentionDays": 30,
  "allowPrivateNetworks": false,
  "postgres": "",
  "insecureCookie": false
}
```

- The server always fetches snapshots (7a). An old `serverSnapshots` key is accepted and ignored.
- `allowPrivateNetworks`: let the server fetch pages and feeds from loopback and private addresses.
- `postgres`: connection string of the history archive (`postgres://user:pass@host/db?sslmode=disable`, or `host=/var/run/postgresql dbname=capsa sslmode=disable` for the local socket); empty = no archive.

## 11. Testing

- Go: unit tests (state and operations, changes and reset, MHTML conversion, page fetching and inlining against `httptest` servers, the address filter, feed parsing, journal, auth) and HTTP integration tests. PostgreSQL tests run when `CAPSA_TEST_POSTGRES` holds a connection string, otherwise they are skipped.
- JS: `node --test` for the pure modules (reconciliation and matching, outbox, URL extraction from shared text, op application, feed and entry helpers, OPML parsing and export, export files).
- Playwright e2e: the PWA (login, tabs, groups, offline reader of tabs and pages, share target, offline edits). The extension is loaded into Chromium together with the PWA: a tab opened in the browser appears in the PWA; closing it in the browser removes it, closing its window keeps it (listed as not open here, reopening links it back); a tab added elsewhere is only listed (badge, popup) until opened; deleting it in the PWA closes it in the browser; the popup opens, deletes and restores tabs; a tab is saved offline from the popup only, navigating drops it; save to a group → snapshot → readable offline; an online-only group keeps only pages saved offline; a server snapshot is replaced by the extension's. RSS: add a feed (served by the test server), refresh, save an entry to the RSS group (picked at the first save, changed in Settings), dismiss with undo, OPML import and export. Data: import into the current data (after confirming; cancel imports nothing), export and import back replacing the data. History: search and send to tabs (with `CAPSA_TEST_POSTGRES`).

## 12. Out of scope (v1)

- Reordering tabs from the phone (the desktop order is shown).
- Chrome's native tab groups (colors / collapsed state).
- Tracking navigation inside mobile Chrome (impossible without an extension).
- Multiple users.
- Firefox/Edge Android extension (the extension is plain MV3, so it may work later).

## 13. Implementation steps

All implemented:

1. Go skeleton: config, `hash-password`, auth and devices, JSON store
2. State, operations, changes, purge + API
3. WebSocket notifications
4. MHTML → HTML conversion + snapshot API
5. PWA: shell, login, tabs screen, outbox/IndexedDB, realtime
6. PWA: groups, share target, settings
7. PWA: offline groups and reader
8. Extension: options/login, sync engine (mirroring both ways, reconciliation)
9. Extension: popup, context menu, save to group
10. Extension: capture queue + snapshots
11. Deployment files and README
12. Server-side snapshots (fetching with the address filter, inlining, `source`, the extension replacing server snapshots)
13. Feeds on the server (records, operations, parsing, refresh API)
14. RSS in the PWA (sections, New, Feeds, OPML import and export)
15. History archive (journal, PostgreSQL archiver, history API and screen)
16. Export and import of all data (JSON) in Settings
