import { describe, expect, it } from 'vitest';
import { clearSave, DEFAULT_COSMETICS, DEFAULT_PROGRESS, DEFAULT_SETTINGS, loadSave, OLD_SETTINGS_KEY, parseSave, SAVE_KEY, storeSave, systemSettings, type Save } from '../src/core/persistence';

/** Minimal in-memory Storage stand-in — avoids pulling jsdom into the node test env. */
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

describe('parseSave', () => {
  it('defaults on null', () => {
    expect(parseSave(null)).toEqual({ version: 1, settings: DEFAULT_SETTINGS, progress: DEFAULT_PROGRESS, cosmetics: DEFAULT_COSMETICS });
  });

  it('defaults on unparseable JSON', () => {
    expect(parseSave('not json{{{')).toEqual({ version: 1, settings: DEFAULT_SETTINGS, progress: DEFAULT_PROGRESS, cosmetics: DEFAULT_COSMETICS });
  });

  it('defaults on wrong shape (no version)', () => {
    expect(parseSave(JSON.stringify({ muted: true }))).toEqual({ version: 1, settings: DEFAULT_SETTINGS, progress: DEFAULT_PROGRESS, cosmetics: DEFAULT_COSMETICS });
  });

  it('defaults on an array or primitive', () => {
    expect(parseSave('[1,2,3]')).toEqual({ version: 1, settings: DEFAULT_SETTINGS, progress: DEFAULT_PROGRESS, cosmetics: DEFAULT_COSMETICS });
    expect(parseSave('42')).toEqual({ version: 1, settings: DEFAULT_SETTINGS, progress: DEFAULT_PROGRESS, cosmetics: DEFAULT_COSMETICS });
  });

  it('round-trips a valid v1 save', () => {
    const save: Save = {
      version: 1,
      settings: { muted: true, sfxVolume: 10, musicVolume: 20, musicEnabled: false, musicContextAware: false, reducedMotion: true, locale: 'en', largeText: true, helperMode: 'beginner', batterySaver: true, aiDifficulty: 'expert', aiSpeed: 'slow', aiExplain: 'detailed', timerTickSound: false, haptics: false, speedMode: 'hard', blitzTurnMs: 9_000, blitzPanic: false, blitzLastBreath: true, commitPlay: true },
      progress: { lastSeed: 1234, tutorialCompleted: true, gamesStarted: 3, headToHead: { cida: { wins: 2, losses: 1 } } },
      cosmetics: { tableTheme: 'quintal', cardBack: 'back-4', avatar: 'bia' },
    };
    expect(parseSave(JSON.stringify(save))).toEqual(save);
  });

  it('fills in missing fields from a partial v1 save', () => {
    const partial = { version: 1, settings: { muted: true }, progress: { lastSeed: 7 } };
    const result = parseSave(JSON.stringify(partial));
    expect(result.settings).toEqual({ ...DEFAULT_SETTINGS, muted: true });
    expect(result.progress).toEqual({ ...DEFAULT_PROGRESS, lastSeed: 7 });
    expect(result.cosmetics).toEqual(DEFAULT_COSMETICS);
  });

  it('an old save with no cosmetics block migrates to defaults', () => {
    const partial = { version: 1, settings: { muted: true }, progress: {} };
    expect(parseSave(JSON.stringify(partial)).cosmetics).toEqual(DEFAULT_COSMETICS);
  });

  it('falls back to the default id for an unknown/removed cosmetic id instead of crashing', () => {
    const partial = { version: 1, cosmetics: { tableTheme: 'nonexistent', cardBack: 'back-99', avatar: 'not-a-real-avatar' } };
    const result = parseSave(JSON.stringify(partial));
    expect(result.cosmetics).toEqual(DEFAULT_COSMETICS);
  });

  it('falls back to standard for an invalid stored helperMode', () => {
    const partial = { version: 1, settings: { helperMode: 'banana' } };
    const result = parseSave(JSON.stringify(partial));
    expect(result.settings.helperMode).toBe('standard');
  });

  it('keeps known cosmetic ids while defaulting only the unknown ones', () => {
    const partial = { version: 1, cosmetics: { tableTheme: 'quintal', cardBack: 'not-a-back' } };
    const result = parseSave(JSON.stringify(partial));
    expect(result.cosmetics).toEqual({ ...DEFAULT_COSMETICS, tableTheme: 'quintal' });
  });

  it('round-trips a stored batterySaver: true', () => {
    const partial = { version: 1, settings: { batterySaver: true } };
    const result = parseSave(JSON.stringify(partial));
    expect(result.settings.batterySaver).toBe(true);
  });

  it('falls back to the default (false) for an invalid stored batterySaver', () => {
    const partial = { version: 1, settings: { batterySaver: 'yes' } };
    const result = parseSave(JSON.stringify(partial));
    expect(result.settings.batterySaver).toBe(DEFAULT_SETTINGS.batterySaver);
  });

  it('defaults batterySaver when missing from a partial save', () => {
    const partial = { version: 1, settings: { muted: true } };
    const result = parseSave(JSON.stringify(partial));
    expect(result.settings.batterySaver).toBe(DEFAULT_SETTINGS.batterySaver);
  });
});

