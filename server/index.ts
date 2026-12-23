/**
 * MEXEMEXE! online alpha WebSocket server. Plain Node + `ws`, run via `tsx`.
 * See docs/MULTIPLAYER.md for protocol and validation order.
 */
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createServer } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  DEFAULT_QUEUE_TARGET, DEFAULT_ROOM_SETTINGS, DEFAULT_ROOM_VISIBILITY, EMPTY_PARTY, MAX_ROOM_LISTINGS,
  parseClientMessage, PROTOCOL_VERSION, type ClientMessage, type QueueStatus, type ServerErrorCode,
  type ServerMessage,
} from '../src/net/protocol';
import { MatchQueue, type QueueEntry } from './matchmaking';
import { RoomManager } from './rooms';
import { config } from './config';
import { createLogger, errorFields } from './log';
import { counters, renderMetrics } from './metrics';
import {
  attachSocket as attach,
  clientIp,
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
  originAllowed,
  pruneCounters,
  reapDeadSockets,
  type Counter,
  newConnState,
  type ConnState,
} from './connections';

const log = createLogger(config.logLevel);

const SWEEP_INTERVAL_MS = 30_000;
/** Liveness probe. A half-open socket (lid closed, dead NAT entry) otherwise holds its seat
 * `connected` until TCP gives up, so the disconnect grace never starts. */
const HEARTBEAT_INTERVAL_MS = 15_000;
/** How often the server checks its own turn clocks and stalled matches. One second, because it
 * is now also the resolution of the turn timer: a coarser tick would let a turn run measurably
 * past its budget. The check itself is a per-room arithmetic comparison, not a per-room timer,
 * so nothing to leak when a room is deleted — the room's deadline goes with it. */
const TURN_TICK_MS = 1_000;
/** Largest inbound frame accepted. The biggest legal message is a submit_turn with the whole
 * deck as card ids; 16 KiB is far above that and far below anything that hurts (#2). */
const MAX_PAYLOAD_BYTES = 16 * 1024;
/** Hard-exit if graceful shutdown hasn't finished by this deadline (a stuck close handler
 * must never keep the process alive forever). */
const SHUTDOWN_TIMEOUT_MS = 5_000;

// Deterministic deal for verify:multiplayer only — never set in a real deployment
// (config.ts refuses to start with this set in production mode).
const testSeed = config.testSeed;
const rooms = new RoomManager({
  maxRooms: config.maxRooms,
  disconnectGraceMs: config.disconnectGraceMs,
  idleTimeoutMs: config.idleTimeoutMs,
  ...(testSeed === undefined ? {} : { genSeed: () => testSeed }),
});

const queue = new MatchQueue();
/** queue token -> the one socket currently speaking for that entry. The queue's equivalent of
 * `sockets`, and the reason a matched player whose socket went away is simply seated absent
 * rather than special-cased. */
const queueSockets = new Map<string, WebSocket>();

const connections = new Map<WebSocket, ConnState>();
const connectionsByIp = new Map<string, number>();
/** Per-source room-creation budget. Pruned by the sweep so it cannot outgrow live traffic. */
const roomCreatesByIp = new Map<string, Counter>();
const ROOM_CREATE_WINDOW_MS = 60_000;
// code -> seat -> socket, for broadcast/targeted send
const sockets = new Map<string, Map<number, WebSocket>>();

function send(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState !== ws.OPEN) return;
  try {
    ws.send(JSON.stringify(msg));
  } catch (err) {
    log.error('send_failed', errorFields(err, config.mode));
  }
}

/** `code` is the protocol's stable union — the client has copy for every member (src/net/errors.ts).
 * `message` is developer-facing detail for the trace/log and is never shown to a player. */
function sendError(ws: WebSocket, code: ServerErrorCode, message: string, reqId?: string): void {
  send(ws, { v: PROTOCOL_VERSION, type: 'error', code, message, ...(reqId === undefined ? {} : { reqId }) });
}

function attachSocket(code: string, seat: number, ws: WebSocket): void {
  attach(sockets, code, seat, ws);
}

function detachSocket(code: string, seat: number, ws: WebSocket): void {
  detach(sockets, code, seat, ws);
}

