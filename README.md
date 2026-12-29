<div align="center">

# MEXEMEXE!

### *Arruma. Desarruma. Bate.*

A pixel-art digital card game based on Brazilian **Mexe-Mexe**, built with
Vite + TypeScript + Phaser.

[![CI](https://github.com/mgummich/mexemexe-game/actions/workflows/ci.yml/badge.svg)](https://github.com/mgummich/mexemexe-game/actions/workflows/ci.yml)
[![Deploy](https://github.com/mgummich/mexemexe-game/actions/workflows/pages.yml/badge.svg)](https://github.com/mgummich/mexemexe-game/actions/workflows/pages.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**[▶ Play in your browser](https://mgummich.github.io/mexemexe-game/)** ·
**[📚 Documentation](https://mgummich.github.io/mexemexe-game/docs/)** ·
**[🤝 Contributing](CONTRIBUTING.md)**

![game](docs/screenshots/game.png)

</div>

## Status

Playable and released (see [`CHANGELOG.md`](CHANGELOG.md) for the current
version). Local play against AI opponents, the tutorial, cosmetics and offline
play are finished features. **Online rooms are alpha** — labelled `ONLINE
(ALPHA)` in the game — and have real limitations, listed in
[`docs/MULTIPLAYER.md`](docs/MULTIPLAYER.md).

## The game in one minute

- 2–4 players, 7 cards each, **two 54-card decks = 108 cards, 4 jokers**. No
  discard pile.
- Build **runs** (3+ same suit, consecutive; ace low *or* high, no K-A-2 wrap)
  and **groups/trincas** (3 or 4 of a rank, natural suits never repeated).
  At most **one joker per meld**.
- **MEXE MODE**: on your turn the whole table is yours to break apart, move,
  split and rebuild. Temporary invalid states are fine while you edit.
- **FEITO** confirms, and only unlocks when every meld is valid, you added at
  least one card from your hand, and nothing left the table.
- No play? **COMPRAR** draws one card and ends your turn.
- Empty your hand first to win. If the draw pile runs out, fewest cards wins.

Authoritative ruleset, with worked examples:
**[`docs/GAME_RULES.md`](docs/GAME_RULES.md)**.

## Quick start

```bash
npm install
npm run dev        # dev server on :5173
npm run build      # production build into dist/
npm run preview    # serve the build on :4173
npm run server     # optional: WebSocket server for online rooms, on :8787
```

Portuguese UI by default; switch to English in the menu, the ⚙ settings
overlay, or with `?lang=en`.

Full setup, URL parameters, env vars and troubleshooting:
[`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md).

## Features

- **Local play**: 2–4 seats, hot-seat or against AI, with a setup screen for
  picking seats and opponent personalities.
- **Four AI opponents** — Dona Cida, Juninho, Bia and Seu Zé — across four
  difficulty tiers (Beginner / Casual / Smart / Expert), with a pace setting and
  optional move explanations. Personality picks the policy, difficulty picks how
  deep it searches; every tier is deterministic, budgeted, blind to hidden hands,
  and unable to confirm an illegal table.
- **Interactive tutorial**: 13 teach-by-doing steps over a scripted multi-turn
  table, fully localized.
- **Three helper modes** (Beginner / Standard / Expert) control how much
  legality feedback is shown — never what a move is allowed to do.
- **Mobile**: portrait/landscape layouts, a full-screen tap-based Mexe editor,
  table zoom and a read-only meld focus view.
- **Cosmetics**: 4 table themes, 5 card backs, 9 avatars. Purely client-side.
- **Audio**: context-aware music (menu / mexe / game) plus procedural SFX, with
  separate volume sliders and a reduced-motion option.
- **Speed Modes & turn clocks**: shared timing domain across local and online
  play — **Blitz** (fixed per-turn clock across four difficulties + custom
  locally, or as an online lobby preset), **Time Attack** (server-owned personal
  clocks with increment, Freeze and Time Debt in custom rooms), and **Tempo**
  (local survival clock + Tempo powers + Heat risk), alongside **Off / Casual /
  Fast** and host-only **CUSTOM** online room timers with reconnect grace and a
  missed-turn limit.
- **Installable PWA** that works fully offline — see
  [`docs/PWA_OFFLINE.md`](docs/PWA_OFFLINE.md).
- **Online rooms (alpha)**: 2–4-player rooms over WebSocket,
  server-authoritative. Private by default (invite link or room code), with
  recent-room shortcuts, an optional room browser, a casual FIFO quick-match
  queue, and in-room rematch — see [`docs/MULTIPLAYER.md`](docs/MULTIPLAYER.md).

## Controls

Mouse/touch: drag cards between hand and table, or tap to select and tap a
destination. Keyboard (human turn only): `Esc` pause · `Z` undo ·
`Shift+Z`/`Y` redo · `R` reset draft · `C` comprar · `F` feito · `S` sort hand
· `H` help.

Validity is never signalled by color alone: an invalid meld also carries a ✗
badge and a dashed stroke, and a disabled FEITO is prefixed with ✕. A +25%
large-text option lives in the settings overlay.

## Repo layout

```
src/            client (rules engine, scenes, UI, AI, net client)
server/         WebSocket server for online rooms
tests/          Vitest unit tests (incl. tests/server)
e2e*/           Playwright suites: screenshots, cross-browser, multiplayer, PWA
public/         static assets (art, audio, PWA manifest, service worker)
scripts/        asset/icon generation, verification gates, release tooling
docs/           documentation (see below)
```

## Documentation

Browse it online at
**[mgummich.github.io/mexemexe-game/docs](https://mgummich.github.io/mexemexe-game/docs/)**,
or read the sources here:

| Doc | What it covers |
|---|---|
| [`docs/GAME_RULES.md`](docs/GAME_RULES.md) | Source of truth for the implemented rules |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Module map, data flow, where new code goes |
| [`docs/ARCHITECTURE_AUDIT.md`](docs/ARCHITECTURE_AUDIT.md) | Architecture risk register and audit evidence |
| [`docs/INVARIANTS.md`](docs/INVARIANTS.md) | System invariants and canonical scenarios |
| [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md) | Setup, scripts, env vars, troubleshooting |
| [`docs/TESTING.md`](docs/TESTING.md) | Test suites, verification gates, CI |
| [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md) | Performance budgets and target devices |
| [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md) | Threat model and trust boundaries |
| [`docs/DECISIONS.md`](docs/DECISIONS.md) | Durable decisions and rejected alternatives |
| [`docs/MULTIPLAYER.md`](docs/MULTIPLAYER.md) | Online protocol, server authority, alpha limits |
| [`docs/PWA_OFFLINE.md`](docs/PWA_OFFLINE.md) | What works offline, service worker, updates |
| [`docs/ASSETS.md`](docs/ASSETS.md) | Every generated asset, its path and how to replace it |
| [`docs/ROADMAP.md`](docs/ROADMAP.md) | Done / in progress / planned / deferred |
| [`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md) · [`docs/OPERATIONS.md`](docs/OPERATIONS.md) | Deploying and running the server |
| [`docs/OBSERVABILITY_PRIVACY.md`](docs/OBSERVABILITY_PRIVACY.md) | What is monitored, what is never collected |
| [`docs/PLAYTEST_GUIDE.md`](docs/PLAYTEST_GUIDE.md) | Running a playtest session |
| [`docs/ART_DIRECTION.md`](docs/ART_DIRECTION.md) · [`docs/AUDIO_DIRECTION.md`](docs/AUDIO_DIRECTION.md) | Visual and audio style guides |

## Known limitations

- Online rooms are alpha: no accounts, no ranked play or skill ratings, no chat,
  and no spectators (one FIFO casual matchmaking queue is available, and
  discovery is limited to rooms whose host explicitly listed them). Full list in
  [`docs/MULTIPLAYER.md`](docs/MULTIPLAYER.md).
- Background music is streamed, never cached, so it stays silent offline.
- Pointer-drag drops are verified in e2e through editor hooks, not raw
  synthetic pointer drags.
- The pixel font renders Portuguese accents slightly rough at small sizes.

## Contributing & license

Bug reports and pull requests welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md).
CI runs lint, unit tests, the build, the Playwright e2e, cross-browser,
multiplayer and PWA suites, and a container check that the server image boots
unprivileged — scaled to what the change touches, so a documentation-only pull
request runs none of them
([`docs/TESTING.md`](docs/TESTING.md)). A green `main` is what deploys the game
and docs to GitHub Pages, not merely the newest commit.

Licensed under the [MIT License](LICENSE).
