/**
 * streamItemsIncremental — 渲染项管线的用户段边界增量构树器（零 React / DOM / 平台依赖）。
 *
 * 与 `./streamItems` 的 `buildRenderItems` 数学上 100% 等价：
 *  - 利用 `user` 消息作为 `buildStream` 与 `foldFinishedTurns` 的天然段边界，缓存每段边界
 *    `(msgStart, itemStart)` 及前置已用 `turnId` / `sessionLink returned` 集合；
 *  - 当 `getMessageArrayTransition(prev, next)`（或尾段快路径）证明 `[0, cutMsgStart)` 未变，
 *    且后缀不含新增 `sessionLink returned` 通知、不含与前缀撞号的 `turnId`（含迟到 plan）时，
 *    仅对 `messages.slice(cutMsgStart)` 局部构树并按 `renderItemEqual` 稳定后缀引用——
 *    将 10k/20k 长会话的 60Hz 流式构树从 O(N) 压至 O(tailSegment)；
 *  - 任一跨段条件不满足（迟到 plan / 历史工具 patch / 新 `sessionLink returned` / 切引擎撞号 /
 *    选项位变化 / undo 截断到段前）立即安全回退全量构树并重建段索引。
 *
 * 边界：仅使用相对路径 import（遵守 D1 + R2），不使用 R1 禁用重复符号名。
 */

import { getMessageArrayTransition } from './messageArrayTransition';
import { buildRenderItems, renderItemEqual } from './streamItems';
import type { RenderItemOf, StreamMsg } from './turnFold';
import type { UnifiedMessage } from './types';

export interface StreamItemsIncrementalOptions {
  hideTurnStats?: boolean;
  taskRunSettled?: boolean;
  goalActive?: boolean;
  retryPending?: boolean;
  allowTaskRunFold?: boolean;
  turnActive?: boolean;
}

export interface StreamSegmentBoundary {
  readonly msgStart: number;
  readonly itemStart: number;
}

export interface StreamItemsIncrementalCache<T extends StreamMsg> {
  readonly prevMessages: readonly T[];
  readonly prevOptsKey: string;
  readonly prevItems: Array<RenderItemOf<T>>;
  readonly boundaries: readonly StreamSegmentBoundary[];
  readonly prefixTurnIds: ReadonlySet<number>;
  readonly returnedLinkIds: ReadonlySet<string>;
  /** 末段边界之前是否存在未收进 `worked` 的顶层 `tools` 组（用于 `turnActive=true` + 后缀 `turn_end` 安全回退）。 */
  readonly prefixHasOpenTools: boolean;
  /** 诊断/门禁可观测：最近一次构建模式（'hit' | 'suffix' | 'full'）及实际送入 `buildRenderItems` 的切片长度。 */
  readonly lastBuildMode: 'hit' | 'suffix' | 'full';
  readonly lastBuiltSliceLength: number;
}

function optsKeyOf(opts?: StreamItemsIncrementalOptions): string {
  if (!opts) return '0000u0';
  return [
    opts.hideTurnStats ? '1' : '0',
    opts.taskRunSettled ? '1' : '0',
    opts.goalActive ? '1' : '0',
    opts.retryPending ? '1' : '0',
    opts.allowTaskRunFold === undefined ? 'u' : opts.allowTaskRunFold ? '1' : '0',
    opts.turnActive ? '1' : '0',
  ].join('');
}

function isReturnedSessionLinkMsg(m: StreamMsg): string | undefined {
  if (
    m.kind === 'system' &&
    m.notice &&
    m.notice.type === 'sessionLink' &&
    m.notice.action === 'returned' &&
    m.notice.linkId
  ) {
    return m.notice.linkId;
  }
  return undefined;
}

export function createStreamItemsIncrementalCache<T extends StreamMsg>(): StreamItemsIncrementalCache<T> {
  return {
    prevMessages: [],
    prevOptsKey: '',
    prevItems: [],
    boundaries: [],
    prefixTurnIds: new Set(),
    returnedLinkIds: new Set(),
    prefixHasOpenTools: false,
    lastBuildMode: 'full',
    lastBuiltSliceLength: 0,
  };
}

