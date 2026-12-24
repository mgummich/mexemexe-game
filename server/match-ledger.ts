/**
 * Per-match server ledger for two pure concerns that share the same turn boundary:
 * 1. Public aggregate per-seat round statistics (`turnsPlayed`, `cardsPlayed`, `draws`, `cardsMoved`)
 *    for `game_over` results screens — counts only, never hidden hand or draw-pile identities.
 * 2. Privacy-scrubbed deterministic `Replay` capture when a room crashes on a server invariant
 *    (`room_crashed`), replacing every player display name with `p0..pN` and omitting room codes,
 *    tokens, timestamps and network addresses (TM-10 / docs/OBSERVABILITY_PRIVACY.md).
 */
import { createNewGame } from '../src/rules/rules';
import {
  MAX_ACTIVITY,
  MAX_MATCH_HISTORY,
  type ActivityEvent,
  type ActivityKind,
  type MatchSummary,
  type ReactionId,
} from '../src/net/protocol';
import {
  REPLAY_VERSION,
  replayHash,
  type Replay,
  type ReplayAction,
  type ReplayStart,
} from '../src/game-state/replay';
import type { GameState, Meld, PlayerConfig } from '../src/rules/types';

export interface SeatRoundStats {
  seat: number;
  turnsPlayed: number;
  cardsPlayed: number;
  draws: number;
}

interface PlayerTally {
  turnsPlayed: number;
  cardsPlayed: number;
  draws: number;
}

export interface MatchLedger {
  readonly initial: GameState;
  readonly actions: ReplayAction[];
  readonly tallies: PlayerTally[];
}

export function createMatchLedger(initial: GameState): MatchLedger {
  return {
    initial,
    actions: [],
    tallies: initial.players.map(() => ({ turnsPlayed: 0, cardsPlayed: 0, draws: 0 })),
  };
}

/** Counts previously committed table cards that changed meld IDs during a turn (public table only). */
export function countMovedTableCards(beforeTable: readonly Meld[], finalMelds: readonly Meld[]): number {
  const prevMeldOf = new Map<string, string>();
  for (const meld of beforeTable) {
    for (const card of meld.cards) prevMeldOf.set(card.id, meld.id);
  }
  let moved = 0;
  for (const meld of finalMelds) {
    for (const card of meld.cards) {
      const prev = prevMeldOf.get(card.id);
      if (prev !== undefined && prev !== meld.id) moved++;
    }
  }
  return moved;
}

export function recordConfirmedLedgerTurn(
  ledger: MatchLedger | null,
  actorIndex: number,
  melds: readonly { id: string; cardIds: string[] }[],
  cardsPlayed: number,
): void {
  if (!ledger) return;
  ledger.actions.push({
    type: 'confirmTurn',
    actorIndex,
    melds: melds.map((m) => ({ id: m.id, cardIds: [...m.cardIds] })),
  });
  const t = ledger.tallies[actorIndex];
  if (t) {
    t.turnsPlayed += 1;
    t.cardsPlayed += cardsPlayed;
  }
}

export function recordDrawnLedgerTurn(ledger: MatchLedger | null, actorIndex: number): void {
  if (!ledger) return;
  ledger.actions.push({ type: 'drawAndEndTurn', actorIndex });
  const t = ledger.tallies[actorIndex];
  if (t) {
    t.turnsPlayed += 1;
    t.draws += 1;
  }
}

export function ledgerStatsBySeat(ledger: MatchLedger | null, matchSeats: readonly number[]): SeatRoundStats[] {
  if (!ledger) return [];
  return matchSeats.map((seat, i) => ({
    seat,
    turnsPlayed: ledger.tallies[i]?.turnsPlayed ?? 0,
    cardsPlayed: ledger.tallies[i]?.cardsPlayed ?? 0,
    draws: ledger.tallies[i]?.draws ?? 0,
  }));
}

/** Bounded public activity feed append (privacy-closed `ActivityEvent` shape). */
export function appendActivity(
  activity: ActivityEvent[],
  seq: number,
  kind: ActivityKind,
  seat: { seat: number; name: string } | null,
  reaction?: ReactionId,
): void {
  activity.push({
    seq,
    kind,
    ...(seat ? { seat: seat.seat, name: seat.name } : {}),
    ...(reaction ? { reaction } : {}),
  });
  if (activity.length > MAX_ACTIVITY) activity.splice(0, activity.length - MAX_ACTIVITY);
}

/** Bounded public match history append. */
export function appendMatchHistory(history: MatchSummary[], entry: MatchSummary): void {
  history.push(entry);
  if (history.length > MAX_MATCH_HISTORY) history.splice(0, history.length - MAX_MATCH_HISTORY);
}

export function buildScrubbedCrashReplay(ledger: MatchLedger): Replay {
  const { initial } = ledger;
  const origPlayers: PlayerConfig[] = initial.players.map((p) => ({
    name: p.name,
    isAi: p.isAi,
    ...(p.aiType ? { aiType: p.aiType } : {}),
  }));
  const scrubbedPlayers: PlayerConfig[] = initial.players.map((p, i) => ({
    name: `p${i}`,
    isAi: p.isAi,
    ...(p.aiType ? { aiType: p.aiType } : {}),
  }));
  let start: ReplayStart = {
    kind: 'snapshot',
    state: {
      ...initial,
      players: initial.players.map((p, i) => ({ ...p, name: `p${i}` })),
    },
  };
  try {
    if (replayHash(createNewGame(initial.seed, origPlayers, initial.config)) === replayHash(initial)) {
      start = { kind: 'new', seed: initial.seed, players: scrubbedPlayers, config: initial.config };
    }
  } catch {
    // Non-standard or test-injected initial state stays a scrubbed snapshot.
  }
  return {
    version: REPLAY_VERSION,
    start,
    actions: ledger.actions.map((a) =>
      a.type === 'confirmTurn'
        ? { type: 'confirmTurn', actorIndex: a.actorIndex, melds: a.melds.map((m) => ({ id: m.id, cardIds: [...m.cardIds] })) }
        : { type: 'drawAndEndTurn', actorIndex: a.actorIndex },
    ),
  };
}
