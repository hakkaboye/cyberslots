/**
 * sessionUsageCostAsync — 非驻留异步用量计价、单回合费用与全量统计聚合（Phase 1B）。
 *
 * 目标：
 *  1. 抽取与 `SessionUsageRuntimeCoordinator.ownUsageCost` 同源的纯核心 `computeOwnUsageCostFromInputs`，
 *     确保同步与异步两条路径口径严格一致、永不分叉；
 *  2. `ownUsageCostAsync` / `sessionUsageCostAsync` / `sessionTurnUsageCostsAsync` / `usageStatsAsync`
 *     对冷会话一律走 `readMessagesColdAsync` + `readMessagesStampAsync` + `usageRowsAsync`，
 *     零 `MessageStore.get()`、零 `readFileSync`、零 `statSync`、绝不将冷会话拉入常驻集；
 *  3. 全部派生缓存由类内 `BoundedLruCache` 承载（契约 P7），`usageStatsAsync` 按有界并发 + 8ms 时间片让出，
 *     防止大历史统计或跨端拉取卡死 Electron 主进程事件循环。
 */

import { stat } from 'node:fs/promises';

import { BoundedLruCache } from '@shared/boundedCache';
import { isCustomAcpEngine } from '@shared/engines';
import { perfNow } from '@shared/perfWindow';
import type { SessionPolicy } from '@shared/sessionPolicy';
import {
  type AppSettings,
  type EngineId,
  type EngineUsageRow,
  type ModelUsageRow,
  type PricingEntry,
  type SessionMeta,
  type SessionUsageCost,
  type TurnUsageCost,
  type TurnUsageCostRequest,
  type UnifiedMessage,
  type UsageBucket,
  type UsageStatsQuery,
  type UsageStatsResult,
} from '@shared/types';
import { isInheritedTurnEnd, summarizeMessages } from '@shared/usageSummary';
import type { RemoteTurnUsageCost } from '@shared/remote';
import type { DirectUsageRecorder } from '../../usage/directUsage';
import { rollupDerivedUsageCost, type DerivedUsageSnapshot } from '../../usage/derivedCostRollup';
import { collectEffectiveSessionRows } from '../../usage/effectiveUsageCore';
import { dropPhantomCheckpointRows, type AuthoritativeRow } from '../../usage/phantomCheckpointRows';
import { pricingTable } from '../../usage/pricing';
import { UsageGroupBuckets } from '../../usage/usageGrouping';
import {
  getLedgerEntriesForSession,
  usageRowFpVariants,
  type LedgerEngineId,
  type UsageLedger,
  type UsageLedgerEntry,
  type UsageRow,
} from '../../usage/usageLedger';
import { baselineSnapshots, cumulativeRowView, diffLedgerRows, readClaudeAliasModelMap } from '../engineHostBridges';
import type { MessageStore } from '../messageStore';
import type { LiveSession } from './sessionTypes';
import {
  priceRowSegments,
  type SessionUsageLedgerCoordinator,
  type UnreportedTurnMarker,
} from './sessionUsageLedgerCoordinator';

const ASYNC_USAGE_CACHE_MAX = 512;
const USAGE_STATS_CONCURRENCY = 6;
const USAGE_STATS_SLICE_BUDGET_MS = 8;
const CLAUDE_ALIAS_SET = new Set(['default', 'custom', 'sonnet', 'opus', 'haiku', 'fable']);

export interface OwnUsageCostResult {
  cost: SessionUsageCost;
  rows: { calls: number; input: number; output: number; cached: number };
  genMs: number;
  rateMs: number;
  rateOutput: number;
}

export interface MessageTimingSummary {
  genMs: number;
  rateMs: number;
  rateOutput: number;
}

