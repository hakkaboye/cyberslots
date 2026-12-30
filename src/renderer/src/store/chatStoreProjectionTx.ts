/**
 * desktopProjectionTx — 桌面渲染层批量事件归约事务与防风暴节流器（从 desktopEventProjector.ts 外拆）。
 *
 * 严格约束（v7.0 Final §C.4）：
 *   1. `refreshWorktreePending` 仅在存在未归档 worktree 会话时执行，并带 15s 尾沿节流；
 *   2. 批量信封内全部 `draftSessions` / `draftUi` / `draftPendingMessages` / `draftDispatching` /
 *      `draftDispatchAcked` / `draftEfforts` / `draftGoals` / `draftTurnRetry` 经单次 `set()` 原子提交；
 *   3. 全部活动状态读写（`turn.started` / `user.echo` / `turn.ended` / `session.status` / `noteActivity`）
 *      统一在 `postCommitEffects` 中严格按信封到达序执行，草稿态捕获的判定值（`freshUserBubble` /
 *      `digestMismatch` / `planPreviewMsgId`）提前冻结进闭包，消除跨阶段错序。
 */

import { shouldDeferTurnCompletion } from '@shared/backgroundTask';
import { hasRuntimePatchEventType, isBatchableUiEventType } from '@shared/engineEventPerfPolicy';
import { messagesDigest, type MessageOp } from '@shared/messageOps';
import type { RuntimeFoldWirePatch, SessionRuntimeFoldState } from '@shared/sessionRuntimeFold';
import {
  type EngineEvent,
  type EngineEventEnvelope,
  type GoalInfo,
  type KimiCatalogModel,
  type PermissionMode,
  type SessionMeta,
  type TurnRetryViewState,
  type UnifiedMessage,
} from '@shared/types';
import { rlog } from '../log/logger';
import { projectorPerfTracker } from '../log/perfMonitor';
import type { DesktopGetFn, DesktopProjectorHost, DesktopSetFn } from './desktopEventProjector';
import type { SessionUiState } from './chatStoreTypes';
import { syncPlanVisibilityMap, type SessionPlanVisibilityProjection } from './chatStorePlanVisibility';
import {
  isHistoricalPagedSessionWindow,
  isPagedSessionWindow,
  reconcilePagedTurnEnd,
  useSessionPageStore,
} from './chatStorePageState';
import { applyOpsWithFileToolTick, bumpFileToolTick } from './fileToolTick';
import {
  removePendingMessage as removePendingMessageFromState,
  scheduleDeferredTailRefresh,
} from './pendingMessages';
import { useWebAcceptStore } from './webAcceptStore';

export { applyOpsWithFileToolTick };

const WORKTREE_PENDING_THROTTLE_MS = 15_000;
const STATUS_SETTLING_IDLE = new Set<string>(['idle', 'error', 'closed']);
const TX_EXTRA_EVENT_TYPES = new Set<string>([
  'user.echo',
  'modes.update',
  'turn.started',
  'turn.ended',
  'session.status',
  'error',
]);

let lastWorktreePendingAt = 0;
let worktreePendingTimer: ReturnType<typeof setTimeout> | undefined;

export function resetWorktreePendingThrottleForTest(): void {
  lastWorktreePendingAt = 0;
  if (worktreePendingTimer !== undefined) {
    clearTimeout(worktreePendingTimer);
    worktreePendingTimer = undefined;
  }
}

export function scheduleThrottledWorktreePendingRefresh(get: DesktopGetFn): void {
  const hasWorktree = get().sessions.some((m) => Boolean(m.worktree) && !m.archived);
  if (!hasWorktree) return;
  const now = Date.now();
  const elapsed = now - lastWorktreePendingAt;
  if (elapsed >= WORKTREE_PENDING_THROTTLE_MS) {
    lastWorktreePendingAt = now;
    void get().refreshWorktreePending();
    return;
  }
  if (worktreePendingTimer !== undefined) return;
  worktreePendingTimer = setTimeout(() => {
    worktreePendingTimer = undefined;
    if (!get().sessions.some((m) => Boolean(m.worktree) && !m.archived)) return;
    lastWorktreePendingAt = Date.now();
    void get().refreshWorktreePending();
  }, WORKTREE_PENDING_THROTTLE_MS - elapsed);
}

