import { describe, expect, it } from 'vitest';
import { TutorialDirector } from '../src/tutorial/director';
import { TUTORIAL_STEPS } from '../src/tutorial/script';
import { buildTutorialState, TUTORIAL_OPPONENT_MELD_IDS, tutorialOpponentAction } from '../src/tutorial/fixture';
import { DraftEditor } from '../src/mexe-mode/draft';
import { analyzeMeld, applyConfirmedTurn, drawAndEndTurn, getInvalidMeldReasons } from '../src/rules/rules';
import { applyGameAction } from '../src/game-state/actions';
import type { GameState } from '../src/rules/types';
import { getLocale, setLocale, t } from '../src/localization/i18n';

/**
 * Drives the whole scripted tutorial (fixture + step gate + completion
 * predicates) headlessly — no Phaser — the same way GameScene does, and
 * asserts it actually reaches a win. Catches fixture/script drift (e.g. a
 * card conservation bug, or a step whose goal the fixture can't satisfy)
 * without needing a browser.
 */
describe('interactive tutorial script', () => {
  it('completes all 13 multi-turn steps (including opponent table play) and ends in a win', () => {
    let state: GameState = buildTutorialState();
    const dir = new TutorialDirector();
    let editor: DraftEditor | null = new DraftEditor(state);

    const advance = () => {
      dir.checkComplete(state, editor?.getDraft() ?? null);
    };

    expect(dir.stepIndex).toBe(0);

    // step 1: goal — explanation only
    dir.next();
    expect(dir.stepIndex).toBe(1);

    // step 2: set — disallowed card is rejected, allowed cards form the meld
    expect(dir.isAllowed({ type: 'playHandCard', cardId: 'diamonds-3-d0' })).toBe(false);
    expect(dir.isAllowed({ type: 'playHandCard', cardId: 'hearts-9-d0' })).toBe(true);
    editor.playHandCard('hearts-9-d0', null);
    advance();
    const setMeldId = editor.getDraft().melds[0]!.id;
    editor.playHandCard('spades-9-d0', setMeldId);
    editor.playHandCard('clubs-9-d0', setMeldId);
    advance();
    expect(dir.stepIndex).toBe(2);

    // step 3: trinca-limit — dragging in a second-deck duplicate suit hits the real validator's
    // reason.groupDuplicateSuit, same as a live rejected meld would; then it's pulled back out
    // and parked in a valid second set built from the other two duplicate 9s.
    expect(dir.isAllowed({ type: 'playHandCard', cardId: 'hearts-9-d1' })).toBe(true);
    editor.playHandCard('hearts-9-d1', setMeldId);
    const dupMeld = editor.getDraft().melds.find((m) => m.id === setMeldId)!;
    expect(analyzeMeld(dupMeld.cards)).toMatchObject({ valid: false, reason: 'reason.groupDuplicateSuit' });
    const invalid = getInvalidMeldReasons(editor.getDraft().melds);
    expect(invalid.some((r) => r.meldId === setMeldId && r.reason === 'reason.groupDuplicateSuit')).toBe(true);
    editor.moveTableCard('hearts-9-d1', null);
    const secondSetMeldId = editor.getDraft().melds.find((m) => m.id !== setMeldId)!.id;
    editor.playHandCard('spades-9-d1', secondSetMeldId);
    editor.playHandCard('clubs-9-d1', secondSetMeldId);
    advance();
    expect(dir.stepIndex).toBe(3);
    expect(editor.invalidMelds().length).toBe(0);

    // step 4: run
    editor.playHandCard('diamonds-3-d0', null);
    advance();
    const runMeldId = editor.getDraft().melds.find((m) => m.id !== setMeldId && m.id !== secondSetMeldId)!.id;
    editor.playHandCard('diamonds-4-d0', runMeldId);
    editor.playHandCard('diamonds-5-d0', runMeldId);
    advance();
    expect(dir.stepIndex).toBe(4);

    // step 5: extend the run
    editor.playHandCard('diamonds-6-d0', runMeldId);
    advance();
    expect(dir.stepIndex).toBe(5);

    // step 6: joker — a wildcard extends the run and validates once assigned a concrete slot
    expect(dir.isAllowed({ type: 'playHandCard', cardId: 'joker-d0-1' })).toBe(true);
    editor.playHandCard('joker-d0-1', runMeldId);
    advance();
    expect(dir.stepIndex).toBe(6);
    const jokerRun = editor.getDraft().melds.find((m) => m.id === runMeldId)!;
    const jokerAnalysis = analyzeMeld(jokerRun.cards);
    expect(jokerAnalysis.valid).toBe(true);
    expect(jokerAnalysis.valid && jokerAnalysis.assignments.some((a) => a.cardId === 'joker-d0-1')).toBe(true);

    // step 7: mexe explanation
    dir.next();
    expect(dir.stepIndex).toBe(7);

    // step 8: rebuild — pull clubs-9 out of the set (temporarily invalid)
    expect(dir.isAllowed({ type: 'moveTableCard', cardId: 'clubs-9-d0' })).toBe(true);
    editor.moveTableCard('clubs-9-d0', null);
    advance();
    expect(dir.stepIndex).toBe(8);
    expect(editor.invalidMelds().length).toBeGreaterThan(0);

    // step 9: invalid explanation
    dir.next();
    expect(dir.stepIndex).toBe(9);

    // step 10: put it back and FEITO, then Dona Cida plays 10♠ J♠ Q♠ on Turn 2
    editor.moveTableCard('clubs-9-d0', setMeldId);
    expect(editor.canConfirm().ok).toBe(true);
    expect(dir.isAllowed({ type: 'feito' })).toBe(true);
    state = applyConfirmedTurn(state, editor.getDraft());
    editor = null;
    dir.checkComplete(state, null);
    expect(dir.stepIndex).toBe(9); // waits for opponent Turn 2 to land
    expect(state.players[0]!.hand.map((c) => c.id)).toEqual(['diamonds-9-d0']);

    // Turn 2: Dona Cida lays 10♠ J♠ Q♠ onto the shared table
    expect(state.activePlayerIndex).toBe(1);
    const cidaMove = tutorialOpponentAction(state);
    expect(cidaMove.type).toBe('confirmTurn');
    const cidaOutcome = applyGameAction(state, cidaMove);
    expect(cidaOutcome.ok).toBe(true);
    if (!cidaOutcome.ok) throw new Error('expected legal tutorial opponent move');
    state = cidaOutcome.state;
    expect(state.activePlayerIndex).toBe(0);
    const cidaMeld = state.table.find((m) =>
      TUTORIAL_OPPONENT_MELD_IDS.every((id) => m.cards.some((c) => c.id === id)),
    );
    expect(cidaMeld).toBeDefined();
    dir.checkComplete(state, null);
    expect(dir.stepIndex).toBe(10); // step 11: opponent-move explanation

    // step 11: learner inspects Dona Cida's meld (board actions gated, NEXT advances)
    expect(dir.isAllowed({ type: 'comprar' })).toBe(false);
    expect(dir.step.allowed).toEqual([{ type: 'next' }]);
    dir.next();
    expect(dir.stepIndex).toBe(11);

    // step 12: COMPRAR (draws K♠), followed by Dona Cida's Turn 4 draw
    expect(dir.isAllowed({ type: 'comprar' })).toBe(true);
    expect(dir.isAllowed({ type: 'feito' })).toBe(false);
    state = drawAndEndTurn(state);
    dir.checkComplete(state, null);
    expect(dir.stepIndex).toBe(11); // waits for Dona Cida's Turn 4 draw

    const cidaSecond = tutorialOpponentAction(state);
    expect(cidaSecond.type).toBe('drawAndEndTurn');
    const cidaSecondOut = applyGameAction(state, cidaSecond);
    expect(cidaSecondOut.ok).toBe(true);
    if (!cidaSecondOut.ok) throw new Error('expected legal tutorial opponent draw');
    state = cidaSecondOut.state;
    dir.checkComplete(state, null);
    expect(dir.stepIndex).toBe(12);

    // step 13: win — extend Dona Cida's 10♠ J♠ Q♠ with K♠, add 9♦ to a 9s set, and confirm
    editor = new DraftEditor(state);
    expect(editor.getRemainingHand().map((c) => c.id).sort()).toEqual(['diamonds-9-d0', 'spades-13-d0']);
    expect(dir.isAllowed({ type: 'playHandCard', cardId: 'diamonds-9-d0' })).toBe(true);
    expect(dir.isAllowed({ type: 'playHandCard', cardId: 'spades-13-d0' })).toBe(true);
    editor.playHandCard('diamonds-9-d0', setMeldId);
    editor.playHandCard('spades-13-d0', cidaMeld!.id);
    expect(editor.canConfirm().ok).toBe(true);
    state = applyConfirmedTurn(state, editor.getDraft());
    dir.checkComplete(state, null);

    expect(state.winnerId).toBe('p0');
    expect(dir.finished).toBe(true);
  });
});

