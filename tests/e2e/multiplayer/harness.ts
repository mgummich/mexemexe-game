import { type Browser, type Page, type TestInfo } from '@playwright/test';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

/**
 * Shared harness for the multiplayer specs: one real WS server per spec file, one browser
 * context (and therefore one storage, one sessionStorage and one socket) per simulated player.
 *
 * Every spec in this directory drives the *real* server — there is no in-process fake — because
 * the invariants these suites protect (seat ownership, host authority, reconnect) only exist
 * once several independent transports are talking to one authoritative room.
 */

export const OUT_DIR = 'docs/screenshots';

/**
 * Stretches a wait for the traced nightly run (`MEXE_TRACE=1`, nightly's `multiplayer-traced`
 * job). Tracing is *meant* to slow frame processing — that is how it loses races a fast machine
 * always wins — so a budget sized for the untraced run is not a budget at all once it is on: the
 * job was red on 2026-09-20 with `page.waitForFunction: Timeout 15000ms exceeded` where the
 * untraced run of the same test passes comfortably.
 *
 * ponytail: applied only at the waits the traced run has actually blown, not to all ~210 explicit
 * timeouts in this directory. If a later traced run times out somewhere new, wrap that wait too
 * rather than raising every budget on the chance it helps.
 */
export const tracedMs = (ms: number): number => (process.env.MEXE_TRACE ? ms * 3 : ms);

export interface TestServer {
  url: string;
  stdout: string[];
  stderr: string[];
  stop: () => void;
}

/**
 * A port nothing else is listening on, handed over by the OS (`listen(0)`), then released.
 *
 * The probe binds **127.0.0.1**, which is the half that matters: the machine-specific version of
 * this bug was a loopback-only squatter (a proxy on `127.0.0.1:8787`) sitting under a test server
 * that had bound `0.0.0.0:8787` quite happily — the Node-side health check passed and the
 * browser's `ws://127.0.0.1` reached the proxy instead, so the only symptom was a client that
 * never reached status `open`. A port that is free on loopback cannot be taken that way.
 *
 * Fixed port blocks are what made a Firefox failure here unreadable: something else on the
 * machine (a local proxy on 8787, or a server left behind by a killed run) already owned the
 * port, our server died on EADDRINUSE, and the health probe then answered **from that other
 * process** — so the suite ran happily against a stranger and reported a WebSocket failure as a
 * lobby bug. There is a theoretical race between releasing this port and the server claiming it;
 * it is far narrower than a shared fixed block, and `startTestServer` now fails loudly rather
 * than silently attaching to whatever answers.
 */
export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      if (addr === null || typeof addr === 'string') {
        probe.close(() => reject(new Error('could not allocate a port')));
        return;
      }
      probe.close(() => resolve(addr.port));
    });
  });
}

async function waitForHealth(url: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  let last = '';
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = String(err);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`server health check timed out: ${url} (last: ${last})`);
}

let cachedServerBin: string | null = null;

export function ensureServerBinary(): string {
  if (process.env.MEXE_SERVER_BIN) return process.env.MEXE_SERVER_BIN;
  if (cachedServerBin && fs.existsSync(cachedServerBin)) return cachedServerBin;
  const ext = process.platform === 'win32' ? '.exe' : '';
  const releaseBin = path.join(process.cwd(), 'server', 'target', 'release', `mexe-server${ext}`);
  execFileSync(
    'cargo',
    ['build', '--locked', '--release', '--manifest-path', 'server/Cargo.toml', '--bin', 'mexe-server'],
    { cwd: process.cwd(), stdio: 'pipe' },
  );
  cachedServerBin = releaseBin;
  return releaseBin;
}

/**
 * Spawn the compiled Rust `mexe-server` binary directly (not via `npm run` / `cargo run`) so
 * wrapper notices never pollute server stderr, which the multiplayer gate asserts stays empty.
 */
