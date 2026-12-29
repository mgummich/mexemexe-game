# Architecture

MEXEMEXE! is a Vite + TypeScript + Phaser client with an optional static Rust
WebSocket server for online rooms. This document describes the code as it is
built; the ruleset it implements lives in [GAME_RULES.md](../reference/game-rules.md).
The measured baseline behind the maps below — module-by-module evidence, the
dependency-edge classification and the architecture risk register — is
[ARCHITECTURE_AUDIT.md](architecture-audit.md). The properties this structure
must preserve, and the scenarios that prove them, are
[INVARIANTS.md](../reference/invariants.md).

## Layering

```mermaid
flowchart TD
  subgraph Client["Browser Client (Vite + Phaser 4 Offline PWA)"]
    UI["Presentation Layer (scenes/, table/, ui/, audio/)"]
    Draft["Mexe Draft Editor (mexe-mode/draft.ts)"]
    LocalApp["Local Application (LocalMatch + GameStore)"]
    AI["Deterministic AI (ai/ — blind to hidden hands)"]
    OnlineApp["Online Application (OnlineSession + LobbyMachine)"]
    RulesTS["Pure Rules & Timing Kernel (src/rules + timing.ts)"]
    WSClient["WebSocket Transport & Validator (src/net/)"]

    UI -->|"user intents"| Draft
    Draft -->|"candidate table"| RulesTS
    UI -->|"confirm / draw"| LocalApp
    LocalApp -->|"applyGameAction"| RulesTS
    LocalApp <-->|"PlayerView observation"| AI
    AI --> RulesTS
    UI -->|"online intents"| OnlineApp
    OnlineApp <-->|"validated frames"| WSClient
    OnlineApp -->|"viewToState"| UI
  end

  subgraph Server["Optional Rust Room Server (axum on FROM scratch)"]
    WSEdge["HTTP /health /metrics & WS Admission (rate limits, Origin)"]
    AppCoord["Dispatcher & FIFO Matchmaking"]
    RoomAuth["Authoritative Room & OS CSPRNG Deal (TM-23)"]
    RulesRS["Mirrored Rust Rules & Timing (parity-locked)"]

    WSEdge <--> AppCoord
    AppCoord <--> RoomAuth
    RoomAuth --> RulesRS
  end

  WSClient <-->|"JSON over WebSocket (seat-redacted views, TM-01)"| WSEdge
  RulesTS -.-|"tests/integration/rules-rust-parity.test.ts"| RulesRS
```

```
rules/          pure functions + seeded rng, no Phaser/DOM/Date  ← the only rules authority
core/           event bus, settings, persistence, play log, PWA, lifecycle
game-state/     GameStore (the committed state slot) + LocalMatch (match orchestration)
mexe-mode/      table draft editor (break/split/merge/move, undo/redo/reset)
ai/             observation → candidates → evaluation → choice   ← rules + mexe-mode only
net/            wire protocol, WebSocket client, view→state projection,
                OnlineSession (online application state) + LobbyMachine (lobby state)
table/ ui/ scenes/ assets/ audio/ cosmetics/                  ← Phaser + DOM layer
localization/ tutorial/ demo/ verification/                   ← support
server/         authoritative Rust room server (mirrors src/net/protocol + src/rules under parity)
```

`core/` holds six non-presentation roles (bus, settings, persistence, play log,
lifecycle/haptics, PWA registration) and is forbidden by `tests/integration/boundaries.test.ts`
from importing presentation modules (`ui/`, `scenes/`, `cosmetics/`, `assets/`,
`audio/`, `verification/`); its remaining cross-module imports are pinned downward
to domain types and `localization/i18n` (see
[ARCHITECTURE_AUDIT.md](architecture-audit.md) ARCH-009).

Three layers, top to bottom, for gameplay and for online alike:

```
presentation            GameScene / OnlineScene: Phaser objects, input, animation, layout
   ↓ intents
application             LocalMatch · OnlineSession · LobbyMachine — no Phaser, no DOM, no clock
   ↓ actions
gameplay kernel         src/rules (+ src/game-state/actions.ts), pure and deterministic
```

and, online:

```
presentation → online application state (OnlineSession / LobbyMachine)
             → transport/protocol (src/net/client.ts, src/net/protocol.ts)
             → server authority (server/src/room/rooms.rs)
```

The application layer is the boundary a test should target: all three classes are constructible
and drivable in Node (`src/game-state/match.test.ts`, `src/net/online-session.test.ts`, `src/net/lobby.test.ts`),
and `tests/integration/boundaries.test.ts` fails if any of them acquires a scene, Phaser or DOM dependency.

**Hard rule:** `src/rules` is pure and deterministic — no Phaser, no DOM, no
`Date`, no `Math.random`. Everything in it is testable in Vitest without a
browser. The Phaser layer renders state and emits intents; it never decides
legality.

## Modules