describe('tutorial corrections', () => {
  it('allows regrouping table cards, and rewinds the step when an undo takes back its goal', () => {
    const state: GameState = buildTutorialState();
    const dir = new TutorialDirector();
    const editor = new DraftEditor(state);
    dir.next(); // step 1: 'set' — build the three nines

    // A learner who dropped the nines into separate groups must be able to drag them together.
    expect(dir.isAllowed({ type: 'moveTableCard', cardId: 'clubs-9-d0' })).toBe(true);
    editor.playHandCard('hearts-9-d0', null);
    const first = editor.getDraft().melds[0]!.id;
    editor.playHandCard('spades-9-d0', null);
    editor.playHandCard('clubs-9-d0', null);
    dir.checkComplete(state, editor.getDraft());
    expect(dir.stepIndex).toBe(1); // three separate groups: goal not met yet

    const stray = editor.getDraft().melds.filter((m) => m.id !== first);
    for (const m of stray) editor.moveTableCard(m.cards[0]!.id, first);
    dir.checkComplete(state, editor.getDraft());
    expect(dir.stepIndex).toBe(2); // regrouped by hand — goal met, step advances

    // Undoing back below the goal must take the lesson back with it, not leave the script ahead.
    editor.undo();
    dir.checkComplete(state, editor.getDraft());
    expect(dir.stepIndex).toBe(1);

    // ...and reset likewise, from an even later point.
    editor.redo();
    dir.checkComplete(state, editor.getDraft());
    expect(dir.stepIndex).toBe(2);
    editor.reset();
    dir.checkComplete(state, editor.getDraft());
    expect(dir.stepIndex).toBe(1);
  });
});

