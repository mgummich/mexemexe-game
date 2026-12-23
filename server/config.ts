/**
 * Server config, read from env once at startup. Pure `loadConfig(env)` so tests can pass a
 * fake env without touching `process.env` or exiting the real process; the module-level
 * singleton below is the only thing that calls `process.exit`.
 */

import { DEFAULT_DISCONNECT_GRACE_MS, DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_MAX_ROOMS } from './rooms';

export class ConfigError extends Error {}

export type Mode = 'development' | 'production';
export type LogLevel = 'debug' | 'info' | 'error';

export interface Config {
  readonly port: number;
  readonly host: string;
  readonly mode: Mode;
  readonly logLevel: LogLevel;
  readonly maxRooms: number;
  readonly maxConnections: number;
  readonly maxConnectionsPerIp: number;
  readonly maxRoomCreatesPerIp: number;
  /** How many reverse proxies sit in front of this server. 0 (the default) means the socket's
   * own peer address is the client address and `X-Forwarded-For` is ignored entirely. */
  readonly trustedProxyHops: number;
  readonly disconnectGraceMs: number;
  readonly idleTimeoutMs: number;
  readonly testSeed: number | undefined;
  readonly metricsToken: string | undefined;
  /** Browser origins allowed to open a WebSocket. Empty means "do not check" — see
   * `originAllowed` in server/connections.ts for why that is the honest default. */
  readonly allowedOrigins: readonly string[];
  /** Client addresses refused at the door, compared exactly against the address resolved with
   * `trustedProxyHops`. An operator control, not an automatic system: reports arrive out of band,
   * and an empty list (the default) admits everyone the caps allow. */
  readonly bannedIps: readonly string[];
}

const DEFAULT_PORT = 8787;
const DEFAULT_HOST = '0.0.0.0';
// Room capacity, reconnect grace and idle lifetime are the room aggregate's own defaults
// (server/rooms.ts) — imported, not restated, so env-configured and bare RoomManager runs agree.
const DEFAULT_MAX_CONNECTIONS = 2_000;
const DEFAULT_MAX_CONNECTIONS_PER_IP = 20;
// Rooms one source may create per minute. Generous for a household or a shared NAT, far under
// the rate needed to park MEXE_MAX_ROOMS of abandoned rooms before the sweep reclaims them.
const DEFAULT_MAX_ROOM_CREATES_PER_IP = 20;
const DEFAULT_TRUSTED_PROXY_HOPS = 0;

/** Env value must be a whole number of at least `min`, or config load fails naming `name`. */
function parseInteger(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) {
    throw new ConfigError(`invalid ${name}: "${raw}" must be an integer of at least ${min}`);
  }
  return n;
}

const parsePositiveInt = (env: NodeJS.ProcessEnv, name: string, fallback: number): number =>
  parseInteger(env, name, fallback, 1);

/** `MEXE_ENV` is this server's own switch, so a value it does not know (`prod`) is refused: read
 * as development it would drop the production checks without a word. `NODE_ENV` is shared with
 * the wider toolchain and may legitimately be anything. */
function parseMode(env: NodeJS.ProcessEnv): Mode {
  const raw = env.MEXE_ENV;
  if (raw && raw !== 'production' && raw !== 'development') {
    throw new ConfigError(`invalid MEXE_ENV: "${raw}" must be production or development`);
  }
  return (raw || env.NODE_ENV) === 'production' ? 'production' : 'development';
}

/** Debug only when explicitly requested — the default is 'info' in both modes. */
function parseLogLevel(env: NodeJS.ProcessEnv): LogLevel {
  const raw = env.LOG_LEVEL;
  return raw === 'debug' || raw === 'error' ? raw : 'info';
}

/** Comma-separated origin list, e.g. `https://mexe.example,http://localhost:5173`. Entries are
 * compared verbatim against the browser's `Origin` header, so a trailing slash or a stray space
 * would silently never match — both are stripped here rather than left as a deployment trap. */
