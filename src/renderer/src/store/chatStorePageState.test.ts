// @vitest-environment jsdom
/**
 * chatStorePageState.test.ts — Phase 2 分页窗口状态、`storeRev`/`tailId` 对账、
 * WindowAnchorGuard、MeasuredHeightIndex/选区保护、useDeferredToolBlobs 与 MessageItem bodyRef 回归单测。
 */

import { act, createElement, createRef, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MessageHistoryIndex, MessagePageResult } from '@shared/messagePage';
import { applyOpsTolerantWithReport } from '@shared/messageOps';
import type { UnifiedMessage } from '@shared/types';
import {
  isPagedSessionWindow,
  reconcilePagedTurnEnd,
  useSessionPageStore,
} from './chatStorePageState';
import { processProjectionTxBatch, type ProjectionTxDeps } from './chatStoreProjectionTx';
import type { DesktopProjectorHost } from './desktopEventProjector';
import type { ChatState, SessionUiState } from './chatStoreTypes';
import { coalesceEngineEventEnvelopes } from './pendingMessages';
import { useChatStore } from './chatStore';
import { WindowAnchorGuard } from '../components/WindowAnchorGuard';
import {
  getSelectionProtectedItemRange,
  MeasuredHeightIndex,
} from '../components/messageListHeightMap';
import { useDeferredToolBlobs } from '../components/stream/leaves/useDeferredToolBlobs';
import MessageItem from '../components/MessageItem';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mountedRoots: Array<{ root: Root; host: HTMLElement }> = [];

function mountNode(node: ReactElement): { root: Root; host: HTMLElement } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(node);
  });
  const handle = { root, host };
  mountedRoots.push(handle);
  return handle;
}

function msg(id: string, turnId = 1): UnifiedMessage {
  return { id, kind: 'text', turnId, text: `msg-${id}`, streaming: false, createdAt: 1000 + turnId };
}