describe('tutorial hand returns', () => {
  it('never allows dragging a played card back to hand — no step can replay it, which strands the script', () => {
    const dir = new TutorialDirector();
    for (let i = 0; i < TUTORIAL_STEPS.length; i++) {
      expect(dir.isAllowed({ type: 'returnToHand' }), `step ${i} allows return to hand`).toBe(false);
      dir.next();
    }
  });
});

describe('tutorial skip and replay', () => {
  it('allows skipping from any step, and replay restarts at step 0', () => {
    for (let i = 0; i < TUTORIAL_STEPS.length; i++) {
      const dir = new TutorialDirector();
      for (let n = 0; n < i; n++) dir.next();
      expect(dir.stepIndex).toBe(i); // skip is just leaving the scene — always legal, no gate to check
    }

    const dir = new TutorialDirector();
    for (let n = 0; n < TUTORIAL_STEPS.length - 1; n++) dir.next();
    expect(dir.stepIndex).toBe(TUTORIAL_STEPS.length - 1);
    dir.restart();
    expect(dir.stepIndex).toBe(0);
    expect(dir.finished).toBe(false);
  });
});

describe('tutorial localization coverage', () => {
  it('every tutorial.* key referenced by the script exists in both PT and EN', () => {
    const original = getLocale();
    try {
      for (const step of TUTORIAL_STEPS) {
        setLocale('pt');
        expect(t(step.textKey), `pt missing ${step.textKey}`).not.toBe(step.textKey);
        setLocale('en');
        expect(t(step.textKey), `en missing ${step.textKey}`).not.toBe(step.textKey);
      }
    } finally {
      setLocale(original);
    }
  });
});

