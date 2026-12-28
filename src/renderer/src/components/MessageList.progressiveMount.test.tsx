// @vitest-environment jsdom
/**
 * 回归验证：
 * 1. ChatView 根节点改用纯透明度 `.view-enter-fade`（不再挂带 translateY 的 `.view-enter`），
 *    消除异步历史水合中途上屏时的残余位移抖动。
 * 2. MessageList 渐进挂载：首屏保留尾部 40 项，延迟 200ms（入场淡入结束后）再启动后台批次，
 *    每批步进 12 项并传 `{ timeout: 500 }` 与 `{ done }` 信号；卸载时清理定时器/idle 句柄；
 *    `ensureMountedRef` 可立即同步全挂。
 * 3. StreamViewport 节流中间批次的 `mountedBatchVersion` 广播（250ms），避免每批触发
 *    QuestionPin/TurnRail 全量 querySelector + 布局测量，同时每批均调用 `acknowledgePrependScroll`
 *    并在末批（done: true）立即冲刷重测。
 */

import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import ChatView from './ChatView';
import MessageList from './MessageList';
import { StreamViewport } from './stream/StreamViewport';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

const roots: Root[] = [];

function makeMessages(count: number): UnifiedMessage[] {
  return Array.from({ length: count }, (_, idx) => ({
    kind: 'text',
    id: `m-${idx}`,
    turnId: idx + 1,
    text: `line ${idx}`,
    streaming: false,
    createdAt: idx + 1,
  }));
}

function makeTurnMessages(turns: number): UnifiedMessage[] {
  const out: UnifiedMessage[] = [];
  for (let i = 0; i < turns; i += 1) {
    out.push({
      kind: 'user',
      id: `u-${i}`,
      turnId: i + 1,
      text: `question ${i}`,
      createdAt: i * 2 + 1,
    });
    out.push({
      kind: 'text',
      id: `a-${i}`,
      turnId: i + 1,
      text: `answer ${i}`,
      streaming: false,
      createdAt: i * 2 + 2,
    });
  }
  return out;
}

function installIdleStub() {
  let nextId = 1;
  const callbacks = new Map<number, IdleRequestCallback>();
  const optionsLog: Array<IdleRequestOptions | undefined> = [];
  const cancelCalls: number[] = [];
  const origReq = window.requestIdleCallback;
  const origCancel = window.cancelIdleCallback;

  window.requestIdleCallback = vi.fn((cb: IdleRequestCallback, opts?: IdleRequestOptions) => {
    const id = nextId++;
    callbacks.set(id, cb);
    optionsLog.push(opts);
    return id;
  });
  window.cancelIdleCallback = vi.fn((id: number) => {
    cancelCalls.push(id);
    callbacks.delete(id);
  });

  const flushOneIdle = async () => {
    const entry = callbacks.entries().next().value as [number, IdleRequestCallback] | undefined;
    if (!entry) return false;
    const [id, cb] = entry;
    callbacks.delete(id);
    await act(async () => {
      cb({ didTimeout: false, timeRemaining: () => 50 });
    });
    return true;
  };

  const restore = () => {
    window.requestIdleCallback = origReq;
    window.cancelIdleCallback = origCancel;
  };

  return { callbacks, optionsLog, cancelCalls, flushOneIdle, restore };
}

function seedSession(sid: string, messages: UnifiedMessage[], hydrated = true): void {
  const prevSettings = useChatStore.getState().settings;
  useChatStore.setState({
    sessions: [
      {
        id: sid,
        engine: 'omp',
        title: 'Progressive test',
        cwd: '/repo',
        chatMode: 'work',
        modelId: 'm',
        permissionMode: 'default',
        planMode: false,
        status: 'idle',
        createdAt: 0,
        updatedAt: 0,
        pinned: false,
      } as SessionMeta,
    ],
    ui: {
      [sid]: {
        messages,
        models: { current: '', available: [] },
        modes: { current: 'default', available: ['default'], planMode: false },
        commands: [],
        hydrated,
      },
    },
    settings: {
      ...(prevSettings ?? {}),
      workspaces: prevSettings?.workspaces ?? [],
      browserUse: prevSettings?.browserUse ?? { enabled: false },
      language: 'zh',
    } as never,
    efforts: {},
    queues: {},
    sending: {},
    dispatching: {},
    cancelling: {},
    undoing: {},
    drafts: {},
    draftAttachments: {},
    searchHighlight: null,
  });
}