describe('loadSave', () => {
  it('returns defaults when nothing is stored', () => {
    expect(loadSave(memoryStorage(), {})).toEqual({ version: 1, settings: DEFAULT_SETTINGS, progress: DEFAULT_PROGRESS, cosmetics: DEFAULT_COSMETICS });
  });

  it('reads an existing v1 save directly', () => {
    const save: Save = { version: 1, settings: { ...DEFAULT_SETTINGS, muted: true }, progress: DEFAULT_PROGRESS, cosmetics: DEFAULT_COSMETICS };
    const storage = memoryStorage({ [SAVE_KEY]: JSON.stringify(save) });
    expect(loadSave(storage)).toEqual(save);
  });

  it('round-trips a chosen cosmetics selection through save/load', () => {
    const save: Save = {
      version: 1,
      settings: DEFAULT_SETTINGS,
      progress: DEFAULT_PROGRESS,
      cosmetics: { tableTheme: 'feira', cardBack: 'back-2', avatar: 'ze' },
    };
    const storage = memoryStorage({ [SAVE_KEY]: JSON.stringify(save) });
    expect(loadSave(storage)).toEqual(save);
  });

  it('migrates the old unversioned settings key and removes it', () => {
    const oldSettings = { muted: true, sfxVolume: 33, musicVolume: 44, reducedMotion: true, locale: 'en' };
    const storage = memoryStorage({ [OLD_SETTINGS_KEY]: JSON.stringify(oldSettings) });
    const result = loadSave(storage);
    expect(result).toEqual({ version: 1, settings: { ...oldSettings, musicEnabled: false, musicContextAware: true, largeText: false, helperMode: 'standard', batterySaver: false, aiDifficulty: 'smart', aiSpeed: 'normal', aiExplain: 'simple', timerTickSound: true, haptics: false, speedMode: 'off', blitzTurnMs: 9_000, blitzPanic: true, blitzLastBreath: true, commitPlay: false }, progress: DEFAULT_PROGRESS, cosmetics: DEFAULT_COSMETICS });
    expect(storage.getItem(SAVE_KEY)).toBe(JSON.stringify(result));
    expect(storage.getItem(OLD_SETTINGS_KEY)).toBeNull();
  });

  it('migrates to defaults when the old key is corrupt', () => {
    const storage = memoryStorage({ [OLD_SETTINGS_KEY]: 'not json' });
    const result = loadSave(storage, {});
    expect(result).toEqual({ version: 1, settings: DEFAULT_SETTINGS, progress: DEFAULT_PROGRESS, cosmetics: DEFAULT_COSMETICS });
    expect(storage.getItem(OLD_SETTINGS_KEY)).toBeNull();
  });

  it('ignores the old key once a v1 save exists', () => {
    const save: Save = { version: 1, settings: DEFAULT_SETTINGS, progress: { lastSeed: 5, tutorialCompleted: true, gamesStarted: 1, headToHead: {} }, cosmetics: DEFAULT_COSMETICS };
    const storage = memoryStorage({ [SAVE_KEY]: JSON.stringify(save), [OLD_SETTINGS_KEY]: JSON.stringify({ muted: true }) });
    expect(loadSave(storage)).toEqual(save);
    expect(storage.getItem(OLD_SETTINGS_KEY)).not.toBeNull(); // untouched — no migration needed
  });

  it('falls back to defaults when the new key is corrupt (no crash)', () => {
    const storage = memoryStorage({ [SAVE_KEY]: '{{{not json' });
    expect(loadSave(storage)).toEqual({ version: 1, settings: DEFAULT_SETTINGS, progress: DEFAULT_PROGRESS, cosmetics: DEFAULT_COSMETICS });
  });

  it('returns defaults without throwing when storage.getItem throws (e.g. blocked site data)', () => {
    const storage: Storage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => undefined,
      removeItem: () => undefined,
      clear: () => undefined,
      key: () => null,
      length: 0,
    } as Storage;
    expect(() => loadSave(storage, {})).not.toThrow();
    expect(loadSave(storage, {})).toEqual({ version: 1, settings: DEFAULT_SETTINGS, progress: DEFAULT_PROGRESS, cosmetics: DEFAULT_COSMETICS });
  });
});

