# Invariants and canonical scenarios

**Canonical for:** the properties MEXEMEXE! must preserve through any future
refactor, and the reusable scenario library that proves them.

**Not canonical for:** the rules themselves ([GAME_RULES.md](game-rules.md)),
the architecture ([ARCHITECTURE.md](../explanation/architecture.md)), the risk register
([ARCHITECTURE_AUDIT.md](../explanation/architecture-audit.md)) or the test portfolio and its
gates ([TESTING.md](../guides/testing.md)).

An invariant here earns its place by being **meaningful, testable or
inspectable, owned by one layer, and independent of implementation shape**. The
set is deliberately small: these are the things a restructuring must not break,
not a style guide.

Two ID spaces already exist and are not duplicated here:

- **GQA-xx** ([TESTING.md](../guides/testing.md)) are *risk* rows — what could hurt a
  player and which suite is the strongest proof. INV-xx are *properties* — what
  must be true of the system. They cross-reference.
- **LB/OM/OP/OS/OH/ON-xx** are multiplayer acceptance IDs owned by
  [MULTIPLAYER.md](multiplayer-protocol.md) and the suites. Scenarios point at them
  rather than restating them.

## Invariant register

Enforcement column: **test** (a suite fails), **type** (the compiler refuses),
**structure** (only one implementation exists to call), **convention** (review
only — the regression risk during Phase 3/4 extraction).

### Game and rules — owner: `src/rules`

| ID | Invariant | Enforced by | Scenarios |
|---|---|---|---|
| INV-G1 | No card is lost, duplicated or invented. Hands + table + draw pile always hold the dealt id set exactly. | test — `expectCardConservation` (`tests/integration/helpers/invariants.ts`), re-checked every turn over 40 seeds in `probes`, after every generated action in `tests/integration/property/state.property.test.ts`, and `assertConservation` on the server after every accepted turn | SCN-01..08, SCN-12, SCN-20 |
| INV-G2 | Committed table is always legal: every meld on it satisfies `analyzeMeld`. | test — `rules`, `probes` (after every turn) | SCN-01, SCN-09, SCN-12 |
| INV-G3 | A confirmed turn adds ≥1 card from the active hand and removes no card that was on the committed table. | test — `canConfirmTurn` cases (`noHandCard`, `cardMissing`) in `src/rules/rules.test.ts` | SCN-03, SCN-10, SCN-11 |
| INV-G4 | Jokers keep their physical identity. A joker's meld role is derived on demand; it is never written into the card, a save or the wire. | structure + test — assignments are returned by `analyzeMeld`, never stored; `src/rules/rules.test.ts` joker cases | SCN-06, SCN-35 |
| INV-G5 | At most one joker per meld; a group is 3–4 cards with unique natural suits; a run never wraps K-A-2. | test — `src/rules/rules.test.ts`, `src/ai/ai.test.ts` (never proposes a two-joker meld across seeded games), `tests/integration/property/rules.property.test.ts` (a second joker in *any* constructed meld is refused) | SCN-06, SCN-09 |
| INV-G6 | The winner is deterministic: `checkWinner` (empty hand) or `fewestCardsWinner` on pile exhaustion. No other code decides it. | structure + test — plus three golden replays that end each way (`win-empty-hand`, `ai-match-finish`, `four-seat-pile-out`, the last on the seat-order tiebreak) | SCN-07, SCN-08 |
| INV-G7 | Draw-pile exhaustion ends the match. No state can loop forever. | test — `probes` (every seed terminates), `src/ai/ai.test.ts` empty-pile cases | SCN-08, SCN-16 |
| INV-G8 | The dealt card count is exactly `deckCount × (52 + jokersPerDeck)` and conservation is checked against that set, not a total. | test — `TOTAL_CARDS` in `tests/integration/helpers/invariants.ts`, `createDeck` cases | SCN-01 |
| INV-G9 | An illegal draft can never become committed state: `applyConfirmedTurn` re-runs `canConfirmTurn` and throws `RulesError('illegalConfirm')` rather than committing. | structure + test | SCN-03, SCN-10, SCN-11, SCN-21 |

