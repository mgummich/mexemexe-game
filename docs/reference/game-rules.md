# Game rules

The authoritative ruleset implemented by MEXEMEXE!. Where the code and this document disagree,
this document wins and the code is a bug. Every example below is asserted against the engine
(`analyzeMeld`, `src/rules/rules.ts`) and covered by `src/rules/rules.test.ts`.

## Setup

- **Players:** 2 or more (this build seats 2–4).
- **Deck:** two 54-card decks = **108 cards**. Each 54-card deck is the 52 standard cards plus
  **2 jokers**, so a game contains **4 jokers**.
- **Deal:** 7 cards to each player.
- **Draw pile:** every undealt card, face down.
- **No discard pile.** Nothing is ever thrown away.
- Turn order is clockwise.

Two decks means the same card exists twice (two ♥7s). They are distinct cards; the engine keeps
them apart by deck id.

## Goal

Be the first player to empty your hand.

If the draw pile runs out before anyone empties their hand, the game ends there and the player
with the **fewest cards in hand** wins (a tie goes to the earliest seat).

## Melds

A meld is **3 or more cards**. Two kinds:

### Runs (sequences)

- 3+ cards of consecutive rank, **all the same suit**.
- The ace may be **low** (A-2-3) or **high** (Q-K-A).
- **No wrap:** K-A-2 is not a run. An ace is either low or high in a given meld, never both.

### Groups (trincas)

- **Exactly 3 or 4 cards** of the **same rank**.
- Natural cards must use different suits, even when they came from different decks.

### Jokers

- A joker is a wildcard in a run or a group.
- **Each meld can use at most 1 joker.** A joker can substitute one missing card in a sequence
  or a trinca. A meld with 2 or more jokers is invalid (`reason.tooManyJokers`).
- Every joker in a valid meld must have a concrete interpretation — the exact card it stands for.
  A meld whose joker cannot be assigned a legal card is invalid, even if the count looks right.
- A meld must contain at least one natural (non-joker) card; a pile of jokers has no suit or rank
  to stand for.
- In a group, the joker fills an unused suit of the group's natural rank. It cannot duplicate a
  natural suit.
- Jokers keep their own identity on the table and in save/network data. The interpretation is
  derived, never stored in place of the card.

### Joker strategy (guidance, not a rule)

The engine never blocks a legal joker play — these are hints the tutorial, help screen and the
AI personalities follow:

- Because the table is shared, playing a joker early can help other players.
- It is often best to save the joker for your final move.

## Turns

On your turn:

1. You may rearrange the table freely — **all melds on the table are shared**. Split them, merge
   them, move cards between them.
2. To confirm your play you must add **at least one card from your hand** to the table.
3. When you confirm, **every** meld on the table must be valid.
4. Cards that were already on the table when your turn began may never move into your hand or the
   draw pile. Cards *you* played this turn may be taken back until you confirm.
5. If you do not confirm a play, you **draw one card** and your turn ends.

**Draw only happens when you pass, cannot play, or will not play.** There is no draw at the start
of a turn.

**Turn timer.** A local match is untimed unless a Blitz difficulty is picked on the setup screen
(Easy 12s, Medium 9s, Hard 7s, Expert 5s, or Custom): Blitz gives the human seat a fixed budget per
turn, the scene owns that deadline (there is no server in a local
match), and running out does exactly what a timeout does online — drop the draft, draw one card,
end the turn. The clock stops while the pause overlay is up or the app is in the background, and AI seats keep their own pace.
Two assists, each switchable on its own: the Panic Button (one emergency extension, spent by
tapping the clock) and Last Breath (a short extra window when the clock reaches zero, once per
turn). Expert brings neither.
**MexeMexe Tempo** is a separate local mode, picked at the end of the same setup cycle. It runs on
a 90s survival clock that nothing refills by itself, and turns playing well into Tempo, which buys
Freeze (stop the clock), Recover (turn Tempo back into clock) and Surge (double gain, more risk).
Spending heats the seat; the ceiling is a two-turn lockout. Running out of clock with no Tempo
left ends the match for that seat. See `docs/reference/specs/speed-modes-timing.md`.

Online, the
*server* owns the timer (Casual / Fast / Blitz / Time Attack / Off presets, or the host-only CUSTOM
screen behind them, picked by the host and frozen at match start — see
[MULTIPLAYER.md](multiplayer-protocol.md) §7b). Expiry runs `timerExpireTurn`: discard whatever draft was
in progress, draw one card, end the turn. Because a Mexe draft never leaves the client until
FEITO, the table it reverts to is the server's own turn-start table — a timeout can never confirm
a half-finished rearrangement.

## Worked examples

| Cards | Result |
|---|---|
| Joker + 7♥ + Joker | **invalid** — `reason.tooManyJokers` (2 jokers) |
| Joker + 7♥ + 8♥ + Joker | **invalid** — `reason.tooManyJokers` |
| Joker + 7♥ + 8♥ | **valid** run (joker = 6♥ or 9♥) |
| 7♥ + Joker + 9♥ | **valid** run (joker = 8♥) |
| 7♥ + 7♠ + Joker | **valid** group (joker takes an unused suit) |
| 7♥ + Joker + Joker | **invalid** — `reason.tooManyJokers` |
| 7♥ (deck 1) + 7♥ (deck 2) + 7♣ | **invalid** group — `reason.groupDuplicateSuit`; two decks do not make ♥ two different suits |
| A♥ + 2♥ + 3♥ | **valid** run (ace low) |
| Q♠ + K♠ + A♠ | **valid** run (ace high) |
| K♠ + A♠ + 2♠ | **invalid** — `reason.runWrap`; an ace is low or high, never both |

## Draft vs final table

While it is your turn you may leave the table in any state — a two-card meld, a pile of jokers,
a half-split run. That is a **draft**, and nothing validates it except the on-screen feedback.

Validation happens at **FEITO**: every meld on the table must be valid, you must have added at
least one card from your hand, and no card that was on the table when your turn began may be
missing. Cards *you* played this turn can still be pulled back until you confirm.

## Where validation happens

`analyzeMeld` and `canConfirmTurn` in `src/rules/rules.ts` are the canonical legality authority,
mirrored in `server/src/domain/rules.rs` and held equal by `tests/integration/rules-rust-parity.test.ts`. The client
uses `src/rules/rules.ts` to gate the FEITO button and explain invalid melds; in an online game
the **server** runs the mirrored validators on the submitted table before accepting anything, so
a client cannot confirm a turn the server would reject, and the two cannot drift apart. See
[MULTIPLAYER.md](multiplayer-protocol.md).

## Configuration defaults

`RulesConfig` says what a game is dealt from. Nothing else is configurable: run and group
legality is fixed in `analyzeMeld`, so no setting can change what counts as a valid meld.

| Field | Default | Variant |
|---|---|---|
| `deckCount` | 2 | one deck |
| `jokersPerDeck` | 2 | 0 = a 52-card deck with no jokers |
| `handSize` | 7 | different deal size |

## Rejected variants

These appear in other Mexe-Mexe write-ups and are deliberately **not** used here: a 52-card-only
deck, drawing at the start of every turn, groups with repeated natural suits, and a first-meld
point minimum.
