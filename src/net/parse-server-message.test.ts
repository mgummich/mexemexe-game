import { describe, expect, it } from 'vitest';
import {
  EMPTY_PARTY, parseServerMessage, PROTOCOL_VERSION, TIMER_PRESETS, type ServerMessage,
} from './protocol';

/**
 * The client's half of INV-N8 — a server frame becomes a typed message at the wire boundary or it
 * is dropped. The concrete defect this pins: `client.ts` used to cast `JSON.parse` straight to
 * `ServerMessage`, so a valid JSON `null` threw at `msg.type` and a wrong-shaped `room_joined`
 * could overwrite the reconnect token with a non-string before any handler saw it.
 *
 * A whole-frame schema for the view is deliberately not what this tests — `viewProjectionProblem`
 * and the state digest own that (docs/reference/multiplayer-protocol.md §5a). These cases are the envelope, the
 * fields the transport itself acts on, and the bounds a hostile frame must not exceed.
 */

const frame = (extra: Record<string, unknown>) => JSON.stringify({ v: PROTOCOL_VERSION, ...extra });
const rejected = (extra: Record<string, unknown>) => parseServerMessage(frame(extra)) === null;

const card = (id = 'hearts-1-d0') => ({ id, deckId: 0, suit: 'hearts', rank: 1, isJoker: false });
const meld = { id: 'm1', cards: [card()] };

const okSettings = TIMER_PRESETS.off;
const player = { seat: 0, name: 'Ana', ready: true, connected: true, wins: 0 };
const listing = { code: 'ABCDE', hostName: 'Ana', players: 1, capacity: 4, status: 'waiting', timerMode: 'off' };

const view = {
  seat: 0,
  matchId: 'm1',
  players: [{ seat: 0, id: 'p0', name: 'Ana', handCount: 1, hand: [card()] }],
  table: [meld],
  drawCount: 10,
  activeSeat: 0,
  turn: 1,
  rev: 1,
  phase: 'playing',
  winnerId: null,
  config: { deckCount: 2, jokersPerDeck: 2, handSize: 7 },
  settings: okSettings,
  turnMsLeft: null,
  clocksMs: [],
  panicLeft: [],
  freezeLeft: [],
  debtMs: [],
  missedTurns: [],
  mexeBonusClaimed: false,
  seats: [0],
  hash: 'h1',
};

const joined = {
  type: 'room_joined', code: 'ABCDE', seat: 0, token: 'TOKEN1', players: [player],
  settings: okSettings, hostSeat: 0, party: EMPTY_PARTY, visibility: 'private',
};

describe('parseServerMessage — every type accepts its well-formed frame', () => {
  it.each<[string, Record<string, unknown>]>([
    ['room_joined', joined],
    ['room_state', { type: 'room_state', players: [player], settings: okSettings, hostSeat: 0, locked: false, party: EMPTY_PARTY, visibility: 'private' }],
    ['room_list', { type: 'room_list', reqId: 'r1', rooms: [listing] }],
    ['game_started', { type: 'game_started', view }],
    ['state_sync', { type: 'state_sync', view }],
    ['proposal_rejected', { type: 'proposal_rejected', reqId: 'r1', reasons: ['reason.unknownCard'] }],
    ['turn_timeout', { type: 'turn_timeout', seat: 0 }],
    ['player_disconnected', { type: 'player_disconnected', seat: 0 }],
    ['player_reconnected', { type: 'player_reconnected', seat: 0 }],
    ['game_over', { type: 'game_over', winnerId: null, stalemate: true, view, winningMove: null }],
    [
      'game_over (with stats & cardsMoved)',
      {
        type: 'game_over',
        winnerId: 'p0',
        stalemate: false,
        view,
        winningMove: { seat: 0, cardsPlayed: 2, cardsMoved: 1 },
        stats: [
          { seat: 0, turnsPlayed: 5, cardsPlayed: 7, draws: 1 },
          { seat: 1, turnsPlayed: 4, cardsPlayed: 3, draws: 2 },
        ],
      },
    ],
    ['error', { type: 'error', code: 'invalid_token', message: 'expired' }],
    ['pong', { type: 'pong' }],
    ['player_reaction', { type: 'player_reaction', seat: 0, reaction: 'gg' }],
    ['queue_state', { type: 'queue_state', status: 'queued', target: 'any', token: 'T' }],
  ])('%s', (_type, extra) => {
    const out: ServerMessage | null = parseServerMessage(frame(extra));
    expect(out).not.toBeNull();
    expect(out!.type).toBe(extra.type);
  });
});