/** 扫描全量 `(messages, items)` 构建安全 `user` 段边界表、前置 turnId 集与已见 returned linkId 集。 */
function buildSegmentIndex<T extends StreamMsg>(
  messages: readonly T[],
  items: readonly RenderItemOf<T>[],
): {
  boundaries: StreamSegmentBoundary[];
  prefixTurnIds: Set<number>;
  returnedLinkIds: Set<string>;
  prefixHasOpenTools: boolean;
} {
  const boundaries: StreamSegmentBoundary[] = [];
  const returnedLinkIds = new Set<string>();
  const userPosByRef = new Map<T, number>();
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (m.kind === 'user') userPosByRef.set(m, i);
    const linkId = isReturnedSessionLinkMsg(m);
    if (linkId) returnedLinkIds.add(linkId);
  }
  for (let itemIdx = 0; itemIdx < items.length; itemIdx += 1) {
    const it = items[itemIdx]!;
    if (it.type === 'msg' && it.msg.kind === 'user') {
      const msgIdx = userPosByRef.get(it.msg);
      if (msgIdx !== undefined && msgIdx > 0) {
        boundaries.push({ msgStart: msgIdx, itemStart: itemIdx });
      }
    }
  }
  const lastBoundary = boundaries.length > 0 ? boundaries[boundaries.length - 1]! : undefined;
  const lastCutMsg = lastBoundary ? lastBoundary.msgStart : 0;
  const lastCutItem = lastBoundary ? lastBoundary.itemStart : 0;
  const prefixTurnIds = new Set<number>();
  for (let i = 0; i < lastCutMsg; i += 1) {
    const tid = messages[i]!.turnId;
    if (tid >= 0) prefixTurnIds.add(tid);
  }
  let prefixHasOpenTools = false;
  for (let i = 0; i < lastCutItem; i += 1) {
    if (items[i]!.type === 'tools') {
      prefixHasOpenTools = true;
      break;
    }
  }
  return { boundaries, prefixTurnIds, returnedLinkIds, prefixHasOpenTools };
}

/** 从有序边界表中二分定位 `msgStart <= dirtyFromIndex` 的最靠后用户段边界。 */
function findCutAtOrBefore(
  boundaries: readonly StreamSegmentBoundary[],
  dirtyFromIndex: number,
): { boundary: StreamSegmentBoundary; boundaryIdx: number } | null {
  let lo = 0;
  let hi = boundaries.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (boundaries[mid]!.msgStart <= dirtyFromIndex) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best >= 0 ? { boundary: boundaries[best]!, boundaryIdx: best } : null;
}

/**
 * 尝试对 `messages` 执行 O(suffix) 局部段构树：
 * 仅在 `dirtyFromIndex` 位于某个已知安全 `user` 段边界之后且满足全部跨段隔离不变量时命中。
 */
