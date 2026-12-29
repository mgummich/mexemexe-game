# CLI, Scripts & Environment Reference

Single reference for developer commands (`justfile` and `package.json`), deterministic CLI tools, browser URL parameters, and `mexe-server` configuration. Every `npm run` command and version constant here is continuously verified against the codebase by `tests/integration/docs-drift.test.ts`.

## Standardized `just` interface

| Command | Action |
| --- | --- |
| `just setup` | Install npm dependencies, pre-fetch locked Cargo crates, and enable `.githooks/pre-push` |
| `just dev` | Start local Vite dev server on `http://localhost:5173` |
| `just fmt` | Format Rust (`cargo fmt`) and auto-fix TypeScript/JS (`eslint --fix`) |
| `just lint` | Run ESLint, `tsc --noEmit`, and `cargo clippy --all-targets -- -D warnings` |
| `just test` | Run Cargo unit/integration tests (`--locked`) and Vitest suites with v8 coverage |
| `just check` | Full fast local CI gate: `cargo fmt --check` + `just lint` + `just test` |
| `just build` | Build production web bundle (`dist/`) and release `mexe-server` binary |
| `just docs-check` | Run `docs-drift` guard test and `mkdocs build --strict` |

## `npm run` scripts (`package.json`)

| Script | Description |
| --- | --- |
| `npm run dev` | Start Vite dev server (`:5173`) |
| `npm run build` | Type-check (`tsc --noEmit`) and build production client into `dist/` |
| `npm run preview` | Serve `dist/` on `http://localhost:4173` (`--strictPort`) |
| `npm run server` | Run `mexe-server` in `--release` mode on `:8787` |
| `npm run lint` | ESLint + `tsc --noEmit` + `cargo clippy -D warnings` |
| `npm run test` | `cargo test --locked` + `vitest run --coverage` |
| `npm run test:watch` | Interactive Vitest watch mode |
| `npm run test:server` | `cargo test --locked` + live WebSocket wire tests |
| `npm run test:property` | Extended generative fuzzing (`MEXE_FUZZ=extended`, 60s timeout) |
| `npm run test:replay` | Golden deterministic replay corpus verification |
| `npm run test:mutation` | Stryker mutation run over core rules and wire validators (`tests/mutation/stryker.conf.json`) |
| `npm run screenshot` | Build + two-pass Playwright `@perf` and screenshot suite |
| `npm run verify` | `test` + `lint` + `screenshot` + console/asset/FPS log gate (`scripts/check-verify.mjs`) |
| `npm run test:multiplayer` / `verify:multiplayer` | Full 3-engine Playwright multiplayer suite + log/stderr/privacy gate |
| `npm run test:multiplayer:chromium` / `verify:multiplayer:chromium` | Fast PR Chromium multiplayer gate (excludes `@chaos` and `@endurance`) |
| `npm run verify:cross` | Cross-browser & mobile viewport layout/touch gate (`tests/e2e/playwright.cross.config.ts`) |
| `npm run verify:pwa` | Service worker precache, offline play, and update handover gate (`tests/e2e/playwright.pwa.config.ts`) |
| `npm run verify:visual` | Pixel-diff check against 6 committed Chromium visual baselines |
| `npm run verify:preview` | Built-bundle smoke check (asset integrity + secret scan) |
| `npm run replay` | Record or execute deterministic headless replays (`scripts/replay.ts`) |
| `npm run simulate` | Batch deterministic AI-vs-AI simulations (`scripts/simulate.ts`) |
| `npm run health` | Derive open/overdue/standing risk status from `docs/reference/roadmap-status.json` |
| `npm run gen:cosmetics` / `gen:icons` | Regenerate deterministic procedural PNGs and PWA icons |
| `npm run release` | Stamp version across npm/Cargo manifests, collapse `CHANGELOG.md`, and create `vX.Y.Z` tag |

## Browser URL query parameters

| Parameter | Values | Purpose |
| --- | --- | --- |
| `?lang=` | `pt` \| `en` | Override UI locale (`pt-BR` default) |
| `?room=` | 5-char room code | Deep-link directly into an online room lobby |
| `?seed=` | integer | Deterministic local deal and AI RNG seed |
| `?ws=` | `ws://...` \| `wss://...` | Override WebSocket server endpoint for the session |
| `?showcase=` | `menu` \| `game` \| `game4` \| `mexe` \| `setup` \| `settings` \| `win` | Jump directly to a deterministic showcase state (dev/e2e) |
| `?ai=` | `cida` \| `juninho` \| `bia` \| `ze` | Force opponent personality in 2-player showcase |
| `?helper=` | `beginner` \| `standard` \| `expert` | Set legality helper verbosity before scene boot |
| `?textscale=` | `125` | Enable +25% large-text accessibility mode |
| `?motion=` | `0` | Enable reduced-motion mode |
| `?crowd=` | integer `N` | Advance showcase until the table holds at least `N` cards |
| `?playlog=` | `0` | Disable in-memory session diagnostic ring buffer |

## Build & server environment variables

### Client build-time (`Vite`)

| Variable | Default | Description |
| --- | --- | --- |
| `VITE_WS_URL` | empty (same-origin fallback) | Optional WebSocket endpoint baked into bundle. Must never contain secrets. When unset, HTTP defaults to `ws://<hostname>:8787` and HTTPS defaults to `wss://<host>/ws`. |

### Server runtime (`mexe-server`)

`mexe-server` also accepts `--healthcheck` on the CLI (exits `0` if `http://127.0.0.1:$PORT/health` answers `"ok":true`, used by `FROM scratch` Docker healthchecks). Invalid env values fail startup loudly.

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8787` | TCP listen port |
| `HOST` | `0.0.0.0` | TCP bind address (`127.0.0.1` for local-proxy-only) |
| `MEXE_ENV` | `development` | `development` \| `production` (falls back to `NODE_ENV`; rejects unknown values) |
| `LOG_LEVEL` | `info` | `debug` \| `info` \| `error` |
| `MEXE_ALLOWED_ORIGINS` | unset (dev) / **required** (prod) | Comma-separated allowed browser `Origin` headers, or `*` |
| `MEXE_TRUSTED_PROXY_HOPS` | `0` | Number of trusted reverse proxies appended to `X-Forwarded-For` (`0` ignores header) |
| `MEXE_MAX_ROOMS` | `500` | Maximum concurrent in-memory rooms |
| `MEXE_MAX_CONNECTIONS` | `2000` | Global concurrent WebSocket connection cap |
| `MEXE_MAX_CONNECTIONS_PER_IP` | `20` | Per-client IP (or IPv6 `/64`) concurrent WebSocket cap |
| `MEXE_MAX_ROOM_CREATES_PER_IP` | `20` | Per-client IP room-creation + queue-join budget per minute |
| `MEXE_BANNED_IPS` | unset | Comma-separated banned IPv4 addresses or IPv6 `/64` prefixes (closed with `1008`) |
| `MEXE_DISCONNECT_GRACE_MS` | `30000` | Initial reconnect grace window in milliseconds |
| `MEXE_IDLE_TIMEOUT_MS` | `600000` | Unused lobby idle timeout in milliseconds |
| `MEXE_METRICS_TOKEN` | unset (`404` in prod) | Bearer token (`>= 16` chars) enabling Prometheus `/metrics` |
| `MEXE_TEST_SEED` | unset | Deterministic deal seed for integration tests (**fatal startup error in `production`**) |