### State — owners: `LocalMatch`/`GameStore`, `DraftEditor`, `OnlineSession`, `RoomManager`

| ID | Invariant | Enforced by | Scenarios |
|---|---|---|---|
| INV-S1 | Draft state and committed state are distinct structures. The draft is never serialized, never persisted and never sent until FEITO. | structure (separate types/modules) + test — `src/mexe-mode/draft.test.ts` | SCN-05, SCN-09, SCN-21 |
| INV-S2 | Every mutable state domain has exactly one owner, listed in [ARCHITECTURE.md](../explanation/architecture.md#state-ownership-and-mutation-rules). No second writer. | type system for committed `GameState`/`DraftState` (readonly, guarded by `tests/integration/boundaries.test.ts`); convention elsewhere (ARCH-005 resolved) | SCN-14, SCN-22 |
| INV-S3 | Derived values are recomputed, never stored as a second authority — joker assignments, helper flags, `turnMsLeft`, invalid-meld reasons. | convention + test — `src/net/room-settings.test.ts` keeps the ticking clock out of the state digest | SCN-26 |
| INV-S4 | A finished game cannot silently continue: `phase: 'finished'` and `winnerId` are set together, and no turn is applied afterwards. | test — `rules`, `src/game-state/actions.test.ts` (local actions refuse with `reason.notYourTurn`), `server/tests/server_unit.rs` (post-finish clock) | SCN-07, SCN-25 |
| INV-S7 | Committed local state changes only through a validated application action. Every local actor — human, AI, tutorial opponent, `window.__MEXE__` — goes through `LocalMatch.dispatch` → `GameStore.dispatch`; nothing else calls a `src/rules` transition. A refused action leaves the state untouched and announces nothing. | test — `src/game-state/actions.test.ts`, `src/game-state/match.test.ts` | SCN-07, SCN-14 |
| INV-S8 | Applying an action never requires a process-global event bus. `GameStore` imports none; a match announces its facts to listeners attached to that instance, so a finished match cannot reach the next one. | test — `src/game-state/actions.test.ts` (no bus import), `src/game-state/match.test.ts` (per-instance listeners) | SCN-07, SCN-14 |
| INV-S5 | Turn ownership is explicit: locally `activePlayerIndex`; online the server's `activeSeat`, mapped through `matchSeats` so a lobby seat gap never shifts a player. | test — `server/tests/server_unit.rs` (rooms + `lobby_soak` seat/player-index mapping every step) | SCN-22, SCN-26 |
| INV-S6 | Valid committed state round-trips through `serializeGameState`/`deserializeGameState` at `GAME_STATE_VERSION`. | test — `src/rules/rules.test.ts`, `tests/integration/property/serialization.property.test.ts` (round-trip and named-corruption refusal over generated states) | SCN-35 |

### Randomness — owner: `src/rules/rng` + the state's seed

| ID | Invariant | Enforced by | Scenarios |
|---|---|---|---|
| INV-R1 | All gameplay randomness comes from the state's seeded stream, except a live online deal (INV-R3). No `Math.random`, `Date.now` or wall clock in `rules`, `mexe-mode`, `game-state`, `table` or the wire contract. | test — `tests/integration/boundaries.test.ts` scans those folders | SCN-02 |
| INV-R2 | Same initial state + same seed + same action sequence ⇒ identical result, including AI decisions. | test — `probes` determinism, `src/ai/ai.test.ts` determinism, `tests/integration/property/state.property.test.ts` (same state + action twice), the golden replay corpus | SCN-02, SCN-16 |
| INV-R3 | Online, the server shuffles a live deal from the OS CSPRNG, so no seed reproduces it. No client input reaches it. | test — `server/tests/server_unit.rs` (`a_production_deal_cannot_be_rebuilt_from_a_seed`); structure — no protocol message carries a seed | SCN-20 |
| INV-R4 | Non-gameplay randomness (reconnect jitter, sfx detune, the cosmetic AI emote roll) never changes a game outcome. | convention — documented exception, see ARCH-017 | — |

### AI — owner: `src/ai` behind `AiPlayer`

| ID | Invariant | Enforced by | Scenarios |
|---|---|---|---|
| INV-A1 | The AI only ever proposes actions `src/rules` accepts. It owns no legality of its own. | test — `src/ai/ai.test.ts` ("never proposes illegal confirm"), `probes` (legal every turn, 40 seeds) | SCN-14, SCN-16 |
| INV-A2 | The AI reads only the active player's hand and public state — never an opponent's cards, the pile's order or the deal seed. Structural, not conventional: an engine is handed an `AiObservation` from `observeForAi`, the hidden halves are absent from that object, and only that function can build one, so passing authoritative state does not type-check. | type + test — `src/ai/ai.test.ts` observation cases (redaction, own hand kept, input untouched) and the hidden-information case: two states differing only in the opponent's hand yield the same decision | SCN-17 |
| INV-A3 | An AI failure or timeout cannot corrupt committed state: the fallback is `drawAndEndTurn`, which is a legal move. A thrown engine, an exhausted budget and a confirm the rules refuse all end the turn that way rather than leaving the seat holding it. | test — `src/ai/ai.test.ts` fallback + budget cases, `src/game-state/match.test.ts` refused-confirm fallback | SCN-15, SCN-16 |
| INV-A4 | `decide`/`decideSliced` always return a decision within the search budget; a crowded table cannot hang a turn. | test — `src/ai/ai.test.ts` hardening (10+ melds, 20-card hand, <500 ms) | SCN-13, SCN-15 |
| INV-A5 | An AI decision is a pure function of the state and the tier. The search spends a deterministic trial budget and reads no clock, so the same state always yields the same move — `decideSliced` included. | test — `src/ai/ai.test.ts` decision reproducibility (repeated runs of the densest legal table); `tests/integration/boundaries.test.ts` keeps `src/ai` clock-free; `tests/integration/property/ai.property.test.ts` over generated states | SCN-13, SCN-15 |
| INV-A6 | Deciding never writes to the state it decides about: the observation is a frozen copy, and the draft an engine builds lives in a `DraftEditor` until `LocalMatch` dispatches it. | test — `src/ai/ai.test.ts` no-mutation cases, `tests/integration/property/ai.property.test.ts` over generated states | SCN-14, SCN-16 |
| INV-A7 | Explainability is observational. An engine records what its search did (`DecisionTrace`) and `createAi` attaches the reason class on the way out; nothing in a decision, search or rule reads either back. The trace describes the AI's *own* work (what it rearranged, how many candidates it weighed, the chosen draft's features), which debug and balance tooling may read freely; it is derived from the seat's `AiObservation`, so it can no more name an opponent's card or the pile's order than the decision itself could (INV-A2). Only `reason.key` is ever shown to a player. | test — `src/ai/ai.test.ts` explainability cases (engines return no reason of their own; the attached reason is a pure function of the decision) | SCN-14 |

