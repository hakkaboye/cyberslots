/**
 * raceHandoff — Exit ①（`plan_only` 只读完赛页 → 交回主对话实施）跨端唯一编排服务。
 *
 * 依赖约束（D6 / D9）：
 *  - 对 `src/main/race/**` 仅 `import type`（运行时能力经 `RaceControlPort` 注入）；
 *  - 不依赖 `electron` / `remote` / `ipc` / `composition`（由 `createApplicationServices` 装配后
 *    供桌面 IPC 与手机 RPC 共用同一套实现）。
 *
 * 原子闭环（v12）：
 *  1. 校验赛马处于 `plan_only` + `done` + 有非空 `finalPlan` + 有有效未归档/非只读宿主会话；
 *  2. `acquireHandoffLease(hostId)` 原子单飞租约（`finally` 必释并自动唤醒 Outbox）；
 *  3. 若宿主忙（running / starting / awaiting / 未决审批 / 派发中 / 取消中 / 后台任务 / worktree 事务）：
 *     - `!confirmTakeover` → 返回 `host_busy_confirm_required` 供双端弹窗确认；
 *     - `confirmTakeover` → `cancel(hostId)` → `clearHostPlanExitRequestId(hostId)` →
 *       `waitTurnQuiescence(hostId, AbortSignal.timeout(5000))` → 显式复核全部 6 项静默条件；
 *  4. `ensurePlanModeExited(hostId)`：若宿主仍在 Plan Mode 则安全切出；
 *  5. Step ① 先以 `immediate: true` 落地被动 `kind: 'race_result'` 卡（状态 `pending`），确保卡片落于新实施提问之前；
 *  6. Step ② 以 `origin: 'user'`, `ack: 'dispatch'`, `raceHandoffEligible: false`, `handoffLeaseToken` 派发内联最终方案的实施提问；
 *  7. Step ③ 仅在派发确认受理（`delivered === true`）后，原位 patch 该卡为 `consumed + consumedInline: true + consumedByMessageId`；
 *     任何失败均保留卡片为 `pending`，不丢上下文、不双注。
 */

import { randomUUID } from 'node:crypto';
import type { RaceHandoffToHostRequest, RaceHandoffToHostResult } from '@shared/ipc';
import { resolveRaceWorkflowMode } from '@shared/race';
import { buildRaceResultDeliveryFromGroup } from '@shared/raceResultReport';
import type { UnifiedMessage } from '@shared/types';
import { L, mainLang } from '../i18n';
import { log } from '../log/logger';
import type { RaceControlPort } from './raceControl';
import type { SessionDispatchAppService } from './sessionDispatch';
import type { SessionCommandPort, SessionQueryPort } from './sessionPort';

const SCOPE = 'app.raceHandoff';
const TAKEOVER_QUIESCENCE_MS = 5_000;

export type RaceHandoffSessionPort = Pick<
  SessionQueryPort,
  'metaOf' | 'getMessages' | 'isDispatching' | 'isCancelling' | 'worktreeOpBlocking' | 'hasActiveBackgroundWork' | 'waitTurnQuiescence'
> &
  Pick<
    SessionCommandPort,
    | 'cancel'
    | 'setPlanMode'
    | 'acquireHandoffLease'
    | 'releaseHandoffLease'
    | 'deliverPassiveRaceResultCard'
    | 'patchRaceResultCardHandoff'
    | 'clearHostPlanExitRequestId'
  >;

export type RaceHandoffDispatchPort = Pick<SessionDispatchAppService, 'prompt'>;

export interface RaceHandoffDeps {
  race: RaceControlPort;
  sessions: RaceHandoffSessionPort;
  dispatch: RaceHandoffDispatchPort;
}

function hasPendingHostApproval(messages: readonly UnifiedMessage[], status: string | undefined): boolean {
  if (status === 'awaiting') return true;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if ((m.kind === 'permission' || m.kind === 'ask_user') && !m.answeredOptionId && !m.answeredNote) {
      return true;
    }
    if (m.kind === 'text' && m.planExitRequestId && !m.planImplemented) {
      return true;
    }
  }
  return false;
}

