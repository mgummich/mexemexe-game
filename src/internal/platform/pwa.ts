/** True when the browser reports no network. `navigator` doesn't exist under the vitest node
 * environment, so guard it — importing this module in a unit test must never throw. */
export function isOffline(): boolean {
  if (typeof navigator === 'undefined') return false;
  return navigator.onLine === false;
}

interface ConnectivityTarget {
  addEventListener(type: 'online' | 'offline', fn: () => void): void;
  removeEventListener(type: 'online' | 'offline', fn: () => void): void;
}

/** Subscribes to browser online/offline events; returns an unsubscribe. `target` defaults to
 * `window` but is injectable so a unit test (node env, no real `window`) can stub it. */
export function onConnectivityChange(
  fn: (offline: boolean) => void,
  target: ConnectivityTarget = window,
): () => void {
  const onOnline = (): void => fn(false);
  const onOffline = (): void => fn(true);
  target.addEventListener('online', onOnline);
  target.addEventListener('offline', onOffline);
  return () => {
    target.removeEventListener('online', onOnline);
    target.removeEventListener('offline', onOffline);
  };
}

/** Injected presentation copy & banner CSS from `src/main.ts` so `src/core/pwa.ts` stays free of
 * upward imports into `src/ui` and `src/localization` (ARCH-009). */
export interface PwaChrome {
  offlineText: () => string;
  updateText: () => string;
  bannerCss: (opts: { top: number; pointerEvents: 'none' | 'auto' }) => string;
}

const DEFAULT_CHROME: PwaChrome = {
  offlineText: () => 'OFFLINE',
  updateText: () => 'UPDATE AVAILABLE',
  bannerCss: ({ top, pointerEvents }) =>
    `position:fixed;top:calc(${top}px + env(safe-area-inset-top));display:none;pointer-events:${pointerEvents}`,
};

function makeBanner(chrome: PwaChrome, top: number, pointerEvents: 'none' | 'auto'): HTMLButtonElement {
  // A real <button>, not a clickable <div>: this is the one DOM control the game ships, and as a
  // div it was unreachable by keyboard and announced as nothing. Native semantics also give it
  // Enter/Space activation and a focus ring for free.
  const el = document.createElement('button');
  el.type = 'button';
  // e2e-pwa selects the banners by this; they are otherwise unmarked inline-styled elements.
  el.dataset.mexeBanner = 'update';
  el.style.cssText = chrome.bannerCss({ top, pointerEvents });
  document.body.appendChild(el);
  return el;
}

function setupOfflineBanner(chrome: PwaChrome): void {
  const el = document.createElement('div');
  el.setAttribute('role', 'status');
  el.dataset.mexeBanner = 'offline';
  // top:44px, not 12px — clears src/main.ts's portraitHint box (top:12px, ~28px tall) so the
  // two don't stack during the hint's first 6s in portrait.
  el.style.cssText = chrome.bannerCss({ top: 44, pointerEvents: 'none' });
  document.body.appendChild(el);
  const render = (offline: boolean): void => {
    el.textContent = chrome.offlineText();
    el.style.display = offline ? 'block' : 'none';
  };
  render(isOffline());
  onConnectivityChange(render);
}

/** One banner per page: 'updatefound' can fire more than once (a third worker installs while
 * the second is still waiting), and a second stacked banner would sit on top of the first. */
let updateBannerShown = false;

/** Set the moment the player asks the waiting worker to take over. The controllerchange
 * reload below keys off this so it can only ever fire for an update the player chose. */
let updateRequested = false;

function showUpdateBanner(reg: ServiceWorkerRegistration, chrome: PwaChrome): void {
  if (updateBannerShown) return;
  updateBannerShown = true;
  const el = makeBanner(chrome, 8, 'auto');
  el.textContent = chrome.updateText();
  el.style.cursor = 'pointer';
  // It's a tap target, not a notice — clear the 44px floor (6px padding + 12px text is ~30px).
  el.style.minHeight = '44px';
  el.style.boxSizing = 'border-box';
  el.style.display = 'flex';
  el.style.alignItems = 'center';
  el.addEventListener('click', () => {
    updateRequested = true;
    reg.waiting?.postMessage({ type: 'SKIP_WAITING' });
  });
}

function registerServiceWorker(chrome: PwaChrome): void {
  // Vite build uses base:'./' — resolve relative to the current page, not the site root.
  navigator.serviceWorker
    .register(new URL('sw.js', location.href))
    .then((reg) => {
      // Reload once the new worker takes control — guarded so a second controllerchange (some
      // browsers fire it more than once) can't reload twice.
      //
      // updateRequested is the important half: sw.js's activate handler calls
      // clients.claim(), so the *first ever* install also fires controllerchange, on a page
      // that is still booting. Reloading there threw away a cold boot's worth of asset
      // loading for nothing. Only an update the player tapped needs the page swapped.
      let reloaded = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!updateRequested || reloaded) return;
        reloaded = true;
        location.reload();
      });
      // A worker that finished installing during an earlier visit is already waiting when we
      // get here, and 'updatefound' will never fire again for it. Requiring a controller keeps
      // the first install quiet.
      if (reg.waiting && navigator.serviceWorker.controller) showUpdateBanner(reg, chrome);
      // Re-check whenever the installed PWA comes back to the foreground.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          void reg.update().catch(() => { /* offline or blocked — try again next resume */ });
        }
      });
      reg.addEventListener('updatefound', () => {
        const installing = reg.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller) {
            showUpdateBanner(reg, chrome);
          }
        });
      });
    })
    .catch(() => {
      // registration refused (insecure origin, policy, etc) — never break boot over this
    });
}

/** Called once from main.ts. Registers the service worker in prod, keeps dev clean of any
 * stale worker, and mounts the offline/update banners. Never allowed to throw: a browser with
 * no/blocked service worker support must still boot normally. */
export function initPwa(chrome: PwaChrome = DEFAULT_CHROME, isProd: boolean = import.meta.env.PROD): void {
  updateBannerShown = false;
  updateRequested = false;
  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      if (isProd) {
        registerServiceWorker(chrome);
      } else {
        // DEV: a worker registered during an earlier production visit to this origin would
        // otherwise serve cached files over the Vite dev server and break hot reload.
        navigator.serviceWorker
          .getRegistrations()
          .then((regs) => regs.forEach((r) => void r.unregister()))
          .catch(() => { /* nothing to clean up, or blocked — fine either way */ });
      }
    }
  } catch {
    // service workers unsupported/blocked — never break boot
  }
  try {
    setupOfflineBanner(chrome);
  } catch {
    // no DOM (shouldn't happen outside tests, which don't call initPwa) — never break boot
  }
}
