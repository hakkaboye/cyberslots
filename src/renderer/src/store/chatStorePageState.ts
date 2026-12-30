/**
 * chatStorePageState — 桌面会话分页窗口与全史轻索引的细粒度独立 Store（Phase 2）。
 *
 * 刻意不往 `SessionUiState`（23/23 字段预算红线）或 `chatStore.ts` 塞状态：
 *  - 全量水合会话（`hydrateSession`）清空该会话的 page 条目，继续沿用既有 `messagesDigest` 全量对账；
 *  - 分页水合会话（`hydrateSessionPage`）维护窗口区间 `(startIndex, endIndex, totalCount, storeRev, hasBefore, hasAfter)`
 *    与全史轻索引 `MessageHistoryIndex`，事件投影层据此执行分页感知的 `storeRev` / `tailId` 对账。
 */

import { create } from 'zustand';

import type { MessageHistoryIndex, MessagePageResult } from '@shared/messagePage';
import type { UnifiedMessage } from '@shared/types';

export interface SessionPageWindowState {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly totalCount: number;
  readonly storeRev: number;
  readonly hasBefore: boolean;
  readonly hasAfter: boolean;
  readonly tailId: string | null;
  readonly omittedMessageIds?: readonly string[];
}

export interface SessionPageStoreState {
  readonly pages: Record<string, SessionPageWindowState | undefined>;
  readonly historyIndexes: Record<string, MessageHistoryIndex | undefined>;
  setPage(sessionId: string, page: MessagePageResult): void;
  setPageWindow(sessionId: string, pageWindow: SessionPageWindowState): void;
  noteEnvelopeMeta(
    sessionId: string,
    meta: { storeRev?: number; totalCount?: number; tailId?: string | null },
  ): void;
  setHistoryIndex(sessionId: string, index: MessageHistoryIndex): void;
  clearSession(sessionId: string): void;
  reset(): void;
}

export const useSessionPageStore = create<SessionPageStoreState>((set) => ({
  pages: {},
  historyIndexes: {},

  setPage(sessionId, page) {
    const tailMsg = page.messages[page.messages.length - 1];
    const nextPage: SessionPageWindowState = {
      startIndex: page.startIndex,
      endIndex: page.endIndex,
      totalCount: page.totalCount,
      storeRev: page.storeRev,
      hasBefore: page.hasBefore,
      hasAfter: page.hasAfter,
      tailId: page.hasAfter ? null : (tailMsg?.id ?? null),
      ...(page.omittedMessageIds?.length ? { omittedMessageIds: page.omittedMessageIds } : {}),
    };
    set((s) => ({
      pages: { ...s.pages, [sessionId]: nextPage },
    }));
  },

  setPageWindow(sessionId, pageWindow) {
    set((s) => ({
      pages: { ...s.pages, [sessionId]: pageWindow },
    }));
  },

  noteEnvelopeMeta(sessionId, meta) {
    if (meta.storeRev === undefined && meta.totalCount === undefined && meta.tailId === undefined) return;
    set((s) => {
      const prev = s.pages[sessionId];
      if (!prev) return s;
      const nextStoreRev = meta.storeRev !== undefined ? Math.max(prev.storeRev, meta.storeRev) : prev.storeRev;
      const nextTotalCount = meta.totalCount !== undefined ? meta.totalCount : prev.totalCount;
      // 仅在本来处于历史锚点页（prev.hasAfter === true）时保持 hasAfter=true；
      // 尾页（prev.hasAfter === false）收到新回合时仍属尾页，由 reconcilePagedTurnEnd 依据 tailId 判定是否刷新尾页。
      const nextHasAfter = prev.hasAfter;
      const nextTailId = meta.tailId !== undefined ? meta.tailId : prev.tailId;
      if (
        nextStoreRev === prev.storeRev &&
        nextTotalCount === prev.totalCount &&
        nextHasAfter === prev.hasAfter &&
        nextTailId === prev.tailId
      ) {
        return s;
      }
      return {
        pages: {
          ...s.pages,
          [sessionId]: {
            ...prev,
            storeRev: nextStoreRev,
            totalCount: nextTotalCount,
            hasAfter: nextHasAfter,
            tailId: nextTailId,
          },
        },
      };
    });
  },

  setHistoryIndex(sessionId, index) {
    set((s) => ({
      historyIndexes: { ...s.historyIndexes, [sessionId]: index },
    }));
  },

  clearSession(sessionId) {
    set((s) => {
      if (!(sessionId in s.pages) && !(sessionId in s.historyIndexes)) return s;
      const nextPages = { ...s.pages };
      const nextIndexes = { ...s.historyIndexes };
      delete nextPages[sessionId];
      delete nextIndexes[sessionId];
      return { pages: nextPages, historyIndexes: nextIndexes };
    });
  },

  reset() {
    set({ pages: {}, historyIndexes: {} });
  },
}));

/** 该会话当前是否处于局部消息分页窗口（区别于全量水合数组）。 */
export function isPagedSessionWindow(sessionId: string): boolean {
  const page = useSessionPageStore.getState().pages[sessionId];
  return Boolean(page && (page.startIndex > 0 || page.hasBefore || page.hasAfter));
}

/** 该会话当前是否正在查看历史页（`hasAfter === true`，非最新尾页）。 */
export function isHistoricalPagedSessionWindow(sessionId: string): boolean {
  return useSessionPageStore.getState().pages[sessionId]?.hasAfter === true;
}

/**
 * 分页窗口下的 `turn.ended` 对账判定：
 *  - 当会话处于非尾页（`hasAfter === true`，用户在回看更早锚点）时，严禁被新回合强拉回尾部；
 *  - 当会话处于尾页且 `envelope.tailId` 与当前尾消息 id 不一致、或 `storeRev` 回退、或 `totalCount`
 *    与局部窗口尾端（`startIndex + localMessages.length`）错位时，返回 `'refresh-tail'` 刷新尾页；
 *  - 比较必须在 `noteEnvelopeMeta` 覆写 `pages[sessionId]` 之前完成。
 */
export function reconcilePagedTurnEnd(
  sessionId: string,
  localMessages: readonly UnifiedMessage[],
  meta: { storeRev?: number; totalCount?: number; tailId?: string | null },
): 'not-paged' | 'ok' | 'refresh-tail' {
  const page = useSessionPageStore.getState().pages[sessionId];
  if (!page || (!page.hasBefore && !page.hasAfter && page.startIndex === 0)) {
    return 'not-paged';
  }
  const viewingTail = !page.hasAfter;
  const prevStoreRev = page.storeRev;
  const prevStartIndex = page.startIndex;
  useSessionPageStore.getState().noteEnvelopeMeta(sessionId, meta);
  if (!viewingTail) return 'ok';
  const localTailId = localMessages.length > 0 ? localMessages[localMessages.length - 1]!.id : null;
  if (meta.tailId !== undefined && meta.tailId !== localTailId) {
    return 'refresh-tail';
  }
  if (meta.storeRev !== undefined && prevStoreRev > 0 && meta.storeRev < prevStoreRev) {
    return 'refresh-tail';
  }
  if (meta.totalCount !== undefined && prevStartIndex + localMessages.length !== meta.totalCount) {
    return 'refresh-tail';
  }
  return 'ok';
}
