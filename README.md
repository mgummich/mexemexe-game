<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-light.svg">
  <img alt="MEXEMEXE!" src="docs/assets/logo-light.svg" width="520">
</picture>

**Pixel-art Brazilian Mexe-Mexe card game — rearrange the whole table, play offline as a zero-telemetry PWA, or host server-authoritative online rooms.**

[![CI](https://img.shields.io/github/actions/workflow/status/mgummich/mexemexe-game/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/mgummich/mexemexe-game/actions/workflows/ci.yml)
[![Live Game](https://img.shields.io/github/actions/workflow/status/mgummich/mexemexe-game/pages.yml?style=flat-square&label=Pages%20%26%20Live%20Game)](https://mgummich.github.io/mexemexe-game/)
[![Release](https://img.shields.io/github/v/release/mgummich/mexemexe-game?style=flat-square&label=Release)](https://github.com/mgummich/mexemexe-game/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-f2a922?style=flat-square)](LICENSE)

[**Play Live**](https://mgummich.github.io/mexemexe-game/) ·
[**Quickstart**](docs/tutorials/getting-started.md) ·
[**Documentation**](https://mgummich.github.io/mexemexe-game/docs/) ·
[**Examples**](examples/headless-match.ts) ·
[**Changelog**](CHANGELOG.md)

<br>

<img src="docs/assets/hero-gameplay.png" alt="MEXEMEXE! table mid-turn" width="760">

</div>

---

## Quick Install

```bash
git clone https://github.com/mgummich/mexemexe-game.git && cd mexemexe-game && just setup && just dev
```

Open **`http://localhost:5173`** (`?lang=en` for English; Portuguese `pt-BR` by default). Without [`just`](https://github.com/casey/just), run `npm install && npm run dev`.

## Minimal Working Example

The gameplay rules, draft editor, and AI policies are pure, deterministic TypeScript with zero browser or Phaser coupling:

```ts
import { createAi, createNewGame, GameStore, observeForAi } from './src/index';

const store = new GameStore(createNewGame(42, [
  { name: 'Cida', isAi: true, aiType: 'simple' },
  { name: 'Bia', isAi: true, aiType: 'rearranger' },
]));
const ais = [createAi('cida', 'smart'), createAi('bia', 'smart')];

const actorIndex = store.get().activePlayerIndex;
const move = ais[actorIndex]!.decide(observeForAi(store.get()));
store.dispatch(move.kind === 'confirm' ? { type: 'confirmTurn', actorIndex, draft: move.draft } : { type: 'drawAndEndTurn', actorIndex });
```

Run the full match & deterministic replay smoke sample with `./node_modules/.bin/tsx examples/headless-match.ts` ([`examples/`](examples/headless-match.ts)).

## Key Features

- **Full-table manipulation (Mexe Mode)**: Two 54-card decks (108 cards, 4 jokers, no discard pile). Split, merge, and rearrange any meld on the table with full undo/redo before confirming (`FEITO`) or drawing (`COMPRAR`).
- **Deterministic AI & interactive tutorial**: Four distinct AI personalities (*Dona Cida*, *Juninho*, *Bia*, *Seu Zé*) across four difficulty tiers — blind to hidden hands and budgeted — plus a 13-step teach-by-doing tutorial.
- **Speed Modes & shared timing**: Play untimed, **Blitz** (per-turn countdown), **Time Attack** (personal clocks + increment, Freeze, Time Debt), or **Tempo** (survival clock + Heat/Tempo powers).
- **Accessible & mobile-native**: Dedicated landscape and portrait worlds, tap-or-drag portrait Mexe editor, non-color-only validity badges (`✗` + dashed stroke), `+25%` large text, and reduced motion.
- **Hardened online rooms & offline PWA**: Installable offline Service Worker client paired with an optional `~3 MB` static musl Rust WebSocket server (`FROM scratch`, nonroot `65532:65532`, CSPRNG deals, zero hidden-hand leakage, zero telemetry).

> [!NOTE]
> Local AI matches, the tutorial, and PWA offline play are feature-complete and need no backend. Online multiplayer rooms (`npm run server` or `docker compose up -d --build`) are labeled **ONLINE (ALPHA)** — ephemeral in-memory rooms with invite codes, casual FIFO quick-match, and rematch, without accounts or chat ([Multiplayer protocol](docs/reference/multiplayer-protocol.md)).

<details>
<summary><b>Controls, developer commands & self-hosting quick reference</b></summary>

<br>

**Keyboard controls (human turn)**: `Esc` pause · `Z` undo · `Shift+Z` / `Y` redo · `R` reset draft · `C` comprar (draw) · `F` feito (confirm) · `S` sort hand · `H` rules & hints.

| Command | Action |
| --- | --- |
| `just setup` | Install npm/Cargo dependencies and enable `.githooks/pre-push` |
| `just dev` | Start Vite dev server on `http://localhost:5173` |
| `just fmt` / `just lint` | Format Rust + TS/JS, or run read-only ESLint + `tsc` + `clippy` |
| `just test` / `just check` | Run unit + TS/Rust parity + live wire tests, or full fast CI gate |
| `just build` | Build `dist/` client bundle and release `mexe-server` binary |
| `just docs-check` | Verify doc-path/version drift and strict MkDocs site build |
| `docker compose up -d --build` | Run static Nginx web (`:8080`) + `mexe-server` (`:8787`) locally |

Full CLI flags, URL parameters (`?seed=`, `?showcase=`, `?room=`), and `MEXE_*` server variables live in [`docs/reference/cli-and-env.md`](docs/reference/cli-and-env.md).

</details>

## Documentation

Browse the published docs at **[mgummich.github.io/mexemexe-game/docs](https://mgummich.github.io/mexemexe-game/docs/)** (AI-consumable index at [`docs/llms.txt`](docs/llms.txt)):

| Section | Start with |
| --- | --- |
| **Tutorials** | [Getting started in 5 minutes](docs/tutorials/getting-started.md) |
| **Guides** | [Development](docs/guides/development.md) · [Testing](docs/guides/testing.md) · [Troubleshooting](docs/guides/troubleshooting.md) · [Self-hosting](docs/guides/self-hosting.md) · [Operations](docs/guides/operations.md) |
| **Reference** | [Game rules](docs/reference/game-rules.md) · [CLI & env vars](docs/reference/cli-and-env.md) · [Multiplayer protocol](docs/reference/multiplayer-protocol.md) · [Invariants](docs/reference/invariants.md) · [Performance](docs/reference/performance-budgets.md) |
| **Explanation & ADRs** | [Architecture](docs/explanation/architecture.md) · [Threat model](docs/explanation/threat-model.md) · [Observability & privacy](docs/explanation/observability-and-privacy.md) · [PWA & offline](docs/explanation/pwa-and-offline.md) · [ADR 0001](docs/adr/0001-current-architecture.md) |

## Governance & License

Contributions, bug reports (include `?seed=` when deal-dependent), and pull requests are welcome — see [`.github/CONTRIBUTING.md`](.github/CONTRIBUTING.md) and our security disclosure policy in [`.github/SECURITY.md`](.github/SECURITY.md).

Licensed under the [MIT License](LICENSE).
