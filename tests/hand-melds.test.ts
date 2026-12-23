import { describe, expect, it } from 'vitest';
import { analyzeMeld } from '../src/rules/rules';
import {
  bestHandMeldContaining,
  classifyHandGesture,
  handOverflowCounts,
  partitionHandMelds,
  sortHandByMelds,
  unambiguousTableTarget,
} from '../src/table/hand-melds';
import { computeSnapTargets } from '../src/table/snap';
import { j, n } from './helpers/cards';

describe('UX-08 partitionHandMelds & sortHandByMelds', () => {
  it('groups a natural run and a natural trinca ahead of loose cards, all valid by analyzeMeld', () => {
    const hand = [
      n('clubs', 2),
      n('hearts', 9),
      n('spades', 5),
      n('diamonds', 9),
      n('spades', 6),
      n('clubs', 9),
      n('spades', 7),
      n('diamonds', 12),
    ];
    const { groups, loose } = partitionHandMelds(hand);
    expect(groups).toHaveLength(2);
    for (const g of groups) expect(analyzeMeld(g).valid).toBe(true);
    expect(loose.map((c) => c.id)).toEqual(['clubs-2-d0', 'diamonds-12-d0']);

    const sorted = sortHandByMelds(hand);
    expect(sorted.cards).toHaveLength(hand.length);
    // Two ready groups followed by loose cards -> two groupBreak markers (at index 2 and index 5).
    expect([...sorted.groupBreaks]).toEqual([2, 5]);
  });

  it('recognises a Q-K-A high-ace run and never groups duplicate-suit pairs from two decks into an illegal trinca', () => {
    const hand = [
      n('hearts', 12),
      n('hearts', 13),
      n('hearts', 1),
      n('clubs', 7, 0),
      n('clubs', 7, 1),
      n('spades', 7, 0),
    ];
    const { groups, loose } = partitionHandMelds(hand);
    expect(groups).toHaveLength(1);
    expect(analyzeMeld(groups[0]!).valid).toBe(true);
    expect(loose).toHaveLength(3); // duplicate clubs-7 pair + spades-7 is NOT a legal 3-card group
  });

  it('completes a 1-joker meld when two compatible naturals and a joker remain', () => {
    const hand = [n('diamonds', 4), n('diamonds', 6), j(0, 0), n('spades', 11)];
    const { groups, loose } = partitionHandMelds(hand);
    expect(groups).toHaveLength(1);
    expect(analyzeMeld(groups[0]!).valid).toBe(true);
    expect(loose.map((c) => c.id)).toEqual(['spades-11-d0']);
  });
});

describe('UX-07 bestHandMeldContaining & unambiguousTableTarget', () => {
  it('finds a complete meld containing the selected hand card, or null when none exists', () => {
    const hand = [n('hearts', 9), n('spades', 9), n('clubs', 9), n('diamonds', 2)];
    const found = bestHandMeldContaining(hand, 'spades-9-d0');
    expect(found).not.toBeNull();
    expect(analyzeMeld(found!).valid).toBe(true);
    expect(found!.map((c) => c.id)).toContain('spades-9-d0');
    expect(bestHandMeldContaining(hand, 'diamonds-2-d0')).toBeNull();
  });

  it('unambiguousTableTarget returns the meld id only when exactly one table meld is a legal fit', () => {
    const card = n('clubs', 13);
    const singleFit = computeSnapTargets(
      {
        melds: [
          { id: 'm1', cards: [n('clubs', 10), n('clubs', 11), n('clubs', 12)] },
          { id: 'm2', cards: [n('hearts', 4), n('hearts', 5), n('hearts', 6)] },
        ],
        handCardsPlayed: [],
      },
      card,
    );
    expect(unambiguousTableTarget(singleFit)).toBe('m1');

    const twoFits = computeSnapTargets(
      {
        melds: [
          { id: 'm1', cards: [n('clubs', 10), n('clubs', 11), n('clubs', 12)] },
          { id: 'm2', cards: [n('hearts', 13), n('spades', 13), n('diamonds', 13)] },
        ],
        handCardsPlayed: [],
      },
      card,
    );
    expect(unambiguousTableTarget(twoFits)).toBeNull();
  });
});

describe('UX-06 handOverflowCounts & classifyHandGesture', () => {
  it('counts cards overhanging left and right of handZone', () => {
    // zone spans [40, 240] (width 200), cardHalfW = 12 -> cards fully inside need x in [51, 229]
    const xs = [20, 45, 80, 140, 235, 260];
    expect(handOverflowCounts(xs, 12, 40, 200)).toEqual({ left: 2, right: 2 });
  });

  it('disambiguates tap slop, horizontal rack scroll, and upward card lift', () => {
    expect(classifyHandGesture(3, -2, true)).toBe('undecided');
    expect(classifyHandGesture(-28, 2, true)).toBe('scroll');
    expect(classifyHandGesture(25, -4, true)).toBe('scroll');
    // Upward pull toward the table always lifts the card even on an overflowing hand
    expect(classifyHandGesture(0, -30, true)).toBe('drag');
    expect(classifyHandGesture(10, -14, true)).toBe('drag');
    // Non-overflowing hand never steals horizontal drags for scrolling
    expect(classifyHandGesture(-28, 2, false)).toBe('drag');
  });
});
