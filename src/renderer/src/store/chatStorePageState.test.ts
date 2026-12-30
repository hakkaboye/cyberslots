// @vitest-environment jsdom
/**
 * chatStorePageState.test.ts — Phase 2 分页窗口状态与 `storeRev` / `tailId` 对账回归单测。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import {
  isPagedSessionWindow,
  reconcilePagedTurnEnd,
  useSessionPageStore,
} from './chatStorePageState';
import { processProjectionTxBatch, type ProjectionTxDeps } from './chatStoreProjectionTx';
import type { DesktopProjectorHost } from './desktopEventProjector';
import type { ChatState, SessionUiState } from './chatStoreTypes';

function msg(id: string, turnId = 1): UnifiedMessage {
  return { id, kind: 'text', turnId, text: `msg-${id}`, streaming: false, createdAt: 1000 + turnId };
}

afterEach(() => {
  useSessionPageStore.getState().reset();
  vi.restoreAllMocks();
});

describe('chatStorePageState · 分页窗口与 storeRev/tailId 对账', () => {
  it('全量加载页（startIndex=0, !hasBefore, !hasAfter）不算局部 paged 窗口，返回 not-paged 沿用 digest 对账', () => {
    const sid = 's-full';
    useSessionPageStore.getState().setPage(sid, {
      sessionId: sid,
      storeRev: 5,
      totalCount: 2,
      startIndex: 0,
      endIndex: 2,
      hasBefore: false,
      hasAfter: false,
      messages: [msg('m1', 1), msg('m2', 2)],
      approxBytes: 120,
    });
    expect(isPagedSessionWindow(sid)).toBe(false);
    expect(reconcilePagedTurnEnd(sid, [msg('m1', 1), msg('m2', 2)], { storeRev: 6, tailId: 'm2' })).toBe('not-paged');
  });

  it('尾页分页窗口（hasBefore=true, hasAfter=false）：tailId 匹配返 ok，tailId 漂移返 refresh-tail', () => {
    const sid = 's-tail';
    const pageMsgs = [msg('m99', 10), msg('m100', 10)];
    useSessionPageStore.getState().setPage(sid, {
      sessionId: sid,
      storeRev: 10,
      totalCount: 100,
      startIndex: 98,
      endIndex: 100,
      hasBefore: true,
      hasAfter: false,
      messages: pageMsgs,
      approxBytes: 240,
    });
    expect(isPagedSessionWindow(sid)).toBe(true);

    expect(reconcilePagedTurnEnd(sid, pageMsgs, { storeRev: 11, totalCount: 100, tailId: 'm100' })).toBe('ok');
    expect(reconcilePagedTurnEnd(sid, pageMsgs, { storeRev: 12, totalCount: 101, tailId: 'm101' })).toBe('refresh-tail');
    expect(useSessionPageStore.getState().pages[sid]?.storeRev).toBe(12);
    expect(useSessionPageStore.getState().pages[sid]?.totalCount).toBe(101);
  });

  it('历史锚点页（hasAfter=true）：新回合 turn.ended 不强拉回尾部，仅推进 storeRev/totalCount', () => {
    const sid = 's-anchor';
    const anchorMsgs = [msg('m40', 4), msg('m41', 4)];
    useSessionPageStore.getState().setPage(sid, {
      sessionId: sid,
      storeRev: 20,
      totalCount: 100,
      startIndex: 39,
      endIndex: 41,
      hasBefore: true,
      hasAfter: true,
      messages: anchorMsgs,
      approxBytes: 240,
    });
    expect(reconcilePagedTurnEnd(sid, anchorMsgs, { storeRev: 25, totalCount: 105, tailId: 'm105' })).toBe('ok');
    expect(useSessionPageStore.getState().pages[sid]?.storeRev).toBe(25);
    expect(useSessionPageStore.getState().pages[sid]?.hasAfter).toBe(true);
  });

  it('processProjectionTxBatch：分页尾页遇到页外锚点 op 不触发 missingAnchor 全量重水合，turn.ended 按 tailId 走尾页刷新', () => {
    const sid = 's-tx-paged';
    const tailMsgs = [msg('m99', 10), msg('m100', 10)];
    useSessionPageStore.getState().setPage(sid, {
      sessionId: sid,
      storeRev: 30,
      totalCount: 100,
      startIndex: 98,
      endIndex: 100,
      hasBefore: true,
      hasAfter: false,
      messages: tailMsgs,
      approxBytes: 200,
    });

    const hydrateSession = vi.fn();
    const hydrateSessionPage = vi.fn().mockResolvedValue(null);
    const scheduleMissingAnchorHydration = vi.fn();
    const emptyUi = (): SessionUiState => ({
      messages: [],
      models: { current: 'm', available: [] },
      modes: { current: 'default', available: ['default'], planMode: false },
      commands: [],
    });

    let state = {
      sessions: [{ id: sid, status: 'running', archived: false }],
      ui: {
        [sid]: {
          ...emptyUi(),
          messages: tailMsgs,
          hydrated: true,
        },
      },
      pendingMessages: {},
      dispatching: {},
      dispatchAcked: {},
      efforts: {},
      goals: {},
      turnRetry: {},
      sending: {},
      planPreview: {},
      planVisibilityBySession: {},
      hydrateSession,
      hydrateSessionPage,
      refreshWorktreePending: vi.fn().mockResolvedValue(undefined),
      setPlanPreview: vi.fn(),
    } as unknown as ChatState;

    const set = (fn: Partial<ChatState> | ((s: ChatState) => Partial<ChatState>)): void => {
      const patch = typeof fn === 'function' ? fn(state) : fn;
      state = { ...state, ...patch };
    };
    const get = () => state;
    const host = {
      mutateUi: vi.fn(),
      removePendingMessage: vi.fn(),
      clearCancelling: vi.fn(),
      isBusyStatus: (st: string | undefined) => st === 'running',
      sessionTurnBusy: () => false,
      stampTurnStart: vi.fn(),
      bumpSessionUpdatedAt: (s: ChatState['sessions']) => s,
      clearActivity: vi.fn(),
      noteActivity: vi.fn(),
      touchHistory: vi.fn(),
      persistDismissMap: vi.fn(),
      towerDismissKey: 'k',
      activityTerminalSessions: new Set<string>(),
      activityLatestTurn: new Map<string, number>(),
      turnErrorRetryInFlight: () => false,
    } as unknown as DesktopProjectorHost;

    const deps: ProjectionTxDeps = {
      emptyUi,
      touchActivity: (ui) => ui,
      isMainOwnedQueueEvent: () => false,
      isActivitySideEffectEvent: () => false,
      resolveSessionPlanContext: () => ({ planModeAllowed: false, fallbackPermissionMode: 'default' }),
      resolveRuntimePatch: () => undefined,
      applyRuntimePatchToUi: (ui) => ui,
      mergeKimiCatalogFromRuntimePatch: () => undefined,
      kimiCatalogFromRuntimeUpdate: () => undefined,
      syncKimiRuntimeCatalog: vi.fn(),
      applyLightweightProjections: (ui) => ui,
      findPendingRequest: () => null,
      extractSessionCardSummary: () => undefined,
      scheduleMissingAnchorHydration,
      syncUsageContextWindow: vi.fn(),
      resolveActiveSessionViewMode: () => 'chat',
      markActiveSessionRead: vi.fn(),
      clearOverflowDismissIfResolved: vi.fn(),
      clearDispatchAckRecord: (m) => m,
      clearPromptDispatchEpoch: vi.fn(),
      applyLiveTailOps: vi.fn(),
      hasPendingOrInFlightTail: () => false,
      invalidateLiveTail: vi.fn(),
      invalidateLiveTailIfActive: vi.fn(),
    };

    // 发送一个锚点在页外（afterId='m10'）的 op + turn.ended（故意带不同的全量 digest 但匹配 tailId='m100'）
    processProjectionTxBatch(
      set,
      get,
      host,
      [
        {
          sessionId: sid,
          ts: 2000,
          event: { type: 'text.delta', turnId: 10, text: '' },
          ops: [{ op: 'put', id: 'm11', afterId: 'm10', msg: msg('m11', 2) }],
          storeRev: 31,
          totalCount: 100,
          tailId: 'm100',
        },
        {
          sessionId: sid,
          ts: 2001,
          event: { type: 'turn.ended', turnId: 10, stopReason: 'end_turn' },
          digest: '100:m100:999999',
          storeRev: 32,
          totalCount: 100,
          tailId: 'm100',
        },
      ],
      deps,
    );

    expect(scheduleMissingAnchorHydration).not.toHaveBeenCalled();
    expect(hydrateSession).not.toHaveBeenCalled();
    expect(hydrateSessionPage).not.toHaveBeenCalled();

    // 当 tailId 确实漂移到 m101 时，只刷新尾页而非全量 hydrateSession
    processProjectionTxBatch(
      set,
      get,
      host,
      [
        {
          sessionId: sid,
          ts: 2002,
          event: { type: 'turn.ended', turnId: 11, stopReason: 'end_turn' },
          digest: '101:m101:999999',
          storeRev: 33,
          totalCount: 101,
          tailId: 'm101',
        },
      ],
      deps,
    );

    expect(hydrateSession).not.toHaveBeenCalled();
    expect(hydrateSessionPage).toHaveBeenCalledWith(sid, { direction: 'tail' });
  });
});
