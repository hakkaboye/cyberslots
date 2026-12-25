/**
 * useStreamExpansion — 双端对话流展开现场的跨卸载纯内存缓存 Hook（按作用域隔离 + LRU）。
 *
 * 解决两个体验断层：
 * 1. 运行中活动窗点击展开全部（`showAll`）与完成态摘要展开（`summaryOpen`）共用同一
 *    `group` 键：工具跑完下面出正文时无需翻译状态，活动窗无缝交接为展开态明细；
 *    待回合结束由 `Worked for` 折起时，`worked` 键尚未被用户点过仍按档位默认收起。
 * 2. 切会话再切回、或子代理卡内 ↔ 大窗切换时，用户手动展开过的 `group` / `thinking` /
 *    `worked` 现场在应用运行期内完整保留（不写盘，刷新或重启自然清空）。
 *
 * 依赖方向：纯 React + `./streamExpansionStore`（零平台/宿主依赖），桌面 stream 内核与移动端共用同一真源。
 */

import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import {
  clearStreamExpansion,
  forgetStreamExpansionForSession,
  getStreamExpansion,
  getStreamExpansionByKey,
  listStreamExpansionSessionIds,
  resolveWorkedExpansionId,
  setStreamExpansion,
  streamExpansionKey,
  subagentExpansionScopeKey,
  subscribeStreamExpansion,
  type StreamExpansionKind,
} from './streamExpansionStore';

export {
  clearStreamExpansion,
  forgetStreamExpansionForSession,
  getStreamExpansion,
  listStreamExpansionSessionIds,
  resolveWorkedExpansionId,
  setStreamExpansion,
  streamExpansionKey,
  subagentExpansionScopeKey,
  subscribeStreamExpansion,
  type StreamExpansionKind,
};

const EMPTY_OVERRIDES: Record<string, boolean> = Object.freeze({});
const NOOP_SUBSCRIBE = (): (() => void) => () => undefined;
const NULL_SNAPSHOT = (): boolean | null => null;
const EMPTY_SNAPSHOT = (): Record<string, boolean> => EMPTY_OVERRIDES;
const hasOwn = Object.prototype.hasOwnProperty;

function assignOwnBool(target: Record<string, boolean>, key: string, value: boolean): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
    return;
  }
  target[key] = value;
}

/** 作用域覆盖上下文：子代理转录可显式覆盖为隔离键（传空串即降级为组件局部态，防串到父会话）。 */
export const StreamExpansionScopeContext = createContext<string | undefined>(undefined);

/** 解析当前组件生效的展开态作用域键（上下文覆盖优先于宿主传入的 sessionId）。 */
export function useStreamExpansionScope(fallbackScopeKey?: string): string {
  const override = useContext(StreamExpansionScopeContext);
  return override !== undefined ? override : (fallbackScopeKey ?? '');
}

/** 订阅并控制单个流项（活动组 / 思考块 / Worked for）的用户显式展开偏好。
 *  `scopeKey` 或 `itemId` 为空时自动降级为组件局部态，保证无会话上下文的孤立渲染互不串态。 */
export function useStreamExpansion(
  scopeKey: string | undefined,
  kind: StreamExpansionKind,
  itemId: string | undefined,
): [boolean | null, (open: boolean | null) => void] {
  const normalizedScope = scopeKey ?? '';
  const normalizedId = itemId ?? '';
  const activeKey = normalizedScope && normalizedId ? streamExpansionKey(normalizedScope, kind, normalizedId) : '';
  const localKey = `${kind}\u0000${normalizedId}`;
  const [localState, setLocalState] = useState<{ key: string; open: boolean | null }>({
    key: localKey,
    open: null,
  });
  // 进入受管作用域，或空作用域内切换了条目键时，立即清空旧局部态：
  // 防止复用实例经 '' → 's1' → '' 或 tools-1 → tools-2 → tools-1 复活历史残留。
  useLayoutEffect(() => {
    if (activeKey) {
      if (localState.open !== null) setLocalState({ key: '', open: null });
    } else if (localState.key !== localKey && localState.open !== null) {
      setLocalState({ key: localKey, open: null });
    }
  }, [activeKey, localKey, localState.key, localState.open]);
  const localOpen = localState.key === localKey ? localState.open : null;

  const subscribe = useCallback(
    (listener: () => void) => (activeKey ? subscribeStreamExpansion(activeKey, listener) : NOOP_SUBSCRIBE()),
    [activeKey],
  );
  const getSnapshot = useCallback(
    (): boolean | null => {
      if (!activeKey) return null;
      const val = getStreamExpansionByKey(activeKey);
      return val === undefined ? null : val;
    },
    [activeKey],
  );
  const storedOpen = useSyncExternalStore(subscribe, getSnapshot, NULL_SNAPSHOT);

  const setOpen = useCallback(
    (next: boolean | null) => {
      if (activeKey) {
        setStreamExpansion(normalizedScope, kind, normalizedId, next);
      } else {
        setLocalState({ key: localKey, open: next });
      }
    },
    [activeKey, normalizedScope, kind, normalizedId, localKey],
  );

  return [activeKey ? storedOpen : localOpen, setOpen];
}