describe('parseServerMessage — malformed input is refused, never thrown', () => {
  it('refuses anything that is not a protocol object', () => {
    for (const raw of ['null', '42', '"pong"', '[]', '{}', 'not json', frame({})]) {
      expect(parseServerMessage(raw)).toBeNull();
    }
  });

  it('refuses a frame from another protocol version', () => {
    expect(parseServerMessage(JSON.stringify({ v: PROTOCOL_VERSION - 1, type: 'pong' }))).toBeNull();
    expect(parseServerMessage(JSON.stringify({ type: 'pong' }))).toBeNull();
  });

  it('refuses an unknown message type', () => {
    expect(rejected({ type: 'server_shutdown' })).toBe(true);
  });

  it('never lets a wrong-shaped room_joined reach token storage', () => {
    // A nested object or empty string as `token` would have been written to sessionStorage.
    expect(rejected({ ...joined, token: { nested: true } })).toBe(true);
    expect(rejected({ ...joined, token: '' })).toBe(true);
    expect(rejected({ ...joined, token: undefined })).toBe(true);
    // A settings block that is not a settings block must not become the room's clock.
    expect(rejected({ ...joined, settings: {} })).toBe(true);
    expect(rejected({ ...joined, party: null })).toBe(true);
    expect(rejected({ ...joined, visibility: 'public' })).toBe(true);
  });

  it('refuses a queue_state whose token or status is garbage', () => {
    expect(rejected({ type: 'queue_state', status: 'queued', target: 'any', token: 7 })).toBe(true);
    expect(rejected({ type: 'queue_state', status: 'searching', target: 'any' })).toBe(true);
    expect(rejected({ type: 'queue_state', status: 'queued', target: 5 })).toBe(true);
  });

  it('refuses an error code no client has copy for', () => {
    expect(rejected({ type: 'error', code: 'made_up', message: 'x' })).toBe(true);
    expect(rejected({ type: 'error', code: 'bad_message', message: 42 })).toBe(true);
  });

  it('refuses a view that cannot be projected without a size or shape check', () => {
    expect(rejected({ type: 'state_sync', view: null })).toBe(true);
    expect(rejected({ type: 'state_sync', view: { ...view, players: 'nope' } })).toBe(true);
    expect(rejected({ type: 'state_sync', view: { ...view, table: [null] } })).toBe(true);
    expect(rejected({ type: 'state_sync', view: { ...view, config: null } })).toBe(true);
    expect(rejected({ type: 'state_sync', view: { ...view, settings: {} } })).toBe(true);
    expect(rejected({ type: 'state_sync', view: { ...view, players: [{ ...view.players[0]!, handCount: -1 }] } })).toBe(true);
  });

  it('refuses a frame that exceeds a wire bound', () => {
    const tooMany = Array.from({ length: 5 }, (_, seat) => ({ ...player, seat }));
    expect(rejected({ ...joined, players: tooMany })).toBe(true);
    expect(rejected({ type: 'state_sync', view: { ...view, table: Array.from({ length: 121 }, () => meld) } })).toBe(true);
    expect(rejected({ type: 'proposal_rejected', reqId: 'r1', reasons: Array.from({ length: 9 }, () => 'reason.staleRevision') })).toBe(true);
  });

  it('refuses a game_over with a winning move or stats payload the type cannot express', () => {
    expect(rejected({ type: 'game_over', winnerId: null, stalemate: false, view, winningMove: { seat: 9, cardsPlayed: 1 } })).toBe(true);
    expect(rejected({ type: 'game_over', winnerId: null, stalemate: false, view, winningMove: { seat: 0 } })).toBe(true);
    expect(rejected({ type: 'game_over', winnerId: null, stalemate: false, view, winningMove: { seat: 0, cardsPlayed: 1, cardsMoved: -1 } })).toBe(true);
    expect(rejected({ type: 'game_over', winnerId: 7, stalemate: false, view, winningMove: null })).toBe(true);
    expect(rejected({ type: 'game_over', winnerId: null, stalemate: true, view, winningMove: null, stats: 'bad' })).toBe(true);
    expect(
      rejected({
        type: 'game_over',
        winnerId: null,
        stalemate: true,
        view,
        winningMove: null,
        stats: [{ seat: 9, turnsPlayed: 1, cardsPlayed: 0, draws: 1 }],
      }),
    ).toBe(true);
  });
});
