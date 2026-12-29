import { describe, expect, it } from 'vitest';
import { MatchClock } from '../src/game-state/match-clock';
import { BLITZ_PRESETS, TEMPO_DEFAULTS, TEMPO_START_CLOCK_MS } from '../src/game-state/timing';

/** A start instant unlike 0, so a method that forgets the caller's `now` cannot pass by luck. */
const T0 = 1_000_000;
const ALL_ASSISTS = { customTurnMs: 20_000, panic: true, lastBreath: true };

function blitzTurn(options = ALL_ASSISTS): MatchClock {
  const clock = MatchClock.blitz('medium', options);
  clock.beginTurn(T0, true);
  return clock;
}

function tempoTurn(): MatchClock {
  const clock = MatchClock.tempo();
  clock.beginTurn(T0, true);
  return clock;
}

/** Tempo is only earned by playing, so bank it the way a match does. */
function bankTempo(clock: MatchClock, atLeast: number): void {
  while (clock.tempo.tempo < atLeast) {
    clock.beginTurn(T0, true);
    clock.noteRhythm(T0);
    clock.noteTempoTurn(T0, { played: true, closeCall: false });
  }
  clock.beginTurn(T0, true);
}

describe('MatchClock — Blitz', () => {
  const preset = BLITZ_PRESETS.medium;

  it('takes its turn length from the difficulty, and from the player only on custom', () => {
    expect(MatchClock.blitz('hard', ALL_ASSISTS).blitzMs).toBe(BLITZ_PRESETS.hard.turnMs);
    expect(MatchClock.blitz('custom', ALL_ASSISTS).blitzMs).toBe(20_000);
    expect(MatchClock.blitz('custom', ALL_ASSISTS).warnMs).toBe(10_000);
  });

  it('times the local seat only', () => {
    const clock = blitzTurn();
    expect(clock.msLeft(T0 + 1_000)).toBe(preset.turnMs - 1_000);
    clock.beginTurn(T0, false);
    expect(clock.msLeft(T0)).toBeNull();
  });

  it('grants one Last Breath per turn, then the turn is lost and the streak with it', () => {
    const clock = blitzTurn();
    clock.noteRhythm(T0 + 100);
    expect(clock.rhythm.streak).toBe(1);
    clock.beginTurn(T0, true);

    const end = T0 + preset.turnMs;
    expect(clock.timeUp(end)).toBe('lastBreath');
    expect(clock.msLeft(end)).toBe(preset.assists.lastBreathMs);
    expect(clock.timeUp(end + preset.assists.lastBreathMs)).toBe('turnLost');
    expect(clock.deadlineAt).toBeNull();
    expect(clock.rhythm.streak).toBe(0);

    clock.beginTurn(T0, true);
    expect(clock.timeUp(end)).toBe('lastBreath');
  });

  it('panics as often as granted, and an extended turn does not lengthen the next', () => {
    const clock = blitzTurn();
    expect(clock.panic()).toBe(true);
    expect(clock.msLeft(T0)).toBe(preset.turnMs + preset.assists.panicMs);
    expect(clock.budgetMs).toBe(preset.turnMs + preset.assists.panicMs);
    expect(clock.panicLeft).toBe(0);
    expect(clock.panic()).toBe(false);
    clock.beginTurn(T0, true);
    expect(clock.msLeft(T0)).toBe(preset.turnMs);
  });

  it('honours each assist switch on its own', () => {
    const noPanic = blitzTurn({ ...ALL_ASSISTS, panic: false });
    expect(noPanic.panic()).toBe(false);
    expect(noPanic.timeUp(T0)).toBe('lastBreath');
    const noBreath = blitzTurn({ ...ALL_ASSISTS, lastBreath: false });
    expect(noBreath.panic()).toBe(true);
    expect(noBreath.timeUp(T0)).toBe('turnLost');
  });

  it('gives paused time back without counting it as the turn’s own', () => {
    const clock = blitzTurn();
    clock.extend(3_000);
    expect(clock.msLeft(T0 + 3_000)).toBe(preset.turnMs);
    expect(clock.budgetMs).toBe(preset.turnMs);
  });
});

describe('MatchClock — Tempo', () => {
  it('carries what is left of the clock from turn to turn', () => {
    const clock = tempoTurn();
    clock.noteTempoTurn(T0 + 10_000, { played: false, closeCall: false });
    clock.beginTurn(T0, true);
    expect(clock.msLeft(T0)).toBe(TEMPO_START_CLOCK_MS - 10_000);
  });

  it('running out with no Tempo banked loses the match', () => {
    const clock = tempoTurn();
    expect(clock.timeUp(T0 + TEMPO_START_CLOCK_MS)).toBe('matchLost');
    expect(clock.local).toBe(false);
    expect(clock.deadlineAt).toBeNull();
  });

  it('running out with Tempo banked converts it into one Recover', () => {
    const clock = tempoTurn();
    bankTempo(clock, TEMPO_DEFAULTS.recoverCost * 2);
    const banked = clock.tempo.tempo;
    expect(clock.timeUp(T0)).toBe('lastBreath');
    expect(clock.msLeft(T0)).toBe(TEMPO_DEFAULTS.recoverMs);
    expect(clock.tempo.tempo).toBe(banked - TEMPO_DEFAULTS.recoverCost);
    // Still affordable, but a turn has one breath.
    expect(clock.timeUp(T0)).toBe('matchLost');
  });

  it('an ability buys time without refunding what the turn already spent', () => {
    const clock = tempoTurn();
    expect(clock.spendTempo('freeze')).toBe(false);
    bankTempo(clock, TEMPO_DEFAULTS.freezeCost);
    const before = clock.tempoMs;
    expect(clock.spendTempo('freeze')).toBe(true);
    expect(clock.msLeft(T0)).toBe(before + TEMPO_DEFAULTS.freezeMs);
    clock.noteTempoTurn(T0 + 5_000, { played: true, closeCall: false });
    expect(clock.tempoMs).toBe(before + TEMPO_DEFAULTS.freezeMs - 5_000);
  });

  it('a turn finished on the last instant still counts as finished', () => {
    const clock = tempoTurn();
    clock.noteTempoTurn(T0 + TEMPO_START_CLOCK_MS, { played: true, closeCall: true });
    expect(clock.tempoMs).toBe(1);
  });
});

describe('MatchClock — online and untimed', () => {
  it('follows the server and refuses every local decision', () => {
    const clock = new MatchClock();
    clock.follow({ deadlineAt: T0 + 30_000, budgetMs: 30_000, warnMs: 10_000 });
    expect(clock.local).toBe(false);
    clock.beginTurn(T0, true);
    clock.extend(5_000);
    expect(clock.panic()).toBe(false);
    expect(clock.spendTempo('freeze')).toBe(false);
    expect(clock.msLeft(T0)).toBe(30_000);
  });

  it('keeps Time Attack rhythm by the increment rather than half the clock', () => {
    const clock = new MatchClock();
    clock.follow({ deadlineAt: T0 + 60_000, budgetMs: 60_000, warnMs: 10_000 });
    clock.noteRhythm(T0 + 3_000, 3_000);
    expect(clock.rhythm.streak).toBe(1);
    clock.noteRhythm(T0 + 3_001, 3_000);
    expect(clock.rhythm.streak).toBe(0);
  });

  it('an untimed match keeps no rhythm and no clock', () => {
    const clock = new MatchClock();
    clock.beginTurn(T0, true);
    clock.noteRhythm(T0);
    expect(clock.msLeft(T0)).toBeNull();
    expect(clock.rhythm.streak).toBe(0);
  });
});
