/**
 * messageHistoryIndex — 全史轻索引构建与有界 LRU 缓存（全异步零同步 FS）。
 *
 * 为分页模式下的 TurnRail 目录、未完成 PlanWidget、跨引擎切换前错误降噪与赛马锚点提供
 * O(1) 轻量结构，不拉取整份消息体也不污染 `MessageStore.states`。
 */

import { BoundedLruCache } from '@shared/boundedCache';
import { collectPreSwitchErrorIds } from '@shared/engineSwitch';
import {
  MessagePageError,
  type HistoryTurnOutlineItem,
  type MessageHistoryIndex,
  type PendingPlanAnchor,
  type RaceAnchorItem,
} from '@shared/messagePage';
import { computePlanVisibilitySnapshot } from '@shared/planVisibility';
import { isTurnQuestionMessage } from '@shared/turnOutline';
import { isRaceResultMessage, type UnifiedMessage } from '@shared/types';

import { deriveUserPinLabel } from './messageBodySidecar';

export interface MessageHistoryIndexHost {
  readonly isDeleting: (sessionId: string) => boolean;
  readonly deleteGenOf?: (sessionId: string) => number;
  readonly stateGenOf?: (sessionId: string) => number;
  readonly hasPendingEvict?: (sessionId: string) => boolean;
  readonly revFloorOf?: (sessionId: string) => number;
  readonly awaitPendingEvict?: (sessionId: string) => Promise<void>;
  readonly beginColdRead?: (sessionId: string) => { readonly abortedByDelete: boolean; done: () => void };
  readonly peekResident: (sessionId: string) => { messages: readonly UnifiedMessage[]; rev: number } | undefined;
  readonly readMessagesStampAsync: (sessionId: string) => Promise<string | undefined>;
  readonly readMessagesColdAsync: (
    sessionId: string,
  ) => Promise<{ messages: UnifiedMessage[]; stamp: string; resident: boolean; degraded?: boolean }>;
}

interface CachedHistoryIndexEntry {
  readonly stamp: string;
  readonly index: MessageHistoryIndex;
}

const HISTORY_INDEX_CACHE_MAX_ENTRIES = 64;
const HISTORY_INDEX_CACHE_MAX_BYTES = 8 * 1024 * 1024;

function estimateHistoryIndexBytes(entry: CachedHistoryIndexEntry): number {
  const idx = entry.index;
  return (
    256 +
    idx.turns.length * 160 +
    idx.preSwitchErrorIds.length * 48 +
    idx.raceAnchors.length * 96 +
    (idx.pendingPlan ? idx.pendingPlan.entries.length * 96 : 0)
  );
}

/** 纯函数：由权威消息数组单次 O(N) 扫描构建全史轻索引（复用 `@shared/turnOutline` 提问判据，契约 202）。 */
export function buildMessageHistoryIndex(
  sessionId: string,
  messages: readonly UnifiedMessage[],
  storeRev: number,
): MessageHistoryIndex {
  const turns: HistoryTurnOutlineItem[] = [];
  const raceAnchors: RaceAnchorItem[] = [];
  let latestTurnId = 0;

  let curTurn:
    | {
        turnId: number;
        userMsgId?: string;
        firstMsgId: string;
        lastMsgId: string;
        msgStartIndex: number;
        msgEndIndex: number;
        messageCount: number;
        createdAt: number;
        pinLabel?: string;
        selectionCount?: number;
        hasError?: boolean;
        hasPlan?: boolean;
      }
    | undefined;

  const flushTurn = (): void => {
    if (!curTurn) return;
    turns.push({ ...curTurn });
    curTurn = undefined;
  };

  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (m.turnId > latestTurnId) latestTurnId = m.turnId;

    if (isRaceResultMessage(m)) {
      raceAnchors.push({
        id: m.id,
        raceId: m.raceResult.raceId,
        turnId: m.turnId,
        msgIndex: i,
        delivered: m.raceResult.delivered,
      });
    }

    const isQuestion = isTurnQuestionMessage(m);
    const startsNewTurn =
      !curTurn ||
      isQuestion ||
      (m.turnId > 0 && curTurn.turnId > 0 && m.turnId !== curTurn.turnId);

    if (startsNewTurn) {
      flushTurn();
      const pinLabel = isQuestion && m.kind === 'user' ? deriveUserPinLabel(m) : undefined;
      const selectionCount = isQuestion && m.kind === 'user' ? (m.selectionCount ?? m.selections?.length) : undefined;
      curTurn = {
        turnId: m.turnId,
        ...(isQuestion ? { userMsgId: m.id } : {}),
        firstMsgId: m.id,
        lastMsgId: m.id,
        msgStartIndex: i,
        msgEndIndex: i,
        messageCount: 1,
        createdAt: m.createdAt,
        ...(pinLabel ? { pinLabel } : {}),
        ...(selectionCount && selectionCount > 0 ? { selectionCount } : {}),
        ...(m.kind === 'error' ? { hasError: true } : {}),
        ...(m.kind === 'plan' ? { hasPlan: true } : {}),
      };
    } else if (curTurn) {
      curTurn.lastMsgId = m.id;
      curTurn.msgEndIndex = i;
      curTurn.messageCount += 1;
      if (m.turnId > 0 && curTurn.turnId === 0) curTurn.turnId = m.turnId;
      if (m.kind === 'error') curTurn.hasError = true;
      if (m.kind === 'plan') curTurn.hasPlan = true;
    }
  }
  flushTurn();

  const planSnap = computePlanVisibilitySnapshot(messages);
  let latestPlan: PendingPlanAnchor | undefined;
  let pendingPlan: PendingPlanAnchor | undefined;
  if (planSnap.latestPlan) {
    const msgIndex = messages.lastIndexOf(planSnap.latestPlan);
    latestPlan = {
      id: planSnap.latestPlan.id,
      turnId: planSnap.latestPlan.turnId,
      msgIndex: msgIndex >= 0 ? msgIndex : messages.length - 1,
      entries: planSnap.latestPlan.entries,
      ...(planSnap.latestPlan.sessionLevel ? { sessionLevel: true } : {}),
    };
    if (planSnap.latestPlan.entries.some((e) => e.status !== 'completed')) {
      pendingPlan = latestPlan;
    }
  }

  const preSwitchErrorIds = [...collectPreSwitchErrorIds(messages)];

  return {
    sessionId,
    storeRev,
    totalCount: messages.length,
    tailId: messages.length > 0 ? messages[messages.length - 1]!.id : null,
    latestTurnId,
    turns,
    ...(pendingPlan ? { pendingPlan } : {}),
    ...(latestPlan ? { latestPlan } : {}),
    planCurrentTurnId: planSnap.currentTurnId,
    preSwitchErrorIds,
    raceAnchors,
  };
}

