import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getAppMetrics: vi.fn(() => []) } }));

import { trackAppChildPid, untrackAppChildPid } from '../platform/processOwnership';
import { recordLatestDiagnosisSummary, resetLatestDiagnosisSummaryForTest } from './mainActivity';
import {
  beginMainInFlight,
  MainPerfMonitor,
  noteMainActivity,
  recordMainSyncSpan,
  resetMainActivity,
  resetMainInFlightForTest,
  type EventLoopReading,
  type MainPerfSample,
} from './perfMonitor';

const sample = (overrides: Partial<MainPerfSample> = {}): MainPerfSample => ({
  heapUsedMb: 100,
  oldSpaceMb: 50,
  largeObjectMb: 4,
  processCount: 4,
  processByType: { Browser: 1, Tab: 1, GPU: 1, Utility: 1 },
  processCpuPercent: 2,
  processMemoryMb: 300,
  ...overrides,
});

const setup = (
  samples: MainPerfSample[],
  eventLoop: EventLoopReading = { p95Ms: 1, maxMs: 2, elu: 0.1 },
  opts?: { wallNow?: () => number },
) => {
  const logger = { info: vi.fn(), warn: vi.fn() };
  const onPressure = vi.fn();
  let index = 0;
  const monitor = new MainPerfMonitor({
    sample: () => samples[Math.min(index++, samples.length - 1)]!,
    eventLoop: () => eventLoop,
    logger,
    onPressure,
    wallNow: opts?.wallNow,
  });
  return { monitor, logger, onPressure };
};

