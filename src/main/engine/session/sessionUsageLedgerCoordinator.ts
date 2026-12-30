import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { isCustomAcpEngine } from '@shared/engines';
import {
  type AppSettings,
  type EngineId,
  type EngineUsageRow,
  type ModelUsageRow,
  type PricingEntry,
  type SessionMeta,
  type UnifiedMessage,
  type UsageBucket,
  type UsageStatsQuery,
  type UsageStatsResult,
} from '@shared/types';
import { isInheritedTurnEnd, normalizeTurnUsage, resolveTurnTiming, summarizeTurnMetrics } from '@shared/usageSummary';
import { log } from '../../log/logger';
import { writeFileAtomic } from '../../util/atomicFile';
import {
  computePricedRowSegments,
  computeRowSegments,
  normalizeUsageModelKey,
  type PricedRowSegment,
  type UsageRowSegment,
} from '../../usage/effectiveUsageCore';
import { pricingTable } from '../../usage/pricing';
import {
  getLedgerEntriesForSession,
  UsageLedger,
  usageRowFpVariants,
  type LedgerEngineId,
  type UsageRow,
} from '../../usage/usageLedger';
import {
  dropPhantomCheckpointRows,
  type AuthoritativeRow,
} from '../../usage/phantomCheckpointRows';
import { UsageGroupBuckets } from '../../usage/usageGrouping';
import type { DirectUsageRecorder } from '../../usage/directUsage';
import {
  baselineSnapshots,
  cumulativeRowView,
  diffLedgerRows,
  resolveClaudeActualModelId,
} from '../engineHostBridges';
import type { MessageStore } from '../messageStore';
import type { LiveSession } from './sessionTypes';

export const USAGE_ROW_CACHE_VERSION = 9;

export interface UnreportedTurnMarker {
  id?: string;
  ts: number;
  turnId?: number;
  engine?: LedgerEngineId;
}

export interface UsageRowCacheEntry {
  mtimeMs: number;
  gen?: string;
  stamp?: string;
  diskStamp?: string;
  /** 冷态完整内容戳（含 journal 戳；跨进程内容寻址校验，journal 增长即失效）。 */
  coldStamp?: string;
  resident?: boolean;
  fallbackModel?: string | undefined;
  fallbackEngine?: LedgerEngineId | undefined;
  sessionCreatedAt?: number | undefined;
  /** 是否按 XAgent 子会话口径抑制 questions 计数（与缓存键一致，避免切态误命中）。 */
  suppressQuestions?: boolean;
  rows: UsageRow[];
  /** 正常结束但未上报真实 token 用量的回合摘要（可选；缺失时视为 []，兼容旧缓存）。 */
  unreportedTurns?: UnreportedTurnMarker[];
}

export interface UsageLedgerHost {
  readonly sessions: Map<string, LiveSession>;
  readonly messageStore: Pick<
    MessageStore,
    'evictIfIdle' | 'isResident' | 'stamp' | 'diskStamp' | 'get' | 'mutatedAtOfIfResident'
  > & {
    readMessagesColdAsync?: MessageStore['readMessagesColdAsync'];
    readMessagesStampAsync?: MessageStore['readMessagesStampAsync'];
    diskLatestMtimeMs?: MessageStore['diskLatestMtimeMs'];
    diskFullStamp?: MessageStore['diskFullStamp'];
    degradedOf?: MessageStore['degradedOf'];
  };
  readonly settings: { get: () => Pick<AppSettings, 'cnyRate' | 'usageGrouping'> };
  readonly userDataDir: string;
  readonly usageLedger: Pick<UsageLedger, 'entries'> &
    Partial<Pick<UsageLedger, 'getBySessionId' | 'getAllBySessionId'>>;
  readonly usageRollbackLedger: Pick<UsageLedger, 'entries'> &
    Partial<Pick<UsageLedger, 'getBySessionId' | 'getAllBySessionId'>>;
  readonly usageCheckpointLedger: Pick<UsageLedger, 'entries'> &
    Partial<Pick<UsageLedger, 'getBySessionId' | 'getAllBySessionId'>>;
  readonly directUsage: Pick<DirectUsageRecorder, 'entries'>;
  messagesFile: (sessionId: string) => string;
  diskMtimeMs: (sessionId: string) => number;
  tagsUsageRepairedOnWrite: (engine: LedgerEngineId) => boolean;
  usageRows: (
    sessionId: string,
    fallbackModel?: string,
    fallbackEngine?: LedgerEngineId,
    sessionCreatedAt?: number,
    derivedKind?: SessionMeta['derivedKind'],
  ) => UsageRow[];
}

/** 计费归一化纯函数：解析别名、剥网关段与 `[1M]` 变体后缀并转小写（委托 effectiveUsageCore）。 */
export function normalizeModelName(model: string): string {
  return normalizeUsageModelKey(model, resolveClaudeActualModelId);
}

/** 行 → 按模型分账的归集段（usageStats / ownUsageCost / snapshotSessionUsage / turnUsageCosts 共用唯一实现）。 */
export function rowSegments(row: UsageRow): UsageRowSegment[] {
  return computeRowSegments(row, resolveClaudeActualModelId);
}