/** Notify every socket still attached to a dead/abandoned room, then drop them (S1/S2). */
function closeRoom(code: string, message: string): void {
  const msg: ServerMessage = { v: PROTOCOL_VERSION, type: 'error', code: 'room_closed', message };
  closeRoomSockets(sockets, connections, code, msg);
  // Room codes are shared secrets that let anyone join — log only their length (docs above).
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
  // Draw-pile exhaustion ends the game without anyone emptying their hand — that's the only
  // "stalemate" ending now that consecutiveDraws is gone (see rules.ts drawAndEndTurn).
  const stalemate = !room.state.players.some((p) => p.hand.length === 0);
  for (const [seat, ws] of bySeat) {
    const view = rooms.getView(code, seat);
    if (view) {
      send(ws, {
        v: PROTOCOL_VERSION,
        type: 'game_over',
        winnerId: room.state.winnerId,
        stalemate,
        view,
        // Public summary only (seat + card count) — see WinningMove in protocol.ts.
        winningMove: stalemate ? null : rooms.getWinningMove(code),
      });
    }
  }
}

/**
 * A finished match hands its room back to the lobby instead of destroying it (ONLINE-23/24), so
 * the same group can play again on the code they already shared. Sockets stay attached and get a
 * fresh `room_state` — an unlocked room with every seat back to not-ready, which is the "rematch
 * ready" step of the lifecycle. Nobody is dragged into a new deal: the host still has to start it.
 *
 * The room is not pinned forever: it is an ordinary idle room from here, so the normal sweep
 * reaps it once its seats are gone.
 */
function recycleFinishedRoom(code: string): void {
  counters.gamesFinishedTotal++;
  rooms.recycleForRematch(code);
  broadcastRoomState(code);
}

/** The one place a `room_state` frame is built, so the broadcast and the `resync` answer can
 * never disagree about what a lobby is told. Null for a room that no longer exists. */
function roomStateMsg(code: string): ServerMessage | null {
  const info = rooms.getRoomInfo(code);
  if (!info) return null;
  return {
    v: PROTOCOL_VERSION, type: 'room_state',
    players: info.players, settings: info.settings, hostSeat: rooms.getHostSeat(code),
    locked: info.locked, party: info.party, visibility: info.visibility,
  };
}

function broadcastRoomState(code: string): void {
  const bySeat = sockets.get(code);
  const msg = roomStateMsg(code);
  if (!bySeat || !msg) return;
  for (const ws of bySeat.values()) send(ws, msg);
}

/** The room_joined payload, built from the room manager rather than from the caller's own
 * snapshot — create, join and reconnect all need the same four fields plus the settings. */
function roomJoined(code: string, seat: number, token: string): ServerMessage {
  const info = rooms.getRoomInfo(code);
  return {
    v: PROTOCOL_VERSION, type: 'room_joined', code, seat, token,
    players: info?.players ?? [],
    settings: info?.settings ?? DEFAULT_ROOM_SETTINGS,
    hostSeat: rooms.getHostSeat(code),
    party: info?.party ?? EMPTY_PARTY,
    visibility: info?.visibility ?? DEFAULT_ROOM_VISIBILITY,
  };
}

/** The only shape queue state ever leaves the server in. Nothing about anyone else is
 * representable in it — no size, no position, no names (§3e). */
function queueState(status: QueueStatus, entry: QueueEntry | null, extra: { reqId?: string; players?: number } = {}): ServerMessage {
  return {
    v: PROTOCOL_VERSION, type: 'queue_state', status,
    target: entry?.target ?? DEFAULT_QUEUE_TARGET,
    ...(status === 'queued' && entry ? { token: entry.token } : {}),
    ...(extra.players === undefined ? {} : { players: extra.players }),
    ...(extra.reqId === undefined ? {} : { reqId: extra.reqId }),
  };
}

/** Forget a connection's queue membership without touching the entry itself — for a socket that
 * is going away or has just been superseded. */
