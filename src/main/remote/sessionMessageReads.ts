/**
 * sessionMessageReads — 远程会话消息只读切片与回合目录提取叶子模块（契约 448 / 452）。
 *
 * 承载 `session.getMessages`、`session.getMessagesTail`、`session.getTurnOutline`
 * 的参数校验与消息投影计算；会话可见性守卫仍留在 `RpcHandler` 门面统一把关，
 * 本模块无反向依赖（防 D7 环）。
 */

import type { RemoteMessage, RemoteTurnOutlineResult } from '@shared/remote';
import {
  MAX_TAIL_REFRESH_BYTES,
  MAX_TAIL_REFRESH_IDS,
  MAX_TAIL_REFRESH_IDS_RAW,
  MAX_TAIL_REFRESH_ID_LEN,
  estimateRemotePayloadBytes,
  isMutableMessage,
} from '@shared/remoteMessageRefresh';
import { sliceInheritedHistory } from '@shared/raceContext';
import { collectTurnOutline } from '@shared/turnOutline';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { RemoteError } from './deviceRegistry';
import { toRemoteMessages } from './settingsProjection';

/** 零分支外拆：`RemoteService.getActiveStreamSnapshots` 优先复用调用方预读消息，封死同步 `getMessages` 旁路。 */
export function resolveStreamSnapshotMsgs(
  sessions: { getMessages?: (sessionId: string) => UnifiedMessage[] },
  sessionId: string,
  meta: SessionMeta | undefined,
  preloadedMsgs?: readonly UnifiedMessage[],
): UnifiedMessage[] {
  const raw = preloadedMsgs ?? sessions.getMessages?.(sessionId) ?? [];
  return sliceInheritedHistory(raw as UnifiedMessage[], meta?.forkSeedCount);
}

/** 零分支外拆：`RemoteService.buildRuntimeView` 支持预读 `usageFallback`（始终保持 `lastUsageSnapshot` 优先，`null` 跳过同步读盘）。 */
export function resolveRuntimeUsageFallback(
  sessions: {
    usageSnapshotFor: (sessionId: string) => { used: number; size: number } | undefined;
    liveUsageSnapshotFor?: (sessionId: string) => { used: number; size: number } | undefined;
  },
  sessionId: string,
  opts?: { preloadedUsageFallback?: { used: number; size: number } | null },
): { used: number; size: number } | undefined {
  if (opts && opts.preloadedUsageFallback !== undefined) {
    const live = sessions.liveUsageSnapshotFor?.(sessionId);
    if (live && live.size > 0) return live;
    return opts.preloadedUsageFallback ?? undefined;
  }
  return sessions.usageSnapshotFor(sessionId);
}

/** session.getMessages：按 beforeId 锚点或 offset/limit 切片投影。
 *  提供 beforeId 时服务端直接定位锚点下标并切紧邻前页（连同锚点返回供校验），
 *  同时回传真实 start 下标以自愈活跃流式/重排带来的下标漂移；锚点已被压缩/回退
 *  移除时返回 anchorMissing: true 供客户端立刻重对齐尾窗。 */
export function sliceRemoteMessages(
  all: UnifiedMessage[],
  params: Record<string, unknown>,
  lang: 'zh' | 'en',
): { total: number; start?: number; anchorMissing?: true; items: RemoteMessage[] } {
  let offset = 0;
  if (params.offset !== undefined) {
    if (typeof params.offset !== 'number' || !Number.isInteger(params.offset) || params.offset < 0) {
      throw new RemoteError(-32602, 'invalid_params: offset');
    }
    offset = params.offset;
  }
  let limit = 50;
  if (params.limit !== undefined) {
    if (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 500) {
      throw new RemoteError(-32602, 'invalid_params: limit');
    }
    limit = params.limit;
  }
  if (params.beforeId !== undefined) {
    if (typeof params.beforeId !== 'string' || !params.beforeId || params.beforeId.length > 128) {
      throw new RemoteError(-32602, 'invalid_params: beforeId');
    }
    const anchorIdx = all.findIndex((m) => m.id === params.beforeId);
    if (anchorIdx < 0) {
      return { total: all.length, anchorMissing: true, items: [] };
    }
    const olderCount = Math.max(0, limit - 1);
    const sliceStart = Math.max(0, anchorIdx - olderCount);
    return {
      total: all.length,
      start: sliceStart,
      items: toRemoteMessages(all.slice(sliceStart, anchorIdx + 1), lang),
    };
  }
  return { total: all.length, items: toRemoteMessages(all.slice(offset, offset + limit), lang) };
}

export interface TailMessagesResult {
  total: number;
  items: RemoteMessage[];
  refreshed?: RemoteMessage[];
  remainingRefreshIds?: string[];
}