describe('ChatView entry fade & MessageList progressive mount', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.cyberslots = new Proxy(
      {
        turnUsageCosts: vi.fn().mockResolvedValue([]),
        sessionMessagesGet: vi.fn().mockResolvedValue([]),
        sessionShadowRefusal: vi.fn().mockResolvedValue(null),
        sessionChangesList: vi.fn().mockResolvedValue([]),
        sessionWarmUp: vi.fn().mockResolvedValue(undefined),
        sessionUsageCost: vi.fn().mockResolvedValue(null),
        sessionMarkRead: vi.fn().mockResolvedValue(undefined),
      },
      { get: (target, key) => (key in target ? Reflect.get(target, key) : () => Promise.resolve(undefined)) },
    ) as unknown as typeof window.cyberslots;
  });

  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop();
      if (root) {
        await act(async () => {
          root.unmount();
        });
      }
    }
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('ChatView root uses pure-opacity view-enter-fade instead of translateY view-enter', async () => {
    const sid = 'sess-fade-only';
    seedSession(sid, makeMessages(2), true);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<ChatView sessionId={sid} />);
    });

    expect(host.querySelector('.view-enter-fade')).not.toBeNull();
    expect(host.querySelector('.view-enter')).toBeNull();
  });

  it('defers first progressive batch by 200ms, steps by 12 with timeout=500, and emits done on final batch', async () => {
    const idle = installIdleStub();
    try {
      const sid = 'sess-prog-batch';
      const msgs = makeMessages(70);
      seedSession(sid, msgs, true);
      const onMountedBatch = vi.fn();

      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      roots.push(root);

      await act(async () => {
        root.render(
          <MessageList
            sessionId={sid}
            messages={msgs}
            progressiveMount={true}
            fetchTurnCosts={false}
            onMountedBatch={onMountedBatch}
          />,
        );
      });

      expect(host.querySelectorAll('[data-msg-id]')).toHaveLength(40);
      expect(host.querySelector('[data-progressive-placeholder]')).not.toBeNull();
      expect(idle.callbacks.size).toBe(0);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(199);
      });
      expect(idle.callbacks.size).toBe(0);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(idle.callbacks.size).toBe(1);
      expect(idle.optionsLog[0]).toEqual({ timeout: 500 });

      // 40 -> 52 -> 64 -> 70 (batches of 12, 12, 6)
      await idle.flushOneIdle();
      expect(host.querySelectorAll('[data-msg-id]')).toHaveLength(52);
      expect(onMountedBatch).toHaveBeenLastCalledWith({ done: false });

      await idle.flushOneIdle();
      expect(host.querySelectorAll('[data-msg-id]')).toHaveLength(64);
      expect(onMountedBatch).toHaveBeenLastCalledWith({ done: false });

      await idle.flushOneIdle();
      expect(host.querySelectorAll('[data-msg-id]')).toHaveLength(70);
      expect(host.querySelector('[data-progressive-placeholder]')).toBeNull();
      expect(onMountedBatch).toHaveBeenLastCalledWith({ done: true });
      expect(onMountedBatch).toHaveBeenCalledTimes(3);
    } finally {
      idle.restore();
    }
  });

  it('cancels pending idle handle on unmount and supports immediate ensureMountedRef before delay expires', async () => {
    const idle = installIdleStub();
    try {
      const sid = 'sess-prog-ensure';
      const msgs = makeMessages(70);
      seedSession(sid, msgs, true);
      const ensureMountedRef = createRef<(() => void) | null>() as { current: (() => void) | null };
      const onMountedBatch = vi.fn();

      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      roots.push(root);

      await act(async () => {
        root.render(
          <MessageList
            sessionId={sid}
            messages={msgs}
            progressiveMount={true}
            fetchTurnCosts={false}
            ensureMountedRef={ensureMountedRef}
            onMountedBatch={onMountedBatch}
          />,
        );
      });

      expect(host.querySelectorAll('[data-msg-id]')).toHaveLength(40);
      await act(async () => {
        ensureMountedRef.current?.();
      });
      expect(host.querySelectorAll('[data-msg-id]')).toHaveLength(70);
      expect(host.querySelector('[data-progressive-placeholder]')).toBeNull();
      expect(onMountedBatch).toHaveBeenCalledWith({ done: true });

      // Advance past 200ms: no delayed idle callback should fire after full mount.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(idle.callbacks.size).toBe(0);

      // Verify cancelIdleCallback is invoked when unmounting with an active idle batch queued.
      const sid2 = 'sess-prog-unmount';
      seedSession(sid2, msgs, true);
      const host2 = document.createElement('div');
      document.body.appendChild(host2);
      const root2 = createRoot(host2);
      await act(async () => {
        root2.render(
          <MessageList
            sessionId={sid2}
            messages={msgs}
            progressiveMount={true}
            fetchTurnCosts={false}
          />,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(idle.callbacks.size).toBe(1);
      await act(async () => {
        root2.unmount();
      });
      expect(idle.cancelCalls).toHaveLength(1);
    } finally {
      idle.restore();
    }
  });

  it('StreamViewport throttles intermediate QuestionPin/TurnRail re-measures while keeping scroll ack on every batch and flushing on done', async () => {
    const idle = installIdleStub();
    try {
      const sid = 'sess-sv-throttle';
      // 38 turns = 76 messages (each turn has user + text -> tail ~40 items, 3 intermediate batches of 12).
      const msgs = makeTurnMessages(38);
      seedSession(sid, msgs, true);
      const acknowledgePrependScroll = vi.fn();
      const stick = {
        scrollRef: createRef<HTMLDivElement>(),
        contentRef: createRef<HTMLDivElement>(),
        atBottom: true,
        onScroll: vi.fn(),
        scrollToBottom: vi.fn(),
        interrupt: vi.fn(),
        acknowledgePrependScroll,
      };

      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      roots.push(root);

      await act(async () => {
        root.render(
          <StreamViewport
            surface="main"
            sessionId={sid}
            messages={msgs}
            stick={stick}
            fetchTurnCosts={false}
          />,
        );
      });

      const scroller = host.querySelector<HTMLDivElement>('[data-chat-scroll]')!;
      const qsSpy = vi.spyOn(scroller, 'querySelector');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });

      // Batch 1 (done: false): leading-edge bump allowed + scroll ack called.
      await idle.flushOneIdle();
      const callsAfterBatch1 = qsSpy.mock.calls.length;
      expect(callsAfterBatch1).toBeGreaterThan(0);
      expect(acknowledgePrependScroll).toHaveBeenCalledTimes(1);

      // Batch 2 (done: false, within 250ms): scroll ack runs, QuestionPin/TurnRail re-measure is throttled.
      await idle.flushOneIdle();
      const callsAfterBatch2 = qsSpy.mock.calls.length;
      expect(acknowledgePrependScroll).toHaveBeenCalledTimes(2);
      expect(callsAfterBatch2).toBe(callsAfterBatch1);

      // Batch 3 (done: true, even within 250ms): final flush runs immediately for exact offsets.
      await idle.flushOneIdle();
      const callsAfterBatch3 = qsSpy.mock.calls.length;
      expect(acknowledgePrependScroll).toHaveBeenCalledTimes(3);
      expect(callsAfterBatch3).toBeGreaterThan(callsAfterBatch2);
      expect(host.querySelector('[data-progressive-placeholder]')).toBeNull();
    } finally {
      idle.restore();
    }
  });
});
