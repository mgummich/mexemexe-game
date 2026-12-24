/**
 * MEXEMEXE! online alpha WebSocket server process entrypoint (HTTP, WebSocketServer, timers, signals).
 * Protocol dispatch, matchmaking, broadcasts and rate-limit state live in `server/app.ts` (ARCH-013).
 * See docs/MULTIPLAYER.md for protocol and validation order.
 */
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createServer } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { PROTOCOL_VERSION } from '../src/net/protocol';
import { createServerApp } from './app';
import { config } from './config';
import { clientIp } from './connections';
import { createLogger, errorFields } from './log';
import { counters } from './metrics';

const log = createLogger(config.logLevel);
const app = createServerApp<WebSocket>({ config, log, counters });

const SWEEP_INTERVAL_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 15_000;
const TURN_TICK_MS = 1_000;
const MAX_PAYLOAD_BYTES = 16 * 1024;
const SHUTDOWN_TIMEOUT_MS = 5_000;

/**
 * Metrics are aggregate and carry no identifiers, but they do reveal load, so the endpoint is
 * not open to the internet by default: in production it exists only when `MEXE_METRICS_TOKEN`
 * is set, and then only for a caller presenting it. Development stays open so `curl /metrics`
 * works with no setup. A refusal is a 404, not a 401.
 */
function metricsAllowed(req: IncomingMessage): boolean {
  const token = config.metricsToken;
  if (token === undefined) return config.mode !== 'production';
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const got = Buffer.from(header);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

const server = createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(app.healthSnapshot()));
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
    res.end(app.renderAppMetrics(mem));
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({
  server,
  maxPayload: MAX_PAYLOAD_BYTES,
  verifyClient: ({ origin }: { origin: string | undefined }) => app.verifyOrigin(origin),
});

wss.on('connection', (ws: WebSocket, req) => {
  ws.on('error', (err) => app.noteSocketError(err));
  const xff = req.headers['x-forwarded-for'];
  const ip = clientIp(req.socket.remoteAddress, Array.isArray(xff) ? xff.join(',') : xff, config.trustedProxyHops);
  if (!app.admitConnection(ws, ip)) return;

  ws.on('pong', () => app.markAlive(ws));
  ws.on('message', (data) => {
    const raw = typeof data === 'string' ? data : data.toString('utf8');
    app.handleRawMessage(ws, raw);
  });
  ws.on('close', () => app.handleDisconnect(ws));
});

const sweepTimer = setInterval(() => app.sweep(), SWEEP_INTERVAL_MS).unref();
const heartbeatTimer = setInterval(() => app.heartbeat(), HEARTBEAT_INTERVAL_MS).unref();
const turnTickTimer = setInterval(() => app.tickTurns(), TURN_TICK_MS).unref();

process.on('uncaughtException', (err) => {
  log.error('uncaught_exception', errorFields(err, config.mode));
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  log.error('unhandled_rejection', errorFields(err, config.mode));
});

let shuttingDown = false;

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

  app.shutdownConnections();

  wss.close(() => {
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

const listenFailed = (err: NodeJS.ErrnoException): never => {
  log.error('server_listen_failed', { port: config.port, host: config.host, errno: err.code ?? 'UNKNOWN' });
  process.exit(1);
};
wss.on('error', listenFailed);
server.on('error', listenFailed);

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
