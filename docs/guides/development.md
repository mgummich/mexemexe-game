# Development

## Prerequisites

- Node 26+ (CI runs 26) and npm.
- Playwright browsers, once per clone, if you want to run the e2e suites:
  `npx playwright install chromium firefox webkit`.
- **macOS 26 and newer: Firefox needs `CFFIXED_USER_HOME` set.** Playwright's
  bundled Firefox resolves its app-data directory to
  `~/Library/Application Support/Firefox` — the same one a real Firefox install
  uses — and macOS TCC-protects it. Firefox reads that registry before it looks
  at the `-profile` Playwright hands it, decides the profile is missing, and
  never finishes launching: newer builds exit with `Could not find profile
  folder.`, older ones sit on an invisible "Profile Missing" dialog until
  `browserType.launch: Timeout 180000ms exceeded`. Confirm with
  `ls ~/Library/Application\ Support/Firefox/` returning `Operation not
  permitted`, then point CoreFoundation's home at a scratch directory:

  ```bash
  CFFIXED_USER_HOME="$(mktemp -d)" npx playwright test --project=firefox
  ```

  Launch goes from a 180s timeout to about 1.5 seconds. Node, npm and the
  `~/Library/Caches/ms-playwright` download cache still use the real `$HOME`, so
  nothing else is affected. Upstream:
  [microsoft/playwright#42768](https://github.com/microsoft/playwright/issues/42768).

## Install and run

```bash
npm install
npm run dev        # Vite dev server on http://localhost:5173
npm run build      # tsc --noEmit + vite build into dist/
npm run preview    # serve the build on :4173 (strict port)
```

Local play needs nothing else — no server, no network.

### The online server

```bash
npm run server                       # cargo run (server/src/main.rs) on :8787
PORT=9000 npm run server             # different port
MEXE_ENV=production npm run server   # production checks on
```

Or both together: `docker compose up -d --build` (game on :8080, server on
:8787). Deployment shapes live in [SELF_HOSTING.md](self-hosting.md); the full
environment-variable reference, log format and health check live in
[OPERATIONS.md](operations.md).

## URL parameters

| Param | Effect |
|---|---|
| `?seed=123` | Deterministic deal and AI decisions |
| `?lang=en\|pt` | Locale override (pt-BR is the default) |
| `?ws=wss://host` | Point the client at a specific WebSocket server |
| `?showcase=menu\|game\|game4\|mexe\|setup\|settings\|win` | Jump straight to a scene/state |
| `?ai=cida\|juninho\|bia\|ze` | Force the opponent personality in a 2-player showcase |
| `?playlog=0` | Disable the in-memory session play log |
| `?helper=beginner\|standard\|expert` | Force the helper mode before the scene loads |
| `?textscale=125` | Turn the large-text setting on |
| `?motion=0` | Turn reduced motion on |
| `?crowd=N` | Drive the showcase state on until the table holds ≥ `N` cards (stress captures) |
| `?room=CODE` | Invite link: join that online room on entry (see [MULTIPLAYER.md](../reference/multiplayer-protocol.md)) |

Everything above except `?lang=` and `?room=` exists for the screenshot suite
and for reproducing bugs — they are developer tools, not game features. The
settings-flipping ones (`helper`, `textscale`, `motion`) write the real setting,
so a capture does not have to click through the settings panel.

## Scripts

| Script | Does |
|---|---|
| `npm run dev` | Vite dev server |
| `npm run build` | Type-check then production build |
| `npm run preview` | Serve `dist/` on :4173 |
| `npm run server` | WebSocket server for online rooms |
| `npm run replay run <file>` / `record <seed>` | Reproduce or capture a deterministic match — see below |
| `npm run simulate -- --seeds 1-200` | Batch deterministic AI-vs-AI match simulations |
| `npm run test` / `test:watch` / `test:server` | Vitest + `cargo test` for the Rust server — see [TESTING.md](testing.md) |
| `npm run test:property` / `test:replay` / `test:mutation` | Extended fuzz budget, the golden replays alone, mutation testing — see [TESTING.md](testing.md) |
| `npm run lint` | ESLint + `tsc --noEmit` + `cargo clippy -D warnings` |
| `npm run screenshot` | Build + Playwright screenshot/perf suite |
| `npm run verify` / `verify:multiplayer` / `verify:multiplayer:chromium` / `verify:cross` / `verify:pwa` / `verify:visual` / `verify:preview` | Verification gates — see [TESTING.md](testing.md) |
| `npm run gen:cosmetics` | Regenerate procedural table/card-back/emote PNGs (deterministic) |
| `npm run gen:icons` | Regenerate the PWA manifest icons (deterministic) |
| `npm run health` | Roadmap and risk health, derived — see below |
| `npm run release` | Version bump + CHANGELOG collapse + tag (see [CONTRIBUTING.md](../CONTRIBUTING.md)) |

`node scripts/gen-sfx.mjs` regenerates the synthesized sound effects; there is
no npm alias for it.

## Repository health

```bash
npm run health
```

Derives the state of the roadmap from `docs/reference/roadmap-status.json` — the current
phase, how phases closed, anything `BLOCKED`, and three risk lists: risks
deferred to a phase that has **already passed** (the actionable ones, since
nobody is coming back for them by accident), risks waiting on a phase still
ahead, and risks a **standing control** owns — the ones no phase will ever
close, because the thing that watches them is a recurring job rather than a
milestone.

It prints no score. One number would hide which area is failing, which is the
only thing worth knowing. And it restates nothing: every other signal is a
command or a document that owns it, listed at the end of the output — CI and
nightly for gate status, `tests/integration/boundaries.test.ts` for architecture,
`tests/integration/docs-drift.test.ts` for documentation, `tests/integration/deployment.test.ts` for
shipped config, [THREAT_MODEL.md](../explanation/threat-model.md) for anything not yet mitigated,
[PERFORMANCE.md](../reference/performance-budgets.md) for budgets, and
[ARCHITECTURE_AUDIT.md](../explanation/architecture-audit.md) §11 for structural debt.

### What keeps running after the roadmap

The controls below are scheduled, not remembered. Together they are what lets
this repository keep changing without re-running a roadmap to find out what
broke:

| When | What | Gates? |
|---|---|---|
| Every pull request | lint, unit suites, build, multiplayer (Chromium), PWA, browser journeys, cross-browser layout, the server image booting unprivileged — scaled to what the change touches | yes |
| Every run of `npm run test` | the five guard tests: boundaries, docs drift, deployment config, assets, no-telemetry | yes |
| Nightly | extended fuzz and golden replays, the long session soak, WebKit touch flake detection, the screenshot suite untraced and retry-free, the full cross-browser matrix, fps drift, multiplayer on all three engines and under tracing, dependency advisories, the six visual baselines, and the performance trend | mostly no — they report |
| Weekly | mutation testing over the core and wire modules | no, it is a report |
| Weekly | Dependabot, grouped, three open at a time | no |

Nothing in that table was added at the end as a ceremony: each row exists
because something it now catches was found by hand at least once.

## Dependencies and bundle cost

One client runtime dependency, and a standalone Rust crate (`server/Cargo.toml`) for the room server. Each runtime dependency is here for a reason that can be stated in a
sentence, and the cost of each is measured rather than assumed
([PERFORMANCE.md](../reference/performance-budgets.md)):

| Dependency | Why | Cost | What would replace it |
|---|---|---|---|
| `phaser` | the game renders a canvas scene graph with input, tweens, audio and asset loading; all of it is used | 347 kB gzip — 80 % of the shipped JS | nothing realistic: this *is* the presentation layer |
| `axum` + `hyper` + `tokio` (`server/Cargo.toml`) | async HTTP (`/health`, `/metrics`) and WebSocket transport in a single-threaded event loop, plus `serde`/`serde_json`, `getrandom` and Unicode NFC helpers | one ~2–4 MB stripped static musl binary; zero shipped to the browser | raw hyper/tungstenite if `axum`'s thin router ever proved unnecessary |

Everything else in `package.json` is dev/test tooling (Vite, Vitest, Playwright,
ESLint, TypeScript, Stryker, `tsx` for `scripts/replay.ts`, `ws` for the black-box wire test client, and their types). None reach the client bundle or the server image.

**The server ships as a stripped static binary on `scratch`.** `npm run server` runs
`server/src/main.rs` via Cargo for development, and the Dockerfile's
`server-build` stage compiles a statically linked musl release binary (musl's default, verified free of any dynamic `INTERP` header) before copying only `mexe-server` and `package.json` into `FROM scratch AS server` under `USER 65532:65532`. No OS userland, shell, Node, npm, `tsx` or `esbuild` exists in the runtime container, and `tests/integration/deployment.test.ts` guards that boundary ([THREAT_MODEL.md](../explanation/threat-model.md) TM-16/TM-17).

### Rules

- **A new runtime dependency needs a sentence in the table above.** If the
  sentence is "it would be convenient", the answer is no — see the YAGNI ladder
  in `AGENTS.md` (rung 7 is the last rung, not the first).
- **A dev dependency still costs.** It runs in CI, on every contributor's
  machine, and in the supply chain that produces the build.
- **The lockfile is committed and CI installs with `npm ci`.** Every job, every
  workflow: a resolved tree is part of what is being tested.
- **Advisories are checked nightly**, not per PR (`.github/workflows/nightly.yml`,
  `dependency-audit`): runtime dependencies at `--audit-level=moderate`, dev
  tooling at `high`, and `npm outdated` reported without failing; `cargo-audit`
  fails on any vulnerability in `server/Cargo.lock`. A gate that
  fails for reasons unrelated to the diff in front of a reviewer gets ignored.
- **Updates land as their own change**, with the gates the dependency affects —
  a Vite bump runs the build and the browser suites, a Vitest bump runs the unit
  suites. Majors are never bundled with feature work. Dependabot opens them
  weekly, grouped into one production and one development pull request and capped
  at three open at a time (`.github/dependabot.yml`), which is what keeps this
  rule from turning into a backlog.
- **Base images are pinned by version and digest** in the `Dockerfile`, so a
  rebuild gets the same image. Dependabot's `docker` updater bumps the pins
  weekly; moving to a new Node LTS major is done by hand.
- **Duplicates are only a problem where they ship.** Dev-only duplicate versions
  are npm doing its job; a duplicate inside `dist/` or the server image is a
  defect.

## Reproducing a bug from a replay

A replay is seed + ordered actions (`src/game-state/replay.ts`). It runs in
Node, without Phaser, the DOM or a server, so a reproduction is a file and a
command rather than a sequence of clicks.

**Capture from a session** — in the browser console, or from Playwright:

```js
copy(JSON.stringify(window.__MEXE__.replay()))   // null online, by design
```

**Capture without a browser** — play a deterministic AI match:

```bash
npm run replay record 12345 tmp/bug.json          # full match
npm run replay record 12345 tmp/bug.json 60 bia,ze  # 60 actions, rearranging AI
```

**Run one:**

```bash
npm run replay run tmp/bug.json
PASS replay tmp/bug.json actions=148 turn=148 phase=finished winner=p0 hash=9615062c
```

A failure names the action index and the reasons the rules refused it:

```text
FAIL replay tmp/bug.json

corruptReplay
corrupt replay: action 31 (confirmTurn) refused: reason.runGap
```

The hash is a digest of the full final state; a `finalHash` recorded with the
replay is checked on every run, so a rules change that moves the outcome fails
as `replayDiverged` rather than silently producing a different match. The five
committed examples in `tests/integration/fixtures/replays/` are the golden corpus, replayed
by `tests/integration/replay.test.ts` on every `npm run test`; they are behaviour
expectations, not samples, so regenerating one is a reviewed act —
[TESTING.md](testing.md#golden-update-policy).

Attach the replay JSON to a bug report. It carries no names or tokens — seats
are `p0`/`p1` and cards are ids — but it does reveal the whole deal, which is
why online matches have no client-side replay (see
[ARCHITECTURE.md](../explanation/architecture.md#replay-and-reproduction)).

## Typical loop

1. `npm run dev`, work against :5173.
2. New game logic gets unit tests in `tests/`; new player-visible behaviour
   should be reachable from a `?showcase=` state so the screenshot suite can
   cover it.
3. `npm run lint && npm run test` before pushing (`.githooks/pre-push` does
   this for you — enable with `git config core.hooksPath .githooks`).
4. `npm run verify` before opening a PR.

Where a given change belongs — rules, UI, AI, protocol, assets, settings — is
tabulated at the end of [ARCHITECTURE.md](../explanation/architecture.md), along with the
principles that keep client and server from drifting apart.

## The documentation site

These pages are built with [MkDocs](https://www.mkdocs.org/) and a theme kept in
`docs/.theme/`. GitHub Pages serves the game at the site root and the docs under
`/docs`, both from `.github/workflows/pages.yml`.

```bash
python3 -m venv .venv
.venv/bin/pip install -r docs/requirements.txt
.venv/bin/mkdocs serve            # live reload on :8000
.venv/bin/mkdocs build --strict   # what CI runs; fails on any broken link
```

Add a new page under `docs/` and list it in the `nav:` block of `mkdocs.yml` —
`--strict` fails the build if a page is missing from the navigation or a link
points at a file that does not exist. `docs/CHANGELOG.md` and
`docs/CONTRIBUTING.md` are symlinks to the repository root, so those two files
stay in one place.

## Troubleshooting

For the full diagnostic matrix (including Playwright Firefox macOS TCC fixes, reverse-proxy rate-limit headers, and strict MkDocs errors), see [Troubleshooting](troubleshooting.md) and the complete command/flag tables in [CLI, scripts & environment](../reference/cli-and-env.md).

| Symptom | Cause / fix |
|---|---|
| e2e tests pass on an old build | A stale `vite preview` is already on :4173; Playwright reuses it. Kill it and re-run. |
| Online play fails over HTTPS | A page on `https://` cannot open `ws://`. The default falls back to `wss://<host>/ws`; see [SELF_HOSTING.md](self-hosting.md). |
| Service worker not registering in dev | By design — it only registers in a production build (`src/internal/platform/pwa.ts`). Use `npm run preview`. |
| Art is flat-colored placeholders | The asset file is missing; `BootScene` fell back procedurally. Check `window.__MEXE__.missingAssets` and [ASSETS.md](../reference/assets.md). |
| Server refuses to start | Invalid env value — it names the variable and exits rather than silently defaulting. See [OPERATIONS.md](operations.md). |
| A deal is not reproducible | Pass `?seed=`. Without it the seed comes from the clock; it is recorded in state and in the play log. |
| The docs build fails in CI but not locally | `mkdocs build --strict` treats warnings as errors. Run it with `--strict` locally too. |
| `tests/integration/server` times out on the two baseline tests (`OH-34/OH-35`, the session soak) | A leftover `mexe-server` process is holding :8787 — often from running the server by hand. `ps aux \| grep mexe-server`, kill it, re-run. The failure looks like starvation, not a port conflict, which is why it reads as a regression in whatever you were changing. |
| An `@perf` fps floor fails locally | Something else is using the machine — most often a second Playwright suite. The floors assume an idle machine and already take the best of three windows; the failure prints all three, and interference moves one while a real regression moves all ([TESTING.md](testing.md) §Flake policy). |
| `git status` is full of modified PNGs after a verify run | Expected: the screenshot suite writes into `docs/screenshots/`. Consecutive runs are byte-identical, so this is staleness in the committed set, not a visual change. Revert them unless you meant to refresh. |
