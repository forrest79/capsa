.PHONY: build test test-go test-js e2e fmt vet extension shared deploy

# Deployment target, e.g. HOST = user@capsa.example.com (deploy.mk is not in git).
-include deploy.mk
GOARCH ?= amd64

build:
	go build -o bin/capsa ./cmd/capsa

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

# dist/capsa-extension.zip for "Load unpacked" (unzip) or upload to the Chrome Web Store
extension: shared
	mkdir -p dist && rm -f dist/capsa-extension.zip && cd extension && python3 -m zipfile -c ../dist/capsa-extension.zip *

# The extension has a copy of the modules it shares with the web app (checked by tests/js/shared.test.js).
shared:
	cp web/static/js/shared/*.js extension/shared/

# Cross-compile, upload and replace the running binary on HOST, then restart the service.
deploy:
	@test -n "$(HOST)" || { echo 'Set HOST in deploy.mk (HOST = user@server) or run make deploy HOST=user@server'; exit 1; }
	GOOS=linux GOARCH=$(GOARCH) CGO_ENABLED=0 go build -o bin/capsa-deploy ./cmd/capsa
	scp bin/capsa-deploy $(HOST):/tmp/capsa
	ssh -t $(HOST) 'sudo install -m 755 /tmp/capsa /usr/local/bin/capsa && rm /tmp/capsa && sudo systemctl restart capsa && systemctl is-active capsa'
