import { describe, expect, it } from 'vitest';
import { SCALE_STEPS } from '../src/table/layout';
import { meldSplitIndices, PINCH_STEP_DISTANCE, pinchZoomStep, ZOOM_FLOORS, zoomStepIn, zoomStepOut } from '../src/table/zoom';
import { n } from './helpers/cards';

describe('table zoom stepping', () => {
  it('index 0 is auto (no floor) — the default, unzoomed behaviour', () => {
    expect(ZOOM_FLOORS[0]).toBeUndefined();
    // Pinned, not just monotonic: an index swap in zoom.ts would otherwise still pass.
    expect(ZOOM_FLOORS[1]).toBe(SCALE_STEPS[2]);
    expect(ZOOM_FLOORS[2]).toBe(SCALE_STEPS[0]);
  });

  it('every floor beyond auto actually zooms in (each bigger than the last)', () => {
    const floors = ZOOM_FLOORS.slice(1) as number[];
    expect(floors.length).toBeGreaterThan(0);
    for (let i = 1; i < floors.length; i++) expect(floors[i]!).toBeGreaterThan(floors[i - 1]!);
  });

  it('steps in and stops at the top floor, never past it', () => {
    let level = 0;
    for (let i = 0; i < ZOOM_FLOORS.length + 5; i++) level = zoomStepIn(level);
    expect(level).toBe(ZOOM_FLOORS.length - 1);
  });

  it('steps out and stops at auto (0), never negative', () => {
    let level = ZOOM_FLOORS.length - 1;
    for (let i = 0; i < ZOOM_FLOORS.length + 5; i++) level = zoomStepOut(level);
    expect(level).toBe(0);
  });
});

describe('UX-10 two-finger pinchZoomStep', () => {
  it('ignores spreads smaller than PINCH_STEP_DISTANCE', () => {
    expect(pinchZoomStep(50, 50 + PINCH_STEP_DISTANCE - 1, 0)).toEqual({ level: 0, consumed: false });
    expect(pinchZoomStep(50, 50 - PINCH_STEP_DISTANCE + 1, 1)).toEqual({ level: 1, consumed: false });
  });

  it('steps in on spread and out on pinch, clamping without claiming consumed at bounds', () => {
    expect(pinchZoomStep(50, 50 + PINCH_STEP_DISTANCE, 0)).toEqual({ level: 1, consumed: true });
    expect(pinchZoomStep(50, 50 + PINCH_STEP_DISTANCE, 2)).toEqual({ level: 2, consumed: false });
    expect(pinchZoomStep(80, 80 - PINCH_STEP_DISTANCE, 2)).toEqual({ level: 1, consumed: true });
    expect(pinchZoomStep(80, 80 - PINCH_STEP_DISTANCE, 0)).toEqual({ level: 0, consumed: false });
  });
});

describe('UX-09 meldSplitIndices', () => {
  it('offers no split handles on a 3-card meld', () => {
    expect(meldSplitIndices([n('hearts', 4), n('hearts', 5), n('hearts', 6)])).toEqual([]);
  });

  it('marks index 3 of a 6-card run as a clean split where both halves stay valid', () => {
    const run6 = [n('spades', 3), n('spades', 4), n('spades', 5), n('spades', 6), n('spades', 7), n('spades', 8)];
    const splits = meldSplitIndices(run6);
    expect(splits.map((s) => s.index)).toEqual([1, 2, 3, 4, 5]);
    expect(splits.find((s) => s.index === 3)?.clean).toBe(true);
    expect(splits.find((s) => s.index === 1)?.clean).toBe(false);
    expect(splits.find((s) => s.index === 5)?.clean).toBe(false);
  });
});
