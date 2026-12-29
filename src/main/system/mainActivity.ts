import { perfLoggingEnabled } from '@shared/perfBudgets';
import { cutText } from '@shared/text';

export const STALL_ATTRIBUTION_LAG_MS = 500;
export const SYNC_SPAN_WARN_MS = 50;
export const LATEST_DIAGNOSIS_TTL_MS = 10 * 60_000;
const MAX_ACTIVITY_KEYS = 32;
const MAX_ACTIVITY_TOP = 5;
const MAX_ACTIVITY_LABEL_LEN = 64;
const MAX_INFLIGHT_KEYS = 32;
const MAX_INFLIGHT_REPORT = 8;
const MAX_SYNC_SPANS = 5;

export interface MainActivitySummary {
  total: number;
  other?: number;
  last: string;
  lastAt: number;
  top: Array<{ kind: string; count: number }>;
}

export interface MainInFlightEntry {
  kind: string;
  count: number;
  oldestMs: number;
}

export interface MainSyncSpan {
  kind: string;
  ms: number;
  at: number;
}

export interface LatestDiagnosisSummary {
  childCount: number;
  childMemMb: number;
  at: number;
}

const activityCounts = new Map<string, number>();
let activityOtherCount = 0;
let activityTotalCount = 0;
let lastActivityKind = '';
let lastActivityAt = 0;
let latestDiagnosisSummary: LatestDiagnosisSummary | undefined;

/** 当前在途异步操作（IPC / RPC / Git 等）：键数封顶 32，每键记录每个并发实例的起点（封顶 64 防异常泄漏）。 */
const inFlightStarts = new Map<string, number[]>();
const MAX_INFLIGHT_PER_KEY = 64;

/** 当前采样窗口内最慢的同步阻塞段（>= 50ms，按耗时降序封顶 5 条）。 */
let slowSyncSpans: MainSyncSpan[] = [];

function normalizeKind(kind: string): string {
  return kind.length > MAX_ACTIVITY_LABEL_LEN ? cutText(kind, MAX_ACTIVITY_LABEL_LEN) : kind;
}

/**
 * 极轻量、有界的卡顿归因计数器（纯 Node 叶子模块，零 electron / logger 依赖；
 * 热路径命中既有键时零分配，键数封顶 32，溢出并入 other）。
 * 典型标签：`ipc:<channel>`、`rpc:<method>`、`store:snapshot`、`store:sync-load`、`cdp:Network`、`git`。
 */
export function noteMainActivity(kind: string, ts = Date.now()): void {
  if (!perfLoggingEnabled() || !kind) return;
  const key = normalizeKind(kind);
  lastActivityKind = key;
  lastActivityAt = ts;
  activityTotalCount += 1;
  const existing = activityCounts.get(key);
  if (existing !== undefined) {
    activityCounts.set(key, existing + 1);
  } else if (activityCounts.size < MAX_ACTIVITY_KEYS) {
    activityCounts.set(key, 1);
  } else {
    activityOtherCount += 1;
  }
}

/** 登记一次在途异步操作，返回幂等释放句柄（供 stall 发生时透视正在排队/执行的热点操作）。 */
export function beginMainInFlight(kind: string, ts = Date.now()): () => void {
  if (!perfLoggingEnabled() || !kind) return () => undefined;
  const key = normalizeKind(kind);
  let list = inFlightStarts.get(key);
  if (!list) {
    if (inFlightStarts.size >= MAX_INFLIGHT_KEYS) return () => undefined;
    list = [];
    inFlightStarts.set(key, list);
  }
  if (list.length >= MAX_INFLIGHT_PER_KEY) return () => undefined;
  list.push(ts);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const cur = inFlightStarts.get(key);
    if (!cur) return;
    const idx = cur.indexOf(ts);
    if (idx >= 0) cur.splice(idx, 1);
    if (cur.length === 0) inFlightStarts.delete(key);
  };
}

