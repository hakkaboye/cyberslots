import { perfLoggingEnabled } from '@shared/perfBudgets';
import { cutText } from '@shared/text';

export const STALL_ATTRIBUTION_LAG_MS = 500;
export const LATEST_DIAGNOSIS_TTL_MS = 10 * 60_000;
const MAX_ACTIVITY_KEYS = 32;
const MAX_ACTIVITY_TOP = 5;
const MAX_ACTIVITY_LABEL_LEN = 64;

export interface MainActivitySummary {
  total: number;
  other?: number;
  last: string;
  lastAt: number;
  top: Array<{ kind: string; count: number }>;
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

/**
 * 极轻量、有界的卡顿归因计数器（纯 Node 叶子模块，零 electron / logger 依赖；
 * 热路径命中既有键时零分配，键数封顶 32，溢出并入 other）。
 * 典型标签：`ipc:<channel>`、`rpc:<method>`、`store:snapshot`、`cdp:Network`、`git`。
 */
export function noteMainActivity(kind: string, ts = Date.now()): void {
  if (!perfLoggingEnabled() || !kind) return;
  const key = kind.length > MAX_ACTIVITY_LABEL_LEN ? cutText(kind, MAX_ACTIVITY_LABEL_LEN) : kind;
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

export function hasMainActivity(): boolean {
  return activityTotalCount > 0;
}

export function resetMainActivity(): void {
  activityCounts.clear();
  activityOtherCount = 0;
  activityTotalCount = 0;
  lastActivityKind = '';
  lastActivityAt = 0;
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
  resetMainActivity();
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