/** 同步与异步共用的单会话成本纯核心：从生效 liveRows + ledgerRows + 消息耗时算出 `OwnUsageCostResult`。 */
export function computeOwnUsageCostFromInputs(input: {
  liveRows: readonly UsageRow[];
  ledgerRows: readonly UsageRow[];
  timingSummary: MessageTimingSummary;
  cnyRate: number;
  usageGroupingEnabled: boolean;
  pricingTbl: readonly PricingEntry[];
}): OwnUsageCostResult {
  const { liveRows, ledgerRows, timingSummary, cnyRate, usageGroupingEnabled, pricingTbl } = input;
  const out: SessionUsageCost = {
    costUsd: 0,
    costPartial: false,
    byModel: [],
    ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0, rateMs: 0, rateOutput: 0, wallMs: 0 },
    race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
  };
  const rows = { calls: 0, input: 0, output: 0, cached: 0 };
  const bucketsForModel = new UsageGroupBuckets(usageGroupingEnabled);
  const accumRow = (r: UsageRow): void => {
    for (const s of priceRowSegments(r, cnyRate, pricingTbl)) {
      out.costUsd += s.costUsd;
      if (s.input + s.output + s.cached > 0 && !s.pricing) out.costPartial = true;
      bucketsForModel.add(s);
    }
  };
  for (const r of liveRows) {
    rows.calls += r.calls;
    rows.input += r.input;
    rows.output += r.output;
    rows.cached += r.cached;
    accumRow(r);
  }
  for (const r0 of ledgerRows) {
    out.ledger.calls += r0.calls;
    out.ledger.input += r0.input;
    out.ledger.output += r0.output;
    out.ledger.cached += r0.cached;
    const rowGenMs = Math.max(0, r0.genMs ?? 0);
    out.ledger.genMs += rowGenMs;
    out.ledger.wallMs = (out.ledger.wallMs ?? 0) + Math.max(0, r0.wallMs ?? 0);
    const rowUntimed = Math.max(0, r0.untimedOutput ?? 0);
    const timedOut = rowGenMs > 0 ? Math.max(0, r0.output - rowUntimed) : 0;
    if (rowGenMs > 0 && timedOut > 0) {
      out.ledger.rateMs! += rowGenMs;
      out.ledger.rateOutput! += timedOut;
    }
    out.ledger.toolCalls += r0.toolCalls ?? 0;
    rows.calls += r0.calls;
    rows.input += r0.input;
    rows.output += r0.output;
    rows.cached += r0.cached;
    accumRow(r0);
  }
  for (const v of bucketsForModel.rows()) {
    out.byModel.push({
      model: v.model,
      costUsd: v.costUsd,
      input: v.inputTokens,
      output: v.outputTokens,
      cached: v.cachedTokens,
      ...(v.priced ? {} : { unpriced: true }),
      ...(v.costPartial ? { costPartial: true } : {}),
    });
  }
  out.byModel.sort((a, b) => (b.costUsd - a.costUsd) || (b.input + b.output - (a.input + a.output)));
  return {
    cost: out,
    rows,
    genMs: timingSummary.genMs + out.ledger.genMs,
    rateMs: timingSummary.rateMs + out.ledger.rateMs!,
    rateOutput: timingSummary.rateOutput + out.ledger.rateOutput!,
  };
}

function emptySessionUsageCost(): SessionUsageCost {
  return {
    costUsd: 0,
    costPartial: false,
    byModel: [],
    ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0, rateMs: 0, rateOutput: 0, wallMs: 0 },
    race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
  };
}

function cloneOwnUsageCostResult(res: OwnUsageCostResult): OwnUsageCostResult {
  return {
    cost: {
      costUsd: res.cost.costUsd,
      costPartial: res.cost.costPartial,
      byModel: res.cost.byModel.map((m) => ({ ...m })),
      ledger: { ...res.cost.ledger },
      race: { ...res.cost.race },
    },
    rows: { ...res.rows },
    genMs: res.genMs,
    rateMs: res.rateMs,
    rateOutput: res.rateOutput,
  };
}

