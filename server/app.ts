/**
 * Constructible server protocol dispatcher, broadcaster, rate-limit coordinator and tick runner
 * (ARCH-013). Separated from `server/index.ts` so every admission, dispatch, matchmaking,
 * reconnect and timer transition can be constructed and unit-tested in isolation with fake sockets
 * and an injected clock, leaving `server/index.ts` as a thin HTTP/WebSocket/signal composition root.
 */
import {
  DEFAULT_QUEUE_TARGET,
  DEFAULT_ROOM_SETTINGS,
  DEFAULT_ROOM_VISIBILITY,
  EMPTY_PARTY,
  MAX_ROOM_LISTINGS,
  parseClientMessage,
  PROTOCOL_VERSION,
  type ClientMessage,
  type QueueStatus,
  type ServerErrorCode,
  type ServerMessage,
} from '../src/net/protocol';
import type { Config } from './config';
import {
  attachSocket as attach,
  closeRoomSockets,
  detachSocket as detach,
  evictSeat,
  hitFlood,
  hitJoinLimit,
  hitListLimit,
  hitQueueLimit,
  hitResyncLimit,
  hitRoomCreateLimit,
  moveSocket,
  newConnState,
  originAllowed,
  pruneCounters,
  reapDeadSockets,
  SOCK_OPEN,
  type ConnState,
  type Counter,
  type Sock,
} from './connections';
import { errorFields, type createLogger } from './log';
import type { Replay } from '../src/game-state/replay';
import { RulesError } from '../src/rules/types';
import { MatchQueue, type QueueEntry } from './matchmaking';
import { counters as defaultCounters, renderMetrics, type Counters } from './metrics';
import { RoomManager } from './rooms';

export type Logger = ReturnType<typeof createLogger>;

const ROOM_CREATE_WINDOW_MS = 60_000;
const MAX_CRASH_REPLAYS = 8;
/** Everything a seat can send that spends or extends the running turn. */
const TURN_ACTIONS: ReadonlySet<ClientMessage['type']> = new Set([
  'submit_turn', 'draw_end_turn', 'mexe_started', 'use_panic', 'use_freeze',
]);

export interface ServerAppOptions {
  readonly config: Config;
  readonly log: Logger;
  readonly counters?: Counters;
  readonly rooms?: RoomManager;
  readonly queue?: MatchQueue;
  readonly now?: () => number;
}

