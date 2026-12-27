/**
 * mobileTurnChanges — 移动端「本轮文件变更」窗口门禁、缺口分段与稳定引用 Hook。
 *
 * 从 `SessionPage.tsx`（390/400 分支）剥离：
 * - 仅消费 `SessionSummary` 合法字段（`chatMode === 'work' && Boolean(cwd) && typeof createdAt === 'number'`）；
 * - 旧桌面缺省 `createdAt` 时 fail-closed 返回空 `Map`（绝不用 `updatedAt` 冒充）；
 * - 按 `msgWindow.gap.start - msgWindow.start` 拆分连续段并分别调 `buildTurnPromptIds`，杜绝跨缺口错绑。
 */

import { useLayoutEffect, useMemo, useRef } from 'react';
import { buildTurnPromptIds } from '@shared/turnChanges';
import type { SessionSummary } from '../../rpc/protocol';
import type { MessageWindow } from '../messageWindow';

const EMPTY_TURN_PROMPT_IDS = new Map<string, string>();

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

  const gap = msgWindow.gap;
  if (!gap) {
    return buildTurnPromptIds(items, session.createdAt);
  }
  const splitIdx = gap.start - msgWindow.start;
  if (splitIdx <= 0 || splitIdx >= items.length) {
    return buildTurnPromptIds(items, session.createdAt);
  }
  const prefix = buildTurnPromptIds(items.slice(0, splitIdx), session.createdAt);
  const tail = buildTurnPromptIds(items.slice(splitIdx), session.createdAt);
  if (prefix.size === 0) return tail;
  if (tail.size === 0) return prefix;
  for (const [k, v] of tail) prefix.set(k, v);
  return prefix;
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
): Map<string, string> {
  const prevRef = useRef<Map<string, string>>(EMPTY_TURN_PROMPT_IDS);
  const next = useMemo(
    () => resolveMobileTurnPromptIds(session, msgWindow),
    [session, msgWindow],
  );
  const stabilized = mapsEqual(prevRef.current, next) ? prevRef.current : next;
  useLayoutEffect(() => {
    prevRef.current = stabilized;
  }, [stabilized]);
  return stabilized;
}
