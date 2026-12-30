/**
 * sessionUsageShared — 同步与异步用量计价/统计的共享纯核心（契约 202 单一真源）。
 *
 * 收拢：
 *  1. `computeOwnUsageCostFromInputs` / `cloneOwnUsageCostResult` / `emptySessionUsageCost`
 *  2. `mayUseClaudeAlias`（完整校验 `usesClaudeModelLabels(engine/r.engine/rollback.engine)`）与 `claudeAliasFingerprint`
 *  3. `sameUsageRow` / `sameSessionLedgerEntries`
 *  4. `createUsageStatsAccumulator`（同步 `usageStats` 与异步 `usageStatsAsync` 共用分桶/去重/汇总内核）
 */

import { usesClaudeModelLabels } from '@shared/claudeModelLabels';
import { isCustomAcpEngine } from '@shared/engines';
import type {
  EngineId,
  EngineUsageRow,
  ModelUsageRow,
  PricingEntry,
  SessionUsageCost,
  UsageBucket,
  UsageStatsQuery,
  UsageStatsResult,
} from '@shared/types';

import {
  computePricedRowSegments,
  computeRowSegments,
  normalizeUsageModelKey,
  type PricedRowSegment,
  type UsageRowSegment,
} from '../../usage/effectiveUsageCore';
import { UsageGroupBuckets } from '../../usage/usageGrouping';
import {
  usageRowFpVariants,
  type LedgerEngineId,
  type UsageLedgerEntry,
  type UsageRow,
} from '../../usage/usageLedger';
import { readClaudeAliasModelMap, resolveClaudeActualModelId } from '../engineHostBridges';

export interface UnreportedTurnMarker {
  id?: string;
  ts: number;
  turnId?: number;
  engine?: LedgerEngineId;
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

export function emptySessionUsageCost(): SessionUsageCost {
  return {
    costUsd: 0,
    costPartial: false,
    byModel: [],
    ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0, rateMs: 0, rateOutput: 0, wallMs: 0 },
    race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
  };
}

export function cloneOwnUsageCostResult(res: OwnUsageCostResult): OwnUsageCostResult {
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
  const out = emptySessionUsageCost();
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

/** 判定当前会话/用量行/回退台账是否可能受 Claude 别名映射刷新影响（唯一真源）。 */
export function mayUseClaudeAlias(
  engine: EngineId,
  liveRows: readonly UsageRow[],
  rollbacks: readonly Readonly<UsageLedgerEntry>[],
): boolean {
  if (usesClaudeModelLabels(engine)) return true;
  const checkRows = (rows: readonly UsageRow[]): boolean =>
    rows.some(
      (r) =>
        usesClaudeModelLabels(r.engine) ||
        CLAUDE_ALIAS_SET.has(r.model) ||
        (r.display !== undefined && CLAUDE_ALIAS_SET.has(r.display)) ||
        (r.byModel?.some((s) => CLAUDE_ALIAS_SET.has(s.model)) ?? false),
    );
  return (
    checkRows(liveRows) ||
    rollbacks.some((rollback) => usesClaudeModelLabels(rollback.engine) || checkRows(rollback.rows))
  );
}

export function claudeAliasFingerprint(): string {
  const map = readClaudeAliasModelMap();
  return Object.keys(map)
    .sort()
    .map((k) => `${k}=${map[k]!.actualId}:${map[k]!.label ?? ''}`)
    .join('\0');
}

export function sameUsageRow(a: UsageRow, b: UsageRow): boolean {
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

function sameSessionLedgerEntry(
  a: Readonly<UsageLedgerEntry> | undefined,
  b: Readonly<UsageLedgerEntry> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.engine !== b.engine || a.rows.length !== b.rows.length) return false;
  for (let i = 0; i < a.rows.length; i += 1) {
    if (!sameUsageRow(a.rows[i]!, b.rows[i]!)) return false;
  }
  return true;
}

export function sameSessionLedgerEntries(
  a: readonly Readonly<UsageLedgerEntry>[],
  b: readonly Readonly<UsageLedgerEntry>[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sameSessionLedgerEntry(a[i], b[i])) return false;
  }
  return true;
}

