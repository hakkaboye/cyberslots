// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  beginQuickZoomPerf,
  configureQuickZoomPerfForTest,
  endQuickZoomPerf,
  hasActiveQuickZoom,
  noteQuickZoomRenderMetrics,
} from './quickZoomPerf';

describe('quickZoomPerf', () => {
  afterEach(() => {
    configureQuickZoomPerfForTest();
  });

  it('emits zero-content open, first-mount, periodic window summary, and close summary with warn threshold >=100ms', () => {
    let now = 1_000;
    const info = vi.fn();
    const warn = vi.fn();
    configureQuickZoomPerfForTest({ logger: { info, warn }, now: () => now });

    expect(hasActiveQuickZoom('s1')).toBe(false);
    beginQuickZoomPerf({ sessionId: 's1', hydrated: false, totalMessages: 0 });
    expect(hasActiveQuickZoom('s1')).toBe(true);
    expect(hasActiveQuickZoom('s2')).toBe(false);

    expect(info).toHaveBeenCalledWith('perf.renderer', 'quick-zoom-open', {
      sessionId: 's1',
      hydrated: false,
      totalMessages: 0,
    });

    // Unhydrated empty render must not prematurely mark first-mount.
    now = 1_050;
    noteQuickZoomRenderMetrics({
      sessionId: 's1',
      totalItems: 0,
      mountedItems: 0,
      progressiveMount: true,
      renderMs: 4.2,
      hydrated: false,
    });
    expect(info).toHaveBeenCalledTimes(1);

    // Hydrated render emits quick-zoom-first-mount once.
    now = 1_180;
    noteQuickZoomRenderMetrics({
      sessionId: 's1',
      totalItems: 5000,
      mountedItems: 40,
      progressiveMount: true,
      renderMs: 18.6,
      hydrated: true,
    });
    expect(info).toHaveBeenCalledWith('perf.renderer', 'quick-zoom-first-mount', {
      sessionId: 's1',
      totalItems: 5000,
      mountedItems: 40,
      progressiveMount: true,
      firstMountMs: 180,
      renderMs: 18.6,
    });

    // Streaming updates below 100ms flush as info when 30s window elapses.
    now = 15_000;
    noteQuickZoomRenderMetrics({
      sessionId: 's1',
      totalItems: 5001,
      mountedItems: 41,
      progressiveMount: true,
      renderMs: 12.3,
      hydrated: true,
    });
    now = 31_200;
    noteQuickZoomRenderMetrics({
      sessionId: 's1',
      totalItems: 5002,
      mountedItems: 42,
      progressiveMount: true,
      renderMs: 24.7,
      hydrated: true,
    });
    expect(info).toHaveBeenLastCalledWith('perf.renderer', 'quick-zoom-stream-summary', {
      sessionId: 's1',
      trigger: 'window',
      updates: 3, // includes the pre-hydration render + 2 post-mount updates
      maxRenderMs: 24.7,
      p95RenderMs: 24.7,
      totalItems: 5002,
      mountedItems: 42,
      progressiveMount: true,
      openDurationMs: 30_200,
    });
    expect(warn).not.toHaveBeenCalled();

    // Heavy streaming update >=100ms flushes as warn on close.
    now = 35_000;
    noteQuickZoomRenderMetrics({
      sessionId: 's1',
      totalItems: 5003,
      mountedItems: 43,
      progressiveMount: true,
      renderMs: 142.4,
      hydrated: true,
    });
    now = 36_000;
    endQuickZoomPerf('s1');
    expect(hasActiveQuickZoom('s1')).toBe(false);
    expect(warn).toHaveBeenCalledWith('perf.renderer', 'quick-zoom-stream-summary', {
      sessionId: 's1',
      trigger: 'close',
      updates: 1,
      maxRenderMs: 142.4,
      p95RenderMs: 142.4,
      totalItems: 5003,
      mountedItems: 43,
      progressiveMount: true,
      openDurationMs: 35_000,
    });

    // Ensure no payload accidentally contains text/message body keys.
    for (const call of [...info.mock.calls, ...warn.mock.calls]) {
      const payload = call[2] as Record<string, unknown>;
      expect(payload).not.toHaveProperty('text');
      expect(payload).not.toHaveProperty('content');
      expect(payload).not.toHaveProperty('query');
    }
  });

  it('flushes previous session summary when switching Quick Zoom to another session', () => {
    let now = 5_000;
    const info = vi.fn();
    const warn = vi.fn();
    configureQuickZoomPerfForTest({ logger: { info, warn }, now: () => now });

    beginQuickZoomPerf({ sessionId: 's1', hydrated: true, totalMessages: 100 });
    noteQuickZoomRenderMetrics({
      sessionId: 's1',
      totalItems: 100,
      mountedItems: 40,
      progressiveMount: true,
      renderMs: 10,
      hydrated: true,
    });
    now = 6_000;
    noteQuickZoomRenderMetrics({
      sessionId: 's1',
      totalItems: 101,
      mountedItems: 41,
      progressiveMount: true,
      renderMs: 15,
      hydrated: true,
    });

    now = 7_000;
    beginQuickZoomPerf({ sessionId: 's2', hydrated: true, totalMessages: 20 });
    expect(hasActiveQuickZoom('s1')).toBe(false);
    expect(hasActiveQuickZoom('s2')).toBe(true);
    expect(info).toHaveBeenCalledWith(
      'perf.renderer',
      'quick-zoom-stream-summary',
      expect.objectContaining({ sessionId: 's1', trigger: 'close', updates: 1 }),
    );
  });
});
