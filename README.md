# Bookmarks

Your desktop Chrome tabs, synchronized with your phone, and back again.

- **Synchronized tabs:** the browser extension mirrors the tabs of desktop Chrome to your server. The phone app shows them by window. Tap a tab to open it in Chrome. Close a tab on the phone and it closes on the desktop. Add a page on the phone (*Share → Bookmarks*, or **+**) and it opens on the desktop.
- **Recently closed:** closed tabs are kept for 30 days and can be restored from any device.
- **Groups:** save tabs into named groups (from the extension popup, the right-click menu, or the phone), optionally closing them. Open a whole group as tabs again.
- **Offline reading:** mark a group *Available offline*. The server saves a copy of every page at once (no desktop needed). The desktop extension then replaces it with the page as rendered in the browser (logged-in content too). The phone stores the snapshots, so they can be read without a connection.
- **RSS reader:** add RSS/Atom feeds (or import an OPML file) in the *RSS* part of the app. *Refresh* fetches them on the server; add new links to your tabs or to a group one by one, or dismiss them.
- **History (optional):** with PostgreSQL configured, every version of every tab, page, group, feed and entry is kept forever, also after closed and deleted things are cleaned up. The app's *History* screen searches it.
- **Single user, self-hosted:** one Go binary, data in a JSON file and snapshot files.

Chrome on Android has no extensions, and no app can see its tabs. The phone side is therefore an installable web app that holds the synchronized list. It cannot see what you do inside mobile Chrome afterwards (following a link to another page), so share a page to add it. See [SPEC.md](SPEC.md) for the whole design.

## How synchronization behaves

