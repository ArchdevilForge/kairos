.PHONY: build vet test test-race lint fmt-check mod-check vuln check check-fast check-python check-all cover cover-check cross-check

# 仍留在本仓的 Python: tools/research 研究查询与评测层。其它已回到独立仓。
PYTHON_PROJECTS := tools/research

# Platforms the release workflow ships. Keep in sync with the matrix in
# .github/workflows/release.yml.
RELEASE_PLATFORMS ?= linux/amd64 windows/amd64 darwin/arm64

GOLANGCI_LINT ?= $(shell command -v golangci-lint 2>/dev/null || echo $(HOME)/go/bin/golangci-lint)
GOVULNCHECK ?= $(shell command -v govulncheck 2>/dev/null || echo $(HOME)/go/bin/govulncheck)
COVERAGE_MIN ?= 70
COVER_PACKAGES := $(shell go list ./internal/... | grep -v '/types$$')

build:
	go build ./...

vet:
	go vet ./...

test:
	go test ./...

test-race:
	go test -race -count=1 ./...

lint:
	$(GOLANGCI_LINT) run ./...

fmt-check:
	@files=$$(gofmt -l cmd internal); \
	if [ -n "$$files" ]; then \
		echo "gofmt needed on:"; echo "$$files"; exit 1; \
	fi

mod-check:
	go mod verify
	go mod tidy -diff

vuln:
	$(GOVULNCHECK) ./...

# cross-check builds the ./cmd/kairosd sidecar for every release target with
# CGO_ENABLED=0, matching .github/workflows/release.yml so packaging failures
# surface at PR time instead of at tag time.
cross-check:
	@set -e; \
	for platform in $(RELEASE_PLATFORMS); do \
		os=$${platform%/*}; arch=$${platform#*/}; \
		CGO_ENABLED=0 GOOS=$$os GOARCH=$$arch go build -trimpath -o /dev/null ./cmd/kairosd \
			|| { echo "FAIL: kairosd for $$os/$$arch"; exit 1; }; \
		echo "  ok $$os/$$arch (./cmd/kairosd)"; \
	done

COVER_PKG_LIST := $(shell echo $(COVER_PACKAGES) | tr ' ' ',')

cover:
	go test $(COVER_PACKAGES) -coverpkg=$(COVER_PKG_LIST) -coverprofile=coverage.out -covermode=atomic
	@go tool cover -func=coverage.out | tail -1

cover-check: cover
	@pct=$$(go tool cover -func=coverage.out | awk '/^total:/ {gsub(/%/,""); print $$3}'); \
	echo "internal coverage: $$pct% (min $(COVERAGE_MIN)%)"; \
	awk -v p="$$pct" -v m="$(COVERAGE_MIN)" 'BEGIN { if (p+0 < m+0) { exit 1 } }'

# 每个 Python 子项目: uv sync(含 dev 组) + ruff + pytest。CI 与本地共用。
check-python:
	@set -e; for d in $(PYTHON_PROJECTS); do \
		echo "== $$d"; \
		(cd $$d && uv sync --quiet && uv run ruff check . ../../scripts/coinglass_fetch.py && uv run ruff format --check . ../../scripts/coinglass_fetch.py && uv run pytest -q); \
	done

check-all: check check-python

check-fast: build vet fmt-check mod-check

check: build vet fmt-check mod-check lint test-race