/**
 * ARCH-021: the tutorial is a *second* gate, and this is what keeps it a legitimate one. It
 * answers "is this the move this lesson is asking for", never "is this move legal" — so it can
 * refuse a legal action, and it can never let an illegal one through.
 */
describe('tutorial authority boundary', () => {
  it('a tutorial-permitted action is still refused by the rules when it is illegal', () => {
    const director = new TutorialDirector();
    // Walk to the first step that asks for a specific card to be played.
    const target = TUTORIAL_STEPS.findIndex((st) => st.allowed.some((a) => a.type === 'playHandCard' && a.cardId));
    expect(target).toBeGreaterThanOrEqual(0);
    while (director.stepIndex < target) director.next();
    const allowed = director.step.allowed.find((a) => a.type === 'playHandCard' && a.cardId !== undefined)!;
    // The script's own card, so the pedagogical gate says yes.
    expect(director.isAllowed({ type: 'playHandCard', cardId: allowed.cardId! })).toBe(true);

    // ...and an illegal commit of exactly that card is still refused, by `src/rules`, through the
    // same action path every other local move takes.
    const state = buildTutorialState();
    const editor = new DraftEditor(state);
    editor.playHandCard(allowed.cardId!, null, 0); // a one-card meld: never legal
    const outcome = applyGameAction(state, { type: 'confirmTurn', actorIndex: 0, draft: editor.getDraft() });
    expect(outcome.ok).toBe(false);
  });

  it('refuses an off-script action that the rules themselves would allow', () => {
    const director = new TutorialDirector();
    // Subtractive, and only subtractive: dragging a played card back to hand is never scripted.
    expect(director.isAllowed({ type: 'returnToHand' })).toBe(false);
  });
});

/**
 * A refused interaction has to be *perceivable*. Before this, an off-script drag/tap/press played
 * the rejection sound and nothing else: muted, it was indistinguishable from a broken control.
 * The flag below is what GameScene renders as a text line in the step panel (A11Y-007) — so it
 * has to survive until the player does something the step accepts, and never outlive that.
 */
describe('tutorial refusal is recoverable state, not a one-off sound', () => {
  it('holds a refusal until the step accepts something, and clears on progress', () => {
    const director = new TutorialDirector();
    expect(director.blocked).toBe(false);

    director.noteBlocked();
    expect(director.blocked).toBe(true);

    // Retrying is free: refusing changed no step and no draft.
    expect(director.stepIndex).toBe(0);

    director.next(); // the player did what step 1 asks
    expect(director.blocked).toBe(false);
  });

  it('clears a refusal when a step goal is reached', () => {
    const state = buildTutorialState();
    const editor = new DraftEditor(state);
    const director = new TutorialDirector();
    director.next(); // step 2: lay the three nines
    director.noteBlocked();

    const meldId = editor.playHandCard('hearts-9-d0', null) ? editor.getDraft().melds[0]!.id : null;
    editor.playHandCard('spades-9-d0', meldId);
    editor.playHandCard('clubs-9-d0', meldId);
    director.checkComplete(state, editor.getDraft());

    expect(director.stepIndex).toBe(2);
    expect(director.blocked).toBe(false);
  });

  it('a restart leaves no refusal behind', () => {
    const director = new TutorialDirector();
    director.noteBlocked();
    director.restart();
    expect(director.blocked).toBe(false);
    expect(director.stepIndex).toBe(0);
  });
});
