/**
 * sessionRaceHandoffHelper — Tier 2 赛马被动结果卡顺风车注入与回合终态结算（D3 纯会话内核，零 `src/main/race/**` 导入）。
 *
 * 纪律（v12）：
 *  1. 严格白名单 fail-closed：仅 `raceHandoffEligible === true` 且非斜杠命令（`!(displayText ?? text).trimStart().startsWith('/')`）
 *     才扫描并注入 `pending` 的 `kind: 'race_result'` 卡；
 *  2. 注入前必须先冲刷 `pendingRaceDoneMsgs`（确保回合边界暂存卡已落盘可见）；
 *  3. 跳过已被本次 `selections` 显式引用 `race_artifact(finalPlan)` 的同 `raceId` 卡（Exit ② 防双注）；
 *  4. 跳过尚未消费过且处于 `reopened` 态的卡（等续修完结后统一消费）；
 *  5. 支持增量 delta：曾消费过（`lastConsumedRevision > 0`）且修订号推进时仅注入紧凑状态更新；
 *  6. 跨槽恢复（AntigravityRecovery）：将 `raceHandoffRefs` 快照进 `AntigravityRecoveryReplayExtras`，
 *     恢复重放时不再二次前置 `dispatchContext`，只重挂 `raceHandoffTurnSettlement` 等终态结算；
 *  7. 结算：仅干净无错非中止非 userStopped 的 `turn.ended` 才标 `consumed`（若回合期间 revision 又推进则保持 `pending`
 *     只前推 `lastConsumedRevision`）；任何失败/中止/取消只清在途台账、卡片保持 `pending`。
 */

import { ensureRaceHandoverNotePrefix } from '@shared/raceHandoverProjection';
import { raceResultDeliveryLine } from '@shared/raceResultReport';
import { isRaceArtifactSelection } from '@shared/selectionChips';
import type {
  ChatSelection,
  EngineStreamEvent,
  RaceResultHandoffState,
  RaceResultPayload,
  UnifiedMessage,
  WebDebugCard,
} from '@shared/types';
import type { SessionLinkDraftItem, SessionLinkPromptMeta } from '@shared/sessionLink';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';
import { mainLang } from '../../i18n';
import { log } from '../../log/logger';
import type { RaceHandoffTurnSettlementEntry } from './sessionManagerState';

export interface RaceHandoffRef {
  raceId: string;
  handoffId: string;
  revision: number;
}

export interface PromptUserMsgExtrasLike {
  selections?: ChatSelection[];
  webDebugCard?: WebDebugCard;
  raceResult?: RaceResultPayload;
  displayText?: string;
  xagentDispatch?: XAgentDispatchSpec;
  sessionLinks?: SessionLinkDraftItem[];
  sessionLink?: SessionLinkPromptMeta;
  dispatchContext?: string;
  bypassRaceHostLockKey?: string;
  raceHandoffEligible?: boolean;
  handoffLeaseToken?: string;
  raceHandoffRefs?: RaceHandoffRef[];
  /** 内部派发身份标记（仅用于恢复器区分外部新任务 / 恢复续跑 / 瞬时重试，不落盘）。 */
  dispatchKind?: import('../antigravity/antigravityRecovery').AntigravityPromptDispatchKind;
}

export interface Tier2RaceHandoffHost {
  readonly raceHandoffTurnSettlement?: Map<string, RaceHandoffTurnSettlementEntry>;
  readonly flushPendingRaceDoneMsgs?: (sessionId: string) => Promise<void>;
  getMessages: (sessionId: string) => UnifiedMessage[];
  patchRaceResultCardHandoff?: (
    sessionId: string,
    raceId: string,
    updater: (prev: RaceResultHandoffState | undefined) => RaceResultHandoffState | undefined,
  ) => Promise<boolean>;
}

const MAX_INJECTED_CARD_CHARS = 24_000;

function clipCardText(text: string): string {
  if (text.length <= MAX_INJECTED_CARD_CHARS) return text;
  const suffix = mainLang() === 'en' ? '\n…(truncated)' : '\n…（已截断）';
  return `${text.slice(0, MAX_INJECTED_CARD_CHARS)}${suffix}`;
}

