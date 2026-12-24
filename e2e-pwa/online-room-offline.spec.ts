import { expect, test } from '@playwright/test';
import { freePort, startTestServer, type TestServer } from '../e2e-multiplayer/harness';

/**
 * Closes standing risk `P3-pwa-offline-x-online-room`:
 * Verifies an active online room crossing a real PWA offline transition — offline banner display,
 * parked reconnect budget across foreground resume while offline, full offline page reload served
 * from the Service Worker cache while preserving the `sessionStorage` seat token, and seamless
 * seat/state recovery into the live match once connectivity returns.
 */

let server: TestServer;

test.beforeAll(async () => {
  const port = await freePort();
  server = await startTestServer(port, 77);
});

test.afterAll(() => {
  server?.stop();
});

function toScreen(pageWidth: number, pageHeight: number, lx: number, ly: number): [number, number] {
  const scale = Math.min(pageWidth / 480, pageHeight / 270);
  const ox = (pageWidth - 480 * scale) / 2;
  const oy = (pageHeight - 270 * scale) / 2;
  return [Math.round(ox + lx * scale), Math.round(oy + ly * scale)];
}

test('active online match survives PWA offline transition and offline service-worker reload', async ({ browser }) => {
  const ctxA = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();

  try {
    const wsParam = encodeURIComponent(server.url);
    const entryUrl = `/?ws=${wsParam}`;

    // Warm Service Worker on pageB (first load installs + claims, reload populates runtime asset cache)
    await pageB.goto(entryUrl);
    await pageB.waitForFunction(() => window.__MEXE__?.ready === true, undefined, { timeout: 20_000 });
    await pageB.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 15_000 });
    await pageB.reload();
    await pageB.waitForFunction(() => window.__MEXE__?.ready === true, undefined, { timeout: 20_000 });

    await pageA.goto(entryUrl);
    await pageA.waitForFunction(() => window.__MEXE__?.ready === true, undefined, { timeout: 20_000 });

    // Enter online lobby on both clients
    const [onlineX, onlineY] = toScreen(1280, 720, 240, 254);
    await pageA.mouse.click(onlineX, onlineY);
    await pageB.mouse.click(onlineX, onlineY);
    await pageA.waitForFunction(() => window.__MEXE__.online?.status() === 'open');
    await pageB.waitForFunction(() => window.__MEXE__.online?.status() === 'open');

    // Host creates room, guest joins, both ready, host starts match
    await pageA.evaluate(() => window.__MEXE__.online!.createRoom('Ana'));
    await pageA.waitForFunction(() => Boolean(window.__MEXE__.online?.code()));
    const code = await pageA.evaluate(() => window.__MEXE__.online!.code()!);

    await pageB.evaluate((c) => window.__MEXE__.online!.joinRoom(c, 'Beto'), code);
    await pageB.waitForFunction((c) => window.__MEXE__.online?.code() === c, code);

    await pageA.evaluate(() => window.__MEXE__.online!.setReady(true));
    await pageB.evaluate(() => window.__MEXE__.online!.setReady(true));
    await pageA.waitForFunction(
      () => (window.__MEXE__.online?.players().filter((s) => s.ready).length ?? 0) === 2,
    );
    await pageA.evaluate(() => window.__MEXE__.online!.startGame());

    await pageA.waitForFunction(() => window.__MEXE__.scene === 'game' && window.__MEXE__.online?.rev() === 1);
    await pageB.waitForFunction(() => window.__MEXE__.scene === 'game' && window.__MEXE__.online?.rev() === 1);

    // Client B transitions offline mid-match (forceDrop severs loopback socket alongside Chromium offline radio)
    await ctxB.setOffline(true);
    await pageB.evaluate(() => window.__MEXE__.online!.forceDrop());

    await expect(pageB.locator('[data-mexe-banner="offline"]')).toBeVisible();
    await pageB.waitForFunction(() => window.__MEXE__.online?.status() === 'reconnecting');
    const traceLenBefore = await pageB.evaluate(() => window.__MEXE__.online!.statusTrace().length);

    // Simulate foreground visibility resume while still offline — no reconnect attempt may fire
    await pageB.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(await pageB.evaluate(() => window.__MEXE__.online!.statusTrace().length)).toBe(traceLenBefore);

    // Meanwhile Host A draws and advances the authoritative match to rev 2
    await pageA.keyboard.press('c');
    await pageA.waitForFunction(() => window.__MEXE__.online?.rev() === 2);

    // Client B reloads the page while COMPLETELY OFFLINE — served by the PWA Service Worker cache
    await pageB.reload();
    await pageB.waitForFunction(() => window.__MEXE__?.ready === true, undefined, { timeout: 20_000 });
    expect(await pageB.evaluate(() => window.__MEXE__.scene)).toBe('menu');
    expect(await pageB.evaluate(() => window.__MEXE__.missingAssets)).toEqual([]);
    await expect(pageB.locator('[data-mexe-banner="offline"]')).toBeVisible();

    // Connectivity returns: banner hides, clicking ONLINE reclaims Seat 1 straight into the running match at rev 2
    await ctxB.setOffline(false);
    await expect(pageB.locator('[data-mexe-banner="offline"]')).toBeHidden();

    await pageB.mouse.click(onlineX, onlineY);
    await pageB.waitForFunction(
      () => window.__MEXE__.scene === 'game' && window.__MEXE__.online?.rev() === 2,
      undefined,
      { timeout: 15_000 },
    );
    expect(await pageB.evaluate(() => window.__MEXE__.online?.seat())).toBe(1);
    expect(await pageB.evaluate(() => window.__MEXE__.online?.desyncs())).toBe(0);
    expect(server.stderr.join('')).toBe('');
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});
