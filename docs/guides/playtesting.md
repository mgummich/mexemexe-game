# MEXEMEXE! — Playtest guide

This is a **playtest**, not a release demo: we want to
find out where people get stuck, which rules bite, and whether online play survives real humans
on real networks. Everything below takes about 35 minutes.

**No real playtest session has been logged yet.** Every friction fix so far came from reading the
code, not from tester feedback — none exists. Getting a real session logged, with the play-log
attached, is the single most useful thing you can do here.

## How to run

Local play only (no server needed):

```bash
npm install
npm run dev          # open the printed URL
```

Online play needs the room server running too:

```bash
npm run server       # terminal 1 — WebSocket room server
npm run dev          # terminal 2 — game client
```

The client picks its WebSocket URL from the page origin; see [DEVELOPMENT.md](development.md)
and [SELF_HOSTING.md](self-hosting.md) if you are serving the build from somewhere other than
`localhost`.

Useful URL parameters:

| Parameter | Effect |
|---|---|
| `?lang=en` | English UI (default is Brazilian Portuguese) |
| `?textscale=125` | +25% text size |
| `?playlog=0` | turn the session play log off entirely |
| `?ai=cida\|juninho\|bia\|ze` | force the opponent personality in a 2-player local game |

## What to test

Work through these in order and stop to write down anything that made you hesitate. **Hesitation
is the bug we are hunting** — if you had to think about what the game wanted, that is a finding
even if nothing broke.

**First run**
1. Start the game cold, with no saved data, and take the tutorial without skipping. Where, if
   anywhere, did you stop understanding what to do?
2. Take the tutorial again from the menu (replay), and this time skip out of it partway. Does
   skipping leave you somewhere sensible?

**Local play**
3. Play a full 2-player game to a win.
4. Play a 4-player game. Can you always tell whose turn it is?
5. Deliberately build an illegal meld and press FEITO. Does the game tell you *why* in words you
   can act on? Try at least: a group of 5 same-rank cards, a group with two cards of the same
   suit, a run that wraps K-A-2, and a FEITO with no card played from your hand.
6. Use a joker. Then try to build a meld out of nothing but jokers.
7. Rearrange the shared table (Mexe Mode) — split a meld, move cards between melds, then undo
   and reset back to the start of your turn.

**Cosmetics and presentation**
8. Open ⚙ settings → **COSMETICS**. Try every table theme, card back and avatar (9 avatars to
   cycle through). Does the preview match what shows up in-game? Does your choice survive a page
   reload?
9. Play against each of the four AI personalities in turn. Can you tell who is playing without
   looking at the name — pacing, emotes, anything? Which one feels off?
10. Win a local game and read the results screen. Does the rematch summary (turns, cards played,
    draws) and the winning-move line match what you remember happening?
11. Sit through a few opponent turns during the Mexe-draft moments and during normal play — does
    the music shift make sense, or is it distracting/repetitive?

**Online play**
12. Two browser windows: create a room in one, join with the code in the other, ready up, START.
13. Try the impatient-human moves: double-click CREATE, double-click JOIN, type a room code that
    does not exist, try to join a room that is already full, and press READY repeatedly.
14. Mid-match, kill your network (or close the tab and reopen it). Does the match recover? Does
    the other player's game keep working while you are gone?
15. Start the client with the server **not** running. Does the game explain that clearly, or does
    it just sit there?
16. Play an online game to a win, then use REMATCH. Does the result screen's session score,
    per-seat round counters, winning-move line, and rematch-vote line match what happened?

**Both languages**
17. Repeat a short local game with `?lang=en`. Any untranslated or overflowing text? Cosmetics
    labels and AI personality lines included.

## After the session — ask these out loud

Do not skip this part. The log counts *what* happened; only the player can say what it felt like.
Ask every question, even the ones that look answered, and write the answers down verbatim.

1. **Where did you stop knowing what the game wanted?** (Point at the moment, not the feeling.)
2. **When did the match start to feel slow?** Which turn, roughly — and was it waiting on the
   opponent, waiting on an animation, or your own turn taking long? (This is the one question
   that no counter in the log can answer, and the answer decides whether pacing work is real.)
3. **Did you ever mean to put a card somewhere and it went somewhere else?** How often?
4. **Was there a rule you had to be told, that the game should have told you?**
5. **Would you play a second game right now?** If no, why not? If yes — play it, and note
   whether the second game started faster than the first.

Attach the session log with the answers. `playlog.summary()` has counters for hesitations, how
long the table sat unresolved, mis-drop rates and draw streaks; the counters are only readable
next to what the player said.

## Recording the session

