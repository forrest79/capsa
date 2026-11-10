.PHONY: build test test-go test-js e2e fmt vet extension shared

build:
	go build -o bin/bookmarks ./cmd/bookmarks

test: vet test-go test-js

test-go:
	go test ./...

test-js:
	node --test "tests/js/*.test.js"

e2e:
	npx playwright test

vet:
	go vet ./...

fmt:
	gofmt -w cmd internal web

# dist/bookmarks-extension.zip for "Load unpacked" (unzip) or upload to the Chrome Web Store
extension: shared
	mkdir -p dist && rm -f dist/bookmarks-extension.zip && cd extension && python3 -m zipfile -c ../dist/bookmarks-extension.zip *

# The extension has a copy of the modules it shares with the web app (checked by tests/js/shared.test.js).
shared:
	cp web/static/js/shared/*.js extension/shared/
