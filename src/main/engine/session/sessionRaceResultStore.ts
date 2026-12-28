/**
 * sessionRaceResultStore — 宿主对话内赛马结果卡的持久化读写、被动落卡、对账与加载期自愈单一模块。
 *
 * 纪律（v12）：
 *  - 一等公民 `kind: 'race_result'`（确定性 id = `race_result:${raceId}`，`turnId: -1`）与历史
 *    `kind: 'user' + raceResult`（随机 UUID）全部走 `isRaceResultMessage` + `findHostRaceResultCard`；
 *  - `mergeRaceResultCard` 只覆盖非 `undefined` 键，防止可选 `finalPlan` / `auditSummary` 被展开抹空；
 *  - `raceDeliveryFromAuthority` 统一调 `buildRaceResultDeliveryFromGroup`，端到端保留 `deliveryKind` / `auditStatus` / `auditSummary`；
 *  - 全部 4 模式新建被动卡统一初始化 `handoff: { status: 'pending', ... }`，供 Tier 1 + Tier 2 无缝接力；
 *  - 落盘 + `flush` + `snapshot({ awaitFresh: true })` 成功后再通知 `onPersisted` 盖回执，并触发远端 `invalidate`。
 */

import {
  isRaceResultMessage,
  type RaceResultHandoffState,
  type RaceResultPayload,
  type UnifiedMessage,
} from '@shared/types';
import { IPC, type SessionRaceResultPatchRequest } from '@shared/ipc';
import { raceOutcome, type RaceGroup, type RaceOutcome } from '@shared/race';
import {
  buildRaceResultDeliveryFromGroup,
  buildRaceResultReport,
  rewriteRaceResultReportDelivery,
  type RaceResultReportInput,
  type RaceResultReportLang,
} from '@shared/raceResultReport';
import { log } from '../../log/logger';
import type { MessageStore } from '../messageStore';
import type { RenderTarget } from './sessionTypes';

export type HostRaceResultMessage = Extract<UnifiedMessage, { kind: 'user' | 'race_result' }> & {
  raceResult: RaceResultPayload;
};

export interface RaceResultStoreHost {
  readonly messageStore: Pick<MessageStore, 'get' | 'append' | 'patch' | 'remove' | 'flush' | 'snapshot'>;
  getTarget(): RenderTarget | null;
  /** 推送被动落卡事件（镜像 `session.noteAppended`）或远端刷新。 */
  emitNoteAppended?(sessionId: string, note: UnifiedMessage): void;
  notifyRemoteInvalidate?(sessionId: string): void;
  now?: () => number;
}

/** 确定性一等公民赛马结果卡消息 ID。 */
export function passiveRaceResultMessageId(raceId: string): string {
  return `race_result:${raceId}`;
}

/** 唯一查找函数：同时匹配历史随机 UUID `kind: 'user' + raceResult` 卡与新 `kind: 'race_result'` 卡。 */
export function findHostRaceResultCards(
  messages: readonly UnifiedMessage[],
  raceId: string,
): Array<{ m: HostRaceResultMessage; index: number }> {
  const out: Array<{ m: HostRaceResultMessage; index: number }> = [];
  for (let index = 0; index < messages.length; index++) {
    const m = messages[index]!;
    if (isRaceResultMessage(m) && m.raceResult.raceId === raceId) {
      out.push({ m: m as HostRaceResultMessage, index });
    }
  }
  return out;
}

/** 查找宿主消息流中某 `raceId` 的权威结果卡（多条历史重复时取最后一条）。 */
export function findHostRaceResultCard(
  messages: readonly UnifiedMessage[],
  raceId: string,
): HostRaceResultMessage | undefined {
  const cards = findHostRaceResultCards(messages, raceId);
  return cards.length > 0 ? cards[cards.length - 1]!.m : undefined;
}

