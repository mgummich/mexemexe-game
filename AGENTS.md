# MEXEMEXE! Agent & Engineering Guide

Permanent engineering instructions for AI agents and contributors. Do not duplicate canonical docs in code comments or prompts — link to them.

## Quick Commands

```bash
just setup                                                                  # install npm/cargo deps + git pre-push hook
just dev                                                                    # local Vite dev server on :5173
just check                                                                  # cargo fmt --check + lint + all unit/wire tests
just build                                                                  # production dist/ + release mexe-server binary
just docs-check                                                             # docs-drift + runnable examples + strict MkDocs build
./node_modules/.bin/vitest run src/rules/rules.test.ts                      # single colocated Vitest unit suite
cargo test --locked --manifest-path server/Cargo.toml --test server_unit    # Rust server unit/soak tests
MEXE_OUTPUT=ai npm run verify                                               # full build + screenshot/@perf browser gate
```

## Stack & Key Versions

- **Client**: TypeScript `6.0`, Vite `8.4`, Phaser `4.3` (single runtime npm dependency), installable offline Service Worker (`public/sw.js`).
- **Server (`server/`)**: Rust `1.100` (`edition = 2021`), `axum 0.8`, `tokio 1`, `serde 1`, `getrandom 0.3` — static musl binary on `FROM scratch` (`uid 65532`).
- **Verification & Docs**: Vitest `5.1` (`v8` coverage), Playwright `1.66`, ESLint `10.17`, Stryker `10.2`, MkDocs `1.6.1`.

## Architecture & Canonical Docs

- **Entrypoints**: Public headless domain API `src/index.ts` (enforced by `package.json` `"exports"`, demonstrated in `examples/headless-match.ts`); browser SPA `src/main.ts`; Rust room server `server/src/main.rs` + `server/src/lib.rs`.
- **Layers & Private Boundary**:
  1. *Presentation* (`src/scenes`, `src/table`, `src/ui`, `src/assets`, `src/audio`, `src/cosmetics`) — renders state and emits intents; never decides legality.
  2. *Application* (`src/game-state`, `src/mexe-mode`, `src/ai`, `src/net`) — `LocalMatch`, `OnlineSession`, `LobbyMachine`, pure wire protocol.
  3. *Gameplay Kernel* (`src/rules` ↔ `server/src/domain/rules.rs`) — pure, deterministic rules and seeded RNG, parity-locked by `tests/integration/rules-rust-parity.test.ts`.
  4. *Internal Boundary* (`src/internal/` — `config.ts`, `platform/`, `demo/`, `verification/`) — excluded from `"exports"` and forbidden inside `src/index.ts` and domain modules (`tests/integration/boundaries.test.ts`).
- **Tests**: Unit suites live colocated next to their module (`src/<domain>/*.test.ts`, inline `#[cfg(test)]` in `server/src/`); black-box, parity, property-fuzz, and browser suites live in `tests/integration/`, `server/tests/`, and `tests/e2e/`.

| Concern | Canonical source |
| --- | --- |
| Workflow, task routing, output modes (`MEXE_OUTPUT=ai`) | `docs/guides/workflow.md` |
| Gameplay rules & Speed Modes timing | `docs/reference/game-rules.md` · `docs/reference/specs/speed-modes-timing.md` |
| Architecture, layering, storage keys & ADRs | `docs/explanation/architecture.md` · `docs/adr/0001-current-architecture.md` |
| Architecture audit & risk register | `docs/explanation/architecture-audit.md` |
| System invariants & proving scenarios | `docs/reference/invariants.md` |
| Development, CLI/env reference & troubleshooting | `docs/guides/development.md` · `docs/reference/cli-and-env.md` · `docs/guides/troubleshooting.md` |
| Testing & browser verification gates | `docs/guides/testing.md` |
| Performance budgets & target devices | `docs/reference/performance-budgets.md` |
| Threat model, privacy & observability | `docs/explanation/threat-model.md` · `docs/explanation/observability-and-privacy.md` |
| Online WebSocket protocol & operations | `docs/reference/multiplayer-protocol.md` · `docs/guides/self-hosting.md` · `docs/guides/operations.md` |
| PWA offline, assets, art & audio direction | `docs/explanation/pwa-and-offline.md` · `docs/reference/assets.md` · `docs/reference/art-direction.md` |
| Roadmap & historical decisions | `docs/reference/roadmap.md` · `docs/adr/0002-historical-decisions-log.md` |

## Priority

`correctness / safety / privacy / determinism` → `acceptance criteria` → `required verification` → `Caveman simplicity` → `Ponytail YAGNI & token efficiency` → `speed`

## Hard Rules

### ALWAYS

- Run `git status --short` first, classify the task via `docs/guides/workflow.md`, search symbols before reading whole files, and climb the YAGNI ladder (`do nothing → delete → reuse → local edit → small helper`) before adding abstractions.
- Change gameplay rules in `src/rules` and `server/src/domain/rules.rs` together so `tests/integration/rules-rust-parity.test.ts` passes.
- Keep `src/rules` and pure server domain modules free of Phaser, DOM, `Date`, `Math.random`, env, and OS RNG (`tests/integration/boundaries.test.ts`).
- Shuffle live production online deals from OS CSPRNG (`getrandom`), never a searchable seed (`TM-23`), and redact hidden opponent hands per seat (`TM-01`).
- Validate every trust boundary (wire frames, storage saves, URL params) loudly — reject corrupt snapshots/replays/frames rather than reading best-effort.
- Reset scene state explicitly in Phaser lifecycle methods, add a regression test for every bug fix, prove visual changes at runtime across desktop + mobile portrait/landscape, and preserve accessibility (reduced motion, `+25%` large text, non-color-only signaling, touch targets).
- Update the matching canonical table in the same diff when adding a trust boundary (`docs/explanation/threat-model.md`), storage key (`docs/explanation/architecture.md`), performance budget (`docs/reference/performance-budgets.md`), or cross-cutting decision (`docs/adr/`).

### ASK FIRST

- Adding any runtime dependency (`package.json` `"dependencies"` or `server/Cargo.toml`), storage key, or save-envelope version bump.
- Altering classic Brazilian Mexe-Mexe gameplay rules, `PROTOCOL_VERSION`, `Dockerfile` targets, or public CLI/env contracts.

### NEVER

- Weaken, skip, or silence a test, coverage threshold, CSP/Nginx security header (`tests/integration/deployment.test.ts`), or boundary check to make changes pass.
- Introduce telemetry, analytics beacons, persistent identifiers (`tests/integration/no-telemetry.test.ts`), or gameplay power-ups/currencies/random events.
- Restore online match state from local disk (reconnects always resync from the authoritative server) or let UI components decide move legality.
- Exceed two fix/validate cycles on a failing gate without stopping to diagnose root cause (`docs/guides/workflow.md` §7), or claim a gate passed unrun.

## Completion Report Format

```text
PASS | BLOCKED
Changed:
Verified:
Acceptance:
Artifacts:
Remaining risk:
Blocked:
```