export function createServerApp<S extends Sock>(opts: ServerAppOptions) {
  const { config, log } = opts;
  const c = opts.counters ?? defaultCounters;
  const now = opts.now ?? Date.now;
  const startedAt = now();

  const rooms =
    opts.rooms ??
    new RoomManager({
      maxRooms: config.maxRooms,
      disconnectGraceMs: config.disconnectGraceMs,
      idleTimeoutMs: config.idleTimeoutMs,
      now,
      ...(config.testSeed === undefined ? {} : { genSeed: () => config.testSeed! }),
    });
  const queue = opts.queue ?? new MatchQueue();
  const queueSockets = new Map<string, S>();
  const connections = new Map<S, ConnState>();
  const connectionsByIp = new Map<string, number>();
  const roomCreatesByIp = new Map<string, Counter>();
  const sockets = new Map<string, Map<number, S>>();
  const alive = new Set<S>();
  const crashReplays: Replay[] = [];

  function rememberCrashReplay(replay: Replay | null | undefined): void {
    if (!replay) return;
    crashReplays.push(replay);
    if (crashReplays.length > MAX_CRASH_REPLAYS) {
      crashReplays.splice(0, crashReplays.length - MAX_CRASH_REPLAYS);
    }
  }

  function send(ws: S, msg: ServerMessage): void {
    if (ws.readyState !== SOCK_OPEN) return;
    try {
      ws.send(JSON.stringify(msg));
    } catch (err) {
      log.error('send_failed', errorFields(err, config.mode));
    }
  }

  function sendError(ws: S, code: ServerErrorCode, message: string, reqId?: string): void {
    send(ws, { v: PROTOCOL_VERSION, type: 'error', code, message, ...(reqId === undefined ? {} : { reqId }) });
  }

  function attachSocket(code: string, seat: number, ws: S): void {
    attach(sockets, code, seat, ws);
  }

  function detachSocket(code: string, seat: number, ws: S): void {
    detach(sockets, code, seat, ws);
  }

  function closeRoom(code: string, message: string): void {
    const msg: ServerMessage = { v: PROTOCOL_VERSION, type: 'error', code: 'room_closed', message };
    closeRoomSockets(sockets, connections, code, msg);
    log.debug('room_closed', { codeLength: code.length });
  }

  function broadcastStateSync(code: string): void {
    const bySeat = sockets.get(code);
    if (!bySeat) return;
    for (const [seat, ws] of bySeat) {
      const view = rooms.getView(code, seat);
      if (view) send(ws, { v: PROTOCOL_VERSION, type: 'state_sync', view });
    }
  }

  function broadcastGameOver(code: string): void {
    const bySeat = sockets.get(code);
    const room = rooms.getRoom(code);
    if (!bySeat || !room?.state) return;
    const stalemate = !room.state.players.some((p) => p.hand.length === 0);
    const stats = rooms.getMatchStats(code);
    for (const [seat, ws] of bySeat) {
      const view = rooms.getView(code, seat);
      if (view) {
        send(ws, {
          v: PROTOCOL_VERSION,
          type: 'game_over',
          winnerId: room.state.winnerId,
          stalemate,
          view,
          winningMove: stalemate ? null : rooms.getWinningMove(code),
          stats,
        });
      }
    }
  }

  function recycleFinishedRoom(code: string): void {
    c.gamesFinishedTotal++;
    rooms.recycleForRematch(code);
    broadcastRoomState(code);
  }

  function roomStateMsg(code: string): ServerMessage | null {
    const info = rooms.getRoomInfo(code);
    if (!info) return null;
    return {
      v: PROTOCOL_VERSION,
      type: 'room_state',
      players: info.players,
      settings: info.settings,
      hostSeat: rooms.getHostSeat(code),
      locked: info.locked,
      party: info.party,
      visibility: info.visibility,
    };
  }

  function broadcastRoomState(code: string): void {
    const bySeat = sockets.get(code);
    const msg = roomStateMsg(code);
    if (!bySeat || !msg) return;
    for (const ws of bySeat.values()) send(ws, msg);
  }

  function roomJoined(code: string, seat: number, token: string): ServerMessage {
    const info = rooms.getRoomInfo(code);
    return {
      v: PROTOCOL_VERSION,
      type: 'room_joined',
      code,
      seat,
      token,
      players: info?.players ?? [],
      settings: info?.settings ?? DEFAULT_ROOM_SETTINGS,
      hostSeat: rooms.getHostSeat(code),
      party: info?.party ?? EMPTY_PARTY,
      visibility: info?.visibility ?? DEFAULT_ROOM_VISIBILITY,
    };
  }

  function queueState(
    status: QueueStatus,
    entry: QueueEntry | null,
    extra: { reqId?: string; players?: number } = {},
  ): ServerMessage {
    return {
      v: PROTOCOL_VERSION,
      type: 'queue_state',
      status,
      target: entry?.target ?? DEFAULT_QUEUE_TARGET,
      ...(status === 'queued' && entry ? { token: entry.token } : {}),
      ...(extra.players === undefined ? {} : { players: extra.players }),
      ...(extra.reqId === undefined ? {} : { reqId: extra.reqId }),
    };
  }

  function releaseQueueSocket(conn: ConnState, ws: S): void {
    if (conn.queueToken === null) return;
    if (queueSockets.get(conn.queueToken) === ws) queueSockets.delete(conn.queueToken);
    conn.queueToken = null;
  }

  function leaveQueueForSeat(ws: S, conn: ConnState): void {
    if (conn.queueToken === null) return;
    if (queue.cancel(conn.queueToken)) c.queueCancelsTotal++;
    releaseQueueSocket(conn, ws);
    send(ws, queueState('idle', null));
  }

  function attemptMatches(): void {
    const groups = queue.takeGroups();
    for (const [i, group] of groups.entries()) {
      const created = rooms.createMatchRoom(group.map((e) => ({ name: e.name, token: e.token })));
      if (!created.ok) {
        // Every group left the queue above, so the ones not reached yet go back with this one.
        for (const refused of groups.slice(i)) queue.restore(refused);
        c.matchAllocFailuresTotal++;
        log.info('match_alloc_failed', { size: group.length });
        for (const entry of groups.slice(i).flat()) {
          const sock = queueSockets.get(entry.token);
          if (sock) send(sock, queueState('queued', entry));
        }
        break;
      }
      c.matchesFormedTotal++;
      c.gamesStartedTotal++;
      log.debug('match_formed', { size: group.length });
      group.forEach((entry, seat) => {
        const sock = queueSockets.get(entry.token);
        queueSockets.delete(entry.token);
        if (!sock) {
          rooms.disconnect(created.code, seat);
          return;
        }
        const state = connections.get(sock);
        if (state) state.queueToken = null;
        moveSocket(sockets, state ?? newConnState(now()), created.code, seat, sock);
        send(sock, queueState('matched', entry, { players: group.length }));
        send(sock, roomJoined(created.code, seat, entry.token));
        const view = rooms.getView(created.code, seat);
        if (view) send(sock, { v: PROTOCOL_VERSION, type: 'game_started', view });
      });
    }
  }

  /** Resolve every turn that is over, or only `only`'s: the interval and a late move share this path. */
  function tickTurns(only?: string): void {
    for (const { code, gameOver, crashed, error, closed, timedOut, breath } of rooms.advanceStalledTurns(only)) {
      if (crashed) {
        const crashReplay = rooms.takeCrashReplay(code);
        rememberCrashReplay(crashReplay);
        log.error('room_crashed', {
          ...errorFields(error, config.mode),
          replayActions: crashReplay?.actions.length ?? 0,
        });
        closeRoom(code, 'internal error, match ended');
        continue;
      }
      if (!closed) broadcastStateSync(code);
      if (breath !== undefined) continue;
      if (timedOut !== undefined) {
        for (const sock of sockets.get(code)?.values() ?? []) {
          send(sock, { v: PROTOCOL_VERSION, type: 'turn_timeout', seat: timedOut });
        }
      }
      if (closed) {
        closeRoom(code, 'a player missed too many turns, match ended');
        continue;
      }
      if (gameOver) {
        broadcastGameOver(code);
        recycleFinishedRoom(code);
      }
    }
  }

  function handleMessage(ws: S, conn: ConnState, msg: ClientMessage): void {
    // The deadline is the clock's, not the interval's: a turn that already ran out is resolved
    // before anything that arrived after it is looked at.
    if (conn.code !== null && TURN_ACTIONS.has(msg.type)) {
      tickTurns(conn.code);
      if (conn.code === null) return; // that expiry closed the room, and said so
    }
    switch (msg.type) {
      case 'create_room': {
        if (conn.code !== null) {
          sendError(ws, 'already_in_room', 'leave current room before creating another', msg.reqId);
          return;
        }
        if (hitRoomCreateLimit(roomCreatesByIp, conn.ip, now(), config.maxRoomCreatesPerIp)) {
          log.info('room_create_limit', {});
          sendError(ws, 'room_create_limit', 'too many rooms created from this source', msg.reqId);
          return;
        }
        const result = rooms.createRoom(msg.name);
        if (!result.ok) {
          sendError(ws, result.error, 'server has reached its room limit, try again later', msg.reqId);
          return;
        }
        const { code, seat, token } = result;
        leaveQueueForSeat(ws, conn);
        conn.code = code;
        conn.seat = seat;
        attachSocket(code, seat, ws);
        c.roomsCreatedTotal++;
        log.debug('room_created', { codeLength: code.length });
        send(ws, roomJoined(code, seat, token));
        return;
      }
      case 'join_room': {
        if (conn.code !== null) {
          sendError(ws, 'already_in_room', 'leave current room before joining another', msg.reqId);
          return;
        }
        const result = rooms.joinRoom(msg.code, msg.name);
        if (!result.ok) {
          sendError(ws, result.error, `cannot join room: ${result.error}`, msg.reqId);
          if (result.error === 'room_not_found' && hitJoinLimit(conn)) {
            log.info('join_limit_exceeded', {});
            ws.close(1008, 'too many failed joins');
          }
          return;
        }
        leaveQueueForSeat(ws, conn);
        conn.code = msg.code;
        conn.seat = result.seat;
        attachSocket(msg.code, result.seat, ws);
        send(ws, roomJoined(msg.code, result.seat, result.token));
        broadcastRoomState(msg.code);
        return;
      }
      case 'leave_room': {
        if (conn.code !== null && conn.seat !== null) {
          const code = conn.code;
          detachSocket(code, conn.seat, ws);
          const result = rooms.leaveRoom(code, conn.seat);
          if (result.roomClosed) closeRoom(code, 'opponent left, match ended');
          else broadcastRoomState(code);
        }
        conn.code = null;
        conn.seat = null;
        return;
      }
      case 'ready': {
        if (conn.code === null || conn.seat === null) {
          sendError(ws, 'no_room', 'not in a room', msg.reqId);
          return;
        }
        const result = rooms.setReady(conn.code, conn.seat, msg.ready);
        if (!result.ok) {
          sendError(ws, result.error, 'room not found', msg.reqId);
          return;
        }
        broadcastRoomState(conn.code);
        return;
      }
      case 'set_room_settings': {
        if (conn.code === null || conn.seat === null) {
          sendError(ws, 'no_room', 'not in a room', msg.reqId);
          return;
        }
        const result = rooms.setRoomSettings(conn.code, conn.seat, msg.settings);
        if (!result.ok) {
          sendError(ws, result.error, `cannot change room settings: ${result.error}`, msg.reqId);
          return;
        }
        broadcastRoomState(conn.code);
        return;
      }
      case 'set_room_visibility': {
        if (conn.code === null || conn.seat === null) {
          sendError(ws, 'no_room', 'not in a room', msg.reqId);
          return;
        }
        const result = rooms.setVisibility(conn.code, conn.seat, msg.visibility);
        if (!result.ok) {
          sendError(ws, result.error, `cannot change visibility: ${result.error}`, msg.reqId);
          return;
        }
        broadcastRoomState(conn.code);
        return;
      }
      case 'list_rooms': {
        if (hitListLimit(conn, now())) {
          log.debug('list_limit', {});
          sendError(ws, 'rate_limited', 'too many room list requests', msg.reqId);
          return;
        }
        send(ws, {
          v: PROTOCOL_VERSION,
          type: 'room_list',
          reqId: msg.reqId,
          rooms: rooms.listRooms(MAX_ROOM_LISTINGS),
        });
        return;
      }
      case 'join_queue': {
        if (hitQueueLimit(conn, now())) {
          log.debug('queue_limit', {});
          sendError(ws, 'rate_limited', 'too many matchmaking requests', msg.reqId);
          return;
        }
        if (conn.code !== null) {
          sendError(ws, 'already_in_match', 'already seated in a room', msg.reqId);
          return;
        }
        if (conn.queueToken !== null) {
          const existing = queue.get(conn.queueToken);
          if (existing) {
            send(ws, queueState('queued', existing, { reqId: msg.reqId }));
            return;
          }
          releaseQueueSocket(conn, ws);
        }
        // A formed group allocates a room, so searching spends the same per-source budget as
        // create_room; otherwise queue-then-drop parks the rooms that create-then-drop cannot.
        if (hitRoomCreateLimit(roomCreatesByIp, conn.ip, now(), config.maxRoomCreatesPerIp)) {
          log.info('room_create_limit', {});
          sendError(ws, 'rate_limited', 'too many matchmaking requests from this source', msg.reqId);
          return;
        }
        const entry = queue.join(msg.name, msg.target, now());
        if (!entry) {
          sendError(ws, 'queue_busy', 'matchmaking is at capacity', msg.reqId);
          return;
        }
        conn.queueToken = entry.token;
        queueSockets.set(entry.token, ws);
        c.queueJoinsTotal++;
        send(ws, queueState('queued', entry, { reqId: msg.reqId }));
        attemptMatches();
        return;
      }
      case 'cancel_queue': {
        if (hitQueueLimit(conn, now())) {
          log.debug('queue_limit', {});
          sendError(ws, 'rate_limited', 'too many matchmaking requests', msg.reqId);
          return;
        }
        if (conn.code !== null) {
          send(ws, queueState('matched', null, { reqId: msg.reqId }));
          return;
        }
        if (conn.queueToken !== null && queue.cancel(conn.queueToken)) c.queueCancelsTotal++;
        releaseQueueSocket(conn, ws);
        send(ws, queueState('idle', null, { reqId: msg.reqId }));
        return;
      }
      case 'mexe_started': {
        if (conn.code === null || conn.seat === null) {
          sendError(ws, 'no_room', 'not in a room', msg.reqId);
          return;
        }
        if (rooms.claimMexeBonus(conn.code, conn.seat).ok) broadcastStateSync(conn.code);
        return;
      }
      case 'use_panic': {
        if (conn.code === null || conn.seat === null) {
          sendError(ws, 'no_room', 'not in a room', msg.reqId);
          return;
        }
        if (rooms.usePanicButton(conn.code, conn.seat).ok) broadcastStateSync(conn.code);
        return;
      }
      case 'use_freeze': {
        if (conn.code === null || conn.seat === null) {
          sendError(ws, 'no_room', 'not in a room', msg.reqId);
          return;
        }
        if (rooms.useFreezeButton(conn.code, conn.seat).ok) broadcastStateSync(conn.code);
        return;
      }
      case 'start_game': {
        if (conn.code === null || conn.seat === null) {
          sendError(ws, 'no_room', 'not in a room', msg.reqId);
          return;
        }
        const result = rooms.startGame(conn.code, conn.seat);
        if (!result.ok) {
          sendError(ws, result.error, `cannot start room: ${result.error}`, msg.reqId);
          return;
        }
        c.gamesStartedTotal++;
        const bySeat = sockets.get(conn.code);
        if (bySeat) {
          for (const [seat, sock] of bySeat) {
            const view = rooms.getView(conn.code, seat);
            if (view) send(sock, { v: PROTOCOL_VERSION, type: 'game_started', view });
          }
        }
        return;
      }
      case 'submit_turn': {
        if (conn.code === null || conn.seat === null) {
          sendError(ws, 'no_room', 'not in a room', msg.reqId);
          return;
        }
        const code = conn.code;
        const result = rooms.submitTurn(code, conn.seat, msg.rev, msg.melds);
        if (!result.ok) {
          send(ws, { v: PROTOCOL_VERSION, type: 'proposal_rejected', reqId: msg.reqId, reasons: result.reasons });
          return;
        }
        broadcastStateSync(code);
        if (result.gameOver) {
          broadcastGameOver(code);
          recycleFinishedRoom(code);
        }
        return;
      }
      case 'draw_end_turn': {
        if (conn.code === null || conn.seat === null) {
          sendError(ws, 'no_room', 'not in a room', msg.reqId);
          return;
        }
        const code = conn.code;
        const result = rooms.drawEndTurn(code, conn.seat, msg.rev);
        if (!result.ok) {
          send(ws, { v: PROTOCOL_VERSION, type: 'proposal_rejected', reqId: msg.reqId, reasons: result.reasons });
          return;
        }
        broadcastStateSync(code);
        if (result.gameOver) {
          broadcastGameOver(code);
          recycleFinishedRoom(code);
        }
        return;
      }
      case 'reconnect': {
        const result = rooms.reconnect(msg.token);
        if (!result.ok) {
          const entry = queue.get(msg.token);
          if (entry) {
            if (conn.code !== null) {
              sendError(ws, 'already_in_match', 'already seated in a room', msg.reqId);
              return;
            }
            if (conn.queueToken !== msg.token) leaveQueueForSeat(ws, conn);
            const previous = queueSockets.get(msg.token);
            if (previous && previous !== ws) {
              const previousState = connections.get(previous);
              if (previousState) previousState.queueToken = null;
            }
            queueSockets.set(msg.token, ws);
            conn.queueToken = msg.token;
            send(ws, queueState('queued', entry, { reqId: msg.reqId }));
            return;
          }
          sendError(ws, result.error, 'invalid or expired token', msg.reqId);
          return;
        }
        leaveQueueForSeat(ws, conn);
        c.reconnectsTotal++;
        const held =
          conn.code !== null && conn.seat !== null && (conn.code !== result.code || conn.seat !== result.seat)
            ? { code: conn.code, seat: conn.seat }
            : null;
        const previous = sockets.get(result.code)?.get(result.seat);
        if (previous && previous !== ws) sendError(previous, 'invalid_token', 'seat taken over by a newer connection');
        evictSeat(sockets, connections, result.code, result.seat, ws);
        moveSocket(sockets, conn, result.code, result.seat, ws);
        if (held) {
          rooms.disconnect(held.code, held.seat);
          for (const sock of sockets.get(held.code)?.values() ?? []) {
            send(sock, { v: PROTOCOL_VERSION, type: 'player_disconnected', seat: held.seat });
          }
          broadcastRoomState(held.code);
        }
        send(ws, roomJoined(result.code, result.seat, msg.token));
        if (result.view) {
          send(ws, { v: PROTOCOL_VERSION, type: 'state_sync', view: result.view });
        }
        const bySeat = sockets.get(result.code);
        for (const [seat, sock] of bySeat ?? []) {
          if (seat !== result.seat) send(sock, { v: PROTOCOL_VERSION, type: 'player_reconnected', seat: result.seat });
        }
        broadcastRoomState(result.code);
        return;
      }
      case 'resync': {
        if (conn.code === null || conn.seat === null) {
          const entry = conn.queueToken === null ? null : queue.get(conn.queueToken);
          if (entry) {
            send(ws, queueState('queued', entry, { reqId: msg.reqId }));
            return;
          }
          sendError(ws, 'no_room', 'not in a room', msg.reqId);
          return;
        }
        if (hitResyncLimit(conn, now())) {
          log.debug('resync_limit', {});
          return;
        }
        const roomState = roomStateMsg(conn.code);
        if (roomState) send(ws, roomState);
        const view = rooms.getView(conn.code, conn.seat);
        if (view) send(ws, { v: PROTOCOL_VERSION, type: 'state_sync', view });
        return;
      }
      case 'reaction': {
        if (conn.code === null || conn.seat === null) {
          sendError(ws, 'no_room', 'not in a room', msg.reqId);
          return;
        }
        if (!rooms.claimReaction(conn.code, conn.seat, msg.reaction)) return;
        const seat = conn.seat;
        for (const sock of sockets.get(conn.code)?.values() ?? []) {
          send(sock, { v: PROTOCOL_VERSION, type: 'player_reaction', seat, reaction: msg.reaction });
        }
        broadcastRoomState(conn.code);
        return;
      }
      case 'ping':
        send(ws, { v: PROTOCOL_VERSION, type: 'pong' });
        return;
    }
  }

  return {
    rooms,
    queue,
    connections,

    verifyOrigin(origin: string | undefined): boolean {
      if (originAllowed(origin, config.allowedOrigins)) return true;
      c.connectionsRejectedOrigin++;
      log.info('connection_rejected', { reason: 'origin' });
      return false;
    },

    noteSocketError(err: unknown): void {
      c.socketErrorsTotal++;
      log.error('socket_error', errorFields(err, config.mode));
    },

    admitConnection(ws: S, ip: string): ConnState | null {
      if (config.bannedIps.includes(ip)) {
        c.connectionsRejectedBanned++;
        log.info('connection_rejected', { reason: 'banned' });
        ws.close(1008, 'banned');
        return null;
      }
      const ipCount = connectionsByIp.get(ip) ?? 0;
      if (connections.size >= config.maxConnections || ipCount >= config.maxConnectionsPerIp) {
        const reason = connections.size >= config.maxConnections ? 'global_cap' : 'ip_cap';
        if (reason === 'global_cap') c.connectionsRejectedGlobalCap++;
        else c.connectionsRejectedIpCap++;
        log.info('connection_rejected', { reason });
        ws.close(1013, 'capacity');
        return null;
      }
      c.connectionsTotal++;
      const conn = newConnState(now(), ip);
      connections.set(ws, conn);
      connectionsByIp.set(ip, ipCount + 1);
      alive.add(ws);
      return conn;
    },

    markAlive(ws: S): void {
      alive.add(ws);
    },

    handleRawMessage(ws: S, raw: string): void {
      if (ws.readyState !== SOCK_OPEN) return;
      const conn = connections.get(ws);
      if (!conn) return;
      try {
        if (hitFlood(conn, now())) {
          sendError(ws, 'rate_limited', 'too many messages, closing connection');
          ws.close(1008, 'rate limited');
          return;
        }
        const parsed = parseClientMessage(raw);
        if ('error' in parsed) {
          sendError(ws, parsed.code ?? 'bad_message', parsed.error);
          return;
        }
        handleMessage(ws, conn, parsed);
      } catch (err) {
        if (err instanceof RulesError && err.code === 'corruptState' && conn.code !== null) {
          const code = conn.code;
          const replay = rooms.crashRoom(code);
          rememberCrashReplay(replay);
          log.error('room_crashed', { ...errorFields(err, config.mode), replayActions: replay?.actions.length ?? 0 });
          closeRoom(code, 'internal error, match ended');
          return;
        }
        c.messageHandlerErrorsTotal++;
        log.error('message_handler_error', errorFields(err, config.mode));
        sendError(ws, 'internal_error', 'internal error');
      }
    },

    handleDisconnect(ws: S): void {
      const conn = connections.get(ws);
      if (!conn) return;
      c.disconnectsTotal++;
      releaseQueueSocket(conn, ws);
      if (conn.code !== null && conn.seat !== null) {
        detachSocket(conn.code, conn.seat, ws);
        rooms.disconnect(conn.code, conn.seat);
        const bySeat = sockets.get(conn.code);
        for (const sock of bySeat?.values() ?? []) {
          send(sock, { v: PROTOCOL_VERSION, type: 'player_disconnected', seat: conn.seat });
        }
        broadcastRoomState(conn.code);
      }
      connections.delete(ws);
      const remaining = (connectionsByIp.get(conn.ip) ?? 1) - 1;
      if (remaining > 0) connectionsByIp.set(conn.ip, remaining);
      else connectionsByIp.delete(conn.ip);
      alive.delete(ws);
    },

    sweep(): void {
      for (const code of rooms.sweep()) closeRoom(code, 'room closed: timed out');
      for (const code of rooms.vacateAbsentSeats()) broadcastRoomState(code);
      for (const entry of queue.expire(now())) {
        c.queueTimeoutsTotal++;
        const sock = queueSockets.get(entry.token);
        queueSockets.delete(entry.token);
        const state = sock ? connections.get(sock) : undefined;
        if (state) state.queueToken = null;
        if (sock) send(sock, queueState('expired', entry));
      }
      // A group refused by a full server went back to the queue; nothing but another join would
      // look at it again, however many rooms have closed since.
      attemptMatches();
      pruneCounters(roomCreatesByIp, now(), ROOM_CREATE_WINDOW_MS);
    },

    heartbeat(): void {
      const { dead, probe } = reapDeadSockets(connections.keys(), alive);
      for (const ws of dead) ws.terminate?.();
      for (const ws of probe) {
        try {
          ws.ping?.();
        } catch {
          // socket already closing — the close handler will clean up
        }
      }
    },

    tickTurns,

    shutdownConnections(): void {
      const shutdownMsg: ServerMessage = {
        v: PROTOCOL_VERSION,
        type: 'error',
        code: 'server_shutdown',
        message: 'server shutting down',
      };
      for (const ws of connections.keys()) {
        send(ws, shutdownMsg);
        ws.close();
      }
    },

    recentCrashReplays(): readonly Replay[] {
      return [...crashReplays];
    },

    healthSnapshot() {
      return {
        ok: true,
        uptimeSec: Math.floor((now() - startedAt) / 1000),
        rooms: rooms.roomCount(),
        connections: connections.size,
        queued: queue.size(),
        protocol: PROTOCOL_VERSION,
      };
    },

    renderAppMetrics(mem: { heapUsed: number; rss: number }): string {
      return renderMetrics(
        {
          connections: connections.size,
          rooms: rooms.roomCount(),
          queued: queue.size(),
          maxConnections: config.maxConnections,
          maxRooms: config.maxRooms,
          uptimeSec: Math.floor((now() - startedAt) / 1000),
          heapUsedBytes: mem.heapUsed,
          residentBytes: mem.rss,
        },
        c,
      );
    },
  };
}
