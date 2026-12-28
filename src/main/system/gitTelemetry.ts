/**
 * gitTelemetry — 主进程 Git 子进程有界窗口聚合遥测（零 electron/logger 依赖）。
 *
 * 设计约束：
 *  - 只记录计数、耗时分布（p95/max via PerfWindow）与有界子命令名（最多 8 个），
 *    绝不记录仓库路径、文件名、命令行参数或输出正文；
 *  - 仅挂载在 `perf.main / window` 周期摘要上，序列化体积严格 < 1 KiB。
 */

import { PerfWindow, perfNow } from '@shared/perfWindow';

export type GitTelemetrySource = 'gitRunner' | 'shadowGit';

const MAX_SUBCOMMAND_KEYS = 8;
const SLOW_GIT_CALL_MS = 500;

interface SourceBucket {
  calls: number;
  errors: number;
  timeouts: number;
  duration: PerfWindow;
}

export interface GitTelemetrySummary {
  readonly calls: number;
  readonly errors: number;
  readonly timeouts: number;
  readonly maxMs: number;
  readonly p95Ms: number;
  readonly slowCount: number;
  readonly bySource: {
    readonly gitRunner: { readonly calls: number; readonly errors: number; readonly timeouts: number; readonly maxMs: number; readonly p95Ms: number };
    readonly shadowGit: { readonly calls: number; readonly errors: number; readonly timeouts: number; readonly maxMs: number; readonly p95Ms: number };
  };
  readonly topOps: ReadonlyArray<{ readonly op: string; readonly count: number }>;
  readonly otherOps: number;
}

function makeBucket(): SourceBucket {
  return {
    calls: 0,
    errors: 0,
    timeouts: 0,
    duration: new PerfWindow(SLOW_GIT_CALL_MS),
  };
}

let gitRunnerBucket = makeBucket();
let shadowGitBucket = makeBucket();
const opCounts = new Map<string, number>();
let otherOps = 0;

function sanitizeSubcommand(raw: string): string {
  const token = String(raw ?? '').trim().toLowerCase();
  if (!token || token.startsWith('-') || token.length > 32 || !/^[a-z][a-z0-9-]*$/.test(token)) {
    return 'other';
  }
  return token;
}

function extractSubcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree') {
      i += 1;
      continue;
    }
    if (a.startsWith('-')) continue;
    return sanitizeSubcommand(a);
  }
  return 'other';
}

export function recordGitCall(
  source: GitTelemetrySource,
  args: readonly string[],
  durationMs: number,
  outcome: { ok: boolean; timedOut?: boolean },
  now = perfNow(),
): void {
  const bucket = source === 'shadowGit' ? shadowGitBucket : gitRunnerBucket;
  bucket.calls += 1;
  if (!outcome.ok) bucket.errors += 1;
  if (outcome.timedOut) bucket.timeouts += 1;
  const safeMs = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  bucket.duration.observe(safeMs, now);

  const op = `${source === 'shadowGit' ? 'sg' : 'gr'}:${extractSubcommand(args)}`;
  const prev = opCounts.get(op);
  if (prev !== undefined) {
    opCounts.set(op, prev + 1);
  } else if (opCounts.size < MAX_SUBCOMMAND_KEYS * 2) {
    opCounts.set(op, 1);
  } else {
    otherOps += 1;
  }
}

export function drainGitTelemetryWindow(now = perfNow()): GitTelemetrySummary | null {
  const totalCalls = gitRunnerBucket.calls + shadowGitBucket.calls;
  if (totalCalls === 0) return null;

  const grSnap = gitRunnerBucket.duration.flush(now);
  const sgSnap = shadowGitBucket.duration.flush(now);
  const entries = [...opCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const topOps = entries.slice(0, MAX_SUBCOMMAND_KEYS).map(([op, count]) => ({ op, count }));
  const overflow = entries.slice(MAX_SUBCOMMAND_KEYS).reduce((sum, [, c]) => sum + c, 0) + otherOps;

  const summary: GitTelemetrySummary = {
    calls: totalCalls,
    errors: gitRunnerBucket.errors + shadowGitBucket.errors,
    timeouts: gitRunnerBucket.timeouts + shadowGitBucket.timeouts,
    maxMs: Math.round(Math.max(grSnap?.max ?? 0, sgSnap?.max ?? 0) * 100) / 100,
    p95Ms: Math.round(Math.max(grSnap?.p95 ?? 0, sgSnap?.p95 ?? 0) * 100) / 100,
    slowCount: (grSnap?.slowCount ?? 0) + (sgSnap?.slowCount ?? 0),
    bySource: {
      gitRunner: {
        calls: gitRunnerBucket.calls,
        errors: gitRunnerBucket.errors,
        timeouts: gitRunnerBucket.timeouts,
        maxMs: Math.round((grSnap?.max ?? 0) * 100) / 100,
        p95Ms: Math.round((grSnap?.p95 ?? 0) * 100) / 100,
      },
      shadowGit: {
        calls: shadowGitBucket.calls,
        errors: shadowGitBucket.errors,
        timeouts: shadowGitBucket.timeouts,
        maxMs: Math.round((sgSnap?.max ?? 0) * 100) / 100,
        p95Ms: Math.round((sgSnap?.p95 ?? 0) * 100) / 100,
      },
    },
    topOps,
    otherOps: overflow,
  };

  gitRunnerBucket = makeBucket();
  shadowGitBucket = makeBucket();
  opCounts.clear();
  otherOps = 0;
  return summary;
}

export function resetGitTelemetry(): void {
  gitRunnerBucket = makeBucket();
  shadowGitBucket = makeBucket();
  opCounts.clear();
  otherOps = 0;
}
