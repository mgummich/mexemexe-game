import { describe, expect, it } from 'vitest';
import { applyGameAction } from './actions';
import { GameStore } from './store';
import { DraftEditor } from '../mexe-mode/draft';
import type { GameState } from '../rules/types';
import { n } from '../../tests/integration/helpers/cards';
import { finishedMatch, gameState as state, legalDraft } from '../../tests/integration/helpers/scenarios';

describe('applyGameAction', () => {
  it('accepts a legal confirm and reports what it did', () => {
    const s = state();
    const out = applyGameAction(s, { type: 'confirmTurn', actorIndex: 0, draft: legalDraft(s) });
    expect(out).toMatchObject({ ok: true, actorId: 'p0', cardsPlayed: 1, finished: false });
    expect(out.ok && out.state.activePlayerIndex).toBe(1);
    expect(s.players[0]!.hand).toHaveLength(3); // the input state is never mutated
  });

  it('rejects an illegal confirm with the rules reasons and no state', () => {
    const s = state();
    const ed = new DraftEditor(s);
    ed.playHandCard('spades-9-d0', null); // a lone 9 is not a meld
    const out = applyGameAction(s, { type: 'confirmTurn', actorIndex: 0, draft: ed.getDraft() });
    expect(out).toEqual({ ok: false, reasons: ['reason.meldTooSmall'] });
  });

  it('rejects any action once the match is finished', () => {
    const s = finishedMatch();
    expect(applyGameAction(s, { type: 'drawAndEndTurn', actorIndex: 0 })).toEqual({
      ok: false,
      reasons: ['reason.notYourTurn'],
    });
    expect(applyGameAction(s, { type: 'confirmTurn', actorIndex: 0, draft: legalDraft(s) })).toEqual({
      ok: false,
      reasons: ['reason.notYourTurn'],
    });
  });

  it('rejects an action from a seat that is not the active player', () => {
    const s = state();
    expect(applyGameAction(s, { type: 'drawAndEndTurn', actorIndex: 1 })).toEqual({
      ok: false,
      reasons: ['reason.notYourTurn'],
    });
  });

  it('draws and passes, and ends the match when the pile is empty', () => {
    const empty: GameState = { ...state(), drawPile: [] };
    const out = applyGameAction(empty, { type: 'drawAndEndTurn', actorIndex: 0 });
    expect(out).toMatchObject({ ok: true, cardsPlayed: 0, finished: true });
    expect(out.ok && out.state.winnerId).toBe('p1'); // fewest cards... both have 2/3 -> p1 has 2
  });

  it('is the same transition whoever issued it — human seat and AI seat agree', () => {
    // Seat 1 is the AI seat. Put it on the clock with the same board and the same move.
    const human = state();
    const ai: GameState = {
      ...human,
      activePlayerIndex: 1,
      players: [
        { ...human.players[0]!, hand: [n('clubs', 4), n('clubs', 5)] },
        { ...human.players[1]!, hand: [n('hearts', 2), n('spades', 9), n('clubs', 9)] },
      ],
    };
    const a = applyGameAction(human, { type: 'confirmTurn', actorIndex: 0, draft: legalDraft(human) });
    const b = applyGameAction(ai, { type: 'confirmTurn', actorIndex: 1, draft: legalDraft(ai) });
    expect(a.ok && b.ok).toBe(true);
    expect(a.ok && a.state.table).toEqual(b.ok && b.state.table);
    expect(a.ok && a.cardsPlayed).toBe(b.ok && b.cardsPlayed);
  });
});

describe('GameStore.dispatch', () => {
  it('commits an accepted action and records it for the replay', () => {
    const store = new GameStore(state());
    const out = store.dispatch({ type: 'confirmTurn', actorIndex: 0, draft: legalDraft(store.get()) });
    expect(out.ok).toBe(true);
    expect(store.get().activePlayerIndex).toBe(1);
    expect(store.replay().actions).toHaveLength(1);
  });

  it('leaves the state untouched and records nothing when the action is refused', () => {
    const store = new GameStore(state());
    const before = store.get();
    const out = store.dispatch({ type: 'drawAndEndTurn', actorIndex: 1 });
    expect(out).toEqual({ ok: false, reasons: ['reason.notYourTurn'] });
    expect(store.get()).toBe(before);
    expect(store.replay().actions).toEqual([]);
  });
});
