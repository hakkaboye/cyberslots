import {
  PERF_BUDGETS,
  PERF_MAX_WINDOW_KEYS,
  PERF_RENDERER_PROJECTOR_WINDOW_MS,
  PERF_SLOW_OPS_PER_WINDOW,
  PERF_THROTTLE_MS,
  PERF_WINDOW_MS,
  perfLoggingEnabled,
} from '@shared/perfBudgets';
import { PerfWindow, perfNow } from '@shared/perfWindow';
import { rlog } from './logger';

type PerfLogger = Pick<typeof rlog, 'info' | 'warn'>;
type RehydrateReason = 'gap' | 'digestMismatch' | 'missingAnchor';
export type ComposerExpandDirection = 'expand' | 'collapse';
export type ComposerExpandOutcome = 'settled' | 'interrupted' | 'instant';

interface ActiveAnimationSpan {
  readonly direction: ComposerExpandDirection;
  readonly plannedMs: number;
  readonly startedAt: number;
  frames: number;
  droppedFrames: number;
  longTasks: number;
  maxLongTaskMs: number;
  finished: boolean;
}

const INPUT_EVENT_NAMES = new Set(['keydown', 'keypress', 'keyup', 'input', 'beforeinput', 'compositionend']);

export class RendererPerfMonitor {
  private longTasks = new PerfWindow(PERF_BUDGETS['renderer.longtask'].warnMs);
  private sessionSwitches = new PerfWindow(PERF_BUDGETS['renderer.sessionSwitch'].warnMs);
  private inputLatencies = new PerfWindow(PERF_BUDGETS['renderer.inputLatency'].warnMs);
  private windowStartedAt = 0;
  private frames = 0;
  private droppedFrames = 0;
  private jankFrames = 0;
  private jankDroppedFrames = 0;
  private recentMaxTaskMs = 0;
  private recentLongTasks = 0;
  private lastJankWarnAt = Number.NEGATIVE_INFINITY;
  private switchWarnWindowAt = 0;
  private switchWarnCount = 0;
  private lastSwitchWarnAt = Number.NEGATIVE_INFINITY;
  private inputWarnWindowAt = 0;
  private inputWarnCount = 0;
  private lastInputWarnAt = Number.NEGATIVE_INFINITY;
  private lastExpandWarnAt = Number.NEGATIVE_INFINITY;
  private activeSpans = new Set<ActiveAnimationSpan>();
  private activeFrameUntil = 0;
  private observer?: PerformanceObserver;
  private eventObserver?: PerformanceObserver;
  private flushTimer?: ReturnType<typeof setInterval>;
  private frameHandle?: number;
  private previousFrameAt?: number;
  private started = false;

  constructor(
    private readonly logger: PerfLogger = rlog,
    private readonly now: () => number = perfNow,
  ) {}