function buildCompactDeltaBlock(card: Extract<UnifiedMessage, { kind: 'race_result' }>, lang: 'zh' | 'en'): string {
  const r = card.raceResult;
  const statusLine = raceResultDeliveryLine(r, lang);
  const header = lang === 'en' ? '[Race Result Status Update]' : '【赛马结果状态更新】';
  const taskLine =
    lang === 'en'
      ? `Task: ${r.prompt.slice(0, 120)}`
      : `任务：${r.prompt.slice(0, 120)}`;
  const summaryLine = r.auditSummary?.trim()
    ? `${lang === 'en' ? 'Summary: ' : '摘要：'}${r.auditSummary.trim().slice(0, 400)}`
    : '';
  return [header, taskLine, statusLine, summaryLine].filter(Boolean).join('\n');
}

function selectedFinalPlanRaceIds(selections?: readonly ChatSelection[]): Set<string> {
  const ids = new Set<string>();
  if (!selections?.length) return ids;
  for (const sel of selections) {
    if (isRaceArtifactSelection(sel) && sel.artifactKind === 'finalPlan') {
      ids.add(sel.raceId);
    }
  }
  return ids;
}

/**
 * Tier 2 唯一入口：在 `SessionPromptCoordinator.promptInner` 派发前冲刷暂存卡、
 * 挑选待消费赛马结果卡并拼接进 `dispatchContext`，同时登记在途结算台账。
 */
export async function applyTier2RaceHandoffToPromptExtras<T extends PromptUserMsgExtrasLike | undefined>(
  host: Tier2RaceHandoffHost,
  sessionId: string,
  text: string,
  userMsgExtras: T,
  userMessageId: string | undefined,
  commandId: string | undefined,
): Promise<T> {
  await host.flushPendingRaceDoneMsgs?.(sessionId);

  // 跨账号恢复重放已携带 `raceHandoffRefs` 与已拼好的 `dispatchContext`：仅重新登记结算台账，绝不二次拼文。
  if (userMsgExtras?.raceHandoffRefs?.length) {
    host.raceHandoffTurnSettlement?.set(sessionId, {
      handoffRefs: userMsgExtras.raceHandoffRefs.map((ref) => ({ ...ref })),
      commandId,
      userMessageId,
    });
    return userMsgExtras;
  }

  if (userMsgExtras?.raceHandoffEligible !== true) {
    return userMsgExtras;
  }

  const effectiveInput = (userMsgExtras.displayText ?? text).trimStart();
  if (effectiveInput.startsWith('/')) {
    return userMsgExtras;
  }

  const messages = host.getMessages(sessionId);
  const attachedPlanRaceIds = selectedFinalPlanRaceIds(userMsgExtras.selections);
  const lang = mainLang();
  const blocks: string[] = [];
  const refs: RaceHandoffRef[] = [];

  for (const m of messages) {
    if (m.kind !== 'race_result') continue;
    const h = m.handoff;
    if (!h || h.status !== 'pending') continue;
    if (m.raceResult.reopened && (h.lastConsumedRevision ?? 0) === 0) continue;
    if (attachedPlanRaceIds.has(m.raceResult.raceId)) continue;

    const isDelta = (h.lastConsumedRevision ?? 0) > 0 && h.revision > (h.lastConsumedRevision ?? 0);
    const block = isDelta
      ? buildCompactDeltaBlock(m, lang)
      : clipCardText(ensureRaceHandoverNotePrefix(m.text, lang));
    if (!block.trim()) continue;

    blocks.push(block);
    refs.push({
      raceId: m.raceResult.raceId,
      handoffId: h.handoffId,
      revision: h.revision,
    });
  }

  if (refs.length === 0) {
    return userMsgExtras;
  }

  const injected = blocks.join('\n\n');
  const nextDispatchContext = [injected, userMsgExtras.dispatchContext].filter(Boolean).join('\n\n');
  host.raceHandoffTurnSettlement?.set(sessionId, {
    handoffRefs: refs,
    commandId,
    userMessageId,
  });

  return {
    ...userMsgExtras,
    dispatchContext: nextDispatchContext,
    raceHandoffRefs: refs,
  } as T;
}

export interface RecoveryReplayExtrasLike {
  selections?: ChatSelection[];
  webDebugCard?: WebDebugCard;
  displayText?: string;
  xagentDispatch?: XAgentDispatchSpec;
  sessionLinks?: SessionLinkDraftItem[];
  sessionLink?: SessionLinkPromptMeta;
  dispatchContext?: string;
  raceHandoffRefs?: RaceHandoffRef[];
}

