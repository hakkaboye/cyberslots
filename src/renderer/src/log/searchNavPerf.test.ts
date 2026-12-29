// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RLogData } from './logger';
import {
  beginSearchNavigation,
  configureSearchNavPerfForTest,
  hasActiveSearchNavigation,
  noteSearchHighlightEnd,
  noteSearchHighlightStart,
  noteSearchMountMetrics,
  noteSelectSessionEnd,
  noteSelectSessionStart,
} from './searchNavPerf';

type LogFn = (scope: string, msg: string, data?: RLogData) => void;

describe('searchNavPerf (zero-content search navigation telemetry)', () => {
  let clock = 1000;
  let logger: { info: ReturnType<typeof vi.fn<LogFn>>; warn: ReturnType<typeof vi.fn<LogFn>> };

  beforeEach(() => {
    delete process.env.CS_PERF_LOG;
    clock = 1000;
    logger = { info: vi.fn<LogFn>(), warn: vi.fn<LogFn>() };
    configureSearchNavPerfForTest({ logger, now: () => clock });
  });

  afterEach(() => {
    delete process.env.CS_PERF_LOG;
    configureSearchNavPerfForTest();
  });

  it('records full zero-content search navigation lifecycle with mount and locate metrics', () => {
    const navId = beginSearchNavigation({
      sessionId: 'sess-a',
      messageId: 'msg-42',
      source: 'global-search',
    });
    expect(navId).toBe(1);

    clock += 2;
    const selStart = noteSelectSessionStart({ sessionId: 'sess-a', fromSessionId: 'sess-b', wasHydrated: true });
    clock += 5;
    noteSelectSessionEnd({ sessionId: 'sess-a', startedAt: selStart, wasHydrated: true });

    clock += 8;
    noteSearchMountMetrics({
      sessionId: 'sess-a',
      totalItems: 4171,
      mountedItems: 41,
      windowStart: 200,
      windowEnd: 241,
      anchored: true,
      mountMs: 6.4,
      hasHighlight: true,
    });

    clock += 1;
    const hlStart = noteSearchHighlightStart({ sessionId: 'sess-a', messageId: 'msg-42', nonce: 7 });
    clock += 14;
    noteSearchHighlightEnd({
      sessionId: 'sess-a',
      messageId: 'msg-42',
      nonce: 7,
      startedAt: hlStart,
      outcome: 'located',
      attempts: 0,
      groupExpandAttempts: 0,
    });

    const events = logger.info.mock.calls.map(([scope, msg, data]) => ({ scope, msg, data }));
    expect(events.map((e) => e.msg)).toEqual([
      'search-navigate-start',
      'selectSession-start',
      'selectSession-end',
      'search-mount',
      'searchHighlight-start',
      'searchHighlight-end',
      'search-navigate-end',
    ]);
    const end = events.at(-1)!;
    expect(end.scope).toBe('ui.search');
    expect(end.data).toMatchObject({
      navId: 1,
      sessionId: 'sess-a',
      hasMessageId: true,
      outcome: 'located',
      totalItems: 4171,
      mountedItems: 41,
      windowStart: 200,
      windowEnd: 241,
      anchored: true,
      selectMs: 5,
      mountMs: 6.4,
      locateMs: 14,
      totalNavMs: 30,
    });
    // Ensure zero query/content fields ever appear
    for (const ev of events) {
      expect(ev.data).not.toHaveProperty('query');
      expect(ev.data).not.toHaveProperty('text');
      expect(ev.data).not.toHaveProperty('snippet');
    }
  });

  it('closes session-only navigation on first mount without waiting for searchHighlight', () => {
    beginSearchNavigation({ sessionId: 'sess-title', source: 'global-search' });
    clock += 10;
    noteSearchMountMetrics({
      sessionId: 'sess-title',
      totalItems: 120,
      mountedItems: 40,
      windowStart: 80,
      windowEnd: 120,
      anchored: false,
      mountMs: 3.2,
      hasHighlight: false,
    });
    expect(logger.info.mock.calls.at(-1)).toEqual([
      'ui.search',
      'search-navigate-end',
      expect.objectContaining({
        sessionId: 'sess-title',
        hasMessageId: false,
        outcome: 'session-only',
        mountedItems: 40,
        totalItems: 120,
      }),
    ]);
  });

  it('does not let stale same-session highlight cleanup abort a newly started navigation', () => {
    beginSearchNavigation({ sessionId: 'sess-a', messageId: 'm-1', source: 'global-search' });
    const h1Start = noteSearchHighlightStart({ sessionId: 'sess-a', messageId: 'm-1', nonce: 1 });

    // User immediately triggers a second jump to m-2 in the same session before m-1 finishes
    clock += 20;
    beginSearchNavigation({ sessionId: 'sess-a', messageId: 'm-2', source: 'global-search' });
    expect(hasActiveSearchNavigation('sess-a')).toBe(true);

    // React runs cleanup of old m-1 effect before new m-2 effect starts
    clock += 5;
    noteSearchHighlightEnd({
      sessionId: 'sess-a',
      messageId: 'm-1',
      nonce: 1,
      startedAt: h1Start,
      outcome: 'aborted',
      attempts: 0,
      groupExpandAttempts: 0,
    });
    expect(hasActiveSearchNavigation('sess-a')).toBe(true);

    const h2Start = noteSearchHighlightStart({ sessionId: 'sess-a', messageId: 'm-2', nonce: 2 });
    clock += 10;
    noteSearchHighlightEnd({
      sessionId: 'sess-a',
      messageId: 'm-2',
      nonce: 2,
      startedAt: h2Start,
      outcome: 'located',
      attempts: 1,
      groupExpandAttempts: 0,
    });
    expect(hasActiveSearchNavigation('sess-a')).toBe(false);
    expect(logger.info.mock.calls.at(-1)).toEqual([
      'ui.search',
      'search-navigate-end',
      expect.objectContaining({ sessionId: 'sess-a', messageId: 'm-2', outcome: 'located' }),
    ]);
  });

  it('aborts active navigation on session switch away and closes same-session title click immediately', () => {
    beginSearchNavigation({ sessionId: 'sess-a', messageId: 'm-1', source: 'global-search' });
    expect(hasActiveSearchNavigation('sess-a')).toBe(true);
    noteSelectSessionStart({ sessionId: 'sess-b', fromSessionId: 'sess-a', wasHydrated: true });
    expect(hasActiveSearchNavigation('sess-a')).toBe(false);

    beginSearchNavigation({ sessionId: 'sess-a', source: 'global-search' });
    const startAt = noteSelectSessionStart({ sessionId: 'sess-a', fromSessionId: 'sess-a', wasHydrated: true });
    noteSelectSessionEnd({
      sessionId: 'sess-a',
      startedAt: startAt,
      wasHydrated: true,
      sameSession: true,
    });
    expect(hasActiveSearchNavigation('sess-a')).toBe(false);
    expect(logger.info.mock.calls.at(-1)).toEqual([
      'ui.search',
      'search-navigate-end',
      expect.objectContaining({ sessionId: 'sess-a', outcome: 'session-only' }),
    ]);
  });
});
