/**
 * messageArrayTransition — 消息数组单步增量派生边界的轻量只读元数据（纯 WeakMap，零重逻辑依赖）。
 *
 * 与 `messageOps.ts` 解耦：正文派生缓存、QuestionPin 与增量构树器只需读取单次 `prev → next`
 * 的变更边界（`dirtyFromIndex` / `kind` / `touchedKinds`），无需反向依赖完整的 op 重放/差分引擎。
 * 仅以数值代号（`prevId`）绑定前驱数组，绝不强引用旧数组，彻底杜绝链式内存驻留。
 */

import type { UnifiedMessage } from './types';

export interface MessageArrayTransition {
  readonly prevId: number;
  /** 发生变更的最小消息下标（`[0, dirtyFromIndex)` 严格逐项同引用未变）。 */
  readonly dirtyFromIndex: number;
  readonly kind: 'tail' | 'mid' | 'reset';
  readonly touchedKinds: ReadonlySet<UnifiedMessage['kind']>;
  readonly hasSessionLinkReturnNotice: boolean;
}

let nextMessageArrayId = 1;
const messageArrayIds = new WeakMap<readonly UnifiedMessage[], number>();
const messageArrayTransitions = new WeakMap<readonly UnifiedMessage[], MessageArrayTransition>();

function idOfMessageArray(arr: readonly UnifiedMessage[]): number {
  let id = messageArrayIds.get(arr);
  if (id === undefined) {
    id = nextMessageArrayId;
    nextMessageArrayId += 1;
    messageArrayIds.set(arr, id);
  }
  return id;
}

/** 登记一次 `prev → next` 增量变更边界（仅由 `messageOps` 写路径调用）。 */
export function recordMessageArrayTransition(
  prev: readonly UnifiedMessage[],
  next: readonly UnifiedMessage[],
  meta: Omit<MessageArrayTransition, 'prevId'>,
): void {
  const prevId = idOfMessageArray(prev);
  idOfMessageArray(next);
  messageArrayTransitions.set(next, { prevId, ...meta });
}

/** 若 `next` 由 `prev` 经单次增量 ops 派生，O(1) 返回变更边界；否则返回 undefined。 */
export function getMessageArrayTransition(
  prev: readonly UnifiedMessage[] | undefined,
  next: readonly UnifiedMessage[] | undefined,
): MessageArrayTransition | undefined {
  if (!prev || !next) return undefined;
  const meta = messageArrayTransitions.get(next);
  if (!meta) return undefined;
  const prevId = messageArrayIds.get(prev);
  return prevId !== undefined && meta.prevId === prevId ? meta : undefined;
}
