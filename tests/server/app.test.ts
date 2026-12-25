import { describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION, type ServerMessage } from '../../src/net/protocol';
import { createServerApp } from '../../server/app';
import { loadConfig, type Config } from '../../server/config';
import { SOCK_OPEN, type Sock } from '../../server/connections';
import { createLogger } from '../../server/log';
import { freshCounters } from '../../server/metrics';
import { seedWithTriple } from '../helpers/scenarios';

class FakeSocket implements Sock {
  readyState = SOCK_OPEN;
  sent: ServerMessage[] = [];
  closeCode: number | undefined;
  closeReason: string | undefined;
  pingCount = 0;
  terminated = false;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as ServerMessage);
  }
  close(code?: number, reason?: string): void {
    this.closeCode = code;
    this.closeReason = reason;
    this.readyState = 3;
  }
  ping(): void {
    this.pingCount++;
  }
  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
  }
  last(): ServerMessage | undefined {
    return this.sent[this.sent.length - 1];
  }
  ofType<T extends ServerMessage['type']>(type: T): Extract<ServerMessage, { type: T }>[] {
    return this.sent.filter((m): m is Extract<ServerMessage, { type: T }> => m.type === type);
  }
}

function makeHarness(overrides: Partial<Config> = {}) {
  let clock = 1_000_000;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = createLogger('debug', {
    stdout: (l) => stdout.push(l),
    stderr: (l) => stderr.push(l),
  });
  const counters = freshCounters();
  const base = loadConfig({ MEXE_TEST_SEED: '42' });
  const config: Config = { ...base, ...overrides };
  const app = createServerApp<FakeSocket>({
    config,
    log,
    counters,
    now: () => clock,
  });
  const connect = (ip = '10.0.0.1') => {
    const ws = new FakeSocket();
    const conn = app.admitConnection(ws, ip);
    return { ws, conn };
  };
  let reqSeq = 0;
  const send = (ws: FakeSocket, msg: Record<string, unknown>) => {
    app.handleRawMessage(ws, JSON.stringify({ v: PROTOCOL_VERSION, reqId: `req-${++reqSeq}`, ...msg }));
  };
  return {
    app,
    counters,
    stdout,
    stderr,
    connect,
    send,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('server/app — constructible dispatcher & orchestration (ARCH-013)', () => {
  it('enforces admission caps (origin, banned IP, per-IP cap, global cap)', () => {
    const h = makeHarness({
      allowedOrigins: ['https://mexe.example'],
      bannedIps: ['10.0.0.9'],
      maxConnectionsPerIp: 1,
      maxConnections: 2,
    });
    expect(h.app.verifyOrigin('https://mexe.example')).toBe(true);
    expect(h.app.verifyOrigin('https://evil.example')).toBe(false);
    expect(h.counters.connectionsRejectedOrigin).toBe(1);

    const banned = h.connect('10.0.0.9');
    expect(banned.conn).toBeNull();
    expect(banned.ws.closeCode).toBe(1008);
    expect(h.counters.connectionsRejectedBanned).toBe(1);

    const first = h.connect('10.0.0.1');
    expect(first.conn).not.toBeNull();
    const perIpBlocked = h.connect('10.0.0.1');
    expect(perIpBlocked.conn).toBeNull();
    expect(perIpBlocked.ws.closeCode).toBe(1013);
    expect(h.counters.connectionsRejectedIpCap).toBe(1);

    const second = h.connect('10.0.0.2');
    expect(second.conn).not.toBeNull();
    const globalBlocked = h.connect('10.0.0.3');
    expect(globalBlocked.conn).toBeNull();
    expect(globalBlocked.ws.closeCode).toBe(1013);
    expect(h.counters.connectionsRejectedGlobalCap).toBe(1);

    h.app.handleDisconnect(first.ws);
    expect(h.app.healthSnapshot().connections).toBe(1);
  });

  it('handles ping, invalid frames, flood closing, and handler errors cleanly', () => {
    const h = makeHarness();
    const { ws } = h.connect();

    h.send(ws, { v: PROTOCOL_VERSION, type: 'ping' });
    expect(ws.last()).toEqual({ v: PROTOCOL_VERSION, type: 'pong' });

    h.app.handleRawMessage(ws, '{not json');
    expect(ws.last()?.type).toBe('error');

    // 30 messages a window are served (two are spent above); the next one closes the socket.
    for (let i = 0; i < 28; i++) h.send(ws, { type: 'ping' });
    expect(ws.closeCode).toBeUndefined();
    h.send(ws, { type: 'ping' });
    expect(ws.closeCode).toBe(1008);
  });

  it('drives room creation, listing, settings, visibility, match turns, resync, reconnect and rematch', () => {
    const h = makeHarness();
    const a = h.connect('10.0.0.1').ws;
    const b = h.connect('10.0.0.2').ws;

    h.send(a, { v: PROTOCOL_VERSION, type: 'create_room', name: 'Ana' });
    const joinedA = a.ofType('room_joined')[0]!;
    expect(joinedA.seat).toBe(0);
    const code = joinedA.code;

    h.send(a, { type: 'set_room_visibility', visibility: 'listed' });
    h.send(b, { v: PROTOCOL_VERSION, type: 'list_rooms', reqId: 'r1' });
    expect(b.ofType('room_list')[0]?.rooms.map((r) => r.code)).toContain(code);

    h.send(b, { v: PROTOCOL_VERSION, type: 'join_room', code, name: 'Beto' });
    const joinedB = b.ofType('room_joined')[0]!;
    expect(joinedB.seat).toBe(1);

    h.send(a, { v: PROTOCOL_VERSION, type: 'set_room_settings', settings: { preset: 'blitz' } });
    h.send(a, { v: PROTOCOL_VERSION, type: 'reaction', reaction: 'gg' });
    expect(b.ofType('player_reaction')[0]?.reaction).toBe('gg');

    h.send(a, { v: PROTOCOL_VERSION, type: 'ready', ready: true });
    h.send(b, { v: PROTOCOL_VERSION, type: 'ready', ready: true });
    h.send(a, { v: PROTOCOL_VERSION, type: 'start_game' });

    const startedA = a.ofType('game_started')[0]!;
    expect(startedA.view.rev).toBe(1);

    // Optional speed claims and draw turn
    h.send(a, { v: PROTOCOL_VERSION, type: 'mexe_started' });
    h.send(a, { v: PROTOCOL_VERSION, type: 'use_panic' });
    h.send(a, { v: PROTOCOL_VERSION, type: 'use_freeze' });
    const latestRev = a.ofType('state_sync').at(-1)?.view.rev ?? startedA.view.rev;
    h.send(a, { v: PROTOCOL_VERSION, type: 'draw_end_turn', rev: latestRev });
    expect(b.ofType('state_sync').at(-1)?.view.activeSeat).toBe(1);

    // Resync and reconnect eviction
    h.send(b, { v: PROTOCOL_VERSION, type: 'resync' });
    const bReplacement = h.connect('10.0.0.2').ws;
    h.send(bReplacement, { v: PROTOCOL_VERSION, type: 'reconnect', token: joinedB.token });
    expect(b.ofType('error').some((e) => e.code === 'invalid_token')).toBe(true);
    expect(bReplacement.ofType('state_sync').length).toBeGreaterThan(0);

    // Leave closes running match
    h.send(a, { v: PROTOCOL_VERSION, type: 'leave_room' });
    expect(bReplacement.ofType('error').some((e) => e.code === 'room_closed')).toBe(true);
  });

  it('forms casual matches via queue, supports queue reconnect/cancel/expiry, heartbeat, ticks and shutdown', () => {
    const h = makeHarness();
    const q1 = h.connect('10.0.0.1').ws;
    const q2 = h.connect('10.0.0.2').ws;

    h.send(q1, { v: PROTOCOL_VERSION, type: 'join_queue', name: 'P1', target: 2 });
    const qToken = q1.ofType('queue_state')[0]!.token!;
    expect(qToken).toBeTruthy();

    // Queue reconnect onto new socket before match forms
    const q1New = h.connect('10.0.0.1').ws;
    h.send(q1New, { v: PROTOCOL_VERSION, type: 'reconnect', token: qToken });
    expect(q1New.ofType('queue_state')[0]?.status).toBe('queued');

    // Second player forms match immediately
    h.send(q2, { v: PROTOCOL_VERSION, type: 'join_queue', name: 'P2', target: 2 });
    expect(q1New.ofType('game_started').length).toBe(1);
    expect(q2.ofType('game_started').length).toBe(1);

    // Casual gives 90s and no Last Breath. Seat 1 is the one that runs out, and both are told so.
    h.send(q1New, { type: 'draw_end_turn', rev: 1 });
    h.advance(89_999);
    h.app.tickTurns();
    for (const ws of [q1New, q2]) expect(ws.ofType('turn_timeout')).toEqual([]);
    h.advance(1);
    h.app.tickTurns();
    for (const ws of [q1New, q2]) expect(ws.ofType('turn_timeout').map((m) => m.seat)).toEqual([1]);

    // Queue expiry + sweep + heartbeat + metrics + shutdown
    const q3 = h.connect('10.0.0.3').ws;
    h.send(q3, { v: PROTOCOL_VERSION, type: 'join_queue', name: 'P3', target: 4 });
    h.advance(200_000);
    h.app.sweep();
    expect(q3.ofType('queue_state').at(-1)?.status).toBe('expired');

    // First heartbeat probes live sockets; q2 answers pong while q3 does not and is terminated
    h.app.heartbeat();
    expect(q3.pingCount).toBe(1);
    h.app.markAlive(q2);
    h.app.heartbeat();
    expect(q3.terminated).toBe(true);
    expect(q2.terminated).toBe(false);

    const metrics = h.app.renderAppMetrics({ heapUsed: 1024, rss: 2048 });
    expect(metrics).toContain('mexemexe_matches_formed_total 1');
    expect(metrics).toContain('mexemexe_games_started_total 1');

    h.app.shutdownConnections();
    expect(q2.ofType('error').some((e) => e.code === 'server_shutdown')).toBe(true);
  });

  it('OH-05: queue-then-drop spends the per-source room budget, and only that source pays', () => {
    const h = makeHarness({ maxRoomCreatesPerIp: 4 });
    const join = (ip: string) => {
      const { ws } = h.connect(ip);
      h.send(ws, { type: 'join_queue', name: 'P', target: 2 });
      return ws;
    };
    for (let i = 0; i < 4; i++) h.app.handleDisconnect(join('10.0.0.1'));
    const refused = join('10.0.0.1');
    expect(refused.ofType('error').at(-1)?.code).toBe('rate_limited');
    expect(refused.ofType('queue_state')).toEqual([]);
    // One budget, not one per door.
    h.send(refused, { type: 'create_room', name: 'P' });
    expect(refused.ofType('error').at(-1)?.code).toBe('room_create_limit');
    expect(join('10.0.0.2').ofType('queue_state')[0]?.status).toBe('queued');
    h.advance(60_001);
    expect(join('10.0.0.1').ofType('error')).toEqual([]);
  });

  it('tells the players who stay that someone left, and keeps their match open', () => {
    const h = makeHarness();
    const socks = [1, 2, 3].map((i) => h.connect(`10.0.0.${i}`).ws);
    for (const ws of socks) h.send(ws, { type: 'join_queue', name: 'P', target: 3 });
    h.send(socks[0]!, { type: 'leave_room' });
    h.app.tickTurns();
    for (const ws of socks.slice(1)) {
      const room = ws.ofType('room_state').at(-1)!;
      expect(room.locked).toBe(true);
      expect(room.party.activity.at(-1)).toMatchObject({ kind: 'left', seat: 0 });
      expect(ws.ofType('state_sync').at(-1)?.view.activeSeat).toBe(1);
      expect(ws.ofType('turn_timeout')).toEqual([]);
      expect(ws.ofType('error')).toEqual([]);
    }
  });

  it('OM-41: a group refused by a full server is matched by the sweep once a room frees up', () => {
    const h = makeHarness({ maxRooms: 1 });
    const host = h.connect('10.0.0.9').ws;
    h.send(host, { type: 'create_room', name: 'H' });
    const waiting = [1, 2].map((i) => h.connect(`10.0.0.${i}`).ws);
    for (const ws of waiting) h.send(ws, { type: 'join_queue', name: 'P', target: 2 });
    h.app.sweep();
    for (const ws of waiting) expect(ws.ofType('game_started')).toEqual([]);

    h.send(host, { type: 'leave_room' });
    h.app.sweep();
    for (const ws of waiting) expect(ws.ofType('game_started').length).toBe(1);
  });

  it('keeps every group a full server refused, not only the first', () => {
    const h = makeHarness({ maxRooms: 1 });
    const host = h.connect('10.0.0.9').ws;
    h.send(host, { type: 'create_room', name: 'H' });
    const waiting = [1, 2, 3, 4].map((i) => h.connect(`10.0.0.${i}`).ws);
    for (const ws of waiting) {
      h.advance(1); // distinct join times: who waited longest is what decides
      h.send(ws, { type: 'join_queue', name: 'P', target: 2 });
    }
    expect(h.app.healthSnapshot().queued).toBe(4);

    // One room frees up: the two who waited longest play, the other two are still searching...
    h.send(host, { type: 'leave_room' });
    h.app.sweep();
    expect(waiting.map((ws) => ws.ofType('game_started').length)).toEqual([1, 1, 0, 0]);
    // ...and are told when their search ends.
    h.advance(120_000);
    h.app.sweep();
    expect(waiting.slice(2).map((ws) => ws.ofType('queue_state').at(-1)?.status)).toEqual(['expired', 'expired']);
  });

  it('joining a friend’s room ends the search, so a later match cannot pull the player out', () => {
    const h = makeHarness();
    const [host, player, stranger] = [1, 2, 3].map((i) => h.connect(`10.0.0.${i}`).ws) as [FakeSocket, FakeSocket, FakeSocket];
    h.send(host, { type: 'create_room', name: 'H' });
    const { code } = host.ofType('room_joined')[0]!;
    h.send(player, { type: 'join_queue', name: 'P', target: 2 });
    h.send(player, { type: 'join_room', code, name: 'P' });
    h.send(stranger, { type: 'join_queue', name: 'S', target: 2 });

    expect(player.ofType('room_joined').map((m) => m.code)).toEqual([code]);
    expect(player.ofType('game_started')).toEqual([]);
    expect(stranger.ofType('queue_state').at(-1)?.status).toBe('queued');
  });

  it('a player matched while their socket is down is seated as absent, so the grace can run', () => {
    const h = makeHarness();
    const [gone, here] = [1, 2].map((i) => h.connect(`10.0.0.${i}`).ws) as [FakeSocket, FakeSocket];
    h.send(gone, { type: 'join_queue', name: 'P', target: 2 });
    h.app.handleDisconnect(gone);
    h.send(here, { type: 'join_queue', name: 'P', target: 2 });
    const { code } = here.ofType('room_joined')[0]!;
    expect(h.app.rooms.getPlayers(code)!.map((p) => p.connected)).toEqual([false, true]);
  });

  it('game_over tells both players which move won', () => {
    const { seed, triple } = seedWithTriple();
    const h = makeHarness({ testSeed: seed });
    const socks = [1, 2].map((i) => h.connect(`10.0.0.${i}`).ws);
    for (const ws of socks) h.send(ws, { type: 'join_queue', name: 'P', target: 2 });
    const { code } = socks[0]!.ofType('room_joined')[0]!;
    // Leave seat 0 holding exactly one playable meld; the rest of its hand goes back to the pile.
    const state = h.app.rooms.getRoom(code)!.state!;
    const cardIds = triple.map((c) => c.id);
    const [first, ...others] = state.players;
    h.app.rooms.setStateForTest(code, {
      ...state,
      players: [{ ...first!, hand: triple }, ...others],
      drawPile: [...state.drawPile, ...first!.hand.filter((c) => !cardIds.includes(c.id))],
    });

    h.send(socks[0]!, { type: 'submit_turn', rev: 1, melds: [{ id: 'm1', cardIds }] });

    for (const ws of socks) {
      expect(ws.ofType('game_over')).toHaveLength(1);
      expect(ws.ofType('game_over')[0]).toMatchObject({ stalemate: false, winningMove: { seat: 0, cardsPlayed: 3 } });
    }
  });

  it('the sweep forgets a source once its room-creation window is over', () => {
    const h = makeHarness();
    h.send(h.connect('10.0.0.77').ws, { type: 'create_room', name: 'H' });
    // The budget map is private and an expired entry behaves like none, so a leak shows only here.
    const forget = vi.spyOn(Map.prototype, 'delete');
    try {
      h.advance(60_000);
      h.app.sweep();
      expect(forget).not.toHaveBeenCalledWith('10.0.0.77');
      h.advance(1);
      h.app.sweep();
      expect(forget).toHaveBeenCalledWith('10.0.0.77');
    } finally {
      forget.mockRestore();
    }
  });

  it('reports each capacity ratio against its own limit', () => {
    const h = makeHarness({ maxConnections: 4, maxRooms: 2 });
    h.send(h.connect().ws, { type: 'create_room', name: 'H' });
    const metrics = h.app.renderAppMetrics({ heapUsed: 1, rss: 1 });
    expect(metrics).toContain('\nmexemexe_connections_capacity_ratio 0.2500\n');
    expect(metrics).toContain('\nmexemexe_rooms_capacity_ratio 0.5000\n');
  });

  /** docs/specs/speed-modes-timing.md: a move counts iff it is processed within the budget. */
  describe('a move against the deadline, before the interval has ticked', () => {
    function match(settings: Record<string, unknown>) {
      const h = makeHarness();
      const [a, b] = [1, 2].map((i) => h.connect(`10.0.0.${i}`).ws) as [FakeSocket, FakeSocket];
      h.send(a, { type: 'create_room', name: 'A' });
      h.send(b, { type: 'join_room', code: a.ofType('room_joined')[0]!.code, name: 'B' });
      h.send(a, { type: 'set_room_settings', settings });
      for (const ws of [a, b]) h.send(ws, { type: 'ready', ready: true });
      h.send(a, { type: 'start_game' });
      expect(a.ofType('game_started')).toHaveLength(1);
      return { h, a, b };
    }

    it('counts on the last millisecond', () => {
      const { h, a } = match({ timerMode: 'fast' });
      h.advance(44_999);
      h.send(a, { type: 'draw_end_turn', rev: 1 });
      expect(a.ofType('proposal_rejected')).toEqual([]);
      expect(a.ofType('turn_timeout')).toEqual([]);
      expect(a.ofType('state_sync').at(-1)?.view).toMatchObject({ rev: 2, activeSeat: 1 });
    });

    it.each([
      ['draw_end_turn', { rev: 1 }],
      ['submit_turn', { rev: 1, melds: [] }],
      ['mexe_started', {}],
    ])('%s on the deadline is too late: the turn times out, once', (type, fields) => {
      const { h, a, b } = match({ timerMode: 'fast' });
      h.advance(45_000);
      h.send(a, { type, ...fields });
      h.app.tickTurns();
      for (const ws of [a, b]) {
        expect(ws.ofType('turn_timeout').map((m) => m.seat)).toEqual([0]);
        expect(ws.ofType('state_sync').at(-1)?.view).toMatchObject({ rev: 2, activeSeat: 1, turnMsLeft: 45_000 });
      }
    });

    it('a room that grants Last Breath takes the move inside the breath', () => {
      const { h, a } = match({ timerMode: 'blitz' });
      h.advance(7_400);
      h.send(a, { type: 'draw_end_turn', rev: 1 });
      expect(a.ofType('turn_timeout')).toEqual([]);
      expect(a.ofType('state_sync').at(-1)?.view).toMatchObject({ rev: 2, activeSeat: 1 });
    });

    it('a late move that closes the room gets the closing, not a second error', () => {
      const { h, a } = match({ timerMode: 'timeattack', lastBreathMs: 0 });
      h.advance(60_000);
      h.send(a, { type: 'draw_end_turn', rev: 1 });
      expect(a.ofType('error').map((e) => e.code)).toEqual(['room_closed']);
    });

    it('resolves only the room the move belongs to', () => {
      const { h, a } = match({ timerMode: 'fast' });
      const others = [3, 4].map((i) => h.connect(`10.0.0.${i}`).ws);
      for (const ws of others) h.send(ws, { type: 'join_queue', name: 'P', target: 2 });
      h.advance(90_000);
      h.send(a, { type: 'draw_end_turn', rev: 1 });
      for (const ws of others) expect(ws.ofType('turn_timeout')).toEqual([]);
    });
  });
});
