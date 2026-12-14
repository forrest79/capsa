# Capsa

Your desktop Chrome tabs, synchronized with your phone, and back again.

- **Synchronized tabs:** the browser extension mirrors the tabs of desktop Chrome to your server. The phone app shows them by window. Tap a tab to open it in Chrome. Close (delete) a tab on the phone and it closes on the desktop. Close a tab in the browser and it is removed from the app too; closing a window or the whole browser removes nothing. Add a page on the phone (*Share → Capsa*, or **+**) and the extension shows it on its toolbar icon and in its popup (*Not open in this browser*), where you open the tabs one by one or all at once.
- **Recently removed:** deleted tabs are kept for 30 days and can be restored from any device.
- **Groups:** save tabs into named groups (from the extension popup, the right-click menu, or the phone), optionally closing them. Open a whole group as tabs again.
- **Offline reading:** every page saved in a group is kept offline, nothing to set up. A tab is kept offline only when you ask: *Save offline* in its ⋮ menu in the app, or in the extension's popup (a tab moving to another page stops being saved). The server saves a copy of every page at once (no desktop needed). The desktop extension then replaces it with the page as rendered in the browser (logged-in content too). The phone stores the snapshots, so they can be read without a connection (📄).
- **RSS reader:** add RSS/Atom feeds in the *RSS* part of the app (or import an OPML file in *Settings*). *Refresh* fetches them on the server; save new links one by one to the group chosen in *Settings* (or picked at the first save), or dismiss them.
- **History (optional):** with PostgreSQL configured, every version of every tab, page, group, feed and entry is kept forever, also after closed and deleted things are cleaned up. The app's *History* screen searches it.
- **Single user, self-hosted:** one Go binary, data in a JSON file and snapshot files.

Chrome on Android has no extensions, and no app can see its tabs. The phone side is therefore an installable web app that holds the synchronized list. It cannot see what you do inside mobile Chrome afterwards (following a link to another page), so share a page to add it. See [SPEC.md](SPEC.md) for the whole design.

## How synchronization behaves

