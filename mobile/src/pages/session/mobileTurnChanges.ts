/**
 * mobileTurnChanges — 移动端「本轮文件变更」窗口门禁、缺口分段与稳定引用 Hook。
 *
 * 从 `SessionPage.tsx`（390/400 分支）剥离：
 * - 仅消费 `SessionSummary` 合法字段（`chatMode === 'work' && Boolean(cwd) && typeof createdAt === 'number'`）；
 * - 旧桌面缺省 `createdAt` 时 fail-closed 返回空 `Map`（绝不用 `updatedAt` 冒充）；
 * - 按 `msgWindow.gap.start - msgWindow.start` 拆分连续段并分别调 `buildTurnPromptIds`，杜绝跨缺口错绑。
 */

import { useLayoutEffect, useMemo, useRef, useState, useEffect } from 'react';
import {
  buildTurnPromptIds,
  filterTurnPromptIds,
  normalizeTurnChangesSummaryResult,
  stringSetsEqual,
  type TurnChangesSummaryResult,
} from '@shared/turnChanges';
import type { SessionSummary } from '../../rpc/protocol';
import type { MessageWindow } from '../messageWindow';

const EMPTY_TURN_PROMPT_IDS = new Map<string, string>();
const EMPTY_CHANGED_IDS: ReadonlySet<string> = new Set();

export type TurnChangesSummaryFetcher = (sessionId: string) => Promise<TurnChangesSummaryResult | null>;

export interface MobileTurnDiffTarget {
  sessionId: string;
  messageId: string;
  path: string;
}

export function activeTurnDiffFor(
  target: MobileTurnDiffTarget | null,
  sessionId: string,
): { messageId: string; path: string } | null {
  if (!target || target.sessionId !== sessionId) return null;
  return { messageId: target.messageId, path: target.path };
}

export function resolveMobileTurnPromptIds(
  session: Pick<SessionSummary, 'id' | 'chatMode' | 'cwd' | 'createdAt'> | undefined,
  msgWindow: MessageWindow,
  changedPromptIds?: ReadonlySet<string>,
): Map<string, string> {
  if (
    !session ||
    session.chatMode !== 'work' ||
    !session.cwd ||
    typeof session.createdAt !== 'number' ||
    msgWindow.sessionId !== session.id
  ) {
    return EMPTY_TURN_PROMPT_IDS;
  }
  const items = msgWindow.items;
  if (items.length === 0) return EMPTY_TURN_PROMPT_IDS;

  const filter = (raw: Map<string, string>): Map<string, string> =>
    changedPromptIds ? filterTurnPromptIds(raw, changedPromptIds) : raw;

  const gap = msgWindow.gap;
  if (!gap) {
    return filter(buildTurnPromptIds(items, session.createdAt));
  }
  const splitIdx = gap.start - msgWindow.start;
  if (splitIdx <= 0 || splitIdx >= items.length) {
    return filter(buildTurnPromptIds(items, session.createdAt));
  }
  const prefix = buildTurnPromptIds(items.slice(0, splitIdx), session.createdAt);
  const tail = buildTurnPromptIds(items.slice(splitIdx), session.createdAt);
  if (prefix.size === 0) return filter(tail);
  if (tail.size === 0) return filter(prefix);
  for (const [k, v] of tail) prefix.set(k, v);
  return filter(prefix);
}

function mapsEqual(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

export function useMobileTurnPromptIds(
  session: Pick<SessionSummary, 'id' | 'chatMode' | 'cwd' | 'createdAt'> | undefined,
  msgWindow: MessageWindow,
  refreshTick = 0,
  fetchSummary?: TurnChangesSummaryFetcher,
): Map<string, string> {
  const sessionId = session?.id ?? '';
  const eligible = Boolean(
    session &&
      session.chatMode === 'work' &&
      session.cwd &&
      typeof session.createdAt === 'number' &&
      msgWindow.sessionId === session.id,
  );
  const genRef = useRef(0);
  const [summaryState, setSummaryState] = useState<{ sessionId: string; ids: ReadonlySet<string> }>({
    sessionId,
    ids: EMPTY_CHANGED_IDS,
  });

  useEffect(() => {
    if (!eligible || !sessionId) {
      genRef.current += 1;
      setSummaryState((prev) =>
        prev.sessionId === sessionId && prev.ids.size === 0 ? prev : { sessionId, ids: EMPTY_CHANGED_IDS },
      );
      return;
    }
    if (!fetchSummary) return;

    const gen = ++genRef.current;
    void fetchSummary(sessionId)
      .then((res) => {
        if (gen !== genRef.current) return;
        const next = normalizeTurnChangesSummaryResult(res);
        setSummaryState((prev) => {
          if (prev.sessionId === sessionId && stringSetsEqual(prev.ids, next)) return prev;
          return { sessionId, ids: next };
        });
      })
      .catch(() => {
        if (gen !== genRef.current) return;
        setSummaryState((prev) => (prev.sessionId === sessionId ? prev : { sessionId, ids: EMPTY_CHANGED_IDS }));
      });
  }, [sessionId, eligible, refreshTick, fetchSummary]);

  const changedIds =
    eligible && summaryState.sessionId === sessionId ? summaryState.ids : EMPTY_CHANGED_IDS;
  const prevRef = useRef<Map<string, string>>(EMPTY_TURN_PROMPT_IDS);
  const next = useMemo(
    () => resolveMobileTurnPromptIds(session, msgWindow, changedIds),
    [session, msgWindow, changedIds],
  );
  const stabilized = mapsEqual(prevRef.current, next) ? prevRef.current : next;
  useLayoutEffect(() => {
    prevRef.current = stabilized;
  }, [stabilized]);
  return stabilized;
}