/** 仅覆盖非 `undefined` 键合并赛马结果负载（防止可选 `finalPlan` / `auditSummary` 被抹空）。 */
export function mergeRaceResultCard(
  prev: RaceResultPayload,
  delivery: Partial<Omit<RaceResultPayload, 'raceId' | 'prompt'>> & { prompt?: string },
): RaceResultPayload {
  const next: RaceResultPayload = { ...prev };
  if (delivery.prompt !== undefined) next.prompt = delivery.prompt;
  if (delivery.promptDerived !== undefined) next.promptDerived = delivery.promptDerived;
  if (delivery.finalPlan !== undefined) next.finalPlan = delivery.finalPlan;
  if (delivery.version !== undefined) next.version = delivery.version;
  if (delivery.delivered !== undefined) next.delivered = delivery.delivered;
  if (delivery.overridden !== undefined) next.overridden = delivery.overridden;
  if (delivery.auditPassed !== undefined) next.auditPassed = delivery.auditPassed;
  if (delivery.repairRound !== undefined) next.repairRound = delivery.repairRound;
  if (delivery.deliveryKind !== undefined) next.deliveryKind = delivery.deliveryKind;
  if (delivery.auditStatus !== undefined) next.auditStatus = delivery.auditStatus;
  if (delivery.auditSummary !== undefined) next.auditSummary = delivery.auditSummary;
  if (delivery.reopened) next.reopened = true;
  else if (delivery.reopened === false) delete next.reopened;
  return next;
}

/** 卡片现有交付字段是否已与目标一致（去重、改写与加载期自愈共用）。 */
export function sameDelivery(
  m: UnifiedMessage,
  d: Omit<RaceResultPayload, 'raceId' | 'prompt'>,
): boolean {
  if (!isRaceResultMessage(m)) return false;
  const r = m.raceResult;
  return (
    !!r.delivered === d.delivered &&
    !!r.overridden === !!d.overridden &&
    !!r.reopened === !!d.reopened &&
    !!r.auditPassed === d.auditPassed &&
    !!r.promptDerived === !!d.promptDerived &&
    r.repairRound === d.repairRound &&
    r.version === d.version &&
    r.deliveryKind === d.deliveryKind &&
    r.auditStatus === d.auditStatus &&
    (r.auditSummary ?? undefined) === (d.auditSummary ?? undefined)
  );
}

/** 从权威 `RaceGroup` 派生完整交付负载（统一委托 `buildRaceResultDeliveryFromGroup`）。 */
export function raceDeliveryFromAuthority(
  g: RaceGroup,
  outcome: RaceOutcome,
  fallback?: Partial<Omit<RaceResultPayload, 'raceId' | 'prompt'>>,
): Omit<RaceResultPayload, 'raceId' | 'prompt'> {
  const delivered = outcome === 'delivered' || outcome === 'overridden';
  const overridden = outcome === 'overridden';
  return buildRaceResultDeliveryFromGroup(g, {
    delivered,
    overridden,
    reopened: false,
    fallback,
  });
}

export function healRaceResultCards(
  messages: UnifiedMessage[],
  raceById: (raceId: string) => RaceGroup | undefined,
): UnifiedMessage[] {
  const byRace = new Map<string, number[]>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (!isRaceResultMessage(m)) continue;
    const raceId = m.raceResult.raceId;
    if (!raceId) continue;
    const arr = byRace.get(raceId);
    if (arr) arr.push(i);
    else byRace.set(raceId, [i]);
  }
  if (byRace.size === 0) return messages;

  const drop = new Set<number>();
  const replace = new Map<number, UnifiedMessage>();
  for (const [raceId, idxs] of byRace) {
    const g = raceById(raceId);
    if (!g) continue;
    const outcome = raceOutcome(g);
    if (!outcome) continue;
    const lastIdx = idxs[idxs.length - 1]!;
    const last = messages[lastIdx]! as HostRaceResultMessage;
    const target = raceDeliveryFromAuthority(g, outcome, {
      auditPassed: last.raceResult.auditPassed,
      repairRound: last.raceResult.repairRound,
      version: last.raceResult.version,
      finalPlan: last.raceResult.finalPlan,
      auditSummary: last.raceResult.auditSummary,
    });
    const consistent = idxs.filter((i) => sameDelivery(messages[i]!, target));
    const keep = consistent.length > 0 ? consistent[consistent.length - 1]! : lastIdx;
    for (const i of idxs) if (i !== keep) drop.add(i);
    const card = messages[keep]! as HostRaceResultMessage;
    const text = rewriteRaceResultReportDelivery(card.text, { prompt: '', ...target });
    if (!sameDelivery(card, target) || text !== card.text) {
      const nextRaceResult = mergeRaceResultCard(card.raceResult, { ...target, reopened: false });
      replace.set(keep, { ...card, raceResult: nextRaceResult, text });
    }
  }
  if (drop.size === 0 && replace.size === 0) return messages;
  const out: UnifiedMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (drop.has(i)) continue;
    out.push(replace.get(i) ?? messages[i]!);
  }
  return out;
}

