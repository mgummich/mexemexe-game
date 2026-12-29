# ADR 0001: Client-First Phaser 4 SPA with Parity-Locked Static Rust Room Server

- **Status**: Accepted
- **Date**: 2026-12-29

## Context

MEXEMEXE! needs crisp 60 FPS pixel-art card manipulation across desktop and mobile browsers, complete offline PWA playability with zero hosting cost for solo/AI play, and optional 2–4 player online rooms that strictly protect hidden opponent hands and enforce server-authoritative turn legality without user accounts, databases, or telemetry.

## Decision

1. **Client-only offline-capable SPA**: Ship the game as a static TypeScript + Vite + Phaser 4 bundle (`dist/`) backed by a versioned service worker (`public/sw.js`). Local AI play, the 13-step tutorial, and cosmetics require zero backend.
2. **Pure deterministic rules kernel (`src/rules`)**: Isolate deck generation, seeded RNG, meld analysis, draft validation, and turn transitions in pure TypeScript with zero Phaser, DOM, `Date`, or `Math.random` imports so scenes only render state and emit intents.
3. **Parity-locked static Rust server (`server/`)**: Implement online rooms, casual FIFO matchmaking, and server-owned clocks in a single-process async Rust binary (`axum` + `tokio`), statically linked with musl and deployed as `USER 65532:65532` on `FROM scratch`. Mirror `src/rules` and `src/game-state/timing.ts` in Rust and lock them together on every test run via differential fuzzing (`tests/integration/rules-rust-parity.test.ts`), while shuffling live production deals exclusively from OS CSPRNG (`getrandom`, `TM-23`).
4. **Ephemeral in-memory rooms & zero telemetry**: Store active rooms in memory only (no database, no accounts, no analytics beacons, `access_log off` at Nginx).

## Consequences

- **Positive**: Local play costs nothing to host (GitHub Pages) and works offline; the `FROM scratch` server image (`~3 MB`) contains zero shell, libc, or runtime interpreter attack surface (`TM-16`, `TM-17`); client and server cannot silently disagree on card legality.
- **Negative / Trade-offs**: Any gameplay rule or wire-protocol change must land in TypeScript and Rust together; restarting `mexe-server` ends in-flight online rooms by design; horizontal multi-node room sharding is deferred until single-node capacity (`500` rooms / `2,000` sockets) is saturated.
- **Verification**: Enforced continuously by `tests/integration/boundaries.test.ts`, `tests/integration/rules-rust-parity.test.ts`, `tests/integration/deployment.test.ts`, and `tests/integration/no-telemetry.test.ts`. Historical rationale for individual sub-decisions lives in [ADR 0002](0002-historical-decisions-log.md).