function normalizeColdStamp(raw: string): string {
  return raw.endsWith('|0') ? raw.slice(0, -2) : raw;
}

export class MessageHistoryIndexService {
  private readonly cache = new BoundedLruCache<string, CachedHistoryIndexEntry>({
    maxEntries: HISTORY_INDEX_CACHE_MAX_ENTRIES,
    maxBytes: HISTORY_INDEX_CACHE_MAX_BYTES,
    sizeOf: (_key, entry) => estimateHistoryIndexBytes(entry),
  });

  invalidate(sessionId: string): void {
    this.cache.delete(sessionId);
  }

  clear(): void {
    this.cache.clear();
  }

  async readAsync(host: MessageHistoryIndexHost, sessionId: string): Promise<MessageHistoryIndex> {
    const coldRev = (): number => host.revFloorOf?.(sessionId) ?? 0;
    const coldToken = host.beginColdRead?.(sessionId);

    try {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const delGen = host.deleteGenOf?.(sessionId) ?? 0;
        const stateGenAtStart = host.stateGenOf?.(sessionId) ?? 0;
        const deletedSince = (): boolean =>
          coldToken?.abortedByDelete === true ||
          host.isDeleting(sessionId) ||
          (host.deleteGenOf?.(sessionId) ?? 0) !== delGen;

        if (deletedSince()) {
          return buildMessageHistoryIndex(sessionId, [], coldRev());
        }

        const resident = host.peekResident(sessionId);
        if (resident) {
          const stamp = `r${resident.rev}`;
          const hit = this.cache.get(sessionId);
          if (hit && hit.stamp === stamp) return hit.index;
          const index = buildMessageHistoryIndex(sessionId, resident.messages, resident.rev);
          if (!deletedSince()) this.cache.set(sessionId, { stamp, index });
          return index;
        }

        if (host.hasPendingEvict?.(sessionId) && host.awaitPendingEvict) {
          await host.awaitPendingEvict(sessionId);
          if (deletedSince()) return buildMessageHistoryIndex(sessionId, [], coldRev());
          continue;
        }

        const diskStamp = await host.readMessagesStampAsync(sessionId);
        if (deletedSince()) return buildMessageHistoryIndex(sessionId, [], coldRev());
        if (
          host.peekResident(sessionId) ||
          host.hasPendingEvict?.(sessionId) ||
          (host.stateGenOf?.(sessionId) ?? 0) !== stateGenAtStart
        ) {
          continue;
        }
        if (diskStamp && !diskStamp.startsWith('r')) {
          const coldStamp = normalizeColdStamp(diskStamp.startsWith('c:') ? diskStamp : `c:${diskStamp}`);
          const hit = this.cache.get(sessionId);
          if (hit && hit.stamp === coldStamp && hit.index.storeRev >= coldRev()) return hit.index;
        }

        const cold = await host.readMessagesColdAsync(sessionId);
        if (deletedSince()) {
          return buildMessageHistoryIndex(sessionId, [], coldRev());
        }
        const postResident = host.peekResident(sessionId);
        if (postResident) {
          const stamp = `r${postResident.rev}`;
          const index = buildMessageHistoryIndex(sessionId, postResident.messages, postResident.rev);
          if (!deletedSince()) this.cache.set(sessionId, { stamp, index });
          return index;
        }
        if (host.hasPendingEvict?.(sessionId) || (host.stateGenOf?.(sessionId) ?? 0) !== stateGenAtStart) {
          continue;
        }
        if (cold.degraded) {
          throw new MessagePageError(
            'COLD_READ_DEGRADED',
            `Cold history index read degraded for session ${sessionId}`,
          );
        }
        const storeRev = coldRev();
        const stamp = normalizeColdStamp(cold.stamp.startsWith('c:') ? cold.stamp : `c:${cold.stamp}`);
        const index = buildMessageHistoryIndex(sessionId, cold.messages, storeRev);
        if (!deletedSince()) {
          this.cache.set(sessionId, { stamp, index });
        }
        return index;
      }

      if (coldToken?.abortedByDelete === true || host.isDeleting(sessionId)) {
        return buildMessageHistoryIndex(sessionId, [], coldRev());
      }
      const fallbackResident = host.peekResident(sessionId);
      if (fallbackResident) {
        return buildMessageHistoryIndex(sessionId, fallbackResident.messages, fallbackResident.rev);
      }
      throw new MessagePageError(
        'COLD_READ_DEGRADED',
        `Cold history index read conflicted after retries for session ${sessionId}`,
      );
    } finally {
      coldToken?.done();
    }
  }
}
