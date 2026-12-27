/** 赛马角色消息的分页与继承边界投影；RPC 门面只做一行委托。 */
import { sliceInheritedHistory } from '@shared/raceContext';
import type { RemoteMessage, RemoteStreamSnapshot } from '@shared/remote';
import type { SessionManager } from '../engine/SessionManager';
import type { UnifiedMessage } from '@shared/types';
import { defaultColdReadScheduler } from './coldReadScheduler';
import { RemoteError } from './deviceRegistry';
import { raceRoleMessages } from './raceProjection';
import { resolveTailRefreshedSlice, type TailMessagesResult } from './sessionMessageReads';

export function assertRaceMessageVisible(sessions: SessionManager, sessionId: string, messageId: string): void {
  const visible = raceRoleMessages(sessions, sessionId).messages;
  if (!visible.some((m) => m.id === messageId)) throw new RemoteError(4000, 'message_not_found');
}

export async function readRaceMessages(
  sessions: SessionManager,
  sessionId: string,
  params: Record<string, unknown>,
  lang: 'zh' | 'en',
  project: (messages: UnifiedMessage[], lang: 'zh' | 'en') => RemoteMessage[],
  opts?: {
    signal?: AbortSignal;
    captureLive?: (rawMsgs: readonly UnifiedMessage[]) => { stream?: RemoteStreamSnapshot; thinking?: RemoteStreamSnapshot } | undefined;
  },
): Promise<TailMessagesResult & { stream?: RemoteStreamSnapshot; thinking?: RemoteStreamSnapshot }> {
  let offset = 0;
  if (params.offset !== undefined) {
    if (typeof params.offset !== 'number' || !Number.isInteger(params.offset) || params.offset < 0) throw new RemoteError(-32602, 'invalid_params: offset');
    offset = params.offset;
  }
  let limit = 120;
  if (params.limit !== undefined) {
    if (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 500) throw new RemoteError(-32602, 'invalid_params: limit');
    limit = params.limit;
  }
  const hasColdRead = typeof sessions.readMessagesColdAsync === 'function';
  let lastDegraded = false;
  for (let attempt = 0; attempt < (hasColdRead ? 3 : 1); attempt += 1) {
    const meta = sessions.metaOf?.(sessionId);
    const preStamp =
      typeof sessions.readMessagesStampAsync === 'function'
        ? await sessions.readMessagesStampAsync(sessionId)
        : undefined;
    let rawMsgs: UnifiedMessage[];
    let degraded = false;
    if (hasColdRead) {
      const cold = await defaultColdReadScheduler.schedule(
        'foreground',
        () => sessions.readMessagesColdAsync(sessionId),
        { signal: opts?.signal },
      );
      rawMsgs = cold.messages;
      degraded = Boolean(cold.degraded);
    } else {
      rawMsgs = raceRoleMessages(sessions, sessionId).messages;
    }
    const all = hasColdRead ? sliceInheritedHistory(rawMsgs, meta?.forkSeedCount) : rawMsgs;
    // 在读取 postStamp 之前把未切片原数组 rawMsgs 传给 getActiveStreamSnapshots。
    const live = params.tail === true ? opts?.captureLive?.(rawMsgs) : undefined;
    const postStamp =
      typeof sessions.readMessagesStampAsync === 'function'
        ? await sessions.readMessagesStampAsync(sessionId)
        : undefined;
    if (degraded || (preStamp !== undefined && postStamp !== preStamp)) {
      lastDegraded = degraded;
      if (attempt < 2) continue;
      throw new RemoteError(5001, lastDegraded ? 'session_messages_degraded' : 'session_messages_unstable');
    }
    if (params.tail === true) {
      const tailRaw = all.slice(-limit);
      const refreshSlice = resolveTailRefreshedSlice(all, tailRaw, params, lang, project);
      return {
        total: all.length,
        items: project(tailRaw, lang),
        ...(refreshSlice ?? {}),
        ...(live?.stream ? { stream: live.stream } : {}),
        ...(live?.thinking ? { thinking: live.thinking } : {}),
      };
    }
    const items = all.slice(offset, offset + limit);
    return { total: all.length, items: project(items, lang) };
  }
  throw new RemoteError(5001, lastDegraded ? 'session_messages_degraded' : 'session_messages_unstable');
}
