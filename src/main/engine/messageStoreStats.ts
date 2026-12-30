/**
 * messageStoreStats — MessageStore 常驻观测、冷加载告警与内存压力脏队列 helper（从 messageStore.ts 外拆）。
 */

import { stat } from 'node:fs/promises';
import {
  PERF_BUDGETS,
  PERF_SLOW_OPS_PER_WINDOW,
  PERF_THROTTLE_MS,
  perfLoggingEnabled,
} from '@shared/perfBudgets';
import { perfNow } from '@shared/perfWindow';
import type { UnifiedMessage } from '@shared/types';
import { log } from '../log/logger';
import { noteMainActivity, recordMainSyncSpan } from '../system/mainActivity';
import { latestMtimeFromStats } from './messageStoreRecovery';

export const RESIDENT_STATS_INFO_INTERVAL_MS = 5 * 60_000;
export const RESIDENT_STATS_WARN_INTERVAL_MS = 60_000;
export const RESIDENT_STATS_HEAP_WARN_MB = 512;
export const RESIDENT_STATS_SNAP_COUNT_WARN = 10;
export const RESIDENT_STATS_SNAP_BYTES_WARN = 32 * 1024 * 1024;
export const MAX_RESIDENT_BYTES_DEFAULT = 160 * 1024 * 1024;

export function toMb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

export interface ResidentStatsWindow {
  lastStatsLogAt: number;
  snapshotsSinceStats: number;
  snapshotBytesSinceStats: number;
  maxSnapshotMsSinceStats: number;
  maxStringifyMsSinceStats: number;
  evictionsSinceStats: number;
  coldLoadsSinceStats: number;
  maxColdLoadMsSinceStats: number;
  coldLoadBytesSinceStats: number;
  evictionRevivalsSinceStats: number;
  coldLoadWarnsSinceStats: number;
  lastColdLoadWarnAt: number;
  totalColdLoads: number;
  totalColdLoadBytes: number;
  maxColdLoadMs: number;
}

export function recordColdLoadAndWarn(
  win: ResidentStatsWindow,
  opts: {
    sessionId: string;
    ms: number;
    bytes: number;
    now: number;
    sidecarOffloaded: boolean;
    sync?: boolean;
  },
): void {
  const { sessionId, ms, bytes, now, sidecarOffloaded, sync } = opts;
  win.totalColdLoads += 1;
  win.totalColdLoadBytes += bytes;
  win.maxColdLoadMs = Math.max(win.maxColdLoadMs, ms);
  win.coldLoadsSinceStats += 1;
  win.coldLoadBytesSinceStats += bytes;
  win.maxColdLoadMsSinceStats = Math.max(win.maxColdLoadMsSinceStats, ms);
  if (
    (ms >= PERF_BUDGETS['store.coldLoad'].warnMs || bytes >= PERF_BUDGETS['store.coldLoad'].warnBytes) &&
    win.coldLoadWarnsSinceStats < PERF_SLOW_OPS_PER_WINDOW &&
    now - win.lastColdLoadWarnAt >= PERF_THROTTLE_MS.storeColdLoad
  ) {
    win.coldLoadWarnsSinceStats += 1;
    win.lastColdLoadWarnAt = now;
    log.warn('perf.store', 'cold load slow', {
      sessionId,
      ms: Math.round(ms * 10) / 10,
      bytes,
      sidecarOffloaded,
      asyncOnly: !sync,
      ...(sync ? { sync: true } : {}),
    });
  }
}

/** 统一冷加载耗时归因与同步卡顿打点（无盘面空会话不计入）。 */
export function noteStoreColdLoad(
  win: ResidentStatsWindow,
  opts: {
    sessionId: string;
    startedAt: number;
    bytes: number;
    degraded?: boolean;
    messages: readonly UnifiedMessage[];
    isSidecarOffloaded: (msg: UnifiedMessage) => boolean;
    sync?: boolean;
  },
): void {
  if (!perfLoggingEnabled()) return;
  if (opts.bytes <= 0 && opts.degraded !== true) return;
  const now = perfNow();
  const elapsedMs = Math.max(0, now - opts.startedAt);
  if (opts.sync) {
    noteMainActivity('store:sync-load');
    recordMainSyncSpan('store:sync-load', elapsedMs);
  }
  recordColdLoadAndWarn(win, {
    sessionId: opts.sessionId,
    ms: elapsedMs,
    bytes: Math.max(0, opts.bytes),
    now,
    sidecarOffloaded: opts.messages.some(opts.isSidecarOffloaded),
    sync: opts.sync,
  });
}

/** 异步返回快照与非空 journal 的最新磁盘 mtime（与 `diskLatestMtimeMs` 同口径，零同步 fs、零驻留加载）。 */
export async function readLatestMtimeMsAsync(
  snapFile: string,
  jrnFile: string,
): Promise<number | undefined> {
  const readStat = async (file: string): Promise<{ mtimeMs: number; size: number } | null | undefined> => {
    try {
      const s = await stat(file);
      return { mtimeMs: s.mtimeMs, size: s.size };
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined;
    }
  };
  const [snap, jrn] = await Promise.all([readStat(snapFile), readStat(jrnFile)]);
  return latestMtimeFromStats(snap, jrn);
}

