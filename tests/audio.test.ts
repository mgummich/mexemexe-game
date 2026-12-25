import { describe, expect, it, beforeAll, vi } from 'vitest';
import type { MusicContext } from '../src/audio/music';

/** Minimal in-memory Storage stand-in — avoids pulling jsdom into the node test env (same pattern as persistence.test.ts). */
function memoryStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
    key: () => null,
    get length() {
      return data.size;
    },
  } as Storage;
}

// The `settings` singleton reads `localStorage` at import time; the plain node test
// environment has none, so stub one in before any of these modules load.
(globalThis as { localStorage?: Storage }).localStorage = memoryStorage();

let settings: typeof import('../src/core/settings').settings;
let tracksForContext: typeof import('../src/audio/music').tracksForContext;
let nextTrackFor: typeof import('../src/audio/music').nextTrackFor;
let playSfx: typeof import('../src/audio/sfx').playSfx;

beforeAll(async () => {
  ({ settings } = await import('../src/core/settings'));
  ({ tracksForContext, nextTrackFor } = await import('../src/audio/music'));
  ({ playSfx } = await import('../src/audio/sfx'));
});

describe('settings persistence (mute/volume/context toggle)', () => {
  it('persists mute, volumes and musicContextAware across an update', () => {
    settings.update({ muted: true, sfxVolume: 12, musicVolume: 34, musicContextAware: false });
    expect(settings.get()).toMatchObject({ muted: true, sfxVolume: 12, musicVolume: 34, musicContextAware: false });
    settings.update({ muted: false, sfxVolume: 80, musicVolume: 55, musicContextAware: true });
  });

  it('mute forces both effective volumes to 0 without touching the sliders', () => {
    settings.update({ muted: true, sfxVolume: 80, musicVolume: 80 });
    expect(settings.sfxVolume()).toBe(0);
    expect(settings.musicVolume()).toBe(0);
    expect(settings.get().sfxVolume).toBe(80); // slider value itself untouched
    settings.update({ muted: false });
  });

  it('musicEnabled off silences music independent of the mute flag', () => {
    settings.update({ musicEnabled: false, musicVolume: 90 });
    expect(settings.musicVolume()).toBe(0);
    settings.update({ musicEnabled: true });
  });

  it('clamps an out-of-range volume instead of handing it to the sound engine', () => {
    settings.update({ sfxVolume: -5, musicVolume: 999, musicEnabled: true });
    expect(settings.sfxVolume()).toBe(0);
    expect(settings.musicVolume()).toBe(1);
    settings.update({ sfxVolume: Number.NaN });
    expect(settings.get().sfxVolume).toBe(80); // not a number: back to the default
    settings.update({ sfxVolume: 80, musicVolume: 55 });
  });
});

describe('music context selection', () => {
  it('menu and mexe draw only from their assigned tracks', () => {
    for (const ctx of ['menu', 'mexe'] as const) {
      expect(tracksForContext(ctx)).toHaveLength(2);
      for (const src of tracksForContext(ctx)) expect(src).not.toMatch(/full-song/);
    }
  });

  it('game draws only from its assigned tracks', () => {
    expect(tracksForContext('game')).toHaveLength(3);
    for (const src of tracksForContext('game')) expect(src).toMatch(/full-song/);
  });

  it('cycles deterministically through a context (fixed rotation, no RNG)', () => {
    settings.update({ musicContextAware: true });
    const list = tracksForContext('menu');
    const picks = list.map(() => nextTrackFor('menu'));
    expect(new Set(picks).size).toBe(list.length); // one full lap touches every track once
    expect(nextTrackFor('menu')).toBe(picks[0]); // then wraps around
  });

  it('falls back to the full catalog for an unrecognized context', () => {
    const bogus = 'nonexistent' as MusicContext;
    const catalog = [...tracksForContext('menu'), ...tracksForContext('game')];
    expect([...tracksForContext(bogus)].sort()).toEqual(catalog.sort());
    expect(catalog).toContain(nextTrackFor(bogus));
  });
});

