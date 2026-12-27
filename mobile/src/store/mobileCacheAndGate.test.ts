import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildMobileHostKey,
  clearMobileHostCaches,
  invalidateMobilePendingSummaryCache,
  readMobileEnginesCache,
  readMobilePendingSummaryCache,
  shouldSendMobileWarmUp,
  writeMobileEnginesCache,
  writeMobilePendingSummaryCache,
} from '../services/mobileHostCaches';
import {
  getReusableRefreshAllFlight,
  hasRefreshAllInFlight,
  releaseRefreshAllFlight,
  resetRefreshGate,
  runCoalescedSessionsRefresh,
  trackRefreshAllFlight,
} from './remoteRefreshGate';
import { createTailSyncControlState, runSessionTailRefreshSync } from './tailWindowSync';

afterEach(() => {
  resetRefreshGate('host-reset');
  vi.useRealTimers();
});

describe('mobileHostCaches, remoteRefreshGate & tailWindowSync regressions', () => {
  it('isolates caches by hostKey and distinguishes reconnect vs host-reset', () => {
    const h1 = buildMobileHostKey('host-a', 'dev-1');
    const h2 = buildMobileHostKey('host-b', 'dev-1');
    writeMobileEnginesCache(h1, [{ id: 'codex', available: true } as never], 1_000);
    writeMobilePendingSummaryCache(h1, { s1: { ahead: 1, merging: false, dirty: false } }, 1_000);

    expect(readMobileEnginesCache(h2, 2_000)).toBeNull();
    expect(readMobileEnginesCache(h1, 2_000)).not.toBeNull();
    expect(shouldSendMobileWarmUp(h1, 's1', 1_000)).toBe(true);
    expect(shouldSendMobileWarmUp(h1, 's1', 5_000)).toBe(false);

    invalidateMobilePendingSummaryCache();
    expect(readMobilePendingSummaryCache(h1, 2_000)).toBeNull();

    clearMobileHostCaches('reconnect');
    expect(readMobileEnginesCache(h1, 2_000)).toBeNull();
    expect(shouldSendMobileWarmUp(h1, 's1', 6_000)).toBe(true);
  });

  it('resetRefreshGate(host-reset) clears in-flight and cooldowns; manual never reuses automatic', async () => {
    let calls = 0;
    await runCoalescedSessionsRefresh(async () => {
      calls += 1;
    });
    await runCoalescedSessionsRefresh(async () => {
      calls += 1;
    });
    expect(calls).toBe(1);

    resetRefreshGate('reconnect');
    await runCoalescedSessionsRefresh(async () => {
      calls += 1;
    });
    expect(calls).toBe(2);

    const autoFlight = new Promise<boolean>(() => undefined);
    trackRefreshAllFlight(autoFlight, true);
    expect(getReusableRefreshAllFlight(true)).toBe(autoFlight);
    expect(getReusableRefreshAllFlight(false)).toBeNull();
    expect(hasRefreshAllInFlight()).toBe(true);

    resetRefreshGate('host-reset');
    expect(hasRefreshAllInFlight()).toBe(false);
    // 切宿主后旧宿主 flight 收尾不得误减新宿主在途集合。
    const newFlight = new Promise<boolean>(() => undefined);
    trackRefreshAllFlight(newFlight, true);
    releaseRefreshAllFlight(autoFlight);
    expect(hasRefreshAllInFlight()).toBe(true);
    releaseRefreshAllFlight(newFlight);
    expect(hasRefreshAllInFlight()).toBe(false);

    // force: true 必须绕过在途请求发起新轮。
    let resolveStuck!: () => void;
    let inFlightCalls = 0;
    const firstP = runCoalescedSessionsRefresh(
      () =>
        new Promise<void>((r) => {
          inFlightCalls += 1;
          resolveStuck = r;
        }),
      { force: true },
    );
    const forcedP = runCoalescedSessionsRefresh(
      async () => {
        inFlightCalls += 1;
      },
      { force: true },
    );
    await forcedP;
    expect(inFlightCalls).toBe(2);
    resolveStuck();
    await firstP;
  });

  it('tailWindowSync does not reuse allowDrain:false flight when caller omits allowDrain (defaults to true)', async () => {
    const control = createTailSyncControlState();
    const resolvers: Array<(v: unknown) => void> = [];
    let fetchCount = 0;
    const baseClient = {
      call: vi.fn(() => {
        fetchCount += 1;
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      }),
    };
    const common = {
      sessionId: 's1',
      limit: 80,
      client: baseClient as never,
      control,
      fullRefresh: true,
      isAlive: () => true,
      getWindow: () => ({ items: [], total: 0, start: 0, gap: null }),
      getState: () => ({ taskProgressByKey: {} }),
      setState: vi.fn(),
      onPrimaryResult: vi.fn(() => true),
      enqueueWindowUpdate: vi.fn(async () => true),
    };

    const p1 = runSessionTailRefreshSync({ ...common, allowDrain: false } as never);
    const p2 = runSessionTailRefreshSync({ ...common } as never); // allowDrain omitted => wantsDrain = true
    expect(p1).not.toBe(p2);
    expect(fetchCount).toBe(2);

    for (const r of resolvers) r({ total: 0, items: [] });
    await Promise.all([p1, p2]);
  });
});