function nextHandoffOnDeliveryPatch(
  prev: RaceResultHandoffState | undefined,
  delivery: Omit<RaceResultPayload, 'raceId' | 'prompt'>,
  raceId: string,
): RaceResultHandoffState {
  const base: RaceResultHandoffState = prev ?? {
    handoffId: `handoff:${raceId}`,
    status: 'pending',
    revision: 0,
    lastConsumedRevision: 0,
  };
  const deltaReason: RaceResultHandoffState['deltaReason'] = delivery.reopened
    ? 'reopen'
    : delivery.overridden
      ? 'override'
      : base.revision === 0
        ? 'initial'
        : 'redeliver';
  return {
    ...base,
    status: 'pending',
    revision: base.revision + 1,
    deltaReason,
    // 若交付态翻案/重新交付，清掉旧 consumedInline 以允许下轮通知增量
    ...(base.consumedInline ? {} : {}),
  };
}

export async function patchRaceResultCardInStore(
  host: RaceResultStoreHost,
  req: SessionRaceResultPatchRequest,
): Promise<boolean> {
  const { sessionId, raceId, delivery } = req;
  const report: RaceResultReportInput = { prompt: '', ...delivery };
  const cards = findHostRaceResultCards(host.messageStore.get(sessionId), raceId);
  if (cards.length === 0) return false;
  const consistent = cards.filter((x) => sameDelivery(x.m, delivery));
  const keep = (consistent.length > 0 ? consistent[consistent.length - 1] : cards[cards.length - 1])!;
  const removedIds: string[] = [];
  for (const c of cards) {
    if (c.m.id === keep.m.id) continue;
    if (host.messageStore.remove(sessionId, c.m.id)) removedIds.push(c.m.id);
  }
  const prev = keep.m;
  const changed = !sameDelivery(prev, delivery);
  const mergedRaceResult = mergeRaceResultCard(prev.raceResult, {
    ...delivery,
    reopened: Boolean(delivery.reopened),
  });
  const nextText = rewriteRaceResultReportDelivery(prev.text, report, req.lang ?? 'zh');
  const next: HostRaceResultMessage =
    prev.kind === 'race_result'
      ? {
          ...prev,
          text: nextText,
          raceResult: mergedRaceResult,
          ...(changed ? { handoff: nextHandoffOnDeliveryPatch(prev.handoff, delivery, raceId) } : {}),
        }
      : {
          ...prev,
          text: nextText,
          raceResult: mergedRaceResult,
        };
  host.messageStore.patch(sessionId, prev.id, () => next);
  host.messageStore.flush(sessionId);
  await host.messageStore.snapshot(sessionId, { awaitFresh: true });
  const target = host.getTarget();
  if (target && !target.isDestroyed()) {
    try {
      target.send(IPC.sessionRaceResultPatched, { sessionId, message: next, removedIds });
    } catch {
      /* 渲染帧失效 */
    }
  }
  host.notifyRemoteInvalidate?.(sessionId);
  log.info('session', 'race result card patched', { sessionId, raceId, removed: removedIds.length });
  return true;
}

export interface AppendOrPatchPassiveRaceResultInput {
  sessionId: string;
  raceId: string;
  prompt: string;
  delivery: Omit<RaceResultPayload, 'raceId' | 'prompt'>;
  lang?: RaceResultReportLang;
}

/**
 * Tier 1 被动赛马结果卡落盘（唯一入口）：
 * - 命中已有老 `kind: 'user' + raceResult` 或新 `kind: 'race_result'` 卡 → 原位 patch（绝不为历史卡建第二张）；
 * - 未命中 → 新建一等公民 `kind: 'race_result'`（`id = 'race_result:' + raceId`, `turnId: -1`, `handoff.status: 'pending'`）
 *   并落盘 + 推送 `session.noteAppended` + 远端 invalidate。
 */
