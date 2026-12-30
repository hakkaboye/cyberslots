/**
 * sessionUsageCostAsync — 非驻留异步用量计价、单回合费用与全量统计聚合（Phase 1B）。
 *
 * 目标：
 *  1. 复用 `./sessionUsageShared` 单一真源（`computeOwnUsageCostFromInputs` / `mayUseClaudeAlias` /
 *     `createUsageStatsAccumulator`），确保同步与异步两条路径口径严格一致、永不分叉（契约 202）；
 *  2. `ownUsageCostAsync` / `sessionUsageCostAsync` / `sessionTurnUsageCostsAsync` / `usageStatsAsync`
 *     对冷会话一律走 `readMessagesColdAsync` + `readMessagesStampAsync` + `usageRowsAsync`，
 *     零 `MessageStore.get()`、零 `readFileSync`、零 `statSync`、绝不将冷会话拉入常驻集；
 *  3. 全部派生缓存由类内 `BoundedLruCache` 承载（契约 P7），`forgetSession` 按契约 448 清理单会话，
 *     降级冷读（`cold.degraded`）或异常回退绝不污染缓存；`usageStatsAsync` 按有界并发 + 8ms 让出。
 */

import { stat } from 'node:fs/promises';

import { BoundedLruCache } from '@shared/boundedCache';
import { isCustomAcpEngine } from '@shared/engines';
import { perfNow } from '@shared/perfWindow';
import type { SessionPolicy } from '@shared/sessionPolicy';
import {
  type AppSettings,
  type EngineId,
  type PricingEntry,
  type SessionMeta,
  type SessionUsageCost,
  type TurnUsageCost,
  type TurnUsageCostRequest,
  type UnifiedMessage,
  type UsageStatsQuery,
  type UsageStatsResult,
} from '@shared/types';
import { isInheritedTurnEnd, summarizeMessages } from '@shared/usageSummary';
import type { DirectUsageRecorder } from '../../usage/directUsage';
import { rollupDerivedUsageCost, type DerivedUsageSnapshot } from '../../usage/derivedCostRollup';
import { collectEffectiveSessionRows } from '../../usage/effectiveUsageCore';
import { dropPhantomCheckpointRows, type AuthoritativeRow } from '../../usage/phantomCheckpointRows';
import { pricingTable } from '../../usage/pricing';
import {
  getLedgerEntriesForSession,
  type LedgerEngineId,
  type UsageLedger,
  type UsageLedgerEntry,
  type UsageRow,
} from '../../usage/usageLedger';
import { baselineSnapshots, cumulativeRowView, diffLedgerRows } from '../engineHostBridges';
import type { ColdReadMessagesResult, MessageStore } from '../messageStore';
import type { LiveSession } from './sessionTypes';
import {
  priceRowSegments,
  type SessionUsageLedgerCoordinator,
  type UnreportedTurnMarker,
} from './sessionUsageLedgerCoordinator';
import {
  claudeAliasFingerprint,
  cloneOwnUsageCostResult,
  computeOwnUsageCostFromInputs,
  createUsageStatsAccumulator,
  emptySessionUsageCost,
  mayUseClaudeAlias,
  sameSessionLedgerEntries,
  type MessageTimingSummary,
  type OwnUsageCostResult,
} from './sessionUsageShared';

export { computeOwnUsageCostFromInputs, type MessageTimingSummary, type OwnUsageCostResult };

const ASYNC_USAGE_CACHE_MAX = 512;
const USAGE_STATS_CONCURRENCY = 6;
const USAGE_STATS_SLICE_BUDGET_MS = 8;

interface TimingCacheEntry {
  stamp: string;
  createdAt: number | undefined;
  summary: MessageTimingSummary;
}

