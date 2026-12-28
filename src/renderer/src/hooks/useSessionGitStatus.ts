/**
 * useSessionGitStatus — 会话级轻量 Git 状态共享查询（无轮询）。
 *
 * 复用 createSharedKeyedQuery：同会话的 GitBranchChip / ChangesShipFooter / ChangesRailShipRow
 * 共享同一在途请求与缓存。在 commit/push 后、回合 busy→idle、changesRefreshTick、
 * worktreeDirtyNonce 及窗口重新聚焦（节流）时刷新。
 */

import { useEffect } from 'react';

import type { SessionGitStatus } from '@shared/gitShip';
import type { SessionWorktree } from '@shared/types';
import { BoundedLruCache } from '@shared/boundedCache';

/** 与 useWorktreeMergePrecheck 同源的 worktree 键序列化（覆盖 sourceRepo / branch / path）。 */
export function serializeGitWorktreeKey(worktree: SessionWorktree | undefined): string {
  if (!worktree) return '';
  return `${worktree.branch}|${worktree.entries.map((e) => `${e.sourceRepo}|${e.branch}|${e.path}`).join(';')}`;
}
import { externalRefreshBus } from '../lib/externalRefreshBus';
import { rlog } from '../log/logger';
import {
  createSharedKeyedQuery,
  type SharedKeyedQueryRefreshOptions,
  type SharedKeyedQuerySnapshot,
} from './createSharedKeyedQuery';

function isBusyStatus(status: string | undefined): boolean {
  return status === 'running' || status === 'awaiting' || status === 'starting';
}

const MAX_STATUS_ENTRIES = 12;
const FOCUS_THROTTLE_MS = 4_000;

interface EpochState {
  lastStatus: string | undefined;
  epoch: number;
  lastFocusAt: number;
}

const sessionEpochs = new BoundedLruCache<string, EpochState>({
  maxEntries: MAX_STATUS_ENTRIES,
  maxBytes: MAX_STATUS_ENTRIES,
  sizeOf: () => 1,
});

function advanceStatusEpoch(sessionId: string, status: string | undefined): number {
  const prev = sessionEpochs.get(sessionId);
  if (!prev) {
    sessionEpochs.set(sessionId, { lastStatus: status, epoch: 0, lastFocusAt: 0 });
    return 0;
  }
  const wasBusy = isBusyStatus(prev.lastStatus);
  const nowBusy = isBusyStatus(status);
  prev.lastStatus = status;
  if (wasBusy && !nowBusy) prev.epoch += 1;
  return prev.epoch;
}

function peekStatusEpoch(sessionId: string): number {
  return sessionEpochs.peek(sessionId)?.epoch ?? 0;
}

function buildRevisionKey(dirtyNonce: number, changesTick: number, turnEpoch: number, worktreeKey: string): string {
  return `${dirtyNonce}|${changesTick}|${turnEpoch}|${worktreeKey}`;
}

export const sessionGitStatusQuery = createSharedKeyedQuery<SessionGitStatus | null>({
  maxEntries: MAX_STATUS_ENTRIES,
  fetcher: async (sessionId) => {
    const fn = window.cyberslots?.gitSessionStatus;
    if (typeof fn !== 'function') return null;
    return fn(sessionId);
  },
  onError: (sessionId, err) => {
    rlog.error('chat', 'gitSessionStatus ipc failed', { sessionId }, err);
  },
  onEvict: (sessionId) => {
    sessionEpochs.delete(sessionId);
  },
});

export interface UseSessionGitStatusOptions {
  readonly enabled?: boolean;
  readonly status?: string;
  readonly dirtyNonce?: number;
  readonly changesRefreshTick?: number;
  readonly worktreeKey?: string;
}

export function useSessionGitStatus(
  sessionId: string | null | undefined,
  opts?: UseSessionGitStatusOptions,
): SharedKeyedQuerySnapshot<SessionGitStatus | null> {
  const enabled = opts?.enabled ?? true;
  const status = opts?.status;
  const dirtyNonce = opts?.dirtyNonce ?? 0;
  const changesTick = opts?.changesRefreshTick ?? 0;
  const worktreeKey = opts?.worktreeKey ?? '';
  const epoch = sessionId ? peekStatusEpoch(sessionId) : 0;
  const revisionKey = buildRevisionKey(dirtyNonce, changesTick, epoch, worktreeKey);

  const snapshot = sessionGitStatusQuery.use(sessionId, { enabled: false, revisionKey });

  useEffect(() => {
    if (!enabled || !sessionId) return;
    if (typeof window.cyberslots?.gitSessionStatus !== 'function') return;
    const nextEpoch = advanceStatusEpoch(sessionId, status);
    const nextRevisionKey = buildRevisionKey(dirtyNonce, changesTick, nextEpoch, worktreeKey);
    const current = sessionGitStatusQuery.peek(sessionId);
    if (current.settledRevision === nextRevisionKey) return;
    void sessionGitStatusQuery
      .refresh(sessionId, { revisionKey: nextRevisionKey })
      .catch(() => undefined);
  }, [sessionId, enabled, status, dirtyNonce, changesTick, worktreeKey]);

  useEffect(() => {
    if (!enabled || !sessionId) return;
    if (typeof window.cyberslots?.gitSessionStatus !== 'function') return;
    return externalRefreshBus.subscribe(
      (ev) => {
        if (ev.source !== 'focus') return;
        const now = Date.now();
        const entry = sessionEpochs.get(sessionId) ?? { lastStatus: status, epoch: 0, lastFocusAt: 0 };
        if (now - entry.lastFocusAt < FOCUS_THROTTLE_MS) return;
        entry.lastFocusAt = now;
        sessionEpochs.set(sessionId, entry);
        void sessionGitStatusQuery.refresh(sessionId, { trailing: true }).catch(() => undefined);
      },
      { attachDom: true },
    );
  }, [sessionId, enabled, status]);

  return snapshot;
}

export function refreshSessionGitStatus(
  sessionId: string,
  opts?: SharedKeyedQueryRefreshOptions,
): Promise<SessionGitStatus | null> {
  if (typeof window.cyberslots?.gitSessionStatus !== 'function') return Promise.resolve(null);
  return sessionGitStatusQuery.refresh(sessionId, opts);
}

export function invalidateSessionGitStatus(sessionId: string): void {
  sessionGitStatusQuery.invalidate(sessionId);
}

export function resetSessionGitStatusCacheForTest(): void {
  sessionGitStatusQuery.resetForTest();
  sessionEpochs.clear();
}