/** 段级计费（USD 口径，委托 effectiveUsageCore）。 */
export function priceRowSegments(
  row: UsageRow,
  cnyRate: number,
  table: readonly PricingEntry[],
): PricedRowSegment[] {
  return computePricedRowSegments(row, cnyRate, table, resolveClaudeActualModelId);
}

/** 从消息数组抽取 turn_end 用量行（含提问时刻与回合号）；`suppressQuestions` 为真时（如 XAgent 子会话）强制 `questions: 0`。 */
export function extractUsageRows(
  messages: readonly UnifiedMessage[],
  fallbackModel?: string,
  fromIndex = 0,
  fallbackEngine?: LedgerEngineId,
  sessionCreatedAt?: number,
  suppressQuestions = false,
): UsageRow[] {
  const toolCallsByTurn = new Map<number, number>();
  const questionByTurn = new Map<number, { id: string; createdAt: number }>();
  const orphanUsers: Array<{ id: string; createdAt: number; index: number }> = [];
  let lastTurnEndBeforeStart = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.kind === 'tool_call') {
      toolCallsByTurn.set(m.turnId, (toolCallsByTurn.get(m.turnId) ?? 0) + 1);
    } else if (m.kind === 'user') {
      if (m.turnId > 0) {
        const prev = questionByTurn.get(m.turnId);
        if (prev === undefined || m.createdAt < prev.createdAt) {
          questionByTurn.set(m.turnId, { id: m.id, createdAt: m.createdAt });
        }
      } else {
        orphanUsers.push({ id: m.id, createdAt: m.createdAt, index: i });
      }
    } else if (m.kind === 'turn_end' && i < fromIndex) {
      lastTurnEndBeforeStart = i;
    }
  }
  const turnMetrics = summarizeTurnMetrics(messages);
  let orphanCursor = 0;
  let lastTurnEndIndex = lastTurnEndBeforeStart;
  return messages.flatMap((m, index) => {
    if (index < fromIndex || m.kind !== 'turn_end') return [];
    const previousTurnEndIndex = lastTurnEndIndex;
    lastTurnEndIndex = index;
    if (isInheritedTurnEnd(m, sessionCreatedAt)) return [];
    const u = normalizeTurnUsage(m.usage, toolCallsByTurn.get(m.turnId) ?? 0);
    if (!u) return [];
    const rawModel = m.resolvedModel || m.modelId || fallbackModel || '';
    const model = normalizeModelName(rawModel);
    let question = questionByTurn.get(m.turnId);
    if (!question) {
      while (
        orphanCursor < orphanUsers.length &&
        orphanUsers[orphanCursor]!.index < previousTurnEndIndex
      ) {
        orphanCursor++;
      }
      const cand = orphanUsers[orphanCursor];
      if (cand && cand.index > previousTurnEndIndex && cand.index < index) {
        orphanCursor++;
        question = { id: cand.id, createdAt: cand.createdAt };
      }
    }
    const byModel = m.usage?.byModel?.length ? m.usage.byModel.map((s) => ({ ...s })) : undefined;
    const hasTokens = u.input + u.output + u.cached > 0;
    const metrics = m.id ? turnMetrics.get(m.id) : undefined;
    const timing = hasTokens ? resolveTurnTiming(m, metrics) : undefined;
    const wallMs =
      hasTokens && typeof m.durationMs === 'number' && Number.isFinite(m.durationMs) && m.durationMs > 0
        ? m.durationMs
        : 0;
    return [
      {
        ts: m.createdAt,
        turnId: m.turnId,
        calls: u.calls,
        input: u.input,
        output: u.output,
        cached: u.cached,
        contextUsed: u.contextUsed,
        model,
        ...(rawModel ? { display: rawModel } : {}),
        engine: (m.engine as LedgerEngineId) || fallbackEngine,
        questionTs: suppressQuestions ? undefined : question?.createdAt,
        questionId: suppressQuestions ? undefined : question?.id,
        questions: suppressQuestions ? 0 : (question ? 1 : 0),
        ...(isUnreportedTurnEnd(m, u) ? { unreported: true as const, unreportedMessageId: m.id } : {}),
        ...(m.usageRepaired ? { usageRepaired: true as const } : {}),
        ...(typeof m.usage?.toolCalls === 'number' && Number.isFinite(m.usage.toolCalls) && m.usage.toolCalls > 0
          ? { toolCalls: m.usage.toolCalls }
          : {}),
        ...(byModel ? { byModel } : {}),
        ...(timing && timing.genMs > 0 ? { genMs: timing.genMs } : {}),
        ...(timing && timing.untimedOutput > 0 ? { untimedOutput: timing.untimedOutput } : {}),
        ...(wallMs > 0 ? { wallMs } : {}),
      },
    ];
  });
}

function isUnreportedTurnEnd(
  m: Extract<UnifiedMessage, { kind: 'turn_end' }>,
  usage: ReturnType<typeof normalizeTurnUsage>,
): boolean {
  if (m.stopReason === 'error' || m.stopReason === 'cancelled' || m.stopReason === 'canceled' || m.stopReason === 'interrupted' || m.stopReason === 'aborted') return false;
  if (m.userStopped === true) return false;
  return !usage || usage.input + usage.output + usage.cached <= 0;
}