function trySuffixIncrementalBuild<T extends StreamMsg>(
  messages: T[],
  opts: StreamItemsIncrementalOptions | undefined,
  optsKey: string,
  cache: StreamItemsIncrementalCache<T>,
  dirtyFromIndex: number,
): { items: Array<RenderItemOf<T>>; nextCache: StreamItemsIncrementalCache<T> } | null {
  if (cache.boundaries.length === 0 || dirtyFromIndex <= 0) return null;
  const found = findCutAtOrBefore(cache.boundaries, dirtyFromIndex);
  if (!found) return null;
  const { boundary, boundaryIdx } = found;
  const isLastBoundary = boundaryIdx === cache.boundaries.length - 1;
  // 仅当切点正好是最后一段边界时可直接复用 `cache.prefixTurnIds`（O(1)）；
  // 若变更落在更早段则退回全量以保证绝对 O(1) prefixTurnIds 精确性。
  if (!isLastBoundary) return null;

  const { msgStart, itemStart } = boundary;
  if (msgStart >= messages.length || itemStart > cache.prevItems.length) return null;
  // 边界 user 消息本身不得被改写或删掉
  if (messages[msgStart] !== cache.prevMessages[msgStart]) return null;

  const suffixMsgs = messages.slice(msgStart);
  // O(suffix) 检验跨段隔离五道红线：
  // 1) 后缀不得引入前缀未知的 `sessionLink returned` 通知（可能反向隐藏前缀 `<session_link_return>` user 气泡）；
  // 2) 若前缀存在 `returnedLinkIds` 且旧后缀含有的 `returned` 通知被移除/缩减，必须回退全量还原前缀气泡；
  // 3) 后缀任一消息（含迟到 plan 与 `turnId === 0` 子代理/历史消息）的 `turnId >= 0` 不得与前缀 `prefixTurnIds` 撞号（防 `worked-0#0` 重复键）；
  // 4) 若 `returnedLinkIds` 非空且后缀新增了 user 气泡，保守回退全量；
  // 5) 若 `turnActive === true` 且前缀存在未折叠 `tools` 组同时后缀含 `turn_end`，回退全量保 `holdOpen` 语义一致。
  const newUserInSuffix = suffixMsgs.length > 1;
  let suffixHasTurnEnd = false;
  let suffixReturnedCount = 0;
  for (let i = 0; i < suffixMsgs.length; i += 1) {
    const m = suffixMsgs[i]!;
    if (m.turnId >= 0 && cache.prefixTurnIds.has(m.turnId)) return null;
    if (m.kind === 'turn_end') suffixHasTurnEnd = true;
    const linkId = isReturnedSessionLinkMsg(m);
    if (linkId) {
      if (!cache.returnedLinkIds.has(linkId)) return null;
      suffixReturnedCount += 1;
    }
    if (i > 0 && m.kind === 'user' && cache.returnedLinkIds.size > 0 && newUserInSuffix) return null;
  }
  if (opts?.turnActive && cache.prefixHasOpenTools && suffixHasTurnEnd) return null;
  if (cache.returnedLinkIds.size > 0) {
    let prevSuffixReturnedCount = 0;
    for (let i = msgStart; i < cache.prevMessages.length; i += 1) {
      if (isReturnedSessionLinkMsg(cache.prevMessages[i]!)) prevSuffixReturnedCount += 1;
    }
    if (suffixReturnedCount < prevSuffixReturnedCount) return null;
  }

  const suffixRaw = buildRenderItems(suffixMsgs, opts);
  const prevItems = cache.prevItems;
  const prevSuffixLen = prevItems.length - itemStart;
  let suffixAllSame = suffixRaw.length === prevSuffixLen;
  const stabilizedSuffix: Array<RenderItemOf<T>> = new Array(suffixRaw.length);
  for (let i = 0; i < suffixRaw.length; i += 1) {
    const nextIt = suffixRaw[i]!;
    const prevIt = prevItems[itemStart + i];
    if (prevIt && renderItemEqual(prevIt, nextIt)) {
      stabilizedSuffix[i] = prevIt;
    } else {
      suffixAllSame = false;
      stabilizedSuffix[i] = nextIt;
    }
  }

  const finalItems = suffixAllSame
    ? prevItems
    : [...prevItems.slice(0, itemStart), ...stabilizedSuffix];

  // O(suffix) 更新后缀新增的 user 边界与 prefixTurnIds（支持连续新回合持续命中后缀增量快路径！）
  let nextBoundaries = cache.boundaries;
  let nextPrefixTurnIds = cache.prefixTurnIds;
  const addedBoundaries: StreamSegmentBoundary[] = [];
  let userPosByRef: Map<T, number> | undefined;
  for (let j = 1; j < stabilizedSuffix.length; j += 1) {
    const it = stabilizedSuffix[j]!;
    if (it.type === 'msg' && it.msg.kind === 'user') {
      if (!userPosByRef) {
        userPosByRef = new Map<T, number>();
        for (let k = 1; k < suffixMsgs.length; k += 1) {
          const sm = suffixMsgs[k]!;
          if (sm.kind === 'user') userPosByRef.set(sm, msgStart + k);
        }
      }
      const absMsgIdx = userPosByRef.get(it.msg);
      if (absMsgIdx !== undefined) {
        addedBoundaries.push({ msgStart: absMsgIdx, itemStart: itemStart + j });
      }
    }
  }
  let nextPrefixHasOpenTools = cache.prefixHasOpenTools;
  if (addedBoundaries.length > 0) {
    nextBoundaries = [...cache.boundaries, ...addedBoundaries];
    const newLastBoundary = addedBoundaries[addedBoundaries.length - 1]!;
    const newLastCut = newLastBoundary.msgStart;
    const expandedTurnIds = new Set(cache.prefixTurnIds);
    for (let k = msgStart; k < newLastCut; k += 1) {
      const tid = messages[k]!.turnId;
      if (tid >= 0) expandedTurnIds.add(tid);
    }
    nextPrefixTurnIds = expandedTurnIds;
    if (!nextPrefixHasOpenTools) {
      for (let j = itemStart; j < newLastBoundary.itemStart; j += 1) {
        if (finalItems[j]?.type === 'tools') {
          nextPrefixHasOpenTools = true;
          break;
        }
      }
    }
  }

  return {
    items: finalItems,
    nextCache: {
      prevMessages: messages,
      prevOptsKey: optsKey,
      prevItems: finalItems,
      boundaries: nextBoundaries,
      prefixTurnIds: nextPrefixTurnIds,
      returnedLinkIds: cache.returnedLinkIds,
      prefixHasOpenTools: nextPrefixHasOpenTools,
      lastBuildMode: 'suffix',
      lastBuiltSliceLength: suffixMsgs.length,
    },
  };
}