interface AsyncOwnCostCacheEntry {
  stamp: string;
  createdAt: number | undefined;
  modelId: string;
  engine: EngineId;
  cnyRate: number;
  usageGroupingEnabled: boolean;
  pricingTbl: readonly PricingEntry[];
  claudeAliasSig: string;
  liveRows: readonly UsageRow[];
  sessionRollbackEntries: readonly Readonly<UsageLedgerEntry>[];
  result: OwnUsageCostResult;
}

export interface UsageAsyncHost {
  readonly sessions: Map<string, LiveSession>;
  readonly settings: { get: () => Pick<AppSettings, 'cnyRate' | 'usageGrouping'> };
  readonly messageStore: Pick<
    MessageStore,
    'isResident' | 'mutatedAtOfIfResident' | 'readMessagesColdAsync' | 'readMessagesStampAsync'
  >;
  readonly usageLedgerCoordinator: Pick<
    SessionUsageLedgerCoordinator,
    'usageRowsAsync' | 'getUsageRowCache' | 'usageRowCacheFresh'
  >;
  readonly usageLedger: Pick<UsageLedger, 'entries'> &
    Partial<Pick<UsageLedger, 'getBySessionId' | 'getAllBySessionId'>>;
  readonly usageRollbackLedger: Pick<UsageLedger, 'entries'> &
    Partial<Pick<UsageLedger, 'getBySessionId' | 'getAllBySessionId'>>;
  readonly usageCheckpointLedger: Pick<UsageLedger, 'entries'> &
    Partial<Pick<UsageLedger, 'getBySessionId' | 'getAllBySessionId'>>;
  readonly directUsage: Pick<DirectUsageRecorder, 'entries'>;
  messagesFile: (sessionId: string) => string;
  policyOf: (meta: SessionMeta) => SessionPolicy;
  raceRoleSessionsOf: (sessionId: string) => string[];
  derivedSessionSources?: (sessionId: string) => Array<{ id: string; isRace: boolean }>;
  derivedClosedSnapshots?: (sessionId: string) => DerivedUsageSnapshot[];
  tagsUsageRepairedOnWrite: (engine: LedgerEngineId) => boolean;
  turnUsageCosts: (sessionId: string, turns: TurnUsageCostRequest[]) => TurnUsageCost[];
}

export class SessionUsageAsyncCoordinator {
  private readonly usageStatsInFlight = new Map<string, Promise<UsageStatsResult>>();
  private usageInFlightGen = 0;
  private readonly pricingTableIds = new WeakMap<PricingEntry[], number>();
  private nextPricingTableId = 1;
  private readonly timingCache = new BoundedLruCache<string, TimingCacheEntry>({
    maxEntries: ASYNC_USAGE_CACHE_MAX,
    maxBytes: 1 * 1024 * 1024,
    sizeOf: (k, v) => k.length * 2 + v.stamp.length * 2 + 64,
  });
  private readonly ownCostCache = new BoundedLruCache<string, AsyncOwnCostCacheEntry>({
    maxEntries: ASYNC_USAGE_CACHE_MAX,
    maxBytes: 4 * 1024 * 1024,
    sizeOf: (k, v) => k.length * 2 + v.stamp.length * 2 + v.result.cost.byModel.length * 128 + 256,
  });

  constructor(private readonly host: UsageAsyncHost) {}

  forgetSession(sessionId: string): void {
    this.timingCache.delete(sessionId);
    this.ownCostCache.delete(sessionId);
    this.usageInFlightGen += 1;
    this.usageStatsInFlight.clear();
  }

  clearAll(): void {
    this.timingCache.clear();
    this.ownCostCache.clear();
    this.usageInFlightGen += 1;
    this.usageStatsInFlight.clear();
  }