export function isTxEligibleEnvelope(envelope: EngineEventEnvelope): boolean {
  if (envelope.resync) return false;
  return isBatchableUiEventType(envelope.event.type) || TX_EXTRA_EVENT_TYPES.has(envelope.event.type);
}

export interface DesktopProjectionTx {
  sessions?: SessionMeta[];
  ui: Record<string, SessionUiState>;
  planVisibilityBySession?: Record<string, SessionPlanVisibilityProjection | undefined>;
  pendingMessages?: Record<string, UnifiedMessage[]>;
  dispatching?: Record<string, boolean>;
  dispatchAcked?: Record<string, boolean>;
  efforts?: Record<string, string>;
  goals?: Record<string, GoalInfo | undefined>;
  turnRetry?: Record<string, TurnRetryViewState | undefined>;
  dirty: boolean;
  readonly postCommitEffects: Array<() => void>;
}

export function createDesktopProjectionTx(initialUi: Record<string, SessionUiState>): DesktopProjectionTx {
  return {
    ui: initialUi,
    dirty: false,
    postCommitEffects: [],
  };
}

export function commitDesktopProjectionTx(
  set: DesktopSetFn,
  tx: DesktopProjectionTx,
  baseUi: Record<string, SessionUiState>,
  onBeforePostCommitEffects?: () => void,
): void {
  if (tx.dirty) {
    set(() => ({
      ...(tx.sessions !== undefined ? { sessions: tx.sessions } : {}),
      ...(tx.ui !== baseUi ? { ui: tx.ui } : {}),
      ...(tx.planVisibilityBySession !== undefined ? { planVisibilityBySession: tx.planVisibilityBySession } : {}),
      ...(tx.pendingMessages !== undefined ? { pendingMessages: tx.pendingMessages } : {}),
      ...(tx.dispatching !== undefined ? { dispatching: tx.dispatching } : {}),
      ...(tx.dispatchAcked !== undefined ? { dispatchAcked: tx.dispatchAcked } : {}),
      ...(tx.efforts !== undefined ? { efforts: tx.efforts } : {}),
      ...(tx.goals !== undefined ? { goals: tx.goals } : {}),
      ...(tx.turnRetry !== undefined ? { turnRetry: tx.turnRetry } : {}),
    }));
  }
  onBeforePostCommitEffects?.();
  for (let i = 0; i < tx.postCommitEffects.length; i += 1) {
    tx.postCommitEffects[i]!();
  }
}