/** 构造 Antigravity 跨槽恢复重放所需的 `extras`（含 `raceHandoffRefs`）。 */
export function buildRecoveryReplayExtras(
  userMsgExtras: PromptUserMsgExtrasLike | undefined,
): RecoveryReplayExtrasLike | undefined {
  if (
    !userMsgExtras ||
    (!userMsgExtras.selections?.length &&
      !userMsgExtras.webDebugCard &&
      !userMsgExtras.xagentDispatch &&
      !userMsgExtras.sessionLinks?.length &&
      !userMsgExtras.sessionLink &&
      !userMsgExtras.dispatchContext &&
      !userMsgExtras.raceHandoffRefs?.length)
  ) {
    return undefined;
  }
  return {
    ...(userMsgExtras.selections?.length ? { selections: userMsgExtras.selections } : {}),
    ...(userMsgExtras.webDebugCard ? { webDebugCard: userMsgExtras.webDebugCard } : {}),
    ...(userMsgExtras.xagentDispatch ? { xagentDispatch: userMsgExtras.xagentDispatch } : {}),
    ...(userMsgExtras.sessionLinks?.length ? { sessionLinks: userMsgExtras.sessionLinks } : {}),
    ...(userMsgExtras.sessionLink ? { sessionLink: userMsgExtras.sessionLink } : {}),
    ...(userMsgExtras.dispatchContext ? { dispatchContext: userMsgExtras.dispatchContext } : {}),
    ...(userMsgExtras.displayText !== undefined ? { displayText: userMsgExtras.displayText } : {}),
    ...(userMsgExtras.raceHandoffRefs?.length ? { raceHandoffRefs: userMsgExtras.raceHandoffRefs } : {}),
  };
}

/** 派发阶段未送达引擎时立即清理在途结算台账，防串味到后续回合。 */
export function clearRaceHandoffSettlement(
  host: Pick<Tier2RaceHandoffHost, 'raceHandoffTurnSettlement'>,
  sessionId: string,
): void {
  host.raceHandoffTurnSettlement?.delete(sessionId);
}

/**
 * 回合终态（`turn.ended`）结算 Tier 2 顺风车台账：
 * - 仅干净结束（非 error / cancelled / interrupted / userStopped）时将涉及卡推进为 `consumed`；
 * - 若回合期间该卡因 reopen/override 推进了 `revision`，仅前推 `lastConsumedRevision` 并保持 `pending`；
 * - 任何失败/中止均不标记消费，留待下轮重试或恢复继续带入。
 */
export function settleRaceHandoffOnTurnEnd(
  host: Pick<Tier2RaceHandoffHost, 'raceHandoffTurnSettlement' | 'patchRaceResultCardHandoff'>,
  sessionId: string,
  event: Extract<EngineStreamEvent, { type: 'turn.ended' }>,
  settledCommandId?: string,
): void {
  const entry = host.raceHandoffTurnSettlement?.get(sessionId);
  if (!entry) return;
  host.raceHandoffTurnSettlement?.delete(sessionId);

  const cleanFinish =
    event.userStopped !== true &&
    event.stopReason !== 'error' &&
    event.stopReason !== 'cancelled' &&
    event.stopReason !== 'interrupted';
  if (!cleanFinish) return;
  if (!host.patchRaceResultCardHandoff) return;

  const keySuffix = settledCommandId ?? entry.commandId ?? entry.userMessageId ?? 'turn';
  for (const ref of entry.handoffRefs) {
    void host
      .patchRaceResultCardHandoff(sessionId, ref.raceId, (prev) => {
        if (!prev) return prev;
        const nextLastConsumed = Math.max(prev.lastConsumedRevision ?? 0, ref.revision);
        const supersededByNewer = prev.revision > ref.revision;
        return {
          ...prev,
          status: supersededByNewer ? 'pending' : 'consumed',
          consumedInline: false,
          consumedByKey: `${ref.handoffId}:${keySuffix}`,
          ...(entry.userMessageId ? { consumedByMessageId: entry.userMessageId } : {}),
          lastConsumedRevision: nextLastConsumed,
        };
      })
      .catch((err) => {
        log.warn('session', 'settle race handoff card on turn end failed', { sessionId, raceId: ref.raceId }, err);
      });
  }
}
