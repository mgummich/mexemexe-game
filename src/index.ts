/**
 * Narrow public headless domain & protocol entrypoint for MEXEMEXE! (`package.json` `"exports"`).
 *
 * Exposes pure, deterministic gameplay rules, Mexe draft editing, local state/replay management,
 * AI move policies, and wire-protocol validation. Browser-only Phaser presentation modules and
 * private runtime services under `src/internal/` are deliberately excluded.
 */

export * from './rules/types';
export * from './rules/rng';
export * from './rules/hash';
export * from './rules/rules';

export * from './mexe-mode/draft';

export * from './game-state/actions';
export * from './game-state/intensity';
export * from './game-state/match-clock';
export * from './game-state/match';
export * from './game-state/replay';
export * from './game-state/store';
export * from './game-state/timing';

export {
  createAi,
  DIFFICULTIES,
  PERSONALITIES,
  RearrangerAi,
  SimpleAi,
  type AiDecision,
  type AiPlayer,
  type Difficulty,
  type Personality,
} from './ai/ai';
export { observeForAi, type AiObservation } from './ai/observation';

export {
  buildView,
  DEFAULT_ROOM_SETTINGS,
  normalizeRoomSettings,
  parseClientMessage,
  parseServerMessage,
  PROTOCOL_VERSION,
  stateHash,
  type ClientMessage,
  type GameView,
  type RoomSettings,
  type ServerMessage,
} from './net/protocol';
export { viewToState } from './net/viewToState';