export interface ProjectionTxDeps {
  emptyUi: () => SessionUiState;
  touchActivity: (ui: SessionUiState, now: number) => SessionUiState;
  isMainOwnedQueueEvent: (event: EngineEvent) => boolean;
  isActivitySideEffectEvent: (event: EngineEvent) => boolean;
  resolveSessionPlanContext: (
    sessions: readonly SessionMeta[],
    sessionId: string,
    event: EngineEvent,
  ) => { planModeAllowed: boolean; fallbackPermissionMode: PermissionMode };
  resolveRuntimePatch: (
    ui: SessionUiState,
    event: EngineEvent,
    runtimePatch: RuntimeFoldWirePatch | undefined,
    planModeAllowed: boolean,
  ) => Partial<SessionRuntimeFoldState> | undefined;
  applyRuntimePatchToUi: (
    ui: SessionUiState,
    patch: Partial<SessionRuntimeFoldState>,
    planModeAllowed: boolean,
    fallbackPermissionMode: PermissionMode,
  ) => SessionUiState;
  mergeKimiCatalogFromRuntimePatch: (
    prev: readonly KimiCatalogModel[] | undefined,
    next: readonly KimiCatalogModel[] | undefined,
  ) => readonly KimiCatalogModel[] | undefined;
  kimiCatalogFromRuntimeUpdate: (event: EngineEvent) => readonly KimiCatalogModel[] | undefined;
  syncKimiRuntimeCatalog: (set: DesktopSetFn, catalog: readonly KimiCatalogModel[] | undefined) => void;
  applyLightweightProjections: (ui: SessionUiState, event: EngineEvent) => SessionUiState;
  findPendingRequest: (msgs: readonly UnifiedMessage[]) => SessionUiState['pendingRequest'];
  extractSessionCardSummary: (msgs: readonly UnifiedMessage[]) => SessionUiState['cardSummary'];
  scheduleMissingAnchorHydration: (get: DesktopGetFn, sessionId: string, afterId: string) => void;
  syncUsageContextWindow: (get: DesktopGetFn, set: DesktopSetFn, sessionId: string, modelId: string) => void;
  resolveActiveSessionViewMode: (
    get: DesktopGetFn,
    host: DesktopProjectorHost,
    sessionId: string,
  ) => 'chat' | 'zoom' | null;
  markActiveSessionRead: (sessionId: string, mode: 'chat' | 'zoom') => void;
  clearOverflowDismissIfResolved: (
    set: DesktopSetFn,
    get: DesktopGetFn,
    sessionId: string,
    usage?: { used: number; size: number },
    forceReset?: boolean,
  ) => void;
  clearDispatchAckRecord: (
    map: Record<string, boolean> | undefined,
    sessionId: string,
  ) => Record<string, boolean> | undefined;
  clearPromptDispatchEpoch: (sessionId: string) => void;
  applyLiveTailOps: (sessionId: string, ops: MessageOp[], hydrated: boolean) => void;
  hasPendingOrInFlightTail: (sessionId: string) => boolean;
  invalidateLiveTail: (sessionId: string) => void;
  invalidateLiveTailIfActive: (sessionId: string) => void;
}

/**
 * 单事务混批归约器：覆盖纯 UI 事件与 `user.echo`/`modes.update`/`turn.started`/`session.status`/`turn.ended`/`error`。
 * 全部 Zustand 草稿经单次 `set()` 原子提交；全部活动状态读写严格按信封到达序在 `postCommitEffects` 中执行。
 */