- Every tab with an `http(s)` URL in normal (not incognito) windows is synchronized. Pinned tabs are left out unless you turn them on in the extension options.
- **Closing a window or the whole browser removes nothing.** Tabs leave the session when you close them one by one in the browser (the last tab of a window closes the window, so it stays) or with *Delete* (✕ in the app, *Delete* in the popup); they can be restored from *Recently removed*. On the next start, the extension pairs the browser's tabs with the server's by URL; the others are listed in the popup (*Open all* brings them back, also when Chrome is not set to *Continue where you left off*). Reopening a tab not open there links it back, no duplicate.
- A tab deleted on one device stays deleted even if another device updates it later.
- *Open all* opens the tabs unloaded (like Chrome's session restore); they load when you switch to them.
- A second computer with the extension shares the same session: the tabs of the other computer are listed in its popup.
- *Pause sync* stops mirroring. On resume, the browser and the server are merged like at a browser start.
- The phone app works offline: changes are kept and sent when the connection is back.

## Installation

### Server (Debian)

Build (requires Go; nothing else is needed, also not on the server):

```sh
make build                      # → bin/capsa (web app embedded)
```

To build for another server, cross-compile, e.g. `GOOS=linux GOARCH=arm64 go build -o bin/capsa ./cmd/capsa`. Copy `bin/capsa`, `config.example.json` and `deploy/nginx.conf` to the server; the commands below run there.

1. Install the binary, create the user and the directories:

   ```sh
   sudo install -m 755 bin/capsa /usr/local/bin/capsa
   sudo adduser --system --group --home /var/lib/capsa --shell /usr/sbin/nologin capsa
   sudo chmod 700 /var/lib/capsa
   sudo install -d -m 750 -o root -g capsa /etc/capsa
   ```

2. Optional, for the history: create the PostgreSQL database. The database user has the name of the system user, so the app logs in through the local socket without a password (Debian's default `peer` authentication):

   ```sh
   sudo apt install postgresql
   sudo -u postgres createuser capsa
   sudo -u postgres createdb --owner capsa capsa
   ```

   The table is created on start, and the whole current state is archived first. Changes are written to `journal.jsonl` and copied to PostgreSQL, so nothing is lost while the database is down (it is retried every minute). For a database on another server, create the user with `createuser --pwprompt capsa` and use a connection string like `postgres://capsa:PASSWORD@db.example.com/capsa?sslmode=require`.

3. Create the configuration (see [Configuration](#configuration)). Hash the password and paste the hash into `passwordHash`:

   ```sh
   read -rs P && echo "$P" | capsa hash-password && unset P   # keeps the password out of shell history
   sudo install -m 640 -o root -g capsa config.example.json /etc/capsa/config.json
   sudoedit /etc/capsa/config.json
   ```

   ```json
   {
   	"title": "Capsa",
   	"listen": "127.0.0.1:8080",
   	"dataDir": "/var/lib/capsa",
   	"username": "jakub",
   	"passwordHash": "$2a$10$...",
   	"maxSnapshotMB": 50,
   	"retentionDays": 30,
   	"postgres": "host=/var/run/postgresql dbname=capsa sslmode=disable"
   }
   ```

   Leave out `postgres` without the history. Unknown keys are errors, so a typo stops the start.

4. Create the systemd service `/etc/systemd/system/capsa.service` (the same as [`deploy/capsa.service`](deploy/capsa.service)):

   ```sh
   sudo tee /etc/systemd/system/capsa.service > /dev/null <<'EOF'
   [Unit]
   Description=Capsa
   # A local PostgreSQL (history archive) starts first; harmless without it.
   After=network-online.target postgresql.service
   Wants=network-online.target postgresql.service

   [Service]
   User=capsa
   Group=capsa
   ExecStart=/usr/local/bin/capsa -config /etc/capsa/config.json
   Restart=on-failure

   # Hardening: only the data directory is writable.
   NoNewPrivileges=true
   ProtectSystem=strict
   ProtectHome=true
   PrivateTmp=true
   ReadWritePaths=/var/lib/capsa

   [Install]
   WantedBy=multi-user.target
   EOF
   sudo systemctl daemon-reload
   sudo systemctl enable --now capsa
   journalctl -u capsa -f          # "capsa: data in /var/lib/capsa, listening on http://127.0.0.1:8080"
   ```

   - `After`/`Wants=postgresql.service` start a local PostgreSQL first (harmless without it; the app also starts while the database is down).
   - The service runs as `capsa`; the whole file system is read-only for it except `/var/lib/capsa`, home directories are hidden and `/tmp` is private. The PostgreSQL socket still works.
   - `Restart=on-failure` restarts it after a crash; `systemctl stop` shuts it down cleanly (open requests get 10 s).

5. Put nginx with HTTPS in front ([`deploy/nginx.conf`](deploy/nginx.conf), including the WebSocket location). HTTPS is required for installing the app and for offline mode. Keep `client_max_body_size` at twice `maxSnapshotMB`.

   ```sh
   sudo apt install nginx certbot python3-certbot-nginx
   sudo certbot certonly --nginx -d capsa.example.com
   sudo cp deploy/nginx.conf /etc/nginx/sites-available/capsa   # set server_name and certificate paths
   sudo ln -s ../sites-available/capsa /etc/nginx/sites-enabled/capsa
   sudo nginx -t && sudo systemctl reload nginx
   ```

6. Check: open `https://capsa.example.com` and log in. With the history, after a change `sudo -u capsa psql capsa -c 'SELECT count(*) FROM versions'` is above zero and the app's *History* screen finds it.

**Update** from your machine over SSH: put the server into `deploy.mk` (not in git) and run `make deploy`. It builds a static Linux binary, uploads it, replaces `/usr/local/bin/capsa` (the running service keeps the old file until it restarts) and restarts the service, which shuts down gracefully. Open apps offer a reload to the new version.

```sh
echo 'HOST = user@capsa.example.com' > deploy.mk   # optionally also GOARCH = arm64
make deploy
```

On the server itself: build, then `sudo install -m 755 bin/capsa /usr/local/bin/capsa && sudo systemctl restart capsa`.

**Backup:** `/var/lib/capsa` (`state.json`, `journal.jsonl` and `snapshots/`), and the PostgreSQL database when the history is on (`sudo -u postgres pg_dump capsa > capsa.sql`).

### Desktop: the extension

1. `make extension` creates `dist/capsa-extension.zip`. Unzip it to a permanent folder, or use the `extension/` folder of the repository directly.
2. Open `chrome://extensions`, turn on *Developer mode*, choose *Load unpacked* and select the folder.
3. The options page opens: enter the server URL, username, password and a device name, then *Connect*.

When you connect, the browser's tabs and the server's tabs are merged: tabs from your other devices are listed in the popup and counted on the icon; the extension never opens them by itself.

Offline copies are captured from the tabs you have open. Other pages are opened for a moment, one by one, in a minimized window; turn off the option *Capture also pages not open here* to keep the server's copy of them until you open them.

The popup (toolbar icon) shows the status, saves the current tab offline (*Save offline*) or deletes it, lists the tabs not open in this browser (*Open*, *Delete*, *Open all*; their number is on the icon), and lets you save the current, selected or all tabs of the window to a group (optionally closing them). It also lists groups (open, number of captured pages) and recently removed tabs (*Restore*), and can pause synchronization. Right-click a page or a link: *Save to group ▸*.

### Phone: the web app

Open the server's address in Chrome on Android, log in, and choose *Add to Home screen* / *Install app*. Once installed, the app appears in Android's share menu: in Chrome, *Share → Capsa* adds the page to the tabs or to a group.

## Configuration

`/etc/capsa/config.json` (start from [`config.example.json`](config.example.json)); the path is given by `capsa -config`:

| key | default | |
|---|---|---|
| `title` | `Capsa` | name in the page title and of the installed app |
| `listen` | `127.0.0.1:8080` | address to listen on (put nginx in front) |
| `dataDir` | — | `state.json` and `snapshots/` |
| `username`, `passwordHash` | — | login (`capsa hash-password`) |
| `maxSnapshotMB` | `50` | size limit of one page snapshot (keep nginx `client_max_body_size` at twice this) |
| `retentionDays` | `30` | how long closed tabs and deleted groups/pages are kept |
| `allowPrivateNetworks` | `false` | let the server fetch pages from `localhost` and private addresses (your LAN); otherwise only public addresses are reached |
| `postgres` | `""` | connection string of the history archive, e.g. `host=/var/run/postgresql dbname=capsa sslmode=disable` (local socket, no password) or `postgres://capsa:secret@db.example.com/capsa?sslmode=require`; empty = no history |
| `insecureCookie` | `false` | allow the session cookie over plain HTTP (development only) |

Devices (each extension and each installed app) are listed in the app's *Settings*, where they can be revoked.

## Development

Requires Go and Node.js.

```sh
npm install && npx playwright install --with-deps chromium
make test    # go vet, Go unit + integration tests, JS unit tests (node --test)
make e2e     # Playwright end-to-end tests: the web app, and the extension loaded into Chromium
```

The history archive tests (Go and e2e) need a PostgreSQL database, e.g. `CAPSA_TEST_POSTGRES=postgres://capsa_test:capsa_test@localhost/capsa_test?sslmode=disable make test e2e`; without it they are skipped. The test database is emptied.

The extension uses copies of the web app's shared modules (`web/static/js/shared/` → `extension/shared/`, `make shared`). A test fails when they differ.
