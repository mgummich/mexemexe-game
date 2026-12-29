import { describe, expect, it, beforeAll, beforeEach } from 'vitest';
import { memoryStorage } from '../../tests/integration/helpers/dom';

/** Stand-in for HTMLAudioElement: enough surface for music.ts (src/volume/play/pause/listeners). */
class FakeAudio {
  static created: FakeAudio[] = [];
  src: string;
  preload = 'auto';
  volume = 1;
  currentTime = 0;
  paused = true;
  constructor(src = '') {
    this.src = src;
    FakeAudio.created.push(this);
  }
  play(): Promise<void> {
    this.paused = false;
    return Promise.resolve();
  }
  pause(): void {
    this.paused = true;
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

const g = globalThis as Record<string, unknown>;
g.localStorage = memoryStorage();
g.Audio = FakeAudio;
g.window = { addEventListener: () => {}, removeEventListener: () => {} };
g.document = { addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' };

let settings: typeof import('../internal/platform/settings').settings;
let setMusicContext: typeof import('./music').setMusicContext;
let startMusic: typeof import('./music').startMusic;
let debugApi: typeof import('../internal/verification/debug-api').debugApi;

let firstTrack = '';
const track = (): string => debugApi.music?.().track ?? '';

beforeAll(async () => {
  ({ settings } = await import('../internal/platform/settings'));
  ({ setMusicContext, startMusic } = await import('./music'));
  ({ debugApi } = await import('../internal/verification/debug-api'));
  // reducedMotion makes fades instant, so a track swap lands synchronously.
  settings.update({ reducedMotion: true, musicEnabled: true, muted: false, musicVolume: 50, musicContextAware: true });
  setMusicContext('game'); // chosen before there is an audio element to swap
  startMusic();
  firstTrack = track();
});

beforeEach(() => {
  setMusicContext('menu');
});

/**
 * Chrome's default is `preload = 'auto'`, so `new Audio(src)` downloads the whole track at once.
 * Music is off by default, so that was 1.2 MB over the wire on every cold boot for audio that may
 * never play — measured in Phase 76 (docs/reference/performance-budgets.md).
 */
describe('the track is not fetched before it is wanted', () => {
  it('creates its element with preload none', () => {
    expect(FakeAudio.created.length).toBeGreaterThan(0);
    for (const el of FakeAudio.created) expect(el.preload).toBe('none');
  });
});

describe('music track changes', () => {
  it('a context chosen before music starts picks the first track', () => {
    expect(firstTrack).toMatch(/full-song/);
  });

  it('keeps playing the same track across turn flips between game and mexe', () => {
    setMusicContext('game');
    const playing = track();
    // Every turn hand-off flips mexe <-> game; the player hears one swap per draw if these swap.
    for (let i = 0; i < 4; i++) {
      setMusicContext('mexe');
      expect(track()).toBe(playing);
      setMusicContext('game');
      expect(track()).toBe(playing);
    }
  });

  it('still swaps tracks when leaving or entering the menu', () => {
    const menuTrack = track();
    setMusicContext('game');
    expect(track()).not.toBe(menuTrack);
    const gameTrack = track();
    setMusicContext('menu');
    expect(track()).not.toBe(gameTrack);
  });
});