| Path | Responsibility |
|---|---|
| `src/rules` | deck, seeded rng (`rng.ts`), shuffle, deal (`createNewGame`), meld analysis, table validation, turn legality, card conservation, win check, serialize, `draftFromCardIds` (card ids → draft, used by the server and by replay), `hash.ts` (one FNV-1a, shared by the wire digest and the replay digest) |
| `src/internal/platform` | `EventBus` (`events.ts`), settings + `localStorage` persistence, session play log, objective hints, results summary, error recovery, app sleep/resume, PWA registration |
| `src/game-state` | `actions.ts`: the local gameplay-action vocabulary and the pure `applyGameAction`. `store.ts`: `GameStore`, the one mutable slot for the committed local `GameState`, which only `dispatch` replaces — it emits nothing and imports no bus, so an online client and a server could both hold one. `match-clock.ts`: `MatchClock`, the running Blitz/Tempo clock and what its reaching zero means (the scene passes `now`, and paints). `match.ts`: `LocalMatch`, the local match's application boundary (turn cycle, AI turn routing, per-instance notifications). `replay.ts`: the deterministic reproduction format (record, validate, run). `timing.ts`: the one timing domain every timed mode runs on — turn clock, Perfect Rhythm, the assists, personal clocks, Heat and Tempo — pure, with `now` passed in, shared by the server and the client (see [specs/speed-modes-timing.md](../reference/specs/speed-modes-timing.md)) |
| `src/mexe-mode` | draft state: melds under edit, cards played from hand, undo/redo history |
| `src/ai` | `observation.ts` (the seat's player view), `evaluate.ts` (the neutral comparison of legal candidates), `ai.ts` (`SimpleAi`, `RearrangerAi`, the four personalities and difficulty tiers; presentation constants live in `src/ui/ai-style.ts`) |
| `src/net` | `protocol.ts` (shared wire types, redaction, boundary validation), `client.ts` (browser socket), `viewToState.ts` (server view → local-shaped state), `online-session.ts` (`OnlineSession`: the online match's application state and every policy over a server frame — staleness, desync/resync, seat-gap translation, missed-turn limit), `lobby.ts` (`LobbyMachine`: the explicit lobby state and its transitions), `errors.ts` |
| `src/table` | table layout, snapping, zoom, tap destinations, the portrait editor layout |
| `src/ui` | widgets, overlays, panels (settings, sectioned rules, pause), helper modes, AI personality presentation (`ai-style.ts`), regions, viewport, the online turn clock's readout arithmetic (`turn-clock.ts`, pure) |
| `src/scenes` | Boot, Menu, Setup, Game, Online, Tutorial, Win |
| `src/assets` | asset manifest, procedural fallbacks, card composition |
| `src/audio` | SFX player and the streamed music playlist |
| `src/cosmetics` | table themes, card backs, avatars (client-side only) |
| `src/localization` | pt-BR (default) + en-US dictionaries, `t(key)`, `plural(key, n)` |
| `src/tutorial` | scripted steps, fixture table, step director. `script.ts` carries the lesson's learning objectives, step by step |
| `src/internal/demo` | `?showcase=` scenarios used by the screenshot suite |
| `src/internal/verification` | `debug-api.ts` (`window.__MEXE__` shape and installation), `online-debug.ts` (the online surface, **built from** `OnlineSession`/`LobbyMachine` rather than assembled by them) — see [TESTING.md](../guides/testing.md) |
| `server/` | Rust crate (`server/Cargo.toml`): `main.rs` process + HTTP `/health`/`/metrics` + WebSocket upgrades/timers/signals + `--healthcheck`, `app.rs` constructible protocol dispatcher + broadcaster + matchmaking/rate-limit coordinator, `rooms.rs` room/turn authority, `seat.rs` one chair (type, creation, absence), `match_ledger.rs` per-match public round stats, `connections.rs` socket registry and rate-limit windows, `matchmaking.rs` casual FIFO queue, `metrics.rs` counters + Prometheus text, `config.rs` env parsing, `log.rs` redacting logger, plus `rules.rs`, `protocol.rs`, `timing.rs`, `rng.rs`, `hash.rs` and `display_name.rs` locked to TypeScript via `tests/integration/rules-rust-parity.test.ts` |

## Data model

```ts
type Suit = 'hearts' | 'diamonds' | 'clubs' | 'spades';
type Rank = 1..13;                  // 1 = Ace, low or high depending on the meld
interface Card {
  id: string;         // `${suit}-${rank}-d${deckId}` | `joker-d${deckId}-${n}`
  deckId: number;     // which of the two decks this card came from
  suit: Suit | null;  // null iff isJoker
  rank: Rank | null;  // null iff isJoker
  isJoker: boolean;
}
interface Meld { readonly id: string; readonly cards: readonly Card[] }
interface GameState {          // every field readonly — see State ownership below
  readonly seed: number; readonly players: readonly PlayerState[];
  readonly activePlayerIndex: number;
  readonly table: readonly Meld[];        // committed, always valid
  readonly drawPile: readonly Card[]; readonly turn: number;
  readonly winnerId: string | null;
  readonly phase: 'playing' | 'finished'; readonly config: RulesConfig;
}
```

`suit`/`rank` are nullable precisely so the type checker forces every card-face
read to handle jokers. The Mexe Mode draft is a separate structure (melds under
edit, hand cards played, undo history) and is never serialized into committed
state.

`RulesConfig` (`src/rules/types.ts`, `DEFAULT_RULES`) says what a game is dealt
from — deck count, jokers per deck, hand size — and nothing else. Meld legality
is fixed; see GAME_RULES.md.

## Rules API (`src/rules/rules.ts`)

`analyzeMeld(cards, config)` is the single source of meld truth — it tries a run
then a group and returns either `{ valid: true, kind, assignments }` or
`{ valid: false, reason }`. `isValidRun` / `isValidGroup` / `isValidMeld` /
`validateTable` / `getInvalidMeldReasons` are all thin wrappers around it, and
the server calls the same function, so client and server can never disagree
about legality.

Turn legality is `canConfirmTurn(state, draft)`, which checks: every draft meld
valid, at least one hand card added, card conservation (draft cards == committed
table + played hand cards), no committed table card missing, no duplicate or
foreign ids. It returns `{ ok: true }` or `{ ok: false, reasons }` where each
reason is an i18n key, so the FEITO button can render the exact translated
cause.

Other entry points: `createDeck`, `shuffleDeck`, `dealInitialHands`,
`createNewGame` (the one deal — offline play and the server both start a match
through it, so a seed means one game on both sides), `applyConfirmedTurn`,
`drawAndEndTurn`, `timerExpireTurn` (the server's online turn-timer expiry path
— see MULTIPLAYER.md §7b; local play never starts a timer), `checkWinner`,
`cardsConserved`, `serializeGameState` / `deserializeGameState`
(`GAME_STATE_VERSION = 2`). `createRng` lives next door in `src/rules/rng.ts`.

**Joker assignments** are derived on demand from the run/group search, never
stored in place of the card: jokers keep their own identity on the table, in
saves and on the wire.

**Draw-pile exhaustion ends the game immediately** — `drawAndEndTurn` on an
empty pile returns `phase: 'finished'` with `fewestCardsWinner`, ties broken by
earliest seat.

**Card conservation** has one implementation, `cardsConserved(state)`, derived
from `config.deckCount * (52 + config.jokersPerDeck)` and never hardcoded. The
save loader and the server's `assertConservation` both call it.

## Local game flow

```
MenuScene → SetupScene → GameScene
 START_TURN(player)
 ├─ human: edit draft (mexe-mode) → FEITO → dispatch(confirmTurn)
 │ └─ or COMPRAR → dispatch(drawAndEndTurn)
 ├─ ai: plan (sync, budgeted) → dispatch(confirmTurn), or dispatch(drawAndEndTurn)
 └─ then, from the returned outcome: finished → WinScene, else START_TURN(next)
```

### The local action path

Every local gameplay intent — human FEITO/COMPRAR, AI, the tutorial opponent, the
`window.__MEXE__` hooks — goes through one path and nothing else calls a `src/rules`
transition directly:

```
intent → GameScene.dispatch(action) → LocalMatch.dispatch → GameStore.dispatch
       → applyGameAction (pure) → outcome → onWin() | onTurnStart() → render
                                          ↘ MatchEvent → play log
```

| Piece | Where | What it owns |
|---|---|---|
| `GameAction` | `src/game-state/actions.ts` | the vocabulary: `confirmTurn`, `drawAndEndTurn`. Nothing else changes committed local state. |
| `applyGameAction` | `src/game-state/actions.ts` | preconditions (match still playing, actor is the active seat) then the `src/rules` transition. Pure — a test or replay can drive it without Phaser. |
| `ActionOutcome` | `src/game-state/actions.ts` | `{ ok: false, reasons }` (state untouched) or `{ ok: true, state, actorId, cardsPlayed, finished }`. |
| `GameStore.dispatch` | `src/game-state/store.ts` | the one mutable state slot, and the accepted actions kept for the replay. It announces nothing and imports no bus. |
| `LocalMatch` | `src/game-state/match.ts` | the local match's application boundary: the store, the announcement of what happened (`MatchEvent`, per instance), and AI turn routing (`runAiTurn` — decide, re-check, dispatch, or fall back to a draw). No Phaser, no timers. |
| `GameScene.dispatch` | `src/scenes/GameScene.ts` | presentation that follows an outcome: win vs next turn, animation, sound. |

The AI is on this same path: `GameScene` owns the thinking *pause* and the character's line,
`LocalMatch.runAiTurn` owns the decision and its routing to a `GameAction`. A search that yields
across frames and comes back after the match moved on (or was disposed) is reported `stale` and
dropped, rather than applied to a board it was not computed for.

### The AI foundation

Five steps, each with one owner, so later AI work changes *how well* a seat plays without
reopening what it may see or what counts as legal:

```text
observeForAi(state)          player view of the seat about to move   src/ai/observation.ts
  → candidate generation     drafts built with DraftEditor           src/ai/ai.ts
  → DraftEditor.canConfirm   the rules decide, per candidate         src/rules
  → base evaluation          one neutral comparison of legal moves   src/ai/evaluate.ts
  → deterministic choice     best features, stable tie-break         src/ai/ai.ts
  → LocalMatch.runAiTurn     confirmTurn / drawAndEndTurn            src/game-state/match.ts
```

**Observation.** `observeForAi` projects authoritative state into the seat's own view: own hand,
committed table, active seat, turn number, public per-seat metadata, rules config. Redacted: the
other hands' identities, the pile's order, and the deal seed (the pile's order, one step removed).
It is still a `GameState`, so `DraftEditor` and `canConfirmTurn` read it unchanged, and it is a
deep-frozen copy, so an engine cannot work in place on the board it is deciding about. The type is
branded: only `observeForAi` produces an `AiObservation`, so handing an engine authoritative state
does not compile. That is INV-A2 as a type rather than a habit, and it is the same information a
remote player is sent, which is why nothing here would need rewriting for a server-side AI.

**Decision.** `AiPlayer.decide(observation)` (or `decideSliced`, the same search yielding between
phases) returns gameplay intent — `confirm` with a draft, or `draw` — plus a `DecisionTrace`: what
the search structurally did (rearranged the table, declined a play out of patience, how many legal
candidates it weighed, how many of its trial budget it spent, the chosen draft's features). `createAi` reads that trace to attach an
`AiReason`, whose `key` is the `ai.why.*` line the player may be shown. It is observational
(INV-A7): the engines never read it back, it holds nothing the seat could not see, and it exists
because the reason used to be recovered by pattern-matching the prose the search wrote about
itself — so rewording an explanation could silently change what the game told the player. The inputs are the
observation and the engine's construction-time configuration (personality policy, search tier,
trial budget); there is no clock, no settings read, no scene and no unseeded randomness. Tie-breaks
are lexicographic rather than random, so no RNG is threaded in at all.

**Legality.** The AI owns none. Every candidate is a `DraftEditor` draft that `canConfirm`
accepted before it was kept, and `applyGameAction` validates it again on the way in. If the two
ever disagreed, `runAiTurn` draws instead of keeping the turn — a bug costs a card, not the match.

**Work budgets.** All three are counts, not durations: `SEARCH_BUDGET_TRIALS` (120k candidate
trials per decision), `MAX_CANDIDATES`/`EXPERT_MAX_CANDIDATES` (20/48 kept) and
`INTER_MELD_TRIPLE_CAP`. One trial budget covers both tiers on purpose — the tiers only ever
differed in how long they were allowed to run, and that difference only had an effect when the
bound actually bound, which is precisely the regime where the move stops being a function of the
state. The cap is a safety stop for pathological input, not a tuning knob: on the densest table
this game can deal (eight long runs, a 20-card hand, the Expert cap) the search finishes on its own
after ~23k trials in ~36 ms, and a fresh deal spends none at all. `DecisionTrace.trialsSpent`
reports the spend so that headroom stays measurable rather than assumed.

**Generation scope, honestly.** Nothing here is exhaustive. `SimpleAi` is **greedy**: hand melds in
a fixed order, then single-card extensions, first fit wins. `RearrangerAi` is a **bounded
heuristic search** over three shapes (edge steal, run split, single inter-meld move), seeded with
SimpleAi's own play, capped at `MAX_CANDIDATES`/`EXPERT_MAX_CANDIDATES` kept and
`SEARCH_BUDGET_TRIALS` attempted. Move classes outside those shapes are simply not generated.

**Evaluation.** `src/ai/evaluate.ts` compares legal candidates on five features in strict
priority: immediate win, then hand cards shed, then fewer jokers left on the shared table, then
fewer *stranded* cards left in hand, then the sorted played-card ids as a stable tie-break.
Ordinal, not a weighted sum — no amount of joker thrift buys back a card. Neutral on purpose:
personality lives in which candidates get generated (minimal play, joker holding, patience) and
difficulty in the search tier, not in these features.

**How far ahead it plans.** One ply, and that is a ceiling the rules impose rather than a shortcut.
`strandedCards` is the only feature that scores the state a move *leaves behind* (cards with no
possible partner left in hand), which is what separates two drafts that shed the same cards. Deeper
search would have to predict the next draw or the opponents' replies, and INV-A2 denies the AI both
the pile order and the other hands, so any such node would be invented rather than observed. The
depth therefore goes into breadth — more candidate shapes within the turn — not into future turns.

The actor differs between a human and an AI seat; the transition authority does not. UI intents
(open settings, zoom the table, hover a card, play a sound) are *not* actions and never become
ones.

Online is deliberately not on this path. An online client never commits authoritative state: it
sends an intent (`submit_turn` / `draw`) and waits for the server's `state_sync`. The server's own
action path is `RoomManager.claimTurn` (room exists, mid-match, caller is
the active seat at the revision it believes in) → the same `src/rules` transition → `commitTurn`.
Same semantics, different authority — see [MULTIPLAYER.md](../reference/multiplayer-protocol.md).

### Invalid transitions

Both action paths refuse rather than throw, with `ReasonCode`s the UI already translates:

| Attempt | Result |
|---|---|
| confirm or draw after the match finished | `reason.notYourTurn`, state untouched |
| action from a seat that is not the active player | `reason.notYourTurn` |
| illegal draft | the rules' own reasons from `canConfirmTurn` |
| online action at a stale `rev` | `reason.staleRevision`, client requests a resync |
| second online action while one is in flight | `reason.alreadySubmitted` |

### Events

There are two kinds, and the distinction is the point.

**Match notifications** (`MatchEvent` in `src/game-state/match.ts`) are published by the
`LocalMatch` instance that produced them, to listeners attached to *that instance*:

| Event | Publisher | Subscribers | Payload |
|---|---|---|---|
| `turn:confirmed` | `LocalMatch.dispatch` | play log | `{ playerId, cardsPlayed }` |
| `turn:drawn` | `LocalMatch.dispatch` | play log | `{ playerId }` |
| `turn:start` | `LocalMatch.dispatch` | play log | `{ playerId, turn }` |
| `game:won` | `LocalMatch.dispatch` | play log | `{ winnerId }` |

**App-lifetime facts** go on the process-global bus (`src/internal/platform/events.ts`), which now carries
exactly one:

| Event | Publisher | Subscribers | Payload |
|---|---|---|---|
| `viewport:changed` | `main.ts` resize handler | every scene, play log | `{ portrait }` |

Every event of either kind is a **notification of a fact that already happened**. None of them
advance the game: the turn cycle runs on `dispatch`'s returned outcome, so no subscriber is
load-bearing and delivery order carries no gameplay meaning. A refused action emits nothing.

Match notifications are per-instance precisely so that a listener attached to a finished match
cannot hear the next one, and so that state mutation never requires a global singleton to exist —
which is what lets `GameStore` be reused by an online client's projection (ARCH-004, ARCH-007).
Bus subscriptions return an unsubscribe and every scene calls it from
`this.events.once('shutdown', …)`. `GameScene` also calls `LocalMatch.dispose()` there, which is
what stops a yielding AI search from acting on a dead scene.

## Online game flow

```
OnlineScene (lobby)  ──create/join/ready/start──▶  server/src/room/rooms.rs
GameScene (online)   ──submit_turn / draw──────▶  validate with server/src/domain/rules.rs (parity with src/rules)
       ▲                                              │
       └──────── per-seat redacted GameView ◀─────────┘
```

The **server holds the only authoritative state** (both hands, draw-pile order,
whose turn it is, `rev`). Clients send intents and render the view they are
given; the draft editor stays a local scratchpad the server never sees until
FEITO. Each client receives a per-seat view containing its own hand, opponents
as counts, the committed table, `drawCount`, and the room's `RulesConfig` — the
**hand-privacy boundary**, which is also why `window.__MEXE__.state()` cannot
leak an opponent's hand online. `src/net/viewToState.ts` projects that view back
into a local-shaped `GameState` (placeholder cards for hidden information) so
the offline renderer draws it unchanged.

Full protocol, room lifecycle, reconnect and alpha limits: [MULTIPLAYER.md](../reference/multiplayer-protocol.md).

## RNG

`mulberry32(seed)` in `src/rules/rng.ts` — the deterministic contract lives beside the
domain that consumes it (ARCH-010 resolved). Offline, the seed comes from `?seed=` or the
clock at boot and is recorded in state and logs; local shuffles draw from the state's
stream and AI tie-breaks are deterministic and lexicographic, so the same seed replays the
same deal and the same AI decisions. Online, live deals have no seed and shuffle directly
from the OS CSPRNG (`getrandom` in `server/src/room/rooms.rs`, [THREAT_MODEL.md](threat-model.md) TM-23);
only non-production `MEXE_TEST_SEED` restores a seeded deal for deterministic test harnesses.

## Assets and rendering

Logical canvas 480×270, integer-scaled inside a 16:9 letterbox, `pixelArt: true`.
`src/assets/manifest.ts` lists every asset with key, path and dimensions;
`BootScene` GET-probes each path first and substitutes a procedural fallback
texture (`src/assets/fallbacks.ts`) for anything missing, so a missing file
never crashes the game. Fallbacks are reported in
`window.__MEXE__.missingAssets`, and verification fails if that is non-empty.
See [ASSETS.md](../reference/assets.md).

## UI design system

The UI is a small vocabulary, not a component library. Four modules own it, and
a new screen should reach for them before inventing anything:

| Concern | Owner | Contract |
|---|---|---|
| Semantic colours, control priorities, layering, control heights, spacing | `src/ui/tokens.ts` | Phaser-free. Name the **role** (`TEXT.muted`, `ACTION.danger`, `LAYER.panelContent`, `FOCUS.keyboard`, `STATE_FILL.error`), never a hex. `src/ui/tokens.test.ts` fails a raw `'#rrggbb'` anywhere in `src/ui` or `src/scenes`, and an integer colour used *inline*: an integer that is genuinely content (per-seat identity, the board's felt, a mask's coverage value) must at least be a named module constant whose comment says why it is not a token |
| Buttons, labels, text metrics, scene transitions | `src/ui/widgets.ts` | `PixelButton` is *the* button — its slab is a nine-slice, so one 168×60 texture serves every size from 128×24 to 16×14 without stretching its rim (Phase 29) — priority via `ACTION.*` + `primary: true`, states via `setEnabled` / `setSelected`, keyboard via `press()`. `fontStyle()` is the only place a font size is decided, so the large-text setting scales everything at once |
| Modal behaviour | `src/ui/overlay.ts` | `buildOverlay` draws scrim + panel and closes on a backdrop tap; `onEscape` stacks Esc so it backs out one level at a time; `closeOnShutdown` ties the panel's `close()` to the scene's shutdown, so a scene restart (every orientation flip) can't strand its listeners |
| World geometry and the two authored layouts | `src/ui/viewport.ts`, `src/ui/menu-layout.ts`, `src/ui/regions.ts` | Landscape 480×270 (widening to 630) and portrait 270×480 (growing to 630 on tall phones). Menu-family screens map their authored coordinates through `cx()`/`vy()` and sit on `woodPanel`; only the board has a hand-authored portrait layout |

Rules that follow from this:

- **One primary per screen.** `primary: true` is the screen's single call to
  action. Two full-strength greens beside each other is a bug, not emphasis.
- **State is never colour alone.** Ready/host/active/selected all carry a word
  or a ring as well (`setSelected`, the spelled-out lobby badges).
- **Gameplay colours are not chrome.** `STATUS_COLOR` (`src/table/snap.ts`) and
  the per-seat badge colours are rules/identity signals; reusing one as a title
  or a banner colour is exactly what the token layer exists to prevent.
- **Motion picks a band, not a number.** `src/ui/feel.ts` (`FEEL.fast` …
  `FEEL.major`) and `feelMs()`, which already returns 0 under reduced motion.
- **A screen with a stack is a flow, not a set of coordinates.** The lobby
  (`OnlineScene.renderLobby`) is the worked example: the informational blocks
  flow down from the room code, the controls are anchored up from VOLTAR, and
  the leftover space becomes the gaps. When the column genuinely cannot fit —
  a 270-unit landscape world at 125% text in the longer locale — it degrades in
  a fixed order (gaps close, the room code gives back its large-text bonus, the
  emote row goes, the *empty* chair goes) and never by dropping a seat, a
  control or an explanation. Each painted block is recorded in
  `window.__MEXE__.online.lobbyBoxes()`, which is what LB-46 asserts against on
  every engine.
- **A coarse pointer grows targets, never moves layout.** `view().touch` feeds
  `controlH()` and `TOUCH_TARGET`; the artwork keeps its authored size.
- **Phaser and the DOM share semantics, not implementations.** The board, menus
  and panels are Phaser. The DOM owns exactly what the canvas cannot do: the
  boot placeholder (`index.html`), the offscreen `<input>` that opens a mobile
  soft keyboard for the name/room-code screens (`OnlineScene.ensureTextInput`),
  and the PWA/error toasts (`src/internal/platform/pwa.ts`, `src/main.ts`). Each of those is
  created once, tracked, and removed on shutdown. Do not port one surface to the
  other for consistency's sake — share the *semantics* instead: those four DOM
  plates take their fill, ink, padding and z-order from `plateCss()`/`DOM_LAYER`
  in the same token module the canvas reads, so one re-point moves both surfaces.

## Localization

Two locales ship (`pt` default, `en`), and the shape below is what lets a third
be a dictionary edit rather than a code change.

- **Domain code never speaks prose.** Rules, game state, AI and the server
  produce stable codes (`ReasonCode`, `ServerErrorCode`, the `check.*` /
  `objective.*` / `game.lastMove.*` keys); presentation resolves them. A
  translated string is never part of a wire contract — see the failure model
  above.
- **One dictionary, one lookup.** `src/localization/i18n.ts` holds both locales
  and exports `t(key, params)` and `plural(key, n, params)`. There is no i18n
  framework and no runtime loader; the dictionary is a module, so a missing key
  is a build-visible edit rather than a fetch.
- **Interpolation, never concatenation.** `t('{player} wins', { player })`, not
  `player + ' wins'` — word order belongs to the locale. Every occurrence of a
  placeholder is replaced, so a locale may use a value more than once.
- **Quantities go through `plural()`.** It resolves `<key>.one` / `<key>.many`,
  plus `<key>.zero` where a locale declares one, and passes the count as `{n}`.
  It is a lookup rule, not a plural engine: a locale needing more CLDR forms
  than `pt`/`en` would need a real selector, and that is the point at which to
  add one.
- **Fallback is predictable.** Active locale → `pt` → the key itself. A blank
  string is never rendered, and in dev a missing key logs once; production stays
  quiet.
- **Accessible names are localized too.** The offscreen input's `aria-label` and
  `<html lang>` come from the same dictionary and the same `setLocale`, so no
  English label survives a language switch.
- **Layout assumes expansion.** Panel copy word-wraps, button captions shrink to
  their plate via `fitTextScale()`, and the lobby column degrades in a fixed
  order at 125% text in the longer locale (see the UI rules above). Copy refers
  to controls by name ("press FEITO"), never by screen position.

`src/localization/i18n.test.ts` holds the contracts: key parity across locales, no blank or
raw-key copy, every literal `t('…')` in `src/` declared, every `plural('…')` base
declaring `.one` and `.many`, interpolation, fallback and the dev warning.

## Accessibility

What the game guarantees, and what it does not. The guarantees are the ones a
change is allowed to break only deliberately; the limits are real and are stated
here rather than implied away.

**Guaranteed**

| Concern | How it holds | Enforced by |
|---|---|---|
| No critical meaning is colour-only | every state carries a word, glyph, ring or position as well (`✗` badges, spelled-out lobby badges, `setSelected`'s ring, the tutorial's `✗` refusal line) | `docs/explanation/architecture.md` UI rules; `window.__MEXE__.a11y` assertions in `tests/e2e/app/screenshot.spec.ts` |
| No critical meaning is sound-only | every cue that plays `sfx-invalid` also writes its reason somewhere visible — the reason line, the blocking-reason text, the tutorial step panel | `src/ui/objective.test.ts`, the tutorial-refusal e2e |
| Reduced motion is respected | `settings.motionScale()` returns 0 and `feelMs()` collapses cosmetic tweens; information-bearing changes stay (outline instead of pulse, arrow instead of wiggle). The boot placeholder, which runs before any JS, follows `prefers-reduced-motion` in CSS | `src/ui/motion.test.ts`, `tutorial-reduced-motion` e2e |
| Reduced motion is not a setting you have to find | seeded from the OS preference on first run (`systemSettings`, `src/internal/platform/persistence.ts`); a stored save always wins. The *language* is deliberately not seeded this way — pt-BR is the product default, and the language button is one tap from the menu | `src/internal/platform/persistence.test.ts` |
| Touch targets stay usable | `view().touch` grows `PixelButton`'s hit box to `TOUCH_TARGET` and `controlH()`'s coarse heights; artwork keeps its authored size | `src/ui/regions.test.ts` |
| Text can grow | `fontStyle()` is the single font-size choke point (+25% large text); `fitTextScale()` keeps captions on their plates instead of off the wood | `src/ui/tokens.test.ts` |
| The DOM surfaces are real controls | the update prompt is a `<button>`, the status plates are `role="status"`, the error toast is `role="alert"`, the offscreen room-code/name input carries a localized `aria-label`, and `<html lang>` tracks the chosen locale | `setLocale` (`src/localization/i18n.ts`), `src/internal/platform/pwa.ts`, `src/main.ts` |

**Not guaranteed — known limits**

- **The board is a canvas.** Cards, melds, the HUD and every panel are Phaser
  objects with no DOM node and no accessibility tree. A screen reader can reach
  the DOM plates listed above and nothing else. Making gameplay screen-reader
  navigable is a structural change (a parallel DOM mirror of board state), not a
  labelling pass, and has not been done.
- **Pinch zoom is off.** `user-scalable=no` in `index.html` is deliberate: a
  drag across the board must not become a browser gesture. The in-game large-text
  setting is the substitute for browser zoom, and it is the only one.
- **Keyboard reaches the game, not every gesture.** Esc, the FEITO/COMPRAR
  shortcuts and the focus ring's select-then-place path are keyboard-operable
  (`PixelButton.press()`); free-form dragging is not, and select-then-place is
  the supported equivalent rather than a drag emulation.
- **No compliance level is claimed.** Nothing here has been validated against a
  WCAG conformance level, and automated scanning is not part of any gate.

## Failure model

Two families, and every failure in the project is deliberately in one of them.

**Expected failure** — someone or something outside this code said no, or sent
something we do not accept. It is represented as *data*, never inferred from
unchanged state, and the layer that owns the player's language turns it into a
sentence.

| Where | Shape | Turned into copy by |
|---|---|---|
| rules legality | `ConfirmResult` / `MeldAnalysis` `ReasonCode` | `src/ui`, `src/table/invalid-detail` |
| local action | `ActionOutcome` `{ ok: false, reasons }` (`src/game-state/actions.ts`) | the scene that dispatched it |
| wire input | `parseClientMessage` → `{ error }` → `bad_message` | never shown; dev detail only |
| server refusal | `RoomManager` result `{ ok: false, error: ServerErrorCode }` → `ErrorMsg.code` | `errorMessage()` in `src/net/errors.ts` |
| connection | `ConnStatus` + `ConnReason` (`src/net/client.ts`) | `OnlineScene` |
| untrusted snapshot | `RulesError` with a `RulesInputErrorCode` | its caller's recovery path |
| stored settings/save | no failure: `parseSave` clamps per field to defaults | — |

**Unexpected failure** — an invariant this code was supposed to uphold did not
hold. It stays an exception and must reach a diagnostic path, never a silent
no-op:

| Where | Shape | Diagnostic path |
|---|---|---|
| rules invariants | `RulesError` with a `RulesInvariantErrorCode` (`badPlayerCount`, `deckTooSmall`, `illegalConfirm`, `corruptState`) | client: `window.onerror` → `__MEXE__.errors` + toast + return to menu (`src/main.ts`, `src/internal/platform/error-recovery.ts`). Server: `log.error` |
| server message handler | any `RulesError` or panic | `message_handler_error` + `message_handler_errors_total`, client gets `internal_error` with no detail |
| server turn tick | any `RulesError` | room dropped, `room_crashed` logged with the error *type* (`error_fields`), sockets closed |
| anything else in the process | any panic | `uncaught_exception` → exit 1, supervisor restarts |

Error codes are stable, presentation-neutral and localization-independent.
`ServerErrorCode` lives in `src/net/protocol.ts` and is mirrored in `server/src/domain/protocol.rs`
under `tests/integration/rules-rust-parity.test.ts`; `ReasonCode` lives in `src/rules/types.ts` (mirrored in `server/src/domain/rules.rs`). No UI branches on an
error *message*: `msg.message` is developer detail for logs and the trace, and
a raw exception text is never sent to a client or shown to a player.

### Deliberate fallbacks

These swallow a failure on purpose, because the alternative is worse than the
degraded behaviour:

- missing assets → procedural fallback textures, reported in `__MEXE__.missingAssets` (verification fails if non-empty)
- audio/haptics blocked → silent no-op (a browser autoplay policy is not an error)
- AI throws mid-decision → the AI draws and ends its turn, so a bug cannot hang the match
- storage blocked or full → reads return defaults, writes are dropped; the session works, it just does not survive a reload
- corrupt/partial `mexe-save` → per-field defaults (`parseSave`), never a throw

Everything else is either an expected failure with a code or an exception that
reaches one of the diagnostic paths above.

## Configuration ownership

Every configurable fact has exactly one owner. "Configurable" is reserved for
what genuinely varies by runtime or by match — the MexeMexe rules themselves
are code.

| Class | Owner | Validated | Notes |
|---|---|---|---|
| GAME_RULE | `src/rules` | — | Meld legality, turn structure, win condition. Not configurable, deliberately: nothing in `RulesConfig` reaches `analyzeMeld`. |
| MATCH_CONFIG | `RulesConfig` (`src/rules/types.ts`) + `DEFAULT_RULES` | fixed values; `createNewGame` refuses a deck too small or a player count outside 2–4 | Deck count, jokers per deck, hand size. Varies only because tests and fixtures need it to; the product ships `DEFAULT_RULES`. |
| MATCH_CONFIG (online) | `RoomSettings` (`src/net/protocol.ts`), server-owned | `normalizeRoomSettings` — presets are taken whole, `custom` is clamped to `CUSTOM_BOUNDS` | The client proposes and renders; it never applies a value. The lobby UI reads `CUSTOM_BOUNDS` rather than keeping its own ranges. |
| PLAYER_PREFERENCE | `src/internal/platform/settings.ts` over `src/internal/platform/persistence.ts` | `parseSave` — unknown/mistyped values fall back per field | Persisted in `mexe-save`. |
| CLIENT_RUNTIME_CONFIG | `src/internal/config.ts` | — | `resolveWsUrl` only: `?ws=` → `VITE_WS_URL` → same-origin default. |
| SERVER_RUNTIME_CONFIG | `server/src/transport/config.rs` `load_config` / `load_config_from_process_env` | once, at startup; a bad value exits with a message naming the variable | The env table is [OPERATIONS.md](../guides/operations.md). Room capacity, reconnect grace and idle lifetime default to `DEFAULT_MAX_ROOMS`, `DEFAULT_DISCONNECT_GRACE_MS` and `DEFAULT_IDLE_TIMEOUT_MS` in `server/src/transport/config.rs` (imported by `server/src/room/rooms.rs`). |
| BUILD_CONFIG | `vite.config.ts`, `.env.example` | — | `__APP_VERSION__`, `VITE_WS_URL`. |
| Shared room shape | `src/net/protocol.ts` | — | `ROOM_CODE_LENGTH`, `MAX_SEATS`, `SERVER_ERROR_CODES`, `TIMER_PRESETS`, `CUSTOM_BOUNDS` — facts both runtimes state, so they are stated once. |

Deliberate differences, kept rather than merged: the wire accepts a room code
up to 16 characters while a real one is `ROOM_CODE_LENGTH` (a probe is refused
at the boundary, a typo is refused by the room manager); the client trims a
display name to `MAX_NAME_LENGTH` for the seat row while the server trims to 64
as its own trust boundary.

There are no feature flags. Units are in the name (`*Ms`, `*Length`, `*Count`,
`*Ratio`); milliseconds are the only time unit that crosses a boundary.

## Persistence

Persistence is never a second gameplay authority. Nothing persisted can decide
a legality question, and no online state is restored from disk — a reconnect
recovers from the server (see [MULTIPLAYER.md](../reference/multiplayer-protocol.md) §7).

| Domain | Key | Store | Owner | Versioned | Validation | Lifetime |
|---|---|---|---|---|---|---|
| settings + progress + cosmetics | `mexe-save` | `localStorage` | `src/internal/platform/persistence.ts` (`settings` singleton reads/writes it) | `version: 1` envelope | `parseSave` — wrong version or corrupt JSON → defaults; every field of settings, progress and cosmetics sanitized per field (counts fall back, volumes clamp, unknown enum/cosmetic id or personality key is defaulted/dropped) | until cleared (`settings.resetData()`) |
| pre-v1 settings | `mexe-settings` | `localStorage` | same | unversioned | migrated through `sanitizeSettings` into `mexe-save` on first read, then removed | gone after one load |
| display name | `mexe.online.name` | `localStorage` | `src/net/client.ts` | no | trimmed to `MAX_NAME_LENGTH`; the server sanitizes it again | until cleared |
| recent rooms | `mexe.online.recent` | `localStorage` | `src/net/client.ts` | no | shape-checked per entry, code re-normalized, entries older than 6h dropped | 6h TTL, max 5 |
| reconnect token | `mexe.online.token` | **`sessionStorage`** | `src/net/client.ts` | no | paired with the endpoint that issued it; a token stored for another endpoint is never sent | tab session |
| offline shell | cache named by build version | Cache Storage | `public/sw.js` | cache name *is* the version | old caches deleted on activate | until a new build activates |
| play log | — | memory only | `src/internal/platform/playlog.ts` | — | — | page |

A room code is a locator, not a credential; the reconnect token is the one
credential and it is the one thing kept out of `localStorage`, in a different
key and a different shape, so it cannot be confused with history. No hidden
opponent information is persisted anywhere — see
[OBSERVABILITY_PRIVACY.md](observability-and-privacy.md).

### Supported recovery paths

What survives an interruption, and from which authority. A path not listed here
is not supported — it is not a bug report, it is this table.

| Interruption | Restored | From | Not restored |
|---|---|---|---|
| reload / crash / installed-app relaunch | settings, progress, cosmetics, display name, recent room codes | `mexe-save` + the `mexe.online.*` keys | the local match in progress — a reload of local play returns to the menu (SCN-34) |
| online reload / crash, same tab | the seat, and then the whole board | `reconnect(token)` from `sessionStorage`, then the server's snapshot | nothing local: the client replaces its state wholesale (INV-L3) |
| online reload in a new tab, or after the tab closed | nothing — the seat is reclaimed by the grace timer or lost | — | the token is deliberately tab-scoped |
| background / sleep / bfcache restore | the live session on the socket it already holds | `src/internal/platform/lifecycle.ts` → existing socket, resync on wake | no second socket and no second membership (SCN-43) |
| corrupt or unsupported stored data | per-field defaults; a refused snapshot throws `RulesError` and the boot path falls back | `parseSave` / `deserializeGameState` | the corrupt values — nothing partially trusted is kept (SCN-31) |
| blocked or full storage | everything, in memory, for this page | defaults + `NULL_STORAGE` | persistence itself; nothing crashes (INV-P4) |

The table has one rule behind it: local recovery restores *preferences*, online
recovery restores *a seat* and lets the server restore the state. Neither
restores gameplay from disk, which is why persistence never becomes the second
authority.

## Replay and reproduction

Three artifacts, three jobs. They share serialization helpers; they are not the
same format and must not merge:

```text
SAVE     serializeGameState        one whole state as one versioned envelope
REPLAY   src/game-state/replay.ts  reproduce how a match reached a state
PLAYLOG  src/internal/platform/playlog.ts       human/debug timeline and session statistics
```

A replay is **seed + start + ordered actions**, versioned separately from the
save format (`REPLAY_VERSION = 1`; `GAME_STATE_VERSION = 2` moves on its own
schedule, and a replay only embeds a save envelope in the snapshot case below):

```text
{ version, start, actions[], finalHash? }

start  { kind: 'new', seed, players, config }     the normal case
       { kind: 'snapshot', state }                tutorial/showcase states only
actions  { type: 'confirmTurn', actorIndex, melds: [{id, cardIds}] }
         { type: 'drawAndEndTurn', actorIndex }
```

Properties that make it worth having:

- **One gameplay authority.** `runReplay` folds each action through
  `applyGameAction` — the same function `GameStore.dispatch` calls. There is no
  replay-only transition, and a replay can only reach states live play can.
- **Card ids, never card identity.** Melds carry ids and `draftFromCardIds`
  (`src/rules`) resolves them against the state the action lands on, exactly as
  the server resolves `submit_turn`. A full two-player match is tens of kB.
- **`start.kind` is proven, not declared.** `replayOf` emits a seed start only
  when re-dealing from that seed reproduces the recorded initial state; a
  tutorial fixture or a showcase table therefore records as a snapshot.
- **Untrusted input.** `parseReplay` validates version, shape, action type,
  actor and meld shape; legality is left to `applyGameAction`, so there is no
  second legality check. Failures throw `RulesError` with
  `unsupportedReplayVersion`, `corruptReplay` or `replayDiverged`.
- **No platform.** `replay.ts` imports rules and actions only; it runs under
  `tsx`/Vitest with no Phaser, DOM, storage, socket or clock.

Capture and run: [DEVELOPMENT.md](../guides/development.md#reproducing-a-bug-from-a-replay).

**AI decisions are recorded, not recomputed.** A decision is reproducible on
its own terms — the search spends a trial budget and reads no clock (INV-A5) —
but a replay stores the action the AI actually produced anyway. That keeps the
engine out of the replay's trusted set: a replay from last week still runs
after the AI is retuned, and an AI turn is exactly as reproducible as a human
one.

**Online is not client-replayable.** `window.__MEXE__.replay()` returns `null`
online: the local store there holds `viewToState`'s redacted projection with
placeholder opponent cards, so its actions never ran against authoritative
state. Server-side reproduction would start from the dealt state. Network
race reproduction needs what a gameplay replay deliberately omits — revision
order, message arrival order, disconnect/reconnect timing — and belongs in a
transport-level trace, not in this format.

### Game-state snapshots

`serializeGameState` / `deserializeGameState` (`src/rules/rules.ts`) are the
one snapshot format. **Current version 2; no older version is supported and
there are no migrations** — nothing in the product writes a snapshot to
storage, so no v1 payload exists in any browser to migrate. The format is used
by determinism tests today and is the shape a future replay would build on.

Deserialization treats its input as untrusted, in this order: parse → require
the versioned envelope → version check → shape check → the gameplay invariants
(`cardsConserved`, `validateTable`, the same functions the server asserts).
Anything refused throws a `RulesError` with an input error code
(`corruptSave`, `unsupportedSaveVersion`) rather than producing a half-valid
state. A bare unversioned state is refused: a snapshot that cannot be dated
cannot be trusted. Serialization is deterministic — the same state produces
the same string, which is what `createNewGame` determinism tests compare.

## Compatibility policy

Four things carry a version, on four independent schedules. The policy is the
same for all four and it is deliberately narrow: **one supported version at a
time, and anything else is refused in a way the caller can act on.** No
format is read on a best-effort basis, because a half-understood save or frame
is worse than no save or no frame.

| Artifact | Version | Owner | Reads older | Reads newer | Refusal |
|---|---|---|---|---|---|
| save (settings/progress/cosmetics) | `version: 1` in `mexe-save` | `src/internal/platform/persistence.ts` | yes, one hop: the unversioned `mexe-settings` key migrates once, then is deleted | no — a future `version` is not 1, so the whole envelope is dropped | silent per-field fallback to defaults; the player keeps a working game, never a partial one |
| game-state snapshot | `GAME_STATE_VERSION = 2` | `src/rules/rules.ts` | no | no | `RulesError` (`corruptSave`, `unsupportedSaveVersion`) — the caller recovers |
| replay | `REPLAY_VERSION = 1` | `src/game-state/replay.ts` | no | no | refused with the version in the message; a replay is a developer artifact, so a loud failure is the right one |
| wire protocol | `PROTOCOL_VERSION = 12` | `src/net/protocol.ts` | no | no | `unsupported_version` on the client's first frame, shown as "reload the page to update" |

Rules that follow from it:

- **Versions move independently.** A protocol bump is not a save bump. The
  reason each one moved is recorded where it is owned, not here
  ([MULTIPLAYER.md](../reference/multiplayer-protocol.md) §4 for the wire).
- **Migration is bounded to one hop, and only for preferences.** The
  `mexe-settings` → `mexe-save` migration is the only one that exists and the
  only kind that is worth having: losing a preference is an annoyance, so it
  is worth code, while a gameplay artifact that cannot be read is simply not
  read. There is no migration framework and there should not be one.
- **A refused format never degrades silently into gameplay.** Preferences fall
  back to defaults; a snapshot, replay or frame throws or is rejected. This is
  the same rule as [§Persistence](#persistence): nothing persisted decides a
  gameplay question.
- **Client and server ship together.** `PROTOCOL_VERSION` is the coupling
  point, which is why a rollback rolls both or neither
  ([OPERATIONS.md](../guides/operations.md) §Rollback). The stale-client case is real
  even without a bad deploy — a service worker serves the previous build until
  its cache key changes ([PWA_OFFLINE.md](pwa-and-offline.md) §Cache versioning) —
  and that is exactly the player who is told to reload.
- **Adding a server error code is not a protocol bump.** Unknown codes already
  fall back to generic copy on older clients (`src/net/errors.ts`), so the
  vocabulary can grow without stranding anyone; changing the *shape* of a
  message is what bumps the version.

## System context

```text
Browser tab
 ├─ main.ts                  composition root: Phaser game, locale, PWA, resize, error recovery
 ├─ scenes/ (Phaser)         render + input + effects only
 ├─ game-state + mexe-mode   LocalMatch orchestration, committed state, the turn's draft
 ├─ net/online-session +     online application state and the lobby state machine
 │  net/lobby
 ├─ rules/                   canonical legality authority (mirrored in server/src/domain/rules.rs under parity)
 ├─ ai/                      local opponents (no network, no Phaser)
 ├─ core/ + localization/    settings, save, playlog, PWA, bus, copy
 ├─ verification/            window.__MEXE__ surface for Playwright
 ├─ localStorage /           mexe-save + online display name + recent rooms in localStorage;
 │  sessionStorage           mexe.online.token paired with its endpoint in sessionStorage
 ├─ service worker           offline shell + assets (see PWA_OFFLINE.md)
 └─ net/client.ts ── WebSocket ──┐
                                 ▼
                    Rust axum/tokio server (`server/`, optional, online only)
                     ├─ main.rs         process, HTTP /health & /metrics, WS upgrade, timers
                     ├─ app.rs          ServerApp — protocol dispatch, broadcasts, rate coordination
                     ├─ rooms.rs        RoomManager — authoritative room/match aggregate
                     ├─ matchmaking.rs  casual FIFO queue + CSPRNG v4 UUID generator
                     ├─ connections.rs  socket registry, rate-limit windows, proxy-aware IP
                     └─ rules.rs + protocol.rs  ← locked to src/rules + src/net/protocol by tests/integration/rules-rust-parity.test.ts
```

Actors: the local player (pointer/keyboard/touch), the AI (in-process, seeded),
remote players (via the server only), Phaser, the browser platform
(storage, service worker, vibration, clipboard, share), and the Playwright
suites (through `window.__MEXE__`, never through internals).

## Ownership and authority

| Concern | Authority | Everyone else |
|---|---|---|
| meld legality, turn legality, winner, draw | `src/rules` | may only ask, never decide |
| committed local game state | `LocalMatch` over `GameStore` (`src/game-state`) | reads through `state()`; `readonly` by type |
| online application state (revision, seat mapping, resync policy, missed-turn limit) | `OnlineSession` (`src/net/online-session.ts`) | the scene renders its answers; presentation decides none of them |
| lobby screen state and its transitions | `LobbyMachine` (`src/net/lobby.ts`) | `OnlineScene` renders it and dispatches into it |
| Mexe draft | `DraftEditor` (`src/mexe-mode`) | never serialized, never sent until FEITO |
| AI choice | `src/ai` behind `AiPlayer.decide` | scene only schedules and presents it |
| what an AI seat may know | `observeForAi` (`src/ai/observation.ts`) | no engine reads authoritative state — the type forbids it |
| how legal AI moves compare | `src/ai/evaluate.ts` | personality/difficulty choose policy and tier, never the features |
| online match state, `rev`, live CSPRNG deal, turn timer, room membership, host, ready, reconnect seat | the server's `RoomManager` | clients render the per-seat view they are given |
| hidden information | `buildView` redaction (`src/net/protocol.ts`) | no client path may reconstruct an opponent hand |
| settings, progress, cosmetics | `src/internal/platform/settings` over `persistence` | no scene-local copies |
| layout, sizing, orientation | `src/ui/viewport` + `src/ui/regions` + `src/table` | scenes consume, never re-derive |

Ownership facts worth knowing before changing anything:

- **The server does not use `GameStore`, but nothing about `GameStore` prevents
  it.** It holds committed state and applies actions; it emits nothing and
  imports no bus. `server/src/room/rooms.rs` calls `server/src/domain/rules.rs` directly because a
  room also owns `rev`, seat ownership and a server clock that a
  local store has no concept of — a legitimate difference in aggregate, not a
  coupling. The deal itself exists once (`createNewGame`). (ARCH-004.)
- **`GameScene` owns presentation, input and effects.** Match orchestration is
  `LocalMatch`; online state adaptation and resync policy are `OnlineSession`.
  The scene starts timers and paints; it decides no gameplay and no sync policy.
  (ARCH-001/ARCH-002.)
- **`OnlineScene` owns rendering and input.** Which screen is showing, what a
  server refusal costs, and when a search or a room mirror changes are
  `LobbyMachine`'s. (ARCH-003.)
- **Post-transition orchestration is the caller's, not a subscriber's.** Events
  announce facts; `GameScene.dispatch` decides what happens next. (ARCH-006.)

## Module categories and dependency rules

Five categories are enough for this repository. They describe what a module is
allowed to *know*, not where its file sits.

| Category | Modules | May depend on |
|---|---|---|
| **Domain** | `src/rules`, `src/mexe-mode` | domain only (plus the `Rng` type contract) |
| **Shared contract** | `src/net/protocol.ts`, `src/net/viewToState.ts` | domain types |
| **Application** | `src/game-state` (incl. `LocalMatch`), `src/net/online-session.ts`, `src/net/lobby.ts`, `server/src/room/rooms.rs`, `server/src/matchmaking/mod.rs`, the AI engine in `src/ai` | domain, shared contract, the seeded rng |
| **Presentation** | `src/scenes`, `src/ui`, `src/table`, `src/assets`, `src/audio`, `src/cosmetics`, `src/tutorial`, `src/internal/demo` | everything below it; `src/table` additionally stays effect-free |
| **Platform / infrastructure** | `src/internal/platform/*`, `src/net/client.ts`, `server/src/main.rs`, `server/src/transport/connections.rs`, `src/internal/verification` | domain + shared contract + application contracts |

Cross-cutting and unowned by a layer: `src/localization` (data), `src/internal/config.ts`
(query params).

Allowed directions, in one line: **domain ← application ← presentation**, with
platform adapters called *from* application/presentation, never the reverse.
`server/` is application + infrastructure over the *same* domain and shared
contract as the client — that shared edge is the point, not an accident.

### Forbidden directions

| Forbidden edge | Why | Status |
|---|---|---|
| `rules`/`mexe-mode`/`game-state` → Phaser, DOM, `localStorage`, WebSocket, service worker | destroys determinism and node-only testability | enforced (`tests/integration/boundaries.test.ts`) |
| `rules`/`mexe-mode`/`game-state`/`table` → `Math.random`, `Date.now`, `performance.now` | a seed must replay exactly | enforced (`tests/integration/boundaries.test.ts`) |
| anything outside `scenes`/`ui`/`assets`/`audio`/`main.ts` → `phaser` | keeps the domain portable | enforced (`tests/integration/boundaries.test.ts`) |
| `server/` → client presentation / browser / Node dependencies | the server stays a pure Rust crate locked to `src/rules` + `src/net/protocol` by differential parity | enforced (`tests/integration/boundaries.test.ts` + `tests/integration/rules-rust-parity.test.ts`) |
| presentation → a second legality implementation | one `analyzeMeld`, one `canConfirmTurn` | enforced (`tests/integration/boundaries.test.ts`) |
| `src/ai` → opponent hand identities | AI must not see what a player cannot | **type system** — `AiObservation` is branded, so only `observeForAi` can produce what `decide` accepts (§AI, above); plus the redaction tests in `src/ai/ai.test.ts` and `tests/integration/property/ai.property.test.ts` |
| `src/internal/platform/*` → `ui`, `cosmetics`, `ai`, `verification` | makes the platform layer unusable without presentation | enforced (`tests/integration/boundaries.test.ts`; remaining documented exception: `persistence` → `aiDifficulty`/`cosmetics` value enums) |
| `src/game-state` → the global bus | announcement, not turn application — the shareable half lives in `src/rules`, the transition in the pure `applyGameAction` | enforced (`tests/integration/boundaries.test.ts` forbids bus imports in `src/game-state`) |

New violations belong in the [ARCHITECTURE_AUDIT.md](architecture-audit.md)
register as an `ARCH-xxx` finding with a phase, not in a second list.

## State ownership and mutation rules

The authority table above says who decides. This says who may write.

| State | Canonical owner | Mutation entrypoints | Readers | Lifetime |
|---|---|---|---|---|
| committed local `GameState` | `GameStore`, held by `LocalMatch` (local) or `OnlineSession` (the online projection) | `confirmTurn`, `drawEndTurn` only | scenes, demo, tests via `state()` — the live object, readonly **by type** (ARCH-005 resolved) | match |
| per-match screen state (selection, focus, editor scroll, zoom/pan, announce latches) | `MatchViewState` in `GameScene` | scene methods | `GameScene` render | match — replaced wholesale on each start |
| lobby screen state | `LobbyMachine` | its named transitions only | `OnlineScene` render, debug adapter | one visit to the online scene |
| Mexe draft | `DraftEditor` | its own editing methods | `GameScene` render + `canConfirmTurn` | one turn |
| authoritative room/match state | `RoomManager` | `RoomManager` methods only | `server/src/main.rs` / `server/src/transport/app.rs` broadcast path | room |
| seat ownership / reconnect token | `RoomManager` | `join`, `reconnect`, `disconnect`, `sweep` | `server/src/main.rs` / `server/src/transport/app.rs` | room |
| turn timer | `RoomManager` | `startTurnClock`, `advanceStalledTurns` | clients render `turnMsLeft` | turn |
| lobby view | `OnlineScene` | its own handlers, from server messages | its render methods | scene (mirror, never authority — ARCH-003) |
| settings / progress / cosmetics | `src/internal/platform/settings` | `settings.update*` | everywhere | app |
| connection state, name, tokens | `NetClient` | `NetClient` | `OnlineScene`, `GameScene` | socket |
| scene UI state | the owning scene | scene methods | that scene | scene instance; reset in lifecycle code |

Rules that follow from the table: a mirror of server state is never written
locally except from a server message; derived values (helper flags, joker
assignments, `turnMsLeft`, invalid-meld reasons) are recomputed, never cached as
a second authority; and nothing outside the owner mutates an owned object in
place.

## Side-effect boundaries

| Effect | Allowed in |
|---|---|
| Phaser, DOM, input | `src/scenes`, `src/ui`, `src/main.ts` |
| `localStorage` | `src/internal/platform/persistence.ts` and `src/net/client.ts` — nowhere else |
| timers, `Date.now` | scenes, `src/net/client.ts`, `server/` (the `RoomManager` clock is injected) |
| randomness | seeded `createRng` for anything a seed must replay; `Math.random` only in non-gameplay paths (reconnect jitter, sfx detune, one cosmetic AI emote roll) |
| WebSocket | `src/net/client.ts`, `server/src/main.rs` |
| service worker, connectivity | `src/internal/platform/pwa.ts` |
| audio, haptics | `src/audio`, `src/internal/platform/haptics.ts` |
| clipboard, share, URL params | `OnlineScene`, `src/internal/config.ts`, `src/internal/verification/debug-api.ts`, `src/internal/demo` |
| **none of the above** | `src/rules`, `src/mexe-mode`, `src/game-state`, `src/table`, `src/net/protocol.ts`, `src/net/viewToState.ts` |

The last row is the one that matters most. `tests/integration/boundaries.test.ts` enforces
it for `src/rules`, `src/mexe-mode`, `src/game-state`, `src/table` and the wire
contract; the rest of the table is still convention (ARCH-019).

Effects are worth separating by *kind* when deciding where one belongs:

| Kind | Examples | Where it may live |
|---|---|---|
| gameplay | local deal and shuffles | the state's seeded rng (live online deals use OS CSPRNG) |
| application | turn clock, reconnect schedule, rate-limit windows, persistence writes | `game-state`/`server/*` application modules and their platform adapters |
| platform | storage, sockets, service worker, wall clock, haptics | `src/internal/platform/*`, `src/net/client.ts`, `server/src/main.rs` |
| presentation | Phaser, DOM, audio, animation timers, sfx detune | `src/scenes`, `src/ui`, `src/audio`, `src/main.ts` |

### Platform ownership

The rows above *are* the platform seams. There is no generic platform layer and
no port without a current caller — a port is introduced only where it buys
testability or removes a leak, which today means the ones already here:

| Seam | Contract | Implementations |
|---|---|---|
| clock (server) | injected into `RoomManager` (clock, codes, tokens, seed) | `SystemTime` in `server/src/main.rs`; fakes in `server/tests/server_unit.rs` |
| app visibility | `onAppHidden` / `onAppVisible` (`src/internal/platform/lifecycle.ts`), `doc`/`win` injectable | browser listeners; plain objects in tests |
| storage | `src/internal/platform/persistence.ts` (`mexe-save`) and `src/net/client.ts` (name, reconnect token) — domain-specific APIs, not a generic `StorageService` | `localStorage`/`sessionStorage`, with a no-op fallback when storage is blocked |
| connectivity / service worker | `src/internal/platform/pwa.ts` | browser only |
| transport | `NetClient` over the shared `src/net/protocol` contract | browser WebSocket; the server speaks the same contract |
| URL input | read where it enters: `src/internal/config.ts` (`?ws=`), `src/internal/verification/debug-api.ts` (`?seed=`, `?playlog=`, capture flags), `src/internal/demo` (`?showcase=`) | browser `location` |
| haptics, audio | `src/internal/platform/haptics.ts`, `src/audio` | browser only; never consulted by application logic |

**Wall clock vs gameplay time.** No gameplay transition reads a clock: the deal
comes from a seed, and turn expiry is a server decision (`advanceStalledTurns`
→ `timerExpireTurn`) that arrives as an ordinary transition. The client renders
`turnMsLeft`; it never decides expiry. `performance.now()` appears in the play
log's relative timeline, outside the state transition; the AI's search budget
is a trial count, so no clock reaches move selection either.

**Non-browser reuse.** `rules`, `mexe-mode`, `game-state` (including
`replay.ts`), `net/protocol`, `net/viewToState`, `table` and the AI engine run
under plain Node today — `scripts/replay.ts` and `scripts/simulate.ts` are the
proof, and `tests/integration/boundaries.test.ts` blocks new upward imports out of `src/internal/platform`.

## Enforcement status

Which mechanism actually holds each architectural rule today. Cheapest
sufficient mechanism wins; a rule with no mechanism is a rule that regresses
during restructuring (ARCH-019).

| Rule | Mechanism |
|---|---|
| domain purity (no Phaser/DOM/storage/socket in rules, draft, store, layout, wire contract) | **test** — `tests/integration/boundaries.test.ts` |
| no unseeded randomness or wall clock in gameplay | **test** — `tests/integration/boundaries.test.ts`, plus determinism tests |
| Phaser confined to the presentation layer | **test** — `tests/integration/boundaries.test.ts` |
| server stays a pure Rust crate locked to shared rules/protocol/timing | **test** — `tests/integration/boundaries.test.ts` + `tests/integration/rules-rust-parity.test.ts` |
| client and server share one protocol and version | **test** — `tests/integration/rules-rust-parity.test.ts` locks `server/src/domain/protocol.rs` to `src/net/protocol.ts` |
| server authority and hidden-hand privacy | **test** — `server/tests/server_unit.rs`, `tests/integration/server/*`, `verify:multiplayer`, OH-26 |
| card conservation, table legality, determinism | **test** — `rules`, `draft`, `probes`, `server/src/room/rooms.rs` |
| no telemetry in the client | **test** — `tests/integration/no-telemetry.test.ts` |
| `src/rules` is the only legality authority | **test** — `tests/integration/boundaries.test.ts` fails if any module outside `src/rules` declares one of the legality functions |
| extracted application orchestration stays Phaser-free and DOM-free | **test** — `tests/integration/boundaries.test.ts` over `match.ts`, `online-session.ts`, `lobby.ts` |
| product code does not depend on the verification adapters | **test** — `tests/integration/boundaries.test.ts` |
| the tutorial cannot legalize an illegal move | **test** — `src/tutorial/tutorial.test.ts` (authority boundary) |
| one owner per mutable state domain | **type system** for `GameState`/`DraftState` (`readonly` fields, checked in `tests/integration/boundaries.test.ts`); **convention** elsewhere |
| `core` does not depend upward | **test** — `tests/integration/boundaries.test.ts` pins the known upward imports as an exact allowlist, so the ARCH-009 violations cannot grow (they are listed, not forgiven) |
| scene state reset on relaunch | **construction** — the per-match owners (`MatchViewState`, `LocalMatch`, `OnlineSession`, `LobbyMachine`) are replaced, not re-initialised field by field |

The invariants these mechanisms protect, and the scenarios that exercise them,
are in [INVARIANTS.md](../reference/invariants.md).

## Lifecycles and cleanup

| Lifecycle | Owner | Must be released |
|---|---|---|
| boot | `src/main.ts` | nothing (page lifetime) |
| local match / tutorial | `GameScene` | bus + settings + app-visibility subscriptions, AI timer, hesitation timer, guard timer, emote timers, ambience, the `pointercancel` listener, playlog human seat |
| online lobby | `OnlineScene` | `NetClient`, bus + connectivity subscriptions, the offscreen DOM input, debug hooks |
| online match | `GameScene` (client) / room (server) | socket subscriptions, pending-proposal timeout, turn-timer tick, reconnect ticker |
| reconnect | `NetClient` schedule + server grace window | reconnect timer; the seat is released by the server's grace expiry or `sweep` |
| rematch | `RoomManager.recycleForRematch` | the room is reused in place, not recreated |
| server process | `server/src/main.rs` shutdown task | three intervals, open WebSocket sessions (`server_shutdown`), the TCP listener, with a 5s hard-exit backstop |

Every scene releases through `this.events.once('shutdown', …)`.

Because Phaser keeps one scene instance for the whole page load, a field
initializer runs once per *page*, not once per match. That is handled by
ownership rather than by a checklist: `GameScene.resetForNewMatch()` replaces
`MatchViewState` (all per-match screen state) and `create()` builds a fresh
`LocalMatch` or `OnlineSession`; `OnlineScene.create()` builds a fresh
`LobbyMachine`. What remains in those methods is the handful of live Phaser
resources that must be *stopped*, not re-initialised. A new per-match value
belongs on one of those owners; a field added to a scene directly is a statement
that it survives a match (today: the hand-sort preference, and Phaser objects
torn down in `shutdown`). `GameScene` also calls `LocalMatch.dispose()` on
shutdown, which is what an in-flight AI search checks before acting.

`playlog` follows the same rule: `main.ts` owns the app-lifetime subscription
(`attachAppEvents`, orientation only) and `GameScene` owns the match-lifetime one
(`attachMatch`), detached with the rest of its subscriptions on shutdown
(ARCH-007).

### Explicit state machines

These are the lifecycles whose states are a value you can read, not a set of booleans to infer:

| Machine | States | Owner | Transitions |
|---|---|---|---|
| match | `GameState.phase`: `playing` \| `finished` (+ `winnerId`) | `src/rules` transitions, held by `GameStore` (local) / `RoomManager` (online) | only `applyGameAction` locally; only `submitTurn`/`drawEndTurn`/`advanceStalledTurns` on the server |
| turn | `GameState.activePlayerIndex` / `turn` | same | one per accepted action; no partial turn is ever committed (the draft never leaves the client until FEITO) |
| draft | `DraftEditor` history (untouched / edited / confirmable), `canConfirm()` | `DraftEditor` | its own edit methods; discarded whole on confirm, draw, rejection or `state_sync` |
| lobby screen | `LobbyPhase`: `idle` \| `join` \| `name` \| `lobby` \| `custom` \| `party` \| `browse` \| `queue` \| `matched` \| `error` | `LobbyMachine` (`src/net/lobby.ts`) | one named method per input (`roomJoined`, `roomState`, `queueState`, `roomList`, `serverError`, `back`, `retry`, …), each returning the `LobbyEffect`s the scene performs. A **screen** machine mirroring server state, never an authority. Tested directly in `src/net/lobby.test.ts` (ARCH-003) |
| online match session | revision, seat map, `resyncing`, desync count | `OnlineSession` (`src/net/online-session.ts`) | `applySync` (stale / desync / applied), `rejection`, `timeout`, `applyGameOver`. Tested against recorded server frames in `src/net/online-session.test.ts` (ARCH-002) |
| connection | `NetClient` status: `closed` \| `connecting` \| `open` \| `reconnecting` | `NetClient` | `connect`/`retryNow`/socket events; the reconnect schedule is the client's, the seat grace window is the server's |
| room | `RoomManager` room record: lobby → started (`state !== null`) → finished → recycled for rematch → swept/closed | `RoomManager` | `startGame`, turn actions, `recycleForRematch`, `sweep`. A rematch reuses the room in place and resets per-match state (`rev`, ready flags, `missedTurns`, `winningMove`), so no prior-match value survives into the new one |

Everything that can refuse does so with a `ReasonCode` — see *Invalid transitions* above. Nothing
here is a generic state-machine framework, and none of it should become one.

## Where new code goes

| Change | Goes in | Never in |
|---|---|---|
| A rule, a legality check, a new reason code | `src/rules` (+ tests in `src/rules/rules.test.ts`) | a scene, the server, the UI |
| Table editing behaviour | `src/mexe-mode` | `GameScene` |
| Layout, snapping, zoom maths | `src/table` (pure, unit-tested) | `GameScene` |
| A new widget, panel or helper affordance | `src/ui` | `src/rules` |
| A colour, control height, spacing step or z-layer | `src/ui/tokens.ts`, as a semantic name | a literal in a scene |
| AI behaviour or a new personality | `src/ai` | `src/game-state` |
| A new wire message or field | `src/net/protocol.ts` **and** `server/` together, bumping `PROTOCOL_VERSION` | client-only shortcuts |
| Player-visible text | `src/localization/i18n.ts` (both locales) | inline literals |
| A new asset | `public/assets/` + `src/assets/manifest.ts` + ASSETS.md | hardcoded paths |
| A setting | `src/internal/platform/settings.ts` (+ the settings panel) | scene-local state |
| A server error code | `SERVER_ERROR_CODES` in `src/net/protocol.ts` + copy in both locales | a free-form `message` the client parses |
| A server tuning knob | `server/src/transport/config.rs` `load_config` + the OPERATIONS.md table | `std::env` read from an arbitrary module |
| Something to persist | its own small store next to its owner, with validation on read | a new key written from a scene |

Principles worth keeping:

- **No gameplay authority in the UI.** Scenes render and forward intents. If a
  question is "is this legal?", `src/rules` answers it.
- **No `Math.random` or `Date.now` in gameplay.** Use the state's seeded rng, so
  a seed replays exactly.
- **The server is authoritative online.** A client never decides a turn was
  legal, never advances `rev`, and never sees hidden information.
- **Client and server agree on `src/rules` by parity gate.** Adding a validation rule to only one
  side fails `tests/integration/rules-rust-parity.test.ts`; update `src/rules` and `server/src/domain/rules.rs` together.
- **Docs are part of the change.** A rules change updates GAME_RULES.md, a
  protocol change updates MULTIPLAYER.md, a new asset updates ASSETS.md.