### Multiplayer — owner: `server/src/room/rooms.rs` (`RoomManager`) + `src/net/protocol.ts` (`server/src/domain/protocol.rs`)

| ID | Invariant | Enforced by | Scenarios |
|---|---|---|---|
| INV-N1 | The server owns authoritative room and match state. Clients submit intents and render what they are given; no client advances `rev` or decides legality. | structure + test — `server/tests/server_unit.rs`, `tests/integration/server/*`, `verify:multiplayer` state-hash agreement | SCN-20, SCN-21, SCN-40 |
| INV-N2 | Opponent hand identities are never transmitted. `buildView` sends own hand + opponent counts only. | test — OH-26, `tests/integration/server/index.integration.test.ts` (privacy in a real frame), `e2e-multiplayer` hand-privacy probe | SCN-23, SCN-36 |
| INV-N3 | A stale action is rejected, not applied: `submitTurn` refuses `rev !== room.rev` with `reason.staleRevision`. | test — `server/tests/server_unit.rs` double submit | SCN-21 |
| INV-N4 | Seat ownership is unambiguous: one seat per token, one token per seat, for the room's lifetime. | test — `server/tests/server_unit.rs` (rooms + `lobby_soak`, a token never resolves to another seat) | SCN-19, SCN-22, SCN-24, SCN-36, SCN-37 |
| INV-N5 | Reconnect returns the token's own seat or fails (`invalid_token`). It can never take another player's seat. | test — `server/tests/server_unit.rs` reconnect suite, `src/net/reconnect.test.ts`, LB reload/second-tab | SCN-24 |
| INV-N6 | A rematch starts from clean per-match state: state, `rev`, `matchId`, `matchSeats`, timer fields, ready bits and the Mexe-bonus guard are all reset in `recycleForRematch`. | test — `server/tests/server_unit.rs`, OS-01..OS-16/OS-35 | SCN-25, SCN-38 |
| INV-N7 | The turn timer is server-owned. Clients render `turnMsLeft` and never decide expiry; the running clock is excluded from the state digest. | test — `server/tests/server_unit.rs` (fake clock), `src/net/room-settings.test.ts` | SCN-26, SCN-39 |
| INV-N8 | Client and server share one protocol contract and one `PROTOCOL_VERSION`; every inbound frame is validated at the wire boundary before it reaches room logic, and every server frame is validated by `parseServerMessage` before the transport or a listener acts on it. | test — `tests/integration/rules-rust-parity.test.ts` locks `server/src/domain/protocol.rs` to `src/net/protocol.ts`; `src/net/parse-client-message.test.ts`, `src/net/parse-server-message.test.ts`, `tests/integration/server/hardening.test.ts`, `index.integration.test.ts` malformed/oversized frames | SCN-28 |
| INV-N9 | The boundary is checked in both directions: a `GameView` whose `activeSeat` resolves to no player is refused, never projected. `applySync` applies nothing and the client resyncs; the last good state stands. The state digest cannot catch this class — both sides hash the same field (MULTIPLAYER.md §5a). | test — `src/net/viewToState.test.ts`, `src/net/online-session.test.ts` out-of-range seat cases | SCN-21, SCN-23 |