export async function startTestServer(
  port: number,
  seed?: number,
  extraEnv: Record<string, string> = {},
): Promise<TestServer> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const proc: ChildProcessWithoutNullStreams = spawn(
    ensureServerBinary(),
    [],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NO_COLOR: undefined,
        FORCE_COLOR: undefined,
        PORT: String(port),
        ...(seed === undefined ? {} : { MEXE_TEST_SEED: String(seed) }),
        ...extraEnv,
      },
    },
  );
  proc.stdout.on('data', (d) => stdout.push(String(d)));
  proc.stderr.on('data', (d) => stderr.push(String(d)));
  // A server that cannot bind must fail the test *as a bind failure*. Before this, the child died
  // on EADDRINUSE and the health probe was answered by whatever else held the port, so the suite
  // ran against a foreign process and the first symptom was an unexplained WebSocket timeout in
  // whichever engine happened to run next (Firefox, in the known 8787 case).
  let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  proc.on('exit', (code, signal) => { exited = { code, signal }; });
  const detail = (): string => `port ${port}\n--- server stdout ---\n${stdout.join('')}\n--- server stderr ---\n${stderr.join('')}`;
  try {
    await Promise.race([
      waitForHealth(`http://127.0.0.1:${port}/health`),
      new Promise((_, reject) => {
        proc.once('exit', (code, signal) => reject(
          new Error(`test server exited before it was healthy (code=${String(code)} signal=${String(signal)}) on ${detail()}`),
        ));
      }),
    ]);
  } catch (err) {
    proc.kill('SIGKILL');
    throw new Error(`${String(err)}\n${detail()}`);
  }
  if (exited !== null) throw new Error(`test server exited during startup on ${detail()}`);
  // The health probe proves *a* server answers; this proves it is ours. `server_listening` is
  // logged by server/src/main.rs on this process's own stdout when its TCP listener binds — it
  // can land a tick after the first health response, so give it a moment before calling it a
  // foreign server.
  for (let i = 0; i < 20 && !stdout.join('').includes('server_listening'); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!stdout.join('').includes('server_listening')) {
    throw new Error(`health check answered but this process never logged server_listening — another server owns ${detail()}`);
  }
  // 127.0.0.1, not `localhost`: the server binds IPv4 (0.0.0.0) and Firefox resolves `localhost`
  // to ::1 first, so a `ws://localhost` URL never opens there while Chromium's fallback hides it.
  return { url: `ws://127.0.0.1:${port}`, stdout, stderr, stop: () => proc.kill('SIGTERM') };
}

export const SCALE = 1280 / 480; // logical 480x270 canvas fills the 1280x720 viewport (Scale.FIT)
export const toScreen = (lx: number, ly: number): [number, number] => [lx * SCALE, ly * SCALE];

const consoleErrorsByPage = new WeakMap<Page, string[]>();
export function trackConsoleErrors(page: Page): string[] {
  let errs = consoleErrorsByPage.get(page);
  if (!errs) {
    errs = [];
    consoleErrorsByPage.set(page, errs);
    page.on('console', (msg) => {
      if (msg.type() === 'error') errs!.push(msg.text());
    });
    page.on('pageerror', (err) => errs!.push(`pageerror: ${err.message}`));
  }
  return errs;
}

export function consoleErrorsOf(page: Page): string[] {
  return consoleErrorsByPage.get(page) ?? [];
}

/** Clients this worker opened since the last `attachClientContexts`, in creation order — the
 * list a failing test is reported against.
 *
 * A plain module-level array is enough because a worker process runs one test at a time (parallel
 * mode distributes tests across workers, it does not interleave them inside one), and the drain
 * below is unconditional — pass or fail — so no entry can outlive the test that opened it, or
 * cross into the next project this worker runs the file for. */
const openedClients: Page[] = [];

/** Where one client actually was, as its own debug surface answers: seat, revision, match and
 * the last messages it exchanged. Tolerant by design — a context closed by the test, or a page
 * that never reached the app, must not replace the real failure with an error from this helper. */
async function clientContext(page: Page): Promise<Record<string, unknown>> {
  if (page.isClosed()) return { closed: true };
  return page
    .evaluate(() => {
      const api = window.__MEXE__ as (typeof window.__MEXE__ | undefined);
      const online = api?.online ?? null;
      return {
        scene: api?.scene ?? null,
        status: online?.status() ?? null,
        code: online?.code() ?? null,
        seat: online?.seat() ?? null,
        localSeat: online?.localSeat?.() ?? null,
        rev: online?.rev() ?? null,
        matchId: online?.matchId() ?? null,
        phase: online?.phase() ?? null,
        notice: online?.notice() ?? null,
        lastRejections: online?.lastRejections() ?? [],
        desyncs: online?.desyncs() ?? null,
        appErrors: api?.errors ?? [],
        trace: (online?.trace() ?? []).slice(-12),
      };
    })
    .catch((err: unknown) => ({ unavailable: String(err) }));
}

/**
 * Call from a spec's `afterEach`. On a failure it attaches one record per client this test
 * opened, so the report names the client, its seat and its revision — the context a canvas
 * screenshot and a timed-out `waitForFunction` cannot give. On a pass it only drains the list.
 *
 * Reporting only: it never closes a context. Each test still owns the clients it opened.
 */
export async function attachClientContexts(testInfo: TestInfo): Promise<void> {
  const pages = openedClients.splice(0);
  if (testInfo.status === testInfo.expectedStatus) return;
  // A timed-out test leaves its hooks whatever is left of the budget, which is nothing — so the
  // one failure that most needs this context is the one that would silently lose it (CI run
  // 35471194957 attached five screenshots and no context). Ask for our own.
  testInfo.setTimeout(30_000);
  const clients = [];
  for (const [index, page] of pages.entries()) clients.push({ client: index, ...(await clientContext(page)) });
  await testInfo.attach('client-context', { body: JSON.stringify(clients, null, 2), contentType: 'application/json' });
}

