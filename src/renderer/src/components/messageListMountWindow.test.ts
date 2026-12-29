import { describe, expect, it } from 'vitest';

import {
  computeAnchorWindow,
  createInitialMountWindow,
  placeholderHeightPx,
  PROGRESSIVE_INITIAL_TAIL,
  resolveEffectiveWindow,
} from './messageListMountWindow';

describe('messageListMountWindow', () => {
  it('mounts only a centered window around an early search hit in a large history', () => {
    // 4000 items, tail targetStart = 3960, search hit at index 500
    const win = computeAnchorWindow(4000, 500, 3960);
    expect(win.start).toBe(480);
    expect(win.end).toBe(521);
    expect(win.end! - win.start).toBe(41);
  });

  it('snaps near-start hits to start=0 while keeping bottom truncated', () => {
    const win = computeAnchorWindow(200, 5, 160);
    expect(win.start).toBe(0);
    expect(win.end).toBe(40);
  });

  it('keeps normal tail window with leading context and no bottom truncation when hit is near the tail', () => {
    const win = computeAnchorWindow(200, 175, 160);
    expect(win.start).toBe(155);
    expect(win.end).toBeNull();
  });

  it('snaps near-end hits within edge tolerance to tail-pinned end=null while preserving leading context', () => {
    // 70 items, hit at index 42 => end=63, remaining=7 <= 12 => snap to end=null, start keeps 20 items above (22)
    const win = computeAnchorWindow(70, 42, 30);
    expect(win.start).toBe(22);
    expect(win.end).toBeNull();
  });

  it('lets search anchor win over hasRestoreRatio on initial entry', () => {
    const state = createInitialMountWindow({
      progressiveMount: true,
      sessionId: 's-long',
      hydrated: true,
      itemsLength: 500,
      targetStart: 460,
      hasRestoreRatio: true,
      highlightIndex: 100,
    });
    expect(state.start).toBe(80);
    expect(state.end).toBe(121);

    const eff = resolveEffectiveWindow({
      progressiveMount: true,
      sessionId: 's-long',
      hydrated: true,
      itemsLength: 500,
      targetStart: 460,
      lastPinnable: 498,
      hasRestoreRatio: true,
      highlightIndex: 100,
      mountState: state,
    });
    expect(eff.start).toBe(80);
    expect(eff.end).toBe(121);
    expect(eff.endPinned).toBe(false);
    expect(eff.anchored).toBe(true);
  });

  it('keeps anchored window stable after searchHighlight clears (highlightIndex=-1)', () => {
    const anchoredState = {
      sessionId: 's-long',
      hydrated: true,
      seeded: true,
      start: 80,
      end: 121,
    };
    const eff = resolveEffectiveWindow({
      progressiveMount: true,
      sessionId: 's-long',
      hydrated: true,
      itemsLength: 500,
      targetStart: 460,
      lastPinnable: 498,
      hasRestoreRatio: true,
      highlightIndex: -1,
      mountState: anchoredState,
    });
    expect(eff.start).toBe(80);
    expect(eff.end).toBe(121);
    expect(eff.endPinned).toBe(false);
  });

  it('recenters window cleanly when a second search hit lands outside the current window', () => {
    const anchoredState = {
      sessionId: 's-long',
      hydrated: true,
      seeded: true,
      start: 80,
      end: 121,
    };
    const eff = resolveEffectiveWindow({
      progressiveMount: true,
      sessionId: 's-long',
      hydrated: true,
      itemsLength: 500,
      targetStart: 460,
      lastPinnable: 498,
      hasRestoreRatio: false,
      highlightIndex: 300,
      mountState: anchoredState,
    });
    expect(eff.start).toBe(280);
    expect(eff.end).toBe(321);
    expect(eff.recentered).toBe(true);
  });

  it('preserves hasRestoreRatio full mount when there is no search highlight', () => {
    const state = createInitialMountWindow({
      progressiveMount: true,
      sessionId: 's-restore',
      hydrated: true,
      itemsLength: 100,
      targetStart: 100 - PROGRESSIVE_INITIAL_TAIL,
      hasRestoreRatio: true,
      highlightIndex: -1,
    });
    expect(state.start).toBe(0);
    expect(state.end).toBeNull();
  });

  it('caps placeholder height symmetrically', () => {
    expect(placeholderHeightPx(0)).toBe(0);
    expect(placeholderHeightPx(10)).toBe(640);
    expect(placeholderHeightPx(4000)).toBe(4800);
  });

  it('does not explode tail/anchored window into full mount when hasRestoreRatio is true after highlight clears or jumpToTail', () => {
    const tailState = {
      sessionId: 's-restore-long',
      hydrated: true,
      seeded: true,
      start: 3960,
      end: null,
    };
    const eff = resolveEffectiveWindow({
      progressiveMount: true,
      sessionId: 's-restore-long',
      hydrated: true,
      itemsLength: 4000,
      targetStart: 3960,
      lastPinnable: 3995,
      hasRestoreRatio: true,
      highlightIndex: -1,
      mountState: tailState,
    });
    expect(eff.start).toBe(3960);
    expect(eff.end).toBe(4000);
    expect(eff.endPinned).toBe(true);
  });

  it('preserves lastPinnable (Contract 908) when undoToMessage truncates below mountState.start', () => {
    const eff = resolveEffectiveWindow({
      progressiveMount: true,
      sessionId: 's-undo',
      hydrated: true,
      itemsLength: 58,
      targetStart: 10,
      lastPinnable: 10,
      hasRestoreRatio: false,
      highlightIndex: -1,
      mountState: { sessionId: 's-undo', hydrated: true, seeded: true, start: 60, end: null },
    });
    expect(eff.start).toBe(10);
    expect(eff.end).toBe(58);
  });

  it('keeps leading context above target when highlight hits at targetStart boundary', () => {
    const win = computeAnchorWindow(4000, 3960, 3960);
    expect(win.start).toBe(3940);
    expect(win.end).toBeNull();
  });
});
