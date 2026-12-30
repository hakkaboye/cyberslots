import type { EngineEvent, EngineEventEnvelope, PromptOrigin, UnifiedMessage } from '@shared/types';
import { withoutXAgentDispatchId } from '@shared/xagentDispatch';
import type { ChatState } from './chatStoreTypes';
import { syncPlanVisibilityMap } from './chatStorePlanVisibility';
import { isHistoricalPagedSessionWindow, isPagedSessionWindow } from './chatStorePageState';
import { rlog } from '../log/logger';

type SetFn = (fn: (s: ChatState) => Partial<ChatState>) => void;
type GetFn = () => ChatState;
type PendingState = Pick<ChatState, 'pendingMessages'>;

export function appendPendingMessage(state: PendingState, sessionId: string, message: UnifiedMessage): PendingState {
  return {
    pendingMessages: {
      ...(state.pendingMessages ?? {}),
      [sessionId]: [...(state.pendingMessages?.[sessionId] ?? []), message],
    },
  };
}

export function removePendingMessage(state: PendingState, sessionId: string, messageId: string): PendingState {
  const current = state.pendingMessages?.[sessionId] ?? [];
  if (!current.some((m) => m.id === messageId)) return state;
  return {
    pendingMessages: {
      ...(state.pendingMessages ?? {}),
      [sessionId]: current.filter((m) => m.id !== messageId),
    },
  };
}

export function confirmPendingMessages(state: PendingState, sessionId: string, persistedIds: ReadonlySet<string>): PendingState {
  return {
    pendingMessages: {
      ...(state.pendingMessages ?? {}),
      [sessionId]: (state.pendingMessages?.[sessionId] ?? []).filter((m) => !persistedIds.has(m.id)),
    },
  };
}

const missingAnchorHydrationTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function scheduleMissingAnchorHydration(get: GetFn, sessionId: string, afterId: string): void {
  if (missingAnchorHydrationTimers.has(sessionId)) return;
  const timer = setTimeout(() => {
    missingAnchorHydrationTimers.delete(sessionId);
    rlog.warn('chat', 'message op anchor missing; forcing authoritative hydration', { sessionId, afterId });
    get().hydrateSession(sessionId, { force: true });
  }, 50);
  missingAnchorHydrationTimers.set(sessionId, timer);
}

const deferredTailRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** `appendText` 命中带 `bodyRef` 延迟占位消息时防抖触发权威尾重拉（50ms 合并高频流式 delta，避免 IPC 风暴）。 */
export function scheduleDeferredTailRefresh(get: GetFn, sessionId: string): void {
  if (deferredTailRefreshTimers.has(sessionId)) return;
  const timer = setTimeout(() => {
    deferredTailRefreshTimers.delete(sessionId);
    if (!get().ui[sessionId]?.hydrated || isHistoricalPagedSessionWindow(sessionId)) return;
    if (isPagedSessionWindow(sessionId)) {
      void get().hydrateSessionPage(sessionId, { direction: 'tail' }).catch(() => undefined);
    } else {
      get().hydrateSession(sessionId, { force: true });
    }
  }, 250);
  deferredTailRefreshTimers.set(sessionId, timer);
}

export function triggerFoldResyncIfNeeded(get: GetFn, sessionId: string, eventType: EngineEvent['type'], resync?: true): void {
  if (!resync || !get().ui[sessionId]?.hydrated) return;
  rlog.warn('chat', 'message fold resync requested; rehydrate', { sessionId, type: eventType });
  get().hydrateSession(sessionId, { force: true });
}

type StreamDeltaEvent = Extract<EngineEvent, { type: 'text.delta' | 'thinking.delta' }>;

function isStreamDelta(event: EngineEvent): event is StreamDeltaEvent {
  return event.type === 'text.delta' || event.type === 'thinking.delta';
}