### Lifecycle — owner: each scene, `NetClient`, `server/src/main.rs`

| ID | Invariant | Enforced by | Scenarios |
|---|---|---|---|
| INV-L1 | Everything a lifecycle acquires is released when it ends — subscriptions, timers, sockets, DOM nodes, audio. | convention — every scene's `events.once('shutdown', …)`, `server/src/main.rs:shutdown` (see ARCH-007, ARCH-018) | SCN-29 |
| INV-L2 | A stale callback cannot mutate a new match: async continuations re-check that the scene is alive and that the store/match identity is unchanged. | convention — `sceneGone` + store-identity guards in `GameScene`, `matchId`/`matchSeq` on the server | SCN-15, SCN-29 |
| INV-L3 | Resume and reconnect restore from authority, not from local assumptions: the client requests a resync and replaces its state wholesale. | test — `e2e-multiplayer` explicit resync round-trip, `src/net/reconnect.test.ts` | SCN-24 |

### Persistence — owner: `src/internal/platform/persistence.ts`

| ID | Invariant | Enforced by | Scenarios |
|---|---|---|---|
| INV-P1 | Corrupt, missing or wrongly-typed persisted data never becomes trusted state. It falls back per field to a documented default. | test — `src/internal/platform/persistence.test.ts`; for a game snapshot, `tests/integration/property/serialization.property.test.ts` — which is how the unchecked `activePlayerIndex` was found | SCN-30, SCN-31 |
| INV-P2 | An unsupported save version fails safe: the envelope version is checked and a non-match yields defaults, never a partial read. | test — `src/internal/platform/persistence.test.ts`, `src/rules/rules.test.ts` (state envelope) | SCN-31 |
| INV-P3 | Settings/progress/cosmetics live in the single `mexe-save` envelope; online identity (name, reconnect token, recent rooms) is `NetClient`'s own storage. Neither owns the other. | structure — the only two `localStorage` writers | SCN-30 |
| INV-P4 | A storage failure (blocked site data, quota) degrades to defaults without crashing the boot path. | test — `src/internal/platform/persistence.test.ts` (`getItem` throws), `src/internal/platform/error-recovery.test.ts` | SCN-32 |