describe('MainPerfMonitor', () => {
  beforeEach(() => {
    resetMainActivity();
    resetMainInFlightForTest();
    resetLatestDiagnosisSummaryForTest();
  });

  afterEach(() => {
    untrackAppChildPid(77001);
    untrackAppChildPid(77002);
    resetMainInFlightForTest();
    resetLatestDiagnosisSummaryForTest();
  });
  it('writes one aggregate info window per five minutes, not one per sample', () => {
    const { monitor, logger } = setup([sample()]);
    for (let at = 0; at < 300_000; at += 30_000) monitor.sampleOnce(at);
    expect(logger.info).not.toHaveBeenCalled();
    monitor.sampleOnce(300_000);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info.mock.calls[0]).toEqual([
      'perf.main',
      'window',
      expect.objectContaining({ eventLoop: expect.objectContaining({ p50Ms: 1, p95Ms: 1, maxMs: 2 }), heapUsedMb: 100 }),
    ]);
  });

  it('warns on event loop stalls with a 30 second throttle', () => {
    const { monitor, logger } = setup([sample()], { p95Ms: 90, maxMs: 240, elu: 0.9 });
    monitor.sampleOnce(0);
    monitor.sampleOnce(10_000);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith('perf.main', 'event loop stall', { maxLagMs: 240, p95LagMs: 90, elu: 0.9 });
    monitor.sampleOnce(30_000);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('captures heap, large-object and sustained growth pressure', () => {
    const { monitor, logger, onPressure } = setup([
      sample({ heapUsedMb: 100 }),
      sample({ heapUsedMb: 160 }),
      sample({ heapUsedMb: 260, largeObjectMb: 130 }),
    ]);
    monitor.sampleOnce(0);
    monitor.sampleOnce(30_000);
    expect(onPressure).not.toHaveBeenCalled();
    monitor.sampleOnce(60_000);
    expect(onPressure).toHaveBeenCalledWith(expect.objectContaining({ kind: 'memory pressure' }));
    expect(logger.warn).toHaveBeenCalledWith('perf.main', 'memory pressure', expect.objectContaining({ growthMb: 160, largeObjectMb: 130 }));
  });

  it('detects exact app process-count bloat independently of system load', () => {
    const { monitor, logger, onPressure } = setup([sample({ processCount: 24 })]);
    monitor.sampleOnce(0);
    expect(onPressure).toHaveBeenCalledWith(expect.objectContaining({ kind: 'process bloat' }));
    expect(logger.warn).toHaveBeenCalledWith('perf.main', 'process bloat', expect.objectContaining({ processCount: 24 }));
  });

  it('invalidates growth and stall evidence across an observation gap', () => {
    const { monitor, logger } = setup([sample({ heapUsedMb: 100 }), sample({ heapUsedMb: 160 }), sample({ heapUsedMb: 400 })], { p95Ms: 100, maxMs: 300, elu: 0.95 });
    monitor.sampleOnce(0);
    monitor.sampleOnce(30_000);
    logger.warn.mockClear();
    monitor.sampleOnce(130_000);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('can be stopped and started without retaining a disabled histogram', () => {
    const { monitor } = setup([sample()]);
    monitor.start();
    monitor.stop();
    expect(() => monitor.start()).not.toThrow();
    monitor.stop();
  });

  it('marks eluUnavailable without suppressing real event loop lag stalls', () => {
    const { monitor, logger } = setup([sample()], { p95Ms: 120, maxMs: 260, elu: 0, eluUnavailable: true });
    for (let at = 0; at < 300_000; at += 30_000) monitor.sampleOnce(at);
    expect(logger.warn).toHaveBeenCalledWith('perf.main', 'event loop stall', {
      maxLagMs: 260,
      p95LagMs: 120,
      elu: 0,
      eluUnavailable: true,
    });
    monitor.sampleOnce(300_000);
    expect(logger.info).toHaveBeenCalledWith(
      'perf.main',
      'window',
      expect.objectContaining({ eventLoop: expect.objectContaining({ elu: 0, eluUnavailable: true }) }),
    );
  });

  it('honors the global off switch without sampling or logging', () => {
    process.env.CS_PERF_LOG = 'off';
    const sampler = vi.fn(() => sample());
    const logger = { info: vi.fn(), warn: vi.fn() };
    const monitor = new MainPerfMonitor({ sample: sampler, eventLoop: () => ({ p95Ms: 0, maxMs: 0, elu: 0 }), logger });
    monitor.start();
    monitor.sampleOnce(0);
    expect(sampler).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    monitor.stop();
    delete process.env.CS_PERF_LOG;
  });

  it('attaches bounded stall attribution summary only when maxLagMs >= 500 and resets counters afterward', () => {
    const { monitor, logger } = setup([sample()], { p95Ms: 120, maxMs: 650, elu: 0.95 });
    for (let i = 0; i < 6; i += 1) noteMainActivity('cdp:Network', 100 + i);
    for (let i = 0; i < 3; i += 1) noteMainActivity('ipc:session:list', 200 + i);
    noteMainActivity('cdp:Console', 300);
    noteMainActivity('git', 400);
    noteMainActivity('ipc:a', 410);
    noteMainActivity('ipc:b', 420);

    monitor.sampleOnce(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const data = logger.warn.mock.calls[0]?.[2] as {
      activity?: { total: number; other?: number; last: string; lastAt: number; top: Array<{ kind: string; count: number }> };
    };
    expect(data.activity).toEqual({
      total: 13,
      last: 'ipc:b',
      lastAt: 420,
      top: expect.arrayContaining([
        { kind: 'cdp:Network', count: 6 },
        { kind: 'ipc:session:list', count: 3 },
      ]),
    });
    expect(data.activity?.top).toHaveLength(5);

    // 下一采样窗口未记录新活动：不得沿用上一窗口归因
    logger.warn.mockClear();
    monitor.sampleOnce(30_000);
    expect(logger.warn).toHaveBeenCalledWith('perf.main', 'event loop stall', {
      maxLagMs: 650,
      p95LagMs: 120,
      elu: 0.95,
    });
  });

  it('caps distinct activity keys at 32 and folds overflow into other, without attaching below 500ms', () => {
    const mild = setup([sample()], { p95Ms: 90, maxMs: 499, elu: 0.9 });
    noteMainActivity('git', 50);
    mild.monitor.sampleOnce(0);
    expect(mild.logger.warn).toHaveBeenCalledWith('perf.main', 'event loop stall', {
      maxLagMs: 499,
      p95LagMs: 90,
      elu: 0.9,
    });

    // mild sample 已清空计数；验证 50 种不同键封顶 32，溢出归入 other: 18
    const severe = setup([sample()], { p95Ms: 200, maxMs: 800, elu: 0.95 });
    for (let i = 0; i < 50; i += 1) noteMainActivity(`ipc:ch-${i}`, 1000 + i);
    severe.monitor.sampleOnce(0);
    const data = severe.logger.warn.mock.calls[0]?.[2] as { activity?: { total: number; other?: number; last: string } };
    expect(data.activity?.total).toBe(50);
    expect(data.activity?.other).toBe(18);
    expect(data.activity?.last).toBe('ipc:ch-49');
  });

  it('clears activity counters across an observation gap', () => {
    const { monitor, logger } = setup([sample()], { p95Ms: 200, maxMs: 900, elu: 0.95 });
    monitor.sampleOnce(0);
    logger.warn.mockClear();
    noteMainActivity('git', 100);
    monitor.sampleOnce(130_000);
    expect(logger.warn).not.toHaveBeenCalled();
    // 紧随 gap 后的下一次正常采样也不得把 gap 前活动带进来
    monitor.sampleOnce(160_000);
    expect(logger.warn).toHaveBeenCalledWith('perf.main', 'event loop stall', {
      maxLagMs: 900,
      p95LagMs: 200,
      elu: 0.95,
    });
  });

  it('does not spam process bloat for high processMemoryMb when processCount is below warnCount', () => {
    const highMem = setup([sample({ processCount: 13, processMemoryMb: 2048 })]);
    highMem.monitor.sampleOnce(0);
    expect(highMem.onPressure).not.toHaveBeenCalled();
    expect(highMem.logger.warn).not.toHaveBeenCalled();

    const veryHighMem = setup([sample({ processCount: 13, processMemoryMb: 4800 })]);
    veryHighMem.monitor.sampleOnce(0);
    expect(veryHighMem.onPressure).not.toHaveBeenCalled();
    expect(veryHighMem.logger.warn).not.toHaveBeenCalled();
  });

  it('includes read-only managedChildCount and optional lastDiagChild in perf.main window without triggering pressure', () => {
    const epochBase = 1_700_000_000_000;
    let wallClock = epochBase;
    const { monitor, logger, onPressure } = setup([sample()], undefined, { wallNow: () => wallClock });
    trackAppChildPid(77001);
    trackAppChildPid(77002);

    // Monotonic sampleOnce(0..300_000) vs Unix epoch wallClock (1.7e12): clocks are distinct as in production
    for (let at = 0; at <= 300_000; at += 30_000) {
      wallClock = epochBase + at;
      monitor.sampleOnce(at);
    }
    expect(logger.info).toHaveBeenCalledTimes(1);
    const firstWindow = logger.info.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(firstWindow.managedChildCount).toBe(2);
    expect(firstWindow.lastDiagChild).toBeUndefined();
    expect(onPressure).not.toHaveBeenCalled();

    const diagAt = epochBase + 250_000;
    recordLatestDiagnosisSummary({ childCount: 5, childMemMb: 1842.6, at: diagAt });
    untrackAppChildPid(77002);
    for (let at = 330_000; at <= 600_000; at += 30_000) {
      wallClock = epochBase + at;
      monitor.sampleOnce(at);
    }
    expect(logger.info).toHaveBeenCalledTimes(2);
    const secondWindow = logger.info.mock.calls[1]?.[2] as Record<string, unknown>;
    expect(secondWindow.managedChildCount).toBe(1);
    expect(secondWindow.lastDiagChild).toEqual({ count: 5, memMb: 1842.6, at: diagAt });
    expect(onPressure).not.toHaveBeenCalled();

    // TTL 过期后（>10min），perf.main window 不再重复输出过时 lastDiagChild
    for (let at = 630_000; at <= 900_000; at += 30_000) {
      wallClock = epochBase + at;
      monitor.sampleOnce(at);
    }
    expect(logger.info).toHaveBeenCalledTimes(3);
    const thirdWindow = logger.info.mock.calls[2]?.[2] as Record<string, unknown>;
    expect(thirdWindow.lastDiagChild).toBeUndefined();
  });

  it('attaches inFlight operations and slowSync spans on severe event loop stalls (>= 500ms)', () => {
    let wallClock = 10_000;
    const { monitor, logger } = setup([sample()], { p95Ms: 80, maxMs: 1200, elu: 0.9 }, { wallNow: () => wallClock });
    const endFlight = beginMainInFlight('ipc:session:changes-list', 6_500);
    recordMainSyncSpan('store:sync-load', 420.5, 9_500);
    noteMainActivity('store:sync-load', 9_500);

    monitor.sampleOnce(0);
    expect(logger.warn).toHaveBeenCalledWith(
      'perf.main',
      'event loop stall',
      expect.objectContaining({
        maxLagMs: 1200,
        inFlight: [{ kind: 'ipc:session:changes-list', count: 1, oldestMs: 3500 }],
        slowSync: [{ kind: 'store:sync-load', ms: 420.5, at: 9_500 }],
      }),
    );

    // Next stall window should not repeat consumed slowSync, and once inFlight ends it is omitted;
    // also tolerates sub-100ms setInterval jitter (29,950ms) so consecutive 30s stalls aren't dropped.
    endFlight();
    logger.warn.mockClear();
    wallClock += 29_950;
    monitor.sampleOnce(29_950);
    expect(logger.warn).toHaveBeenCalledWith('perf.main', 'event loop stall', {
      maxLagMs: 1200,
      p95LagMs: 80,
      elu: 0.9,
    });
  });
});