function releaseQueueSocket(conn: ConnState, ws: WebSocket): void {
  if (conn.queueToken === null) return;
  if (queueSockets.get(conn.queueToken) === ws) queueSockets.delete(conn.queueToken);
  conn.queueToken = null;
}

/**
 * A session that has just taken a seat is no longer searching for one. `join_queue` already
 * refuses a seated connection; this is the same rule from the other side, for the connection
 * that was queued first and then created or joined a room by code. Without it the entry stays
 * matchable, and the next group forms *around this session* — moving its socket to the
 * matchmade room while the room it just took a seat in keeps that seat marked `connected` with
 * nothing attached. That room is then invisible to the sweep, the idle backstop and the stalled-
 * turn check, so anyone else in it is stranded on it for the life of the process.
 *
 * Dropping the search (rather than refusing the join) is one precedence everywhere, `reconnect`
 * included: what this session actually holds wins over what it was hoping for. Safe to do
 * in the same synchronous handler as the seating, since nothing can run between them.
 */
function leaveQueueForSeat(ws: WebSocket, conn: ConnState): void {
  if (conn.queueToken === null) return;
  if (queue.cancel(conn.queueToken)) counters.queueCancelsTotal++;
  releaseQueueSocket(conn, ws);
  // The searching UI has to close on the server's word, not on the client's guess.
  send(ws, queueState('idle', null));
}

/**
 * Form and hand off every match that can be formed right now. Synchronous end to end, which is
 * what makes it atomic in this process: an entry is removed from the queue by `takeGroups`, and
 * by the time anything else can run it is either seated in a room or back in the queue.
 *
 * A player whose socket vanished between joining the queue and being matched is still seated —
 * marked absent, so the room's ordinary reconnect grace and missed-turn policy decide what
 * happens to them. That is deliberately the same policy a mid-match drop gets; matchmaking does
 * not get a second abandonment system.
 */
function attemptMatches(): void {
  for (const group of queue.takeGroups()) {
    const created = rooms.createMatchRoom(group.map((e) => ({ name: e.name, token: e.token })));
    if (!created.ok) {
      // The server is out of room capacity. Put the group back exactly where it was, tell them
      // they are still searching, and stop trying this pass — the next join or sweep retries.
      queue.restore(group);
      counters.matchAllocFailuresTotal++;
      log.info('match_alloc_failed', { size: group.length });
      for (const entry of group) {
        const sock = queueSockets.get(entry.token);
        if (sock) send(sock, queueState('queued', entry));
      }
      break;
    }
    counters.matchesFormedTotal++;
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
      moveSocket(sockets, state ?? newConnState(Date.now()), created.code, seat, sock);
      // MATCH FOUND first, then the room itself: the client shows one readable transition while
      // the authoritative room and view land behind it.
      send(sock, queueState('matched', entry, { players: group.length }));
      send(sock, roomJoined(created.code, seat, entry.token));
      const view = rooms.getView(created.code, seat);
      if (view) send(sock, { v: PROTOCOL_VERSION, type: 'game_started', view });
    });
  }
}