/**
 * 增量等价构建渲染项：
 *  1. 引用与选项完全未变 → O(1) 命中复用；
 *  2. 存在 `MessageArrayTransition` 证明变更局限于末用户段 → O(tailSegment) 局部构树；
 *  3. 其余情形（首次构树 / 选项变化 / 历史中段改写 / 跨段通知 / undo）→ 全量构树 + 引用稳定化并刷新段索引。
 */
export function buildRenderItemsIncremental<T extends StreamMsg>(
  messages: T[],
  opts: StreamItemsIncrementalOptions | undefined,
  cache: StreamItemsIncrementalCache<T>,
): { items: Array<RenderItemOf<T>>; nextCache: StreamItemsIncrementalCache<T> } {
  const optsKey = optsKeyOf(opts);
  if (cache.prevOptsKey === optsKey && cache.prevMessages === messages) {
    return {
      items: cache.prevItems,
      nextCache:
        cache.lastBuildMode === 'hit' && cache.lastBuiltSliceLength === 0
          ? cache
          : { ...cache, lastBuildMode: 'hit', lastBuiltSliceLength: 0 },
    };
  }

  // 快路径：由 `applyOpsTolerant` 派生的消息数组天然携带精确 `dirtyFromIndex`（零前缀扫描）。
  if (cache.prevOptsKey === optsKey && cache.prevItems.length > 0 && cache.boundaries.length > 0) {
    const transition = getMessageArrayTransition(
      cache.prevMessages as unknown as readonly UnifiedMessage[],
      messages as unknown as readonly UnifiedMessage[],
    );
    if (transition && !transition.hasSessionLinkReturnNotice) {
      const suffixResult = trySuffixIncrementalBuild(messages, opts, optsKey, cache, transition.dirtyFromIndex);
      if (suffixResult) return suffixResult;
    }
  }

  if (
    cache.prevOptsKey === optsKey &&
    cache.prevMessages.length === messages.length &&
    cache.prevMessages.every((m, i) => m === messages[i])
  ) {
    return {
      items: cache.prevItems,
      nextCache: { ...cache, prevMessages: messages, lastBuildMode: 'hit', lastBuiltSliceLength: 0 },
    };
  }

  const raw = buildRenderItems(messages, opts);
  const prevItems = cache.prevItems;
  let finalItems: Array<RenderItemOf<T>>;
  if (cache.prevOptsKey !== optsKey || prevItems.length === 0) {
    finalItems = raw;
  } else {
    let allSame = raw.length === prevItems.length;
    let stabilized: Array<RenderItemOf<T>> | undefined;
    for (let i = 0; i < raw.length; i += 1) {
      const nextIt = raw[i]!;
      const prevIt = prevItems[i];
      if (prevIt && renderItemEqual(prevIt, nextIt)) {
        if (!stabilized) continue;
        stabilized[i] = prevIt;
      } else {
        allSame = false;
        if (!stabilized) {
          stabilized = raw.slice();
          for (let k = 0; k < i; k += 1) stabilized[k] = prevItems[k]!;
        }
      }
    }
    finalItems = allSame ? prevItems : (stabilized ?? raw);
  }

  const index = buildSegmentIndex(messages, finalItems);
  return {
    items: finalItems,
    nextCache: {
      prevMessages: messages,
      prevOptsKey: optsKey,
      prevItems: finalItems,
      boundaries: index.boundaries,
      prefixTurnIds: index.prefixTurnIds,
      returnedLinkIds: index.returnedLinkIds,
      prefixHasOpenTools: index.prefixHasOpenTools,
      lastBuildMode: 'full',
      lastBuiltSliceLength: messages.length,
    },
  };
}
