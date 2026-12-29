# Troubleshooting

Task-oriented diagnostics for local development, Playwright browser gates, online rooms, and self-hosted deployments.

## Local development & Playwright

| Symptom | Cause | Fix |
| --- | --- | --- |
| Firefox Playwright hangs for 180s or exits with `Could not find profile folder.` on macOS 26+ | Bundled Firefox probes `~/Library/Application Support/Firefox`, which macOS TCC blocks (`Operation not permitted`) before reading Playwright's `-profile`. | Prefix Firefox runs with a scratch CoreFoundation home: `CFFIXED_USER_HOME="$(mktemp -d)" npx playwright test -c tests/e2e/playwright.cross.config.ts --project=firefox` ([playwright#42768](https://github.com/microsoft/playwright/issues/42768)). |
| Playwright e2e tests pass against stale code | A leftover `vite preview` is still bound to `:4173`, and `reuseExistingServer` attached to it. | Stop the old preview server (`lsof -ti :4173 \| xargs kill`), run `npm run build`, and re-run the suite. |
| `@perf` FPS floor fails locally (`table-zoomed`, `stress-table`, `crowded-table-max`) | Concurrent CPU load (often a second Playwright run or a Cargo release build) starved headless Chromium. | Run `@perf` on an idle machine with `--workers=1 --retries=0`. Check all three measured windows in the failure output — transient load drops one window; a real regression drops all three ([Testing](testing.md)). |
| `git status` shows dozens of modified `docs/screenshots/*.png` after `npm run verify` | Expected: the screenshot suite writes rendered captures into `docs/screenshots/`. | Revert unintended timestamp/platform diffs with `git checkout -- docs/screenshots` unless intentionally refreshing screenshots. |
| Service worker does not register on `http://localhost:5173` | By design: `src/internal/platform/pwa.ts` only registers `sw.js` in production builds so dev HMR never caches stale modules. | Build and test against preview: `npm run build && npm run preview` (`http://localhost:4173`). |
| Sprites render as flat-colored rectangles | Asset PNG failed to load and `BootScene` generated procedural placeholders. | Inspect `window.__MEXE__.missingAssets` in DevTools and verify paths/dimensions against [Assets](../reference/assets.md). |
| Deal or AI move cannot be reproduced | Without `?seed=`, local play seeds from wall-clock time at match start. | Append `?seed=12345` to the URL, or export `JSON.stringify(window.__MEXE__.replay())` from DevTools ([Development](development.md#reproducing-a-bug-from-a-replay)). |

## Rust server & online rooms

| Symptom | Cause | Fix |
| --- | --- | --- |
| `tests/integration/server` times out on `OH-34/OH-35` or session soak | A manually started `mexe-server` process is already holding `:8787`. | Kill the stray process (`pkill -f mexe-server`) and re-run `npm run test:server`. |
| `mexe-server` exits immediately at startup | Fail-loud config validation rejected an invalid env var, missing `MEXE_ALLOWED_ORIGINS` in `MEXE_ENV=production`, or `MEXE_TEST_SEED` set in production. | Read the startup error message (it names the exact variable) and check [CLI & environment reference](../reference/cli-and-env.md). |
| Online rooms fail to connect on an `https://` site | Browsers block mixed-content `ws://` connections from `https://` origins. | Terminate TLS at your reverse proxy and route `/ws` to `mexe-server:8787` (default client fallback is `wss://<host>/ws`), or set `VITE_WS_URL=wss://...` at client build time ([Self-hosting](self-hosting.md)). |
| All players hit `rate_limited` / `room_create_limit` or room-code lockouts together behind Traefik/Nginx | `MEXE_TRUSTED_PROXY_HOPS` is `0` behind a reverse proxy, so every client shares the proxy's peer IP. | Set `MEXE_TRUSTED_PROXY_HOPS=1` (already set in `deploy/docker-compose.*traefik*.yml`) and ensure `:8787` is not directly reachable bypassing the proxy ([Operations](operations.md#known-limits)). |

## Documentation & CI

| Symptom | Cause | Fix |
| --- | --- | --- |
| `just docs-check` / CI `Docs site builds` fails when local `mkdocs serve` looked fine | `mkdocs build --strict` turns broken relative links and unlisted `docs/` pages into hard errors. | Run `just docs-check` locally. Remember `docs/CONTRIBUTING.md` and `docs/CHANGELOG.md` are symlinks — use full GitHub URLs inside those two files when linking outside `docs/`. |
| `docs-drift.test.ts` fails after renaming a script, file, or protocol version | A Markdown file still quotes an old `npm run <script>`, backticked repo path, or `PROTOCOL_VERSION` / `GAME_STATE_VERSION` / `REPLAY_VERSION`. | Update the stale reference in the canonical doc reported by the failure output. |
