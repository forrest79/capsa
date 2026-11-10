#!/bin/sh
# Starts a fresh server for the end-to-end tests.
set -e
cd "$(dirname "$0")/../.."
RUN=tests/e2e/.run
rm -rf "$RUN"
mkdir -p "$RUN/data"
go build -o "$RUN/bookmarks" ./cmd/bookmarks
exec "$RUN/bookmarks" -config tests/e2e/config.json
