/**
 * useTurnChangedPromptIds — 桌面端订阅本会话「确有文件变更的提问 messageId」轻量摘要。
 *
 * - 仅在工作模式允许本轮变更时发起一次零 git 的台账摘要 IPC；
 * - 随 `changesRefreshTick[sessionId]`（由 `sessionChangesInvalidated` 驱动）自动刷新；
 * - 切会话当帧立即返回空集合，杜绝旧会话 ID 闪烁或串号；
 * - 内容相等时保留旧 `Set` 引用，避免无谓重渲染。
 */

import { useEffect, useRef, useState } from 'react';

import { normalizeTurnChangesSummaryResult, stringSetsEqual } from '@shared/turnChanges';

import { rlog } from '../log/logger';
import { useChatStore } from '../store/chatStore';

const EMPTY_IDS: ReadonlySet<string> = new Set();

export function useTurnChangedPromptIds(sessionId: string, enabled: boolean): ReadonlySet<string> {
  const refreshTick = useChatStore((s) => s.changesRefreshTick?.[sessionId] ?? 0);
  const genRef = useRef(0);
  const [state, setState] = useState<{ sessionId: string; ids: ReadonlySet<string> }>({
    sessionId,
    ids: EMPTY_IDS,
  });

  useEffect(() => {
    if (!enabled || !sessionId) {
      genRef.current += 1;
      setState((prev) => (prev.sessionId === sessionId && prev.ids.size === 0 ? prev : { sessionId, ids: EMPTY_IDS }));
      return;
    }
    const fetchSummary = window.cyberslots?.sessionTurnChangesSummary;
    if (typeof fetchSummary !== 'function') return;

    const gen = ++genRef.current;
    void fetchSummary(sessionId)
      .then((res) => {
        if (gen !== genRef.current) return;
        const next = normalizeTurnChangesSummaryResult(res);
        setState((prev) => {
          if (prev.sessionId === sessionId && stringSetsEqual(prev.ids, next)) return prev;
          return { sessionId, ids: next };
        });
      })
      .catch((err) => {
        if (gen !== genRef.current) return;
        rlog.warn('turnChanges', 'failed to load turn changes summary', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        setState((prev) => (prev.sessionId === sessionId ? prev : { sessionId, ids: EMPTY_IDS }));
      });
  }, [sessionId, enabled, refreshTick]);

  return enabled && state.sessionId === sessionId ? state.ids : EMPTY_IDS;
}
