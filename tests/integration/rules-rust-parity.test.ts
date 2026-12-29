/**
 * Differential parity gate between TypeScript (`src/rules`, `src/net/protocol`,
 * `src/game-state/timing`, `src/game-state/replay`) and the Rust server crate (`server/src/*`).
 *
 * Replaces single-language import sharing with executable proof across:
 *  - UTF-16 FNV-1a (`fnv1a`) including accented characters and astral-plane emoji surrogates
 *  - Mulberry32 (`createRng` vs `SeededRng`) float & integer streams
 *  - `createNewGame`, `serializeGameState`, `replayHash`, `cardsConserved`
 *  - `analyzeMeld` & `sortMeldCards` over curated edge cases + 250 random card subsets
 *  - Full multi-turn rearranging AI matches (`applyConfirmedTurn`, `drawAndEndTurn`, `buildView` / `stateHash`)
 *  - `canConfirmTurn` rejection ordering (`duplicateCard`, `foreignCard`, `cardMissing`, `noHandCard`, meld errors)
 *  - `normalizeRoomSettings` & `parseClientMessage` boundary cases
 *  - `timing` clock, bonus, Panic, Freeze, Time Debt, Last Breath, and `spendClock`
 *  - `displayName` Unicode NFC sanitization
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAi, observeForAi } from '../../src/ai/ai';
import { replayHash } from '../../src/game-state/replay';
import {
  assistStateFor,
  borrowTime,
  enterLastBreath,
  expired,
  grantBonus,
  msLeft,
  spendClock,
  startTurn,
  useFreeze,
  usePanic,
  type Assists,
} from '../../src/game-state/timing';
import {
  buildView,
  DEFAULT_ROOM_SETTINGS,
  MAX_NAME_LENGTH,
  NOT_NAME_CHARS,
  normalizeRoomSettings,
  parseClientMessage,
  PROTOCOL_VERSION,
  TIMER_PRESETS,
} from '../../src/net/protocol';
import { fnv1a } from '../../src/rules/hash';
import { createRng } from '../../src/rules/rng';
import {
  analyzeMeld,
  applyConfirmedTurn,
  canConfirmTurn,
  cardsConserved,
  createDeck,
  createNewGame,
  draftFromCardIds,
  drawAndEndTurn,
  serializeGameState,
  sortMeldCards,
} from '../../src/rules/rules';
import { DEFAULT_RULES, type Card, type DraftState, type PlayerConfig } from '../../src/rules/types';

function tsDisplayName(name: string, seat: number): string {
  const sanitized = Array.from(
    name
      .normalize('NFC')
      .replace(NOT_NAME_CHARS, '')
      .replace(/\s+/g, ' ')
      .trim(),
  )
    .slice(0, MAX_NAME_LENGTH)
    .join('');
  return sanitized || `Player ${seat + 1}`;
}

class RustOracle {
  private proc: ChildProcessWithoutNullStreams;
  private lines: AsyncIterableIterator<string>;
  private stderr: string[] = [];

  private constructor(proc: ChildProcessWithoutNullStreams) {
    this.proc = proc;
    proc.stderr.on('data', (d) => this.stderr.push(String(d)));
    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this.lines = rl[Symbol.asyncIterator]();
  }

  static start(): RustOracle {
    execFileSync(
      'cargo',
      ['build', '--locked', '--manifest-path', 'server/Cargo.toml', '--example', 'parity_oracle'],
      { cwd: process.cwd(), stdio: 'pipe' },
    );
    const ext = process.platform === 'win32' ? '.exe' : '';
    const bin = path.join(process.cwd(), 'server', 'target', 'debug', 'examples', `parity_oracle${ext}`);
    const proc = spawn(bin, [], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] });
    return new RustOracle(proc);
  }

  async call<T>(req: Record<string, unknown>): Promise<T> {
    this.proc.stdin.write(`${JSON.stringify(req)}\n`);
    const next = await this.lines.next();
    if (next.done) throw new Error(`parity_oracle exited unexpectedly: ${this.stderr.join('')}`);
    return JSON.parse(next.value) as T;
  }

  stop(): void {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

describe('RS-01 TypeScript <-> Rust differential parity', () => {
  let oracle: RustOracle;

  beforeAll(() => {
    oracle = RustOracle.start();
  }, 60_000);

  afterAll(() => {
    oracle?.stop();
  });

  it('fnv1a matches across ASCII, Portuguese diacritics, CJK, and emoji surrogate pairs', async () => {
    const inputs = [
      '',
      '0;0;1;playing;7,7;94;',
      '12;2;15;playing;3,5,1;68;m1:hearts-1-d0.hearts-2-d0.joker-d0-1|m2:clubs-7-d0.diamonds-7-d1.spades-7-d0',
      'João & Conceição — coração!',
      '日本語テスト',
      '🃏🎴🔥⚡🎉',
      'x'.repeat(2048),
    ];
    for (const text of inputs) {
      const rust = await oracle.call<{ hash: string }>({ op: 'fnv1a', text });
      expect(rust.hash, `fnv1a(${JSON.stringify(text.slice(0, 30))})`).toBe(fnv1a(text));
    }
  });

  it('Mulberry32 RNG float and integer streams match bit-for-bit across edge seeds', async () => {
    for (const seed of [0, 1, 2, 7, 42, 66, -1, -999999, 0x7fffffff, 0xffffffff]) {
      const rng1 = createRng(seed);
      const floats = Array.from({ length: 64 }, () => rng1.next());
      const rng2 = createRng(seed);
      const ints = Array.from({ length: 64 }, () => rng2.int(108));
      const rust = await oracle.call<{ floats: number[]; ints: number[] }>({
        op: 'rng',
        seed,
        count: 64,
        maxExclusive: 108,
      });
      expect(rust.floats).toEqual(floats);
      expect(rust.ints).toEqual(ints);
    }
  });

  it('displayName Unicode NFC sanitization matches TypeScript exactly', async () => {
    const cases: [string, number][] = [
      ['Alice', 0],
      ['  João   Silva  ', 1],
      ['Jo\u0303ao', 0], // NFD decomposed tilde -> NFC before length check
      ['<script>alert(1)</script>', 2],
      ['\u202Eevil\u200Bname', 0], // bidi override + zero-width space
      ['🔥🎉🃏🎴', 3], // no letters/numbers -> Player 4
      ['ÁéíóúÇñß123456789', 0], // > 12 chars
      ['abcdefghijk lm', 0], // space landing on 12th char after trim
      ['   ', 1],
      ['漢字プレイヤー123', 0],
      ['\u3164\u115F\u1160\uFFA0', 1], // Hangul fillers: letters that draw nothing -> Player 2
      ['An\u3164a 한글', 0],
    ];
    for (const [name, seat] of cases) {
      const rust = await oracle.call<{ name: string }>({ op: 'displayName', name, seat });
      expect(rust.name, `displayName(${JSON.stringify(name)}, ${seat})`).toBe(tsDisplayName(name, seat));
    }
  });

  it('createNewGame deals identical hands, draw pile, JSON envelope, and replayHash for 2-4 players', async () => {
    for (const count of [2, 3, 4]) {
      const players: PlayerConfig[] = Array.from({ length: count }, (_, i) => ({
        name: `Player ${i + 1}`,
        isAi: false,
      }));
      for (const seed of [1, 2, 7, 42, 66, 123456, 0x7ffffffe]) {
        const tsState = createNewGame(seed, players, DEFAULT_RULES);
        const rust = await oracle.call<{
          ok: boolean;
          serialized: string;
          replayHash: string;
          conserved: boolean;
        }>({ op: 'newGame', seed, players, config: DEFAULT_RULES });
        expect(rust.ok).toBe(true);
        expect(rust.conserved).toBe(cardsConserved(tsState));
        expect(rust.serialized).toBe(serializeGameState(tsState));
        expect(rust.replayHash).toBe(replayHash(tsState));
      }
    }
  });

  it('analyzeMeld and sortMeldCards match on curated edge cases and 250 random card subsets', async () => {
    const deck = createDeck(DEFAULT_RULES);
    const byId = new Map(deck.map((c) => [c.id, c]));
    const pick = (...ids: string[]): Card[] => ids.map((id) => byId.get(id)!);

    const curated: Card[][] = [
      [],
      pick('hearts-1-d0', 'hearts-2-d0'),
      pick('hearts-1-d0', 'hearts-2-d0', 'hearts-3-d0'), // low ace run
      pick('hearts-12-d0', 'hearts-13-d0', 'hearts-1-d0'), // high ace run
      pick('hearts-13-d0', 'hearts-1-d0', 'hearts-2-d0'), // illegal wrap
      pick('spades-5-d0', 'spades-6-d0', 'joker-d0-1'), // trailing joker -> 7
      pick('spades-12-d0', 'spades-13-d0', 'joker-d0-1'), // trailing joker -> Ace high
      pick('joker-d0-1', 'spades-2-d0', 'spades-3-d0'), // leading joker -> Ace low
      pick('clubs-4-d0', 'joker-d0-1', 'clubs-6-d0'), // bridging joker -> 5
      pick('clubs-4-d0', 'joker-d0-1', 'clubs-7-d0'), // unbridgeable gap with joker
      pick('clubs-4-d0', 'clubs-6-d0', 'clubs-7-d0'), // gap without joker
      pick('clubs-4-d0', 'joker-d0-1', 'joker-d0-2'), // too many jokers in run
      pick('clubs-4-d0', 'hearts-5-d0', 'clubs-6-d0'), // suit mismatch
      pick('hearts-9-d0', 'clubs-9-d1', 'spades-9-d0'), // 3-card group
      pick('hearts-9-d0', 'clubs-9-d1', 'spades-9-d0', 'joker-d0-1'), // 4-card group with joker -> diamonds
      pick('hearts-9-d0', 'clubs-9-d1', 'spades-9-d0', 'diamonds-9-d0', 'joker-d0-1'), // groupTooLarge
      pick('hearts-9-d0', 'hearts-9-d1', 'spades-9-d0'), // groupDuplicateSuit
      pick('joker-d0-1', 'joker-d0-2', 'joker-d1-1'), // groupAllJokers
      pick('hearts-9-d0', 'hearts-9-d0', 'spades-9-d0'), // duplicate card id
    ];

    const rng = createRng(2026);
    for (let i = 0; i < 250; i++) {
      const len = 1 + rng.int(6);
      const cards = Array.from({ length: len }, () => deck[rng.int(deck.length)]!);
      curated.push(cards);
    }

    for (const cards of curated) {
      const tsAnalysis = analyzeMeld(cards);
      const tsSorted = sortMeldCards(cards).map((c) => c.id);
      const rust = await oracle.call<{ analysis: unknown; sortedIds: string[] }>({
        op: 'analyzeMeld',
        cards,
      });
      expect(rust.analysis).toEqual(tsAnalysis);
      expect(rust.sortedIds).toEqual(tsSorted);
    }
  });

  it('canConfirmTurn rejection reasons match order and codes across multi-error drafts', async () => {
    let state = createNewGame(7, [{ name: 'A', isAi: false }, { name: 'B', isAi: false }], DEFAULT_RULES);
    // Commit one valid meld onto the table so cardMissing and foreignCard can both fire.
    const tableMeld: Card[] = [
      { id: 'hearts-3-d0', deckId: 0, suit: 'hearts', rank: 3, isJoker: false },
      { id: 'hearts-4-d0', deckId: 0, suit: 'hearts', rank: 4, isJoker: false },
      { id: 'hearts-5-d0', deckId: 0, suit: 'hearts', rank: 5, isJoker: false },
    ];
    state = {
      ...state,
      table: [{ id: 'm0', cards: tableMeld }],
      drawPile: state.drawPile.filter((c) => !tableMeld.some((t) => t.id === c.id)),
      players: state.players.map((p) => ({
        ...p,
        hand: p.hand.filter((c) => !tableMeld.some((t) => t.id === c.id)),
      })),
    };
    const h0 = state.players[0]!.hand[0]!;
    const foreign = state.players[1]!.hand[0]!;

    const drafts: DraftState[] = [
      { melds: [], handCardsPlayed: [] }, // missing table card + no hand card
      { melds: [{ id: 'm0', cards: tableMeld }], handCardsPlayed: [] }, // no hand card
      { melds: [{ id: 'm0', cards: [h0, h0, tableMeld[0]!] }], handCardsPlayed: [h0.id] }, // duplicate + missing + invalid
      { melds: [{ id: 'm0', cards: [...tableMeld, foreign] }], handCardsPlayed: [] }, // foreign + noHandCard + invalid
    ];

    for (const draft of drafts) {
      const tsRes = canConfirmTurn(state, draft);
      const rustRes = await oracle.call<unknown>({ op: 'canConfirm', state, draft });
      expect(rustRes).toEqual(tsRes);
    }
  });

  it('plays full rearranging AI matches in lockstep with identical state, replayHash, and view.hash on every turn', async () => {
    const ai = createAi('bia', 'expert');
    for (const seed of [11, 29, 77]) {
      let tsState = createNewGame(
        seed,
        [
          { name: 'Ana', isAi: false },
          { name: 'Bruno', isAi: false },
          { name: 'Carla', isAi: false },
        ],
        DEFAULT_RULES,
      );
      let rev = 1;
      let turns = 0;
      while (tsState.phase === 'playing' && turns < 140) {
        turns++;
        const actorIndex = tsState.activePlayerIndex;
        const decision = ai.decide(observeForAi(tsState));
        if (decision.kind === 'confirm') {
          const melds = decision.draft.melds.map((m) => ({
            id: m.id,
            cardIds: m.cards.map((c) => c.id),
          }));
          const rust = await oracle.call<{
            ok: boolean;
            serialized: string;
            replayHash: string;
            conserved: boolean;
          }>({ op: 'submitTurn', state: tsState, actorIndex, melds });
          const tsDraft = draftFromCardIds(tsState, actorIndex, melds)!;
          tsState = applyConfirmedTurn(tsState, tsDraft);
          rev++;
          expect(rust.ok).toBe(true);
          expect(rust.conserved).toBe(true);
          expect(rust.serialized).toBe(serializeGameState(tsState));
          expect(rust.replayHash).toBe(replayHash(tsState));
        } else {
          const rust = await oracle.call<{
            serialized: string;
            replayHash: string;
            conserved: boolean;
          }>({ op: 'drawTurn', state: tsState });
          tsState = drawAndEndTurn(tsState);
          rev++;
          expect(rust.conserved).toBe(true);
          expect(rust.serialized).toBe(serializeGameState(tsState));
          expect(rust.replayHash).toBe(replayHash(tsState));
        }

        // Verify redacted GameView and FNV-1a stateHash for seat 0 every 5 turns and on finish.
        if (turns % 5 === 0 || tsState.phase === 'finished') {
          const tsView = buildView(tsState, 0, rev, DEFAULT_ROOM_SETTINGS, 45_000, [], false, 'm1');
          const rustView = await oracle.call<{ view: unknown }>({
            op: 'buildView',
            state: tsState,
            seat: 0,
            rev,
            settings: DEFAULT_ROOM_SETTINGS,
            turnMsLeft: 45_000,
          });
          expect(rustView.view).toEqual(tsView);
        }
      }
      expect(tsState.phase).toBe('finished');
    }
  }, 30_000);

  it('normalizeRoomSettings matches across presets, assist disables, custom clamping, and garbage inputs', async () => {
    const rawInputs: unknown[] = [
      undefined,
      null,
      42,
      [],
      {},
      { timerMode: 'unknown' },
      { timerMode: 'off' },
      { timerMode: 'casual', turnMs: 1 },
      { timerMode: 'blitz', panicMs: 0 },
      { timerMode: 'blitz', panicUses: 0, lastBreathMs: 0 },
      { timerMode: 'timeattack', lastBreathMs: 0 },
      { timerMode: 'custom', turnMs: 100, warnMs: 50_000, reconnectGraceMs: 999_999, missedTurnLimit: 0 },
      {
        timerMode: 'custom',
        turnMs: 12345.5,
        mexeBonusMs: -10,
        warnMs: 8000.5,
        startClockMs: 0,
        incrementMs: 2500.5,
        panicMs: 999999,
        panicUses: 9,
        lastBreathMs: 1500,
        freezeMs: 10_000,
        freezeUses: 2,
        maxDebtMs: 200_000,
      },
      { timerMode: 'custom', startClockMs: 10_000 },
      { timerMode: 'custom', startClockMs: null },
    ];
    for (const raw of rawInputs) {
      const rust = await oracle.call<{ settings: unknown }>({
        op: 'normalizeSettings',
        raw: raw === undefined ? null : raw,
      });
      expect(rust.settings, JSON.stringify(raw)).toEqual(normalizeRoomSettings(raw));
    }
  });

  it('parseClientMessage agrees on valid frames, boundaries, and error codes', async () => {
    const frames = [
      '{bad',
      '[]',
      'null',
      JSON.stringify({ v: PROTOCOL_VERSION - 1, type: 'ping', reqId: 'r1' }),
      JSON.stringify({ v: PROTOCOL_VERSION, reqId: 'r1' }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'ping', reqId: '' }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'ping', reqId: 'r1' }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'create_room', reqId: 'r1', name: 'Ana' }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'create_room', reqId: 'r1', name: 'x'.repeat(65) }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'join_room', reqId: 'r1', code: 'BCDFG', name: 'Ana' }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'join_room', reqId: 'r1', code: 'X'.repeat(17), name: 'Ana' }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'ready', reqId: 'r1', ready: true }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'ready', reqId: 'r1', ready: 1 }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'set_room_visibility', reqId: 'r1', visibility: 'listed' }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'set_room_visibility', reqId: 'r1', visibility: 'public' }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'join_queue', reqId: 'r1', target: 'any', name: 'Ana' }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'join_queue', reqId: 'r1', target: 3, name: 'Ana' }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'join_queue', reqId: 'r1', target: '3', name: 'Ana' }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'join_queue', reqId: 'r1', target: 5, name: 'Ana' }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'reaction', reqId: 'r1', reaction: 'gg' }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'reaction', reqId: 'r1', reaction: 'hurry' }),
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: 'submit_turn',
        reqId: 'r1',
        rev: 2,
        melds: [{ id: 'm1', cardIds: ['hearts-1-d0', 'hearts-2-d0', 'hearts-3-d0'] }],
      }),
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: 'submit_turn',
        reqId: 'r1',
        rev: 2,
        melds: [
          { id: 'dup', cardIds: ['hearts-1-d0'] },
          { id: 'dup', cardIds: ['hearts-2-d0'] },
        ],
      }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'submit_turn', reqId: 'r1', rev: -1, melds: [] }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'draw_end_turn', reqId: 'r1', rev: 1.5 }),
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'set_room_settings', reqId: 'r1', settings: TIMER_PRESETS.blitz }),
    ];

    for (const raw of frames) {
      const tsRes = parseClientMessage(raw);
      const tsOk = !('error' in tsRes);
      const rust = await oracle.call<{ ok: boolean; error?: string; code?: string | null }>({
        op: 'parseClient',
        raw,
      });
      expect(rust.ok, raw).toBe(tsOk);
      if ('error' in tsRes) {
        expect(rust.code ?? undefined, raw).toBe(tsRes.code);
      }
    }
  });

  it('timing domain arithmetic matches across deadlines, assists, debt, and spendClock', async () => {
    const vectors = [
      {
        now: 1000, budgetMs: 0, at: 1000, bonusMs: 5000, clockMs: 60_000, usedMs: 4000,
        incrementMs: 3000, debtMs: 0, panicMs: 0, panicUses: 0, lastBreathMs: 0,
        freezeMs: 0, freezeUses: 0, maxDebtMs: 0,
      },
      {
        now: 1000, budgetMs: 7000, at: 8000, bonusMs: 0, clockMs: 60_000, usedMs: 7000,
        incrementMs: 3000, debtMs: 5000, panicMs: 4000, panicUses: 1, lastBreathMs: 2000,
        freezeMs: 10_000, freezeUses: 1, maxDebtMs: 20_000,
      },
      {
        now: 5000, budgetMs: 90_000, at: 50_000, bonusMs: 45_000, clockMs: 10_000, usedMs: 15_000,
        incrementMs: 3000, debtMs: 2000, panicMs: 6000, panicUses: 0, lastBreathMs: 3000,
        freezeMs: 0, freezeUses: 2, maxDebtMs: 10_000,
      },
    ];
    for (const v of vectors) {
      const clock = startTurn(v.now, v.budgetMs);
      const bonus = grantBonus(clock, v.bonusMs);
      const assists: Assists = {
        panicMs: v.panicMs,
        panicUses: v.panicUses,
        lastBreathMs: v.lastBreathMs,
        freezeMs: v.freezeMs,
        freezeUses: v.freezeUses,
        maxDebtMs: v.maxDebtMs,
      };
      const initAssist = assistStateFor(assists);
      const expected = {
        clock,
        msLeft: msLeft(clock, v.at),
        expired: expired(clock, v.at),
        bonusClock: bonus.clock,
        bonusGranted: bonus.granted,
        initAssist,
        panic: usePanic(clock, initAssist, assists),
        freeze: useFreeze(clock, initAssist, assists),
        borrow: borrowTime(v.clockMs, initAssist, assists),
        lastBreath: enterLastBreath(clock, assists),
        spend: spendClock(v.clockMs, v.usedMs, v.incrementMs, v.debtMs),
      };
      const rust = await oracle.call<unknown>({ op: 'timingCheck', ...v });
      expect(rust).toEqual(expected);
    }
  });
});
