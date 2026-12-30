/**
 * messageListDerivedCache — MessageList 闭合回合派生表的流式尾增快路径缓存。
 *
 * 背景：
 *   10,000+ 条消息的大历史会话在流式输出（60Hz text/thinking/tool.upsert 尾更新）时，
 *   `buildTurnConclusions`（内部重跑完整 `buildStream`）、`summarizeTurnMetrics`、
 *   `turnCostRequests` 与 `collectPreSwitchErrorIds` 原本在每帧都会 O(n) 全表重扫。
 *   这四项均只取决于已闭合回合（`turn_end`）与切引擎错误边界：当仅尾部进行中回合的
 *   非 `turn_end` / 非 `error` / 非 `system` 消息就地更新或追加，且之前所有消息引用
 *   未变时，四项派生结果数学上 100% 恒等，直接零分配复用上一帧快照。
 */

import { collectPreSwitchErrorIds } from '@shared/engineSwitch';
import { getMessageArrayTransition } from '@shared/messageArrayTransition';
import { buildTurnPromptIds } from '@shared/turnChanges';
import { buildTurnConclusions } from '@shared/turnFold';
import type { TurnUsageCostRequest, UnifiedMessage } from '@shared/types';
import { summarizeTurnMetrics, type TurnMetrics } from '@shared/usageSummary';

export interface TurnCostDerivedState {
  readonly turnEnds: UnifiedMessage[];
  readonly requests: TurnUsageCostRequest[];
}

export const EMPTY_TURN_COST_DERIVED: TurnCostDerivedState = { turnEnds: [], requests: [] };
const EMPTY_CONCLUSIONS = new Map<string, string>();
const EMPTY_METRICS = new Map<string, TurnMetrics>();
const EMPTY_ERROR_IDS: ReadonlySet<string> = new Set();

export interface MessageListDerivedCache {
  readonly prevMessages: UnifiedMessage[];
  readonly fetchTurnCosts: boolean;
  readonly allowTurnChanges: boolean;
  readonly sessionCreatedAt: number | undefined;
  readonly lastTurnEndIndex: number;
  readonly lastTurnEndTurnId: number | undefined;
  readonly turnCostState: TurnCostDerivedState;
  readonly turnConclusions: Map<string, string>;
  readonly turnMetrics: Map<string, TurnMetrics>;
  readonly preSwitchErrorIds: ReadonlySet<string>;
  readonly rawTurnPromptIds: Map<string, string> | undefined;
}

export function createEmptyMessageListDerivedCache(): MessageListDerivedCache {
  return {
    prevMessages: [],
    fetchTurnCosts: false,
    allowTurnChanges: false,
    sessionCreatedAt: undefined,
    lastTurnEndIndex: -1,
    lastTurnEndTurnId: undefined,
    turnCostState: EMPTY_TURN_COST_DERIVED,
    turnConclusions: EMPTY_CONCLUSIONS,
    turnMetrics: EMPTY_METRICS,
    preSwitchErrorIds: EMPTY_ERROR_IDS,
    rawTurnPromptIds: undefined,
  };
}

function turnMetricsEqual(a: TurnMetrics, b: TurnMetrics): boolean {
  return (
    a.calls === b.calls &&
    a.estimatedCalls === b.estimatedCalls &&
    a.llmMs === b.llmMs &&
    a.toolCalls === b.toolCalls &&
    a.toolMs === b.toolMs &&
    a.wallMs === b.wallMs
  );
}

function isBoundarySensitiveKind(kind: UnifiedMessage['kind']): boolean {
  return kind === 'turn_end' || kind === 'error' || kind === 'system' || kind === 'user';
}

function canReuseClosedTurnDerived(
  prev: MessageListDerivedCache,
  messages: UnifiedMessage[],
  fetchTurnCosts: boolean,
  allowTurnChanges: boolean,
  sessionCreatedAt: number | undefined,
): boolean {
  if (
    prev.fetchTurnCosts !== fetchTurnCosts ||
    prev.allowTurnChanges !== allowTurnChanges ||
    prev.sessionCreatedAt !== sessionCreatedAt
  ) {
    return false;
  }
  if (prev.prevMessages === messages) return true;
  const prevMsgs = prev.prevMessages;
  const prevLen = prevMsgs.length;
  const nextLen = messages.length;
  if (prevLen === 0 || nextLen < prevLen || nextLen - prevLen > 4) return false;
  // 变更起点位于上一帧尾部（prevLen - 1），且最后一条 turn_end 必须严格位于其之前。
  const prefixEnd = prevLen - 1;
  if (prev.lastTurnEndIndex >= prefixEnd) return false;
  const oldTail = prevMsgs[prefixEnd]!;
  if (isBoundarySensitiveKind(oldTail.kind)) return false;
  if (prev.lastTurnEndTurnId !== undefined && oldTail.turnId === prev.lastTurnEndTurnId) return false;
  for (let i = prefixEnd; i < nextLen; i += 1) {
    const m = messages[i]!;
    if (isBoundarySensitiveKind(m.kind)) return false;
    if (prev.lastTurnEndTurnId !== undefined && m.turnId === prev.lastTurnEndTurnId) return false;
  }
  // O(1) 快路径：若数组由 `applyOpsTolerant` 增量派生且 `dirtyFromIndex >= prefixEnd`，零前缀遍历。
  const transition = getMessageArrayTransition(prevMsgs, messages);
  if (transition && transition.kind === 'tail' && transition.dirtyFromIndex >= prefixEnd) {
    return true;
  }
  // 回退路径（非 ops 构造数组）：精确核验前缀引用全部一致。
  for (let i = prefixEnd - 1; i >= 0; i -= 1) {
    if (prevMsgs[i] !== messages[i]) return false;
  }
  return true;
}