/**
 * A desktop player: own context, own storage, own socket.
 *
 * `prepare` runs on the fresh page *before* it navigates — the only window in which
 * `page.routeWebSocket` can be installed, since the app opens its socket during the boot this
 * navigation starts. Chaos tests are its one caller; a normal client passes nothing.
 */
export async function newClient(
  browser: Browser,
  wsUrl: string,
  prepare?: (page: Page) => Promise<void>,
): Promise<Page> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  trackConsoleErrors(page);
  openedClients.push(page);
  if (prepare) await prepare(page);
  await page.goto(`/?ws=${encodeURIComponent(wsUrl)}&showcase=menu`);
  await page.waitForFunction(() => window.__MEXE__?.ready === true, undefined, { timeout: 20_000 });
  // MenuScene ONLINE button, logical (240, 254) — see MenuScene's onlineBtn.
  const [ox, oy] = toScreen(240, 254);
  await page.mouse.click(ox, oy);
  await page.waitForFunction(() => window.__MEXE__.scene === 'online', undefined, { timeout: 10_000 });
  await page.waitForFunction(() => window.__MEXE__.online?.status() === 'open', undefined, { timeout: 10_000 });
  return page;
}

/** Same flow as `newClient`, on a phone viewport and addressing the ONLINE button through the
 *  live world size instead of the 1280x720 scale factor. */
export async function newPhoneClient(
  browser: Browser,
  wsUrl: string,
  viewport = { width: 390, height: 844 },
  extraQuery = '',
): Promise<Page> {
  const ctx = await browser.newContext({ viewport, hasTouch: true, isMobile: false });
  const page = await ctx.newPage();
  trackConsoleErrors(page);
  openedClients.push(page);
  await page.goto(`/?ws=${encodeURIComponent(wsUrl)}&showcase=menu${extraQuery}`);
  await page.waitForFunction(() => window.__MEXE__?.ready === true, undefined, { timeout: 20_000 });
  const point = await page.evaluate(() => {
    const c = document.querySelector('canvas')!.getBoundingClientRect();
    // MenuScene's ONLINE button is authored at (240, 254) on the 480x270 grid; menu-layout maps
    // that proportionally onto whichever world is live, so the same fractions hold in portrait.
    return { x: c.left + 0.5 * c.width, y: c.top + (254 / 270) * c.height };
  });
  await page.mouse.click(point.x, point.y);
  await page.waitForFunction(() => window.__MEXE__.scene === 'online', undefined, { timeout: 10_000 });
  await page.waitForFunction(() => window.__MEXE__.online?.status() === 'open', undefined, { timeout: 10_000 });
  return page;
}

export interface SeatRow {
  seat: number;
  name: string;
  you: boolean;
  host: boolean;
  status: 'empty' | 'waiting' | 'ready' | 'offline';
  wins: number;
}

export const lobbyRows = (p: Page): Promise<SeatRow[]> =>
  p.evaluate(() => window.__MEXE__.online!.lobbySeats!() as SeatRow[]);

export const occupiedLobbyRows = async (p: Page): Promise<SeatRow[]> =>
  (await lobbyRows(p)).filter((r) => r.status !== 'empty');

export async function createLobbyRoom(page: Page, name: string): Promise<string> {
  await page.evaluate((n) => window.__MEXE__.online!.createRoom(n), name);
  await page.waitForFunction(() => window.__MEXE__.online?.code() !== null, undefined, { timeout: 10_000 });
  return (await page.evaluate(() => window.__MEXE__.online!.code()))!;
}

export async function joinLobbyRoom(page: Page, code: string, name: string, seat: number): Promise<void> {
  await page.evaluate(([c, n]) => window.__MEXE__.online!.joinRoom(c as string, n as string), [code, name]);
  await page.waitForFunction((s) => window.__MEXE__.online?.seat() === s, seat, { timeout: 10_000 });
}

export async function waitForLobbySeats(pages: Page[], seats: number[], timeout = 15_000): Promise<void> {
  for (const p of pages) {
    await p.waitForFunction(
      (want) => {
        const drawn = (window.__MEXE__.online?.lobbySeats?.() ?? [])
          .filter((r) => r.status !== 'empty')
          .map((r) => r.seat);
        return JSON.stringify(drawn) === JSON.stringify(want);
      },
      seats,
      { timeout },
    );
  }
}

export async function shot(pages: Record<string, Page>, name: string, screenshots: string[]): Promise<void> {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const [key, page] of Object.entries(pages)) {
    await page.waitForTimeout(200); // let tweens settle
    const file = path.join(OUT_DIR, `${name}-${key}.png`);
    await page.screenshot({ path: file });
    screenshots.push(file);
  }
}
