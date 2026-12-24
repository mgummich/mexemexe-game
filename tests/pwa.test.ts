import { afterEach, describe, expect, it } from 'vitest';
import { initPwa, isOffline, onConnectivityChange } from '../src/core/pwa';

interface FakeElement {
  tag: string;
  type?: string;
  textContent: string;
  dataset: Record<string, string>;
  style: Record<string, string>;
  attrs: Record<string, string>;
  listeners: Map<string, (() => void)[]>;
  setAttribute(k: string, v: string): void;
  addEventListener(type: string, fn: () => void): void;
  click(): void;
}

function makeElement(tag: string): FakeElement {
  const listeners = new Map<string, (() => void)[]>();
  return {
    tag,
    textContent: '',
    dataset: {},
    style: { cssText: '', display: 'none' },
    attrs: {},
    listeners,
    setAttribute(k, v) {
      this.attrs[k] = v;
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    click() {
      for (const fn of listeners.get('click') ?? []) fn();
    },
  };
}

describe('src/core/pwa', () => {
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const origLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');

  afterEach(() => {
    const restore = (key: string, desc: PropertyDescriptor | undefined) => {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    };
    restore('navigator', origNav);
    restore('window', origWin);
    restore('document', origDoc);
    restore('location', origLoc);
  });

  it('isOffline safely handles missing navigator and online/offline states', () => {
    Object.defineProperty(globalThis, 'navigator', { value: undefined, configurable: true });
    expect(isOffline()).toBe(false);

    Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
    expect(isOffline()).toBe(false);

    Object.defineProperty(globalThis, 'navigator', { value: { onLine: false }, configurable: true });
    expect(isOffline()).toBe(true);
  });

  it('onConnectivityChange notifies on online/offline and unsubscribes cleanly', () => {
    const listeners = new Map<string, Set<() => void>>();
    const target = {
      addEventListener(type: 'online' | 'offline', fn: () => void) {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener(type: 'online' | 'offline', fn: () => void) {
        listeners.get(type)?.delete(fn);
      },
    };
    const seen: boolean[] = [];
    const unsub = onConnectivityChange((off) => seen.push(off), target);
    for (const fn of listeners.get('offline') ?? []) fn();
    for (const fn of listeners.get('online') ?? []) fn();
    expect(seen).toEqual([true, false]);

    unsub();
    for (const fn of listeners.get('offline') ?? []) fn();
    expect(seen).toEqual([true, false]);
  });

  it('initPwa mounts offline/update banners, posts SKIP_WAITING on tap, and reloads once on controllerchange', async () => {
    const appended: FakeElement[] = [];
    const winListeners = new Map<string, (() => void)[]>();
    const docListeners = new Map<string, (() => void)[]>();
    const swListeners = new Map<string, (() => void)[]>();
    const regListeners = new Map<string, (() => void)[]>();
    let reloads = 0;
    let updateChecks = 0;
    const posted: unknown[] = [];

    const waitingWorker = { postMessage: (msg: unknown) => posted.push(msg) };
    let installingWorker: { state: string; listeners: Map<string, (() => void)[]>; addEventListener: (t: string, f: () => void) => void } | null = null;
    const reg = {
      waiting: null as typeof waitingWorker | null,
      get installing() {
        return installingWorker;
      },
      update: () => {
        updateChecks++;
        return Promise.resolve();
      },
      addEventListener: (type: string, fn: () => void) => {
        const list = regListeners.get(type) ?? [];
        list.push(fn);
        regListeners.set(type, list);
      },
    };

    const navState = {
      onLine: true,
      serviceWorker: {
        controller: {},
        register: () => Promise.resolve(reg),
        getRegistrations: () => Promise.resolve([]),
        addEventListener: (type: string, fn: () => void) => {
          const list = swListeners.get(type) ?? [];
          list.push(fn);
          swListeners.set(type, list);
        },
      },
    };

    Object.defineProperty(globalThis, 'navigator', { value: navState, configurable: true });
    Object.defineProperty(globalThis, 'location', {
      value: { href: 'https://mexe.example/', reload: () => void reloads++ },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'window', {
      value: {
        addEventListener: (type: string, fn: () => void) => {
          const list = winListeners.get(type) ?? [];
          list.push(fn);
          winListeners.set(type, list);
        },
        removeEventListener: () => {},
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: {
        visibilityState: 'visible',
        createElement: (tag: string) => makeElement(tag),
        body: { appendChild: (el: FakeElement) => appended.push(el) },
        addEventListener: (type: string, fn: () => void) => {
          const list = docListeners.get(type) ?? [];
          list.push(fn);
          docListeners.set(type, list);
        },
      },
      configurable: true,
    });

    initPwa(undefined, true);
    await Promise.resolve();

    const offlineBanner = appended.find((e) => e.dataset.mexeBanner === 'offline')!;
    expect(offlineBanner).toBeTruthy();
    expect(offlineBanner.style.display).toBe('none');

    for (const fn of winListeners.get('offline') ?? []) fn();
    expect(offlineBanner.style.display).toBe('block');
    for (const fn of winListeners.get('online') ?? []) fn();
    expect(offlineBanner.style.display).toBe('none');

    // Unsolicited controllerchange before user click must not reload
    for (const fn of swListeners.get('controllerchange') ?? []) fn();
    expect(reloads).toBe(0);

    // Visibility resume triggers sw update check
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    expect(updateChecks).toBe(1);

    // Installing worker reaches installed -> shows single update banner
    const instListeners = new Map<string, (() => void)[]>();
    installingWorker = {
      state: 'installed',
      listeners: instListeners,
      addEventListener: (type, fn) => {
        const list = instListeners.get(type) ?? [];
        list.push(fn);
        instListeners.set(type, list);
      },
    };
    reg.waiting = waitingWorker;
    for (const fn of regListeners.get('updatefound') ?? []) fn();
    for (const fn of instListeners.get('statechange') ?? []) fn();
    // Second updatefound must not stack a second banner
    for (const fn of instListeners.get('statechange') ?? []) fn();

    const updateBanners = appended.filter((e) => e.dataset.mexeBanner === 'update');
    expect(updateBanners).toHaveLength(1);

    updateBanners[0]!.click();
    expect(posted).toEqual([{ type: 'SKIP_WAITING' }]);

    // controllerchange reloads once and ignores duplicate events
    for (const fn of swListeners.get('controllerchange') ?? []) fn();
    for (const fn of swListeners.get('controllerchange') ?? []) fn();
    expect(reloads).toBe(1);
  });

  it('initPwa unregisters stale workers in dev mode and never throws without DOM', async () => {
    let unregistered = 0;
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        onLine: true,
        serviceWorker: {
          getRegistrations: () =>
            Promise.resolve([{ unregister: () => Promise.resolve((unregistered++, true)) }]),
        },
      },
      configurable: true,
    });
    expect(() => initPwa(undefined, false)).not.toThrow();
    await Promise.resolve();
    expect(unregistered).toBe(1);
  });
});
