import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  applyGameAction,
  cardsConserved,
  createAi,
  createNewGame,
  DraftEditor,
  GameStore,
  observeForAi,
  PROTOCOL_VERSION,
  runReplay,
} from './index';

describe('public headless entrypoint (src/index.ts)', () => {
  it('matches package.json exports and drives a deterministic turn end to end', () => {
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { exports?: Record<string, string> };
    expect(pkg.exports).toEqual({ '.': './src/index.ts' });
    expect(PROTOCOL_VERSION).toBeGreaterThan(0);

    const initial = createNewGame(7, [
      { name: 'Cida', isAi: true, aiType: 'simple' },
      { name: 'Bia', isAi: true, aiType: 'rearranger' },
    ]);
    expect(new DraftEditor(initial).getDraft().melds).toEqual([]);
    const drawn = applyGameAction(initial, { type: 'drawAndEndTurn', actorIndex: 0 });
    expect(drawn.ok).toBe(true);

    const store = new GameStore(initial);
    const move = createAi('bia', 'smart').decide(observeForAi(store.get()));
    const res = store.dispatch(
      move.kind === 'confirm'
        ? { type: 'confirmTurn', actorIndex: 0, draft: move.draft }
        : { type: 'drawAndEndTurn', actorIndex: 0 },
    );
    expect(res.ok).toBe(true);
    expect(cardsConserved(store.get())).toBe(true);
    expect(runReplay(store.replay()).hash).toBe(store.replay().finalHash);
  });
});