- Every tab with an `http(s)` URL in normal (not incognito) windows is synchronized. Pinned tabs are left out unless you turn them on in the extension options.
- **Quitting the browser closes nothing.** On the next start, the extension pairs the browser's tabs with the server's by URL and opens the missing ones. This works whether or not Chrome is set to *Continue where you left off*. Tabs added on the phone in the meantime appear too.
- A tab closed on one device stays closed even if another device updates it later.
- Tabs from other devices open unloaded (like Chrome's session restore) and load when you switch to them.
- A second computer with the extension mirrors the same session.
- *Pause sync* stops mirroring. On resume, the browser and the server are merged like at a browser start.
- The phone app works offline: changes are kept and sent when the connection is back.

## Installation

### Server (Debian)

Build (requires Go; nothing else is needed):

```sh
make build                      # → bin/bookmarks (web app embedded)
```

To build for another server, cross-compile, e.g. `GOOS=linux GOARCH=arm64 go build -o bin/bookmarks ./cmd/bookmarks`.

1. Install the binary, create the user and the directories:

   ```sh
   sudo install -m 755 bin/bookmarks /usr/local/bin/bookmarks
   sudo adduser --system --group --home /var/lib/bookmarks --shell /usr/sbin/nologin bookmarks
   sudo chmod 700 /var/lib/bookmarks
   sudo install -d -m 750 -o root -g bookmarks /etc/bookmarks
   ```

2. Create the configuration (see [Configuration](#configuration)). Hash the password and paste the hash into `passwordHash`:

   ```sh
   read -rs P && echo "$P" | bookmarks hash-password && unset P   # keeps the password out of shell history
   sudo install -m 640 -o root -g bookmarks config.example.json /etc/bookmarks/config.json
   sudoedit /etc/bookmarks/config.json
   ```

3. Install and start the systemd service ([`deploy/bookmarks.service`](deploy/bookmarks.service); only `/var/lib/bookmarks` is writable):

   ```sh
   sudo install -m 644 deploy/bookmarks.service /etc/systemd/system/bookmarks.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now bookmarks
   journalctl -u bookmarks -f
   ```

4. Put nginx with HTTPS in front ([`deploy/nginx.conf`](deploy/nginx.conf), including the WebSocket location). HTTPS is required for installing the app and for offline mode.

   ```sh
   sudo apt install nginx certbot python3-certbot-nginx
   sudo certbot certonly --nginx -d bookmarks.example.com
   sudo cp deploy/nginx.conf /etc/nginx/sites-available/bookmarks   # set server_name and certificate paths
   sudo ln -s ../sites-available/bookmarks /etc/nginx/sites-enabled/bookmarks
   sudo nginx -t && sudo systemctl reload nginx
   ```

**Update:** build, then `sudo install -m 755 bin/bookmarks /usr/local/bin/bookmarks && sudo systemctl restart bookmarks`. Open apps offer a reload to the new version.

**Backup:** `/var/lib/bookmarks` (`state.json`, `journal.jsonl` and `snapshots/`), and the PostgreSQL database when the history is on.

### History archive (optional)

```sh
sudo apt install postgresql
sudo -u postgres createuser --pwprompt bookmarks
sudo -u postgres createdb --owner bookmarks bookmarks
```

Set `"postgres": "postgres://bookmarks:PASSWORD@localhost/bookmarks?sslmode=disable"` in the config and restart. The table is created on start, and the whole current state is archived first. Changes are written to `journal.jsonl` and copied to PostgreSQL, so nothing is lost while the database is down (it is retried every minute).

### Desktop: the extension

1. `make extension` creates `dist/bookmarks-extension.zip`. Unzip it to a permanent folder, or use the `extension/` folder of the repository directly.
2. Open `chrome://extensions`, turn on *Developer mode*, choose *Load unpacked* and select the folder.
3. The options page opens: enter the server URL, username, password and a device name, then *Connect*.

When you connect, the browser's tabs and the server's tabs are merged: tabs from your other devices open in this browser.

The popup (toolbar icon) shows the status and lets you save the current, selected or all tabs of the window to a group (optionally closing them). It also lists groups (open, offline switch) and recently closed tabs, and can pause synchronization. Right-click a page or a link: *Save to group ▸*.

### Phone: the web app

Open the server's address in Chrome on Android, log in, and choose *Add to Home screen* / *Install app*. Once installed, the app appears in Android's share menu: in Chrome, *Share → Bookmarks* adds the page to the tabs or to a group.

## Configuration

`/etc/bookmarks/config.json` (start from [`config.example.json`](config.example.json)); the path is given by `bookmarks -config`:

| key | default | |
|---|---|---|
| `title` | `Bookmarks` | name in the page title and of the installed app |
| `listen` | `127.0.0.1:8080` | address to listen on (put nginx in front) |
| `dataDir` | — | `state.json` and `snapshots/` |
| `username`, `passwordHash` | — | login (`bookmarks hash-password`) |
| `maxSnapshotMB` | `50` | size limit of one page snapshot (keep nginx `client_max_body_size` at twice this) |
| `retentionDays` | `30` | how long closed tabs and deleted groups/pages are kept |
| `serverSnapshots` | `true` | the server fetches a copy of pages in offline groups itself (pages behind a login or built by JavaScript come out incomplete until the extension captures them) |
| `allowPrivateNetworks` | `false` | let the server fetch pages from `localhost` and private addresses (your LAN); otherwise only public addresses are reached |
| `postgres` | `""` | connection string of the history archive, e.g. `postgres://bookmarks:secret@localhost/bookmarks?sslmode=disable`; empty = no history |
| `insecureCookie` | `false` | allow the session cookie over plain HTTP (development only) |

Devices (each extension and each installed app) are listed in the app's *Settings*, where they can be revoked.

## Development

Requires Go and Node.js.

```sh
npm install && npx playwright install --with-deps chromium
make test    # go vet, Go unit + integration tests, JS unit tests (node --test)
make e2e     # Playwright end-to-end tests: the web app, and the extension loaded into Chromium
```

The history archive tests (Go and e2e) need a PostgreSQL database, e.g. `BOOKMARKS_TEST_POSTGRES=postgres://bookmarks_test:bookmarks_test@localhost/bookmarks_test?sslmode=disable make test e2e`; without it they are skipped. The test database is emptied.

The extension uses copies of the web app's shared modules (`web/static/js/shared/` → `extension/shared/`, `make shared`). A test fails when they differ.
