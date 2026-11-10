.PHONY: build test test-go test-js e2e fmt vet extension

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
extension:
	mkdir -p dist && rm -f dist/bookmarks-extension.zip && cd extension && zip -qr ../dist/bookmarks-extension.zip .