export function deriveMessageListClosedTurnState(
  messages: UnifiedMessage[],
  fetchTurnCosts: boolean,
  prev: MessageListDerivedCache,
  allowTurnChanges = false,
  sessionCreatedAt?: number,
): MessageListDerivedCache {
  if (canReuseClosedTurnDerived(prev, messages, fetchTurnCosts, allowTurnChanges, sessionCreatedAt)) {
    if (prev.prevMessages === messages) return prev;
    return { ...prev, prevMessages: messages };
  }

  let lastTurnEndIndex = -1;
  let lastTurnEndTurnId: number | undefined;
  const turnEnds: UnifiedMessage[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (m.kind === 'turn_end') {
      lastTurnEndIndex = i;
      lastTurnEndTurnId = m.turnId;
      if (fetchTurnCosts) turnEnds.push(m);
    }
  }

  let turnCostState: TurnCostDerivedState = EMPTY_TURN_COST_DERIVED;
  if (fetchTurnCosts) {
    const prevCosts = prev.turnCostState;
    if (
      prevCosts.turnEnds.length === turnEnds.length &&
      prevCosts.turnEnds.every((m, idx) => m === turnEnds[idx])
    ) {
      turnCostState = prevCosts;
    } else {
      const requests: TurnUsageCostRequest[] = turnEnds.map((m) => {
        const te = m as Extract<UnifiedMessage, { kind: 'turn_end' }>;
        return {
          messageId: te.id,
          createdAt: te.createdAt,
          usage: te.usage,
          modelId: te.modelId,
          resolvedModel: te.resolvedModel,
        };
      });
      turnCostState = { turnEnds, requests };
    }
  }

  const turnConclusions = buildTurnConclusions(messages);
  const preSwitchErrorIds = collectPreSwitchErrorIds(messages);

  // 单回合过程指标：逐 id 值相等复用旧对象引用，防止 TurnStats memo 被无关变化击穿。
  const rawMetrics = summarizeTurnMetrics(messages);
  const prevMetrics = prev.turnMetrics;
  const stabilized = new Map<string, TurnMetrics>();
  let allSame = rawMetrics.size === prevMetrics.size;
  for (const [id, metrics] of rawMetrics) {
    const old = prevMetrics.get(id);
    if (old && turnMetricsEqual(old, metrics)) {
      stabilized.set(id, old);
    } else {
      allSame = false;
      stabilized.set(id, metrics);
    }
  }
  const turnMetrics = allSame ? prevMetrics : stabilized;

  const rawTurnPromptIds = allowTurnChanges ? buildTurnPromptIds(messages, sessionCreatedAt) : undefined;

  return {
    prevMessages: messages,
    fetchTurnCosts,
    allowTurnChanges,
    sessionCreatedAt,
    lastTurnEndIndex,
    lastTurnEndTurnId,
    turnCostState,
    turnConclusions,
    turnMetrics,
    preSwitchErrorIds,
    rawTurnPromptIds,
  };
}

/** 构造单条 `turn_end` 计价请求的内容签名（含 `byModel` 分段与汇率无关字段），用于增量差量请求。 */
export function turnCostRequestSignature(req: TurnUsageCostRequest): string {
  const u = req.usage;
  let usagePart = '';
  if (u) {
    usagePart = `${u.inputTokens ?? 0}:${u.outputTokens ?? 0}:${u.cachedInputTokens ?? 0}:${u.totalTokens ?? 0}:${u.apiCalls ?? 0}:${u.contextUsed ?? 0}`;
    if (u.byModel && u.byModel.length > 0) {
      usagePart += '|';
      for (let i = 0; i < u.byModel.length; i += 1) {
        const seg = u.byModel[i]!;
        usagePart += `${seg.model}=${seg.inputTokens},${seg.outputTokens},${seg.cachedInputTokens ?? 0},${seg.calls ?? 0};`;
      }
    }
  }
  return `${req.createdAt}|${req.modelId ?? ''}|${req.resolvedModel ?? ''}|${usagePart}`;
}

/** 计算需要增量请求的新增/变更 `turn_end` 与需要清理的已删 id，避免每闭合一轮重发全史计价。 */
export function diffTurnCostRequests(
  requests: readonly TurnUsageCostRequest[],
  cachedSigs: ReadonlyMap<string, string>,
): {
  readonly pending: TurnUsageCostRequest[];
  readonly pendingSigs: Array<readonly [string, string]>;
  readonly removedIds: string[];
} {
  const presentIds = new Set<string>();
  const pending: TurnUsageCostRequest[] = [];
  const pendingSigs: Array<readonly [string, string]> = [];
  for (let i = 0; i < requests.length; i += 1) {
    const req = requests[i]!;
    presentIds.add(req.messageId);
    const sig = turnCostRequestSignature(req);
    if (cachedSigs.get(req.messageId) !== sig) {
      pending.push(req);
      pendingSigs.push([req.messageId, sig]);
    }
  }
  const removedIds: string[] = [];
  for (const id of cachedSigs.keys()) {
    if (!presentIds.has(id)) removedIds.push(id);
  }
  return { pending, pendingSigs, removedIds };
}
