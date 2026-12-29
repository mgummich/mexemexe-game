import {
  assistStateFor, BLITZ_PRESETS, enterLastBreath, NEW_TEMPO, NO_ASSISTS, NO_RHYTHM, noteTempoTurn,
  noteTurnTaken, noteTurnUsed, spendClock, startTurn, TEMPO_DEFAULTS, TEMPO_HEAT,
  TEMPO_START_CLOCK_MS, TEMPO_WARN_MS, usePanic, useTempo,
  type AssistState, type Assists, type BlitzDifficulty, type Rhythm, type TempoAbility,
  type TempoState, type TurnClock,
} from './timing';

/** What the local clock reaching zero turned into. */
export type TimeUp =
  /** One extra window was granted and the turn goes on. */
  | 'lastBreath'
  /** Blitz: the turn is lost, the match is not. */
  | 'turnLost'
  /** Tempo: the clock was survival, so the match is lost. */
  | 'matchLost';

/**
 * The clock one match is played on, as the local seat sees it. One instance per match, so nothing
 * about a finished match can reach the next one.
 *
 * A local Blitz or Tempo match has no server, so this decides when the turn ends. Online it only
 * follows the server's clock (`follow`), and every local decision below refuses.
 *
 * The arithmetic is `timing.ts`; this holds the running state and the order the steps happen in.
 * No `Date`: the caller passes `now`. Fields are read by the scene and written only here.
 */
export class MatchClock {
  /** Instant the running turn ends, or null when no turn is on the clock. */
  deadlineAt: number | null = null;
  /** This turn's full allowance, including anything granted to it. 0 in an untimed match. */
  budgetMs = 0;
  warnMs = 0;
  /** Blitz turn length, or 0 outside a local Blitz match. */
  blitzMs = 0;
  /** What is left of the local seat's survival clock, or 0 outside a local Tempo match. */
  tempoMs = 0;
  tempo: TempoState = NEW_TEMPO;
  rhythm: Rhythm = NO_RHYTHM;
  assists: Assists = NO_ASSISTS;
  private assistState: AssistState = assistStateFor(NO_ASSISTS);
  private lastBreathTaken = false;

  /** The difficulty sets how strong each assist is; the two switches decide whether it is there at
   * all. Only `custom` reads `customTurnMs`. */
  static blitz(
    difficulty: BlitzDifficulty,
    options: { customTurnMs: number; panic: boolean; lastBreath: boolean },
  ): MatchClock {
    const preset = BLITZ_PRESETS[difficulty];
    const clock = new MatchClock();
    clock.blitzMs = difficulty === 'custom' ? options.customTurnMs : preset.turnMs;
    clock.budgetMs = clock.blitzMs;
    // The back half of the turn, whatever the difficulty: a fixed 4s would be the whole of an
    // Expert turn and a third of an Easy one.
    clock.warnMs = Math.round(clock.blitzMs * 0.5);
    clock.assists = {
      ...NO_ASSISTS,
      panicMs: options.panic ? preset.assists.panicMs : 0,
      panicUses: options.panic ? preset.assists.panicUses : 0,
      lastBreathMs: options.lastBreath ? preset.assists.lastBreathMs : 0,
    };
    clock.assistState = assistStateFor(clock.assists);
    return clock;
  }

  /** A personal clock like Time Attack, but nothing tops it up on its own: Recover is the
   * increment, and it has to be earned. */
  static tempo(): MatchClock {
    const clock = new MatchClock();
    clock.tempoMs = TEMPO_START_CLOCK_MS;
    clock.warnMs = TEMPO_WARN_MS;
    return clock;
  }

  /** Whether this clock decides the turn, rather than a server or nobody. */
  get local(): boolean {
    return this.blitzMs > 0 || this.tempoMs > 0;
  }

  get panicLeft(): number {
    return this.assistState.panicLeft;
  }

  /** ms left in the running turn, or null when none is timed. Never negative. */
  msLeft(now: number): number | null {
    return this.deadlineAt === null ? null : Math.max(0, this.deadlineAt - now);
  }

  /** Online: take over what the server just said about the running turn. */
  follow(turn: { deadlineAt: number | null; budgetMs: number; warnMs: number }): void {
    this.deadlineAt = turn.deadlineAt;
    this.budgetMs = turn.budgetMs;
    this.warnMs = turn.warnMs;
  }

  /** A turn began. Only the human's is timed: an AI seat has its own pace. Budget and Last Breath
   * are per turn, so an extended turn hands neither on. */
  beginTurn(now: number, isLocalSeat: boolean): void {
    if (!this.local) return;
    this.budgetMs = this.tempoMs > 0 ? this.tempoMs : this.blitzMs;
    this.deadlineAt = isLocalSeat ? now + this.budgetMs : null;
    this.lastBreathTaken = false;
  }

