import { describe, expect, it, vi } from 'vitest';
import { isOffline, onConnectivityChange } from '../../src/internal/platform/pwa';
import { fakeTarget } from './helpers/dom';
import { localeKeys, setLocale, t } from '../../src/localization/i18n';

describe('isOffline', () => {
  it('is false when navigator is absent (node/vitest env)', () => {
    expect(isOffline()).toBe(false);
  });

  it('tracks a stubbed navigator.onLine', () => {
    vi.stubGlobal('navigator', { onLine: false });
    expect(isOffline()).toBe(true);
    vi.stubGlobal('navigator', { onLine: true });
    expect(isOffline()).toBe(false);
    vi.unstubAllGlobals();
  });
});

describe('onConnectivityChange', () => {
  it('fires true on offline and false on online', () => {
    const { target, fire } = fakeTarget<'online' | 'offline'>();
    const seen: boolean[] = [];
    onConnectivityChange((offline) => seen.push(offline), target);
    fire('offline');
    fire('online');
    expect(seen).toEqual([true, false]);
  });

  it('unsubscribe stops further calls', () => {
    const { target, fire } = fakeTarget();
    const seen: boolean[] = [];
    const unsub = onConnectivityChange((offline) => seen.push(offline), target);
    fire('offline');
    unsub();
    fire('online');
    expect(seen).toEqual([true]);
  });
});

describe('offline/update i18n keys', () => {
  const KEYS = ['offline.banner', 'offline.online', 'update.available', 'update.now'];

  for (const locale of ['pt', 'en'] as const) {
    it(`${locale} defines every offline/update key, non-empty`, () => {
      setLocale(locale);
      const keys = new Set(localeKeys(locale));
      for (const k of KEYS) {
        expect(keys.has(k)).toBe(true);
        expect(t(k)).not.toBe('');
      }
    });
  }
});
