import { analyzeMeld, sortMeldCards } from '../rules/rules';
import { SUITS, type Card, type Rank, type Suit } from '../rules/types';
import type { SnapTarget } from './snap';

/**
 * Pure hand-ergonomics helpers for mobile play:
 * 1. Meld-ready hand sorting (`partitionHandMelds` / `sortHandByMelds`) — groups complete valid
 *    runs and trincas at the front of the hand, delegating every legality question to `analyzeMeld`.
 * 2. One-tap complete-meld & unambiguous quick-fit detection (`bestHandMeldContaining`,
 *    `unambiguousTableTarget`) — lets a thumb play a 3-card trinca/run or extend a unique table
 *    meld without 3 separate drags.
 * 3. Overflow edge counts & directional swipe disambiguation (`handOverflowCounts`,
 *    `classifyHandGesture`) — horizontal swipe on an overflowing hand scrolls the rack, upward
 *    pull lifts and drags the card.
 *
 * No Phaser, no DOM, no clock, no randomness. `analyzeMeld` remains the sole legality authority.
 */

export function compareSuitRank(a: Card, b: Card): number {
  if (a.isJoker || b.isJoker) {
    if (a.isJoker && b.isJoker) return a.id.localeCompare(b.id);
    return a.isJoker ? 1 : -1;
  }
  return a.suit!.localeCompare(b.suit!) || a.rank! - b.rank! || a.id.localeCompare(b.id);
}

/** Extract maximal consecutive natural runs (length >= 3, including Q-K-A) from one suit's pool. */
function extractSuitRuns(cards: Card[]): { runs: Card[][]; rest: Card[] } {
  const pool = [...cards].sort((a, b) => a.rank! - b.rank! || a.id.localeCompare(b.id));
  const used = new Set<string>();
  const runs: Card[][] = [];

  // Repeatedly pull a longest consecutive distinct-rank chain from remaining cards of this suit.
  for (;;) {
    const byRank = new Map<number, Card>();
    for (const c of pool) {
      if (!used.has(c.id) && !byRank.has(c.rank!)) byRank.set(c.rank!, c);
    }
    if (byRank.size < 3) break;

    let best: Card[] = [];
    // Check runs starting at rank 1..12, treating Ace (1) also at 14 for Q-K-A high-ace sequences.
    const seqRanks = [...byRank.keys()].sort((a, b) => a - b);
    const extended = byRank.has(1) ? [...seqRanks, 14] : seqRanks;
    let cur: Card[] = [];
    let prev = -99;
    for (const r of extended) {
      const card = byRank.get(r === 14 ? 1 : r)!;
      if (r === prev + 1 && !cur.some((c) => c.id === card.id)) {
        cur.push(card);
      } else {
        if (cur.length >= 3 && cur.length > best.length && analyzeMeld(cur).valid) best = cur;
        cur = [card];
      }
      prev = r;
    }
    if (cur.length >= 3 && cur.length > best.length && analyzeMeld(cur).valid) best = cur;
    if (best.length < 3) break;

    for (const c of best) used.add(c.id);
    runs.push(sortMeldCards(best));
  }

  return { runs, rest: pool.filter((c) => !used.has(c.id)) };
}

/**
 * Greedily partitions a player's hand into disjoint valid melds (`analyzeMeld(g).valid === true`)
 * plus unmatched loose cards. Display-only helper: never mutates state or decides turn legality.
 */
export function partitionHandMelds(hand: readonly Card[]): { groups: Card[][]; loose: Card[] } {
  const groups: Card[][] = [];
  const jokers = hand.filter((c) => c.isJoker).sort(compareSuitRank);
  let remainingNaturals: Card[] = [];

  // 1. Natural runs per suit (3+ consecutive same-suit cards).
  for (const suit of SUITS) {
    const suitCards = hand.filter((c) => !c.isJoker && c.suit === suit);
    const { runs, rest } = extractSuitRuns(suitCards);
    groups.push(...runs);
    remainingNaturals.push(...rest);
  }

  // 2. Natural groups (3-4 distinct suits of the same rank).
  const usedIds = new Set<string>();
  for (let rank = 1 as Rank; rank <= 13; rank = (rank + 1) as Rank) {
    for (;;) {
      const bySuit = new Map<Suit, Card>();
      for (const c of remainingNaturals) {
        if (!usedIds.has(c.id) && c.rank === rank && !bySuit.has(c.suit!)) {
          bySuit.set(c.suit!, c);
        }
      }
      if (bySuit.size < 3) break;
      const candidate = [...bySuit.values()];
      if (!analyzeMeld(candidate).valid) break;
      for (const c of candidate) usedIds.add(c.id);
      groups.push(sortMeldCards(candidate));
    }
  }
  remainingNaturals = remainingNaturals.filter((c) => !usedIds.has(c.id)).sort(compareSuitRank);

  // 3. Pair at most 1 remaining joker per valid 2-natural near-meld (adjacent/1-gap run or pair).
  const freeJokers = [...jokers];
  while (freeJokers.length > 0 && remainingNaturals.length >= 2) {
    const jk = freeJokers[0]!;
    let matched: Card[] | null = null;
    outer: for (let i = 0; i < remainingNaturals.length; i++) {
      for (let k = i + 1; k < remainingNaturals.length; k++) {
        const triple = [remainingNaturals[i]!, remainingNaturals[k]!, jk];
        if (analyzeMeld(triple).valid) {
          matched = triple;
          break outer;
        }
      }
    }
    if (!matched) break;
    freeJokers.shift();
    const drop = new Set(matched.map((c) => c.id));
    remainingNaturals = remainingNaturals.filter((c) => !drop.has(c.id));
    groups.push(sortMeldCards(matched));
  }

  const loose = [...remainingNaturals, ...freeJokers].sort(compareSuitRank);
  return { groups, loose };
}