  /** Give the running local turn back time it could not be played in: an animation, a pause. */
  extend(ms: number): void {
    if (this.local && this.deadlineAt !== null) this.deadlineAt += ms;
  }

  /** The local clock reached zero. Last Breath comes first, granted by the clock rather than by a
   * press, and once per turn so it cannot chain into a turn that never ends. */
  timeUp(now: number): TimeUp {
    if (this.tempoMs > 0) {
      // Tempo's Last Breath costs Tempo: the same conversion Recover makes, so a seat that banked
      // power survives and one that spent it all on Surge does not.
      const saved = this.lastBreathTaken ? null : useTempo(this.tempo, TEMPO_DEFAULTS, 'recover');
      if (saved?.granted) {
        this.tempo = saved.state;
        this.tempoMs = saved.clockMs;
        this.budgetMs = saved.clockMs;
        this.deadlineAt = now + saved.clockMs;
        this.lastBreathTaken = true;
        return 'lastBreath';
      }
      this.tempoMs = 0;
      this.deadlineAt = null;
      return 'matchLost';
    }
    if (enterLastBreath(this.turn(), this.assists).entered) {
      this.deadlineAt = now + this.assists.lastBreathMs;
      this.lastBreathTaken = true;
      return 'lastBreath';
    }
    // Before the deadline is cleared: a turn the clock took is exactly the one that breaks the
    // streak, and without a deadline the fold is a no-op.
    this.noteRhythm(now);
    this.deadlineAt = null;
    return 'turnLost';
  }

  /** Spend one Panic Button. False, with nothing changed, when there is none to spend. */
  panic(): boolean {
    const result = usePanic(this.turn(), this.assistState, this.assists);
    if (!result.granted) return false;
    this.assistState = result.state;
    this.budgetMs = result.clock.budgetMs;
    this.extend(this.assists.panicMs);
    return true;
  }

  /** Spend Tempo on an ability. False, with nothing changed, when the domain refuses it. */
  spendTempo(ability: TempoAbility): boolean {
    if (this.tempoMs <= 0) return false;
    const result = useTempo(this.tempo, TEMPO_DEFAULTS, ability);
    if (!result.granted) return false;
    this.tempo = result.state;
    // Clock, budget and deadline move together: the turn is charged `budget - left`, so a deadline
    // moved alone would refund the time already spent on this turn as well.
    this.tempoMs += result.clockMs;
    this.budgetMs += result.clockMs;
    this.extend(result.clockMs);
    return true;
  }

  /**
   * Fold one decision into Perfect Rhythm. An untimed turn leaves the streak alone. Time Attack has
   * no per-turn budget to take a fraction of, so it passes its increment: a turn that paid for
   * itself is a turn in rhythm.
   */
  noteRhythm(now: number, incrementMs?: number): void {
    const left = this.msLeft(now);
    if (left === null || this.budgetMs <= 0) return;
    this.rhythm = incrementMs === undefined
      ? noteTurnTaken(this.rhythm, startTurn(0, this.budgetMs), left)
      : noteTurnUsed(this.rhythm, this.budgetMs - left, incrementMs);
  }

  /**
   * Charge one completed Tempo turn to the clock, and fold what it was into Tempo, Heat and Surge.
   * After `noteRhythm`, whose streak it reads.
   */
  noteTempoTurn(now: number, turn: { played: boolean; closeCall: boolean }): void {
    const left = this.msLeft(now);
    if (this.tempoMs <= 0 || left === null) return;
    // At least 1 ms: a turn finished on the last instant was still finished, and 0 means "not a
    // Tempo match".
    this.tempoMs = Math.max(1, spendClock(this.tempoMs, Math.max(0, this.budgetMs - left), 0).clockMs);
    this.tempo = noteTempoTurn(this.tempo, TEMPO_DEFAULTS, TEMPO_HEAT, {
      ...turn,
      inRhythm: this.rhythm.streak > 0,
      clockShare: this.tempoMs / TEMPO_START_CLOCK_MS,
    });
  }

  /** The running turn as the timing domain takes it. This tracks a deadline, so only whether a turn
   * is running, its budget and its breath are meaningful. */
  private turn(): TurnClock {
    return {
      startedAt: this.deadlineAt === null ? null : 0,
      budgetMs: this.budgetMs,
      bonusClaimed: false,
      lastBreathUsed: this.lastBreathTaken,
    };
  }
}
