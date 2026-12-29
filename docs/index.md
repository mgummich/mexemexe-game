---
description: Documentation hub for MEXEMEXE!, organized by the Diataxis framework (Tutorials, Guides, Reference, Explanation, and ADRs).
---

# MEXEMEXE! Documentation

*Arruma. Desarruma. Bate.*

A pixel-art digital card game based on Brazilian **Mexe-Mexe**, built with Vite, TypeScript, and Phaser 4, with an optional static Rust WebSocket server for server-authoritative online rooms. Free, zero-telemetry, installable as a PWA, and playable completely offline against AI opponents.

[Play in your browser](https://mgummich.github.io/mexemexe-game/) ·
[Source on GitHub](https://github.com/mgummich/mexemexe-game) ·
[AI index (`llms.txt`)](llms.txt)

![The table mid-turn](assets/hero-gameplay.png)

## The game in one minute

- **Deck & deal**: 2–4 players, 7 cards each, two 54-card decks (**108 cards, 4 jokers**), no discard pile.
- **Valid melds**: **Runs** (3+ consecutive same-suit cards; Ace low *or* high, no `K-A-2` wrap) and **Groups / Trincas** (3 or 4 same-rank cards with distinct natural suits). At most **1 joker per meld**.
- **MEXE MODE**: On your turn, break apart, split, merge, and rearrange any meld on the shared table; temporary invalid states are allowed while drafting.
- **FEITO / COMPRAR**: Confirm (`FEITO`) once every table meld is valid, at least one card came from your hand, and no table card was pocketed — or draw one card (`COMPRAR`) to end your turn.
- **Winning**: First to empty their hand wins; if the draw pile runs out, lowest remaining card count wins.

## Tutorials (learning-oriented)

| Document | What you will accomplish |
| --- | --- |
| [Getting started](tutorials/getting-started.md) | Install dependencies, play locally, start an optional online room server, and run a deterministic replay in under 5 minutes |

## Guides (task-oriented)

| Document | How to... |
| --- | --- |
| [Development](guides/development.md) | Set up the toolchain, reproduce bugs from replays, manage dependencies, and preview the docs site |
| [Testing & verification](guides/testing.md) | Run Vitest, Cargo, Playwright browser gates, visual baselines, fuzzing, and mutation suites |
| [Troubleshooting](guides/troubleshooting.md) | Diagnose Playwright/Firefox TCC hangs, stale preview ports, server env refusals, and TLS WebSocket issues |
| [Self-hosting](guides/self-hosting.md) | Deploy the static client and Rust server with Docker Compose and Traefik TLS |
| [Operations](guides/operations.md) | Configure production rate limits, `/health` and `/metrics`, graceful shutdowns, and safe rollbacks |
| [Playtesting](guides/playtesting.md) | Run structured human playtest sessions and capture deterministic evidence |
| [Engineering workflow](guides/workflow.md) | Task classification, output modes, verification-cycle budgets, and canonical doc routing |
| [Contributing](CONTRIBUTING.md) | Local 3-command setup, pre-push hook, PR checklist, and cutting a release |

## Reference (information-oriented)

| Document | Authoritative specification |
| --- | --- |
| [Game rules](reference/game-rules.md) | Complete ruleset, joker mechanics, stalemate tie-breakers, and worked examples |
| [CLI, scripts & environment](reference/cli-and-env.md) | Standardized `just` recipes, `npm` scripts, URL query flags, and `mexe-server` env vars |
| [Multiplayer protocol](reference/multiplayer-protocol.md) | WebSocket wire frames, seat redaction, matchmaking queue, reconnect grace, and alpha limits |
| [Speed modes & timing spec](reference/specs/speed-modes-timing.md) | Blitz, Time Attack, and Tempo clock rules, assists, and shared timing math |
| [Invariants & scenarios](reference/invariants.md) | Non-negotiable gameplay, security, UI, and online invariants paired with proving tests |
| [Performance budgets](reference/performance-budgets.md) | Bundle size, boot time, memory, and 60 FPS stress-table budgets |
| [Assets manifest](reference/assets.md) | Every sprite, background, font, SFX, and music track with dimensions and fallback rules |
| [Art direction](reference/art-direction.md) · [Audio direction](reference/audio-direction.md) | Visual resolution policy, palette anchors, and procedural/streamed audio specs |
| [Roadmap](reference/roadmap.md) · [Changelog](CHANGELOG.md) | Shipped phases, standing controls, and release history |

## Explanation & ADRs (understanding-oriented)

| Document | Architectural & security context |
| --- | --- |
| [Architecture](explanation/architecture.md) | System layering, Mermaid data-flow diagram, module ownership, and state invariants |
| [Architecture audit](explanation/architecture-audit.md) | Measured dependency graph, boundary evidence, and structural risk register |
| [Threat model](explanation/threat-model.md) | Trust boundaries, hidden-hand privacy (`TM-01`, `TM-23`), `FROM scratch` hardening (`TM-16`, `TM-17`), and CSP (`TM-15`) |
| [Observability & privacy](explanation/observability-and-privacy.md) | Zero-telemetry architecture, redacted server logs, and opt-in Prometheus/Grafana metrics |
| [PWA & offline](explanation/pwa-and-offline.md) | Service worker precaching, offline play guarantees, and versioned cache handovers |
| [ADR 0000: Template](adr/0000-template.md) | Lightweight Architecture Decision Record template |
| [ADR 0001: Current architecture](adr/0001-current-architecture.md) | Core stack decisions: Phaser 4 SPA, pure TS rules kernel, and parity-locked static Rust server |
| [ADR 0002: Historical decisions log](adr/0002-historical-decisions-log.md) | Chronological log of gameplay, protocol, storage, and security decisions and rejected alternatives |