describe('AI and timer settings', () => {
  it('ship with the documented defaults', () => {
    expect(DEFAULT_SETTINGS.aiDifficulty).toBe('smart');
    expect(DEFAULT_SETTINGS.aiSpeed).toBe('normal');
    expect(DEFAULT_SETTINGS.aiExplain).toBe('simple');
    expect(DEFAULT_SETTINGS.timerTickSound).toBe(true);
  });

  it('round-trip a valid stored choice', () => {
    const raw = JSON.stringify({ version: 1, settings: { aiDifficulty: 'expert', aiSpeed: 'instant', aiExplain: 'off', timerTickSound: false } });
    const out = parseSave(raw).settings;
    expect(out.aiDifficulty).toBe('expert');
    expect(out.aiSpeed).toBe('instant');
    expect(out.aiExplain).toBe('off');
    expect(out.timerTickSound).toBe(false);
  });

  it('an unknown or wrongly-typed stored value falls back per field, never surviving as garbage', () => {
    const raw = JSON.stringify({ version: 1, settings: { aiDifficulty: 'godlike', aiSpeed: 7, aiExplain: null, timerTickSound: 'yes' } });
    const out = parseSave(raw).settings;
    expect(out.aiDifficulty).toBe(DEFAULT_SETTINGS.aiDifficulty);
    expect(out.aiSpeed).toBe(DEFAULT_SETTINGS.aiSpeed);
    expect(out.aiExplain).toBe(DEFAULT_SETTINGS.aiExplain);
    expect(out.timerTickSound).toBe(DEFAULT_SETTINGS.timerTickSound);
  });

  it('a save written before these settings existed gains the defaults', () => {
    const out = parseSave(JSON.stringify({ version: 1, settings: { muted: true } })).settings;
    expect(out.aiDifficulty).toBe(DEFAULT_SETTINGS.aiDifficulty);
    expect(out.timerTickSound).toBe(DEFAULT_SETTINGS.timerTickSound);
  });
});

describe('sanitize progress at the persistence boundary', () => {
  it('replaces a corrupt progress block field by field instead of merging it through', () => {
    const raw = JSON.stringify({
      version: 1,
      progress: { lastSeed: 'oops', tutorialCompleted: 'yes', gamesStarted: 'oops', headToHead: null },
    });
    expect(parseSave(raw).progress).toEqual(DEFAULT_PROGRESS);
  });

  it('keeps a valid progress block intact', () => {
    const progress = { lastSeed: 99, tutorialCompleted: true, gamesStarted: 4, headToHead: { cida: { wins: 2, losses: 3 } } };
    expect(parseSave(JSON.stringify({ version: 1, progress })).progress).toEqual(progress);
  });

  it('drops unknown personality keys and defaults a malformed tally without losing the others', () => {
    const progress = {
      headToHead: { cida: { wins: 2, losses: 1 }, ghost: { wins: 9, losses: 9 }, ze: { wins: 'x', losses: 2 } },
    };
    expect(parseSave(JSON.stringify({ version: 1, progress })).progress.headToHead).toEqual({
      cida: { wins: 2, losses: 1 },
      ze: { wins: 0, losses: 2 },
    });
  });

  it('refuses negative and non-integer counters', () => {
    const progress = { gamesStarted: -1, headToHead: { cida: { wins: -2, losses: 1.5 } } };
    expect(parseSave(JSON.stringify({ version: 1, progress })).progress).toEqual({
      ...DEFAULT_PROGRESS,
      headToHead: { cida: { wins: 0, losses: 0 } },
    });
  });

  it('resets a non-object progress block instead of spreading its characters', () => {
    expect(parseSave(JSON.stringify({ version: 1, progress: 'oops' })).progress).toEqual(DEFAULT_PROGRESS);
    expect(parseSave(JSON.stringify({ version: 1, progress: [1, 2] })).progress).toEqual(DEFAULT_PROGRESS);
  });

  it('clamps stored volumes to 0-100 and defaults non-boolean switches', () => {
    const settings = { sfxVolume: 999, musicVolume: -20, muted: 'yes', largeText: 1, locale: 'xx' };
    const out = parseSave(JSON.stringify({ version: 1, settings })).settings;
    expect(out.sfxVolume).toBe(100);
    expect(out.musicVolume).toBe(0);
    expect(out.muted).toBe(DEFAULT_SETTINGS.muted);
    expect(out.largeText).toBe(DEFAULT_SETTINGS.largeText);
    expect(out.locale).toBe(DEFAULT_SETTINGS.locale);
  });

  it('sanitizes the legacy settings key during migration', () => {
    const storage = memoryStorage({ [OLD_SETTINGS_KEY]: JSON.stringify({ aiSpeed: 'warp', sfxVolume: 999, muted: 'yes' }) });
    const { settings } = loadSave(storage, {});
    expect(settings.aiSpeed).toBe(DEFAULT_SETTINGS.aiSpeed);
    expect(settings.sfxVolume).toBe(100);
    expect(settings.muted).toBe(DEFAULT_SETTINGS.muted);
  });

  it('the reported reproduction — gamesStarted "oops", headToHead null, aiSpeed "warp", volume 999', () => {
    const raw = JSON.stringify({
      version: 1,
      settings: { aiSpeed: 'warp', sfxVolume: 999 },
      progress: { gamesStarted: 'oops', headToHead: null },
    });
    const save = parseSave(raw);
    expect(save.progress).toEqual(DEFAULT_PROGRESS);
    expect(save.settings.aiSpeed).toBe(DEFAULT_SETTINGS.aiSpeed);
    expect(save.settings.sfxVolume).toBe(100);
  });
});