describe('SFX playback safety', () => {
  /**
   * Models the part of Phaser's sound manager `playSfx` uses: one instance per key, looked up with
   * `get` and created with `add`. `sound.play` is the same spy every instance plays through, so a
   * call to it still means "a cue was played" — and `sound.add` counts how many instances the
   * manager was asked to hold, which is what leaked before Phase 77.
   */
  function fakeScene(hasAudio: boolean, playImpl: () => void = () => {}) {
    const play = vi.fn(playImpl);
    const instances = new Map<string, { play: typeof play }>();
    const add = vi.fn((key: string) => {
      const instance = { play };
      instances.set(key, instance);
      return instance;
    });
    return {
      cache: { audio: { exists: () => hasAudio } },
      sound: { play, add, get: (key: string) => instances.get(key) ?? null },
    } as unknown as Parameters<typeof playSfx>[0];
  }

  it('holds one sound instance per key however often the cue fires', () => {
    const nowSpy = vi.spyOn(Date, 'now');
    const scene = fakeScene(true);
    for (let i = 0; i < 10; i++) {
      nowSpy.mockReturnValue(2000 + i * 200); // past the retrigger window every time
      playSfx(scene, 'sfx-drop');
    }
    expect((scene.sound.play as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(10);
    // Phaser only drops a sound it created when that sound emits COMPLETE, which a locked or muted
    // audio context never does — so one instance per play accumulated for the life of the page.
    expect((scene.sound as unknown as { add: ReturnType<typeof vi.fn> }).add).toHaveBeenCalledTimes(1);
    nowSpy.mockRestore();
  });

  it('missing audio file is a silent no-op, never a crash', () => {
    const scene = fakeScene(false);
    expect(() => playSfx(scene, 'sfx-does-not-exist')).not.toThrow();
    expect((scene.sound.play as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it('a throwing sound engine is swallowed, never a crash', () => {
    const scene = fakeScene(true, () => {
      throw new Error('boom');
    });
    expect(() => playSfx(scene, 'sfx-click')).not.toThrow();
    expect(scene.sound.play).toHaveBeenCalled(); // it did reach the throwing engine
  });

  it('muted settings play nothing', () => {
    settings.update({ muted: true });
    const scene = fakeScene(true);
    playSfx(scene, 'sfx-click');
    expect((scene.sound.play as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
    settings.update({ muted: false });
  });

  it('retrigger limiter drops a same-key replay inside the debounce window, allows it after', () => {
    const nowSpy = vi.spyOn(Date, 'now');
    const scene = fakeScene(true);
    nowSpy.mockReturnValue(1000);
    playSfx(scene, 'sfx-pickup');
    nowSpy.mockReturnValue(1010); // 10ms later — inside the 80ms window
    playSfx(scene, 'sfx-pickup');
    expect((scene.sound.play as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    nowSpy.mockReturnValue(1200); // well past the window
    playSfx(scene, 'sfx-pickup');
    expect((scene.sound.play as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(2);
    nowSpy.mockRestore();
  });

  it('the debounce is per-key: a different cue plays immediately alongside a debounced one', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(5000);
    const scene = fakeScene(true);
    playSfx(scene, 'sfx-drop');
    playSfx(scene, 'sfx-snap');
    expect((scene.sound.play as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(2);
    nowSpy.mockRestore();
  });

  it('drops a same-key repeat inside the window but still lets a different key through immediately', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(9000);
    const scene = fakeScene(true);
    playSfx(scene, 'sfx-deal');
    playSfx(scene, 'sfx-deal'); // same key, same instant — debounced
    playSfx(scene, 'sfx-win'); // different key — not debounced
    expect((scene.sound.play as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(2);
    nowSpy.mockRestore();
  });
});
