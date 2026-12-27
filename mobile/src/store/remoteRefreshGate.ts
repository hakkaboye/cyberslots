/**
 * remoteRefreshGate — 手机端 `remoteStore` 刷新单飞、2s 冷却与自动/手动隔离闸（从 remoteStore.ts 外拆）。
 *
 * 严格约束（v7.0 Final §C.2）：
 *  - `refreshSessions` / `refreshDigests` 单飞 + 2s 冷却 + 互相退避；
 *  - `manual` / `paired` 绝不复用在途 `automatic` `refreshAllInFlight`；
 *  - 切宿主/撤销时 `resetRefreshGate()` 立即归零。
 */

import { clearMobileHostCaches } from '../services/mobileHostCaches';

export const REFRESH_COOLDOWN_MS = 2_000;

export interface RefreshGateState {
  refreshSessionsInFlight: Promise<void> | null;
  refreshDigestsInFlight: Promise<void> | null;
  lastSessionsAt: number;
  lastDigestsAt: number;
  refreshAllInFlight: Promise<boolean> | null;
  refreshAllInFlightAutomatic: boolean;
  refreshAllInFlightSet: Set<Promise<boolean>>;
}

const state: RefreshGateState = {
  refreshSessionsInFlight: null,
  refreshDigestsInFlight: null,
  lastSessionsAt: 0,
  lastDigestsAt: 0,
  refreshAllInFlight: null,
  refreshAllInFlightAutomatic: false,
  refreshAllInFlightSet: new Set(),
};

export function runCoalescedSessionsRefresh(run: () => Promise<void>, opts?: { force?: boolean }): Promise<void> {
  if (!opts?.force && state.refreshSessionsInFlight) return state.refreshSessionsInFlight;
  const now = Date.now();
  if (!opts?.force && now - state.lastSessionsAt < REFRESH_COOLDOWN_MS) return Promise.resolve();
  state.lastSessionsAt = now;
  const p = Promise.resolve()
    .then(run)
    .finally(() => {
      if (state.refreshSessionsInFlight === p) state.refreshSessionsInFlight = null;
    });
  state.refreshSessionsInFlight = p;
  return p;
}

export function runCoalescedDigestsRefresh(run: () => Promise<void>, opts?: { force?: boolean }): Promise<void> {
  if (!opts?.force && state.refreshDigestsInFlight) return state.refreshDigestsInFlight;
  const now = Date.now();
  if (!opts?.force && now - state.lastDigestsAt < REFRESH_COOLDOWN_MS) return Promise.resolve();
  state.lastDigestsAt = now;
  const p = Promise.resolve()
    .then(run)
    .finally(() => {
      if (state.refreshDigestsInFlight === p) state.refreshDigestsInFlight = null;
    });
  state.refreshDigestsInFlight = p;
  return p;
}

/** 仅当本次是 automatic 且在途也是 automatic 时复用；manual / paired 恒另起新轮。 */
export function getReusableRefreshAllFlight(automatic: boolean): Promise<boolean> | null {
  if (automatic && state.refreshAllInFlight && state.refreshAllInFlightAutomatic) {
    return state.refreshAllInFlight;
  }
  return null;
}

export function trackRefreshAllFlight(p: Promise<boolean>, automatic: boolean): void {
  state.refreshAllInFlightSet.add(p);
  state.refreshAllInFlight = p;
  state.refreshAllInFlightAutomatic = automatic;
}

export function releaseRefreshAllFlight(p: Promise<boolean>): void {
  state.refreshAllInFlightSet.delete(p);
  if (state.refreshAllInFlight === p) {
    state.refreshAllInFlight = null;
    state.refreshAllInFlightAutomatic = false;
  }
}

export function hasRefreshAllInFlight(): boolean {
  return state.refreshAllInFlightSet.size > 0;
}

export function resetRefreshGate(hostResetReason?: 'host-reset' | 'reconnect'): void {
  state.lastSessionsAt = 0;
  state.lastDigestsAt = 0;
  if (hostResetReason !== 'reconnect') {
    state.refreshSessionsInFlight = null;
    state.refreshDigestsInFlight = null;
    state.refreshAllInFlight = null;
    state.refreshAllInFlightAutomatic = false;
    state.refreshAllInFlightSet.clear();
  }
  if (hostResetReason) clearMobileHostCaches(hostResetReason);
}

/** 仅将当前会话本地 unread 清零（取代 visitSessionMarkRead 冗余 refreshSessions）。 */
export function patchSessionUnreadFalse<T extends { id: string; unread?: boolean }>(
  sessions: readonly T[],
  sessionId: string,
): T[] | null {
  const idx = sessions.findIndex((s) => s.id === sessionId);
  if (idx < 0 || !sessions[idx]!.unread) return null;
  const next = sessions.slice();
  next[idx] = { ...next[idx]!, unread: false };
  return next;
}