function parseOrigins(raw: string | undefined): readonly string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter((o) => o !== '');
}

/** Comma-separated exact addresses. Deliberately not validated as IP literals: the comparison is
 * against whatever `clientIp` resolved (IPv4, IPv6, or a Unix socket path), and rejecting a typo
 * here would not make a ban match anything. */
function parseBannedIps(raw: string | undefined): readonly string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((ip) => ip.trim())
    .filter((ip) => ip !== '');
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const mode = parseMode(env);
  // MEXE_TEST_SEED=0 is falsy, so it's treated as unset (parsePositiveInt would reject 0 anyway) — fine, 0 isn't a meaningful seed distinct from unset.
  const testSeed = env.MEXE_TEST_SEED ? parsePositiveInt(env, 'MEXE_TEST_SEED', 0) : undefined;
  // Deterministic deals must never ship — a seeded deck in production is a fatal config error.
  if (mode === 'production' && testSeed !== undefined) {
    throw new ConfigError('MEXE_TEST_SEED must not be set when MEXE_ENV/NODE_ENV=production');
  }
  // A guessable metrics token is worse than none: it reads as protection while not being any.
  const metricsToken = env.MEXE_METRICS_TOKEN;
  if (metricsToken !== undefined && metricsToken !== '' && metricsToken.length < 16) {
    throw new ConfigError('MEXE_METRICS_TOKEN must be at least 16 characters');
  }
  // Production must state its Origin policy rather than inherit one by omission: `*` is a
  // deliberate "any origin" (correct behind someone else's proxy, or for non-browser clients),
  // and a list is the stricter answer. Silence is the one thing that is not allowed, because a
  // forgotten variable and a considered decision would otherwise look identical.
  const allowedOrigins = parseOrigins(env.MEXE_ALLOWED_ORIGINS);
  if (mode === 'production' && allowedOrigins.length === 0) {
    throw new ConfigError(
      'MEXE_ALLOWED_ORIGINS must be set in production: your site origin(s), comma-separated, or * to accept any origin',
    );
  }
  return {
    port: parsePositiveInt(env, 'PORT', DEFAULT_PORT),
    host: env.HOST || DEFAULT_HOST,
    mode,
    logLevel: parseLogLevel(env),
    maxRooms: parsePositiveInt(env, 'MEXE_MAX_ROOMS', DEFAULT_MAX_ROOMS),
    maxConnections: parsePositiveInt(env, 'MEXE_MAX_CONNECTIONS', DEFAULT_MAX_CONNECTIONS),
    maxConnectionsPerIp: parsePositiveInt(env, 'MEXE_MAX_CONNECTIONS_PER_IP', DEFAULT_MAX_CONNECTIONS_PER_IP),
    maxRoomCreatesPerIp: parsePositiveInt(env, 'MEXE_MAX_ROOM_CREATES_PER_IP', DEFAULT_MAX_ROOM_CREATES_PER_IP),
    trustedProxyHops: parseInteger(env, 'MEXE_TRUSTED_PROXY_HOPS', DEFAULT_TRUSTED_PROXY_HOPS, 0),
    disconnectGraceMs: parsePositiveInt(env, 'MEXE_DISCONNECT_GRACE_MS', DEFAULT_DISCONNECT_GRACE_MS),
    idleTimeoutMs: parsePositiveInt(env, 'MEXE_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS),
    testSeed,
    metricsToken: metricsToken || undefined,
    allowedOrigins,
    bannedIps: parseBannedIps(env.MEXE_BANNED_IPS),
  };
}

function loadConfigOrExit(): Config {
  try {
    return loadConfig(process.env);
  } catch (err) {
    const message = err instanceof ConfigError ? err.message : String(err);
    console.error(`[config] ${message}`);
    process.exit(1);
  }
}

export const config: Config = loadConfigOrExit();