/** 抽取正常结束（非 error/cancelled/interrupted/userStopped）但未上报真实 token 用量的 turn_end 标记。 */
export function extractUnreportedTurns(
  messages: readonly UnifiedMessage[],
  fallbackEngine?: LedgerEngineId,
  sessionCreatedAt?: number,
): UnreportedTurnMarker[] {
  const out: UnreportedTurnMarker[] = [];
  for (const m of messages) {
    if (m.kind !== 'turn_end') continue;
    if (isInheritedTurnEnd(m, sessionCreatedAt)) continue;
    if (!isUnreportedTurnEnd(m, normalizeTurnUsage(m.usage, 0))) continue;
    out.push({
      id: m.id,
      ts: m.createdAt,
      turnId: m.turnId,
      engine: (m.engine as LedgerEngineId) || fallbackEngine,
    });
  }
  return out;
}

/** 用量行缓存、台账读写对账与全量 usageStats 聚合协调器。 */
export class SessionUsageLedgerCoordinator {
  private readonly usageRowsInFlight = new Map<string, Promise<UsageRow[]>>();
  private readonly usageRowCacheGen = randomUUID();
  private readonly usageRowCache = new Map<string, UsageRowCacheEntry>();
  private persistUsageCacheTimer: NodeJS.Timeout | null = null;
  private persistUsageCacheChain: Promise<void> = Promise.resolve();
  private warmupUsageRowCacheTimer: NodeJS.Timeout | null = null;

  constructor(private readonly host: UsageLedgerHost) {}

  getUsageRowCache(): Map<string, UsageRowCacheEntry> {
    return this.usageRowCache;
  }

  getPersistUsageCacheTimer(): NodeJS.Timeout | null {
    return this.persistUsageCacheTimer;
  }

  setPersistUsageCacheTimer(timer: NodeJS.Timeout | null): void {
    this.persistUsageCacheTimer = timer;
  }

  getPersistUsageCacheChain(): Promise<void> {
    return this.persistUsageCacheChain;
  }

  getWarmupUsageRowCacheTimer(): NodeJS.Timeout | null {
    return this.warmupUsageRowCacheTimer;
  }

  setWarmupUsageRowCacheTimer(timer: NodeJS.Timeout | null): void {
    this.warmupUsageRowCacheTimer = timer;
  }

  dropCacheEntry(sessionId: string): void {
    this.usageRowCache.delete(sessionId);
    this.schedulePersistUsageRowCache();
  }

  disposeTimers(): void {
    if (this.persistUsageCacheTimer) {
      clearTimeout(this.persistUsageCacheTimer);
      this.persistUsageCacheTimer = null;
    }
    if (this.warmupUsageRowCacheTimer) {
      clearTimeout(this.warmupUsageRowCacheTimer);
      this.warmupUsageRowCacheTimer = null;
    }
  }

  flushCacheOnDispose(): Promise<void> {
    if (this.warmupUsageRowCacheTimer) {
      clearTimeout(this.warmupUsageRowCacheTimer);
      this.warmupUsageRowCacheTimer = null;
    }
    if (this.persistUsageCacheTimer) return this.persistUsageRowCacheNow();
    return this.persistUsageCacheChain;
  }

  loadUsageRowCache(): void {
    const file = join(this.host.userDataDir, 'usage-row-cache.json');
    if (!existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as {
        version?: number;
        entries?: Record<string, UsageRowCacheEntry>;
      };
      if (raw?.version !== USAGE_ROW_CACHE_VERSION) {
        log.info('session', 'usage row cache version mismatch, discarded', { found: raw?.version });
        return;
      }
      if (raw.entries && typeof raw.entries === 'object') {
        for (const [sid, item] of Object.entries(raw.entries)) {
          if (item && typeof item.mtimeMs === 'number' && Array.isArray(item.rows)) {
            this.usageRowCache.set(sid, item);
          }
        }
      }
      log.info('session', 'loaded usage row cache', { entries: this.usageRowCache.size });
    } catch (err) {
      log.warn('session', 'failed to load usage row cache', undefined, err);
    }
  }

  schedulePersistUsageRowCache(): void {
    if (this.persistUsageCacheTimer) return;
    this.persistUsageCacheTimer = setTimeout(() => {
      this.persistUsageCacheTimer = null;
      void this.persistUsageRowCacheNow();
    }, 2000);
    this.persistUsageCacheTimer.unref?.();
  }

  async persistUsageRowCacheNow(): Promise<void> {
    if (this.persistUsageCacheTimer) {
      clearTimeout(this.persistUsageCacheTimer);
      this.persistUsageCacheTimer = null;
    }
    const file = join(this.host.userDataDir, 'usage-row-cache.json');
    const entries: Record<string, UsageRowCacheEntry> = {};
    for (const [sid, val] of this.usageRowCache.entries()) {
      entries[sid] = val;
    }
    const obj = { version: USAGE_ROW_CACHE_VERSION, entries };
    const run = async (): Promise<void> => {
      try {
        await writeFileAtomic(file, JSON.stringify(obj));
      } catch (err) {
        log.warn('session', 'failed to persist usage row cache', undefined, err);
      }
    };
    this.persistUsageCacheChain = this.persistUsageCacheChain.then(run, run);
    return this.persistUsageCacheChain;
  }

  scheduleWarmupUsageRowCache(): void {
    this.warmupUsageRowCacheTimer = setTimeout(() => {
      this.warmupUsageRowCacheTimer = null;
      void this.warmupUsageRowCache();
    }, 3000);
    this.warmupUsageRowCacheTimer.unref?.();
  }