  private async readColdTimingSummary(
    sessionId: string,
    createdAt: number | undefined,
    preStamp: string | undefined,
    prefetched?: { messages: readonly UnifiedMessage[]; degraded: boolean; preStamp?: string },
  ): Promise<{ summary: MessageTimingSummary; ok: boolean; postStamp: string | undefined }> {
    if (preStamp) {
      const hit = this.timingCache.get(sessionId);
      if (hit && hit.stamp === preStamp && hit.createdAt === createdAt) {
        return { summary: hit.summary, ok: true, postStamp: hit.stamp };
      }
    }
    let summary: MessageTimingSummary = { genMs: 0, rateMs: 0, rateOutput: 0 };
    let ok = true;
    // 严格记录真正读冷消息之前的 stamp：绝不允许用 `!preStamp` 无条件覆盖 timingCache，防跨代次污染。
    let expectedStamp = prefetched ? prefetched.preStamp : preStamp;
    try {
      let msgs: readonly UnifiedMessage[];
      let degraded = false;
      if (prefetched) {
        msgs = prefetched.messages;
        degraded = prefetched.degraded;
      } else {
        expectedStamp = await this.host.messageStore.readMessagesStampAsync(sessionId);
        const cold = await this.host.messageStore.readMessagesColdAsync(sessionId);
        msgs = cold.messages;
        degraded = cold.degraded === true;
      }
      if (degraded) ok = false;
      const raw = summarizeMessages(msgs.filter((m) => !isInheritedTurnEnd(m, createdAt)));
      summary = { genMs: raw.genMs, rateMs: raw.rateMs, rateOutput: raw.rateOutput };
    } catch {
      ok = false;
      summary = { genMs: 0, rateMs: 0, rateOutput: 0 };
    }
    const postStamp = await this.host.messageStore.readMessagesStampAsync(sessionId);
    if (ok && expectedStamp && postStamp && postStamp === expectedStamp && this.host.sessions.has(sessionId)) {
      this.timingCache.set(sessionId, { stamp: postStamp, createdAt, summary });
    }
    return { summary, ok, postStamp };
  }