/** 订阅并控制一个活动组内所有思考条目的展开偏好（按条目 ID 精确订阅，O(组内思考数)）。
 *  `scopeKey` 为空时降级为组件局部 Record。输入 ID 列表自动去重，防重复 ID 破坏快照稳定性。 */
export function useThinkingOverrides(
  scopeKey: string | undefined,
  thinkingIds: readonly string[],
): [Record<string, boolean>, (id: string, open: boolean) => void] {
  const normalizedScope = scopeKey ?? '';
  const rawIdsKey = thinkingIds.join('\u0000');
  const stableIds = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const id of thinkingIds) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }, [rawIdsKey]);
  const idsKey = useMemo(() => stableIds.join('\u0000'), [stableIds]);
  const [localOverrides, setLocalOverrides] = useState<Record<string, boolean>>(EMPTY_OVERRIDES);
  // 进入受管作用域后清空局部态，防复用实例 '' → 's1' → '' 复活旧局部覆盖。
  useLayoutEffect(() => {
    if (normalizedScope && localOverrides !== EMPTY_OVERRIDES) {
      setLocalOverrides(EMPTY_OVERRIDES);
    }
  }, [normalizedScope, localOverrides]);
  const scopedLocalOverrides = useMemo(() => {
    if (normalizedScope || localOverrides === EMPTY_OVERRIDES || stableIds.length === 0) {
      return EMPTY_OVERRIDES;
    }
    let count = 0;
    const filtered: Record<string, boolean> = {};
    for (const id of stableIds) {
      if (hasOwn.call(localOverrides, id)) {
        assignOwnBool(filtered, id, localOverrides[id]!);
        count += 1;
      }
    }
    return count === 0 ? EMPTY_OVERRIDES : filtered;
  }, [normalizedScope, localOverrides, stableIds]);
  const cacheRef = useRef<{ scopeKey: string; idsKey: string; snapshot: Record<string, boolean> }>({
    scopeKey: '',
    idsKey: '',
    snapshot: EMPTY_OVERRIDES,
  });

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!normalizedScope || stableIds.length === 0) return NOOP_SUBSCRIBE();
      const unsubs = stableIds.map((id) =>
        subscribeStreamExpansion(streamExpansionKey(normalizedScope, 'thinking', id), listener),
      );
      return () => {
        for (const unsub of unsubs) unsub();
      };
    },
    [normalizedScope, stableIds],
  );

  const getSnapshot = useCallback((): Record<string, boolean> => {
    if (!normalizedScope || stableIds.length === 0) return EMPTY_OVERRIDES;
    const prev = cacheRef.current;
    let same = prev.scopeKey === normalizedScope && prev.idsKey === idsKey;
    let count = 0;
    const next: Record<string, boolean> = {};
    for (const id of stableIds) {
      const val = getStreamExpansionByKey(streamExpansionKey(normalizedScope, 'thinking', id));
      if (val !== undefined) {
        assignOwnBool(next, id, val);
        count += 1;
        if (same && (!hasOwn.call(prev.snapshot, id) || prev.snapshot[id] !== val)) same = false;
      }
    }
    if (same && Object.keys(prev.snapshot).length === count) {
      return prev.snapshot;
    }
    const result = count === 0 ? EMPTY_OVERRIDES : next;
    cacheRef.current = { scopeKey: normalizedScope, idsKey, snapshot: result };
    return result;
  }, [normalizedScope, idsKey, stableIds]);

  const storedOverrides = useSyncExternalStore(subscribe, getSnapshot, EMPTY_SNAPSHOT);

  const setOverride = useCallback(
    (id: string, open: boolean) => {
      if (!id) return;
      if (normalizedScope) {
        setStreamExpansion(normalizedScope, 'thinking', id, open);
      } else {
        setLocalOverrides((prev) => {
          if (hasOwn.call(prev, id) && prev[id] === open) return prev;
          const next: Record<string, boolean> = { ...prev };
          assignOwnBool(next, id, open);
          return next;
        });
      }
    },
    [normalizedScope],
  );

  return [normalizedScope ? storedOverrides : scopedLocalOverrides, setOverride];
}
