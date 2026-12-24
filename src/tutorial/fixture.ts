import type { GameAction } from '../game-state/actions';
import { t } from '../localization/i18n';
import { DraftEditor } from '../mexe-mode/draft';
import { createDeck } from '../rules/rules';
import { DEFAULT_RULES } from '../rules/types';
import type { Card, GameState, PlayerState } from '../rules/types';

const P0_HAND_IDS = [
  'hearts-9-d0', 'spades-9-d0', 'clubs-9-d0',
  'hearts-9-d1', 'spades-9-d1', 'clubs-9-d1',
  'diamonds-3-d0', 'diamonds-4-d0', 'diamonds-5-d0', 'diamonds-6-d0', 'joker-d0-1',
  'diamonds-9-d0',
];

/** Cards Dona Cida lays onto the shared table on Turn 2 so the learner watches an opponent move
 * and then extends that shared meld on their final turn. */
export const TUTORIAL_OPPONENT_MELD_IDS = ['spades-10-d0', 'spades-11-d0', 'spades-12-d0'] as const;
const P1_HAND_IDS = [...TUTORIAL_OPPONENT_MELD_IDS, 'clubs-2-d1', 'hearts-2-d1'];

// drawPile[0] ('spades-13-d0', K♠) is drawn by the learner's COMPRAR step (Turn 3) and extends
// Dona Cida's 10♠ J♠ Q♠ meld on Turn 5; drawPile[1] is drawn by Dona Cida on Turn 4.
const DRAW_TOP_IDS = ['spades-13-d0', 'clubs-2-d0'];

/**
 * Hand-crafted deterministic state for the interactive tutorial: full 108-card conservation
 * (every card lives in one hand or the draw pile), dealt deterministically so every step —
 * including Dona Cida's Turn 2 table play and the learner's multi-turn response — has known cards.
 */
export function buildTutorialState(): GameState {
  const deck = createDeck(DEFAULT_RULES);
  const byId = new Map(deck.map((c) => [c.id, c]));
  const take = (ids: readonly string[]): Card[] => ids.map((id) => byId.get(id)!);

  const p0Hand = take(P0_HAND_IDS);
  const p1Hand = take(P1_HAND_IDS);
  const drawTop = take(DRAW_TOP_IDS);
  const used = new Set([...P0_HAND_IDS, ...P1_HAND_IDS, ...DRAW_TOP_IDS]);
  const rest = deck.filter((c) => !used.has(c.id));
  const drawPile = [...drawTop, ...rest];

  const players: PlayerState[] = [
    { id: 'p0', name: t('menu.you'), isAi: false, hand: p0Hand },
    { id: 'p1', name: 'Dona Cida', isAi: true, aiType: 'simple', hand: p1Hand },
  ];

  return {
    seed: 0,
    players,
    activePlayerIndex: 0,
    table: [],
    drawPile,
    turn: 1,
    winnerId: null,
    phase: 'playing',
    config: DEFAULT_RULES,
  };
}

/**
 * Deterministic opponent move for tutorial mode: on Turn 2 Dona Cida lays `10♠ J♠ Q♠` onto the
 * shared table through the standard `DraftEditor` -> `confirmTurn` legality path; on later
 * opponent turns she draws 1 card and passes.
 */
export function tutorialOpponentAction(state: GameState): GameAction {
  const actorIndex = state.activePlayerIndex;
  const hand = state.players[actorIndex]?.hand ?? [];
  const hasMeld = TUTORIAL_OPPONENT_MELD_IDS.every((id) => hand.some((c) => c.id === id));
  if (hasMeld) {
    const editor = new DraftEditor(state);
    const [first, ...rest] = TUTORIAL_OPPONENT_MELD_IDS;
    if (editor.playHandCard(first, null)) {
      const meldId = editor.getDraft().melds.find((m) => m.cards.some((c) => c.id === first))?.id ?? null;
      if (meldId && rest.every((id) => editor.playHandCard(id, meldId)) && editor.canConfirm().ok) {
        return { type: 'confirmTurn', actorIndex, draft: editor.getDraft() };
      }
    }
  }
  return { type: 'drawAndEndTurn', actorIndex };
}