  start(): void {
    if (this.started || !perfLoggingEnabled()) return;
    this.started = true;
    this.windowStartedAt = this.now();
    if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
      this.observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) this.recordLongTask(entry.duration, currentActiveView(), entry.startTime);
      });
      this.observer.observe({ type: 'longtask', buffered: true });
    }
    if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('event')) {
      try {
        this.eventObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (!INPUT_EVENT_NAMES.has(entry.name)) continue;
            this.recordInputLatency(entry.duration, entry.name);
          }
        });
        this.eventObserver.observe({
          type: 'event',
          buffered: false,
          durationThreshold: PERF_BUDGETS['renderer.inputLatency'].collectMs,
        } as PerformanceObserverInit);
      } catch {
        this.eventObserver = undefined;
      }
    }
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    document.addEventListener('pointerdown', this.onActivity, { passive: true });
    document.addEventListener('keydown', this.onActivity, { passive: true });
    this.flushTimer = setInterval(() => this.flushWindow(), PERF_THROTTLE_MS.rendererFlush);
  }

  stop(): void {
    this.started = false;
    this.observer?.disconnect();
    this.observer = undefined;
    this.eventObserver?.disconnect();
    this.eventObserver = undefined;
    for (const span of this.activeSpans) span.finished = true;
    this.activeSpans.clear();
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = undefined;
    if (this.frameHandle !== undefined) cancelAnimationFrame(this.frameHandle);
    this.frameHandle = undefined;
    this.previousFrameAt = undefined;
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    document.removeEventListener('pointerdown', this.onActivity);
    document.removeEventListener('keydown', this.onActivity);
  }

  recordLongTask(ms: number, activeView = currentActiveView(), entryStartAt?: number): void {
    if (!perfLoggingEnabled() || document.visibilityState !== 'visible') return;
    const now = this.now();
    this.armFrameSampling();
    if (ms >= PERF_BUDGETS['renderer.longtask'].collectMs) {
      this.longTasks.observe(ms, now);
      this.recentLongTasks += 1;
      this.recentMaxTaskMs = Math.max(this.recentMaxTaskMs, ms);
      for (const span of this.activeSpans) {
        // 仅归因于动画起点之后启动的长任务，避免 pointerdown 等前置任务污染展开动画指标。
        if (entryStartAt !== undefined && entryStartAt < span.startedAt) continue;
        span.longTasks += 1;
        if (ms > span.maxLongTaskMs) span.maxLongTaskMs = ms;
      }
    }
    if (ms >= PERF_BUDGETS['renderer.longtask'].warnMs) this.warnJank(now, activeView);
  }

  recordFrame(deltaMs: number, frameStartAt?: number): void {
    if (!perfLoggingEnabled()) return;
    const dropped = Math.max(0, Math.round(deltaMs / (1000 / 60)) - 1);
    this.frames += 1;
    this.droppedFrames += dropped;
    this.jankFrames += 1;
    this.jankDroppedFrames += dropped;
    for (const span of this.activeSpans) {
      if (frameStartAt !== undefined) {
        const frameEndAt = frameStartAt + deltaMs;
        if (frameEndAt <= span.startedAt) continue;
        const spanDelta = frameStartAt < span.startedAt ? frameEndAt - span.startedAt : deltaMs;
        span.frames += 1;
        span.droppedFrames += Math.max(0, Math.round(spanDelta / (1000 / 60)) - 1);
        continue;
      }
      span.frames += 1;
      span.droppedFrames += dropped;
    }
    const now = this.now();
    if (this.jankFrames >= 30 && this.jankDroppedFrames / this.jankFrames >= PERF_BUDGETS['renderer.droppedFrameRatio'].warnRatio) {
      this.warnJank(now, currentActiveView());
    }
  }

  /** 记录输入按键/编辑事件响应延迟（INP 维度；仅记毫秒与事件名，绝不记按键字符或正文）。 */
  recordInputLatency(ms: number, eventType: string, activeView = currentActiveView()): void {
    if (!perfLoggingEnabled() || document.visibilityState !== 'visible') return;
    if (!Number.isFinite(ms) || ms < PERF_BUDGETS['renderer.inputLatency'].collectMs) return;
    const now = this.now();
    this.inputLatencies.observe(ms, now);
    if (ms >= PERF_BUDGETS['renderer.inputLatency'].warnMs) {
      if (now - this.inputWarnWindowAt >= PERF_WINDOW_MS) {
        this.inputWarnWindowAt = now;
        this.inputWarnCount = 0;
      }
      if (
        this.inputWarnCount < PERF_SLOW_OPS_PER_WINDOW &&
        now - this.lastInputWarnAt >= PERF_THROTTLE_MS.rendererInput
      ) {
        this.inputWarnCount += 1;
        this.lastInputWarnAt = now;
        this.logger.warn('perf.renderer', 'input latency slow', {
          latencyMs: Math.round(ms * 10) / 10,
          eventType,
          activeView,
        });
      }
    }
  }

  /** 启动 `composer.expand` 专项动效追踪（零正文：仅记起止耗时、掉帧与动画期间长任务）。 */
  beginComposerExpandTrace(
    direction: ComposerExpandDirection,
    plannedMs: number,
  ): { finish: (outcome: ComposerExpandOutcome) => void } {
    if (!perfLoggingEnabled()) return { finish: () => undefined };
    const span: ActiveAnimationSpan = {
      direction,
      plannedMs: Math.max(0, Math.round(plannedMs)),
      startedAt: this.now(),
      frames: 0,
      droppedFrames: 0,
      longTasks: 0,
      maxLongTaskMs: 0,
      finished: false,
    };
    this.activeSpans.add(span);
    this.armFrameSampling();
    return {
      finish: (outcome) => {
        if (span.finished) return;
        span.finished = true;
        this.activeSpans.delete(span);
        if (!perfLoggingEnabled()) return;
        const now = this.now();
        const elapsedMs = Math.round(Math.max(0, now - span.startedAt) * 10) / 10;
        const maxLongTaskMs = Math.round(span.maxLongTaskMs * 10) / 10;
        const data = {
          direction: span.direction,
          outcome,
          plannedMs: span.plannedMs,
          elapsedMs,
          frames: span.frames,
          droppedFrames: span.droppedFrames,
          longTasks: span.longTasks,
          maxLongTaskMs,
          activeView: currentActiveView(),
        };
        this.logger.info('perf.renderer', 'composer.expand', data);
        const budget = PERF_BUDGETS['renderer.composerExpand'];
        const slow =
          span.droppedFrames >= budget.warnDroppedFrames ||
          maxLongTaskMs >= budget.warnMaxTaskMs ||
          (outcome === 'settled' && elapsedMs > span.plannedMs + budget.warnOverrunMs);
        if (slow && now - this.lastExpandWarnAt >= PERF_THROTTLE_MS.rendererComposerExpand) {
          this.lastExpandWarnAt = now;
          this.logger.warn('perf.renderer', 'composer.expand slow', data);
        }
      },
    };
  }

  recordSessionSwitch(sessionId: string, ms: number): void {
    if (!perfLoggingEnabled()) return;
    const now = this.now();
    this.sessionSwitches.observe(ms, now);
    if (ms >= PERF_BUDGETS['renderer.sessionSwitch'].warnMs) {
      if (now - this.switchWarnWindowAt >= PERF_WINDOW_MS) {
        this.switchWarnWindowAt = now;
        this.switchWarnCount = 0;
      }
      if (this.switchWarnCount < PERF_SLOW_OPS_PER_WINDOW && now - this.lastSwitchWarnAt >= PERF_THROTTLE_MS.rendererSwitch) {
        this.switchWarnCount += 1;
        this.lastSwitchWarnAt = now;
        this.logger.warn('perf.renderer', 'session switch slow', { sessionId, switchMs: Math.round(ms * 10) / 10 });
      }
    }
  }

  snapshotWindow(): {
    visibilityState: string;
    blind: boolean;
    longtask: ReturnType<PerfWindow['snapshot']>;
    sessionSwitch: ReturnType<PerfWindow['snapshot']>;
    inputLatency: ReturnType<PerfWindow['snapshot']>;
    frames: number;
    droppedFrames: number;
    windowStartedAt: number;
  } {
    const now = this.now();
    return {
      visibilityState: document.visibilityState,
      blind: document.visibilityState !== 'visible',
      longtask: this.longTasks.snapshot(now),
      sessionSwitch: this.sessionSwitches.snapshot(now),
      inputLatency: this.inputLatencies.snapshot(now),
      frames: this.frames,
      droppedFrames: this.droppedFrames,
      windowStartedAt: this.windowStartedAt,
    };
  }

  forceFlush(): void {
    this.flushWindow(true);
  }

  flushWindow(force = false): void {
    const now = this.now();
    if (!perfLoggingEnabled()) return;
    if (!force && now - this.windowStartedAt < PERF_WINDOW_MS) return;
    const longTasks = this.longTasks.flush(now);
    const switches = this.sessionSwitches.flush(now);
    const inputLatency = this.inputLatencies.flush(now);
    if ((longTasks?.count ?? 0) > 0 || (switches?.count ?? 0) > 0 || (inputLatency?.count ?? 0) > 0 || this.frames > 0) {
      this.logger.info('perf.renderer', 'window', {
        elapsedMs: now - this.windowStartedAt,
        longtask: longTasks,
        sessionSwitch: switches,
        ...(inputLatency && inputLatency.count > 0 ? { inputLatency } : {}),
        frames: this.frames,
        droppedFrames: this.droppedFrames,
      });
    }
    this.windowStartedAt = now;
    this.longTasks = new PerfWindow(PERF_BUDGETS['renderer.longtask'].warnMs, PERF_WINDOW_MS, now);
    this.sessionSwitches = new PerfWindow(PERF_BUDGETS['renderer.sessionSwitch'].warnMs, PERF_WINDOW_MS, now);
    this.inputLatencies = new PerfWindow(PERF_BUDGETS['renderer.inputLatency'].warnMs, PERF_WINDOW_MS, now);
    this.frames = 0;
    this.droppedFrames = 0;
  }

  private warnJank(now: number, activeView: string): void {
    if (now - this.lastJankWarnAt < PERF_THROTTLE_MS.rendererJank) return;
    this.lastJankWarnAt = now;
    this.logger.warn('perf.renderer', 'renderer jank', {
      maxTaskMs: Math.round(this.recentMaxTaskMs * 10) / 10,
      longTasks: this.recentLongTasks,
      droppedFrames: this.jankDroppedFrames,
      activeView,
    });
    this.recentMaxTaskMs = 0;
    this.recentLongTasks = 0;
    this.jankFrames = 0;
    this.jankDroppedFrames = 0;
  }

  private readonly onVisibilityChange = (): void => {
    this.previousFrameAt = undefined;
    if (document.visibilityState === 'visible') this.requestFrame();
    else if (this.frameHandle !== undefined) {
      cancelAnimationFrame(this.frameHandle);
      this.frameHandle = undefined;
    }
  };

  private readonly onActivity = (): void => {
    this.armFrameSampling();
  };

  private armFrameSampling(): void {
    if (!this.started) return;
    this.activeFrameUntil = this.now() + 2_000;
    this.requestFrame();
  }

  private requestFrame(): void {
    if (this.frameHandle !== undefined || !this.started || document.visibilityState !== 'visible') return;
    if (this.now() >= this.activeFrameUntil) {
      this.previousFrameAt = undefined;
      return;
    }
    this.frameHandle = requestAnimationFrame((at) => {
      this.frameHandle = undefined;
      if (this.previousFrameAt !== undefined) {
        const delta = Math.max(0, at - this.previousFrameAt);
        this.recordFrame(delta, this.now() - delta);
      }
      this.previousFrameAt = at;
      this.requestFrame();
    });
  }
}