function handleMessage(ws: WebSocket, conn: ConnState, msg: ClientMessage): void {
  switch (msg.type) {
    case 'create_room': {
      if (conn.code !== null) {
        sendError(ws, 'already_in_room', 'leave current room before creating another', msg.reqId);
        return;
      }
      if (hitRoomCreateLimit(roomCreatesByIp, conn.ip, Date.now(), config.maxRoomCreatesPerIp)) {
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
      counters.roomsCreatedTotal++;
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
        // Only nonexistent codes count toward the guess limit — a full or started room is a
        // real code shared by a real host, not a probe.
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
        // A game that lost a player never advances again — end it for the survivor
        // rather than leaving them on a dead board (S2).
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
      // Authoritative broadcast even on a no-op re-send: the room's own answer is the only thing
      // any client is allowed to render this from.
      broadcastRoomState(conn.code);
      return;
    }
    case 'list_rooms': {
      // Discovery is the cheapest message to loop and the only one that touches every room, so
      // it gets its own budget. Over the limit the request is refused, not answered — building
      // the answer is the cost being defended against.
      if (hitListLimit(conn, Date.now())) {
        log.debug('list_limit', {});
        sendError(ws, 'rate_limited', 'too many room list requests', msg.reqId);
        return;
      }
      send(ws, {
        v: PROTOCOL_VERSION, type: 'room_list', reqId: msg.reqId,
        rooms: rooms.listRooms(MAX_ROOM_LISTINGS),
      });
      return;
    }
    case 'join_queue': {
      // Budget first, so a refusal a client keeps re-sending is bounded like any other.
      if (hitQueueLimit(conn, Date.now())) {
        log.debug('queue_limit', {});
        sendError(ws, 'rate_limited', 'too many matchmaking requests', msg.reqId);
        return;
      }
      // A seated player is already committed to a table. Queueing from one would put the same
      // person in two matches, so it is refused and the existing room stays theirs (§3e).
      if (conn.code !== null) {
        sendError(ws, 'already_in_match', 'already seated in a room', msg.reqId);
        return;
      }
      // Idempotent: a session that is already queued is told what it is already doing rather
      // than given a second entry to be matched twice from.
      if (conn.queueToken !== null) {
        const existing = queue.get(conn.queueToken);
        if (existing) {
          send(ws, queueState('queued', existing, { reqId: msg.reqId }));
          return;
        }
        releaseQueueSocket(conn, ws);
      }
      const entry = queue.join(msg.name, msg.target, Date.now());
      if (!entry) {
        sendError(ws, 'queue_busy', 'matchmaking is at capacity', msg.reqId);
        return;
      }
      conn.queueToken = entry.token;
      queueSockets.set(entry.token, ws);
      counters.queueJoinsTotal++;
      send(ws, queueState('queued', entry, { reqId: msg.reqId }));
      // Event-driven: the only moment a new group can become formable is a join.
      attemptMatches();
      return;
    }
    case 'cancel_queue': {
      if (hitQueueLimit(conn, Date.now())) {
        log.debug('queue_limit', {});
        sendError(ws, 'rate_limited', 'too many matchmaking requests', msg.reqId);
        return;
      }
      // The cancel/match race, resolved one way for good: an assignment that is already
      // committed wins, and the player is told they are in a match instead of being half-removed
      // from a room that already holds their seat.
      if (conn.code !== null) {
        send(ws, queueState('matched', null, { reqId: msg.reqId }));
        return;
      }
      if (conn.queueToken !== null && queue.cancel(conn.queueToken)) counters.queueCancelsTotal++;
      releaseQueueSocket(conn, ws);
      send(ws, queueState('idle', null, { reqId: msg.reqId }));
      return;
    }
    case 'mexe_started': {
      if (conn.code === null || conn.seat === null) {
        sendError(ws, 'no_room', 'not in a room', msg.reqId);
        return;
      }
      // No reply on refusal: a repeat claim, or one from a seat that is not on the clock, is an
      // ordinary no-op, not an error the player should see. The next state_sync carries the
      // authoritative time left either way.
      if (rooms.claimMexeBonus(conn.code, conn.seat).ok) broadcastStateSync(conn.code);
      return;
    }
    case 'use_panic': {
      if (conn.code === null || conn.seat === null) {
        sendError(ws, 'no_room', 'not in a room', msg.reqId);
        return;
      }
      // Same policy as the Mexe bonus: a refused press is an ordinary no-op, and the next sync
      // carries the authoritative time left either way.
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
      counters.gamesStartedTotal++;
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
        // Not a seat — but the same token is what a queue entry is keyed by, so a reload, a
        // dropped socket or a resumed phone lands back on the search it left rather than on an
        // error. A committed match is found by the branch above, never here, which is why a
        // matched player can never be put back in the queue.
        const entry = queue.get(msg.token);
        if (entry) {
          // Same rule as `join_queue`: a seated player is committed, and matching them from here
          // would leave the old seat marked connected with nothing attached to it.
          if (conn.code !== null) {
            sendError(ws, 'already_in_match', 'already seated in a room', msg.reqId);
            return;
          }
          if (conn.queueToken !== msg.token) leaveQueueForSeat(ws, conn);
          const previous = queueSockets.get(msg.token);
          // Exactly one connection may speak for an entry (S4's rule, for the queue): whatever
          // socket held it loses it here, so a stale transport cannot cancel or re-claim it.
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
      // Seated: whatever this socket was searching for, the room it already holds wins.
      leaveQueueForSeat(ws, conn);
      counters.reconnectsTotal++;
      // The seat this socket held before the hop, if any. `moveSocket` below detaches the socket
      // from it, but only the room manager can mark the seat absent — without this the old seat
      // stays `connected` with nothing attached, which makes its room invisible to
      // advanceStalledTurns (active seat looks present), to the sweep (`anyConnected`) and to the
      // idle backstop, i.e. stuck forever with its remaining players stranded.
      const held =
        conn.code !== null && conn.seat !== null && (conn.code !== result.code || conn.seat !== result.seat)
          ? { code: conn.code, seat: conn.seat }
          : null;
      // Exactly one connection may ever act for a seat: evict whatever socket previously
      // held it before attaching this one (S4).
      //
      // Tell it why first. An evicted socket sees an ordinary close, and its client's bounded
      // reconnect loop still holds the same token — so without this the two tabs take the seat
      // off each other in turn, flapping the seat between connected and disconnected for the
      // whole room. `invalid_token` is exactly what happened from that socket's side (the token
      // no longer speaks for the seat there) and is one of the two codes the client treats as
      // definitive, so it drops the token and stops retrying instead.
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
      // Always re-establish room context first (code/seat/players), then — if a match is already
      // running — the current view. A client that reconnected from a fresh page load has neither,
      // and needs both to resume instead of stranding itself in the lobby.
      send(ws, roomJoined(result.code, result.seat, msg.token));
      if (result.view) {
        send(ws, { v: PROTOCOL_VERSION, type: 'state_sync', view: result.view });
      }
      const bySeat = sockets.get(result.code);
      for (const [seat, sock] of bySeat ?? []) {
        if (seat !== result.seat) send(sock, { v: PROTOCOL_VERSION, type: 'player_reconnected', seat: result.seat });
      }
      // A lobby renders presence from `room_state`, not from player_reconnected — without this
      // the other seats keep showing a stale "(disconnected)" marker for a seat that is back.
      broadcastRoomState(result.code);
      return;
    }
    case 'resync': {
      // Recovery is one-way: the server re-sends what it already holds and never reads any
      // client state. A lobby seat gets the room list, an in-match seat the full view.
      if (conn.code === null || conn.seat === null) {
        // A queued connection has authoritative state too, and a resumed phone asks for it on
        // exactly this path. Answering "not in a room" would throw a player who is searching
        // onto an error screen for doing nothing wrong.
        const entry = conn.queueToken === null ? null : queue.get(conn.queueToken);
        if (entry) {
          send(ws, queueState('queued', entry, { reqId: msg.reqId }));
          return;
        }
        sendError(ws, 'no_room', 'not in a room', msg.reqId);
        return;
      }
      // Over the snapshot allowance the request is dropped silently: a client that is asking
      // this often is looping, and an error frame would only give the loop something to answer.
      if (hitResyncLimit(conn, Date.now())) {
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
      // Silently dropped inside the cooldown: a reaction refused for going too fast is not a
      // failure the player needs an error screen for, and answering would itself be a channel.
      if (!rooms.claimReaction(conn.code, conn.seat, msg.reaction)) return;
      const seat = conn.seat;
      for (const sock of sockets.get(conn.code)?.values() ?? []) {
        send(sock, { v: PROTOCOL_VERSION, type: 'player_reaction', seat, reaction: msg.reaction });
      }
      // The reaction also went into the room's public feed, and `room_state` is the only carrier
      // for that. Cheap by construction: the per-seat cooldown caps this at one small broadcast
      // per seat per REACTION_COOLDOWN_MS, which is why no extra budget is needed here.
      broadcastRoomState(conn.code);
      return;
    }
    case 'ping':
      send(ws, { v: PROTOCOL_VERSION, type: 'pong' });
      return;
  }
}

const startedAt = Date.now();

/**
 * Metrics are aggregate and carry no identifiers, but they do reveal load, so the endpoint is
 * not open to the internet by default: in production it exists only when `MEXE_METRICS_TOKEN`
 * is set, and then only for a caller presenting it. Development stays open so `curl /metrics`
 * works with no setup. A refusal is a 404, not a 401 — an unauthenticated caller learns nothing
 * about whether the endpoint is there at all.
 */
function metricsAllowed(req: IncomingMessage): boolean {
  const token = config.metricsToken;
  if (token === undefined) return config.mode !== 'production';
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const got = Buffer.from(header);
  // timingSafeEqual throws on a length mismatch, and the length itself is not a secret.
  return got.length === expected.length && timingSafeEqual(got, expected);
}

const server = createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        rooms: rooms.roomCount(),
        connections: connections.size,
        queued: queue.size(),
        protocol: PROTOCOL_VERSION,
      }),
    );
    return;
  }
  if (req.url === '/metrics') {
    if (!metricsAllowed(req)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const mem = process.memoryUsage();
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
    res.end(
      renderMetrics({
        connections: connections.size,
        rooms: rooms.roomCount(),
        queued: queue.size(),
        maxConnections: config.maxConnections,
        maxRooms: config.maxRooms,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        heapUsedBytes: mem.heapUsed,
        residentBytes: mem.rss,
      }),
    );
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({
  server,
  maxPayload: MAX_PAYLOAD_BYTES,
  // Refused before the upgrade completes, so a rejected page never gets an open socket at all.
  // No-op unless MEXE_ALLOWED_ORIGINS is configured — see originAllowed in connections.ts.
  verifyClient: ({ origin }: { origin: string | undefined }) => {
    if (originAllowed(origin, config.allowedOrigins)) return true;
    counters.connectionsRejectedOrigin++;
    log.info('connection_rejected', { reason: 'origin' });
    return false;
  },
});

/** Sockets that answered the last heartbeat probe. A socket missing from this set when the next
 * probe fires is terminated rather than left holding its seat. */
const alive = new Set<WebSocket>();

wss.on('connection', (ws: WebSocket, req) => {
  // First, before any path can return: a refused socket still parses frames until its close
  // completes, and a malformed one raises 'error' — which, unheard, would end the process.
  ws.on('error', (err) => {
    counters.socketErrorsTotal++;
    log.error('socket_error', errorFields(err, config.mode));
  });
  // Behind a configured number of trusted proxies the peer address is the proxy's, and every
  // per-source budget would collapse onto it; with none configured X-Forwarded-For is ignored.
  const xff = req.headers['x-forwarded-for'];
  const ip = clientIp(req.socket.remoteAddress, Array.isArray(xff) ? xff.join(',') : xff, config.trustedProxyHops);
  // The address is resolved the same way every other per-source decision resolves it, so a
  // ban behind a proxy names the client and not the proxy (MEXE_TRUSTED_PROXY_HOPS).
  if (config.bannedIps.includes(ip)) {
    counters.connectionsRejectedBanned++;
    log.info('connection_rejected', { reason: 'banned' });
    ws.close(1008, 'banned');
    return;
  }
  const ipCount = connectionsByIp.get(ip) ?? 0;
  if (connections.size >= config.maxConnections || ipCount >= config.maxConnectionsPerIp) {
    const reason = connections.size >= config.maxConnections ? 'global_cap' : 'ip_cap';
    if (reason === 'global_cap') counters.connectionsRejectedGlobalCap++;
    else counters.connectionsRejectedIpCap++;
    log.info('connection_rejected', { reason });
    ws.close(1013, 'capacity');
    return;
  }
  counters.connectionsTotal++;
  const conn: ConnState = newConnState(Date.now(), ip);
  connections.set(ws, conn);
  connectionsByIp.set(ip, ipCount + 1);
  alive.add(ws);
  ws.on('pong', () => alive.add(ws));

  ws.on('message', (data) => {
    // Frames already in flight when this server closed the socket (flood, code guessing) are not
    // served: the close is the refusal, not a hint.
    if (ws.readyState !== ws.OPEN) return;
    try {
      // Crude flood guard (S5): a looping/hostile client gets disconnected rather than
      // allowed to exhaust the process. Not a real rate limiter.
      if (hitFlood(conn, Date.now())) {
        sendError(ws, 'rate_limited', 'too many messages, closing connection');
        // 1008 (policy violation), matching the failed-join close — a plain close() is
        // indistinguishable from a network drop on the client side.
        ws.close(1008, 'rate limited');
        return;
      }
      const raw = typeof data === 'string' ? data : data.toString('utf8');
      const parsed = parseClientMessage(raw);
      if ('error' in parsed) {
        sendError(ws, parsed.code ?? 'bad_message', parsed.error);
        return;
      }
      handleMessage(ws, conn, parsed);
    } catch (err) {
      // A handler must never crash the process on malformed/hostile input.
      counters.messageHandlerErrorsTotal++;
      log.error('message_handler_error', errorFields(err, config.mode));
      sendError(ws, 'internal_error', 'internal error');
    }
  });

  ws.on('close', () => {
    counters.disconnectsTotal++;
    // The entry itself survives a dropped transport for the rest of its queue lifetime: a phone
    // that lost Wi-Fi for ten seconds should come back to the same search, not to a lost place
    // and a duplicate join. Only this socket's authority over it goes.
    releaseQueueSocket(conn, ws);
    if (conn.code !== null && conn.seat !== null) {
      detachSocket(conn.code, conn.seat, ws);
      rooms.disconnect(conn.code, conn.seat);
      const bySeat = sockets.get(conn.code);
      for (const sock of bySeat?.values() ?? []) {
        send(sock, { v: PROTOCOL_VERSION, type: 'player_disconnected', seat: conn.seat });
      }
      // Same reason as the reconnect path: keep lobby presence in step with the seat's state.
      broadcastRoomState(conn.code);
    }
    connections.delete(ws);
    const remaining = (connectionsByIp.get(ip) ?? 1) - 1;
    if (remaining > 0) connectionsByIp.set(ip, remaining);
    else connectionsByIp.delete(ip);
    alive.delete(ws);
  });
});

const sweepTimer = setInterval(() => {
  // Reaped rooms must not leave their sockets stuck forever on a dead code (S1).
  for (const code of rooms.sweep()) closeRoom(code, 'room closed: timed out');
  for (const code of rooms.vacateAbsentSeats()) broadcastRoomState(code);
  for (const entry of queue.expire(Date.now())) {
    counters.queueTimeoutsTotal++;
    const sock = queueSockets.get(entry.token);
    queueSockets.delete(entry.token);
    const state = sock ? connections.get(sock) : undefined;
    if (state) state.queueToken = null;
    if (sock) send(sock, queueState('expired', entry));
  }
  pruneCounters(roomCreatesByIp, Date.now(), ROOM_CREATE_WINDOW_MS);
}, SWEEP_INTERVAL_MS).unref();

const heartbeatTimer = setInterval(() => {
  const { dead, probe } = reapDeadSockets(connections.keys(), alive);
  // Missed a full probe interval: drop it now so `close` runs the normal disconnect path and the
  // seat's grace timer actually starts.
  for (const ws of dead) ws.terminate();
  for (const ws of probe) {
    try {
      ws.ping();
    } catch {
      // socket already closing — the close handler will clean up
    }
  }
}, HEARTBEAT_INTERVAL_MS).unref();

const turnTickTimer = setInterval(() => {
  for (const { code, gameOver, crashed, error, closed, timedOut, breath } of rooms.advanceStalledTurns()) {
    if (crashed) {
      // Crash policy: the manager already dropped the corrupt room — log why (an invariant this
      // process broke, not client input) and tell its sockets.
      log.error('room_crashed', errorFields(error, config.mode));
      closeRoom(code, 'internal error, match ended');
      continue;
    }
    // Order matters: the state sync goes first because a client clears its connection notice
    // when it applies one, so a notice sent before it would be wiped by the very update it
    // explains. Closing the room comes last, after its survivors have both.
    if (!closed) broadcastStateSync(code);
    if (breath !== undefined) {
      // Nothing else happened: the turn is still that seat's, with a little more clock on it. The
      // sync above is the whole message, so the round ends here.
      continue;
    }
    if (timedOut !== undefined) {
      for (const sock of sockets.get(code)?.values() ?? []) {
        send(sock, { v: PROTOCOL_VERSION, type: 'turn_timeout', seat: timedOut });
      }
    }
    if (closed) {
      // Missed-turn limit: the manager already dropped the room, so there is no state left to
      // sync — the notice above is what tells the survivors why the match ended.
      closeRoom(code, 'a player missed too many turns, match ended');
      continue;
    }
    if (gameOver) {
      broadcastGameOver(code);
      recycleFinishedRoom(code);
    }
  }
}, TURN_TICK_MS).unref();

process.on('uncaughtException', (err) => {
  log.error('uncaught_exception', errorFields(err, config.mode));
  // Every inbound message is already wrapped in its own try/catch, so reaching here means the
  // process state is unknown, not that a client sent something hostile. Serving rooms from a
  // half-applied state is worse than dropping them: exit and let the supervisor restart
  // (docker-compose uses `restart: unless-stopped`). See docs/OPERATIONS.md.
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  log.error('unhandled_rejection', errorFields(err, config.mode));
});

let shuttingDown = false;

/** Stop accepting new work and tear everything down cleanly on SIGTERM/SIGINT. Idempotent —
 * a second signal during shutdown is a no-op — and hard-exits if something hangs past the
 * timeout rather than leaving the process stuck. */
function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutdown_start', { signal });

  const hardExit = setTimeout(() => {
    log.error('shutdown_timeout');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  hardExit.unref();

  clearInterval(sweepTimer);
  clearInterval(heartbeatTimer);
  clearInterval(turnTickTimer);

  const shutdownMsg: ServerMessage = { v: PROTOCOL_VERSION, type: 'error', code: 'server_shutdown', message: 'server shutting down' };
  for (const ws of connections.keys()) {
    send(ws, shutdownMsg);
    ws.close();
  }

  wss.close(() => {
    // Drop idle keep-alive sockets (e.g. a reverse proxy or health prober) instead of waiting
    // for them to close on their own — otherwise server.close() can hang the full
    // SHUTDOWN_TIMEOUT_MS and hard-exit even on an otherwise clean shutdown. Node >=18.2.
    server.closeAllConnections();
    server.close(() => {
      clearTimeout(hardExit);
      log.info('shutdown_complete');
      process.exit(0);
    });
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// A port that is already taken (a stale server, a local proxy, a second test worker) is a
// startup failure, not an unhandled event: say which port and exit non-zero, so a supervisor —
// or the e2e harness — reports "could not bind" instead of a stack trace, or worse, nothing.
//
// Both emitters, and `wss` first: `ws` forwards the HTTP server's 'error' to the WebSocketServer,
// and an EventEmitter with no 'error' listener *throws*. With only the `server` handler below,
// that forward reached an empty wss and the process died as an uncaught exception before this
// ever ran — which is precisely the unreadable failure this exists to remove.
const listenFailed = (err: NodeJS.ErrnoException): never => {
  // `errno`, not `code`: the logger redacts every key containing "code" (room codes are shared
  // secrets), and an operator reading this line needs to see EADDRINUSE. The message itself stays
  // out — free-form error text is redacted by policy, and the errno is the actionable half.
  log.error('server_listen_failed', { port: config.port, host: config.host, errno: err.code ?? 'UNKNOWN' });
  process.exit(1);
};
wss.on('error', listenFailed);
server.on('error', listenFailed);

/**
 * Which build is serving. After a deploy or a rollback the operator's first question is exactly
 * this, and an image tag is what they *asked* for, not what is running. Startup log only: the
 * open `/health` endpoint deliberately keeps saying nothing a stranger can fingerprint the
 * deployment with (docs/OBSERVABILITY_PRIVACY.md).
 */
function buildVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

server.listen(config.port, config.host, () => {
  log.info('server_listening', {
    port: config.port,
    host: config.host,
    mode: config.mode,
    build: buildVersion(),
    protocol: PROTOCOL_VERSION,
    maxRooms: config.maxRooms,
  });
});
