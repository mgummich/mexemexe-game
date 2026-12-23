import { analyzeMeld } from '../rules/rules';
import type { Card } from '../rules/types';
import { SCALE_STEPS } from './layout';

/**
 * Table zoom floors GameScene's +/- buttons step through (Phase 14 Wave D). Index 0 is "auto" —
 * computeMeldLayout's normal shrink-to-fit, no floor passed, byte-for-byte today's behaviour. The
 * other two floors reuse SCALE_STEPS entries so a zoomed card is always a size the crowded-table
 * shrink path already knows how to render.
 */
export const ZOOM_FLOORS: readonly (number | undefined)[] = [undefined, SCALE_STEPS[2], SCALE_STEPS[0]];

/** World-unit finger-spread delta required before a two-finger pinch steps zoom in or out. */
export const PINCH_STEP_DISTANCE = 24;

export function zoomStepIn(level: number): number {
  return Math.min(level + 1, ZOOM_FLOORS.length - 1);
}

export function zoomStepOut(level: number): number {
  return Math.max(level - 1, 0);
}

/**
 * Pure two-finger pinch stepper: spreads past `+threshold` step zoom in, pinches past `-threshold`
 * step zoom out. `consumed` tells the caller to re-anchor `startDistance = currentDistance` so a
 * continuous spread smoothly steps `0 -> 1 -> 2` without firing every frame.
 */
export function pinchZoomStep(
  startDistance: number,
  currentDistance: number,
  currentLevel: number,
  threshold = PINCH_STEP_DISTANCE,
): { level: number; consumed: boolean } {
  const delta = currentDistance - startDistance;
  if (delta >= threshold) {
    const next = zoomStepIn(currentLevel);
    return { level: next, consumed: next !== currentLevel };
  }
  if (delta <= -threshold) {
    const next = zoomStepOut(currentLevel);
    return { level: next, consumed: next !== currentLevel };
  }
  return { level: currentLevel, consumed: false };
}

/**
 * Valid interior cut positions `1..cards.length-1` for 1-tap meld splitting inside the magnified
 * meld view / Mexe workspace. Only offered on melds of `4+` cards (splitting a 3-card meld leaves
 * fragments on both sides that normal single-card tap/drag already handles); clean cuts where both
 * resulting halves are already valid (`analyzeMeld`) sort ahead of draft cuts, while returned
 * indices stay in ascending left-to-right visual order.
 */
export function meldSplitIndices(cards: readonly Card[]): { index: number; clean: boolean }[] {
  if (cards.length < 4) return [];
  const out: { index: number; clean: boolean }[] = [];
  for (let i = 1; i < cards.length; i++) {
    const clean = analyzeMeld(cards.slice(0, i)).valid && analyzeMeld(cards.slice(i)).valid;
    out.push({ index: i, clean });
  }
  return out;
}