### UI and presentation — owner: `src/scenes`, `src/ui`

| ID | Invariant | Enforced by | Scenarios |
|---|---|---|---|
| INV-U1 | The UI never decides legality. It asks `src/rules` and renders the answer, including the reason codes on a blocked FEITO. | test — `tests/integration/boundaries.test.ts` (single legality declaration in `src/rules`) | SCN-03, SCN-10 |
| INV-U2 | Rendering never mutates canonical game state. Layout, snapping and zoom are pure functions over it. | test — `tests/integration/boundaries.test.ts` (layout maths stay effect-free), `src/table/layout.test.ts` et al | SCN-12 |
| INV-U3 | No render or debug path can leak hidden information online. `window.__MEXE__.state()` returns the local state, which online *is* the redacted per-seat view. | test — `e2e-multiplayer` hand-privacy probe reads the debug API | SCN-23 |

### Documentation and architecture

| ID | Invariant | Enforced by | Scenarios |
|---|---|---|---|
| INV-D1 | Each canonical doc has one owner and one subject; no topic has two sources of truth (`AGENTS.md` routing table). | convention | — |
| INV-D2 | A protocol change lands on client and server together, bumping `PROTOCOL_VERSION`. | test — `src/net/viewToState.test.ts` pins the version; `tests/integration/rules-rust-parity.test.ts` locks `server/src/domain/protocol.rs` to `src/net/protocol.ts` | SCN-28 |
| INV-D3 | Planned work is labelled as planned. Documented behaviour is implemented behaviour. | convention (see `docs/guides/workflow.md` §13, ARCH-020) | — |

## Canonical scenarios

One compact library, reused rather than re-authored. "Where it lives" is the
existing fixture or suite; **(gap)** means the scenario is defined but not yet
mechanized, and is recorded for a later testing phase — not a to-do for this
wave.

