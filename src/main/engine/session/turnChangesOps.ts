/**
 * turnChangesOps — 会话级只读「本轮文件变更」应用层校验与委托。
 *
 * 从 `sessionLifecycleOpsCoordinator.ts`（395/400 分支）剥离，保持协调器零新增分支。
 */

import {
  isValidTurnChangesMessageId,
  type TurnChangesResult,
  type TurnChangesSummaryResult,
  type TurnFileDiffResult,
} from '@shared/turnChanges';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { isHiddenDerivedSession } from '@shared/sessionPolicy';
import { isAbsolutePath } from '../../util/pathFlavor';
import { isPathWithinPhysical } from '../../util/pathIdentity';
import type { ChangeTracker } from '../changeTracker';
import type { MessageStore } from '../messageStore';
import type { LiveSession } from './sessionTypes';

export interface TurnChangesOpsHost {
  readonly sessions: Map<string, LiveSession>;
  readonly changes: Partial<Pick<ChangeTracker, 'turnChanges' | 'turnChangesSummary' | 'turnFileDiff'>>;
  readonly messageStore: Partial<Pick<MessageStore, 'getHydratedSync' | 'getHydratedAsync'>>;
  effectiveWorkspaceRoots: (meta: SessionMeta) => string[];
  getMessages?: (sessionId: string) => readonly UnifiedMessage[];
}

function isTurnChangesEligible(meta: SessionMeta | undefined): meta is SessionMeta {
  return Boolean(
    meta &&
      meta.chatMode === 'work' &&
      !meta.sidechat &&
      !isHiddenDerivedSession(meta) &&
      meta.cwd,
  );
}

function emptyTurnChanges(messageId: string): TurnChangesResult {
  return {
    status: 'no-snapshot',
    messageId,
    files: [],
    totalAdds: 0,
    totalDels: 0,
  };
}

function isInsideEffectiveRoots(absPath: string, roots: readonly string[]): boolean {
  for (const root of roots) {
    if (isPathWithinPhysical(absPath, root)) return true;
  }
  return false;
}

async function resolveMessageCreatedAt(
  host: TurnChangesOpsHost,
  sessionId: string,
  messageId: string,
): Promise<number | undefined> {
  const fromMemory = host.getMessages?.(sessionId) ?? host.messageStore.getHydratedSync?.(sessionId);
  if (fromMemory) {
    const found = fromMemory.find((m) => m.kind === 'user' && m.id === messageId);
    if (found) return found.createdAt;
  }
  if (host.messageStore.getHydratedAsync) {
    const hydrated = await host.messageStore.getHydratedAsync(sessionId);
    const found = hydrated?.find((m) => m.kind === 'user' && m.id === messageId);
    if (found) return found.createdAt;
  }
  return undefined;
}

export async function runSessionTurnChanges(
  host: TurnChangesOpsHost,
  sessionId: string,
  messageId: string,
): Promise<TurnChangesResult> {
  const safeId = typeof messageId === 'string' ? messageId : '';
  if (!isValidTurnChangesMessageId(messageId)) return emptyTurnChanges(safeId);
  const meta = host.sessions.get(sessionId)?.meta;
  if (!isTurnChangesEligible(meta) || !host.changes.turnChanges) return emptyTurnChanges(messageId);
  return host.changes.turnChanges(sessionId, meta.cwd, messageId, () =>
    resolveMessageCreatedAt(host, sessionId, messageId),
  );
}

export async function runSessionTurnChangesSummary(
  host: TurnChangesOpsHost,
  sessionId: string,
): Promise<TurnChangesSummaryResult> {
  const meta = host.sessions.get(sessionId)?.meta;
  if (!isTurnChangesEligible(meta) || !host.changes.turnChangesSummary) return { messageIds: [] };
  return host.changes.turnChangesSummary(sessionId, meta.cwd);
}

export async function runSessionTurnFileDiff(
  host: TurnChangesOpsHost,
  sessionId: string,
  messageId: string,
  rawPath: string,
): Promise<TurnFileDiffResult> {
  const safePath = typeof rawPath === 'string' ? rawPath : '';
  if (!isValidTurnChangesMessageId(messageId) || !safePath || safePath.includes('\0')) {
    return { path: safePath, before: null, after: null, missing: 'file-not-in-turn' };
  }
  const meta = host.sessions.get(sessionId)?.meta;
  if (!isTurnChangesEligible(meta) || !host.changes.turnFileDiff) {
    return { path: safePath, before: null, after: null, missing: 'no-snapshot' };
  }
  if (!isAbsolutePath(safePath)) {
    return { path: safePath, before: null, after: null, missing: 'outside-root' };
  }
  const roots = host.effectiveWorkspaceRoots(meta);
  if (!isInsideEffectiveRoots(safePath, roots)) {
    return { path: safePath, before: null, after: null, missing: 'outside-root' };
  }
  return host.changes.turnFileDiff(sessionId, meta.cwd, messageId, safePath, {
    resolveCreatedAt: () => resolveMessageCreatedAt(host, sessionId, messageId),
  });
}