export function coalesceEngineEventEnvelopes(envelopes: EngineEventEnvelope[]): EngineEventEnvelope[] {
  const out: EngineEventEnvelope[] = [];
  for (const envelope of envelopes) {
    const prev = out[out.length - 1];
    const sameLane = (prev?.lane ?? 'session') === (envelope.lane ?? 'session');
    const sameEpoch = prev?.producerEpoch === envelope.producerEpoch;
    const prevSeq = prev?.seq;
    const prevSeqStart = prev?.seqStart ?? prevSeq;
    const nextSeq = envelope.seq;
    const nextSeqStart = envelope.seqStart ?? nextSeq;
    // 仅允许「双方均无序号」或「同代际且严格相邻 (nextSeqStart === prevSeq + 1)」合并：
    // 禁止把跳号（真丢帧）、畸形区间或有序/无序帧混并，否则会掩盖真实缺口。
    const contiguousSeqOk =
      sameEpoch &&
      ((prevSeq === undefined && nextSeq === undefined) ||
        (prevSeq !== undefined &&
          prevSeqStart !== undefined &&
          nextSeq !== undefined &&
          nextSeqStart !== undefined &&
          Number.isSafeInteger(prevSeq) &&
          Number.isSafeInteger(prevSeqStart) &&
          Number.isSafeInteger(nextSeq) &&
          Number.isSafeInteger(nextSeqStart) &&
          prevSeq >= prevSeqStart &&
          nextSeq >= nextSeqStart &&
          nextSeqStart === prevSeq + 1));
    if (
      prev &&
      sameLane &&
      contiguousSeqOk &&
      prev.sessionId === envelope.sessionId &&
      isStreamDelta(prev.event) &&
      isStreamDelta(envelope.event) &&
      prev.event.type === envelope.event.type &&
      prev.event.turnId === envelope.event.turnId
    ) {
      const ops = [...(prev.ops ?? []), ...(envelope.ops ?? [])];
      const digest = envelope.digest ?? prev.digest;
      const resync = prev.resync || envelope.resync;
      const lane = envelope.lane ?? prev.lane;
      const producerEpoch = envelope.producerEpoch ?? prev.producerEpoch;
      const seq = nextSeq;
      const seqStart = prevSeq !== undefined && seq !== undefined ? (prev.seqStart ?? prevSeq) : undefined;
      const runtimePatch = envelope.runtimePatch ?? prev.runtimePatch;
      const storeRev = envelope.storeRev ?? prev.storeRev;
      const totalCount = envelope.totalCount ?? prev.totalCount;
      const tailId = envelope.tailId !== undefined ? envelope.tailId : prev.tailId;
      const carry = {
        ...(lane !== undefined ? { lane } : {}),
        ...(producerEpoch !== undefined ? { producerEpoch } : {}),
        ...(seqStart !== undefined && seqStart !== seq ? { seqStart } : {}),
        ...(seq !== undefined ? { seq } : {}),
        ...(runtimePatch !== undefined ? { runtimePatch } : {}),
        ...(storeRev !== undefined ? { storeRev } : {}),
        ...(totalCount !== undefined ? { totalCount } : {}),
        ...(tailId !== undefined ? { tailId } : {}),
        ...(ops.length ? { ops } : {}),
        ...(digest ? { digest } : {}),
        ...(resync ? { resync: true as const } : {}),
      };
      if (prev.event.type === 'thinking.delta' && envelope.event.type === 'thinking.delta') {
        out[out.length - 1] = {
          sessionId: envelope.sessionId,
          ts: envelope.ts,
          event: {
            type: 'thinking.delta',
            turnId: envelope.event.turnId,
            text: prev.event.text + envelope.event.text,
            durationMs: envelope.event.durationMs ?? prev.event.durationMs,
          },
          ...carry,
        };
      } else {
        out[out.length - 1] = {
          sessionId: envelope.sessionId,
          ts: envelope.ts,
          event: {
            type: prev.event.type,
            turnId: envelope.event.turnId,
            text: prev.event.text + envelope.event.text,
          },
          ...carry,
        };
      }
      continue;
    }
    out.push(envelope);
  }
  return out;
}

export function applySessionDispatchAborted(
  set: SetFn,
  get: GetFn,
  payload: { sessionId: string; messageId?: string; origin: PromptOrigin },
): void {
  const { sessionId, messageId } = payload;
  if (payload.origin !== 'user') return;
  const ui = get().ui[sessionId];
  const pending = get().pendingMessages?.[sessionId] ?? [];
  if (!ui && pending.length === 0) return;
  const target = messageId
    ? pending.find((m) => m.kind === 'user' && m.id === messageId) ?? ui?.messages.find((m) => m.kind === 'user' && m.id === messageId)
    : undefined;
  if (messageId) {
    set((s) => removePendingMessage(s, sessionId, messageId));
    if (ui) {
      set((s) => {
        const curUi = s.ui[sessionId] ?? ui;
        const filtered = curUi.messages.filter((m) => m.id !== messageId);
        const nextPlanVisibility = syncPlanVisibilityMap(
          s.planVisibilityBySession,
          sessionId,
          curUi.messages,
          filtered,
        );
        return {
          ui: {
            ...s.ui,
            [sessionId]: { ...curUi, messages: filtered },
          },
          ...(nextPlanVisibility !== s.planVisibilityBySession
            ? { planVisibilityBySession: nextPlanVisibility }
            : {}),
        };
      });
    }
  }
  if (!target || target.kind !== 'user') return;
  const targetSelSig = (target.selections ?? []).map((s) => s.id).join('\0');
  if (
    (get().queues[sessionId] ?? []).some(
      (q) =>
        !q.steering &&
        q.text === target.text &&
        (q.selections ?? []).map((s) => s.id).join('\0') === targetSelSig,
    )
  ) {
    return;
  }
  set((s) => ({
    composerDrafts: {
      ...s.composerDrafts,
      [sessionId]: {
        text: target.text,
        attachments: target.attachments,
        selections: target.selections,
        xagentDispatch: withoutXAgentDispatchId(target.xagentDispatch),
        sessionLinks: target.sessionLinks,
        nonce: Date.now(),
      },
    },
  }));
}
