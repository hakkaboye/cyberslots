/**
 * mobileHostCaches — 手机端按宿主+设备作用域分区的轻量 TTL 缓存。
 *
 * 覆盖：
 *  - `engines`（60s）
 *  - `worktree.pendingSummary`（15s）
 *  - `session.warmUp`（30s，按 sessionId）
 *  - `HomePage.createCache`（60s）
 *
 * 切宿主 / 解除配对 / 撤销（`'host-reset'`）全清；重连（`'reconnect'`）清 TTL 强制下轮刷新。
 */

import type { EngineInfo, RemoteProjectEntry, RemoteWorkspaceEntry, WorktreePendingSummary } from '../rpc/protocol';

export const MOBILE_ENGINES_TTL_MS = 60_000;
export const MOBILE_PENDING_SUMMARY_TTL_MS = 15_000;
export const MOBILE_WARM_UP_TTL_MS = 30_000;
export const MOBILE_HOME_CREATE_TTL_MS = 60_000;

export interface MobileHomeCreateCache {
  engines?: EngineInfo[];
  projects?: RemoteProjectEntry[];
  workspaces?: RemoteWorkspaceEntry[];
}

interface ScopedEntry<T> {
  hostKey: string;
  at: number;
  value: T;
}

let activeHostKey = '';
let enginesCache: ScopedEntry<EngineInfo[]> | null = null;
let pendingSummaryCache: ScopedEntry<WorktreePendingSummary> | null = null;
let homeCreateCache: ScopedEntry<MobileHomeCreateCache> | null = null;
const warmUpCache = new Map<string, { hostKey: string; at: number }>();

export function buildMobileHostKey(hostId: string | undefined | null, deviceId: string | undefined | null): string {
  return `${hostId ?? ''}\0${deviceId ?? ''}`;
}

export function setMobileHostCacheKey(hostKey: string): void {
  if (activeHostKey !== hostKey) {
    activeHostKey = hostKey;
    clearMobileHostCaches('host-reset');
  }
}

export function clearMobileHostCaches(reason: 'host-reset' | 'reconnect'): void {
  if (reason === 'host-reset') {
    enginesCache = null;
    pendingSummaryCache = null;
    homeCreateCache = null;
    warmUpCache.clear();
    return;
  }
  if (enginesCache) enginesCache.at = -Infinity;
  if (pendingSummaryCache) pendingSummaryCache.at = -Infinity;
  if (homeCreateCache) homeCreateCache.at = -Infinity;
  warmUpCache.clear();
}

export function readMobileEnginesCache(hostKey: string, now = Date.now()): EngineInfo[] | null {
  if (!enginesCache || enginesCache.hostKey !== hostKey) return null;
  if (now - enginesCache.at >= MOBILE_ENGINES_TTL_MS) return null;
  return enginesCache.value;
}

export function writeMobileEnginesCache(hostKey: string, engines: EngineInfo[], now = Date.now()): void {
  enginesCache = { hostKey, at: now, value: engines };
}

export function readMobilePendingSummaryCache(hostKey: string, now = Date.now()): WorktreePendingSummary | null {
  if (!pendingSummaryCache || pendingSummaryCache.hostKey !== hostKey) return null;
  if (now - pendingSummaryCache.at >= MOBILE_PENDING_SUMMARY_TTL_MS) return null;
  return pendingSummaryCache.value;
}

export function writeMobilePendingSummaryCache(
  hostKey: string,
  summary: WorktreePendingSummary,
  now = Date.now(),
): void {
  pendingSummaryCache = { hostKey, at: now, value: summary };
}

export function invalidateMobilePendingSummaryCache(): void {
  pendingSummaryCache = null;
}

export function readMobileHomeCreateCache(hostKey: string, now = Date.now()): {
  fresh: boolean;
  value: MobileHomeCreateCache;
} {
  if (!homeCreateCache || homeCreateCache.hostKey !== hostKey) {
    return { fresh: false, value: {} };
  }
  return {
    fresh: now - homeCreateCache.at < MOBILE_HOME_CREATE_TTL_MS,
    value: homeCreateCache.value,
  };
}

export function writeMobileHomeCreateCache(
  hostKey: string,
  patch: Partial<MobileHomeCreateCache>,
  now = Date.now(),
): void {
  const base = homeCreateCache && homeCreateCache.hostKey === hostKey ? homeCreateCache.value : {};
  homeCreateCache = {
    hostKey,
    at: now,
    value: { ...base, ...patch },
  };
}

export function shouldSendMobileWarmUp(hostKey: string, sessionId: string, now = Date.now()): boolean {
  const key = `${hostKey}\0${sessionId}`;
  const hit = warmUpCache.get(key);
  if (hit && hit.hostKey === hostKey && now - hit.at < MOBILE_WARM_UP_TTL_MS) return false;
  warmUpCache.delete(key);
  warmUpCache.set(key, { hostKey, at: now });
  while (warmUpCache.size > 128) {
    const oldest = warmUpCache.keys().next().value;
    if (oldest === undefined) break;
    warmUpCache.delete(oldest);
  }
  return true;
}
