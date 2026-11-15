#!/bin/sh
# Starts a fresh server for the end-to-end tests. With BOOKMARKS_TEST_POSTGRES, the history archive is on.
set -e
cd "$(dirname "$0")/../.."
RUN=tests/e2e/.run
rm -rf "$RUN"
mkdir -p "$RUN/data"
go build -o "$RUN/bookmarks" ./cmd/bookmarks
node -e '
const fs = require("fs");
const cfg = JSON.parse(fs.readFileSync("tests/e2e/config.json", "utf8"));
if (process.env.BOOKMARKS_TEST_POSTGRES) cfg.postgres = process.env.BOOKMARKS_TEST_POSTGRES;
fs.writeFileSync(process.argv[1], JSON.stringify(cfg));
' "$RUN/config.json"
exec "$RUN/bookmarks" -config "$RUN/config.json"
