import { log } from '../../log/logger';
import type { LedgerEngineId, UsageRow } from '../../usage/usageLedger';
import { asTelemetryReadable, type InFlightUsageSnapshot } from '../EngineAdapter';
import {
  buildCheckpointSig,
  sameCheckpointSig,
  type InFlightCheckpointSig,
  type InFlightTurnSlot,
  type InFlightTurnStore,
} from './inFlightTurnTracker';
import type { LiveSession } from './sessionTypes';
import { normalizeModelName } from './sessionUsageLedgerCoordinator';

export interface RecentCheckpointQuintuple {
  turnId: number;
  quintuple: string;
}

export interface CollectedCheckpointRow {
  readonly sessionId: string;
  readonly engine: LedgerEngineId;
  readonly row: UsageRow;
  readonly slot?: InFlightTurnSlot;
  readonly prevSig?: InFlightCheckpointSig;
  readonly nextSig?: InFlightCheckpointSig;
}

export function hasNonZeroInFlightSnap(
  snap: InFlightUsageSnapshot | null | undefined,
): snap is InFlightUsageSnapshot {
  return (
    snap != null &&
    (snap.inputTokens + snap.outputTokens + snap.cachedInputTokens > 0 ||
      (snap.mainGenMs ?? 0) + (snap.subagentGenMs ?? 0) > 0)
  );
}

/** 检测同会话不同回合出现完全相同五元组（幻影检查点预警），保留最近 8 条记录。 */
export function recordCheckpointQuintuple(
  recentBySession: Map<string, RecentCheckpointQuintuple[]>,
  sessionId: string,
  engine: LedgerEngineId,
  row: UsageRow,
): void {
  const tokens = row.input + row.output + row.cached;
  if (tokens <= 0 || row.turnId === undefined) return;
  const quintuple = `${engine}|${normalizeModelName(row.model)}|${row.input}|${row.output}|${row.cached}`;
  const list = recentBySession.get(sessionId) ?? [];
  const prior = list.find((it) => it.turnId !== row.turnId && it.quintuple === quintuple);
  if (prior) {
    log.warn('usage', 'checkpoint.phantom_suspect', {
      sessionId,
      turnId: row.turnId,
      matchedTurnId: prior.turnId,
      engine,
      model: row.model,
      input: row.input,
      output: row.output,
      cached: row.cached,
      ...(row.checkpointSource ? { checkpointSource: row.checkpointSource } : {}),
    });
  }
  const nextList = list.filter((it) => it.turnId !== row.turnId);
  nextList.push({ turnId: row.turnId, quintuple });
  if (nextList.length > 8) nextList.shift();
  recentBySession.set(sessionId, nextList);
}

/** 在批量写盘派发前提交乐观去重游标（严禁在采集循环中途提前修改，防后续项抛错丢状态）。 */
export function markCollectedCheckpointDispatched(items: readonly CollectedCheckpointRow[]): void {
  for (const item of items) {
    if (item.slot && item.nextSig) item.slot.lastWritten = item.nextSig;
  }
}

/** 写盘失败时按引用身份回滚本次派发的去重游标，避免覆盖后续更新且保证下轮 sweep 自动重试。 */
export function rollbackCollectedCheckpointDispatched(items: readonly CollectedCheckpointRow[]): void {
  for (const item of items) {
    if (item.slot && item.nextSig && item.slot.lastWritten === item.nextSig) {
      item.slot.lastWritten = item.prevSig;
    }
  }
}

/** 采集全部在途回合的可落盘检查点行（供周期 sweep 与退出冲账批量落盘共用）。 */
export function collectInFlightCheckpointBatch(args: {
  sessions: ReadonlyMap<string, LiveSession>;
  inFlightTurn: InFlightTurnStore;
  dedupeByLastWritten: boolean;
  buildRow: (inflight: InFlightTurnSlot, snap: InFlightUsageSnapshot) => UsageRow;
}): CollectedCheckpointRow[] {
  const collected: CollectedCheckpointRow[] = [];
  for (const [sessionId, inflight] of args.inFlightTurn) {
    const s = args.sessions.get(sessionId);
    const activeEpoch = s?.adapterEpoch ?? 0;
    if (inflight.adapterEpoch !== undefined && inflight.adapterEpoch < activeEpoch) continue;
    try {
      const snap = asTelemetryReadable(s?.adapter)?.snapshotInFlightUsage?.(inflight.rawTurnId);
      if (!hasNonZeroInFlightSnap(snap)) continue;
      if (args.dedupeByLastWritten) {
        const nextSig = buildCheckpointSig(snap);
        if (sameCheckpointSig(inflight.lastWritten, nextSig)) continue;
        const row = args.buildRow(inflight, snap);
        collected.push({
          sessionId,
          engine: inflight.engine,
          row,
          slot: inflight,
          prevSig: inflight.lastWritten,
          nextSig,
        });
        continue;
      }
      const row = args.buildRow(inflight, snap);
      collected.push({ sessionId, engine: inflight.engine, row });
    } catch (err) {
      log.warn('usage', 'in-flight usage snapshot failed', { sessionId, turnId: inflight.turnId }, err);
    }
  }
  return collected;
}