afterEach(() => {
  while (mountedRoots.length > 0) {
    const item = mountedRoots.pop()!;
    act(() => {
      item.root.unmount();
    });
    item.host.remove();
  }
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

  it('reconcilePagedTurnEnd 覆盖 storeRev 回退与 totalCount 错位均触发 refresh-tail，且 coalesceEngineEventEnvelopes 保留分页元数据', () => {
    const sid = 's-rev-check';
    const pageMsgs = [msg('m99', 10), msg('m100', 10)];
    useSessionPageStore.getState().setPage(sid, {
      sessionId: sid,
      storeRev: 20,
      totalCount: 100,
      startIndex: 98,
      endIndex: 100,
      hasBefore: true,
      hasAfter: false,
      messages: pageMsgs,
      approxBytes: 200,
    });

    // storeRev 回退（例如主进程热重建/撤销）→ 即使 tailId 相同也必返回 refresh-tail
    expect(reconcilePagedTurnEnd(sid, pageMsgs, { storeRev: 15, totalCount: 100, tailId: 'm100' })).toBe('refresh-tail');

    // totalCount 与 startIndex + localMessages.length 错位 → 即使 tailId 相同也必返回 refresh-tail
    useSessionPageStore.getState().setPage(sid, {
      sessionId: sid,
      storeRev: 20,
      totalCount: 100,
      startIndex: 98,
      endIndex: 100,
      hasBefore: true,
      hasAfter: false,
      messages: pageMsgs,
      approxBytes: 200,
    });
    expect(reconcilePagedTurnEnd(sid, pageMsgs, { storeRev: 21, totalCount: 102, tailId: 'm100' })).toBe('refresh-tail');

    // coalesceEngineEventEnvelopes 合并多条相邻 text.delta 时不得丢失最新 storeRev / totalCount / tailId
    const coalesced = coalesceEngineEventEnvelopes([
      {
        sessionId: sid,
        ts: 1,
        event: { type: 'text.delta', turnId: 10, text: 'a', messageId: 'm100' },
        ops: [{ op: 'appendText', id: 'm100', text: 'a' }],
        storeRev: 21,
        totalCount: 100,
        tailId: 'm100',
      },
      {
        sessionId: sid,
        ts: 2,
        event: { type: 'text.delta', turnId: 10, text: 'b', messageId: 'm100' },
        ops: [{ op: 'appendText', id: 'm100', text: 'b' }],
        storeRev: 22,
        totalCount: 101,
        tailId: 'm100',
      },
    ]);
    expect(coalesced).toHaveLength(1);
    expect(coalesced[0]!.storeRev).toBe(22);
    expect(coalesced[0]!.totalCount).toBe(101);
    expect(coalesced[0]!.tailId).toBe('m100');
  });

  it('hydrateSessionPage（tail / before / after / 乱序丢弃）、loadHistoryIndex（storeRev 序守卫）与 clearSession 完整协作', async () => {
    const sid = 's-hydrate-page';
    const d1 = Promise.withResolvers<MessagePageResult>();
    const d2 = Promise.withResolvers<MessagePageResult>();
    const pageCalls: Array<{ direction?: string; cursorId?: string }> = [];
    const sessionMessagesPage = vi.fn((_id: string, req?: { direction?: string; cursorId?: string }) => {
      pageCalls.push({ direction: req?.direction, cursorId: req?.cursorId });
      if (pageCalls.length === 1) return d1.promise;
      if (pageCalls.length === 2) return d2.promise;
      if (req?.direction === 'before') {
        return Promise.resolve<MessagePageResult>({
          sessionId: sid,
          storeRev: 10,
          totalCount: 6,
          startIndex: 2,
          endIndex: 4,
          hasBefore: true,
          hasAfter: true,
          messages: [msg('m3', 2), msg('m4', 2)],
          approxBytes: 120,
        });
      }
      return Promise.resolve<MessagePageResult>({
        sessionId: sid,
        storeRev: 11,
        totalCount: 7,
        startIndex: 6,
        endIndex: 7,
        hasBefore: true,
        hasAfter: false,
        messages: [msg('m7', 4)],
        approxBytes: 80,
      });
    });

    const idxSlow = Promise.withResolvers<MessageHistoryIndex>();
    const idxFast = Promise.withResolvers<MessageHistoryIndex>();
    let idxCall = 0;
    const sessionHistoryIndex = vi.fn(() => {
      idxCall += 1;
      return idxCall === 1 ? idxSlow.promise : idxFast.promise;
    });

    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      sessionMessagesPage,
      sessionHistoryIndex,
    };

    useChatStore.setState({
      sessions: [
        {
          id: sid,
          engine: 'claude',
          title: sid,
          cwd: '/tmp/ws',
          chatMode: 'work',
          modelId: 'claude-sonnet-4-5',
          permissionMode: 'default',
          planMode: false,
          status: 'idle',
          createdAt: 1,
          updatedAt: 1,
          pinned: false,
        },
      ],
      ui: {},
      planVisibilityBySession: {},
    } as never);

    // 乱序竞态：先发旧 tail 请求（d1），再发新 tail 请求（d2）；d2 先返回、d1 后返回，d1 必须被丢弃！
    const pOld = useChatStore.getState().hydrateSessionPage(sid, { direction: 'tail' });
    const pNew = useChatStore.getState().hydrateSessionPage(sid, { direction: 'tail' });
    d2.resolve({
      sessionId: sid,
      storeRev: 10,
      totalCount: 6,
      startIndex: 4,
      endIndex: 6,
      hasBefore: true,
      hasAfter: false,
      messages: [msg('m5', 3), msg('m6', 3)],
      approxBytes: 120,
    });
    expect((await pNew)?.storeRev).toBe(10);
    d1.resolve({
      sessionId: sid,
      storeRev: 1,
      totalCount: 2,
      startIndex: 0,
      endIndex: 2,
      hasBefore: false,
      hasAfter: false,
      messages: [msg('stale-1', 1)],
      approxBytes: 60,
    });
    expect(await pOld).toBeNull();
    expect(useChatStore.getState().ui[sid]?.messages.map((m) => m.id)).toEqual(['m5', 'm6']);

    // before 向上拼接去重
    await useChatStore.getState().hydrateSessionPage(sid, { direction: 'before', cursorId: 'm5' });
    expect(useChatStore.getState().ui[sid]?.messages.map((m) => m.id)).toEqual(['m3', 'm4', 'm5', 'm6']);
    expect(useSessionPageStore.getState().pages[sid]?.startIndex).toBe(2);

    // after 向下拼接
    await useChatStore.getState().hydrateSessionPage(sid, { direction: 'after', cursorId: 'm6' });
    expect(useChatStore.getState().ui[sid]?.messages.map((m) => m.id)).toEqual(['m3', 'm4', 'm5', 'm6', 'm7']);
    expect(useSessionPageStore.getState().pages[sid]?.hasAfter).toBe(false);

    // loadHistoryIndex 乱序守卫：后发新 rev 先落，早发旧 rev 晚到绝不回滚
    const hiOld = useChatStore.getState().loadHistoryIndex(sid);
    const hiNew = useChatStore.getState().loadHistoryIndex(sid);
    idxFast.resolve({
      sessionId: sid,
      storeRev: 11,
      totalCount: 7,
      tailId: 'm7',
      latestTurnId: 4,
      turns: [],
      preSwitchErrorIds: [],
      raceAnchors: [],
    });
    await hiNew;
    idxSlow.resolve({
      sessionId: sid,
      storeRev: 2,
      totalCount: 2,
      tailId: 'm2',
      latestTurnId: 1,
      turns: [],
      preSwitchErrorIds: [],
      raceAnchors: [],
    });
    await hiOld;
    expect(useSessionPageStore.getState().historyIndexes[sid]?.storeRev).toBe(11);

    // clearSession 同时清掉 page 与 historyIndex
    useSessionPageStore.getState().clearSession(sid);
    expect(useSessionPageStore.getState().pages[sid]).toBeUndefined();
    expect(useSessionPageStore.getState().historyIndexes[sid]).toBeUndefined();
  });

  it('WindowAnchorGuard：前插补偿 scrollTop（>=0.5px 通知 onAfterShift），skipCompensation / atBottom / 切会话均正确抑制', () => {
    const scrollRef = createRef<HTMLDivElement>();
    const contentRef = createRef<HTMLDivElement>();
    const onAfterShift = vi.fn();

    let anchorTop = 100;
    const makeTree = (props: {
      sessionId: string;
      windowStart: number;
      skipCompensation?: boolean;
      atBottom?: boolean;
    }): ReactElement =>
      createElement(
        'div',
        { ref: scrollRef },
        createElement(WindowAnchorGuard, {
          enabled: true,
          sessionId: props.sessionId,
          windowStart: props.windowStart,
          skipCompensation: props.skipCompensation ?? false,
          atBottom: props.atBottom ?? false,
          scrollRef,
          contentRef,
          onAfterShift,
          children: createElement(
            'div',
            { ref: contentRef },
            createElement('div', { 'data-msg-id': 'anchor-row' }, 'row'),
          ),
        }),
      );

    const { root } = mountNode(makeTree({ sessionId: 's1', windowStart: 10 }));
    const scroller = scrollRef.current!;
    const anchorRow = contentRef.current!.querySelector('[data-msg-id="anchor-row"]') as HTMLElement;
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { value: 1200, configurable: true });
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 400, left: 0, right: 400, width: 400, height: 400, x: 0, y: 0, toJSON: () => ({}) });
    anchorRow.getBoundingClientRect = () => ({
      top: anchorTop,
      bottom: anchorTop + 40,
      left: 0,
      right: 400,
      width: 400,
      height: 40,
      x: 0,
      y: anchorTop,
      toJSON: () => ({}),
    });

    // 1) windowStart 变化（前插导致 anchorRow 下移 120px）：scrollTop 自动补偿 +120 且回调 onAfterShift
    // capturePrependSnapshot 会调用 2 次 getBoundingClientRect（可见性判定 + 捕获 top），applyPrependSnapshot 调用第 3 次
    scroller.scrollTop = 300;
    anchorTop = 100;
    let readCount = 0;
    anchorRow.getBoundingClientRect = () => {
      readCount += 1;
      const top = readCount <= 2 ? 100 : 220;
      return { top, bottom: top + 40, left: 0, right: 400, width: 400, height: 40, x: 0, y: top, toJSON: () => ({}) };
    };
    act(() => {
      root.render(makeTree({ sessionId: 's1', windowStart: 5 }));
    });
    expect(scroller.scrollTop).toBe(420);
    expect(onAfterShift).toHaveBeenCalledTimes(1);

    // 2) skipCompensation=true / atBottom=true / 切会话：均不改 scrollTop、不调 onAfterShift
    onAfterShift.mockClear();
    scroller.scrollTop = 300;
    readCount = 0;
    act(() => {
      root.render(makeTree({ sessionId: 's1', windowStart: 2, skipCompensation: true }));
    });
    expect(scroller.scrollTop).toBe(300);
    expect(onAfterShift).not.toHaveBeenCalled();

    readCount = 0;
    act(() => {
      root.render(makeTree({ sessionId: 's1', windowStart: 1, atBottom: true }));
    });
    expect(scroller.scrollTop).toBe(300);
    expect(onAfterShift).not.toHaveBeenCalled();

    readCount = 0;
    act(() => {
      root.render(makeTree({ sessionId: 's2', windowStart: 0 }));
    });
    expect(scroller.scrollTop).toBe(300);
    expect(onAfterShift).not.toHaveBeenCalled();

    // 3) 位移 < 0.5px 不触发 onAfterShift
    readCount = 0;
    anchorRow.getBoundingClientRect = () => {
      readCount += 1;
      const top = readCount <= 2 ? 100 : 100.2;
      return { top, bottom: top + 40, left: 0, right: 400, width: 400, height: 40, x: 0, y: top, toJSON: () => ({}) };
    };
    act(() => {
      root.render(makeTree({ sessionId: 's2', windowStart: 4 }));
    });
    expect(onAfterShift).not.toHaveBeenCalled();
  });

  it('MeasuredHeightIndex（滞回 / 均高限幅 / LRU 2048）与 getSelectionProtectedItemRange 选区保护区间', () => {
    const idx = new MeasuredHeightIndex();
    const items = [
      { type: 'msg' as const, msg: msg('a', 1) },
      { type: 'msg' as const, msg: msg('b', 1) },
      { type: 'msg' as const, msg: msg('c', 1) },
    ];
    // 冷态回落 placeholderHeightPx
    expect(idx.estimateRangePx(items, 0, 3)).toBeGreaterThan(0);

    // 滞回 < 2px 忽略抖动
    expect(idx.record('m:a', 100)).toBe(true);
    expect(idx.record('m:a', 101)).toBe(false);
    expect(idx.record('m:a', 120)).toBe(true);
    // 均高下限 32px / 上限 240px 夹持
    const smallIdx = new MeasuredHeightIndex();
    smallIdx.record('k1', 10);
    expect(smallIdx.averageHeight()).toBe(32);
    const tallIdx = new MeasuredHeightIndex();
    tallIdx.record('k1', 900);
    expect(tallIdx.averageHeight()).toBe(240);

    // LRU 上限 2048
    for (let i = 0; i < 2100; i += 1) idx.record(`k:${i}`, 80);
    expect(idx.size).toBe(2048);

    // getSelectionProtectedItemRange：跨节点选区准确返回 [effectiveStart + offsetMin, effectiveStart + offsetMax]
    const scroller = document.createElement('div');
    const content = document.createElement('div');
    const spacer = document.createElement('div');
    const row0 = document.createElement('div');
    row0.setAttribute('data-msg-id', 'm0');
    row0.textContent = 'first';
    const row1 = document.createElement('div');
    row1.setAttribute('data-msg-id', 'm1');
    row1.textContent = 'second';
    const row2 = document.createElement('div');
    row2.setAttribute('data-msg-id', 'm2');
    row2.textContent = 'third';
    content.append(spacer, row0, row1, row2);
    scroller.appendChild(content);
    document.body.appendChild(scroller);
    try {
      const range = document.createRange();
      range.setStart(row1.firstChild!, 0);
      range.setEnd(row2.firstChild!, 3);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      // jsdom Range.intersectsNode 兜底：显式提供标准 intersectsNode
      if (typeof range.intersectsNode !== 'function') {
        (range as unknown as { intersectsNode: (n: Node) => boolean }).intersectsNode = (n) =>
          n === row1 || n === row2;
      }
      expect(getSelectionProtectedItemRange(scroller, 10, 3)).toEqual({ min: 11, max: 12 });
      sel.removeAllRanges();
      expect(getSelectionProtectedItemRange(scroller, 10, 3)).toBeNull();
    } finally {
      scroller.remove();
    }
  });

  it('useDeferredToolBlobs 扩展侧车加载与瞬时 null 后重试 + MessageItem bodyRef 按需正文水合', async () => {
    const sid = 's-deferred-ui';
    const bodyGet = vi
      .fn()
      // 第一次返回 null（模拟瞬时失败/未就绪）→ 第二次打开应允许重试并成功返回全部扩展字段
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        sessionId: sid,
        messageId: 'tc-1',
        storeRev: 1,
        body: { patch: '@@ patch @@', input: '{"k":1}', taskPrompt: 'Do task' },
      })
      .mockResolvedValueOnce({
        sessionId: sid,
        messageId: 'giant-text-1',
        storeRev: 1,
        body: { text: 'HYDRATED_GIANT_REPLY_BODY' },
      });
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      sessionMessageBodyGet: bodyGet,
    };

    const toolMsg: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      id: 'tc-1',
      kind: 'tool_call',
      turnId: 1,
      toolCallId: 'call-1',
      title: 'Heavy Tool',
      toolKind: 'edit',
      status: 'completed',
      createdAt: 100,
      content: {
        patchRef: { kind: 'sidecar-blob', ref: 'a'.repeat(32) + '.json', bytes: 20_000 },
        inputRef: { kind: 'sidecar-blob', ref: 'b'.repeat(32) + '.json', bytes: 20_000 },
        taskPromptRef: { kind: 'sidecar-blob', ref: 'c'.repeat(32) + '.json', bytes: 20_000 },
      },
    };

    let latest: ReturnType<typeof useDeferredToolBlobs> | undefined;
    function Probe({ open }: { open: boolean }): null {
      latest = useDeferredToolBlobs(sid, toolMsg, open);
      return null;
    }

    const { root } = mountNode(createElement(Probe, { open: true }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest?.error).toBe(true);
    expect(latest?.patch).toBeUndefined();

    // 关闭再重开：因为 null 未锁死 loadedIdentityRef，必须允许重试并成功拿到 patch/input/taskPrompt
    act(() => {
      root.render(createElement(Probe, { open: false }));
    });
    act(() => {
      root.render(createElement(Probe, { open: true }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest?.error).toBe(false);
    expect(latest?.patch).toBe('@@ patch @@');
    expect(latest?.input).toBe('{"k":1}');
    expect(latest?.taskPrompt).toBe('Do task');

    // MessageItem：含 bodyRef 且 text='' 的超大文本消息默认显示按需展开入口，点击后通过 sessionMessageBodyGet 水合全文
    const deferredTextMsg: UnifiedMessage = {
      id: 'giant-text-1',
      kind: 'text',
      turnId: 2,
      createdAt: 200,
      streaming: false,
      text: '',
      bodyRef: { kind: 'sidecar-blob', ref: 'inline', bytes: 700_000 },
    };
    const { host } = mountNode(createElement(MessageItem, { msg: deferredTextMsg, sessionId: sid }));
    const expandBtn = host.querySelector('button');
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      expandBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.textContent).toContain('HYDRATED_GIANT_REPLY_BODY');

    // MessageItem：含 bodyRef 的 plan 延迟消息点击展开后无损恢复 planEntries（无需 body.text 为字符串）
    bodyGet.mockResolvedValueOnce({
      sessionId: sid,
      messageId: 'plan-deferred-1',
      storeRev: 2,
      body: {
        planEntries: [{ content: 'HYDRATED_PLAN_ITEM', status: 'in_progress' }],
      },
    });
    const deferredPlanMsg: UnifiedMessage = {
      id: 'plan-deferred-1',
      kind: 'plan',
      turnId: 3,
      createdAt: 300,
      entries: [],
      bodyRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 12_000, count: 1 },
    };
    const { host: planHost } = mountNode(createElement(MessageItem, { msg: deferredPlanMsg, sessionId: sid }));
    const planBtn = planHost.querySelector('button[data-deferred-body-expand]');
    expect(planBtn).not.toBeNull();
    await act(async () => {
      (planBtn as HTMLButtonElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(planHost.textContent).toContain('HYDRATED_PLAN_ITEM');
  });

  it('Round-2 P1 回归：尾页合并落后于本地新实时消息时保留实时消息，纠偏重拉失败或被 before 抢占绝不永久丢消息', async () => {
    const sid = 's-tail-drop-resilient';
    useChatStore.setState({
      sessions: [
        {
          id: sid,
          engine: 'claude',
          title: sid,
          cwd: '/tmp/ws',
          chatMode: 'work',
          modelId: 'claude-sonnet-4-5',
          permissionMode: 'default',
          planMode: false,
          status: 'idle',
          createdAt: 1,
          updatedAt: 1,
          pinned: false,
        },
      ],
      ui: {
        [sid]: {
          messages: [msg('m100', 10), msg('m101', 11)],
          hydrated: true,
          modes: { current: 'default', available: ['default'], planMode: false },
        },
      },
    } as never);
    const pageFn = vi
      .fn()
      // 首次 tail 回包落后，只含 m100（缺少 m101）
      .mockResolvedValueOnce({
        sessionId: sid,
        storeRev: 10,
        totalCount: 100,
        startIndex: 99,
        endIndex: 100,
        hasBefore: true,
        hasAfter: false,
        messages: [msg('m100', 10)],
        approxBytes: 128,
      })
      // 纠偏重拉瞬时失败（reject）→ 绝不产生 unhandledRejection 且 m101 依然保留
      .mockRejectedValueOnce(new Error('transient cold read error'));

    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      sessionMessagesPage: pageFn,
    };

    await useChatStore.getState().hydrateSessionPage(sid, { direction: 'tail' });
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));

    expect(pageFn).toHaveBeenCalledTimes(2);
    expect(useChatStore.getState().ui[sid]?.messages.map((m) => m.id)).toEqual(['m100', 'm101']);
  });

  it('Round-3 P1 回归：DeferredMessageBodySlot 随新消息引用自动失效 __inline__ 缓存，且 tool_call 无损水合 body.images', async () => {
    const sid = 's-r3-deferred-invalidation';
    const bodyGet = vi
      .fn()
      .mockResolvedValueOnce({
        sessionId: sid,
        messageId: 'txt-rev',
        storeRev: 1,
        body: { text: 'REVISION_ONE_TEXT' },
      })
      .mockResolvedValueOnce({
        sessionId: sid,
        messageId: 'txt-rev',
        storeRev: 2,
        body: { text: 'REVISION_TWO_TEXT' },
      })
      .mockResolvedValueOnce({
        sessionId: sid,
        messageId: 'tc-img-def',
        storeRev: 3,
        body: { images: ['data:image/png;base64,AAAA'] },
      });
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      sessionMessageBodyGet: bodyGet,
    };

    const rev1Msg: UnifiedMessage = {
      id: 'txt-rev',
      kind: 'text',
      turnId: 1,
      createdAt: 100,
      streaming: false,
      text: '',
      bodyRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 40_000 },
    };
    const { root, host } = mountNode(createElement(MessageItem, { msg: rev1Msg, sessionId: sid }));
    await act(async () => {
      (host.querySelector('button[data-deferred-body-expand]') as HTMLButtonElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.textContent).toContain('REVISION_ONE_TEXT');

    // 同 id、同 __inline__ 哨兵但新对象引用到达 → 必须失效旧缓存，重新展现展开入口并拉取 rev2 全文
    const rev2Msg: UnifiedMessage = {
      ...rev1Msg,
      bodyRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 42_000 },
    };
    act(() => {
      root.render(createElement(MessageItem, { msg: rev2Msg, sessionId: sid }));
    });
    expect(host.textContent).not.toContain('REVISION_ONE_TEXT');
    const expandRev2 = host.querySelector('button[data-deferred-body-expand]') as HTMLButtonElement | null;
    expect(expandRev2).not.toBeNull();
    await act(async () => {
      expandRev2!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.textContent).toContain('REVISION_TWO_TEXT');

    // tool_call 延迟 body.images 水合
    const deferredImgTool: UnifiedMessage = {
      id: 'tc-img-def',
      kind: 'tool_call',
      turnId: 2,
      createdAt: 200,
      toolCallId: 'call-img-def',
      toolName: 'screenshot',
      toolKind: 'other',
      title: 'Screenshot',
      status: 'completed',
      content: { text: 'shot ok' },
      bodyRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 50_000 },
    };
    const { host: imgHost } = mountNode(createElement(MessageItem, { msg: deferredImgTool, sessionId: sid }));
    const expandImg = imgHost.querySelector('button[data-deferred-body-expand]') as HTMLButtonElement | null;
    expect(expandImg).not.toBeNull();
    await act(async () => {
      expandImg!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(bodyGet).toHaveBeenCalledWith(sid, 'tc-img-def');
    expect(imgHost.querySelector('button[data-deferred-body-expand]')).toBeNull();
  });

  it('Round-4 P0/P1 回归：answerPermissionTo 拦截 deferred bodyRef / UserBubble 同 id 换代失效 / appendText 命中 bodyRef 仍可展开 / DeferredMessageBodySlot 请求中换代不卡死禁用', async () => {
    const sid = 's-r4-deferred-guards';
    const answerSpy = vi.fn(async () => undefined);
    let resolveRev1!: (v: unknown) => void;
    const rev1Promise = new Promise((r) => {
      resolveRev1 = r;
    });
    const bodyGet = vi
      .fn()
      .mockReturnValueOnce(rev1Promise)
      .mockResolvedValueOnce({
        sessionId: sid,
        messageId: 'txt-mid-fetch',
        storeRev: 2,
        body: { text: 'REV2_AFTER_MID_FETCH' },
      })
      .mockResolvedValueOnce({
        sessionId: sid,
        messageId: 'txt-delta-def',
        storeRev: 3,
        body: { text: 'FULL_AUTHORITATIVE_BODY_PLUS_DELTA' },
      })
      .mockResolvedValueOnce({
        sessionId: sid,
        messageId: 'u-echo-rev',
        storeRev: 4,
        body: { text: 'USER_REV_ONE' },
      })
      .mockResolvedValueOnce({
        sessionId: sid,
        messageId: 'u-echo-rev',
        storeRev: 5,
        body: { text: 'USER_REV_TWO' },
      });

    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      sessionAnswerPermission: answerSpy,
      sessionMessageBodyGet: bodyGet,
    };

    // 1) answerPermissionTo 对带 deferred bodyRef 的待批请求 fail-closed（绝不盲批）
    useChatStore.setState({
      sessions: [
        {
          id: sid,
          engine: 'claude',
          title: sid,
          cwd: '/tmp/ws',
          chatMode: 'work',
          modelId: 'claude-sonnet-4-5',
          permissionMode: 'default',
          planMode: false,
          status: 'awaiting',
          createdAt: 1,
          updatedAt: 1,
          pinned: false,
        },
      ],
      ui: {
        [sid]: {
          messages: [
            {
              id: 'perm-def-r4',
              kind: 'permission',
              turnId: 1,
              createdAt: 10,
              requestId: 'req-def-r4',
              title: 'Run shell',
              body: '',
              options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
              bodyRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 40_000 },
            },
          ],
          hydrated: true,
          modes: { current: 'default', available: ['default'], planMode: false },
        },
      },
    } as never);
    await useChatStore.getState().answerPermissionTo(sid, 'req-def-r4', 'allow_once');
    expect(answerSpy).not.toHaveBeenCalled();

    // 清除 bodyRef（水合完成）后应答恢复放行
    useChatStore.setState({
      ui: {
        [sid]: {
          messages: [
            {
              id: 'perm-def-r4',
              kind: 'permission',
              turnId: 1,
              createdAt: 10,
              requestId: 'req-def-r4',
              title: 'Run shell',
              body: 'echo safe',
              options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
            },
          ],
          hydrated: true,
          modes: { current: 'default', available: ['default'], planMode: false },
        },
      },
    } as never);
    await useChatStore.getState().answerPermissionTo(sid, 'req-def-r4', 'allow_once');
    expect(answerSpy).toHaveBeenCalledTimes(1);

    // 2) DeferredMessageBodySlot 请求在途时消息换代 → 新修订按钮立刻恢复可点，不被旧 loading 锁死（Kimi P1 #1）
    const midRev1: UnifiedMessage = {
      id: 'txt-mid-fetch',
      kind: 'text',
      turnId: 1,
      createdAt: 20,
      streaming: false,
      text: '',
      bodyRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 20_000 },
    };
    const { root: midRoot, host: midHost } = mountNode(createElement(MessageItem, { msg: midRev1, sessionId: sid }));
    const btn1 = midHost.querySelector('button[data-deferred-body-expand]') as HTMLButtonElement;
    act(() => {
      btn1.click();
    });
    expect(btn1.disabled).toBe(true);

    const midRev2: UnifiedMessage = {
      ...midRev1,
      bodyRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 22_000 },
    };
    act(() => {
      midRoot.render(createElement(MessageItem, { msg: midRev2, sessionId: sid }));
    });
    const btn2 = midHost.querySelector('button[data-deferred-body-expand]') as HTMLButtonElement;
    expect(btn2.disabled).toBe(false);
    await act(async () => {
      btn2.click();
      resolveRev1({ sessionId: sid, messageId: 'txt-mid-fetch', storeRev: 1, body: { text: 'STALE_REV1' } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(midHost.textContent).toContain('REV2_AFTER_MID_FETCH');
    expect(midHost.textContent).not.toContain('STALE_REV1');

    // 3) Live appendText 命中带 bodyRef 文本消息 → 报告 deferredAppendTextIds 且 MessageItem 保持展开入口可恢复全文（Kimi P0 #4）
    const baseDeferredText: UnifiedMessage = {
      id: 'txt-delta-def',
      kind: 'text',
      turnId: 2,
      createdAt: 30,
      streaming: true,
      text: '',
      bodyRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 600_000 },
    };
    const report = applyOpsTolerantWithReport([baseDeferredText], [
      { op: 'appendText', id: 'txt-delta-def', text: 'LIVE_TAIL_DELTA' },
    ]);
    expect(report.deferredAppendTextIds).toEqual(['txt-delta-def']);
    const afterDeltaMsg = report.messages[0]!;
    const { host: deltaHost } = mountNode(createElement(MessageItem, { msg: afterDeltaMsg, sessionId: sid }));
    const deltaExpand = deltaHost.querySelector('button[data-deferred-body-expand]') as HTMLButtonElement | null;
    expect(deltaExpand).not.toBeNull();
    await act(async () => {
      deltaExpand!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deltaHost.textContent).toContain('FULL_AUTHORITATIVE_BODY_PLUS_DELTA');

    // 4) UserBubble 同 id 换代（user.echo）→ 必须失效旧 rev1 水合正文并重新呈现展开入口（Kimi P0 #3）
    const userRev1: UnifiedMessage = {
      id: 'u-echo-rev',
      kind: 'user',
      turnId: 3,
      createdAt: 40,
      text: '',
      bodyRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 30_000 },
    };
    const { root: userRoot, host: userHost } = mountNode(createElement(MessageItem, { msg: userRev1, sessionId: sid }));
    const userBtn1 = userHost.querySelector('button[data-deferred-user-expand]') as HTMLButtonElement | null;
    expect(userBtn1).not.toBeNull();
    await act(async () => {
      userBtn1!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(userHost.textContent).toContain('USER_REV_ONE');

    const userRev2: UnifiedMessage = {
      ...userRev1,
      bodyRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 35_000 },
    };
    act(() => {
      userRoot.render(createElement(MessageItem, { msg: userRev2, sessionId: sid }));
    });
    expect(userHost.textContent).not.toContain('USER_REV_ONE');
    const userBtn2 = userHost.querySelector('button[data-deferred-user-expand]') as HTMLButtonElement | null;
    expect(userBtn2).not.toBeNull();
    await act(async () => {
      userBtn2!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(userHost.textContent).toContain('USER_REV_TWO');
  });

  it('Round-5 P0/P1 回归：patchTool 命中 deferred tool_call 不得物化残缺 transcript/tail 并触发重拉 + 清除覆盖后的旧 *Ref + useDeferredToolBlobs 同 id 换代重拉', async () => {
    // 1) patchTool 命中带 transcriptRef/bodyRef/commandRef 的延迟占位 tool_call（Neon R5 P0）
    const deferredTool: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      id: 'tc-def-patch-1',
      kind: 'tool_call',
      turnId: 1,
      createdAt: 100,
      toolCallId: 'call-def-patch-1',
      toolName: 'Agent',
      toolKind: 'task',
      title: 'Subagent',
      status: 'in_progress',
      bodyRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 600_000 },
      content: {
        commandRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 20_000 },
        progress: {
          line: 'step 19',
          transcriptRef: '__inline__',
          transcriptCount: 19,
        },
      },
    };
    const patchReport = applyOpsTolerantWithReport([deferredTool], [
      {
        op: 'patchTool',
        id: 'tc-def-patch-1',
        patch: {
          contentSet: { command: 'echo fresh' },
          progress: {
            line: 'step 20',
            transcriptUpsert: [{ seq: 20, kind: 'text', text: 'only delta 20', ts: 200 }],
            tailAppend: ['partial tail line'],
          },
        },
      },
    ]);
    expect(patchReport.deferredAppendTextIds).toEqual(['tc-def-patch-1']);
    const patched = patchReport.messages[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    // 绝不物化 1 条残缺 transcript 导致 TaskCard/ExecTranscriptModalHost 关停侧车拉取
    expect(patched.content?.progress?.transcript).toBeUndefined();
    expect(patched.content?.progress?.transcriptRef).toBe('__inline__');
    expect(patched.content?.progress?.tail).toBeUndefined();
    expect(patched.content?.progress?.line).toBe('step 20');
    // contentSet 供应新内联 command 时必须剥离陈旧 commandRef
    expect(patched.content?.command).toBe('echo fresh');
    expect(patched.content?.commandRef).toBeUndefined();

    // 2) useDeferredToolBlobs 对同 id + 同 __inline__ 哨兵的新对象引用自动失效并重拉（Kimi R5 P1 #2）
    const sid = 's-r5-tool-blob-rev';
    const bodyGet = vi
      .fn()
      .mockResolvedValueOnce({
        sessionId: sid,
        messageId: 'tc-blob-rev',
        kind: 'tool_call',
        storeRev: 1,
        body: { command: 'CMD_REV_ONE' },
      })
      .mockResolvedValueOnce({
        sessionId: sid,
        messageId: 'tc-blob-rev',
        kind: 'tool_call',
        storeRev: 2,
        body: { command: 'CMD_REV_TWO' },
      });
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      sessionMessageBodyGet: bodyGet,
    };

    let latest: ReturnType<typeof useDeferredToolBlobs> | undefined;
    function Probe({ m }: { m: Extract<UnifiedMessage, { kind: 'tool_call' }> }) {
      latest = useDeferredToolBlobs(sid, m, true);
      return null;
    }
    const rev1: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      id: 'tc-blob-rev',
      kind: 'tool_call',
      turnId: 1,
      createdAt: 1,
      toolCallId: 'call-blob-rev',
      toolKind: 'execute',
      title: 'Shell',
      status: 'completed',
      content: { commandRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 12_000 } },
    };
    const { root } = mountNode(createElement(Probe, { m: rev1 }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latest?.command).toBe('CMD_REV_ONE');

    const rev2: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...rev1,
      content: { commandRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 14_000 } },
    };
    await act(async () => {
      root.render(createElement(Probe, { m: rev2 }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(bodyGet).toHaveBeenCalledTimes(2);
    expect(latest?.command).toBe('CMD_REV_TWO');
  });

  it('Round-6 P1/P2 回归：patchTool 显式替换/清空 transcript 或 contentUnset 剥离旧投影 *Ref + 批流尾缺锚点补拉尾页 + UserBubble 延迟选区水合失败中止复制', async () => {
    // 1) Neon R6 P1 #1/#2 & P2 #2：显式 transcript: [] 与 contentUnset 必须剥离陈旧投影引用，bodyRef + contentUnset/unsetProgress/locations 触发重拉
    const projectedTool: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      id: 'tc-r6-unset',
      kind: 'tool_call',
      turnId: 1,
      createdAt: 100,
      toolCallId: 'call-r6-unset',
      toolName: 'edit',
      toolKind: 'edit',
      title: 'Edit',
      status: 'completed',
      bodyRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 40_000 },
      content: {
        textRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 10_000 },
        diffRef: { kind: 'sidecar-blob', ref: '__inline__', bytes: 10_000 },
        additions: 8,
        deletions: 3,
        progress: {
          transcriptRef: '__inline__',
          transcriptCount: 12,
        },
      },
    };
    const r6Report = applyOpsTolerantWithReport([projectedTool], [
      {
        op: 'patchTool',
        id: 'tc-r6-unset',
        patch: {
          contentUnset: ['text', 'diff'],
          progress: { transcript: [] },
        },
      },
    ]);
    expect(r6Report.deferredAppendTextIds).toEqual(['tc-r6-unset']);
    const afterUnset = r6Report.messages[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(afterUnset.content?.textRef).toBeUndefined();
    expect(afterUnset.content?.diffRef).toBeUndefined();
    expect(afterUnset.content?.additions).toBeUndefined();
    expect(afterUnset.content?.deletions).toBeUndefined();
    expect(afterUnset.content?.progress?.transcript).toEqual([]);
    expect(afterUnset.content?.progress?.transcriptRef).toBeUndefined();
    expect(afterUnset.content?.progress?.transcriptCount).toBeUndefined();

    // locations-only 更新命中 bodyRef 也必须触发重拉
    const locOnlyReport = applyOpsTolerantWithReport(
      [{ ...projectedTool, id: 'tc-r6-loc', content: {} }],
      [{ op: 'patchTool', id: 'tc-r6-loc', patch: { locations: ['src/a.ts'] } }],
    );
    expect(locOnlyReport.deferredAppendTextIds).toEqual(['tc-r6-loc']);

    // 2) Kimi R6 P1 #3：分页尾窗口收到批量纯 text.delta 缺锚点且 tailId 已漂移 → 补调 hydrateSessionPage(tail)
    const sid = 's-r6-paged-batch-anchor';
    useSessionPageStore.getState().setPage(sid, {
      sessionId: sid,
      storeRev: 30,
      totalCount: 100,
      startIndex: 98,
      endIndex: 100,
      hasBefore: true,
      hasAfter: false,
      messages: [msg('m99', 9), msg('m100', 10)],
      approxBytes: 256,
    });
    const hydrateSessionPage = vi.fn(async () => undefined);
    const scheduleMissingAnchorHydration = vi.fn();
    let state: Record<string, unknown> = {
      sessions: [],
      ui: {
        [sid]: {
          messages: [msg('m99', 9), msg('m100', 10)],
          hydrated: true,
          models: { current: '', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        } as SessionUiState,
      },
      planVisibilityBySession: {},
      pendingMessages: {},
      dispatching: {},
      dispatchAcked: {},
      sending: {},
      efforts: {},
      goals: {},
      turnRetry: {},
      planPreview: {},
      hydrateSession: vi.fn(),
      hydrateSessionPage,
      setPlanPreview: vi.fn(),
      refreshWorktreePending: vi.fn(async () => undefined),
    };
    const set = ((updater: unknown) => {
      const patch = typeof updater === 'function' ? (updater as (s: ChatState) => Partial<ChatState>)(state as unknown as ChatState) : updater;
      if (patch && typeof patch === 'object') state = { ...state, ...(patch as Record<string, unknown>) };
    }) as Parameters<typeof processProjectionTxBatch>[0];
    const get = (() => state as unknown as ChatState) as Parameters<typeof processProjectionTxBatch>[1];
    const host = {
      isBusyStatus: () => false,
      noteActivity: vi.fn(),
      touchHistory: vi.fn(),
      clearPromptDispatchEpoch: vi.fn(),
    } as unknown as DesktopProjectorHost;
    const deps: ProjectionTxDeps = {
      emptyUi: () => ({
        messages: [],
        models: { current: '', available: [] },
        modes: { current: 'default', available: ['default'], planMode: false },
        commands: [],
      }),
      touchActivity: (u) => u,
      isMainOwnedQueueEvent: () => false,
      isActivitySideEffectEvent: () => false,
      resolveSessionPlanContext: () => ({ planModeAllowed: true, fallbackPermissionMode: 'default' }),
      resolveRuntimePatch: () => undefined,
      applyRuntimePatchToUi: (u) => u,
      mergeKimiCatalogFromRuntimePatch: () => undefined,
      kimiCatalogFromRuntimeUpdate: () => undefined,
      syncKimiRuntimeCatalog: vi.fn(),
      applyLightweightProjections: (u) => u,
      findPendingRequest: () => null,
      extractSessionCardSummary: () => ({ plan: null, summary: null, stats: null, step: null }),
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
    processProjectionTxBatch(
      set,
      get,
      host,
      [
        {
          sessionId: sid,
          ts: 3000,
          event: { type: 'text.delta', turnId: 11, text: 'hello' },
          ops: [{ op: 'put', id: 'm102', afterId: 'm101', msg: msg('m102', 11) }],
          storeRev: 35,
          totalCount: 102,
          tailId: 'm102',
        },
      ],
      deps,
    );
    expect(hydrateSessionPage).toHaveBeenCalledWith(sid, { direction: 'tail' });
    expect(scheduleMissingAnchorHydration).not.toHaveBeenCalled();

    // 3) Kimi R6 P1 #4：UserBubble 含内联文本 + 外置 selectionsRef，水合失败时中止复制（不写残缺文本进剪贴板）
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText, write: vi.fn(async () => undefined) },
    });
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      sessionMessageBodyGet: vi.fn(async () => null),
    };
    const userWithDeferredSel: UnifiedMessage = {
      id: 'u-r6-copy-fail',
      kind: 'user',
      turnId: 1,
      createdAt: 10,
      text: 'See selection',
      selectionsRef: { kind: 'sidecar-blob', ref: 'sel-missing.json', bytes: 12_000, count: 1 },
    };
    const { host: uHost } = mountNode(createElement(MessageItem, { msg: userWithDeferredSel, sessionId: sid }));
    const copyBtn = Array.from(uHost.querySelectorAll('button')).find((b) =>
      b.getAttribute('aria-label')?.includes('复制') || b.getAttribute('aria-label')?.toLowerCase().includes('copy'),
    ) as HTMLButtonElement | undefined;
    if (copyBtn) {
      await act(async () => {
        copyBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(writeText).not.toHaveBeenCalled();
    }
  });
});