/**
 * Orders the hand with ready-to-play melds first and returns `groupBreaks` (indices `i` after
 * which a visual meld-divider gap belongs, i.e. the end of each ready meld except the last card).
 */
export function sortHandByMelds(hand: readonly Card[]): { cards: Card[]; groupBreaks: Set<number> } {
  const { groups, loose } = partitionHandMelds(hand);
  const cards: Card[] = [];
  const groupBreaks = new Set<number>();
  for (const g of groups) {
    cards.push(...g);
    if (cards.length < hand.length) groupBreaks.add(cards.length - 1);
  }
  cards.push(...loose);
  return { cards, groupBreaks };
}

/**
 * Finds a complete legal 3+ card meld inside `hand` that includes `cardId`, if one exists.
 * Checks the greedy hand partition first, then falls back to a direct local search around `cardId`
 * (natural run, natural trinca, or 2 naturals + 1 joker), always gated by `analyzeMeld`.
 */
export function bestHandMeldContaining(hand: readonly Card[], cardId: string): Card[] | null {
  const target = hand.find((c) => c.id === cardId);
  if (!target || hand.length < 3) return null;

  const { groups } = partitionHandMelds(hand);
  const partitioned = groups.find((g) => g.some((c) => c.id === cardId));
  if (partitioned) return partitioned;

  // Direct fallback: e.g. cardId could form a trinca whose cards were claimed by a run in the
  // default partition, or target is a joker that can join two compatible naturals.
  if (!target.isJoker) {
    // Try natural group of target.rank
    const bySuit = new Map<Suit, Card>([[target.suit!, target]]);
    for (const c of hand) {
      if (!c.isJoker && c.rank === target.rank && !bySuit.has(c.suit!)) bySuit.set(c.suit!, c);
    }
    if (bySuit.size >= 3) {
      const grp = [...bySuit.values()];
      if (analyzeMeld(grp).valid) return sortMeldCards(grp);
    }
    // Try natural run in target.suit
    const sameSuit = hand.filter((c) => !c.isJoker && c.suit === target.suit);
    const { runs } = extractSuitRuns(sameSuit);
    const runHit = runs.find((r) => r.some((c) => c.id === cardId));
    if (runHit) return runHit;
  }

  // Try 3-card meld containing target + 2 other cards in hand (covers 1-joker completions).
  const others = hand.filter((c) => c.id !== cardId);
  for (let i = 0; i < others.length; i++) {
    for (let k = i + 1; k < others.length; k++) {
      const triple = [target, others[i]!, others[k]!];
      if (analyzeMeld(triple).valid) return sortMeldCards(triple);
    }
  }
  return null;
}

/**
 * If `targets` contains **exactly one** existing table meld that becomes `'legal'` when the card
 * is added, returns that `meldId`; otherwise `null` (ambiguous or no legal extension).
 */
export function unambiguousTableTarget(targets: readonly SnapTarget[]): string | null {
  const legalExisting = targets.filter((t) => t.meldId !== null && t.status === 'legal');
  return legalExisting.length === 1 ? legalExisting[0]!.meldId : null;
}

/** How many hand cards currently sit clipped off the left or right edge of `handZone`. */
export function handOverflowCounts(
  cardXs: readonly number[],
  cardHalfW: number,
  zoneX: number,
  zoneW: number,
): { left: number; right: number } {
  let left = 0;
  let right = 0;
  const rightEdge = zoneX + zoneW;
  for (const x of cardXs) {
    if (x - cardHalfW < zoneX - 1) left++;
    else if (x + cardHalfW > rightEdge + 1) right++;
  }
  return { left, right };
}

export type HandGestureKind = 'undecided' | 'scroll' | 'drag';

/**
 * Disambiguates a pointer gesture starting on a card in the hand row:
 * - Tiny travel (`< 6` world units) stays `'undecided'` so taps still register cleanly.
 * - On an overflowing hand, predominantly horizontal motion (`|dx| > |dy| * 1.35` without an
 *   upward pull `dy <= -8`) scrolls the hand rack instead of tearing a card loose.
 * - Upward motion toward the table (or any drag on a non-overflowing hand) lifts and drags the card.
 */
export function classifyHandGesture(dx: number, dy: number, hasOverflow: boolean): HandGestureKind {
  if (Math.hypot(dx, dy) < 6) return 'undecided';
  if (hasOverflow && dy > -8 && Math.abs(dx) > Math.abs(dy) * 1.35) return 'scroll';
  return 'drag';
}