function mayUseClaudeAlias(
  modelId: string,
  liveRows: readonly UsageRow[],
  rollbacks: readonly Readonly<UsageLedgerEntry>[],
): boolean {
  if (CLAUDE_ALIAS_SET.has(modelId)) return true;
  const checkRows = (rows: readonly UsageRow[]): boolean =>
    rows.some(
      (r) =>
        CLAUDE_ALIAS_SET.has(r.model) ||
        (r.display !== undefined && CLAUDE_ALIAS_SET.has(r.display)) ||
        (r.byModel?.some((s) => CLAUDE_ALIAS_SET.has(s.model)) ?? false),
    );
  return checkRows(liveRows) || rollbacks.some((rollback) => checkRows(rollback.rows));
}

function claudeAliasFingerprint(): string {
  const map = readClaudeAliasModelMap();
  return Object.keys(map)
    .sort()
    .map((k) => `${k}=${map[k]!.actualId}:${map[k]!.label ?? ''}`)
    .join('\0');
}

function sameUsageRow(a: UsageRow, b: UsageRow): boolean {
  if (a === b) return true;
  return (
    a.ts === b.ts &&
    a.turnId === b.turnId &&
    a.calls === b.calls &&
    a.input === b.input &&
    a.output === b.output &&
    a.cached === b.cached &&
    a.contextUsed === b.contextUsed &&
    a.model === b.model &&
    a.display === b.display &&
    a.engine === b.engine &&
    a.genMs === b.genMs &&
    a.untimedOutput === b.untimedOutput &&
    a.wallMs === b.wallMs &&
    a.toolCalls === b.toolCalls &&
    a.usageRepaired === b.usageRepaired &&
    (a.byModel?.length ?? 0) === (b.byModel?.length ?? 0) &&
    (a.byModel === b.byModel ||
      (a.byModel !== undefined &&
        b.byModel !== undefined &&
        a.byModel.every(
          (sa, i) =>
            sa.model === b.byModel![i]!.model &&
            sa.inputTokens === b.byModel![i]!.inputTokens &&
            sa.outputTokens === b.byModel![i]!.outputTokens &&
            sa.cachedInputTokens === b.byModel![i]!.cachedInputTokens &&
            sa.calls === b.byModel![i]!.calls,
        )))
  );
}