export async function appendOrPatchPassiveRaceResultCard(
  host: RaceResultStoreHost,
  req: AppendOrPatchPassiveRaceResultInput,
): Promise<{ created: boolean; message: HostRaceResultMessage }> {
  const { sessionId, raceId, prompt, delivery } = req;
  const lang: RaceResultReportLang = req.lang ?? 'zh';
  const existing = findHostRaceResultCards(host.messageStore.get(sessionId), raceId);
  if (existing.length > 0) {
    await patchRaceResultCardInStore(host, { sessionId, raceId, delivery, lang });
    const updated = findHostRaceResultCard(host.messageStore.get(sessionId), raceId) ?? existing[existing.length - 1]!.m;
    return { created: false, message: updated };
  }
  const now = host.now?.() ?? Date.now();
  const payload: RaceResultPayload = {
    raceId,
    prompt,
    ...delivery,
  };
  const text = buildRaceResultReport({ prompt, ...delivery }, lang);
  const note: Extract<UnifiedMessage, { kind: 'race_result' }> = {
    kind: 'race_result',
    id: passiveRaceResultMessageId(raceId),
    turnId: -1,
    text,
    createdAt: now,
    raceResult: payload,
    handoff: {
      handoffId: `handoff:${raceId}`,
      status: 'pending',
      revision: 1,
      lastConsumedRevision: 0,
      deltaReason: 'initial',
    },
  };
  host.messageStore.append(sessionId, note);
  host.messageStore.flush(sessionId);
  await host.messageStore.snapshot(sessionId, { awaitFresh: true });
  host.emitNoteAppended?.(sessionId, note);
  host.notifyRemoteInvalidate?.(sessionId);
  log.info('session', 'passive race result card appended', {
    sessionId,
    raceId,
    deliveryKind: delivery.deliveryKind,
    auditStatus: delivery.auditStatus,
    delivered: delivery.delivered,
  });
  return { created: true, message: note };
}

/** 原位更新 `kind: 'race_result'` 卡的内部 `handoff` 状态（Tier 2 结算、Exit ① 受理盖章、undo 翻回 pending 共用）。 */
export async function patchRaceResultCardHandoffInStore(
  host: RaceResultStoreHost,
  sessionId: string,
  raceId: string,
  updater: (prev: RaceResultHandoffState | undefined) => RaceResultHandoffState | undefined,
): Promise<boolean> {
  const card = findHostRaceResultCard(host.messageStore.get(sessionId), raceId);
  if (!card || card.kind !== 'race_result') return false;
  const nextHandoff = updater(card.handoff);
  const next: Extract<UnifiedMessage, { kind: 'race_result' }> = {
    ...card,
    ...(nextHandoff ? { handoff: nextHandoff } : {}),
  };
  if (!nextHandoff) delete next.handoff;
  host.messageStore.patch(sessionId, card.id, () => next);
  host.messageStore.flush(sessionId);
  await host.messageStore.snapshot(sessionId, { awaitFresh: true });
  const target = host.getTarget();
  if (target && !target.isDestroyed()) {
    try {
      target.send(IPC.sessionRaceResultPatched, { sessionId, message: next, removedIds: [] });
    } catch {
      /* 渲染帧失效 */
    }
  }
  host.notifyRemoteInvalidate?.(sessionId);
  return true;
}

/**
 * `undoToMessage` 截断后复检留存的 `kind: 'race_result'` 卡：
 * 凡 `handoff.consumedByMessageId` 落在被回退的 `removedIds` 集合内者，
 * 精准翻回 `status: 'pending'`（清空 `consumedInline`/`consumedByKey`/`consumedByMessageId`，归零 `lastConsumedRevision`），
 * 使后续新回合重新经 Tier 2 顺风车带入（且避免 `serializeHandoverHistory` 误把未消费卡写入 seed）。
 */
export function resetRaceResultHandoffsAfterUndo(
  kept: readonly UnifiedMessage[],
  removedIds: ReadonlySet<string>,
): { messages: UnifiedMessage[]; resetCards: Extract<UnifiedMessage, { kind: 'race_result' }>[] } {
  const resetCards: Extract<UnifiedMessage, { kind: 'race_result' }>[] = [];
  if (removedIds.size === 0) return { messages: [...kept], resetCards };
  const messages = kept.map((m) => {
    if (m.kind !== 'race_result' || !m.handoff?.consumedByMessageId) return m;
    if (!removedIds.has(m.handoff.consumedByMessageId)) return m;
    const next: Extract<UnifiedMessage, { kind: 'race_result' }> = {
      ...m,
      handoff: {
        handoffId: m.handoff.handoffId,
        status: 'pending',
        revision: m.handoff.revision,
        lastConsumedRevision: 0,
        deltaReason: 'undo-reset',
      },
    };
    resetCards.push(next);
    return next;
  });
  return { messages, resetCards };
}
