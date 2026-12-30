/**
 * chatStorePlanVisibility — 会话待办行条的轻量投影与增量维护模块。
 *
 * 解决无 plan 的万条大历史会话中 `TopRails.hasPlan` 与 `PlanWidget` 每次重渲染都
 * 倒扫全量 `messages` 至数组头部的 O(N) 性能漏洞：
 *  - 仅在 `ChatState` 根级 `planVisibilityBySession` 维护 `{ latestPlan, currentTurnId }`
 *    （不动 `SessionUiState` 23/23 字段红线，也不膨胀 `chatStore.ts`）；
 *  - 流式热路径（`appendText` / `patchTool` / 尾追加 / `markPlanImplemented`）严格 O(ops)
 *    增量推进，且投影语义未变时保持旧对象引用稳定（零通知抖动）；
 *  - 回退截断（undo / truncate / remove）自动回算恢复更早的有效 plan；
 *  - 通过 WeakMap 将已投影的 `messages` 数组引用与投影绑定，兼容直接 `setState({ ui })`
 *    的旧单测同时在生产与正常动作路径上保证 O(1) 零扫描读取。
 */

import type { MessageOp } from '@shared/messageOps';
import {
  computePlanVisibilitySnapshot,
  resolveVisiblePlanFromSnapshot,
  type PlanVisibilitySnapshot,
} from '@shared/planVisibility';
import type { UnifiedMessage } from '@shared/types';

import type { ChatState } from './chatStoreTypes';

export type PlanMessage = Extract<UnifiedMessage, { kind: 'plan' }>;
export type SessionPlanVisibilityProjection = PlanVisibilitySnapshot<UnifiedMessage>;

export const EMPTY_PLAN_VISIBILITY: SessionPlanVisibilityProjection = Object.freeze({
  latestPlan: null,
  currentTurnId: 0,
});

/** 将已投影的 `messages` 数组引用与对应轻量投影绑定（GC 自动回收，零内存泄漏）。 */
const projectedMessagesIndex = new WeakMap<readonly UnifiedMessage[], SessionPlanVisibilityProjection>();

export interface SyncPlanVisibilityOptions {
  /** 本次消息变更对应的增量 ops（流式/事件投影路径可 O(ops) 推进）。 */
  readonly ops?: readonly MessageOp[];
  /** 明确已知仅改写非 plan / 非 turnId 字段（如 `markPlanImplemented`），保持原投影引用不变。 */
  readonly preserveProjection?: boolean;
}

function sameProjection(
  a: SessionPlanVisibilityProjection | undefined,
  b: SessionPlanVisibilityProjection,
): boolean {
  return a !== undefined && a.latestPlan === b.latestPlan && a.currentTurnId === b.currentTurnId;
}

/** 尝试基于增量 `ops` 在 O(ops.length) 内完成投影更新；遇到删除/截断/中段改写返回 null 触发精确回算。 */
function tryDeriveFromOps(
  prev: SessionPlanVisibilityProjection,
  prevMessages: readonly UnifiedMessage[],
  nextMessages: readonly UnifiedMessage[],
  ops: readonly MessageOp[],
): SessionPlanVisibilityProjection | null {
  let latestPlan = prev.latestPlan;
  let currentTurnId = prev.currentTurnId;
  let tailId = prevMessages.length > 0 ? prevMessages[prevMessages.length - 1]!.id : null;

  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i]!;
    if (op.op === 'appendText' || op.op === 'patchTool') {
      continue;
    }
    if (op.op === 'truncate' || op.op === 'remove') {
      return null;
    }
    // put：仅对「尾部追加」或「尾部原位更新且未改变原 latestPlan 位置」走 O(1) 快路径。
    const msg = op.msg;
    const isTailAppend = op.afterId !== null && op.afterId === tailId;
    const isEmptyInsert = tailId === null && op.afterId === null;
    const isTailInPlace = op.afterId === null && tailId !== null && op.id === tailId;

    if (isTailAppend || isEmptyInsert) {
      tailId = msg.id;
      if (msg.kind === 'plan') latestPlan = msg;
      if (msg.turnId > 0) currentTurnId = msg.turnId;
      continue;
    }
    if (isTailInPlace) {
      if (msg.kind === 'plan') {
        latestPlan = msg;
      } else if (latestPlan && latestPlan.id === msg.id) {
        return null;
      }
      if (msg.turnId > 0) {
        currentTurnId = msg.turnId;
      } else {
        return null;
      }
      continue;
    }
    // 非尾部原位替换：只要既不是 plan 也不覆盖当前 latestPlan，且尾部真实 turnId 与当前项 turnId 均未改变归属，即可 O(1) 放行。
    if (op.afterId === null) {
      if (msg.kind === 'plan' || (latestPlan && latestPlan.id === msg.id)) return null;
      if (msg.turnId > 0 && msg.turnId !== currentTurnId) return null;
      const tail = nextMessages[nextMessages.length - 1];
      if (!tail || tail.turnId <= 0 || tail.turnId !== currentTurnId) return null;
      continue;
    }
    // 非尾部插入（afterId != tailId）：可能插在 latestPlan 之后或改变尾序，保守回算。
    return null;
  }

  if (latestPlan === prev.latestPlan && currentTurnId === prev.currentTurnId) {
    return prev;
  }
  return { latestPlan, currentTurnId };
}

