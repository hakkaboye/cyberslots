/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest';

import {
  markSessionSwitchIpcSettled,
  markSessionSwitchStart,
  ProjectorPerfTracker,
  RendererPerfMonitor,
  rendererPerfMonitor,
  ResidentThrashTracker,
  unwrapProjectorSet,
} from './perfMonitor';

const logger = () => ({ info: vi.fn(), warn: vi.fn() });

describe('RendererPerfMonitor', () => {
  it('collects longtasks from 50ms, alerts from 200ms and throttles jank', () => {
    let now = 0;
    const log = logger();
    const monitor = new RendererPerfMonitor(log, () => now);
    monitor.recordLongTask(49, 'session');
    monitor.recordLongTask(200, 'session');
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith('perf.renderer', 'renderer jank', {
      maxTaskMs: 200,
      longTasks: 1,
      droppedFrames: 0,
      activeView: 'session',
    });
    monitor.recordLongTask(240, 'session');
    expect(log.warn).toHaveBeenCalledTimes(1);
    now = 30_000;
    monitor.recordLongTask(220, 'session');
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it('emits one non-empty five-minute window and stays silent when idle', () => {
    let now = 0;
    const log = logger();
    const monitor = new RendererPerfMonitor(log, () => now);
    monitor.recordLongTask(50, 'home');
    now = 299_999;
    monitor.flushWindow();
    expect(log.info).not.toHaveBeenCalled();
    now = 300_000;
    monitor.flushWindow();
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info.mock.calls[0]?.[2]).toMatchObject({ longtask: { count: 1, max: 50, slowCount: 0 }, droppedFrames: 0 });
    monitor.flushWindow(true);
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it('records switch duration and frame-drop jank', () => {
    let now = 0;
    const log = logger();
    const monitor = new RendererPerfMonitor(log, () => now);
    monitor.recordSessionSwitch('s1', 300);
    expect(log.warn).toHaveBeenCalledWith('perf.renderer', 'session switch slow', { sessionId: 's1', switchMs: 300 });
    for (let index = 0; index < 30; index += 1) monitor.recordFrame(50);
    expect(log.warn).toHaveBeenCalledWith('perf.renderer', 'renderer jank', expect.objectContaining({ droppedFrames: 60 }));
    now = 300_000;
    monitor.flushWindow();
    expect(log.info).toHaveBeenCalledWith('perf.renderer', 'window', expect.objectContaining({ droppedFrames: 60 }));
  });

  it('measures the switch through the next animation frame and recognizes the session view', () => {
    let callback: FrameRequestCallback | undefined;
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = vi.fn((fn: FrameRequestCallback) => {
      callback = fn;
      return 1;
    });
    const record = vi.spyOn(rendererPerfMonitor, 'recordSessionSwitch');
    const now = vi.spyOn(globalThis.performance, 'now').mockReturnValueOnce(5).mockReturnValueOnce(48);
    try {
      markSessionSwitchStart('s1');
      markSessionSwitchIpcSettled('s1');
      expect(callback).toBeDefined();
      callback?.(48);
      expect(record).toHaveBeenCalledWith('s1', 43);
    } finally {
      window.requestAnimationFrame = originalRaf;
      record.mockRestore();
      now.mockRestore();
    }
  });

  it('uses the actual chat scroller for activeView and ignores hidden-page longtasks', () => {
    const log = logger();
    const monitor = new RendererPerfMonitor(log, () => 0);
    const scroller = document.createElement('div');
    scroller.setAttribute('data-chat-scroll', 's1');
    document.body.append(scroller);
    monitor.recordLongTask(220);
    expect(log.warn).toHaveBeenCalledWith('perf.renderer', 'renderer jank', expect.objectContaining({ activeView: 'session' }));
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    monitor.recordLongTask(500);
    expect(log.warn).toHaveBeenCalledTimes(1);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    scroller.remove();

    const mission = document.createElement('div');
    mission.setAttribute('data-testid', 'mission-control-view');
    document.body.append(mission);
    const log2 = logger();
    const monitor2 = new RendererPerfMonitor(log2, () => 0);
    monitor2.recordLongTask(220);
    expect(log2.warn).toHaveBeenCalledWith('perf.renderer', 'renderer jank', expect.objectContaining({ activeView: 'mission' }));
    mission.remove();

    const race = document.createElement('div');
    race.setAttribute('data-testid', 'race-view');
    document.body.append(race);
    const log3 = logger();
    const monitor3 = new RendererPerfMonitor(log3, () => 0);
    monitor3.recordLongTask(220);
    expect(log3.warn).toHaveBeenCalledWith('perf.renderer', 'renderer jank', expect.objectContaining({ activeView: 'race' }));
    race.remove();
  });

  it('caps slow-switch alerts at five per window with throttling', () => {
    let now = 0;
    const log = logger();
    const monitor = new RendererPerfMonitor(log, () => now);
    for (let index = 0; index < 10; index += 1) {
      now = index * 30_000;
      monitor.recordSessionSwitch(`s-${index}`, 400);
    }
    expect(log.warn).toHaveBeenCalledTimes(5);
  });

  it('honors CS_PERF_LOG=off', () => {
    process.env.CS_PERF_LOG = 'off';
    const log = logger();
    const monitor = new RendererPerfMonitor(log, () => 0);
    monitor.recordLongTask(500);
    monitor.recordSessionSwitch('s1', 500);
    expect(log.warn).not.toHaveBeenCalled();
    delete process.env.CS_PERF_LOG;
  });

  it('honors the renderer URL flag without process.env', () => {
    window.history.replaceState({}, '', '?csPerfLog=off');
    const log = logger();
    const monitor = new RendererPerfMonitor(log, () => 0);
    monitor.recordLongTask(500);
    expect(log.warn).not.toHaveBeenCalled();
    window.history.replaceState({}, '', '/');
  });

  it('records zero-body input latency, throttles alerts at 100ms, and flushes window stats', () => {
    let now = 0;
    const log = logger();
    const monitor = new RendererPerfMonitor(log, () => now);
    monitor.recordInputLatency(39, 'keydown', 'session');
    expect(log.warn).not.toHaveBeenCalled();
    monitor.recordInputLatency(65, 'input', 'session');
    expect(log.warn).not.toHaveBeenCalled();
    monitor.recordInputLatency(142.4, 'keydown', 'session');
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith('perf.renderer', 'input latency slow', {
      latencyMs: 142.4,
      eventType: 'keydown',
      activeView: 'session',
    });
    // Throttled within 15s
    now = 5_000;
    monitor.recordInputLatency(180, 'keydown', 'session');
    expect(log.warn).toHaveBeenCalledTimes(1);
    // Allowed after 15s
    now = 16_000;
    monitor.recordInputLatency(120, 'input', 'session');
    expect(log.warn).toHaveBeenCalledTimes(2);
    // Included in 5-min window summary
    now = 300_000;
    monitor.flushWindow();
    expect(log.info).toHaveBeenCalledWith(
      'perf.renderer',
      'window',
      expect.objectContaining({
        inputLatency: expect.objectContaining({ count: 4, slowCount: 3, max: 180 }),
      }),
    );
  });

  it('traces composer.expand duration, dropped frames, and in-animation long tasks without text payloads', () => {
    let now = 1_000;
    const log = logger();
    const monitor = new RendererPerfMonitor(log, () => now);
    const span = monitor.beginComposerExpandTrace('expand', 300);
    now = 1_060;
    monitor.recordFrame(66); // ~3 dropped frames
    monitor.recordLongTask(85, 'session');
    now = 1_320;
    span.finish('settled');

    expect(log.info).toHaveBeenCalledWith('perf.renderer', 'composer.expand', {
      direction: 'expand',
      outcome: 'settled',
      plannedMs: 300,
      elapsedMs: 320,
      frames: 1,
      droppedFrames: 3,
      longTasks: 1,
      maxLongTaskMs: 85,
      activeView: 'home',
    });
    expect(log.warn).toHaveBeenCalledWith(
      'perf.renderer',
      'composer.expand slow',
      expect.objectContaining({ direction: 'expand', droppedFrames: 3, longTasks: 1, maxLongTaskMs: 85 }),
    );
    // Idempotent finish
    span.finish('interrupted');
    expect(log.info).toHaveBeenCalledTimes(1);

    // Pre-trace frame (frameEndAt <= span.startedAt) & pre-trace longtask (entryStartAt < span.startedAt)
    // must NOT pollute animation span; straddling frame clips to post-start portion only.
    log.info.mockClear();
    log.warn.mockClear();
    now = 2_000;
    const span2 = monitor.beginComposerExpandTrace('collapse', 240);
    // Ended right at 2000 (<= startedAt) -> completely ignored by span2
    monitor.recordFrame(80, 1_920);
    // Pre-trace longtask started before 2000 -> ignored by span2
    monitor.recordLongTask(85, 'session', 1_950);
    // Straddling frame: started at 1988, ended at 2012 (post-start 12ms -> 0 dropped, 1 frame)
    monitor.recordFrame(24, 1_988);
    // Healthy in-span frame
    monitor.recordFrame(16, 2_012);
    now = 2_240;
    span2.finish('settled');
    expect(log.info).toHaveBeenCalledWith(
      'perf.renderer',
      'composer.expand',
      expect.objectContaining({
        direction: 'collapse',
        outcome: 'settled',
        frames: 2,
        droppedFrames: 0,
        longTasks: 0,
        maxLongTaskMs: 0,
      }),
    );
    expect(log.warn).not.toHaveBeenCalled();

    // Instant outcome & snapshotWindow exposes inputLatency & stop() silences dangling finish
    log.info.mockClear();
    monitor.recordInputLatency(55, 'input', 'session');
    expect(monitor.snapshotWindow().inputLatency?.count).toBe(1);
    const instantSpan = monitor.beginComposerExpandTrace('expand', 0);
    instantSpan.finish('instant');
    expect(log.info).toHaveBeenCalledWith(
      'perf.renderer',
      'composer.expand',
      expect.objectContaining({ outcome: 'instant', plannedMs: 0 }),
    );
    log.info.mockClear();
    const dangling = monitor.beginComposerExpandTrace('expand', 200);
    monitor.stop();
    dangling.finish('interrupted');
    expect(log.info).not.toHaveBeenCalled();
  });
});

describe('ProjectorPerfTracker', () => {
  it('stays silent on low-load discrete events and healthy 16ms multi-session streaming', () => {
    // Low-load discrete events (51 sets / 51 envelopes, ratio=1) must NOT falsely alarm.
    let now = 0;
    const lowLoadLog = logger();
    const lowLoad = new ProjectorPerfTracker(lowLoadLog, () => now);
    for (let i = 0; i < 51; i += 1) {
      lowLoad.noteBatch(`s-${i % 3}`, 1);
      lowLoad.noteSet();
    }
    now = 30_000;
    lowLoad.noteBatch('s-0', 1);
    expect(lowLoadLog.warn).not.toHaveBeenCalled();

    // Healthy 1-envelope/tick streaming with a couple of normal multi-set lifecycle events (e.g. session.status / turn.ended):
    // 300 delta envelopes (300 sets) + 2 lifecycle envelopes (5 sets) -> 302/305 (ratio ~0.99 >= 0.85) must stay silent.
    now = 0;
    const lifecycleLog = logger();
    const lifecycle = new ProjectorPerfTracker(lifecycleLog, () => now);
    for (let i = 0; i < 300; i += 1) {
      lifecycle.noteBatch('s-0', 1);
      lifecycle.noteSet();
    }
    lifecycle.noteBatch('s-0', 1);
    lifecycle.noteSet(2);
    lifecycle.noteBatch('s-0', 1);
    lifecycle.noteSet(3);
    now = 30_000;
    lifecycle.noteBatch('s-0', 1);
    lifecycle.noteSet();
    expect(lifecycleLog.warn).not.toHaveBeenCalled();

    // Window boundary split test: a batch arriving exactly at now=30_000 flushes the OLD window BEFORE incrementing,
    // so the new batch and its synchronous noteSet stay in the SAME new window (never leaving an orphaned set in window 2).
    now = 0;
    const boundaryLog = logger();
    const boundary = new ProjectorPerfTracker(boundaryLog, () => now);
    for (let i = 0; i < 300; i += 1) {
      boundary.noteBatch('s-0', 1);
      boundary.noteSet();
    }
    now = 30_000;
    boundary.noteBatch('s-0', 1);
    boundary.noteSet();
    expect(boundary.snapshot()).toMatchObject({ batches: 1, envelopes: 1, sets: 1 });
    for (let i = 0; i < 299; i += 1) {
      boundary.noteBatch('s-0', 1);
      boundary.noteSet();
    }
    now = 60_000;
    boundary.noteBatch('s-0', 1);
    expect(boundaryLog.warn).not.toHaveBeenCalled();

    // Healthy 16ms multi-session streaming: 900 sets / 900 batches / 6000 envelopes, setsPerBatch=1.0, ratio=6.7.
    now = 0;
    const healthyLog = logger();
    const healthy = new ProjectorPerfTracker(healthyLog, () => now);
    for (let batch = 0; batch < 900; batch += 1) {
      healthy.noteBatch([`s-${batch % 12}`, `s-${(batch + 1) % 12}`], 6);
      healthy.noteSet();
    }
    healthy.noteEnvelopes(600);
    now = 30_000;
    healthy.noteBatch('s-0', 0);
    healthy.noteSet();
    expect(healthyLog.warn).not.toHaveBeenCalled();
  });

  it('flags broken batching (low ratio or high setsPerBatch) and 60fps physical cap with batch telemetry', () => {
    // 1) Low ratio: sets=360, envelopes=300 (ratio=0.833 < 0.85, sustained per-envelope amplification).
    let now = 0;
    const lowRatioLog = logger();
    const lowRatio = new ProjectorPerfTracker(lowRatioLog, () => now);
    for (let i = 0; i < 300; i += 1) {
      lowRatio.noteBatch(`s-${i % 4}`, 1);
    }
    lowRatio.noteSet(360);
    now = 30_000;
    lowRatio.noteSet();
    expect(lowRatioLog.warn).toHaveBeenCalledWith(
      'perf.renderer',
      'projector storm',
      expect.objectContaining({
        windowMs: 30_000,
        sets: 360,
        envelopes: 300,
        batches: 300,
        setsPerBatch: 1.2,
        activeSessions: 4,
        envelopePerSet: 0.8,
        forcedRehydrates: 0,
        gap: 0,
        digestMismatch: 0,
        missingAnchor: 0,
      }),
    );

    // 2) Broken batching: sets=650, batches=100 (setsPerBatch=6.5 > 2.5), even when envelopePerSet > 1.
    now = 0;
    const highSpbLog = logger();
    const highSpb = new ProjectorPerfTracker(highSpbLog, () => now);
    for (let i = 0; i < 100; i += 1) {
      highSpb.noteBatch([`s-${i % 8}`, `s-${(i + 1) % 8}`], 20);
    }
    highSpb.noteSet(650);
    now = 30_000;
    highSpb.noteSet();
    expect(highSpbLog.warn).toHaveBeenCalledWith(
      'perf.renderer',
      'projector storm',
      expect.objectContaining({
        sets: 650,
        envelopes: 2000,
        batches: 100,
        setsPerBatch: 6.5,
        activeSessions: 8,
        envelopePerSet: 3.1,
      }),
    );

    // 2b) Severe spike with < 60 batches (batches=50, envelopes=2500, sets=1000, setsPerBatch=20.0) MUST fire.
    now = 0;
    const spikeLog = logger();
    const spike = new ProjectorPerfTracker(spikeLog, () => now);
    for (let i = 0; i < 50; i += 1) {
      spike.noteBatch(`s-${i % 5}`, 50);
    }
    spike.noteSet(1000);
    now = 30_000;
    spike.noteSet();
    expect(spikeLog.warn).toHaveBeenCalledWith(
      'perf.renderer',
      'projector storm',
      expect.objectContaining({
        sets: 1000,
        envelopes: 2500,
        batches: 50,
        setsPerBatch: 20,
        activeSessions: 5,
        envelopePerSet: 2.5,
      }),
    );

    // 3) Above 60fps physical cap: sets >= 1800.
    now = 0;
    const capLog = logger();
    const cap = new ProjectorPerfTracker(capLog, () => now);
    for (let i = 0; i < 1800; i += 1) {
      cap.noteBatch(`s-${i % 6}`, 10);
    }
    cap.noteSet(1800);
    now = 30_000;
    cap.noteSet();
    expect(capLog.warn).toHaveBeenCalledWith(
      'perf.renderer',
      'projector storm',
      expect.objectContaining({
        sets: 1800,
        batches: 1800,
        setsPerBatch: 1,
        activeSessions: 6,
      }),
    );
  });

  it('caps activeSessions at 64 and clears window state on reset', () => {
    let now = 0;
    const log = logger();
    const tracker = new ProjectorPerfTracker(log, () => now);
    tracker.noteBatch(
      Array.from({ length: 100 }, (_, i) => `session-${i}`),
      100,
    );
    expect(tracker.snapshot().activeSessions).toBe(64);
    expect(tracker.snapshot().batches).toBe(1);

    tracker.noteRehydrate('gap');
    now = 30_000;
    tracker.noteSet();
    expect(log.warn).toHaveBeenCalledWith(
      'perf.renderer',
      'projector storm',
      expect.objectContaining({
        activeSessions: 64,
        batches: 1,
        forcedRehydrates: 1,
        gap: 1,
      }),
    );
    // The triggering noteSet() at now=30_000 starts the new window after the previous window is flushed.
    expect(tracker.snapshot()).toEqual({
      envelopes: 0,
      sets: 1,
      batches: 0,
      activeSessions: 0,
      rehydrates: { gap: 0, digestMismatch: 0, missingAnchor: 0 },
    });
  });

  it('wrapSet ignores no-op function updaters (next === s), counts real updates, and unwraps to baseSet', () => {
    const log = logger();
    const tracker = new ProjectorPerfTracker(log, () => 0);
    let state = { count: 1 };
    const baseSet = vi.fn((partial: Partial<typeof state> | ((s: typeof state) => Partial<typeof state>)) => {
      const next = typeof partial === 'function' ? partial(state) : partial;
      if (!Object.is(next, state)) state = { ...state, ...next };
    });
    const wrapped = tracker.wrapSet(baseSet);

    // No-op updater returning prev reference records 0 sets.
    wrapped((s) => s);
    expect(tracker.snapshot().sets).toBe(0);

    // Mutating updater records 1 set.
    wrapped((s) => ({ count: s.count + 1 }));
    expect(state.count).toBe(2);
    expect(tracker.snapshot().sets).toBe(1);

    // Object partial records 1 set.
    wrapped({ count: 3 });
    expect(state.count).toBe(3);
    expect(tracker.snapshot().sets).toBe(2);

    // Unwrapping returns exact baseSet (even across nested wraps) and bypasses tracker.
    const rewrapped = tracker.wrapSet(wrapped);
    expect(unwrapProjectorSet(wrapped)).toBe(baseSet);
    expect(unwrapProjectorSet(rewrapped)).toBe(baseSet);
    unwrapProjectorSet(wrapped)({ count: 4 });
    expect(state.count).toBe(4);
    expect(tracker.snapshot().sets).toBe(2);

    // Re-wrapped set counts exactly 1 per real write (never double-counts) and 0 for no-op updaters.
    baseSet.mockClear();
    rewrapped((s) => s);
    expect(tracker.snapshot().sets).toBe(2);
    expect(baseSet).toHaveBeenCalledTimes(1);

    rewrapped((s) => ({ count: s.count + 1 }));
    expect(state.count).toBe(5);
    expect(tracker.snapshot().sets).toBe(3);
    expect(baseSet).toHaveBeenCalledTimes(2);

    rewrapped({ count: 6 });
    expect(state.count).toBe(6);
    expect(tracker.snapshot().sets).toBe(4);
    expect(baseSet).toHaveBeenCalledTimes(3);
  });

  it('scales count thresholds on long sleep-wake/background-throttled windows while keeping forced rehydrate unscaled', () => {
    // 180s window (scale=6): 1,800 healthy sets (10 sets/s) stay well below scaled cap (10,800) and stay silent.
    let now = 0;
    const throttledLog = logger();
    const throttled = new ProjectorPerfTracker(throttledLog, () => now);
    for (let i = 0; i < 1799; i += 1) {
      throttled.noteBatch(`s-${i % 6}`, 2);
      throttled.noteSet();
    }
    now = 180_000;
    throttled.noteBatch('s-0', 2);
    throttled.noteSet();
    expect(throttledLog.warn).not.toHaveBeenCalled();

    // Forced rehydrate in a 180s window STILL fires (unscaled).
    now = 0;
    const rehydrateLog = logger();
    const rehydrate = new ProjectorPerfTracker(rehydrateLog, () => now);
    rehydrate.noteRehydrate('gap');
    now = 180_000;
    rehydrate.noteBatch('s-0', 1);
    expect(rehydrateLog.warn).toHaveBeenCalledWith(
      'perf.renderer',
      'projector storm',
      expect.objectContaining({
        windowMs: 180_000,
        forcedRehydrates: 1,
        gap: 1,
      }),
    );
  });

  it('flushes isolated rehydrates on a timer and honors the off switch', () => {
    vi.useFakeTimers();
    let now = 0;
    const log = logger();
    const tracker = new ProjectorPerfTracker(log, () => now);
    tracker.start();
    tracker.noteRehydrate('gap');
    now = 30_000;
    vi.advanceTimersByTime(30_000);
    expect(log.warn).toHaveBeenCalledWith(
      'perf.renderer',
      'projector storm',
      expect.objectContaining({
        forcedRehydrates: 1,
        gap: 1,
        batches: 0,
        setsPerBatch: 0,
        activeSessions: 0,
      }),
    );
    tracker.stop();

    process.env.CS_PERF_LOG = 'off';
    const disabled = new ProjectorPerfTracker(log, () => 0);
    disabled.noteBatch('s-off', 350);
    disabled.noteSet(350);
    expect(log.warn).toHaveBeenCalledTimes(1);
    delete process.env.CS_PERF_LOG;
    vi.useRealTimers();
  });

  it('reports real set counts, envelope ratio and rehydrate causes', () => {
    let now = 0;
    const log = logger();
    const tracker = new ProjectorPerfTracker(log, () => now);
    tracker.noteBatch('s-1', 20);
    tracker.noteSet(3);
    tracker.noteRehydrate('digestMismatch');
    now = 30_000;
    tracker.noteSet();
    expect(log.warn).toHaveBeenCalledWith(
      'perf.renderer',
      'projector storm',
      expect.objectContaining({
        sets: 3,
        envelopes: 20,
        batches: 1,
        setsPerBatch: 3,
        activeSessions: 1,
        forcedRehydrates: 1,
        digestMismatch: 1,
      }),
    );
  });
});

describe('ResidentThrashTracker', () => {
  it('warns on five evictions per minute and immediate reload of the same session', () => {
    let now = 0;
    const log = logger();
    const tracker = new ResidentThrashTracker(log, () => now);
    tracker.noteEvictions(['a', 'b', 'c', 'd', 'e']);
    expect(log.warn).toHaveBeenCalledWith('perf.renderer', 'resident thrash', expect.objectContaining({ reason: 'eviction-burst' }));
    now = 60_001;
    tracker.noteEvictions(['s1']);
    now += 5_000;
    tracker.noteReload('s1');
    expect(log.warn).toHaveBeenCalledWith('perf.renderer', 'resident thrash', expect.objectContaining({ reason: 'immediate-reload', sessionId: 's1' }));
  });
});