A full-match recording is what makes frame-by-frame review possible after the tester goes home.
Either of these is fine — pick the one you can start in ten seconds:

- **Any OS screen recorder** (QuickTime, OBS, `⊞`+`G`). Record the browser window only, keep the
  console closed, and stop recording before the tester types anything personal.
- **Playwright video**, for a scripted walkthrough rather than a human session. Playwright records
  video per test when the config asks for it:

  ```ts
  // tests/e2e/playwright.app.config.ts — use: { ..., video: 'on' }
  ```

  Videos land in `test-results/` next to the trace. This is **off by default on purpose**: it
  slows every e2e run and fills the workspace, so turn it on for the run you want to watch and
  turn it back off. `npx playwright test --trace on` plus `npx playwright show-trace` gives you a
  step-by-step replay with DOM snapshots without recording video at all.

Recordings stay on the machine that made them. Nothing here uploads anything.

## Repeatable visual checkpoints

The deterministic showcase states are the same board every time, so they double as visual
regression checkpoints: `?showcase=mexe&seed=77` (and the other showcase values used in
`tests/e2e/app/screenshot.spec.ts`) render an identical frame on every run. Six key states are diffed
against committed Linux baselines by `npm run verify:visual` (`tests/e2e/app/visual.spec.ts`); for the
broader ~130-capture screenshot sweep in `tests/e2e/app/screenshot.spec.ts`, capture before and after a
visual change and compare the two images directly.

## Rule summary

Full rules with worked examples: [GAME_RULES.md](../reference/game-rules.md). The short version:

- Two 54-card decks — **108 cards, 4 jokers**. Everyone is dealt **7**.
- **Goal:** empty your hand first. If the draw pile runs out, fewest cards in hand wins.
- **Runs:** 3+ consecutive cards of one suit. Ace may be low (A-2-3) or high (Q-K-A), never
  wrapping (K-A-2 is not a run).
- **Groups (trincas):** **exactly 3 or 4** cards of the same rank, and every natural card must be
  a **different suit** — even when they came from different decks.
- **Jokers** are wildcards, but **at most one per meld**; every joker must have a concrete card
  it stands for, and every meld needs at least one natural card.
- The whole table is **shared**. On your turn you may rearrange it freely, but to confirm (FEITO)
  you must add at least one card from your hand and every meld on the table must be valid.
- If you do not confirm, you draw one card and your turn ends. There is no draw at the start of a
  turn, and nothing is ever discarded.

## Online test checklist

- [ ] Room code is readable and typeable from the other player's screen
- [ ] START explains itself while it is greyed out
- [ ] Both players see the same table after every turn
- [ ] You never see another player's hand
- [ ] A rejected play tells you why and does not lock up your turn
- [ ] A disconnect recovers, or fails to the menu with an explanation — never a frozen board
- [ ] The other players' match keeps moving while someone is disconnected

## Known limitations

These are known and in scope for a later phase. Reporting them again is not useful.

- **Online results show public round summaries** — `game_over` carries public per-seat
  `turnsPlayed`/`cardsPlayed`/`draws` counters and the winning move summary (cards played and
  public table cards rearranged), plus the room's session score and live rematch votes.
- No accounts, chat or spectating. Casual matchmaking (Quick Match) and public room discovery do
  exist; a room still vanishes when everyone leaves.
- Local play offers untimed classic, Blitz (4 presets + custom), and Tempo in setup; online, the
  host picks Casual / Fast / Blitz / Time Attack / Off or CUSTOM in the lobby.
- The four AI opponents are personalities; difficulty (Beginner / Casual / Smart / Expert), pace
  and move explanations are separate settings under ADVERSÁRIOS / OPPONENTS.
- Abuse controls are bounded, not solved: a per-connection message rate, a per-IP connection cap and a per-IP room-creation budget, with no protection against a large connection farm ([MULTIPLAYER.md](../reference/multiplayer-protocol.md) §9).
- Pointer-drag is verified in tests through editor hooks rather than synthetic pointer drags.
- `tests/e2e/app/visual.spec.ts` diffs six committed Linux pixel baselines (`npm run verify:visual`); the
  wider `tests/e2e/app/screenshot.spec.ts` capture sweep asserts zero console/page errors and FPS floors
  rather than pixel-diffing every screen.
- The session log is wiped on reload, so timings that span two sessions cannot be measured. The
  summary does carry `session.gamesStarted` / `session.tutorialCompleted` — counts saved by the
  browser — so a log can still say "this was their second match, and they did the tutorial first".
- Cosmetic issues already logged under **Known limitations** in `README.md`.

## Triage: from observation to decision