/** 推导某会话新消息数组对应的轻量待办投影，并写入 WeakMap 供 O(1) 选择器读取。 */
export function derivePlanVisibilityProjection(
  prev: SessionPlanVisibilityProjection | undefined,
  prevMessages: readonly UnifiedMessage[] | undefined,
  nextMessages: readonly UnifiedMessage[],
  opts?: SyncPlanVisibilityOptions,
): SessionPlanVisibilityProjection {
  if (nextMessages.length === 0) {
    projectedMessagesIndex.set(nextMessages, EMPTY_PLAN_VISIBILITY);
    return EMPTY_PLAN_VISIBILITY;
  }
  if (prevMessages === nextMessages) {
    const existing = prev ?? projectedMessagesIndex.get(nextMessages);
    if (existing) {
      projectedMessagesIndex.set(nextMessages, existing);
      return existing;
    }
  }
  const basePrev = prev ?? (prevMessages ? projectedMessagesIndex.get(prevMessages) : undefined);

  if (opts?.preserveProjection && basePrev) {
    projectedMessagesIndex.set(nextMessages, basePrev);
    return basePrev;
  }

  if (basePrev && prevMessages && opts?.ops && opts.ops.length > 0) {
    const fast = tryDeriveFromOps(basePrev, prevMessages, nextMessages, opts.ops);
    if (fast) {
      projectedMessagesIndex.set(nextMessages, fast);
      return fast;
    }
  }

  // 无 ops 时的单条尾追加快路径（如 sendPromptTo 乐观 user 消息或 noteAppended）。
  if (
    basePrev &&
    prevMessages &&
    prevMessages.length > 0 &&
    nextMessages.length === prevMessages.length + 1 &&
    nextMessages[prevMessages.length - 1] === prevMessages[prevMessages.length - 1]
  ) {
    const added = nextMessages[nextMessages.length - 1]!;
    const latestPlan = added.kind === 'plan' ? added : basePrev.latestPlan;
    const currentTurnId = added.turnId > 0 ? added.turnId : basePrev.currentTurnId;
    const nextProj =
      latestPlan === basePrev.latestPlan && currentTurnId === basePrev.currentTurnId
        ? basePrev
        : { latestPlan, currentTurnId };
    projectedMessagesIndex.set(nextMessages, nextProj);
    return nextProj;
  }

  const computed = computePlanVisibilitySnapshot(nextMessages);
  const stable = sameProjection(basePrev, computed) ? basePrev! : computed;
  projectedMessagesIndex.set(nextMessages, stable);
  return stable;
}

/** 同步更新 `ChatState.planVisibilityBySession`；语义未变时原样返回 `prevMap`（零额外广播）。 */
export function syncPlanVisibilityMap(
  prevMap: Record<string, SessionPlanVisibilityProjection | undefined> | undefined,
  sessionId: string,
  prevMessages: readonly UnifiedMessage[] | undefined,
  nextMessages: readonly UnifiedMessage[],
  opts?: SyncPlanVisibilityOptions,
): Record<string, SessionPlanVisibilityProjection | undefined> {
  const safeMap = prevMap ?? {};
  const prevProj = safeMap[sessionId];
  const nextProj = derivePlanVisibilityProjection(prevProj, prevMessages, nextMessages, opts);
  if (nextProj === EMPTY_PLAN_VISIBILITY) {
    if (prevProj === undefined) return safeMap;
    const nextMap = { ...safeMap };
    delete nextMap[sessionId];
    return nextMap;
  }
  if (prevProj === nextProj) return safeMap;
  return { ...safeMap, [sessionId]: nextProj };
}

/** 从 Store O(1) 读取某会话的轻量待办投影（含兼容直接 `setState({ ui })` 单测的一次性惰性回填）。 */
export function selectPlanVisibilityProjection(
  state: Pick<ChatState, 'ui' | 'planVisibilityBySession'>,
  sessionId: string,
): SessionPlanVisibilityProjection {
  const msgs = state.ui[sessionId]?.messages;
  if (!msgs || msgs.length === 0) return EMPTY_PLAN_VISIBILITY;
  const cached = projectedMessagesIndex.get(msgs);
  if (cached) return cached;
  const computed = computePlanVisibilitySnapshot(msgs);
  const stored = state.planVisibilityBySession?.[sessionId];
  const stable = sameProjection(stored, computed) ? stored! : computed;
  projectedMessagesIndex.set(msgs, stable);
  return stable;
}

/** `PlanWidget` 专用 O(1) 选择器：返回当前应展示的待办 plan（引用稳定）。 */
export function selectVisiblePlan(
  state: Pick<ChatState, 'sessions' | 'ui' | 'planDismissed' | 'planVisibilityBySession'>,
  sessionId: string,
): PlanMessage | null {
  const proj = selectPlanVisibilityProjection(state, sessionId);
  if (!proj.latestPlan) return null;
  const meta = state.sessions.find((m) => m.id === sessionId);
  const running = meta?.status === 'running' || meta?.status === 'awaiting';
  return resolveVisiblePlanFromSnapshot(proj, running, state.planDismissed[sessionId]);
}

/** `FullTopRails` 专用 O(1) 选择器：只返回布尔可见性。 */
export function selectHasVisiblePlan(
  state: Pick<ChatState, 'sessions' | 'ui' | 'planDismissed' | 'planVisibilityBySession'>,
  sessionId: string,
): boolean {
  return selectVisiblePlan(state, sessionId) !== null;
}

/** `PlanWidget` 关闭键回合分量 O(1) 选择器。 */
export function selectPlanCurrentTurnId(
  state: Pick<ChatState, 'ui' | 'planVisibilityBySession'>,
  sessionId: string,
): number {
  return selectPlanVisibilityProjection(state, sessionId).currentTurnId;
}