  async repairLedgerRowsAsync(
    sessionId: string,
    engine: LedgerEngineId,
    rows: readonly UsageRow[],
    prefetchedMessagesOrMemo?: readonly UnifiedMessage[] | Map<string, Promise<ColdReadMessagesResult>>,
  ): Promise<UsageRow[]> {
    if (
      !engine ||
      !this.host.tagsUsageRepairedOnWrite(engine) ||
      !rows.some((r) => r.byModel?.length && !r.usageRepaired)
    ) {
      return rows as UsageRow[];
    }
    try {
      let msgs: readonly UnifiedMessage[];
      if (Array.isArray(prefetchedMessagesOrMemo)) {
        msgs = prefetchedMessagesOrMemo;
      } else if (prefetchedMessagesOrMemo instanceof Map) {
        let p = prefetchedMessagesOrMemo.get(sessionId);
        if (!p) {
          p = this.host.messageStore.readMessagesColdAsync(sessionId);
          prefetchedMessagesOrMemo.set(sessionId, p);
        }
        let cold: ColdReadMessagesResult;
        try {
          cold = await p;
        } catch (err) {
          if (prefetchedMessagesOrMemo.get(sessionId) === p) prefetchedMessagesOrMemo.delete(sessionId);
          throw err;
        }
        if (cold.degraded && !cold.resident && cold.stamp === '0') {
          if (prefetchedMessagesOrMemo.get(sessionId) === p) prefetchedMessagesOrMemo.delete(sessionId);
          // 即使磁盘冷读 4 次重试耗尽，仍对台账自身 cumulativeRowView 链做差值，防 Claude 累计行双计通胀（Round-8 P1）。
          msgs = [];
        } else {
          msgs = cold.messages;
        }
      } else {
        const cold = await this.host.messageStore.readMessagesColdAsync(sessionId);
        msgs = cold.degraded && !cold.resident && cold.stamp === '0' ? [] : cold.messages;
      }
      const chain = [
        ...baselineSnapshots(msgs, this.host.sessions.get(sessionId)?.meta.createdAt),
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

  private async authoritativeRowsForAsync(
    sessionId: string,
    prefetchedLiveRows?: readonly UsageRow[],
    prefetchedMessagesOrMemo?: readonly UnifiedMessage[] | Map<string, Promise<ColdReadMessagesResult>>,
  ): Promise<AuthoritativeRow[]> {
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
    const meta = this.host.sessions.get(sessionId)?.meta;
    if (prefetchedLiveRows) {
      for (const r of prefetchedLiveRows) push(r);
    } else if (meta) {
      try {
        const liveRows = await this.host.usageLedgerCoordinator.usageRowsAsync(
          sessionId,
          meta.modelId,
          meta.engine,
          meta.createdAt,
          meta.derivedKind,
        );
        for (const r of liveRows) push(r);
      } catch {
        /* ignore */
      }
    }
    for (const ledger of [this.host.usageRollbackLedger, this.host.usageLedger]) {
      for (const e of getLedgerEntriesForSession(ledger, sessionId)) {
        const repaired = await this.repairLedgerRowsAsync(sessionId, e.engine, e.rows, prefetchedMessagesOrMemo);
        for (const r of repaired) push(r);
      }
    }
    return out;
  }

  async ownUsageCostAsync(sessionId: string): Promise<OwnUsageCostResult | null> {
    const meta = this.host.sessions.get(sessionId)?.meta;
    if (!meta) return null;
    const settings = this.host.settings.get();
    const cnyRate = settings.cnyRate;
    const usageGroupingEnabled = settings.usageGrouping?.enabled === true;
    const pricingTbl = pricingTable();
    const preStamp = await this.host.messageStore.readMessagesStampAsync(sessionId);
    if (!this.host.sessions.has(sessionId)) return null;
    let rawLiveRows: UsageRow[];
    let rowsOk = true;
    try {
      rawLiveRows = await this.host.usageLedgerCoordinator.usageRowsAsync(
        sessionId,
        meta.modelId,
        meta.engine,
        meta.createdAt,
        meta.derivedKind,
      );
    } catch {
      rowsOk = false;
      rawLiveRows = this.host.usageLedgerCoordinator.getUsageRowCache().get(sessionId)?.rows ?? [];
    }
    const afterRowsStamp = await this.host.messageStore.readMessagesStampAsync(sessionId);
    const stampStable = Boolean(preStamp && afterRowsStamp === preStamp);
    const sessionRollbackEntries = getLedgerEntriesForSession(this.host.usageRollbackLedger, sessionId);
    const sessionCheckpointEntries = getLedgerEntriesForSession(this.host.usageCheckpointLedger, sessionId);
    const hasCheckpoint = sessionCheckpointEntries.length > 0;
    const claudeAliasSig = mayUseClaudeAlias(meta.engine, rawLiveRows, sessionRollbackEntries)
      ? claudeAliasFingerprint()
      : '';
    if (rowsOk && stampStable && !hasCheckpoint) {
      const hit = this.ownCostCache.get(sessionId);
      if (
        hit &&
        hit.stamp === preStamp &&
        hit.createdAt === meta.createdAt &&
        hit.modelId === meta.modelId &&
        hit.engine === meta.engine &&
        hit.cnyRate === cnyRate &&
        hit.usageGroupingEnabled === usageGroupingEnabled &&
        hit.pricingTbl === pricingTbl &&
        hit.claudeAliasSig === claudeAliasSig &&
        hit.liveRows === rawLiveRows &&
        sameSessionLedgerEntries(hit.sessionRollbackEntries, sessionRollbackEntries)
      ) {
        return cloneOwnUsageCostResult(hit.result);
      }
    }

    // 仅在确实需要修复 claude 累计行或缺失耗时缓存时做一次非驻留异步冷读，复用同一份消息快照。
    const effectiveTimingStamp = stampStable ? preStamp : undefined;
    const needsTimingCold = !(effectiveTimingStamp && (() => {
      const tHit = this.timingCache.get(sessionId);
      return Boolean(tHit && tHit.stamp === effectiveTimingStamp && tHit.createdAt === meta.createdAt);
    })());
    const needsRepairCold = [...sessionRollbackEntries, ...sessionCheckpointEntries].some(
      (e) =>
        this.host.tagsUsageRepairedOnWrite(e.engine) &&
        e.rows.some((r) => r.byModel?.length && !r.usageRepaired),
    );
    let prefetched: { messages: readonly UnifiedMessage[]; degraded: boolean; preStamp?: string } | undefined;
    if (needsTimingCold || needsRepairCold) {
      try {
        const coldPreStamp = await this.host.messageStore.readMessagesStampAsync(sessionId);
        const cold = await this.host.messageStore.readMessagesColdAsync(sessionId);
        prefetched = { messages: cold.messages, degraded: cold.degraded === true, preStamp: coldPreStamp };
      } catch {
        prefetched = undefined;
      }
    }

    // 预修复台账条目与权威行（全异步零 sync MessageStore.get）
    const repairedRollbacks = await Promise.all(
      sessionRollbackEntries.map(async (e) => ({
        ...e,
        rows: await this.repairLedgerRowsAsync(sessionId, e.engine, e.rows, prefetched?.messages),
      })),
    );
    const repairedCheckpoints = await Promise.all(
      sessionCheckpointEntries.map(async (e) => ({
        ...e,
        rows: await this.repairLedgerRowsAsync(sessionId, e.engine, e.rows, prefetched?.messages),
      })),
    );
    const authoritativeRows = hasCheckpoint
      ? await this.authoritativeRowsForAsync(sessionId, rawLiveRows, prefetched?.messages)
      : [];

    const effectiveRows = collectEffectiveSessionRows({
      sessionId,
      liveRows: rawLiveRows,
      rollbackEntries: repairedRollbacks,
      checkpointEntries: repairedCheckpoints,
      repairLedgerRows: (_sid, _engine, rs) => rs as UsageRow[],
      authoritativeRowsFor: () => authoritativeRows,
    });
    const liveRows = effectiveRows.filter((item) => item.provenance === 'live').map((item) => item.row);
    const ledgerRows = effectiveRows.filter((item) => item.provenance !== 'live').map((item) => item.row);
    const timing = await this.readColdTimingSummary(sessionId, meta.createdAt, effectiveTimingStamp, prefetched);

    const result = computeOwnUsageCostFromInputs({
      liveRows,
      ledgerRows,
      timingSummary: timing.summary,
      cnyRate,
      usageGroupingEnabled,
      pricingTbl,
    });

    if (
      rowsOk &&
      stampStable &&
      timing.ok &&
      !prefetched?.degraded &&
      preStamp &&
      timing.postStamp === preStamp &&
      !hasCheckpoint &&
      this.host.sessions.has(sessionId)
    ) {
      this.ownCostCache.set(sessionId, {
        stamp: preStamp,
        createdAt: meta.createdAt,
        modelId: meta.modelId,
        engine: meta.engine,
        cnyRate,
        usageGroupingEnabled,
        pricingTbl,
        claudeAliasSig,
        liveRows: rawLiveRows,
        sessionRollbackEntries,
        result: cloneOwnUsageCostResult(result),
      });
    }
    return result;
  }

  async sessionUsageCostAsync(sessionId: string): Promise<SessionUsageCost> {
    const own = await this.ownUsageCostAsync(sessionId);
    const out: SessionUsageCost = own?.cost ?? emptySessionUsageCost();
    const meta = this.host.sessions.get(sessionId)?.meta;
    if (!meta || this.host.policyOf(meta).usageRollupExcluded) return out;
    const derivedSources: Array<{ id: string; isRace: boolean }> = [
      ...this.host.raceRoleSessionsOf(sessionId).map((id) => ({ id, isRace: true })),
      ...(this.host.derivedSessionSources?.(sessionId) ?? []),
    ];
    const closedSnapshots = this.host.derivedClosedSnapshots?.(sessionId) ?? [];
    const uniqueDerivedIds = [...new Set(derivedSources.map((s) => s.id).filter((id) => id && id !== sessionId))];
    const resolvedMap = new Map<string, OwnUsageCostResult | null>();
    if (uniqueDerivedIds.length > 0) {
      const pairs = await Promise.all(
        uniqueDerivedIds.map(async (id) => [id, await this.ownUsageCostAsync(id)] as const),
      );
      for (const [id, res] of pairs) resolvedMap.set(id, res);
    }
    const settings = this.host.settings.get();
    const cnyRate = settings.cnyRate;
    const pricingTbl = pricingTable();
    const usageGroupingEnabled = settings.usageGrouping?.enabled === true;
    return rollupDerivedUsageCost(sessionId, out, derivedSources, closedSnapshots, {
      ownUsageCost: (id) => resolvedMap.get(id),
      priceRow: (r) => priceRowSegments(r, cnyRate, pricingTbl),
      usageGroupingEnabled,
    });
  }

  /** 单回合预估费用异步入口：先验 sessions 存在性防越界路径，再冷读定位目标 `turn_end`，零 `MessageStore.get()`。 */
  async sessionTurnUsageCostsAsync(
    sessionId: string,
    messageIds: ReadonlySet<string>,
  ): Promise<TurnUsageCost[]> {
    if (!this.host.sessions.has(sessionId) || messageIds.size === 0) return [];
    const cold = await this.host.messageStore.readMessagesColdAsync(sessionId);
    const requests: TurnUsageCostRequest[] = [];
    for (const m of cold.messages) {
      if (m.kind !== 'turn_end' || !messageIds.has(m.id)) continue;
      requests.push({
        messageId: m.id,
        createdAt: m.createdAt,
        usage: m.usage,
        modelId: m.modelId,
        resolvedModel: m.resolvedModel,
      });
    }
    if (requests.length === 0) return [];
    return this.host.turnUsageCosts(sessionId, requests);
  }

  private async diskLatestMtimeMsAsync(sessionId: string): Promise<number | undefined> {
    const base = this.host.messagesFile(sessionId);
    const jrn = base.replace(/\.json$/, '.journal.jsonl');
    const statMtimeOrFailOpen = async (p: string): Promise<{ mtimeMs?: number; failOpen: boolean }> => {
      try {
        const st = await stat(p);
        return { mtimeMs: st.mtimeMs, failOpen: false };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT') return { failOpen: false };
        // 非 ENOENT（EBUSY/EACCES/EMFILE 等瞬时错误）对齐同步 latestMtimeFromStats 语义：fail-open 纳入统计。
        return { failOpen: true };
      }
    };
    const [sBase, sJrn] = await Promise.all([statMtimeOrFailOpen(base), statMtimeOrFailOpen(jrn)]);
    if (sBase.failOpen || sJrn.failOpen) return Date.now();
    if (sBase.mtimeMs === undefined && sJrn.mtimeMs === undefined) return undefined;
    return Math.max(sBase.mtimeMs ?? 0, sJrn.mtimeMs ?? 0);
  }

  /** 异步全量用量统计：单飞去重 + `coldMemo` + 窗口外台账跳过 + 有界并发 + 8ms 时间片让出事件循环。 */
  usageStatsAsync(query: UsageStatsQuery): Promise<UsageStatsResult> {
    const endTs = query.endTs;
    const startTs = Math.min(query.startTs, endTs);
    const settings = this.host.settings.get();
    const pricingTbl = pricingTable();
    let ptId = this.pricingTableIds.get(pricingTbl);
    if (ptId === undefined) {
      ptId = this.nextPricingTableId++;
      this.pricingTableIds.set(pricingTbl, ptId);
    }
    const inflightKey = [
      startTs,
      endTs,
      query.engine ?? '',
      query.customAcpEngineId ?? '',
      settings.cnyRate,
      settings.usageGrouping?.enabled === true ? 1 : 0,
      ptId,
      this.usageInFlightGen,
      claudeAliasFingerprint(),
    ].join('\0');
    const existing = this.usageStatsInFlight.get(inflightKey);
    if (existing) return existing;

    const p = Promise.resolve().then(async (): Promise<UsageStatsResult> => {
      const acc = createUsageStatsAccumulator({
        query,
        cnyRate: settings.cnyRate,
        usageGroupingEnabled: settings.usageGrouping?.enabled === true,
        pricingTbl,
      });
      const hasCandidateRows = (
        engine: LedgerEngineId,
        rows: readonly UsageRow[],
        liveMeta: SessionMeta | undefined,
        useLiveProfileFallback: boolean,
      ): boolean => {
        const liveProfileId = useLiveProfileFallback ? liveMeta?.customAcpEngineId : undefined;
        const suppressQ = useLiveProfileFallback && liveMeta?.derivedKind === 'xagent';
        for (const r of rows) {
          const rowInRange = r.ts >= acc.startTs && r.ts <= acc.endTs;
          const qCount = suppressQ ? 0 : (r.questions ?? 1);
          const qTs = r.questionTs ?? r.ts;
          const questionInRange = qCount > 0 && qTs >= acc.startTs && qTs <= acc.endTs;
          if (!rowInRange && !questionInRange) continue;
          const rowEngine = r.engine || engine;
          if (query.engine && rowEngine !== query.engine) continue;
          const rowProfileId =
            r.customAcpEngineId ??
            (useLiveProfileFallback && isCustomAcpEngine(rowEngine) ? liveProfileId : undefined);
          if (query.customAcpEngineId && rowProfileId !== query.customAcpEngineId) continue;
          return true;
        }
        return false;
      };

      const coldMemo = new Map<string, Promise<ColdReadMessagesResult>>();
      const rowCache = this.host.usageLedgerCoordinator.getUsageRowCache();
      const liveSessions = [...this.host.sessions.values()];
      const loadedBySession = new Map<
        string,
        { meta: SessionMeta; rows: UsageRow[]; unreported?: readonly UnreportedTurnMarker[] }
      >();

      // 有界并发拉取每个会话的异步用量行（时间窗口外直接异步跳过，零 sync statSync / readFileSync）
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (cursor < liveSessions.length) {
          const s = liveSessions[cursor++]!;
          const sid = s.meta.id;
          if (!this.host.sessions.has(sid)) continue;
          if (acc.startTs > 0) {
            const cached = rowCache.get(sid);
            let mtimeMs =
              cached && this.host.messageStore.isResident(sid) && this.host.usageLedgerCoordinator.usageRowCacheFresh(sid, cached)
                ? cached.mtimeMs
                : undefined;
            if (mtimeMs === undefined) mtimeMs = this.host.messageStore.mutatedAtOfIfResident(sid);
            let isPendingEvictOrResident = false;
            if (mtimeMs === undefined) {
              const fullStamp = await this.host.messageStore.readMessagesStampAsync(sid);
              if (fullStamp?.startsWith('r')) {
                isPendingEvictOrResident = true;
              } else if (
                cached &&
                fullStamp !== undefined &&
                ((cached.coldStamp !== undefined && cached.coldStamp === fullStamp) ||
                  (!fullStamp.includes('|') && cached.diskStamp !== undefined && cached.diskStamp === fullStamp))
              ) {
                mtimeMs = cached.mtimeMs;
              }
            }
            if (!isPendingEvictOrResident) {
              if (mtimeMs === undefined) {
                mtimeMs = await this.diskLatestMtimeMsAsync(sid);
                if (mtimeMs === undefined) continue;
              }
              if (mtimeMs < acc.startTs) continue;
            }
          }
          if (!this.host.sessions.has(sid)) continue;
          let rows: UsageRow[];
          try {
            rows = await this.host.usageLedgerCoordinator.usageRowsAsync(
              sid,
              s.meta.modelId,
              s.meta.engine,
              s.meta.createdAt,
              s.meta.derivedKind,
            );
          } catch {
            rows = rowCache.get(sid)?.rows ?? [];
          }
          if (!this.host.sessions.has(sid)) continue;
          loadedBySession.set(sid, {
            meta: s.meta,
            rows,
            unreported: rowCache.get(sid)?.unreportedTurns,
          });
        }
      };
      const concurrency = Math.min(USAGE_STATS_CONCURRENCY, Math.max(1, liveSessions.length));
      await Promise.all(Array.from({ length: concurrency }, () => worker()));

      let sliceStartedAt = perfNow();
      const yieldIfNeeded = async (): Promise<void> => {
        if (perfNow() - sliceStartedAt >= USAGE_STATS_SLICE_BUDGET_MS) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          sliceStartedAt = perfNow();
        }
      };

      for (const s of liveSessions) {
        const loaded = loadedBySession.get(s.meta.id);
        if (!loaded) continue;
        await yieldIfNeeded();
        acc.addLiveSession(loaded.meta.id, loaded.meta, loaded.rows, loaded.unreported);
      }

      for (const e of this.host.usageRollbackLedger.entries()) {
        const liveMeta = this.host.sessions.get(e.sessionId)?.meta;
        if (!hasCandidateRows(e.engine, e.rows, liveMeta, true)) continue;
        await yieldIfNeeded();
        const repaired = await this.repairLedgerRowsAsync(e.sessionId, e.engine, e.rows, coldMemo);
        acc.addRollbackOrCheckpointRows(e.sessionId, e.engine, repaired, {
          liveProfileId: liveMeta?.customAcpEngineId,
          suppressQuestions: liveMeta?.derivedKind === 'xagent',
        });
      }
      for (const e of this.host.usageLedger.entries()) {
        if (this.host.sessions.has(e.sessionId)) continue;
        if (!hasCandidateRows(e.engine, e.rows, undefined, false)) continue;
        await yieldIfNeeded();
        const repaired = await this.repairLedgerRowsAsync(e.sessionId, e.engine, e.rows, coldMemo);
        acc.addDeletedLedgerRows(e.sessionId, e.engine, repaired);
      }
      for (const e of this.host.directUsage.entries()) {
        acc.addDirectRows(e.sessionId, e.engine, e.rows);
      }
      for (const e of this.host.usageCheckpointLedger.entries()) {
        const liveMeta = this.host.sessions.get(e.sessionId)?.meta;
        if (!hasCandidateRows(e.engine, e.rows, liveMeta, true)) continue;
        await yieldIfNeeded();
        const repaired = await this.repairLedgerRowsAsync(e.sessionId, e.engine, e.rows, coldMemo);
        const authRows = await this.authoritativeRowsForAsync(
          e.sessionId,
          loadedBySession.get(e.sessionId)?.rows,
          coldMemo,
        );
        const ckRows = dropPhantomCheckpointRows(repaired, authRows);
        acc.addRollbackOrCheckpointRows(e.sessionId, e.engine, ckRows, {
          liveProfileId: liveMeta?.customAcpEngineId,
          suppressQuestions: liveMeta?.derivedKind === 'xagent',
        });
      }

      return acc.finalize();
    });
    this.usageStatsInFlight.set(inflightKey, p);
    const cleanup = (): void => {
      if (this.usageStatsInFlight.get(inflightKey) === p) {
        this.usageStatsInFlight.delete(inflightKey);
      }
    };
    void p.then(cleanup, cleanup);
    return p;
  }
}
