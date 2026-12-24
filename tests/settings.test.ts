import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('src/core/settings', () => {
  const storage = new Map<string, string>();
  let reloadCount = 0;

  beforeEach(() => {
    storage.clear();
    reloadCount = 0;
    const g = globalThis as Record<string, unknown>;
    g.localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    };
    g.location = {
      reload: () => {
        reloadCount++;
      },
    };
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('updates settings, cosmetics, progress counters, volume/motion/font scales, listeners and resetData', async () => {
    const { settings } = await import('../src/core/settings');

    let changed = 0;
    const unsub = settings.onChange(() => {
      changed++;
    });

    expect(settings.get().locale).toBe('pt');
    expect(settings.helperMode()).toBe('standard');
    expect(settings.fontScale()).toBe(1);
    expect(settings.motionScale()).toBe(1);
    expect(settings.sfxVolume()).toBeCloseTo(0.8);
    expect(settings.musicVolume()).toBe(0); // musicEnabled is false by default

    settings.update({
      largeText: true,
      musicEnabled: true,
      musicVolume: 50,
      sfxVolume: 60,
      helperMode: 'beginner',
    });
    expect(changed).toBe(1);
    expect(settings.fontScale()).toBe(1.25);
    expect(settings.sfxVolume()).toBeCloseTo(0.6);
    expect(settings.musicVolume()).toBeCloseTo(0.5);
    expect(settings.helperMode()).toBe('beginner');

    settings.update({ muted: true });
    expect(settings.sfxVolume()).toBe(0);
    expect(settings.musicVolume()).toBe(0);

    settings.update({ reducedMotion: true });
    expect(settings.motionScale()).toBe(0);
    settings.update({ reducedMotion: false, batterySaver: true });
    expect(settings.motionScale()).toBe(0);

    settings.updateCosmetics({ tableTheme: 'kitchen', avatar: 'bia' });
    expect(settings.cosmetics().tableTheme).toBe('kitchen');
    expect(settings.cosmetics().avatar).toBe('bia');
    expect(changed).toBe(5);

    unsub();
    settings.update({ largeText: false });
    expect(changed).toBe(5);

    settings.setLastSeed(777);
    settings.noteGameStarted();
    settings.noteGameStarted();
    settings.recordMatchResult('cida', true);
    settings.recordMatchResult('cida', false);
    settings.recordMatchResult('cida', true);
    settings.setTutorialCompleted();
    settings.setTutorialCompleted(); // idempotent second call

    expect(settings.progress()).toEqual({
      lastSeed: 777,
      tutorialCompleted: true,
      gamesStarted: 2,
      headToHead: { cida: { wins: 2, losses: 1 } },
    });
    expect(storage.has('mexe-save')).toBe(true);

    settings.resetData();
    expect(storage.has('mexe-save')).toBe(false);
    expect(reloadCount).toBe(1);
  });
});