/** 异步读取并快照会话消息：驻留态零让出拷贝，冷载后复核删除态与槽位身份防并发淘汰返回空/已删数据。 */
export async function snapshotStoreMessagesAsync<TState extends { lastUsedAt: number; messages: UnifiedMessage[] }>(
  host: {
    readonly deleting: ReadonlySet<string>;
    readonly deleteGen: ReadonlyMap<string, number>;
    readonly states: ReadonlyMap<string, TState>;
    stateAsync(sessionId: string): Promise<TState>;
  },
  sessionId: string,
): Promise<UnifiedMessage[]> {
  const delGenAtStart = host.deleteGen.get(sessionId) ?? 0;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (host.deleting.has(sessionId)) return [];
    const hit = host.states.get(sessionId);
    if (hit) {
      hit.lastUsedAt = Date.now();
      return hit.messages.slice();
    }
    const st = await host.stateAsync(sessionId);
    if (host.deleting.has(sessionId) || (host.deleteGen.get(sessionId) ?? 0) !== delGenAtStart) {
      return [];
    }
    if (host.states.get(sessionId) === st) return st.messages.slice();
  }
  return [];
}

export function maybeFlushResidentStatsLog(
  win: ResidentStatsWindow,
  stats: {
    sessions: number;
    bytes: number;
    pendingEvict: number;
    revFloor: number;
    coldLoads: number;
    maxColdLoadMs: number;
    evictionRevivals: number;
  },
  maxResidentBytes: number,
  now = Date.now(),
): void {
  const elapsed = now - win.lastStatsLogAt;
  const mem = process.memoryUsage();
  const heapUsedMb = toMb(mem.heapUsed);
  const elevated =
    stats.bytes > maxResidentBytes ||
    heapUsedMb >= RESIDENT_STATS_HEAP_WARN_MB ||
    win.snapshotsSinceStats >= RESIDENT_STATS_SNAP_COUNT_WARN ||
    win.snapshotBytesSinceStats >= RESIDENT_STATS_SNAP_BYTES_WARN;
  const minInterval = elevated ? RESIDENT_STATS_WARN_INTERVAL_MS : RESIDENT_STATS_INFO_INTERVAL_MS;
  if (elapsed < minInterval) return;

  win.lastStatsLogAt = now;
  const payload = {
    ...stats,
    heapUsedMb,
    heapTotalMb: toMb(mem.heapTotal),
    rssMb: toMb(mem.rss),
    externalMb: toMb(mem.external),
    snapshots: win.snapshotsSinceStats,
    snapshotBytes: win.snapshotBytesSinceStats,
    maxSnapshotMs: Math.round(win.maxSnapshotMsSinceStats * 10) / 10,
    maxStringifyMs: Math.round(win.maxStringifyMsSinceStats * 10) / 10,
    evictions: win.evictionsSinceStats,
    evictionRevivals: win.evictionRevivalsSinceStats,
    coldLoads: win.coldLoadsSinceStats,
    maxColdLoadMs: Math.round(win.maxColdLoadMsSinceStats * 10) / 10,
    coldLoadBytes: win.coldLoadBytesSinceStats,
    windowMs: elapsed,
  };
  win.snapshotsSinceStats = 0;
  win.snapshotBytesSinceStats = 0;
  win.maxSnapshotMsSinceStats = 0;
  win.maxStringifyMsSinceStats = 0;
  win.evictionsSinceStats = 0;
  win.coldLoadsSinceStats = 0;
  win.maxColdLoadMsSinceStats = 0;
  win.coldLoadBytesSinceStats = 0;
  win.evictionRevivalsSinceStats = 0;
  win.coldLoadWarnsSinceStats = 0;
  if (elevated) log.warn('messageStore', 'resident stats elevated', payload);
  else log.info('messageStore', 'resident stats', payload);
}

export function selectDirtyReclaimCandidates(
  entries: Iterable<[string, { dirty: boolean }]>,
  opts: {
    level: 'warn' | 'critical';
    protectId?: string;
    existingQueue: readonly string[];
    isSkip: (id: string) => boolean;
  },
): string[] {
  const dirtyLimit = opts.level === 'critical' ? Number.POSITIVE_INFINITY : 4;
  const queued = new Set(opts.existingQueue);
  const out: string[] = [];
  for (const [id, st] of entries) {
    if (out.length >= dirtyLimit) break;
    if (id === opts.protectId || !st.dirty || queued.has(id) || opts.isSkip(id)) continue;
    out.push(id);
  }
  return out;
}

export function buildSnapshotLogPayload(opts: {
  sessionId: string;
  reason: string;
  totalSnapshots: number;
  sessionCount: number;
  messagesLen: number;
  bytes: number;
  stringifyMs: number;
  tmpWriteMs: number;
  renameMs: number;
  writeMs: number;
  offloadedCards: number;
  offloadedBytes?: number;
  journalOps?: number;
  journalBytes?: number;
  slowOrLarge: boolean;
}): Record<string, unknown> {
  const mem = opts.slowOrLarge ? process.memoryUsage() : undefined;
  return {
    sessionId: opts.sessionId,
    reason: opts.reason,
    count: opts.totalSnapshots,
    sessionCount: opts.sessionCount,
    messages: opts.messagesLen,
    bytes: opts.bytes,
    stringifyMs: Math.round(opts.stringifyMs * 10) / 10,
    tmpWriteMs: Math.round(opts.tmpWriteMs * 10) / 10,
    renameMs: Math.round(opts.renameMs * 10) / 10,
    writeMs: Math.round(opts.writeMs * 10) / 10,
    ...(opts.offloadedCards > 0
      ? { offloadedCards: opts.offloadedCards, offloadedBytes: opts.offloadedBytes ?? 0 }
      : {}),
    ...(opts.journalOps !== undefined ? { journalOps: opts.journalOps } : {}),
    ...(opts.journalBytes !== undefined ? { journalBytes: opts.journalBytes } : {}),
    ...(mem ? { heapUsedMb: toMb(mem.heapUsed), rssMb: toMb(mem.rss) } : {}),
  };
}
