/**
 * Prometheus text-format metrics for `/metrics`. Aggregate counts only — there is deliberately
 * no per-room, per-player, per-socket or per-request series here, because one time series per
 * player *is* a tracking system however it is labelled. The only label used at all is a
 * `reason` drawn from a fixed four-value set, so cardinality is bounded by the code, not by
 * traffic. See docs/OBSERVABILITY_PRIVACY.md.
 */

export const counters = {
  connectionsTotal: 0,
  connectionsRejectedGlobalCap: 0,
  connectionsRejectedIpCap: 0,
  connectionsRejectedOrigin: 0,
  connectionsRejectedBanned: 0,
  disconnectsTotal: 0,
  reconnectsTotal: 0,
  roomsCreatedTotal: 0,
  gamesStartedTotal: 0,
  gamesFinishedTotal: 0,
  queueJoinsTotal: 0,
  queueCancelsTotal: 0,
  queueTimeoutsTotal: 0,
  matchesFormedTotal: 0,
  matchAllocFailuresTotal: 0,
  messageHandlerErrorsTotal: 0,
  socketErrorsTotal: 0,
};

export type Counters = typeof counters;

export function freshCounters(): Counters {
  return {
    connectionsTotal: 0,
    connectionsRejectedGlobalCap: 0,
    connectionsRejectedIpCap: 0,
    connectionsRejectedOrigin: 0,
    connectionsRejectedBanned: 0,
    disconnectsTotal: 0,
    reconnectsTotal: 0,
    roomsCreatedTotal: 0,
    gamesStartedTotal: 0,
    gamesFinishedTotal: 0,
    queueJoinsTotal: 0,
    queueCancelsTotal: 0,
    queueTimeoutsTotal: 0,
    matchesFormedTotal: 0,
    matchAllocFailuresTotal: 0,
    messageHandlerErrorsTotal: 0,
    socketErrorsTotal: 0,
  };
}

interface MetricsSnapshot {
  connections: number;
  rooms: number;
  /** Players waiting in the casual queue right now. A count, never a roster. */
  queued: number;
  maxConnections: number;
  maxRooms: number;
  uptimeSec: number;
  heapUsedBytes: number;
  residentBytes: number;
}

function metric(name: string, help: string, type: 'counter' | 'gauge', lines: string[]): string {
  return [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...lines].join('\n');
}

export function renderMetrics(s: MetricsSnapshot, c: Counters = counters): string {
  return (
    [
      metric('mexemexe_connections_current', 'WebSocket connections currently open.', 'gauge', [
        `mexemexe_connections_current ${s.connections}`,
      ]),
      metric('mexemexe_rooms_current', 'Rooms currently held in memory.', 'gauge', [`mexemexe_rooms_current ${s.rooms}`]),
      metric('mexemexe_connections_capacity_ratio', 'Open connections as a fraction of MEXE_MAX_CONNECTIONS.', 'gauge', [
        `mexemexe_connections_capacity_ratio ${(s.connections / s.maxConnections).toFixed(4)}`,
      ]),
      metric('mexemexe_rooms_capacity_ratio', 'Live rooms as a fraction of MEXE_MAX_ROOMS.', 'gauge', [
        `mexemexe_rooms_capacity_ratio ${(s.rooms / s.maxRooms).toFixed(4)}`,
      ]),
      metric('mexemexe_queue_current', 'Players waiting in the casual matchmaking queue.', 'gauge', [
        `mexemexe_queue_current ${s.queued}`,
      ]),
      metric('mexemexe_uptime_seconds', 'Seconds since this process started serving.', 'gauge', [
        `mexemexe_uptime_seconds ${s.uptimeSec}`,
      ]),
      metric('mexemexe_heap_used_bytes', 'V8 heap in use.', 'gauge', [`mexemexe_heap_used_bytes ${s.heapUsedBytes}`]),
      metric('mexemexe_resident_bytes', 'Process resident set size.', 'gauge', [`mexemexe_resident_bytes ${s.residentBytes}`]),
      metric('mexemexe_connections_total', 'WebSocket connections accepted since start.', 'counter', [
        `mexemexe_connections_total ${c.connectionsTotal}`,
      ]),
      metric('mexemexe_connections_rejected_total', 'Connections refused by an admission cap.', 'counter', [
        `mexemexe_connections_rejected_total{reason="global_cap"} ${c.connectionsRejectedGlobalCap}`,
        `mexemexe_connections_rejected_total{reason="ip_cap"} ${c.connectionsRejectedIpCap}`,
        `mexemexe_connections_rejected_total{reason="origin"} ${c.connectionsRejectedOrigin}`,
        `mexemexe_connections_rejected_total{reason="banned"} ${c.connectionsRejectedBanned}`,
      ]),
      metric('mexemexe_disconnects_total', 'WebSocket connections closed since start.', 'counter', [
        `mexemexe_disconnects_total ${c.disconnectsTotal}`,
      ]),
      metric('mexemexe_reconnects_total', 'Successful seat reconnects since start.', 'counter', [
        `mexemexe_reconnects_total ${c.reconnectsTotal}`,
      ]),
      metric('mexemexe_rooms_created_total', 'Rooms created since start.', 'counter', [
        `mexemexe_rooms_created_total ${c.roomsCreatedTotal}`,
      ]),
      metric('mexemexe_games_started_total', 'Matches started since start.', 'counter', [
        `mexemexe_games_started_total ${c.gamesStartedTotal}`,
      ]),
      metric('mexemexe_games_finished_total', 'Matches that reached game over since start.', 'counter', [
        `mexemexe_games_finished_total ${c.gamesFinishedTotal}`,
      ]),
      metric('mexemexe_queue_joins_total', 'Queue entries created since start.', 'counter', [
        `mexemexe_queue_joins_total ${c.queueJoinsTotal}`,
      ]),
      metric('mexemexe_queue_cancels_total', 'Queue entries cancelled by their player since start.', 'counter', [
        `mexemexe_queue_cancels_total ${c.queueCancelsTotal}`,
      ]),
      metric('mexemexe_queue_timeouts_total', 'Queue entries that expired without a match.', 'counter', [
        `mexemexe_queue_timeouts_total ${c.queueTimeoutsTotal}`,
      ]),
      metric('mexemexe_matches_formed_total', 'Matchmade rooms allocated since start.', 'counter', [
        `mexemexe_matches_formed_total ${c.matchesFormedTotal}`,
      ]),
      metric('mexemexe_match_alloc_failures_total', 'Match allocations that failed and returned their group to the queue.', 'counter', [
        `mexemexe_match_alloc_failures_total ${c.matchAllocFailuresTotal}`,
      ]),
      metric('mexemexe_message_handler_errors_total', 'Throws caught by the inbound message handler.', 'counter', [
        `mexemexe_message_handler_errors_total ${c.messageHandlerErrorsTotal}`,
      ]),
      metric('mexemexe_socket_errors_total', 'Socket-level errors reported by ws.', 'counter', [
        `mexemexe_socket_errors_total ${c.socketErrorsTotal}`,
      ]),
    ].join('\n') + '\n'
  );
}