/** 读取当前在途操作快照（按最长已耗时降序，最多 8 项；不清空在途状态）。 */
export function snapshotMainInFlight(now = Date.now()): MainInFlightEntry[] {
  if (inFlightStarts.size === 0) return [];
  const entries: MainInFlightEntry[] = [];
  for (const [kind, starts] of inFlightStarts) {
    if (starts.length === 0) continue;
    let oldest = starts[0]!;
    for (let i = 1; i < starts.length; i += 1) {
      if (starts[i]! < oldest) oldest = starts[i]!;
    }
    entries.push({
      kind,
      count: starts.length,
      oldestMs: Math.round(Math.max(0, now - oldest) * 10) / 10,
    });
  }
  return entries
    .sort((a, b) => (b.oldestMs !== a.oldestMs ? b.oldestMs - a.oldestMs : b.count - a.count))
    .slice(0, MAX_INFLIGHT_REPORT);
}

/** 记录一次同步阻塞片段（仅 >= 50ms 入账；保留窗口内最慢前 5 条，供 event loop stall 精确定位）。 */
export function recordMainSyncSpan(kind: string, ms: number, ts = Date.now()): void {
  if (!perfLoggingEnabled() || !kind || !Number.isFinite(ms) || ms < SYNC_SPAN_WARN_MS) return;
  const entry: MainSyncSpan = {
    kind: normalizeKind(kind),
    ms: Math.round(ms * 10) / 10,
    at: ts,
  };
  if (slowSyncSpans.length < MAX_SYNC_SPANS) {
    slowSyncSpans.push(entry);
    slowSyncSpans.sort((a, b) => b.ms - a.ms);
    return;
  }
  if (entry.ms <= slowSyncSpans[slowSyncSpans.length - 1]!.ms) return;
  slowSyncSpans[slowSyncSpans.length - 1] = entry;
  slowSyncSpans.sort((a, b) => b.ms - a.ms);
}

export function hasMainSyncSpans(): boolean {
  return slowSyncSpans.length > 0;
}

export function takeMainSyncSpans(): MainSyncSpan[] {
  if (slowSyncSpans.length === 0) return [];
  const out = slowSyncSpans;
  slowSyncSpans = [];
  return out;
}

export function hasMainActivity(): boolean {
  return activityTotalCount > 0 || slowSyncSpans.length > 0;
}

export function resetMainActivity(): void {
  activityCounts.clear();
  activityOtherCount = 0;
  activityTotalCount = 0;
  lastActivityKind = '';
  lastActivityAt = 0;
  slowSyncSpans = [];
}

export function resetMainInFlightForTest(): void {
  inFlightStarts.clear();
}

export function takeActivitySummary(): MainActivitySummary | undefined {
  if (activityTotalCount === 0) return undefined;
  const top = [...activityCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_ACTIVITY_TOP)
    .map(([kind, count]) => ({ kind, count }));
  const summary: MainActivitySummary = {
    total: activityTotalCount,
    ...(activityOtherCount > 0 ? { other: activityOtherCount } : {}),
    last: lastActivityKind,
    lastAt: lastActivityAt,
    top,
  };
  activityCounts.clear();
  activityOtherCount = 0;
  activityTotalCount = 0;
  lastActivityKind = '';
  lastActivityAt = 0;
  return summary;
}

/** 只读记录最近一次异步诊断报告观测到的非 Electron 子进程计数与内存，仅供 perf.main window 观测。 */
export function recordLatestDiagnosisSummary(summary: LatestDiagnosisSummary): void {
  if (
    !Number.isFinite(summary.childCount) ||
    !Number.isFinite(summary.childMemMb) ||
    !Number.isFinite(summary.at)
  ) {
    return;
  }
  latestDiagnosisSummary = {
    childCount: Math.max(0, Math.trunc(summary.childCount)),
    childMemMb: Math.max(0, Math.round(summary.childMemMb * 10) / 10),
    at: summary.at,
  };
}

export function getLatestDiagnosisSummary(now = Date.now()): LatestDiagnosisSummary | undefined {
  if (!latestDiagnosisSummary) return undefined;
  if (now < latestDiagnosisSummary.at || now - latestDiagnosisSummary.at > LATEST_DIAGNOSIS_TTL_MS) {
    return undefined;
  }
  return { ...latestDiagnosisSummary };
}

export function resetLatestDiagnosisSummaryForTest(): void {
  latestDiagnosisSummary = undefined;
}