A session produces a pile of notes. This is how the pile becomes decisions, so that nothing is
lost and nothing is acted on twice.

**1. Classify each note.** The class decides who owns it, and three of the four classes are not
bugs:

| Class | What it is | Where it goes |
|---|---|---|
| **Defect** | the game did something it should not, reproducibly or with a seed | an issue, with a regression test when fixed (`AGENTS.md`: every confirmed bug gets one) |
| **Friction** | the game worked, the player hesitated, guessed or backtracked | a product decision — the hesitation *is* the finding, and the fix is usually copy, feedback or pacing |
| **Preference** | the tester wanted something different, and both answers are defensible | accept or reject explicitly, with the reason; never silently |
| **Misread** | the tester misunderstood a real rule | check the rules panel and the tutorial first — a rule that has to be explained twice is a teaching defect, not a player error |

**2. Give a defect a severity**, the same four the architecture audit uses
([ARCHITECTURE_AUDIT.md](../explanation/architecture-audit.md) §11), so one vocabulary covers both:

**P0** correctness, privacy or authority · **P1** blocks later work or breaks a lifecycle ·
**P2** structural or scalability risk · **P3** organisation debt.

Friction has no severity. It has a *frequency*: how many testers hit the same hesitation. Two
testers stumbling in the same place outranks one tester's strong opinion.

**3. Deduplicate before filing.** Check this file's *Known limitations* and the open issues first.
A second report of a known limitation is not useful; a second report of the same friction **is** —
add it to the existing note as another occurrence rather than opening a second one.

**4. Record the decision, not just the finding.** Every note leaves triage as exactly one of:

```text
FIX        — an issue exists, with reproduction (seed, log, mode, seat)
DEFER      — real, not now: name the phase or the condition that changes it
REJECT     — deliberate design: name the reason, in one sentence
LIMITATION — real and permanent: add it to Known limitations so nobody re-files it
```

A finding with no decision attached is the failure mode this section exists to prevent: it comes
back next session, gets re-discussed, and costs more than it did the first time.

## How to report a bug

Open an issue with:

1. **What you expected** and **what happened**, in that order, one sentence each.
2. **How to reproduce it**, numbered. If you cannot reproduce it, say so — an unreproducible
   report with a seed and a log is still worth filing.
3. **Mode**: local or online, and the player count.
4. **Seed** — `window.__MEXE__.seed` always has it. A game can also be replayed with `?seed=<n>`.
5. **Room code and your seat number** for online bugs (`window.__MEXE__.online.code()` and
   `.seat()`).
6. **A screenshot** of the moment it went wrong — for a rules complaint, one showing the table and
   your hand.
7. **The session log** (below), attached as a `.json` file.
8. For anything that looks like a crash, the **browser console** output and, for online bugs, the
   **server terminal** output.

## The session log

The build keeps a small **in-memory, session-only** log of what happened, to turn "it felt
confusing" into something countable. To grab it, open the browser console and run:

```js
copy(window.__MEXE__.playlog.exportJson())   // Chrome/Edge: copies to clipboard
window.__MEXE__.playlog.exportJson()         // or just print it and copy manually
```

Paste it into a file and attach it. `window.__MEXE__.playlog.summary()` prints the aggregate
counters alone if you want a quick look.

### Privacy note

Read this before attaching a log — you are the one deciding to send it.

- The log lives **in memory for one session**. It is never written to disk, never stored in
  `localStorage`, and never sent anywhere. Reloading the page destroys it. Nothing leaves your
  machine unless you personally export the file and attach it.
- It records **game events only**: turn numbers and durations, cards-played counts, which rule
  reason codes rejected a play, undo/redo/reset counts, how far you got in the tutorial, and
  disconnect/reconnect/desync counts. It also records pauses of three seconds or more inside your
  own turn, how long the table sat in an invalid state and against which rule reasons, the outcome
  of each card drop (played / moved / returned / rejected / cancelled), hand size, cards left in
  the deck and how many melds were on the table, and zoom/orientation changes.
- A drop also records whether the pointer was **coarse or fine** — finger versus mouse, so touch
  and desktop mis-drop rates can be compared. That is the only thing recorded about your device:
  no model, no screen size, no browser, no fingerprint.
- It records **no personal data**. Player names, reconnect tokens and session tokens are stripped
  by an explicit key filter before anything is exported, and this is covered by a test. Timestamps
  are milliseconds since the page loaded, not wall-clock times, so the log cannot say when you
  played.
- It contains no IP address, no device or browser fingerprint, and no free text you typed.
- `?playlog=0` disables it completely.

If you would still rather not send it, send the report without it. A described bug is worth more
than a withheld one.
