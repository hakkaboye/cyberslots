/**
 * quickZoomPerf — 总控台 Quick Zoom 无正文打开、首帧挂载与流式渲染埋点。
 *
 * 严格遵守日志规范：仅记录会话 ID、条目数、挂载节点数、渐进开关与毫秒耗时统计，
 * 绝不接收或落盘任何消息正文、工具输出或用户输入。
 */

import { perfLoggingEnabled } from '@shared/perfBudgets';
import { perfNow } from '@shared/perfWindow';
import { rlog } from './logger';

const STREAM_SUMMARY_INTERVAL_MS = 30_000;
const MAX_RENDER_SAMPLES = 256;

interface ActiveQuickZoom {
  readonly sessionId: string;
  readonly openedAt: number;
  firstMountLogged: boolean;
  lastSummaryAt: number;
  updates: number;
  renderSamples: number[];
  maxRenderMs: number;
  lastTotalItems: number;
  lastMountedItems: number;
  lastProgressiveMount: boolean;
}

type PerfLogger = Pick<typeof rlog, 'info' | 'warn'>;

let activeZoom: ActiveQuickZoom | undefined;
let loggerImpl: PerfLogger = rlog;
let nowImpl: () => number = perfNow;

function roundMs(ms: number): number {
  return Math.round(Math.max(0, ms) * 10) / 10;
}

function p95Of(samples: readonly number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return roundMs(sorted[idx]!);
}

/** 测试注入时钟与日志器；不传参数恢复默认并清空会话态。 */
export function configureQuickZoomPerfForTest(opts?: {
  logger?: PerfLogger;
  now?: () => number;
}): void {
  loggerImpl = opts?.logger ?? rlog;
  nowImpl = opts?.now ?? perfNow;
  activeZoom = undefined;
}

/** O(1) 热路径守卫：仅当该会话正在 Quick Zoom 中打开时才采集流式渲染耗时。 */
export function hasActiveQuickZoom(sessionId: string): boolean {
  return activeZoom?.sessionId === sessionId;
}

/** Quick Zoom 打开时登记（零正文）。 */
export function beginQuickZoomPerf(opts: {
  sessionId: string;
  hydrated: boolean;
  totalMessages: number;
}): void {
  if (activeZoom && activeZoom.sessionId !== opts.sessionId) {
    endQuickZoomPerf(activeZoom.sessionId);
  }
  const now = nowImpl();
  activeZoom = {
    sessionId: opts.sessionId,
    openedAt: now,
    firstMountLogged: false,
    lastSummaryAt: now,
    updates: 0,
    renderSamples: [],
    maxRenderMs: 0,
    lastTotalItems: 0,
    lastMountedItems: 0,
    lastProgressiveMount: true,
  };
  if (perfLoggingEnabled()) {
    loggerImpl.info('perf.renderer', 'quick-zoom-open', {
      sessionId: opts.sessionId,
      hydrated: opts.hydrated,
      totalMessages: opts.totalMessages,
    });
  }
}

/** 记录 Quick Zoom 内 MessageList 的首帧挂载与后续流式更新渲染耗时。 */
export function noteQuickZoomRenderMetrics(opts: {
  sessionId: string;
  totalItems: number;
  mountedItems: number;
  progressiveMount: boolean;
  renderMs: number;
  hydrated: boolean;
}): void {
  const z = activeZoom;
  if (!z || z.sessionId !== opts.sessionId) return;
  const now = nowImpl();
  const renderMs = roundMs(opts.renderMs);
  z.lastTotalItems = opts.totalItems;
  z.lastMountedItems = opts.mountedItems;
  z.lastProgressiveMount = opts.progressiveMount;

  if (!z.firstMountLogged && (opts.hydrated || opts.totalItems > 0)) {
    z.firstMountLogged = true;
    if (perfLoggingEnabled()) {
      loggerImpl.info('perf.renderer', 'quick-zoom-first-mount', {
        sessionId: opts.sessionId,
        totalItems: opts.totalItems,
        mountedItems: opts.mountedItems,
        progressiveMount: opts.progressiveMount,
        firstMountMs: roundMs(now - z.openedAt),
        renderMs,
      });
    }
    return;
  }

  z.updates += 1;
  if (renderMs > z.maxRenderMs) z.maxRenderMs = renderMs;
  if (z.renderSamples.length < MAX_RENDER_SAMPLES) {
    z.renderSamples.push(renderMs);
  }
  if (now - z.lastSummaryAt >= STREAM_SUMMARY_INTERVAL_MS) {
    flushQuickZoomStreamSummary(z, now, 'window');
  }
}

/** Quick Zoom 关闭时输出剩余流式窗口摘要并释放状态。 */
export function endQuickZoomPerf(sessionId: string): void {
  const z = activeZoom;
  if (!z || z.sessionId !== sessionId) return;
  const now = nowImpl();
  if (z.updates > 0) {
    flushQuickZoomStreamSummary(z, now, 'close');
  }
  activeZoom = undefined;
}

function flushQuickZoomStreamSummary(z: ActiveQuickZoom, now: number, trigger: 'window' | 'close'): void {
  const updates = z.updates;
  const maxRenderMs = roundMs(z.maxRenderMs);
  const p95RenderMs = p95Of(z.renderSamples);
  z.updates = 0;
  z.maxRenderMs = 0;
  z.renderSamples = [];
  z.lastSummaryAt = now;
  if (!perfLoggingEnabled()) return;
  const level = maxRenderMs >= 100 ? 'warn' : 'info';
  loggerImpl[level]('perf.renderer', 'quick-zoom-stream-summary', {
    sessionId: z.sessionId,
    trigger,
    updates,
    maxRenderMs,
    p95RenderMs,
    totalItems: z.lastTotalItems,
    mountedItems: z.lastMountedItems,
    progressiveMount: z.lastProgressiveMount,
    openDurationMs: roundMs(now - z.openedAt),
  });
}