type StateSetFn<S> = (partial: Partial<S> | ((state: S) => Partial<S>)) => void;
const rawSetByWrapper = new WeakMap<object, unknown>();

/** 还原由 `projectorPerfTracker.wrapSet` 包装的原始 store `set`，供异步节流写回（如 `scheduleActivityFlush`）解耦投影器同步批计数。 */
export function unwrapProjectorSet<T extends (...args: never[]) => unknown>(set: T): T {
  return (rawSetByWrapper.get(set) as T | undefined) ?? set;
}

export class ProjectorPerfTracker {
  private startedAt?: number;
  private envelopes = 0;
  private sets = 0;
  private batches = 0;
  private activeSessions = new Set<string>();
  private rehydrates = { gap: 0, digestMismatch: 0, missingAnchor: 0 };
  private flushTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly logger: PerfLogger = rlog,
    private readonly now: () => number = perfNow,
  ) {}

  start(): void {
    if (this.flushTimer || !perfLoggingEnabled()) return;
    this.flushTimer = setInterval(() => this.flushIfNeeded(), PERF_RENDERER_PROJECTOR_WINDOW_MS);
  }

  stop(): void {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = undefined;
  }

  noteEnvelopes(count: number): void {
    if (!perfLoggingEnabled()) return;
    this.flushIfNeeded();
    this.envelopes += Math.max(0, count);
  }

  noteBatch(sessionIds?: string | Iterable<string>, envelopeCount?: number): void {
    if (!perfLoggingEnabled()) return;
    this.flushIfNeeded();
    this.batches += 1;
    if (envelopeCount !== undefined) this.envelopes += Math.max(0, envelopeCount);
    if (typeof sessionIds === 'string') {
      if (sessionIds && this.activeSessions.size < PERF_MAX_WINDOW_KEYS) this.activeSessions.add(sessionIds);
    } else if (sessionIds) {
      for (const id of sessionIds) {
        if (this.activeSessions.size >= PERF_MAX_WINDOW_KEYS) break;
        if (id) this.activeSessions.add(id);
      }
    }
  }

  noteSet(count = 1): void {
    if (!perfLoggingEnabled()) return;
    this.flushIfNeeded();
    this.sets += Math.max(0, count);
  }

  /** 包装 Zustand `set`：函数式 updater 短路返回原状态引用（`Object.is(next, s)`）时不计入有效广播次数。 */
  wrapSet<S>(baseSet: StateSetFn<S>): StateSetFn<S> {
    const raw = unwrapProjectorSet(baseSet);
    const wrapped: StateSetFn<S> = (partial) => {
      if (typeof partial !== 'function') {
        this.noteSet();
        raw(partial);
        return;
      }
      let changed = false;
      raw((s) => {
        const next = partial(s);
        if (!Object.is(next, s)) changed = true;
        return next;
      });
      if (changed) this.noteSet();
    };
    rawSetByWrapper.set(wrapped, raw);
    return wrapped;
  }

  noteRehydrate(reason: RehydrateReason): void {
    if (!perfLoggingEnabled()) return;
    this.flushIfNeeded();
    this.rehydrates[reason] += 1;
  }

  snapshot(): {
    envelopes: number;
    sets: number;
    batches: number;
    activeSessions: number;
    rehydrates: Record<RehydrateReason, number>;
  } {
    return {
      envelopes: this.envelopes,
      sets: this.sets,
      batches: this.batches,
      activeSessions: this.activeSessions.size,
      rehydrates: { ...this.rehydrates },
    };
  }

  resetForTest(): void {
    this.startedAt = undefined;
    this.envelopes = 0;
    this.sets = 0;
    this.batches = 0;
    this.activeSessions.clear();
    this.rehydrates = { gap: 0, digestMismatch: 0, missingAnchor: 0 };
  }

  private flushIfNeeded(): void {
    if (!perfLoggingEnabled()) return;
    const now = this.now();
    if (this.startedAt === undefined) this.startedAt = now;
    const windowMs = now - this.startedAt;
    if (windowMs < PERF_RENDERER_PROJECTOR_WINDOW_MS) return;
    const budget = PERF_BUDGETS['renderer.projectorStorm'];
    const scale = Math.max(1, windowMs / PERF_RENDERER_PROJECTOR_WINDOW_MS);
    const forced = this.rehydrates.gap + this.rehydrates.digestMismatch + this.rehydrates.missingAnchor;
    const ratio = this.sets > 0 ? this.envelopes / this.sets : this.envelopes;
    const setsPerBatch = this.batches > 0 ? this.sets / this.batches : 0;
    const forcedStorm = forced >= budget.warnRehydrateCount;
    const batchingBroken =
      (this.sets >= budget.warnLowRatioSetCount * scale && ratio < budget.warnMaxEnvelopePerSet) ||
      (this.batches > 0 &&
        setsPerBatch > budget.warnSetsPerBatch &&
        this.sets >= budget.warnBatchBreakSetCount * scale);
    const overFrameCap = this.sets >= budget.warnSetCount * scale;
    if (forcedStorm || batchingBroken || overFrameCap) {
      this.logger.warn('perf.renderer', 'projector storm', {
        windowMs,
        sets: this.sets,
        envelopes: this.envelopes,
        batches: this.batches,
        setsPerBatch: Math.round(setsPerBatch * 10) / 10,
        activeSessions: this.activeSessions.size,
        envelopePerSet: Math.round(ratio * 10) / 10,
        forcedRehydrates: forced,
        ...this.rehydrates,
      });
    }
    this.startedAt = now;
    this.envelopes = 0;
    this.sets = 0;
    this.batches = 0;
    this.activeSessions.clear();
    this.rehydrates = { gap: 0, digestMismatch: 0, missingAnchor: 0 };
  }
}