function sameSessionLedgerEntries(
  a: readonly Readonly<UsageLedgerEntry>[],
  b: readonly Readonly<UsageLedgerEntry>[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ea = a[i];
    const eb = b[i];
    if (ea === eb) continue;
    if (!ea || !eb || ea.engine !== eb.engine || ea.rows.length !== eb.rows.length) return false;
    for (let j = 0; j < ea.rows.length; j += 1) {
      if (!sameUsageRow(ea.rows[j]!, eb.rows[j]!)) return false;
    }
  }
  return true;
}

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

  clearAll(): void {
    this.timingCache.clear();
    this.ownCostCache.clear();
  }

  private async readColdTimingSummary(
    sessionId: string,
    createdAt: number | undefined,
    preStamp: string | undefined,
    prefetchedMessages?: readonly UnifiedMessage[],
  ): Promise<{ summary: MessageTimingSummary; ok: boolean; postStamp: string | undefined }> {
    if (preStamp) {
      const hit = this.timingCache.get(sessionId);
      if (hit && hit.stamp === preStamp && hit.createdAt === createdAt) {
        return { summary: hit.summary, ok: true, postStamp: hit.stamp };
      }
    }
    let summary: MessageTimingSummary = { genMs: 0, rateMs: 0, rateOutput: 0 };
    let ok = true;
    try {
      const msgs = prefetchedMessages ?? (await this.host.messageStore.readMessagesColdAsync(sessionId)).messages;
      const raw = summarizeMessages(msgs.filter((m) => !isInheritedTurnEnd(m, createdAt)));
      summary = { genMs: raw.genMs, rateMs: raw.rateMs, rateOutput: raw.rateOutput };
    } catch {
      ok = false;
      summary = { genMs: 0, rateMs: 0, rateOutput: 0 };
    }
    const postStamp = await this.host.messageStore.readMessagesStampAsync(sessionId);
    if (ok && postStamp && (!preStamp || postStamp === preStamp)) {
      this.timingCache.set(sessionId, { stamp: postStamp, createdAt, summary });
    }
    return { summary, ok, postStamp };
  }

  private async repairLedgerRowsAsync(
    sessionId: string,
    engine: LedgerEngineId,
    rows: readonly UsageRow[],
    prefetchedMessages?: readonly UnifiedMessage[],
  ): Promise<UsageRow[]> {
    if (
      !engine ||
      !this.host.tagsUsageRepairedOnWrite(engine) ||
      !rows.some((r) => r.byModel?.length && !r.usageRepaired)
    ) {
      return rows as UsageRow[];
    }
    try {
      const msgs = prefetchedMessages ?? (await this.host.messageStore.readMessagesColdAsync(sessionId)).messages;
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
    prefetchedMessages?: readonly UnifiedMessage[],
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
    try {
      let liveRows = prefetchedLiveRows;
      if (!liveRows) {
        const meta = this.host.sessions.get(sessionId)?.meta;
        liveRows = await this.host.usageLedgerCoordinator.usageRowsAsync(
          sessionId,
          meta?.modelId,
          meta?.engine,
          meta?.createdAt,
          meta?.derivedKind,
        );
      }
      for (const r of liveRows) push(r);
    } catch {
      /* ignore */
    }
    for (const ledger of [this.host.usageRollbackLedger, this.host.usageLedger]) {
      for (const e of getLedgerEntriesForSession(ledger, sessionId)) {
        const repaired = await this.repairLedgerRowsAsync(sessionId, e.engine, e.rows, prefetchedMessages);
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
    let rawLiveRows: UsageRow[];
    try {
      rawLiveRows = await this.host.usageLedgerCoordinator.usageRowsAsync(
        sessionId,
        meta.modelId,
        meta.engine,
        meta.createdAt,
        meta.derivedKind,
      );
    } catch {
      rawLiveRows = this.host.usageLedgerCoordinator.getUsageRowCache().get(sessionId)?.rows ?? [];
    }
    const sessionRollbackEntries = getLedgerEntriesForSession(this.host.usageRollbackLedger, sessionId);
    const sessionCheckpointEntries = getLedgerEntriesForSession(this.host.usageCheckpointLedger, sessionId);
    const hasCheckpoint = sessionCheckpointEntries.length > 0;
    const claudeAliasSig = mayUseClaudeAlias(meta.modelId, rawLiveRows, sessionRollbackEntries)
      ? claudeAliasFingerprint()
      : '';
    if (preStamp && !hasCheckpoint) {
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
    const needsTimingCold = !(preStamp && (() => {
      const tHit = this.timingCache.get(sessionId);
      return Boolean(tHit && tHit.stamp === preStamp && tHit.createdAt === meta.createdAt);
    })());
    const needsRepairCold = [...sessionRollbackEntries, ...sessionCheckpointEntries].some(
      (e) =>
        this.host.tagsUsageRepairedOnWrite(e.engine) &&
        e.rows.some((r) => r.byModel?.length && !r.usageRepaired),
    );
    let prefetchedMessages: readonly UnifiedMessage[] | undefined;
    if (needsTimingCold || needsRepairCold) {
      try {
        prefetchedMessages = (await this.host.messageStore.readMessagesColdAsync(sessionId)).messages;
      } catch {
        prefetchedMessages = undefined;
      }
    }

    // 预修复台账条目与权威行（全异步零 sync MessageStore.get）
    const repairedRollbacks = await Promise.all(
      sessionRollbackEntries.map(async (e) => ({
        ...e,
        rows: await this.repairLedgerRowsAsync(sessionId, e.engine, e.rows, prefetchedMessages),
      })),
    );
    const repairedCheckpoints = await Promise.all(
      sessionCheckpointEntries.map(async (e) => ({
        ...e,
        rows: await this.repairLedgerRowsAsync(sessionId, e.engine, e.rows, prefetchedMessages),
      })),
    );
    const authoritativeRows = hasCheckpoint
      ? await this.authoritativeRowsForAsync(sessionId, rawLiveRows, prefetchedMessages)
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
    const timing = await this.readColdTimingSummary(sessionId, meta.createdAt, preStamp, prefetchedMessages);

    const result = computeOwnUsageCostFromInputs({
      liveRows,
      ledgerRows,
      timingSummary: timing.summary,
      cnyRate,
      usageGroupingEnabled,
      pricingTbl,
    });

    if (timing.ok && preStamp && timing.postStamp === preStamp && !hasCheckpoint) {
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

  /** 手机端单回合预估费用异步入口：冷读 `readMessagesColdAsync` 定位目标 `turn_end`，零 `MessageStore.get()`。 */
  async sessionTurnUsageCostsAsync(
    sessionId: string,
    messageIds: ReadonlySet<string>,
  ): Promise<RemoteTurnUsageCost[]> {
    if (messageIds.size === 0) return [];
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
    return this.host.turnUsageCosts(sessionId, requests).map((c) => ({
      messageId: c.messageId,
      cost: c.cost,
      currency: c.currency,
    }));
  }

  private async diskLatestMtimeMsAsync(sessionId: string): Promise<number | undefined> {
    const base = this.host.messagesFile(sessionId);
    const jrn = base.replace(/\.json$/, '.journal.jsonl');
    const [sBase, sJrn] = await Promise.all([
      stat(base).catch(() => null),
      stat(jrn).catch(() => null),
    ]);
    if (!sBase && !sJrn) return undefined;
    return Math.max(sBase?.mtimeMs ?? 0, sJrn?.mtimeMs ?? 0);
  }

  /** 异步全量用量统计：冷会话一律走 async stat + `usageRowsAsync`，有界并发 + 8ms 时间片让出事件循环。 */
  async usageStatsAsync(query: UsageStatsQuery): Promise<UsageStatsResult> {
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
    const settings = this.host.settings.get();
    const cnyRate = settings.cnyRate;
    const pricingTbl = pricingTable();
    const bucketsForModel = new UsageGroupBuckets(settings.usageGrouping?.enabled === true);
    const byEngineMap = new Map<EngineId, EngineUsageRow>();
    const seenRows = new Set<string>();
    const liveRowFp = new Set<string>();
    const seenContent = new Set<string>();
    const isDuplicate = (r: {
      ts: number;
      turnId?: number;
      input: number;
      output: number;
      cached: number;
    }): boolean => {
      const keys = usageRowFpVariants(r);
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
      for (const s of priceRowSegments(r, cnyRate, pricingTbl)) {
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
        if (startTs > 0) {
          const cached = rowCache.get(sid);
          let mtimeMs =
            cached && this.host.messageStore.isResident(sid) && this.host.usageLedgerCoordinator.usageRowCacheFresh(sid, cached)
              ? cached.mtimeMs
              : undefined;
          if (mtimeMs === undefined) mtimeMs = this.host.messageStore.mutatedAtOfIfResident(sid);
          if (mtimeMs === undefined) {
            const fullStamp = await this.host.messageStore.readMessagesStampAsync(sid);
            if (
              cached &&
              fullStamp !== undefined &&
              ((cached.coldStamp !== undefined && cached.coldStamp === fullStamp) ||
                (!fullStamp.includes('|') && cached.diskStamp !== undefined && cached.diskStamp === fullStamp))
            ) {
              mtimeMs = cached.mtimeMs;
            }
          }
          if (mtimeMs === undefined) {
            mtimeMs = await this.diskLatestMtimeMsAsync(sid);
            if (mtimeMs === undefined) continue;
          }
          if (mtimeMs < startTs) continue;
        }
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

    // 按原始 sessions 迭代顺序归并，确保去重顺序与同步 usageStats 完全一致
    for (const s of liveSessions) {
      const loaded = loadedBySession.get(s.meta.id);
      if (!loaded) continue;
      await yieldIfNeeded();
      for (const r of loaded.rows) {
        const rowEngine = r.engine || loaded.meta.engine;
        const rowProfileId =
          r.customAcpEngineId ?? (isCustomAcpEngine(rowEngine) ? loaded.meta.customAcpEngineId : undefined);
        if (!matchesFilter(rowEngine, rowProfileId)) continue;
        for (const k of usageRowFpVariants(r)) liveRowFp.add(k);
        for (const k of usageRowFpVariants(r)) seenContent.add(k);
        accumUnique(r, rowEngine, loaded.meta.id);
      }
      if (loaded.unreported?.length) {
        for (const u of loaded.unreported) {
          if (u.ts < startTs || u.ts > endTs) continue;
          const uEngine = u.engine || loaded.meta.engine;
          const uProfileId = isCustomAcpEngine(uEngine) ? loaded.meta.customAcpEngineId : undefined;
          if (!matchesFilter(uEngine, uProfileId)) continue;
          const key = `${loaded.meta.id}:${u.id ?? u.turnId ?? u.ts}`;
          if (seenUnreported.has(key)) continue;
          seenUnreported.add(key);
          unreportedTurnsCount += 1;
        }
      }
    }

    for (const e of this.host.usageRollbackLedger.entries()) {
      await yieldIfNeeded();
      const liveMeta = this.host.sessions.get(e.sessionId)?.meta;
      const liveProfileId = liveMeta?.customAcpEngineId;
      const suppressQ = liveMeta?.derivedKind === 'xagent';
      const repaired = await this.repairLedgerRowsAsync(e.sessionId, e.engine, e.rows);
      for (const r of repaired) {
        if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
        const rowEngine = r.engine || e.engine;
        const rowProfileId = r.customAcpEngineId ?? (isCustomAcpEngine(rowEngine) ? liveProfileId : undefined);
        if (!matchesFilter(rowEngine, rowProfileId)) continue;
        if (isDuplicate(r)) continue;
        accumUnique(
          suppressQ ? { ...r, questions: 0, questionTs: undefined, questionId: undefined } : r,
          rowEngine,
          e.sessionId,
        );
        accumUnreported(r, rowEngine, e.sessionId, liveProfileId);
      }
    }
    for (const e of this.host.usageLedger.entries()) {
      if (this.host.sessions.has(e.sessionId)) continue;
      await yieldIfNeeded();
      const repaired = await this.repairLedgerRowsAsync(e.sessionId, e.engine, e.rows);
      for (const r of repaired) {
        if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
        const rowEngine = r.engine || e.engine;
        const rowProfileId = r.customAcpEngineId;
        if (!matchesFilter(rowEngine, rowProfileId)) continue;
        if (usageRowFpVariants(r).some((k) => liveRowFp.has(k)) || isDuplicate(r)) continue;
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
      await yieldIfNeeded();
      const liveMeta = this.host.sessions.get(e.sessionId)?.meta;
      const liveProfileId = liveMeta?.customAcpEngineId;
      const suppressQ = liveMeta?.derivedKind === 'xagent';
      const [repaired, authRows] = await Promise.all([
        this.repairLedgerRowsAsync(e.sessionId, e.engine, e.rows),
        this.authoritativeRowsForAsync(e.sessionId, loadedBySession.get(e.sessionId)?.rows),
      ]);
      const ckRows = dropPhantomCheckpointRows(repaired, authRows);
      for (const r of ckRows) {
        if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
        const rowEngine = r.engine || e.engine;
        const rowProfileId = r.customAcpEngineId ?? (isCustomAcpEngine(rowEngine) ? liveProfileId : undefined);
        if (!matchesFilter(rowEngine, rowProfileId)) continue;
        if (isDuplicate(r)) continue;
        accumUnique(
          suppressQ ? { ...r, questions: 0, questionTs: undefined, questionId: undefined } : r,
          rowEngine,
          e.sessionId,
        );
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
