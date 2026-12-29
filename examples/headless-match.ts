/**
 * Runnable headless usage example for MEXEMEXE!'s pure rules, GameStore, and AI API (`src/index.ts`).
 *
 * Run with: `./node_modules/.bin/tsx examples/headless-match.ts`
 */
import assert from 'node:assert/strict';
import { cardsConserved, createAi, createNewGame, GameStore, observeForAi, runReplay } from '../src/index';

const store = new GameStore(
  createNewGame(42, [
    { name: 'Cida', isAi: true, aiType: 'simple' },
    { name: 'Bia', isAi: true, aiType: 'rearranger' },
  ]),
);
const ais = [createAi('cida', 'smart'), createAi('bia', 'smart')];

while (store.get().phase === 'playing' && store.get().turn <= 250) {
  const actorIndex = store.get().activePlayerIndex;
  const decision = ais[actorIndex]!.decide(observeForAi(store.get()));
  const res = store.dispatch(
    decision.kind === 'confirm'
      ? { type: 'confirmTurn', actorIndex, draft: decision.draft }
      : { type: 'drawAndEndTurn', actorIndex },
  );
  assert.equal(res.ok, true, 'AI must only propose legal turns');
}

const finalState = store.get();
const replay = store.replay();
assert.equal(cardsConserved(finalState), true, '108-card conservation must hold');
assert.equal(runReplay(replay).hash, replay.finalHash, 'deterministic replay digest must match');

console.log(
  `PASS example headless-match seed=42 turns=${finalState.turn} phase=${finalState.phase}` +
    ` winner=${finalState.winnerId ?? 'none'} hash=${replay.finalHash}`,
);