export class ResidentThrashTracker {
  private evictions: number[] = [];
  private lastEvictedAt = new Map<string, number>();
  private lastWarnAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly logger: PerfLogger = rlog,
    private readonly now: () => number = perfNow,
  ) {}

  noteEvictions(sessionIds: readonly string[]): void {
    if (!perfLoggingEnabled()) return;
    const now = this.now();
    for (const id of sessionIds) this.lastEvictedAt.set(id, now);
    this.evictions.push(...sessionIds.map(() => now));
    this.evictions = this.evictions.filter((at) => now - at <= PERF_BUDGETS['renderer.residentThrash'].windowMs);
    if (this.evictions.length >= PERF_BUDGETS['renderer.residentThrash'].warnEvictions) this.warn('eviction-burst', undefined, now);
  }

  noteReload(sessionId: string): void {
    if (!perfLoggingEnabled()) return;
    const now = this.now();
    const evictedAt = this.lastEvictedAt.get(sessionId);
    if (evictedAt !== undefined && now - evictedAt <= PERF_BUDGETS['renderer.residentThrash'].reloadWithinMs) {
      this.warn('immediate-reload', sessionId, now);
    }
  }

  private warn(reason: string, sessionId: string | undefined, now: number): void {
    if (now - this.lastWarnAt < PERF_THROTTLE_MS.rendererResident) return;
    this.lastWarnAt = now;
    this.logger.warn('perf.renderer', 'resident thrash', {
      reason,
      sessionId,
      evictions60s: this.evictions.length,
    });
  }
}

