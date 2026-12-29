# Standardized developer interface for MEXEMEXE!
# Run `just --list` to inspect available recipes.

set shell := ["sh", "-cu"]

default:
    @just --list

# Install Node/Rust dependencies and enable git pre-push hooks
setup:
    npm install
    cargo fetch --locked --manifest-path server/Cargo.toml
    git config core.hooksPath .githooks

# Start the local Vite development server (http://localhost:5173)
dev:
    npm run dev

# Auto-format Rust and TypeScript/JavaScript sources
fmt:
    cargo fmt --manifest-path server/Cargo.toml
    ./node_modules/.bin/eslint --fix src tests scripts examples

# Run read-only static analysis and typechecks (ESLint, tsc, clippy)
lint:
    npm run lint

# Run Rust and Vitest unit + wire integration suites with coverage
test:
    npm run test

# Run the full fast local CI gate (format check + lint + unit/integration tests)
check:
    cargo fmt --manifest-path server/Cargo.toml -- --check
    npm run lint
    npm run test

# Build production client bundle (dist/) and release Rust server binary
build:
    npm run build
    cargo build --release --locked --manifest-path server/Cargo.toml --bin mexe-server

# Verify documentation drift, runnable examples, and strict MkDocs site build
docs-check:
    ./node_modules/.bin/vitest run tests/integration/docs-drift.test.ts
    ./node_modules/.bin/tsx examples/headless-match.ts
    if [ -x .venv/bin/mkdocs ]; then \
      .venv/bin/mkdocs build --strict -d /tmp/mexe-docs-site; \
    elif command -v mkdocs >/dev/null 2>&1; then \
      mkdocs build --strict -d /tmp/mexe-docs-site; \
    else \
      echo "mkdocs not found; install with: python3 -m venv .venv && .venv/bin/pip install -r docs/requirements.txt" >&2; \
      exit 1; \
    fi