  private isColdUsageHitFresh(
    hit: Pick<UsageRowCacheEntry, 'coldStamp' | 'diskStamp'>,
    fullStamp: string,
  ): boolean {
    if (hit.coldStamp !== undefined) return hit.coldStamp === fullStamp;
    return !fullStamp.includes('|') && hit.diskStamp !== undefined && hit.diskStamp === fullStamp;
  }

  private async warmupUsageRowCache(): Promise<void> {
    const WARMUP_SESSIONS = 48;
    const targets = [...this.host.sessions.values()]
      .sort((a, b) => (b.meta.updatedAt ?? 0) - (a.meta.updatedAt ?? 0))
      .slice(0, WARMUP_SESSIONS);
    const readStamp = this.host.messageStore.readMessagesStampAsync?.bind(this.host.messageStore);
    let checked = 0;
    let loaded = 0;
    for (const s of targets) {
      const id = s.meta.id;
      const hit = this.usageRowCache.get(id);
      let stale = true;
      if (readStamp) {
        const fullStamp = await readStamp(id);
        if (fullStamp === undefined || fullStamp === '0') continue;
        const resident = this.host.messageStore.isResident(id);
        stale =
          !hit ||
          hit.fallbackModel !== s.meta.modelId ||
          hit.fallbackEngine !== s.meta.engine ||
          Boolean(hit.suppressQuestions) !== (s.meta.derivedKind === 'xagent') ||
          (resident ? !this.usageRowCacheFresh(id, hit) : !this.isColdUsageHitFresh(hit, fullStamp));
      } else {
        const f = this.host.messagesFile(id);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(f).mtimeMs;
        } catch {
          continue;
        }
        stale =
          !hit ||
          hit.fallbackModel !== s.meta.modelId ||
          hit.fallbackEngine !== s.meta.engine ||
          Boolean(hit.suppressQuestions) !== (s.meta.derivedKind === 'xagent') ||
          (hit.resident === false ? hit.mtimeMs !== mtimeMs : hit.gen !== this.usageRowCacheGen);
      }
      if (stale) {
        try {
          await this.usageRowsAsync(id, s.meta.modelId, s.meta.engine);
          loaded++;
        } catch (err) {
          log.warn('session', 'warmup usage row cache skipped degraded session', { sessionId: id }, err);
        }
      }
      this.host.messageStore.evictIfIdle(id);
      checked++;
      if (checked % 8 === 0) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 10);
        await promise;
      }
    }
    if (loaded > 0) {
      log.info('session', 'warmup usage row cache completed', {
        checked,
        loaded,
        candidates: targets.length,
      });
      await this.persistUsageRowCacheNow();
    }
  }

  /** 应用退出（disposeAll，契约 448）：先销毁定时器再清空行级缓存。 */
  clearAll(): void {
    this.disposeTimers();
    this.usageRowCache.clear();
  }

  usageRowCacheFresh(
    sessionId: string,
    hit: { resident?: boolean; gen?: string; stamp?: string; diskStamp?: string; coldStamp?: string },
  ): boolean {
    if (this.host.messageStore.isResident(sessionId)) {
      return (
        hit.resident === true &&
        hit.gen === this.usageRowCacheGen &&
        hit.stamp !== undefined &&
        hit.stamp === this.host.messageStore.stamp(sessionId)
      );
    }
    // 非驻留新鲜度必须涵盖非空 journal 内容戳：无 journal 时旧条目仍凭快照 diskStamp 跨重启命中，
    // 一旦盘上新增 journal 则 `fullStamp` 含 `|`，旧 diskStamp 条目立即失效，防止绕过最新 mtime 或返回旧 rows。
    const fullStamp = this.host.messageStore.diskFullStamp
      ? this.host.messageStore.diskFullStamp(sessionId)
      : this.host.messageStore.diskStamp(sessionId);
    if (fullStamp === undefined) return false;
    return this.isColdUsageHitFresh(hit, fullStamp);
  }

  usageRows(
    sessionId: string,
    fallbackModel?: string,
    fallbackEngine?: LedgerEngineId,
    sessionCreatedAt?: number,
    derivedKind?: SessionMeta['derivedKind'],
  ): UsageRow[] {
    const resolvedDerivedKind = derivedKind ?? this.host.sessions.get(sessionId)?.meta.derivedKind;
    const suppressQuestions = resolvedDerivedKind === 'xagent';
    const hit = this.usageRowCache.get(sessionId);
    if (
      hit &&
      this.usageRowCacheFresh(sessionId, hit) &&
      hit.fallbackModel === fallbackModel &&
      hit.fallbackEngine === fallbackEngine &&
      hit.sessionCreatedAt === sessionCreatedAt &&
      Boolean(hit.suppressQuestions) === suppressQuestions
    ) {
      return hit.rows;
    }
    let rows: UsageRow[] = [];
    let unreportedTurns: UnreportedTurnMarker[] = [];
    try {
      const msgs = this.host.messageStore.get(sessionId);
      if (this.host.messageStore.degradedOf?.(sessionId) === true) {
        return hit?.rows ?? [];
      }
      const createdAt = sessionCreatedAt ?? this.host.sessions.get(sessionId)?.meta.createdAt;
      rows = extractUsageRows(
        msgs,
        fallbackModel,
        0,
        fallbackEngine,
        createdAt,
        suppressQuestions,
      );
      unreportedTurns = extractUnreportedTurns(msgs, fallbackEngine, createdAt);
    } catch {
      return hit?.rows ?? [];
    }
    this.usageRowCache.set(sessionId, {
      mtimeMs:
        this.host.messageStore.mutatedAtOfIfResident(sessionId) ??
        this.host.messageStore.diskLatestMtimeMs?.(sessionId) ??
        this.host.diskMtimeMs(sessionId),
      gen: this.usageRowCacheGen,
      stamp: this.host.messageStore.stamp(sessionId),
      diskStamp: this.host.messageStore.diskStamp(sessionId),
      resident: this.host.messageStore.isResident(sessionId),
      fallbackModel,
      fallbackEngine,
      sessionCreatedAt,
      ...(suppressQuestions ? { suppressQuestions: true } : {}),
      rows,
      ...(unreportedTurns.length > 0 ? { unreportedTurns } : {}),
    });
    this.schedulePersistUsageRowCache();
    return rows;
  }

  /**
   * 异步非驻留 `usageRowsAsync`：冷态走 `readMessagesColdAsync`（绝不写入 MessageStore.states），
   * 驻留态走单调 `r<rev>` + `gen`，冷态走快照+journal 组合戳（兼顾无 journal 时跨重启复用），
   * 带按会话 single-flight 与结束戳复核。
   */
  async usageRowsAsync(
    sessionId: string,
    fallbackModel?: string,
    fallbackEngine?: LedgerEngineId,
    sessionCreatedAt?: number,
    derivedKind?: SessionMeta['derivedKind'],
  ): Promise<UsageRow[]> {
    const resolvedDerivedKind = derivedKind ?? this.host.sessions.get(sessionId)?.meta.derivedKind;
    const suppressQuestions = resolvedDerivedKind === 'xagent';
    const readCold = this.host.messageStore.readMessagesColdAsync?.bind(this.host.messageStore);
    if (!readCold) {
      return this.usageRows(sessionId, fallbackModel, fallbackEngine, sessionCreatedAt, resolvedDerivedKind);
    }
    const readStamp = this.host.messageStore.readMessagesStampAsync?.bind(this.host.messageStore);
    const hit = this.usageRowCache.get(sessionId);
    if (
      hit &&
      hit.fallbackModel === fallbackModel &&
      hit.fallbackEngine === fallbackEngine &&
      hit.sessionCreatedAt === sessionCreatedAt &&
      Boolean(hit.suppressQuestions) === suppressQuestions
    ) {
      const resident = this.host.messageStore.isResident(sessionId);
      if (resident && this.usageRowCacheFresh(sessionId, hit)) {
        return hit.rows;
      }
      if (!resident) {
        const fullStamp = readStamp ? await readStamp(sessionId) : this.host.messageStore.diskStamp(sessionId);
        // await 后必须复核驻留态：期间会话若刚加载并写入，绝不返回旧冷缓存。
        if (!this.host.messageStore.isResident(sessionId) && fullStamp !== undefined && this.isColdUsageHitFresh(hit, fullStamp)) {
          return hit.rows;
        }
      }
    }
    const inflightKey = `${sessionId}\0${fallbackModel ?? ''}\0${fallbackEngine ?? ''}\0${sessionCreatedAt ?? ''}\0${suppressQuestions ? 1 : 0}`;
    const existing = this.usageRowsInFlight.get(inflightKey);
    if (existing) return existing;
    const holder: { p?: Promise<UsageRow[]> } = {};
    const p = (async (): Promise<UsageRow[]> => {
      try {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const cold = await readCold(sessionId);
          let rows: UsageRow[] = [];
          let unreportedTurns: UnreportedTurnMarker[] = [];
          let extractFailed = false;
          try {
            const createdAt = sessionCreatedAt ?? this.host.sessions.get(sessionId)?.meta.createdAt;
            rows = extractUsageRows(
              cold.messages,
              fallbackModel,
              0,
              fallbackEngine,
              createdAt,
              suppressQuestions,
            );
            unreportedTurns = extractUnreportedTurns(cold.messages, fallbackEngine, createdAt);
          } catch {
            extractFailed = true;
          }
          const postStamp = readStamp ? await readStamp(sessionId) : this.host.messageStore.diskStamp(sessionId);
          const nowResident = this.host.messageStore.isResident(sessionId);
          const stillMatches = nowResident
            ? cold.resident && postStamp === cold.stamp
            : postStamp !== undefined && (cold.stamp === `c:${postStamp}|0` || cold.stamp === `c:${postStamp}`);
          if ((cold.degraded || extractFailed || !stillMatches) && attempt < 2) continue;
          if (cold.degraded || extractFailed || !stillMatches) {
            throw new Error(`usage_rows_cold_read_degraded:${sessionId}`);
          }
          const hasJournal = Boolean(postStamp && postStamp.includes('|'));
          this.usageRowCache.set(sessionId, {
            mtimeMs: nowResident
              ? (this.host.messageStore.mutatedAtOfIfResident(sessionId) ?? 0)
              : (cold.mtimeMs ?? 0),
            gen: this.usageRowCacheGen,
            stamp: nowResident ? postStamp : undefined,
            // 仅无 journal 时写快照 diskStamp（保持同步冷读跨重启命中）；含 journal 时留空防同步路径陈旧命中。
            diskStamp: nowResident
              ? this.host.messageStore.diskStamp(sessionId)
              : (!hasJournal ? postStamp : undefined),
            coldStamp: nowResident ? undefined : postStamp,
            resident: nowResident,
            fallbackModel,
            fallbackEngine,
            sessionCreatedAt,
            ...(suppressQuestions ? { suppressQuestions: true } : {}),
            rows,
            ...(unreportedTurns.length > 0 ? { unreportedTurns } : {}),
          });
          this.schedulePersistUsageRowCache();
          return rows;
        }
        throw new Error(`usage_rows_cold_read_degraded:${sessionId}`);
      } finally {
        if (this.usageRowsInFlight.get(inflightKey) === holder.p) {
          this.usageRowsInFlight.delete(inflightKey);
        }
      }
    })();
    holder.p = p;
    this.usageRowsInFlight.set(inflightKey, p);
    return p;
  }

  onMessagesReplaced(sessionId: string, messages: UnifiedMessage[]): void {
    try {
      if (this.host.messageStore.degradedOf?.(sessionId) === true) return;
      const meta = this.host.sessions.get(sessionId)?.meta;
      const suppressQuestions = meta?.derivedKind === 'xagent';
      const rows = extractUsageRows(messages, meta?.modelId, 0, meta?.engine, meta?.createdAt, suppressQuestions);
      const unreportedTurns = extractUnreportedTurns(messages, meta?.engine, meta?.createdAt);
      this.usageRowCache.set(sessionId, {
        mtimeMs:
          this.host.messageStore.mutatedAtOfIfResident(sessionId) ??
          this.host.messageStore.diskLatestMtimeMs?.(sessionId) ??
          this.host.diskMtimeMs(sessionId),
        gen: this.usageRowCacheGen,
        stamp: this.host.messageStore.stamp(sessionId),
        diskStamp: this.host.messageStore.diskStamp(sessionId),
        resident: this.host.messageStore.isResident(sessionId),
        fallbackModel: meta?.modelId,
        fallbackEngine: meta?.engine,
        sessionCreatedAt: meta?.createdAt,
        ...(suppressQuestions ? { suppressQuestions: true } : {}),
        rows,
        ...(unreportedTurns.length > 0 ? { unreportedTurns } : {}),
      });
      this.schedulePersistUsageRowCache();
    } catch {
      this.usageRowCache.delete(sessionId);
    }
  }

  authoritativeRowsFor(sessionId: string): AuthoritativeRow[] {
    const out: AuthoritativeRow[] = [];
    const push = (r: {
      turnId?: number;
      input?: number;
      output?: number;
      cached?: number;
      calls?: number;
      contextUsed?: number;
    }): void => {
      out.push({
        turnId: r.turnId,
        input: r.input ?? 0,
        output: r.output ?? 0,
        cached: r.cached ?? 0,
        calls: r.calls ?? 0,
        contextUsed: r.contextUsed,
      });
    };
    try {
      const meta = this.host.sessions.get(sessionId)?.meta;
      for (const r of this.host.usageRows(sessionId, meta?.modelId, meta?.engine, meta?.createdAt, meta?.derivedKind)) push(r);
    } catch {
      /* ignore */
    }
    for (const ledger of [this.host.usageRollbackLedger, this.host.usageLedger]) {
      for (const e of getLedgerEntriesForSession(ledger, sessionId)) {
        for (const r of this.repairLedgerRows(sessionId, e.engine, e.rows)) push(r);
      }
    }
    return out;
  }

  repairLedgerRows(sessionId: string, engine: LedgerEngineId, rows: readonly UsageRow[]): UsageRow[] {
    if (
      !engine ||
      !this.host.tagsUsageRepairedOnWrite(engine) ||
      !rows.some((r) => r.byModel?.length && !r.usageRepaired)
    ) {
      return rows as UsageRow[];
    }
    try {
      const chain = [
        ...baselineSnapshots(
          this.host.messageStore.get(sessionId),
          this.host.sessions.get(sessionId)?.meta.createdAt,
        ),
      ];
      for (const r of rows) {
        if (r.byModel?.length && !r.usageRepaired && r.turnId !== undefined) {
          chain.push(cumulativeRowView(r.turnId, r.input, r.output, r.byModel));
        }
      }
      if (!chain.length) return rows as UsageRow[];
      return diffLedgerRows(rows, chain) as UsageRow[];
    } catch {
      return rows as UsageRow[];
    }
  }

  usageStats(query: UsageStatsQuery): UsageStatsResult {
    const HOUR = 3_600_000;
    const DAY = 24 * HOUR;
    const endTs = query.endTs;
    const startTs = Math.min(query.startTs, endTs);
    const hourly = endTs - startTs <= DAY;

    const bucketStarts: number[] = [];
    if (hourly) {
      const count = Math.max(1, Math.ceil((endTs - startTs) / HOUR));
      for (let i = 0; i < count; i++) bucketStarts.push(startTs + i * HOUR);
    } else {
      const first = new Date(startTs);
      first.setHours(0, 0, 0, 0);
      for (const d = new Date(first); d.getTime() <= endTs; d.setDate(d.getDate() + 1)) {
        bucketStarts.push(d.getTime());
      }
    }
    const buckets: UsageBucket[] = bucketStarts.map((ts) => ({
      ts,
      questions: 0,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      costUsd: 0,
    }));
    const dayIndex = new Map<number, number>();
    if (!hourly) bucketStarts.forEach((ts, i) => dayIndex.set(ts, i));

    const totals: UsageStatsResult['totals'] = {
      questions: 0,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      costPartial: false,
    };
    let unreportedTurnsCount = 0;
    const seenUnreported = new Set<string>();
    const matchesFilter = (rowEngine: LedgerEngineId, rowProfileId: string | undefined): boolean => {
      if (query.engine && rowEngine !== query.engine) return false;
      if (query.customAcpEngineId && rowProfileId !== query.customAcpEngineId) return false;
      return true;
    };
    const cnyRate = this.host.settings.get().cnyRate;
    const pricingTbl = pricingTable();
    const bucketsForModel = new UsageGroupBuckets(
      this.host.settings.get().usageGrouping?.enabled === true,
    );
    const byEngineMap = new Map<EngineId, EngineUsageRow>();
    const seenRows = new Set<string>();
    const liveRowFp = new Set<string>();
    const rowFpVariants = usageRowFpVariants;
    const seenContent = new Set<string>();
    const isDuplicate = (r: {
      ts: number;
      turnId?: number;
      input: number;
      output: number;
      cached: number;
    }): boolean => {
      const keys = rowFpVariants(r);
      if (keys.some((k) => seenContent.has(k))) return true;
      for (const k of keys) seenContent.add(k);
      return false;
    };

    const bucketIndex = (ts: number): number | undefined => {
      if (hourly) {
        const idx = Math.floor((ts - startTs) / HOUR);
        return idx >= 0 && idx < buckets.length ? idx : undefined;
      }
      const d = new Date(ts);
      d.setHours(0, 0, 0, 0);
      return dayIndex.get(d.getTime());
    };

    const accum = (r: UsageRow, engine: LedgerEngineId): void => {
      const rowInRange = r.ts >= startTs && r.ts <= endTs;
      const questionCount = r.questions ?? 1;
      const questionTs = r.questionTs ?? r.ts;
      const questionInRange = questionCount > 0 && questionTs >= startTs && questionTs <= endTs;
      if (!rowInRange && !questionInRange) return;

      if (questionInRange) {
        totals.questions += questionCount;
        const qIdx = bucketIndex(questionTs);
        const qb = qIdx !== undefined ? buckets[qIdx] : undefined;
        if (qb) qb.questions += questionCount;
      }
      if (!rowInRange) return;

      const idx = bucketIndex(r.ts);
      const b = idx !== undefined ? buckets[idx] : undefined;
      if (!b) return;
      let cost = 0;
      const pricedSegs = priceRowSegments(r, cnyRate, pricingTbl);
      for (const s of pricedSegs) {
        cost += s.costUsd;
        if (s.input + s.output + s.cached > 0 && !s.pricing) totals.costPartial = true;
        bucketsForModel.add(s);
      }
      b.requests += r.calls;
      b.inputTokens += r.input;
      b.outputTokens += r.output;
      b.cachedTokens += r.cached;
      b.costUsd += cost;
      totals.requests += r.calls;
      totals.inputTokens += r.input;
      totals.outputTokens += r.output;
      totals.cachedTokens += r.cached;
      totals.costUsd += cost;
      if (engine !== 'vision' && engine !== 'titlegen' && engine !== 'qoder') {
        let eb = byEngineMap.get(engine);
        if (!eb) {
          eb = { engine, requests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 };
          byEngineMap.set(engine, eb);
        }
        eb.requests += r.calls;
        eb.inputTokens += r.input;
        eb.outputTokens += r.output;
        eb.cachedTokens += r.cached;
        eb.costUsd += cost;
      }
    };
    const accumUnique = (r: UsageRow, engine: LedgerEngineId, sessionId: string): void => {
      if (r.turnId !== undefined) {
        const dedupeKey = `${sessionId}:turn:${r.turnId}`;
        if (seenRows.has(dedupeKey)) return;
        seenRows.add(dedupeKey);
      }
      accum(r, engine);
    };
    const accumUnreported = (r: UsageRow, engine: LedgerEngineId, sessionId: string, profileId?: string): void => {
      if (!r.unreported || r.ts < startTs || r.ts > endTs) return;
      if (!matchesFilter(engine, r.customAcpEngineId ?? profileId)) return;
      const key = `${sessionId}:${r.unreportedMessageId ?? r.turnId ?? r.ts}`;
      if (seenUnreported.has(key)) return;
      seenUnreported.add(key);
      unreportedTurnsCount += 1;
    };

    for (const s of this.host.sessions.values()) {
      if (startTs > 0) {
        const cached = this.usageRowCache.get(s.meta.id);
        let mtimeMs =
          cached && this.usageRowCacheFresh(s.meta.id, cached) ? cached.mtimeMs : undefined;
        if (mtimeMs === undefined) mtimeMs = this.host.messageStore.mutatedAtOfIfResident(s.meta.id);
        if (mtimeMs === undefined) {
          if (this.host.messageStore.diskLatestMtimeMs) {
            mtimeMs = this.host.messageStore.diskLatestMtimeMs(s.meta.id);
            if (mtimeMs === undefined) continue;
          } else {
            try {
              mtimeMs = statSync(this.host.messagesFile(s.meta.id)).mtimeMs;
            } catch {
              continue;
            }
          }
        }
        if (mtimeMs < startTs) continue;
      }

      for (const r of this.host.usageRows(s.meta.id, s.meta.modelId, s.meta.engine, s.meta.createdAt, s.meta.derivedKind)) {
        const rowEngine = r.engine || s.meta.engine;
        const rowProfileId = r.customAcpEngineId ?? (isCustomAcpEngine(rowEngine) ? s.meta.customAcpEngineId : undefined);
        if (!matchesFilter(rowEngine, rowProfileId)) continue;
        for (const k of rowFpVariants(r)) liveRowFp.add(k);
        for (const k of rowFpVariants(r)) seenContent.add(k);
        accumUnique(r, rowEngine, s.meta.id);
      }
      const unreported = this.usageRowCache.get(s.meta.id)?.unreportedTurns;
      if (unreported?.length) {
        for (const u of unreported) {
          if (u.ts < startTs || u.ts > endTs) continue;
          const uEngine = u.engine || s.meta.engine;
          const uProfileId = isCustomAcpEngine(uEngine) ? s.meta.customAcpEngineId : undefined;
          if (!matchesFilter(uEngine, uProfileId)) continue;
          const key = `${s.meta.id}:${u.id ?? u.turnId ?? u.ts}`;
          if (seenUnreported.has(key)) continue;
          seenUnreported.add(key);
          unreportedTurnsCount += 1;
        }
      }
    }
    for (const e of this.host.usageRollbackLedger.entries()) {
      const liveMeta = this.host.sessions.get(e.sessionId)?.meta;
      const liveProfileId = liveMeta?.customAcpEngineId;
      const suppressQ = liveMeta?.derivedKind === 'xagent';
      for (const r of this.repairLedgerRows(e.sessionId, e.engine, e.rows)) {
        if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
        const rowEngine = r.engine || e.engine;
        const rowProfileId = r.customAcpEngineId ?? (isCustomAcpEngine(rowEngine) ? liveProfileId : undefined);
        if (!matchesFilter(rowEngine, rowProfileId)) continue;
        if (isDuplicate(r)) continue;
        accumUnique(suppressQ ? { ...r, questions: 0, questionTs: undefined, questionId: undefined } : r, rowEngine, e.sessionId);
        accumUnreported(r, rowEngine, e.sessionId, liveProfileId);
      }
    }
    for (const e of this.host.usageLedger.entries()) {
      if (this.host.sessions.has(e.sessionId)) continue;
      for (const r of this.repairLedgerRows(e.sessionId, e.engine, e.rows)) {
        if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
        const rowEngine = r.engine || e.engine;
        const rowProfileId = r.customAcpEngineId;
        if (!matchesFilter(rowEngine, rowProfileId)) continue;
        if (rowFpVariants(r).some((k) => liveRowFp.has(k)) || isDuplicate(r)) continue;
        accumUnique(r, rowEngine, e.sessionId);
        accumUnreported(r, rowEngine, e.sessionId);
      }
    }
    if (!query.engine && !query.customAcpEngineId) {
      for (const e of this.host.directUsage.entries()) {
        for (const r of e.rows) {
          if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
          accumUnique(r, e.engine, e.sessionId);
        }
      }
    }
    for (const e of this.host.usageCheckpointLedger.entries()) {
      const liveMeta = this.host.sessions.get(e.sessionId)?.meta;
      const liveProfileId = liveMeta?.customAcpEngineId;
      const suppressQ = liveMeta?.derivedKind === 'xagent';
      const ckRows = dropPhantomCheckpointRows(
        this.repairLedgerRows(e.sessionId, e.engine, e.rows),
        this.authoritativeRowsFor(e.sessionId),
      );
      for (const r of ckRows) {
        if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
        const rowEngine = r.engine || e.engine;
        const rowProfileId = r.customAcpEngineId ?? (isCustomAcpEngine(rowEngine) ? liveProfileId : undefined);
        if (!matchesFilter(rowEngine, rowProfileId)) continue;
        if (isDuplicate(r)) continue;
        accumUnique(suppressQ ? { ...r, questions: 0, questionTs: undefined, questionId: undefined } : r, rowEngine, e.sessionId);
        accumUnreported(r, rowEngine, e.sessionId, liveProfileId);
      }
    }
    totals.totalTokens = totals.inputTokens + totals.outputTokens;
    if (unreportedTurnsCount > 0) totals.unreportedTurns = unreportedTurnsCount;
    const byModel: ModelUsageRow[] = bucketsForModel
      .rows()
      .map((r) => ({
        model: r.model,
        requests: r.requests,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        cachedTokens: r.cachedTokens,
        costUsd: r.costUsd,
        ...(r.pricing ? { pricing: r.pricing } : {}),
        ...(r.unpriced !== undefined ? { unpriced: r.unpriced } : {}),
        ...(r.costPartial !== undefined ? { costPartial: r.costPartial } : {}),
      }))
      .sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens));
    const byEngine = [...byEngineMap.values()].sort(
      (a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens),
    );
    return { bucketMs: hourly ? HOUR : DAY, buckets, totals, byModel, byEngine };
  }
}