function parseTailRefreshParams(params: Record<string, unknown>): {
  refreshIds: string[];
  refreshSettledOnly: boolean;
} | null {
  if (params.refreshSettledOnly !== undefined && typeof params.refreshSettledOnly !== 'boolean') {
    throw new RemoteError(-32602, 'invalid_params: refreshSettledOnly');
  }
  const refreshSettledOnly = params.refreshSettledOnly === true;
  if (params.refreshIds === undefined) return null;
  const raw = params.refreshIds;
  if (!Array.isArray(raw) || raw.length > MAX_TAIL_REFRESH_IDS_RAW) {
    throw new RemoteError(-32602, 'invalid_params: refreshIds');
  }
  const seen = new Set<string>();
  const refreshIds: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const id = raw[i];
    if (typeof id !== 'string' || !id || id.length > MAX_TAIL_REFRESH_ID_LEN) {
      throw new RemoteError(-32602, 'invalid_params: refreshIds');
    }
    if (seen.has(id)) continue;
    seen.add(id);
    if (refreshIds.length < MAX_TAIL_REFRESH_IDS) refreshIds.push(id);
  }
  return { refreshIds, refreshSettledOnly };
}

/**
 * 尾窗定向刷新共享投影内核（`session.getMessagesTail` 与 `race.messages(tail:true)` 同源共用）：
 *  - 仅回传不在当前尾窗 `tailRaw` 内的目标消息（避免重复下发）；
 *  - `refreshSettledOnly: true` 时跳过服务端仍活跃/未定态消息，常规高频 `refetch` 零大卡重下，
 *    一旦转终态则立即随当前 1-RTT 响应带回（终态卡已被契约 225 自动 defer 到 ~2KB）；
 *  - 单帧 `refreshed` 遵循 `MAX_TAIL_REFRESH_BYTES`（2 MiB）估算预算，保证至少推进 1 条，
 *    溢出 ID 通过 `remainingRefreshIds` 交由客户端按批续拉。
 */
export function resolveTailRefreshedSlice(
  all: readonly UnifiedMessage[],
  tailRaw: readonly UnifiedMessage[],
  params: Record<string, unknown>,
  lang: 'zh' | 'en',
  project: (messages: UnifiedMessage[], lang: 'zh' | 'en') => RemoteMessage[] = toRemoteMessages,
  maxBytes: number = MAX_TAIL_REFRESH_BYTES,
): { refreshed: RemoteMessage[]; remainingRefreshIds?: string[] } | undefined {
  const parsed = parseTailRefreshParams(params);
  if (!parsed) return undefined;
  if (parsed.refreshIds.length === 0) return { refreshed: [] };

  const tailIds = new Set<string>();
  for (let i = 0; i < tailRaw.length; i += 1) tailIds.add(tailRaw[i]!.id);

  const wantedIds = parsed.refreshIds.filter((id) => !tailIds.has(id));
  if (wantedIds.length === 0) return { refreshed: [] };

  const wantedSet = new Set(wantedIds);
  const byId = new Map<string, UnifiedMessage>();
  for (let i = 0; i < all.length && byId.size < wantedSet.size; i += 1) {
    const m = all[i]!;
    if (wantedSet.has(m.id)) byId.set(m.id, m);
  }

  const eligible: UnifiedMessage[] = [];
  for (let i = 0; i < wantedIds.length; i += 1) {
    const raw = byId.get(wantedIds[i]!);
    if (!raw) continue;
    if (parsed.refreshSettledOnly && isMutableMessage(raw)) continue;
    eligible.push(raw);
  }

  const refreshed: RemoteMessage[] = [];
  const remainingRefreshIds: string[] = [];
  let accBytes = 0;
  for (let i = 0; i < eligible.length; i += 1) {
    const projected = project([eligible[i]!], lang)[0];
    if (!projected) continue;
    const itemBytes = estimateRemotePayloadBytes(projected);
    if (refreshed.length > 0 && accBytes + itemBytes > maxBytes) {
      for (let j = i; j < eligible.length; j += 1) {
        remainingRefreshIds.push(eligible[j]!.id);
      }
      break;
    }
    refreshed.push(projected);
    accBytes += itemBytes;
  }

  return remainingRefreshIds.length > 0 ? { refreshed, remainingRefreshIds } : { refreshed };
}

/** session.getMessagesTail：一次返回 total、尾部 limit 条投影及可选窗外定向刷新项。 */
export function tailRemoteMessages(
  all: UnifiedMessage[],
  params: Record<string, unknown>,
  lang: 'zh' | 'en',
): TailMessagesResult {
  let limit = 80;
  if (params.limit !== undefined) {
    if (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 500) {
      throw new RemoteError(-32602, 'invalid_params: limit');
    }
    limit = params.limit;
  }
  const count = Math.min(limit, all.length);
  const tailRaw = all.slice(all.length - count);
  const refreshSlice = resolveTailRefreshedSlice(all, tailRaw, params, lang, toRemoteMessages);
  return {
    total: all.length,
    items: toRemoteMessages(tailRaw, lang),
    ...(refreshSlice ?? {}),
  };
}

/** session.getTurnOutline：提炼全会话轻量回合目录（sidechat 自动跳过 fork 种子前缀）。 */
export function buildRemoteTurnOutline(
  all: UnifiedMessage[],
  forkSeedCount = 0,
): RemoteTurnOutlineResult {
  const seed = forkSeedCount > 0 ? Math.min(forkSeedCount, all.length) : 0;
  const scoped = seed > 0 ? all.slice(seed) : all;
  const items = collectTurnOutline(scoped).map((it) =>
    seed > 0 ? { ...it, msgIndex: it.msgIndex + seed } : it,
  );
  return { totalMessages: all.length, items };
}
