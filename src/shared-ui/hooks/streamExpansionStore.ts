/**
 * streamExpansionStore — 双端对话流展开现场的纯内存 Map 缓存（零 React / 零平台依赖）。
 *
 * 与 `useStreamExpansion.ts` 拆开，便于测试基建（`test/setup-dom.ts`）与会话生命周期治理
 * （`sessionMemoryLifecycle.ts`）直接按需清理而不在纯 node worker 中引入 React。
 */

export type StreamExpansionKind = 'group' | 'thinking' | 'worked';

const MAX_ENTRIES = 2000;
const state = new Map<string, boolean>();
const listeners = new Map<string, Set<() => void>>();
let resetGen = 0;

/** 返回全局清空代次（供下游模块级观测快照在切宿主/单测清理后自动复位，零跨用例泄漏）。 */
export function getStreamExpansionResetGen(): number {
  return resetGen;
}

/** 组合作用域、种类与条目 ID，避免跨会话或跨层级键冲突。 */
export function streamExpansionKey(scopeKey: string, kind: StreamExpansionKind, itemId: string): string {
  return `${scopeKey}\u0000${kind}\u0000${itemId}`;
}

/** 生成子代理转录的隔离作用域键（与主会话及同会话其他子代理隔离）。 */
export function subagentExpansionScopeKey(sessionId: string | undefined, taskId: string | undefined): string {
  if (!sessionId || !taskId) return '';
  return `${sessionId}\u0001subagent\u0001${taskId}`;
}

/** 为 `WorkedFor` 计算跨切片且不随异步子代理卡并入漂移的稳定展开态条目键：
 *  1. 外层任务链（带 `stageCount`）已有全局唯一消息键 `task-${finalMeta.id}`；
 *  2. 单回合折叠优先取 `turnFold` 透出的稳定 `anchorId`（`${turn_end.id}` + 可选 `#uN`），
 *     全量 / 切片 / 异步子代理卡并入同回合时均零漂移；
 *  3. 未携带 `anchorId` 的合成项兜底回末条消息 ID（`turn:${lastItemId}`）或原始 `workedKey`。 */
export function resolveWorkedExpansionId(
  workedKey: string | undefined,
  stageCount: number | undefined,
  lastItemId: string | undefined,
  anchorId?: string,
): string | undefined {
  if (stageCount != null) return workedKey;
  if (anchorId) return `turn-end:${anchorId}`;
  if (lastItemId) return `turn:${lastItemId}`;
  return workedKey;
}

function notifyKey(key: string): void {
  const keyListeners = listeners.get(key);
  if (!keyListeners) return;
  for (const listener of keyListeners) listener();
}

export function subscribeStreamExpansion(key: string, listener: () => void): () => void {
  let keyListeners = listeners.get(key);
  if (!keyListeners) {
    keyListeners = new Set();
    listeners.set(key, keyListeners);
  }
  keyListeners.add(listener);
  return () => {
    keyListeners?.delete(listener);
    if (keyListeners?.size === 0) listeners.delete(key);
  };
}

/** 内部按完整组合键只读查询（供 Hook 快照避免重复拼接）。 */
export function getStreamExpansionByKey(key: string): boolean | undefined {
  return state.get(key);
}

export function getStreamExpansion(
  scopeKey: string,
  kind: StreamExpansionKind,
  itemId: string,
): boolean | null {
  if (!scopeKey || !itemId) return null;
  const val = state.get(streamExpansionKey(scopeKey, kind, itemId));
  return val === undefined ? null : val;
}

export function setStreamExpansion(
  scopeKey: string,
  kind: StreamExpansionKind,
  itemId: string,
  open: boolean | null,
): void {
  if (!scopeKey || !itemId) return;
  const key = streamExpansionKey(scopeKey, kind, itemId);
  const prev = state.has(key) ? state.get(key)! : null;
  if (open === null) {
    if (prev === null) return;
    state.delete(key);
    notifyKey(key);
    return;
  }
  // 刷新 LRU 顺序（即使布尔值相同也把热点移至队尾，仅在值变化时通知订阅者）。
  state.delete(key);
  state.set(key, open);
  if (state.size > MAX_ENTRIES) {
    const oldest = state.keys().next().value;
    if (oldest !== undefined) {
      state.delete(oldest);
      notifyKey(oldest);
    }
  }
  if (prev !== open) {
    notifyKey(key);
  }
}

/** 按会话清理主会话及该会话下所有子代理作用域的展开态条目（会话删除/对账回收）。 */
export function forgetStreamExpansionForSession(sessionId: string): void {
  if (!sessionId) return;
  const mainPrefix = `${sessionId}\u0000`;
  const subagentPrefix = `${sessionId}\u0001subagent\u0001`;
  const removed: string[] = [];
  for (const key of state.keys()) {
    if (key.startsWith(mainPrefix) || key.startsWith(subagentPrefix)) {
      removed.push(key);
    }
  }
  for (const key of removed) {
    state.delete(key);
    notifyKey(key);
  }
}

/** 列出当前纯内存缓存中存在条目的全部根会话 ID（供列表对账统一回收）。 */
export function listStreamExpansionSessionIds(): string[] {
  const out = new Set<string>();
  for (const key of state.keys()) {
    const sep0 = key.indexOf('\u0000');
    const sep1 = key.indexOf('\u0001');
    const sep = sep0 >= 0 && sep1 >= 0 ? Math.min(sep0, sep1) : Math.max(sep0, sep1);
    const sid = sep >= 0 ? key.slice(0, sep) : key;
    if (sid) out.add(sid);
  }
  return [...out];
}

/** 清空所有缓存记录（切宿主/解绑/吊销与单测隔离使用）。 */
export function clearStreamExpansion(): void {
  resetGen += 1;
  const keys = [...new Set([...state.keys(), ...listeners.keys()])];
  state.clear();
  for (const key of keys) {
    notifyKey(key);
  }
}