Fixture vocabulary: `n(suit, rank, deckId)` and `j(deckId, k)` from
`tests/integration/helpers/cards.ts`; the states themselves (`gameState`, `dealtMatch`,
`tableRearrangement`, `oneCardFromWinning`, `finishedMatch`, `legalDraft`,
`seedWithTriple`, `invalid.*`) from `tests/integration/helpers/scenarios.ts`;
`expectCardConservation` from `tests/integration/helpers/invariants.ts`;
`server/tests/server_unit.rs` (`test_manager` / `started_room`) for a `RoomManager` with injected clock, codes, tokens
and seed, plus a started room; `tests/integration/server/harness.ts` for the real server
process on raw sockets; `tests/e2e/multiplayer/harness.ts` for real browser clients.
Where a scenario is a *family* rather than one state, `tests/integration/helpers/generators.ts`
and `tests/integration/helpers/property.ts` generate it from a seed and the golden replays in
`tests/integration/fixtures/replays/` record whole matches of it.
The layering and the rules that keep it cheap are
[TESTING.md](../guides/testing.md#scenarios-and-fixtures).

### Local gameplay

| ID | Purpose / setup → action → expectation | Invariants | Where it lives |
|---|---|---|---|
| SCN-01 | Fresh default deal. `createNewGame(seed, 4)` → assert 108 unique ids across hands + pile, 7 per hand. | G1, G8 | `src/rules/rules.test.ts` deal cases |
| SCN-02 | Seeded replay. Same seed, same action sequence, twice → identical final state and turn count. | R1, R2 | `tests/integration/probes.test.ts` determinism |
| SCN-03 | Normal legal turn. Hand card extends an existing run → `canConfirmTurn` ok → `applyConfirmedTurn` → turn advances, hand shrinks by one. | G1, G2, G3, U1 | `src/mexe-mode/draft.test.ts`, `tests/e2e/app/screenshot.spec.ts` mexe journey |
| SCN-04 | Draw and end turn. No legal play → `drawAndEndTurn` → one card moves pile→hand, turn advances. | G1, G7 | `src/rules/rules.test.ts`, `src/ai/ai.test.ts` draw cases |
| SCN-05 | Draft is scratch. Edit, then abandon (reset / leave the turn) → committed state untouched. | S1 | `src/mexe-mode/draft.test.ts` undo/reset |
| SCN-06 | Joker usage. Joker completes a run and a group; a second joker in the same meld is refused. | G4, G5 | `src/rules/rules.test.ts` joker cases |
| SCN-07 | Player goes out. Last hand card played → `winnerId` set, `phase: 'finished'`, no further turn applies. | G6, S4 | `src/rules/rules.test.ts` win, `e2e` `win-real-finish` |
| SCN-08 | Empty draw pile. Pile at 0 and at 1 → match ends cleanly by fewest cards, no throw, no loop. | G1, G6, G7 | `tests/integration/probes.test.ts` edge probes |

### Difficult table states

| ID | Purpose / setup → action → expectation | Invariants | Where it lives |
|---|---|---|---|
| SCN-09 | Valid Mexe rearrangement. Split a 6+ run to reach an interior card, rebuild both halves legally, add one hand card → accepted. | G2, G5, S1 | `src/mexe-mode/draft.test.ts` split/merge, `src/ai/ai.test.ts` run-split |
| SCN-10 | Rearrangement without a hand card. Legal melds, zero cards played → refused with `noHandCard`. | G3, G9, U1 | `src/mexe-mode/draft.test.ts` |
| SCN-11 | Attempted card disappearance. Draft drops a committed table card → refused with `cardMissing`. | G1, G3, G9 | `src/rules/rules.test.ts` `canConfirmTurn` |
| SCN-12 | Cards move between melds. Every card of one meld merged into another → conservation and table legality hold. | G1, G2, U2 | `src/mexe-mode/draft.test.ts` conservation case |
| SCN-13 | Dense table. 10+ melds, 20-card hand → validation and an AI decision complete inside budget. | A4, G1 | `tests/integration/probes.test.ts` crowded table, `src/ai/ai.test.ts` hardening |
| SCN-21 | Foreign / placeholder card smuggled into a draft → rejected (locally by `canConfirmTurn`, online by the server before `rev` moves). | G9, N1, N3, S1 | `src/net/viewToState.test.ts` placeholder case, `server/tests/server_unit.rs` |

### AI

| ID | Purpose / setup → action → expectation | Invariants | Where it lives |
|---|---|---|---|
| SCN-14 | Legal move available. Obvious group/run in hand → AI plays it; the proposal passes `canConfirmTurn`. | A1, S2 | `src/ai/ai.test.ts` SimpleAi |
| SCN-15 | Multiple legal choices. Rearranging personality prefers the play using most hand cards; a thrown search still ends the turn legally by drawing. | A1, A3, A4, L2 | `src/ai/ai.test.ts` RearrangerAi + fallback |
| SCN-16 | Full-match simulation. Seeded AI-vs-AI games to completion → legal every turn, conservation every turn, terminates. | A1, A3, G1, G7, R2 | `tests/integration/probes.test.ts` (40 seeds), `src/ai/ai.test.ts` soak |
| SCN-17 | Hidden information. AI decides on a state whose opponent hands differ but whose public state is identical → same decision. | A2 | `src/ai/ai.test.ts` hidden-information case |
| SCN-18 | Difficulty/personality-neutral baseline. One fixture state, all four difficulties and personalities → every decision legal; style differences are pacing and choice, never legality. | A1 | `src/ai/ai.test.ts` personalities + style regression |

### Multiplayer

| ID | Purpose / setup → action → expectation | Invariants | Where it lives |
|---|---|---|---|
| SCN-19 | Create → join → ready → start. Host creates, second player joins by code, both ready, host starts → both hold a dealt view of the same match. | N1, N4, S5 | `server/tests/server_unit.rs`, `tests/e2e/multiplayer/multiplayer.spec.ts` |
| SCN-20 | Legal online turn. Client submits at current `rev` → server validates with the same `canConfirmTurn`, `rev++`, redacted views broadcast, hashes agree. | G1, N1, R3 | `server/tests/server_unit.rs`, `tests/integration/rules-rust-parity.test.ts`, multiplayer state-hash assertion |
| SCN-22 | Seat-gap room. Seats 0, 2, 3 occupied → dealt without compacting; turn rotation and scores stay keyed on the stable chair. | S5, N4 | `server/tests/server_unit.rs` (`lobby_soak`), LB seat-gap evidence |
| SCN-23 | Hand privacy. Opponent's frame, view payload and `window.__MEXE__.state()` inspected → opponent hands are counts only. | N2, U3 | OH-26, `tests/integration/server/index.integration.test.ts`, `e2e-multiplayer` privacy probe |
| SCN-24 | Disconnect → reconnect. Socket drops mid-match → seat held for the grace window → reconnect with the stored token → same seat, fresh authoritative state; another player's token never resolves here. | N4, N5, L3, S3 | `server/tests/server_unit.rs`, `src/net/reconnect.test.ts`, LB reload |
| SCN-25 | Rematch on the same code. Match finishes, room recycled → clean state, `rev` 0, new `matchId`, ready bits cleared, score history retained. | N6, S4 | `server/tests/server_unit.rs`, OS-01..OS-16/OS-35 |
| SCN-26 | Turn timeout. Timer room, active seat idles past the deadline on a fake clock → server expires the turn, advances authoritatively; clients only rendered the countdown. | N7, S5 | `server/tests/server_unit.rs`, multiplayer timer test |
| SCN-27 | Host departure. Host leaves in the lobby → host role moves to an occupied seat, room stays usable. | N4, S2 | `server/tests/server_unit.rs` (`lobby_soak`) host-authority invariant |
| SCN-28 | Hostile frame. Malformed, oversized or wrong-version message → rejected at the wire boundary, no room state touched, nothing written to stderr. | N8, D2 | `tests/integration/server/hardening.test.ts`, `index.integration.test.ts` |
| SCN-33 | 2/3/4-player rotation. Rooms of each size play a full lap → every seat gets exactly one turn per lap in seat order. | S5, N1 | `e2e-multiplayer` 3P/4P test, `server/tests/server_unit.rs` |
| SCN-36 | Room discovery. A room is private at creation, the host lists it, another player finds it in the browser and joins from the card or the invite link → only the bounded listing projection ever crosses the wire, never a room snapshot or a room the caller has not joined. | N2, N4 | `server/tests/server_unit.rs`, `tests/integration/server/discovery.test.ts` (OD-\*), `e2e-multiplayer` OD-03/OD-07/OD-13/OD-30 |
| SCN-37 | Casual matchmaking. Players queue for 2/3/4/any → oldest-first groups form, each player is assigned exactly one seat, a repeated join is answered with the entry it already has and a cancel that lost to a committed match is told `matched`. | N4, S5 | `server/tests/server_unit.rs`, `tests/integration/server/queue.integration.test.ts` (OM-\*), `e2e-multiplayer` OM-07..OM-17 |
| SCN-38 | Party session across matches. Wins, rematch votes, bounded history and the activity feed survive a recycle; reactions are a closed id set, per-seat cooldown, relayed by the server's own value. | N6, S2 | `server/tests/server_unit.rs`, `tests/integration/server/party.integration.test.ts` (OS-\*), `e2e-multiplayer` party specs |
| SCN-39 | Absent seat, to the end. A seat gone past the room's grace has its turns played for it, and the `missedTurnLimit`-th consecutive miss ends the match and closes the room, notifying every attached socket. | N7, S4, L3 | `server/tests/server_unit.rs`, `src/net/online-session.test.ts` timeout policy |
| SCN-40 | Budgets under load. Room creation, `list_rooms`, `resync` and matchmaking requests are each refused (or, for `resync`, dropped) at their own budget, and a reaction past its per-seat cooldown is dropped silently — in every case the room model and every other client stay untouched. | N1, D2 | `tests/integration/server/hardening.test.ts` (OH-\*), `tests/integration/server/discovery.test.ts` list budget, `tests/integration/server/queue.integration.test.ts` budget |
| SCN-41 | Adverse delivery. One client's incoming frames are delayed, duplicated, re-delivered stale or dropped on a real socket → the board converges on the server's revision, a duplicate changes nothing, a stale frame is ignored, and a withheld answer to the client's own move is recovered by the pending timeout. | N1, N3, L3 | `tests/e2e/multiplayer/multiplayer.spec.ts` CH-01..CH-05 |
| SCN-42 | Repeated lifecycle. The same room is created, played out, rematched, has a seat dropped and reclaimed mid-match, and is left — over and over on one server process → every cycle ends with no rooms and no connections held, the lifecycle counters match the cycles exactly, and the heap does not climb with the repeats. | N1, N4, L3 | `tests/integration/server/session-soak.integration.test.ts` (nightly at `MEXE_SOAK=1`), `server/tests/server_unit.rs` (`lobby_soak`) |
| SCN-43 | Background and back. An online client is hidden and shown again (the iOS suspend/resume the OS performs on its own) → the session resumes on the socket it already holds, the seat, host and ready bit are what they were, and no second socket or second membership appears. | N4, L3 | `tests/e2e/multiplayer/ios-lobby.spec.ts` LB-48 (WebKit, iPhone viewport), `src/internal/platform/lifecycle.test.ts`, `src/net/reconnect.test.ts` OR-22 |

### Persistence and recovery

| ID | Purpose / setup → action → expectation | Invariants | Where it lives |
|---|---|---|---|
| SCN-29 | Scene teardown. Start a match, leave to menu, start another → no timer, subscription or listener from the first match fires into the second. | L1, L2 | `e2e` `second-match` journey; unit coverage **(gap)** |
| SCN-30 | Valid save restore. Write settings + cosmetics, reload → identical values; online identity read from its own keys. | P1, P3 | `src/internal/platform/persistence.test.ts` round-trips |
| SCN-31 | Corrupt / unsupported save. Unparseable JSON, missing version, unknown cosmetic id, wrong-typed field → per-field defaults, no crash, no partial trust. | P1, P2 | `src/internal/platform/persistence.test.ts`, `src/internal/platform/error-recovery.test.ts` |
| SCN-35 | Committed-state round-trip. Serialize a mid-match state, deserialize it → identical state; a foreign version yields nothing trusted. Joker cards survive as jokers, not as their assigned face. | S6, G4, P2 | `src/rules/rules.test.ts` serialization cases |
| SCN-32 | Storage unavailable. `getItem`/`setItem` throw → boot continues on defaults. | P4 | `src/internal/platform/persistence.test.ts` |
| SCN-34 | Reload in a recoverable state. Offline reload boots to the menu from cache; a local match is not resumed mid-turn (documented limitation). | P1, L3 | `tests/e2e/pwa/offline.spec.ts` |

## Traceability gaps

Recorded, not scheduled. Each belongs to a later testing phase; none is a known
defect today.

| Invariant | Gap | Note |
|---|---|---|
| INV-S2 | Partly guarded | Committed `GameState` is readonly by type since Wave 2A (ARCH-005 resolved); ownership of everything else — scene fields, lobby mirror, connection state — is still convention. |
| INV-L1, INV-L2 | SCN-29 is covered by application + E2E suites | `LocalMatch.dispose()` (ARCH-001 resolved) detaches store subscriptions in `src/game-state/match.test.ts`; full Phaser scene teardown is covered in `e2e` (`second-match`). |
| INV-U1 | Guarded structurally | `tests/integration/boundaries.test.ts` forbids legality declarations outside `src/rules` (and `server/src/domain/rules.rs` mirrors `src/rules` under `tests/integration/rules-rust-parity.test.ts`). |
| INV-R4 | Convention only | The cosmetic `Math.random` in `GameScene.reactToPlayerMexe` (ARCH-017) means a fixed seed does not replay an identical screen. |
| INV-D1, INV-D3 | Partly guarded | `tests/integration/docs-drift.test.ts` guards scripts, backticked paths, version constants and canonical doc links; prose staleness remains human-reviewed. |