export function processProjectionTxBatch(
  set: DesktopSetFn,
  get: DesktopGetFn,
  host: DesktopProjectorHost,
  envelopes: readonly EngineEventEnvelope[],
  deps: ProjectionTxDeps,
): void {
  const initialState = get();
  const baseUi = initialState.ui;
  const tx = createDesktopProjectionTx(baseUi);
  const now = Date.now();
  const bumpedFileToolSessions = new Set<string>();
  const touchedHistorySessions = new Set<string>();
  interface PendingStreamRun {
    ops: MessageOp[];
    hydratedAtOps: boolean;
    lastTextDeltaTurnId?: number;
    lastTailId?: string;
    lastActivityEvent?: EngineEvent;
  }
  const pendingStreamBySession = new Map<string, PendingStreamRun>();
  let latestKimiCatalog: readonly KimiCatalogModel[] | undefined;

  const ensureUi = (sid: string): SessionUiState => tx.ui[sid] ?? deps.emptyUi();
  const writeUi = (sid: string, next: SessionUiState): void => {
    const prev = tx.ui[sid];
    if (prev === next) return;
    if (tx.ui === baseUi) tx.ui = { ...baseUi };
    tx.ui[sid] = next;
    tx.dirty = true;
  };
  const basePlanVisibility = initialState.planVisibilityBySession;
  const syncTxPlanVisibility = (
    sid: string,
    prevMsgs: readonly UnifiedMessage[],
    nextMsgs: readonly UnifiedMessage[],
    ops: readonly MessageOp[],
  ): void => {
    const curMap = tx.planVisibilityBySession ?? basePlanVisibility;
    const nextMap = syncPlanVisibilityMap(curMap, sid, prevMsgs, nextMsgs, { ops });
    if (nextMap !== curMap) {
      tx.planVisibilityBySession = nextMap;
      tx.dirty = true;
    }
  };
  const flushSessionStream = (sid: string): void => {
    const run = pendingStreamBySession.get(sid);
    if (!run) return;
    pendingStreamBySession.delete(sid);
    let nextUi = ensureUi(sid);
    if (run.ops.length > 0) {
      const prevMsgs = nextUi.messages;
      const prevTailId = prevMsgs[prevMsgs.length - 1]?.id;
      const pagedTailDrifted = Boolean(run.lastTailId && run.lastTailId !== prevTailId);
      let pagedTailRecoveryQueued = false;
      const applied = applyOpsWithFileToolTick(prevMsgs, run.ops, (op) => {
        if (!nextUi.hydrated || isHistoricalPagedSessionWindow(sid)) return;
        if (isPagedSessionWindow(sid)) {
          if (!pagedTailRecoveryQueued && (pagedTailDrifted || op.id === run.lastTailId)) {
            pagedTailRecoveryQueued = true;
            tx.postCommitEffects.push(() => {
              projectorPerfTracker.noteRehydrate('missingAnchor');
              void get().hydrateSessionPage(sid, { direction: 'tail' }).catch(() => undefined);
            });
          }
          return;
        }
        tx.postCommitEffects.push(() => {
          projectorPerfTracker.noteRehydrate('missingAnchor');
          deps.scheduleMissingAnchorHydration(get, sid, op.afterId ?? '');
        });
      });
      if (applied.hitDeferredAppendText && nextUi.hydrated && !isHistoricalPagedSessionWindow(sid)) {
        tx.postCommitEffects.push(() => scheduleDeferredTailRefresh(get, sid));
      }
      if (applied.fileToolChanged) bumpedFileToolSessions.add(sid);
      syncTxPlanVisibility(sid, prevMsgs, applied.messages, run.ops);
      nextUi = { ...nextUi, messages: applied.messages };
      writeUi(sid, nextUi);
      const opsCopy = run.ops;
      const hydratedAtOps = run.hydratedAtOps;
      tx.postCommitEffects.push(() => deps.applyLiveTailOps(sid, opsCopy, hydratedAtOps));
    }
    if (nextUi.hydrated || nextUi.messages.length > 0) {
      touchedHistorySessions.add(sid);
    }
    if (run.lastTextDeltaTurnId !== undefined) {
      const previewId = initialState.planPreview[sid];
      if (previewId) {
        const cur = nextUi.messages.find((m) => m.id === previewId);
        if (cur && cur.kind === 'text' && !cur.planDoc) {
          for (let i = nextUi.messages.length - 1; i >= 0; i -= 1) {
            const m = nextUi.messages[i]!;
            if (m.kind === 'text' && m.planDoc && m.turnId === run.lastTextDeltaTurnId) {
              const foundId = m.id;
              tx.postCommitEffects.push(() => get().setPlanPreview(sid, foundId));
              break;
            }
          }
        }
      }
    }
    if (run.lastActivityEvent) {
      const actEv = run.lastActivityEvent;
      tx.postCommitEffects.push(() => host.noteActivity(set, get, sid, actEv));
    }
  };
  const currentSessions = (): SessionMeta[] => tx.sessions ?? initialState.sessions;
  const writeSessions = (next: SessionMeta[]): void => {
    if (next === currentSessions()) return;
    tx.sessions = next;
    tx.dirty = true;
  };
  const currentDispatchAcked = (): Record<string, boolean> | undefined =>
    tx.dispatchAcked ?? initialState.dispatchAcked;
  const clearDraftDispatchAck = (sid: string): void => {
    const cur = currentDispatchAcked();
    const next = deps.clearDispatchAckRecord(cur, sid);
    if (next !== cur) {
      tx.dispatchAcked = next ?? {};
      tx.dirty = true;
    }
  };
  const draftSessionBusy = (sid: string): boolean => {
    const meta = currentSessions().find((m) => m.id === sid);
    if (meta && host.isBusyStatus(meta.status)) return true;
    if (initialState.sending?.[sid]) return true;
    const dispatching = tx.dispatching ?? initialState.dispatching;
    if (dispatching[sid]) return true;
    return Boolean(currentDispatchAcked()?.[sid]);
  };

  for (const envelope of envelopes) {
    const { sessionId, event, ops, digest, runtimePatch, storeRev, totalCount, tailId } = envelope;
    if (
      event.type !== 'turn.ended' &&
      (storeRev !== undefined || totalCount !== undefined || tailId !== undefined)
    ) {
      const revMeta = { storeRev, totalCount, tailId };
      tx.postCommitEffects.push(() => useSessionPageStore.getState().noteEnvelopeMeta(sessionId, revMeta));
    }
    const isQueueOnly = deps.isMainOwnedQueueEvent(event);
    const hasOps = Boolean(ops?.length);
    // 连续交错的纯流式增量（text.delta / thinking.delta）按会话聚合后单遍 applyOps，
    // 遇任意非纯流式事件先排空该会话缓冲区，严守单会话到达序与 1 pass/session 性能预算。
    const isPureStreamDelta =
      !isQueueOnly &&
      (event.type === 'text.delta' || event.type === 'thinking.delta') &&
      !hasRuntimePatchEventType(event.type);
    if (isPureStreamDelta) {
      let run = pendingStreamBySession.get(sessionId);
      if (
        event.type === 'text.delta' &&
        run?.lastTextDeltaTurnId !== undefined &&
        run.lastTextDeltaTurnId !== event.turnId
      ) {
        flushSessionStream(sessionId);
        run = undefined;
      }
      const nextUi = deps.touchActivity(ensureUi(sessionId), now);
      if (!run) {
        run = { ops: [], hydratedAtOps: Boolean(nextUi.hydrated) };
        pendingStreamBySession.set(sessionId, run);
      }
      if (hasOps) {
        for (const op of ops!) run.ops.push(op);
      }
      if (typeof tailId === 'string') run.lastTailId = tailId;
      if (event.type === 'text.delta') run.lastTextDeltaTurnId = event.turnId;
      if (deps.isActivitySideEffectEvent(event) && !(event.type === 'text.delta' && !event.text)) {
        run.lastActivityEvent = event;
      }
      writeUi(sessionId, nextUi);
      continue;
    }

    flushSessionStream(sessionId);

    if (event.type === 'user.echo' && event.messageId) {
      const prevPending = tx.pendingMessages ?? initialState.pendingMessages;
      const patched = removePendingMessageFromState({ pendingMessages: prevPending }, sessionId, event.messageId);
      if (patched.pendingMessages !== prevPending) {
        tx.pendingMessages = patched.pendingMessages;
        tx.dirty = true;
      }
    }

    let nextUi = deps.touchActivity(ensureUi(sessionId), now);
    if (hasOps) {
      const prevMsgs = nextUi.messages;
      const applied = applyOpsWithFileToolTick(prevMsgs, ops!, (op) => {
        if (!nextUi.hydrated || isHistoricalPagedSessionWindow(sessionId)) return;
        tx.postCommitEffects.push(() => {
          projectorPerfTracker.noteRehydrate('missingAnchor');
          if (isPagedSessionWindow(sessionId)) {
            void get().hydrateSessionPage(sessionId, { direction: 'tail' }).catch(() => undefined);
          } else {
            deps.scheduleMissingAnchorHydration(get, sessionId, op.afterId ?? '');
          }
        });
      });
      if (applied.hitDeferredAppendText && nextUi.hydrated && !isHistoricalPagedSessionWindow(sessionId)) {
        tx.postCommitEffects.push(() => scheduleDeferredTailRefresh(get, sessionId));
      }
      if (applied.fileToolChanged) bumpedFileToolSessions.add(sessionId);
      syncTxPlanVisibility(sessionId, prevMsgs, applied.messages, ops!);
      nextUi = { ...nextUi, messages: applied.messages };
      const hydratedAtOps = Boolean(nextUi.hydrated);
      const opsCopy = ops!;
      tx.postCommitEffects.push(() => deps.applyLiveTailOps(sessionId, opsCopy, hydratedAtOps));
    }

    if (!isQueueOnly && hasRuntimePatchEventType(event.type)) {
      const ctx = deps.resolveSessionPlanContext(currentSessions(), sessionId, event);
      const patch = deps.resolveRuntimePatch(nextUi, event, runtimePatch, ctx.planModeAllowed);
      latestKimiCatalog = deps.mergeKimiCatalogFromRuntimePatch(
        latestKimiCatalog,
        deps.kimiCatalogFromRuntimeUpdate(event),
      );
      if (patch) {
        nextUi = deps.applyRuntimePatchToUi(nextUi, patch, ctx.planModeAllowed, ctx.fallbackPermissionMode);
      }
    }
    if (!isQueueOnly) {
      nextUi = deps.applyLightweightProjections(nextUi, event);
    }

    if (nextUi.hydrated || nextUi.messages.length > 0) {
      touchedHistorySessions.add(sessionId);
    }
    if (isQueueOnly) {
      writeUi(sessionId, nextUi);
      continue;
    }

    switch (event.type) {
      case 'session.status': {
        const wasTurnBusy = draftSessionBusy(sessionId);
        const statusEnteringBusy = !wasTurnBusy && host.isBusyStatus(event.status);
        const statusSettlingIdle = STATUS_SETTLING_IDLE.has(event.status);
        if (statusEnteringBusy) {
          nextUi = { ...nextUi, turnStartedAt: now };
        } else if (statusSettlingIdle) {
          const nextPending = deps.findPendingRequest(nextUi.messages);
          if (nextUi.turnStartedAt !== undefined || nextUi.pendingRequest !== nextPending) {
            nextUi = { ...nextUi, turnStartedAt: undefined, pendingRequest: nextPending };
          }
        }
        writeUi(sessionId, nextUi);
        const settlesDispatchAck =
          event.status === 'running' ||
          event.status === 'awaiting' ||
          event.status === 'error' ||
          event.status === 'closed';
        if (settlesDispatchAck) {
          clearDraftDispatchAck(sessionId);
          tx.postCommitEffects.push(() => deps.clearPromptDispatchEpoch(sessionId));
        }
        const prevMeta = currentSessions().find((m) => m.id === sessionId);
        if (prevMeta && prevMeta.status !== event.status) {
          const updated = currentSessions().map((m) => (m.id === sessionId ? { ...m, status: event.status } : m));
          writeSessions(
            event.status === 'running' ? host.bumpSessionUpdatedAt(updated, sessionId) : updated,
          );
        }
        const hydratedSnap = Boolean(nextUi.hydrated);
        const statusVal = event.status;
        tx.postCommitEffects.push(() => {
          if (statusSettlingIdle) {
            const hadTurnEnded = host.activityTerminalSessions.has(sessionId);
            host.activityTerminalSessions.add(sessionId);
            host.clearActivity(set, get, sessionId);
            host.clearCancelling(set, sessionId);
            host.scheduleEvictHistories?.(set, get);
            scheduleThrottledWorktreePendingRefresh(get);
            if (!hydratedSnap && (statusVal === 'error' || !hadTurnEnded)) {
              deps.invalidateLiveTailIfActive(sessionId);
            }
          } else {
            host.activityTerminalSessions.delete(sessionId);
            if (statusVal === 'awaiting') {
              host.flushDeferredEvictHistories?.(set, get);
              if (!hydratedSnap && deps.hasPendingOrInFlightTail(sessionId)) {
                deps.invalidateLiveTail(sessionId);
              }
            }
          }
        });
        break;
      }
      case 'modes.update': {
        writeUi(sessionId, nextUi);
        const ctx = deps.resolveSessionPlanContext(currentSessions(), sessionId, event);
        const planMode = ctx.planModeAllowed ? event.planMode : false;
        writeSessions(
          currentSessions().map((m) =>
            m.id === sessionId ? { ...m, permissionMode: event.current, planMode } : m,
          ),
        );
        break;
      }
      case 'models.update': {
        writeUi(sessionId, nextUi);
        writeSessions(
          currentSessions().map((m) => (m.id === sessionId ? { ...m, modelId: event.current } : m)),
        );
        const modelId = event.current;
        tx.postCommitEffects.push(() => deps.syncUsageContextWindow(get, set, sessionId, modelId));
        break;
      }
      case 'usage.update': {
        writeUi(sessionId, nextUi);
        const resetOverflow = event.origin === 'compaction-reset';
        const usageSnap = resetOverflow ? undefined : { used: event.used, size: event.size };
        tx.postCommitEffects.push(() =>
          deps.clearOverflowDismissIfResolved(set, get, sessionId, usageSnap, resetOverflow),
        );
        break;
      }
      case 'turn.started': {
        writeUi(sessionId, nextUi);
        const msgs = nextUi.messages;
        const last = msgs[msgs.length - 1];
        const freshUserBubble = Boolean(last && last.kind === 'user' && last.turnId === -1);
        const hydratedSnap = Boolean(nextUi.hydrated);
        const turnId = event.turnId;
        tx.postCommitEffects.push(() => {
          if (!hasOps && !hydratedSnap && deps.hasPendingOrInFlightTail(sessionId)) {
            deps.invalidateLiveTail(sessionId);
          }
          useWebAcceptStore.getState().anchorTurn(sessionId, turnId, freshUserBubble);
          host.noteActivity(set, get, sessionId, event);
        });
        break;
      }
      case 'user.echo': {
        writeUi(sessionId, nextUi);
        tx.postCommitEffects.push(() => host.noteActivity(set, get, sessionId, event));
        break;
      }
      case 'turn.ended': {
        const explicitStop =
          event.userStopped === true ||
          event.stopReason === 'error' ||
          event.stopReason === 'cancelled' ||
          event.stopReason === 'interrupted';
        const deferCompletion =
          !explicitStop &&
          (event.completionDeferred === true ||
            shouldDeferTurnCompletion({
              stopReason: event.stopReason,
              userStopped: event.userStopped,
              backgroundPending: event.backgroundPending,
              bgAlive: nextUi.bgPending?.alive,
              bgPending: nextUi.bgPending?.pending,
              tasks: nextUi.backgroundTasks?.tasks,
            }));
        const activeView = deps.resolveActiveSessionViewMode(get, host, sessionId);
        const active = activeView !== null;
        const clearInterrupted = activeView === 'chat';
        const prevMeta = currentSessions().find((m) => m.id === sessionId);
        const retryInFlight = host.turnErrorRetryInFlight(event.stopReason, initialState.turnRetry[sessionId]);
        const unread = retryInFlight
          ? false
          : event.userStopped === true
            ? false
            : deferCompletion && event.stopReason !== 'error'
              ? false
              : !active;
        const completedAt = deferCompletion ? undefined : Date.now();
        clearDraftDispatchAck(sessionId);
        writeSessions(
          host.bumpSessionUpdatedAt(
            currentSessions().map((m) =>
              m.id === sessionId
                ? {
                    ...m,
                    unread,
                    interrupted: clearInterrupted ? undefined : m.interrupted,
                    ...(completedAt !== undefined ? { completedAt } : {}),
                  }
                : m,
            ),
            sessionId,
          ),
        );
        const nextPending = deps.findPendingRequest(nextUi.messages);
        const nextSummary = nextUi.hydrated ? deps.extractSessionCardSummary(nextUi.messages) : undefined;
        const nextPlan = nextSummary ? nextSummary.plan : nextUi.planProgress;
        if (
          nextUi.turnStartedAt !== undefined ||
          nextUi.pendingRequest !== nextPending ||
          nextSummary !== undefined ||
          nextUi.cardSummary !== undefined
        ) {
          nextUi = {
            ...nextUi,
            turnStartedAt: undefined,
            pendingRequest: nextPending,
            ...(nextSummary
              ? { cardSummary: nextSummary, planProgress: nextPlan }
              : { cardSummary: undefined }),
          };
        }
        writeUi(sessionId, nextUi);
        const pagedMode = isPagedSessionWindow(sessionId);
        const digestMismatch = Boolean(
          !pagedMode && digest && nextUi.hydrated && messagesDigest(nextUi.messages) !== digest,
        );
        const turnEndRevMeta = { storeRev, totalCount, tailId };
        const committedMsgsSnap = nextUi.messages;
        let planPreviewMsgId: string | undefined;
        if (nextUi.modes.planMode === true && event.stopReason !== 'error') {
          for (let i = nextUi.messages.length - 1; i >= 0; i -= 1) {
            const m = nextUi.messages[i]!;
            if (m.kind === 'text' && m.turnId === event.turnId && m.planDoc) {
              planPreviewMsgId = m.id;
              break;
            }
          }
        }
        const shouldMarkRead = Boolean(
          activeView && (!deferCompletion || prevMeta?.unread || (clearInterrupted && prevMeta?.interrupted)),
        );
        const turnId = event.turnId;
        tx.postCommitEffects.push(() => {
          const latestTurn = host.activityLatestTurn.get(sessionId);
          if (latestTurn === undefined || turnId >= latestTurn) {
            host.activityTerminalSessions.add(sessionId);
            host.clearActivity(set, get, sessionId);
          }
          useWebAcceptStore.getState().settleTurn(sessionId, turnId);
          host.clearCancelling(set, sessionId);
          if (shouldMarkRead && activeView) {
            deps.markActiveSessionRead(sessionId, activeView);
          }
          deps.clearPromptDispatchEpoch(sessionId);
          if (pagedMode && nextUi.hydrated) {
            const verdict = reconcilePagedTurnEnd(sessionId, committedMsgsSnap, turnEndRevMeta);
            if (verdict === 'refresh-tail') {
              void get().hydrateSessionPage(sessionId, { direction: 'tail' }).catch(() => undefined);
            }
          } else if (digestMismatch) {
            projectorPerfTracker.noteRehydrate('digestMismatch');
            rlog.warn('chat', 'message view digest mismatch; rehydrate', { sessionId });
            get().hydrateSession(sessionId, { force: true });
          }
          if (planPreviewMsgId) {
            get().setPlanPreview(sessionId, planPreviewMsgId);
          }
          host.scheduleEvictHistories?.(set, get);
        });
        break;
      }
      case 'error': {
        writeUi(sessionId, nextUi);
        const hydratedSnap = Boolean(nextUi.hydrated);
        tx.postCommitEffects.push(() => {
          host.noteActivity(set, get, sessionId, event);
          if (!hasOps && !hydratedSnap) deps.invalidateLiveTailIfActive(sessionId);
        });
        break;
      }
      default: {
        writeUi(sessionId, nextUi);
        if (event.type === 'text.delta') {
          const previewId = initialState.planPreview[sessionId];
          if (previewId) {
            const cur = nextUi.messages.find((m) => m.id === previewId);
            if (cur && cur.kind === 'text' && !cur.planDoc) {
              for (let i = nextUi.messages.length - 1; i >= 0; i -= 1) {
                const m = nextUi.messages[i]!;
                if (m.kind === 'text' && m.planDoc && m.turnId === event.turnId) {
                  const foundId = m.id;
                  tx.postCommitEffects.push(() => get().setPlanPreview(sessionId, foundId));
                  break;
                }
              }
            }
          }
        }
        if (deps.isActivitySideEffectEvent(event)) {
          tx.postCommitEffects.push(() => host.noteActivity(set, get, sessionId, event));
        }
      }
    }
  }

  for (const sid of [...pendingStreamBySession.keys()]) {
    flushSessionStream(sid);
  }
  commitDesktopProjectionTx(set, tx, baseUi, () => {
    for (const sid of touchedHistorySessions) host.touchHistory(sid);
  });
  for (const sid of bumpedFileToolSessions) bumpFileToolTick(sid);
  deps.syncKimiRuntimeCatalog(set, latestKimiCatalog);
}
