/**
 * One chair in a room: what it holds, how it starts life, and when it counts as absent. The room
 * decides what to do about any of that; this only describes the chair.
 */
import type { RoomSettings } from '../src/net/protocol';
import { displayName } from './display-name';

export interface Seat {
  seat: number;
  name: string;
  token: string;
  ready: boolean;
  connected: boolean;
  disconnectedAt: number | null;
  /** Consecutive turns this seat has lost to the timer or to being absent. Reset by any turn the
   * seat actually takes; `settings.missedTurnLimit` of them ends the match. */
  missedTurns: number;
  /** Walked out of a running match that went on without them. The seat object stays, because the
   * match is dealt around it, but nobody can reclaim it and it is freed with the match. */
  left: boolean;
  /** When this seat's last accepted reaction was relayed, for the server-side cooldown. */
  lastReactionAt: number;
  /** Matches this seat has won since it sat down. Survives a rematch, dies with the seat — a new
   * player who takes a vacated chair starts at 0 and inherits nothing from its last occupant. */
  wins: number;
}

/** Gone longer than the room's own grace. Not the deployment default, which only seeds a fresh
 * room: a matchmade one runs casual's 60s against 30s, and would lose seats it promised to hold. */
export function pastGrace(room: { settings: RoomSettings }, s: Seat, t: number): boolean {
  return !s.connected && s.disconnectedAt !== null && t - s.disconnectedAt > room.settings.reconnectGraceMs;
}

/** A seat as it starts life, however it was filled. One place, so a newcomer taking a vacated
 * chair can never inherit a leftover win count, ready bit or reaction cooldown from its previous
 * occupant — the object is new, not reset. */
export function newSeat(seat: number, name: string, token: string): Seat {
  return {
    seat,
    name: displayName(name, seat),
    token,
    ready: false,
    connected: true,
    disconnectedAt: null,
    missedTurns: 0,
    left: false,
    lastReactionAt: 0,
    wins: 0,
  };
}