describe('storeSave / clearSave', () => {
  it('round-trips through storage', () => {
    const storage = memoryStorage();
    const save: Save = { version: 1, settings: { ...DEFAULT_SETTINGS, muted: true }, progress: { ...DEFAULT_PROGRESS }, cosmetics: { ...DEFAULT_COSMETICS } };
    storeSave(save, storage);
    expect(loadSave(storage)).toEqual(save);
  });

  it('clearing removes the pre-v1 key too, so the migration cannot resurrect wiped settings', () => {
    const storage = memoryStorage({
      [SAVE_KEY]: JSON.stringify({ version: 1, settings: DEFAULT_SETTINGS, progress: DEFAULT_PROGRESS, cosmetics: DEFAULT_COSMETICS }),
      [OLD_SETTINGS_KEY]: JSON.stringify({ muted: true }),
    });
    clearSave(storage);
    expect(storage.getItem(SAVE_KEY)).toBeNull();
    expect(storage.getItem(OLD_SETTINGS_KEY)).toBeNull();
    expect(loadSave(storage).settings.muted).toBe(false);
  });
});

/**
 * A11Y-001: a preference the platform already knows the answer to. Asking a player who has set
 * "reduce motion" system-wide to find the same switch in a game's settings menu is a barrier made
 * of navigation. First run only — a stored save always wins.
 */
describe('systemSettings (first-run platform defaults)', () => {
  it('mirrors the OS reduced-motion preference', () => {
    expect(systemSettings({ reducedMotion: true }).reducedMotion).toBe(true);
    expect(systemSettings({ reducedMotion: false }).reducedMotion).toBe(false);
    expect(systemSettings({}).reducedMotion).toBe(false); // unknown means "no", never "yes"
  });

  it('leaves the shipped language alone — pt-BR is a product default, not a guess', () => {
    expect(systemSettings({ reducedMotion: true }).locale).toBeUndefined();
    expect(loadSave(memoryStorage(), { reducedMotion: true }).settings.locale).toBe('pt');
  });

  it('applies to a first run, and never to an existing save', () => {
    expect(loadSave(memoryStorage(), { reducedMotion: true }).settings.reducedMotion).toBe(true);

    const stored: Save = { version: 1, settings: { ...DEFAULT_SETTINGS, reducedMotion: false }, progress: DEFAULT_PROGRESS, cosmetics: DEFAULT_COSMETICS };
    const storage = memoryStorage({ [SAVE_KEY]: JSON.stringify(stored) });
    expect(loadSave(storage, { reducedMotion: true }).settings.reducedMotion).toBe(false);
  });
});