function buildHandoffImplementationPrompt(
  finalPlan: string,
  version: number,
  note: string | undefined,
  lang: 'zh' | 'en',
): string {
  const trimmedNote = note?.trim();
  const header =
    lang === 'en'
      ? `Please implement the following finalized plan from our multi-model plan race (v${version}) directly in this workspace. Execute all steps cleanly and verify against the acceptance criteria.`
      : `请严格按照以下刚刚定稿的多模型方案赛马最终方案（v${version}），直接在当前工作区落地实施并对照验收标准自检。`;
  const parts = [header];
  if (trimmedNote) {
    parts.push(
      lang === 'en'
        ? `[Additional Implementation Notes]\n${trimmedNote}`
        : `【补充实施说明】\n${trimmedNote}`,
    );
  }
  parts.push(
    lang === 'en'
      ? `[Finalized Plan (v${version})]\n${finalPlan}`
      : `【已定稿最终方案（v${version}）】\n${finalPlan}`,
  );
  return parts.join('\n\n');
}

export async function handoffPlanOnlyRaceToHost(
  deps: RaceHandoffDeps,
  req: RaceHandoffToHostRequest,
): Promise<RaceHandoffToHostResult> {
  const g = deps.race.get(req.raceId);
  if (
    !g ||
    resolveRaceWorkflowMode(g.mode) !== 'plan_only' ||
    g.stage !== 'done' ||
    !g.finalPlan?.trim()
  ) {
    return { ok: false, reason: 'race_not_ready' };
  }

  const hostId = g.parentSessionId;
  if (!hostId) {
    return { ok: false, reason: 'host_not_found' };
  }
  const initialMeta = deps.sessions.metaOf(hostId);
  if (!initialMeta) {
    return { ok: false, reason: 'host_not_found', hostSessionId: hostId };
  }
  if (initialMeta.archived) {
    return { ok: false, reason: 'host_archived', hostSessionId: hostId, hostStatus: initialMeta.status };
  }
  if (initialMeta.locked || initialMeta.sidechat) {
    return { ok: false, reason: 'host_readonly', hostSessionId: hostId, hostStatus: initialMeta.status };
  }

  const leaseToken = deps.sessions.acquireHandoffLease(hostId);
  if (!leaseToken) {
    return { ok: false, reason: 'lease_busy', hostSessionId: hostId, hostStatus: initialMeta.status };
  }

  try {
    if (deps.sessions.worktreeOpBlocking(hostId)) {
      return { ok: false, reason: 'worktree_busy', hostSessionId: hostId, hostStatus: deps.sessions.metaOf(hostId)?.status };
    }

    const status = deps.sessions.metaOf(hostId)?.status ?? 'idle';
    const hasPendingApproval = hasPendingHostApproval(deps.sessions.getMessages(hostId), status);
    const activeBg = deps.sessions.hasActiveBackgroundWork(hostId);
    const busy =
      status === 'running' ||
      status === 'starting' ||
      status === 'awaiting' ||
      hasPendingApproval ||
      Boolean(deps.sessions.isDispatching?.(hostId)) ||
      deps.sessions.isCancelling(hostId) ||
      activeBg;

    if (busy && !req.confirmTakeover) {
      return {
        ok: false,
        reason: 'host_busy_confirm_required',
        hostSessionId: hostId,
        hostStatus: status,
        hasPendingApproval,
      };
    }

    if (busy && req.confirmTakeover) {
      log.info(SCOPE, 'confirmTakeover: cancelling host session before race handoff', {
        raceId: g.id,
        hostSessionId: hostId,
        status,
        hasPendingApproval,
      });
      await deps.sessions.cancel(hostId);
      await deps.sessions.clearHostPlanExitRequestId?.(hostId);
      const sig = AbortSignal.timeout(TAKEOVER_QUIESCENCE_MS);
      await deps.sessions.waitTurnQuiescence?.(hostId, sig);

      const afterStatus = deps.sessions.metaOf(hostId)?.status;
      if (deps.sessions.worktreeOpBlocking(hostId)) {
        return { ok: false, reason: 'worktree_busy', hostSessionId: hostId, hostStatus: afterStatus };
      }
      if (deps.sessions.hasActiveBackgroundWork(hostId)) {
        return { ok: false, reason: 'background_work_active', hostSessionId: hostId, hostStatus: afterStatus };
      }
      if (
        sig.aborted ||
        afterStatus === 'running' ||
        afterStatus === 'starting' ||
        afterStatus === 'awaiting' ||
        deps.sessions.isCancelling(hostId)
      ) {
        return { ok: false, reason: 'quiescence_timeout', hostSessionId: hostId, hostStatus: afterStatus };
      }
    }

    // 静默后若宿主仍处于 Plan Mode，先安全切出 Plan Mode 再派发实施指令。
    const freshMeta = deps.sessions.metaOf(hostId);
    if (!freshMeta) {
      return { ok: false, reason: 'host_not_found', hostSessionId: hostId };
    }
    if (freshMeta.planMode === true) {
      await deps.sessions.setPlanMode(hostId, false);
    }

    const lang = mainLang();
    const delivery = buildRaceResultDeliveryFromGroup(g, {
      delivered: Boolean(g.delivered),
      overridden: Boolean(g.auditOverridden),
      reopened: false,
    });
    // Step ①：先确保被动 `kind: 'race_result'` 卡已落地为 `pending`，位于实施提问之前。
    await deps.sessions.deliverPassiveRaceResultCard?.({
      sessionId: hostId,
      raceId: g.id,
      prompt: g.prompt,
      delivery,
      lang,
      immediate: true,
    });

    // Step ②：持本租约令牌向宿主派发内联最终方案的实施指令（raceHandoffEligible=false 防 Tier 2 双注）。
    const userMessageId = randomUUID();
    const implText = buildHandoffImplementationPrompt(g.finalPlan, g.finalPlanVersion, req.note, lang);
    let promptRes;
    try {
      promptRes = await deps.dispatch.prompt({
        sessionId: hostId,
        text: implText,
        userMessageId,
        origin: 'user',
        ack: 'dispatch',
        raceHandoffEligible: false,
        handoffLeaseToken: leaseToken,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(SCOPE, 'handoff implementation prompt dispatch failed; card stays pending', {
        raceId: g.id,
        hostSessionId: hostId,
        error: msg,
      });
      return {
        ok: false,
        reason: 'dispatch_failed',
        hostSessionId: hostId,
        hostStatus: deps.sessions.metaOf(hostId)?.status,
        error: msg,
      };
    }

    if (!promptRes?.delivered) {
      return {
        ok: false,
        reason: 'dispatch_failed',
        hostSessionId: hostId,
        hostStatus: deps.sessions.metaOf(hostId)?.status,
        error: promptRes?.reason ?? L('宿主未能受理实施指令', 'Host did not accept the implementation prompt'),
      };
    }

    // Step ③：派发已受理 → 原位将结果卡标为 `consumed + consumedInline: true`（同会话与跨引擎历史投影自动防双注）。
    await deps.sessions.patchRaceResultCardHandoff?.(hostId, g.id, (prev) => {
      const revision = prev?.revision ?? 1;
      return {
        handoffId: prev?.handoffId ?? `handoff:${g.id}`,
        status: 'consumed',
        consumedInline: true,
        consumedByKey: `handoff:${g.id}:${userMessageId}`,
        consumedByMessageId: userMessageId,
        revision,
        lastConsumedRevision: revision,
        deltaReason: prev?.deltaReason ?? 'initial',
      };
    });

    log.info(SCOPE, 'plan_only race handed off to host conversation', {
      raceId: g.id,
      hostSessionId: hostId,
      userMessageId,
      version: g.finalPlanVersion,
      confirmTakeover: Boolean(req.confirmTakeover),
    });
    return {
      ok: true,
      status: 'delivered',
      hostSessionId: hostId,
      userMessageId,
    };
  } finally {
    deps.sessions.releaseHandoffLease(hostId, leaseToken);
  }
}
