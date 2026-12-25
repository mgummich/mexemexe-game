import { describe, expect, it } from 'vitest';
import { parseReplay, runReplay, serializeReplay } from '../../src/game-state/replay';
import { PROTOCOL_VERSION, type ServerMessage } from '../../src/net/protocol';
import { createServerApp } from '../../server/app';
import { loadConfig } from '../../server/config';
import { SOCK_OPEN, type Sock } from '../../server/connections';
import { createLogger } from '../../server/log';
import { freshCounters } from '../../server/metrics';
import { buildScrubbedCrashReplay, countMovedTableCards, createMatchLedger } from '../../server/match-ledger';
import { n } from '../helpers/cards';
import { gameState } from '../helpers/scenarios';

class FakeSocket implements Sock {
  readyState = SOCK_OPEN;
  sent: ServerMessage[] = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data) as ServerMessage);
  }
  close(): void {
    this.readyState = 3;
  }
  ofType<T extends ServerMessage['type']>(type: T): Extract<ServerMessage, { type: T }>[] {
    return this.sent.filter((m): m is Extract<ServerMessage, { type: T }> => m.type === type);
  }
}

describe('server crash replay capture (privacy-scrubbed deterministic reproduction)', () => {
  it('captures a scrubbed replay on stalled-turn crash without leaking names, codes, tokens or seeds to logs', () => {
    let clock = 1_000_000;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const log = createLogger('debug', {
      stdout: (l) => stdout.push(l),
      stderr: (l) => stderr.push(l),
    });
    const config = loadConfig({ MEXE_TEST_SEED: '77' });
    const app = createServerApp<FakeSocket>({
      config,
      log,
      counters: freshCounters(),
      now: () => clock,
    });

    const a = new FakeSocket();
    const b = new FakeSocket();
    app.admitConnection(a, '192.0.2.10');
    app.admitConnection(b, '198.51.100.20');

    let req = 0;
    const send = (ws: FakeSocket, payload: Record<string, unknown>) =>
      app.handleRawMessage(ws, JSON.stringify({ v: PROTOCOL_VERSION, reqId: `r${++req}`, ...payload }));

    send(a, { type: 'create_room', name: 'SecretAlice' });
    const joinedA = a.ofType('room_joined')[0]!;
    const code = joinedA.code;
    send(b, { type: 'join_room', code, name: 'SecretBruno' });
    const joinedB = b.ofType('room_joined')[0]!;

    send(a, { type: 'ready', ready: true });
    send(b, { type: 'ready', ready: true });
    send(a, { type: 'start_game' });

    // Record two legitimate turns before corrupting server state via test seam
    send(a, { type: 'draw_end_turn', rev: 1 });
    send(b, { type: 'draw_end_turn', rev: 2 });

    const preCrashState = app.rooms.getRoom(code)!.state!;
    // Corrupt state by dropping a card from drawPile -> violates assertConservation on next tick
    app.rooms.setStateForTest(code, {
      ...preCrashState,
      drawPile: preCrashState.drawPile.slice(1),
    });

    // Advance past turn budget + Last Breath so tickTurns hits timerExpireTurn -> assertConservation throw
    clock += 100_000;
    app.tickTurns();
    clock += 15_000;
    app.tickTurns();

    const captured = app.recentCrashReplays();
    expect(captured).toHaveLength(1);
    const json = serializeReplay(captured[0]!);

    // Privacy canaries: no player names, room codes, tokens, or IPs in replay or logs
    for (const secret of ['SecretAlice', 'SecretBruno', code, joinedA.token, joinedB.token, '192.0.2.10', '198.51.100.20']) {
      expect(json).not.toContain(secret);
      expect(stdout.join('\n')).not.toContain(secret);
      expect(stderr.join('\n')).not.toContain(secret);
    }
    expect(stderr.join('\n')).toContain('"event":"room_crashed"');
    expect(stderr.join('\n')).not.toContain('"seed"');

    // Replays cleanly via runReplay up to the exact pre-crash state (with scrubbed p0/p1 names)
    const parsed = parseReplay(json);
    expect(parsed.actions).toHaveLength(2);
    const replayed = runReplay(parsed);
    expect(replayed.state.turn).toBe(preCrashState.turn);
    expect(replayed.state.drawPile).toEqual(preCrashState.drawPile);
  });

  it('captures a scrubbed replay and closes the room if a synchronous turn commit violates card conservation', () => {
    const clock = 1_000_000;
    const stderr: string[] = [];
    const log = createLogger('error', { stdout: () => {}, stderr: (l) => stderr.push(l) });
    const app = createServerApp<FakeSocket>({
      config: loadConfig({ MEXE_TEST_SEED: '77' }),
      log,
      counters: freshCounters(),
      now: () => clock,
    });

    const a = new FakeSocket();
    const b = new FakeSocket();
    app.admitConnection(a, '192.0.2.11');
    app.admitConnection(b, '192.0.2.12');

    let req = 0;
    const send = (ws: FakeSocket, payload: Record<string, unknown>) =>
      app.handleRawMessage(ws, JSON.stringify({ v: PROTOCOL_VERSION, reqId: `r${++req}`, ...payload }));

    send(a, { type: 'create_room', name: 'HostHidden' });
    const code = a.ofType('room_joined')[0]!.code;
    send(b, { type: 'join_room', code, name: 'GuestHidden' });
    send(a, { type: 'ready', ready: true });
    send(b, { type: 'ready', ready: true });
    send(a, { type: 'start_game' });

    const st = app.rooms.getRoom(code)!.state!;
    app.rooms.setStateForTest(code, { ...st, drawPile: st.drawPile.slice(1) });

    send(a, { type: 'draw_end_turn', rev: 1 });

    expect(app.recentCrashReplays()).toHaveLength(1);
    expect(JSON.stringify(app.recentCrashReplays()[0])).not.toContain('HostHidden');
    expect(a.ofType('error').some((e) => e.code === 'room_closed')).toBe(true);
    expect(b.ofType('error').some((e) => e.code === 'room_closed')).toBe(true);
    expect(app.rooms.getRoom(code)).toBeNull();
  });

  it('scrubs names from the snapshot form too, when no seed reproduces the opening state', () => {
    const base = gameState();
    const initial = gameState({ players: base.players.map((p, i) => ({ ...p, name: ['SecretAlice', 'SecretBruno'][i]! })) });
    const replay = buildScrubbedCrashReplay(createMatchLedger(initial));
    expect(replay.start.kind).toBe('snapshot');
    expect(JSON.stringify(replay)).not.toMatch(/SecretAlice|SecretBruno/);
    expect(replay.start.kind === 'snapshot' && replay.start.state.players.map((p) => p.name)).toEqual(['p0', 'p1']);
  });

  it('counts a table card as moved only when it changed melds', () => {
    const run = [n('hearts', 3), n('hearts', 4), n('hearts', 5), n('hearts', 6)];
    const table = [{ id: 't1', cards: run }];
    expect(countMovedTableCards(table, [{ id: 't1', cards: [...run, n('hearts', 7)] }])).toBe(0);
    expect(countMovedTableCards(table, [
      { id: 't1', cards: run.slice(0, 3) },
      { id: 't2', cards: [run[3]!, n('spades', 6), n('clubs', 6)] },
    ])).toBe(1);
  });
});