export const rendererPerfMonitor = new RendererPerfMonitor();
export const projectorPerfTracker = new ProjectorPerfTracker();
export const residentThrashTracker = new ResidentThrashTracker();

let pendingSwitch: { sessionId: string; startedAt: number } | undefined;

export function markSessionSwitchStart(sessionId: string): void {
  if (!perfLoggingEnabled()) return;
  pendingSwitch = { sessionId, startedAt: perfNow() };
}

export function markSessionSwitchIpcSettled(sessionId: string): void {
  const pending = pendingSwitch;
  if (!pending || pending.sessionId !== sessionId || !perfLoggingEnabled()) return;
  pendingSwitch = undefined;
  const report = (): void => rendererPerfMonitor.recordSessionSwitch(sessionId, Math.max(0, perfNow() - pending.startedAt));
  if (document.visibilityState === 'visible') requestAnimationFrame(report);
  else setTimeout(report, 0);
}

export function beginComposerExpandTrace(
  direction: ComposerExpandDirection,
  plannedMs: number,
): { finish: (outcome: ComposerExpandOutcome) => void } {
  return rendererPerfMonitor.beginComposerExpandTrace(direction, plannedMs);
}

export function startRendererPerfMonitoring(): void {
  rendererPerfMonitor.start();
  projectorPerfTracker.start();
}

function currentActiveView(): string {
  if (document.querySelector('[data-chat-scroll]')) return 'session';
  if (document.querySelector('[data-testid="mission-control-view"]')) return 'mission';
  if (document.querySelector('[data-testid="race-view"]')) return 'race';
  return 'home';
}