export interface UsageStatsAccumulator {
  readonly startTs: number;
  readonly endTs: number;
  addLiveSession(
    sessionId: string,
    meta: { engine: EngineId; customAcpEngineId?: string },
    rows: readonly UsageRow[],
    unreported?: readonly UnreportedTurnMarker[],
  ): void;
  addRollbackOrCheckpointRows(
    sessionId: string,
    ledgerEngine: LedgerEngineId,
    rows: readonly UsageRow[],
    opts: { liveProfileId?: string; suppressQuestions?: boolean },
  ): void;
  addDeletedLedgerRows(sessionId: string, ledgerEngine: LedgerEngineId, rows: readonly UsageRow[]): void;
  addDirectRows(sessionId: string, engine: LedgerEngineId, rows: readonly UsageRow[]): void;
  finalize(): UsageStatsResult;
}

/** 同步 `usageStats` 与异步 `usageStatsAsync` 共用的分桶/去重/汇总累加器（确保两条路径 100% 同源无分叉）。 */
export function createUsageStatsAccumulator(input: {
  query: UsageStatsQuery;
  cnyRate: number;
  usageGroupingEnabled: boolean;
  pricingTbl: readonly PricingEntry[];
}): UsageStatsAccumulator {
  const { query, cnyRate, usageGroupingEnabled, pricingTbl } = input;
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
  const bucketsForModel = new UsageGroupBuckets(usageGroupingEnabled);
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

  return {
    startTs,
    endTs,
    addLiveSession(sessionId, meta, rows, unreported) {
      for (const r of rows) {
        const rowEngine = r.engine || meta.engine;
        const rowProfileId =
          r.customAcpEngineId ?? (isCustomAcpEngine(rowEngine) ? meta.customAcpEngineId : undefined);
        if (!matchesFilter(rowEngine, rowProfileId)) continue;
        for (const k of usageRowFpVariants(r)) liveRowFp.add(k);
        for (const k of usageRowFpVariants(r)) seenContent.add(k);
        accumUnique(r, rowEngine, sessionId);
      }
      if (unreported?.length) {
        for (const u of unreported) {
          if (u.ts < startTs || u.ts > endTs) continue;
          const uEngine = u.engine || meta.engine;
          const uProfileId = isCustomAcpEngine(uEngine) ? meta.customAcpEngineId : undefined;
          if (!matchesFilter(uEngine, uProfileId)) continue;
          const key = `${sessionId}:${u.id ?? u.turnId ?? u.ts}`;
          if (seenUnreported.has(key)) continue;
          seenUnreported.add(key);
          unreportedTurnsCount += 1;
        }
      }
    },
    addRollbackOrCheckpointRows(sessionId, ledgerEngine, rows, opts) {
      for (const r of rows) {
        if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
        const rowEngine = r.engine || ledgerEngine;
        const rowProfileId = r.customAcpEngineId ?? (isCustomAcpEngine(rowEngine) ? opts.liveProfileId : undefined);
        if (!matchesFilter(rowEngine, rowProfileId)) continue;
        if (isDuplicate(r)) continue;
        accumUnique(
          opts.suppressQuestions ? { ...r, questions: 0, questionTs: undefined, questionId: undefined } : r,
          rowEngine,
          sessionId,
        );
        accumUnreported(r, rowEngine, sessionId, opts.liveProfileId);
      }
    },
    addDeletedLedgerRows(sessionId, ledgerEngine, rows) {
      for (const r of rows) {
        if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
        const rowEngine = r.engine || ledgerEngine;
        const rowProfileId = r.customAcpEngineId;
        if (!matchesFilter(rowEngine, rowProfileId)) continue;
        if (usageRowFpVariants(r).some((k) => liveRowFp.has(k)) || isDuplicate(r)) continue;
        accumUnique(r, rowEngine, sessionId);
        accumUnreported(r, rowEngine, sessionId);
      }
    },
    addDirectRows(sessionId, engine, rows) {
      if (query.engine || query.customAcpEngineId) return;
      for (const r of rows) {
        if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
        accumUnique(r, engine, sessionId);
      }
    },
    finalize(): UsageStatsResult {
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
    },
  };
}
