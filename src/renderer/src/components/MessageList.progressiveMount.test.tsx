// @vitest-environment jsdom
/**
 * 回归验证：
 * 1. ChatView 根节点直出（不挂 `.view-enter` / `.view-enter-fade`），消除切会话异步水合期的
 *    位移动画、淡入跳帧及 GPU 合成层退阶闪变。
 * 2. MessageList 按需渐进挂载（双 IntersectionObserver：`600px 0px` 预载 + `0px` 真实视口直露）：
 *    - 占位节点挂 `overflowAnchor: 'none'`，绑定 `scrollParentOf` 滚动根；
 *    - 贴底态（`atBottom: true`）屏蔽离屏预载区触发；离底后按 12/批（`timeout: 180`）推进；
 *    - 多条目 IO 队列按最新条目裁决（`[true, false]` 不锁死，`[false, true]` 恢复）；
 *    - `directIo` 独立穿越 `0px` 真实视口边界时无视 `atBottom` 走 `requestAnimationFrame` + 32 项加速，
 *      离开直露区立即 `cancelAnimationFrame` 退回慢速或停止；
 *    - 无 IO / 无 `requestIdleCallback` 时回落 `setTimeout(16)` 并可清理；
 *    - `seeded` 复位（`hydrated:true, messages:[] -> [70]`）、`hydrated:false->true`、快速 `A->B->A` 重置、
 *      `foldFinishedTurns` 不误前插、`undoToMessage` 截断保留 `lastPinnable`、旁路与卸载清理全部覆盖。
 * 3. StreamViewport 首尾沿 250ms 节流与 `atBottom` 透传：
 *    - 验证 `atBottom` 透传阻断/解锁预载；每批以 `{ snapToBottomIfFollowing: true }` 调用 `acknowledgePrependScroll`；
 *    - 验证中途暂停 250ms 尾沿补发、尾沿刷新节流基准、窗口重开、`done:true` 取消尾沿（推进 300ms 零多余调用），
 *      以及切 `sessionId` 取消旧尾沿并立即放行新会话首沿。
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

const roots: Root[] = [];
const cleanups: Array<() => void> = [];

let origResizeObserver: typeof globalThis.ResizeObserver;
let origCyberslots: typeof window.cyberslots;
let initialStoreState: ReturnType<typeof useChatStore.getState>;

function mountHost(container?: HTMLElement): { host: HTMLElement; root: Root } {
  const host = container ?? document.createElement('div');
  if (!host.isConnected) document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  return { host, root };
}

async function unmountRoot(root: Root): Promise<void> {
  const idx = roots.indexOf(root);
  if (idx >= 0) roots.splice(idx, 1);
  await act(async () => {
    root.unmount();
  });
}

function makeMessages(count: number, prefix = 'm'): UnifiedMessage[] {
  return Array.from({ length: count }, (_, idx) => ({
    kind: 'text',
    id: `${prefix}-${idx}`,
    turnId: idx + 1,
    text: `line ${idx}`,
    streaming: false,
    createdAt: idx + 1,
  }));
}

function makeTurnMessages(turns: number, prefix = 't'): UnifiedMessage[] {
  const out: UnifiedMessage[] = [];
  for (let i = 0; i < turns; i += 1) {
    out.push({
      kind: 'user',
      id: `${prefix}-u-${i}`,
      turnId: i + 1,
      text: `question ${i}`,
      createdAt: i * 2 + 1,
    });
    out.push({
      kind: 'text',
      id: `${prefix}-a-${i}`,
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

  cleanups.push(() => {
    window.requestIdleCallback = origReq;
    window.cancelIdleCallback = origCancel;
  });

  return { callbacks, optionsLog, cancelCalls, flushOneIdle };
}

function installRafStub() {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  const cancelCalls: number[] = [];
  const origReq = window.requestAnimationFrame;
  const origCancel = window.cancelAnimationFrame;

  window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
    const id = nextId++;
    callbacks.set(id, cb);
    return id;
  });
  window.cancelAnimationFrame = vi.fn((id: number) => {
    cancelCalls.push(id);
    callbacks.delete(id);
  });

  const flushOneRaf = async () => {
    const entry = callbacks.entries().next().value as [number, FrameRequestCallback] | undefined;
    if (!entry) return false;
    const [id, cb] = entry;
    callbacks.delete(id);
    await act(async () => {
      cb(performance.now());
    });
    return true;
  };

  cleanups.push(() => {
    window.requestAnimationFrame = origReq;
    window.cancelAnimationFrame = origCancel;
  });

  return { callbacks, cancelCalls, flushOneRaf };
}

interface FakeIORecord {
  callback: IntersectionObserverCallback;
  options?: IntersectionObserverInit;
  observed: Element[];
  disconnected: boolean;
}

function installIntersectionStub() {
  const origIO = globalThis.IntersectionObserver;
  const instances: FakeIORecord[] = [];

  class FakeIO {
    private record: FakeIORecord;
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.record = { callback, options, observed: [], disconnected: false };
      instances.push(this.record);
    }
    observe(el: Element): void {
      this.record.observed.push(el);
    }
    unobserve(): void {}
    disconnect(): void {
      this.record.disconnected = true;
    }
    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }

  globalThis.IntersectionObserver = FakeIO as unknown as typeof IntersectionObserver;

  const findLatestByMargin = (margin: string): FakeIORecord | undefined => {
    for (let i = instances.length - 1; i >= 0; i -= 1) {
      if (instances[i]!.options?.rootMargin === margin) return instances[i];
    }
    return undefined;
  };

  const emitTo = async (
    inst: FakeIORecord | undefined,
    items: Array<{ isIntersecting: boolean; height?: number }>,
  ) => {
    if (!inst) throw new Error('Expected IntersectionObserver instance');
    await act(async () => {
      inst.callback(
        items.map((item) => {
          const h = item.height ?? 4800;
          return {
            isIntersecting: item.isIntersecting,
            target: inst.observed[0]!,
            boundingClientRect: {
              top: 0,
              bottom: h,
              left: 0,
              right: 768,
              width: 768,
              height: h,
              x: 0,
              y: 0,
              toJSON: () => ({}),
            },
          };
        }) as IntersectionObserverEntry[],
        inst as unknown as IntersectionObserver,
      );
    });
  };

  const emitNear = (isIntersecting: boolean) => emitTo(findLatestByMargin('600px 0px'), [{ isIntersecting }]);
  const emitNearEntries = (items: Array<{ isIntersecting: boolean; height?: number }>) =>
    emitTo(findLatestByMargin('600px 0px'), items);
  const emitDirect = (isIntersecting: boolean, height = 4800) =>
    emitTo(findLatestByMargin('0px'), [{ isIntersecting, height }]);

  cleanups.push(() => {
    globalThis.IntersectionObserver = origIO;
  });

  return { instances, findLatestByMargin, emitNear, emitNearEntries, emitDirect };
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

describe('ChatView entry stability & MessageList on-demand progressive mount', () => {
  beforeEach(() => {
    origResizeObserver = globalThis.ResizeObserver;
    origCyberslots = window.cyberslots;
    initialStoreState = useChatStore.getState();
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    vi.useFakeTimers();
    const perfNowSpy = vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    cleanups.push(() => perfNowSpy.mockRestore());
    window.cyberslots = new Proxy(
      {
        turnUsageCosts: vi.fn().mockResolvedValue([]),
        sessionMessagesGet: vi.fn().mockResolvedValue([]),
        sessionShadowRefusal: vi.fn().mockResolvedValue(null),
        sessionChangesList: vi.fn().mockResolvedValue([]),
        sessionTurnChangesSummary: vi.fn().mockResolvedValue({ messageIds: [] }),
        sessionWarmUp: vi.fn().mockResolvedValue(undefined),
        sessionUsageCost: vi.fn().mockResolvedValue(null),
        sessionMarkRead: vi.fn().mockResolvedValue(undefined),
      },
      { get: (target, key) => (key in target ? Reflect.get(target, key) : () => Promise.resolve(undefined)) },
    ) as unknown as typeof window.cyberslots;
  });

  afterEach(async () => {
    // 严格先卸载全部 React 根，再恢复全局桩（防止卸载 cleanup 调用已恢复为 undefined 的 cancelIdleCallback 抛错）。
    while (roots.length > 0) {
      const root = roots.pop();
      if (root) {
        await act(async () => {
          root.unmount();
        });
      }
    }
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    document.body.innerHTML = '';
    globalThis.ResizeObserver = origResizeObserver;
    window.cyberslots = origCyberslots;
    useChatStore.setState(initialStoreState, true);
    vi.useRealTimers();
  });

  it('ChatView root mounts directly without view-enter or view-enter-fade animation classes', async () => {
    const sid = 'sess-no-enter-anim';
    seedSession(sid, makeMessages(2), true);
    const { host, root } = mountHost();

    await act(async () => {
      root.render(<ChatView sessionId={sid} />);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    expect(host.querySelector('[data-chat-scroll]')).not.toBeNull();
    expect(host.querySelector('.view-enter')).toBeNull();
    expect(host.querySelector('.view-enter-fade')).toBeNull();
  });

  it('wires dual IO (600px near + 0px direct) & overflowAnchor:none, gates offscreen preload while atBottom, uses latest IO entry, and steps 12/batch off-bottom', async () => {
    const idle = installIdleStub();
    const io = installIntersectionStub();
    const sid = 'sess-prog-lazy';
    const msgs = makeMessages(70);
    seedSession(sid, msgs, true);
    const onMountedBatch = vi.fn();

    const scroller = document.createElement('div');
    scroller.style.overflowY = 'auto';
    document.body.appendChild(scroller);
    const { root } = mountHost(scroller);

    await act(async () => {
      root.render(
        <MessageList
          sessionId={sid}
          messages={msgs}
          progressiveMount={true}
          atBottom={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
          onMountedBatch={onMountedBatch}
        />,
      );
    });

    const placeholder = scroller.querySelector<HTMLDivElement>('[data-progressive-placeholder]');
    expect(placeholder).not.toBeNull();
    expect(placeholder!.style.overflowAnchor).toBe('none');
    expect(scroller.querySelectorAll('[data-msg-id]')).toHaveLength(40);
    expect(io.instances).toHaveLength(2);
    const nearIo = io.findLatestByMargin('600px 0px')!;
    const directIo = io.findLatestByMargin('0px')!;
    expect(nearIo.options?.root).toBe(scroller);
    expect(directIo.options?.root).toBe(scroller);

    // 占位仅落入 600px 离屏预载区（direct=false），atBottom=true 时不触发后台前插振动。
    await io.emitNear(true);
    await io.emitDirect(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(idle.callbacks.size).toBe(0);
    expect(scroller.querySelectorAll('[data-msg-id]')).toHaveLength(40);

    // 离底上滑（atBottom=false）：已处于预载区内，立即按 12/批（timeout=180）启动。
    await act(async () => {
      root.render(
        <MessageList
          sessionId={sid}
          messages={msgs}
          progressiveMount={true}
          atBottom={false}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
          onMountedBatch={onMountedBatch}
        />,
      );
    });
    expect(idle.callbacks.size).toBe(1);
    expect(idle.optionsLog[0]).toEqual({ timeout: 180 });

    await idle.flushOneIdle();
    expect(scroller.querySelectorAll('[data-msg-id]')).toHaveLength(52);
    expect(onMountedBatch).toHaveBeenLastCalledWith({ done: false, kind: 'prefix' });

    // 多条目同批投递 [true, false]：必须以最新条目 false 为准并取消挂起批次，不得被 entries.some 锁死。
    await io.emitNearEntries([{ isIntersecting: true }, { isIntersecting: false }]);
    expect(idle.callbacks.size).toBe(0);

    // 再次多条目 [false, true]：按最新条目 true 恢复加载直至完成（52 -> 64 -> 70）。
    await io.emitNearEntries([{ isIntersecting: false }, { isIntersecting: true }]);
    await idle.flushOneIdle();
    expect(scroller.querySelectorAll('[data-msg-id]')).toHaveLength(64);
    expect(onMountedBatch).toHaveBeenLastCalledWith({ done: false, kind: 'prefix' });

    await idle.flushOneIdle();
    expect(scroller.querySelectorAll('[data-msg-id]')).toHaveLength(70);
    expect(scroller.querySelector('[data-progressive-placeholder]')).toBeNull();
    expect(onMountedBatch).toHaveBeenLastCalledWith({ done: true, kind: 'prefix' });
    expect(nearIo.disconnected).toBe(true);
    expect(directIo.disconnected).toBe(true);
  });

  it('uses independent 0px directIo for 32/batch rAF acceleration across viewport edge and cancels rAF on leave', async () => {
    const idle = installIdleStub();
    const raf = installRafStub();
    const io = installIntersectionStub();
    const sid = 'sess-prog-direct';
    const msgs = makeMessages(150);
    seedSession(sid, msgs, true);

    const scroller = document.createElement('div');
    scroller.style.overflowY = 'auto';
    document.body.appendChild(scroller);
    const { root } = mountHost(scroller);

    await act(async () => {
      root.render(
        <MessageList
          sessionId={sid}
          messages={msgs}
          progressiveMount={true}
          atBottom={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    expect(scroller.querySelectorAll('[data-msg-id]')).toHaveLength(40);

    // 先进入 600px 离屏预载区（atBottom=true 仍抑制）
    await io.emitNear(true);
    expect(raf.callbacks.size).toBe(0);
    expect(idle.callbacks.size).toBe(0);

    // 穿越 0px 真实视口边沿进入直露态：独立 directIo 触发，无视 atBottom 改走 requestAnimationFrame + 32 项加速。
    // 给 scroller 设非零 top=48 隔离 scrollParentOf(el) 滚动根读取（防回落到 window 0 掩盖 bug）；
    // 所有 spy 挂入 cleanups 保证中途断言失败也能完整恢复。
    const placeholder = scroller.querySelector<HTMLDivElement>('[data-progressive-placeholder]')!;
    let phRect = { top: -52, bottom: 398, height: 450 };
    const scrollerRectSpy = vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(
      () => ({ top: 48, bottom: 948, left: 0, right: 768, width: 768, height: 900, x: 0, y: 48, toJSON: () => ({}) }),
    );
    const phRectSpy = vi.spyOn(placeholder, 'getBoundingClientRect').mockImplementation(
      () => ({
        top: phRect.top,
        bottom: phRect.bottom,
        left: 0,
        right: 768,
        width: 768,
        height: phRect.height,
        x: 0,
        y: phRect.top,
        toJSON: () => ({}),
      }),
    );
    cleanups.push(() => {
      scrollerRectSpy.mockRestore();
      phRectSpy.mockRestore();
    });

    await io.emitDirect(true, 450);
    expect(raf.callbacks.size).toBe(1);
    expect(idle.callbacks.size).toBe(0);

    // 仍在 0px 视口内（bottom=398 > rootTop=48）：rAF 正常推进 +32 项（40 -> 72）并续排下一帧 rAF。
    await raf.flushOneRaf();
    expect(scroller.querySelectorAll('[data-msg-id]')).toHaveLength(72);
    expect(raf.callbacks.size).toBe(1);

    // 边沿相切（bottom=48 === rootTop=48，Blink InclusiveIntersect 仍报 isIntersecting:true）：
    // 不得提前让出造成永久死锁，必须继续推进 +32 项（72 -> 104）！
    phRect = { top: -402, bottom: 48, height: 450 };
    await raf.flushOneRaf();
    expect(scroller.querySelectorAll('[data-msg-id]')).toHaveLength(104);
    expect(raf.callbacks.size).toBe(1);

    // 1.25x/1.5x DPI 亚像素余量边界（bottom=47 === rootTop - 1，严格落在闭区间 [rootTop-1, rootTop]）：
    // 同时击杀 DIRECT_OVERSHOOT_EPS_PX 缩为 0/0.5 与 `<` 误写为 `<=` 两类变异，仍推进 +32 项（104 -> 136）。
    phRect = { top: -403, bottom: 47, height: 450 };
    await raf.flushOneRaf();
    expect(scroller.querySelectorAll('[data-msg-id]')).toHaveLength(136);
    expect(raf.callbacks.size).toBe(1);

    // 严格离开 scroller 上缘 >1px（bottom=40 < 48-1=47，但仍 >0 以严格证明消费了 scrollParentOf 而非 window top=0）：
    // 同帧 Step 13 rAF 先于 Step 15 directIo(false) 执行时直接让出，避免多挂一批冗余 32 项！
    phRect = { top: -410, bottom: 40, height: 450 };
    await raf.flushOneRaf();
    expect(scroller.querySelectorAll('[data-msg-id]')).toHaveLength(136);
    expect(raf.callbacks.size).toBe(0);

    // 同帧 Step 15 directIo(false) 送达后收敛；再次进入直露态并在仍相交时离开，验证 cancelAnimationFrame 立即取消。
    await io.emitDirect(false, 450);
    phRect = { top: -52, bottom: 398, height: 450 };
    await io.emitDirect(true, 450);
    expect(raf.callbacks.size).toBe(1);
    const cancelsBefore = raf.cancelCalls.length;
    await io.emitDirect(false, 450);
    expect(raf.cancelCalls.length).toBeGreaterThan(cancelsBefore);
    expect(raf.callbacks.size).toBe(0);
    expect(idle.callbacks.size).toBe(0);

    // 再次进入直露态但 height=0（隐藏容器）：不得误触发加速。
    await io.emitDirect(true, 0);
    expect(raf.callbacks.size).toBe(0);
  });

  it('falls back to setTimeout(16) when IntersectionObserver and requestIdleCallback are both unavailable and cleans up on unmount', async () => {
    const origIO = globalThis.IntersectionObserver;
    const origReqIdle = window.requestIdleCallback;
    const origCancelIdle = window.cancelIdleCallback;
    // @ts-expect-error test no-IO + no-rIC environment fallback
    globalThis.IntersectionObserver = undefined;
    // @ts-expect-error test setTimeout fallback
    window.requestIdleCallback = undefined;
    // @ts-expect-error test setTimeout fallback
    window.cancelIdleCallback = undefined;
    cleanups.push(() => {
      globalThis.IntersectionObserver = origIO;
      window.requestIdleCallback = origReqIdle;
      window.cancelIdleCallback = origCancelIdle;
    });

    const sid = 'sess-no-io-no-ric';
    const msgs = makeMessages(70);
    seedSession(sid, msgs, true);
    const onMountedBatch = vi.fn();
    const { host, root } = mountHost();

    await act(async () => {
      root.render(
        <MessageList
          sessionId={sid}
          messages={msgs}
          progressiveMount={true}
          atBottom={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
          onMountedBatch={onMountedBatch}
        />,
      );
    });
    expect(host.querySelectorAll('[data-msg-id]')).toHaveLength(40);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(16);
    });
    expect(host.querySelectorAll('[data-msg-id]')).toHaveLength(52);
    expect(onMountedBatch).toHaveBeenCalledTimes(1);

    // 卸载前确认后续 fallback setTimeout 已挂起；卸载瞬间必须 clearTimeout 清零（防止假通过）。
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await unmountRoot(root);
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(onMountedBatch).toHaveBeenCalledTimes(1);
  });

  it('handles seeded reset (hydrated:true empty->populated), foldFinishedTurns shrink, undoToMessage lastPinnable preservation, and rapid A->B->A visibility reset', async () => {
    const idle = installIdleStub();
    const raf = installRafStub();
    const io = installIntersectionStub();
    const onBatch = vi.fn();

    // 1. seeded 复位：hydrated 一开始就是 true 但 messages=[]，后续一次性载入 70 条时仍须复位到尾 40 项。
    const sidSeed = 'sess-seeded';
    const msgsSeed = makeMessages(70, 'sd');
    seedSession(sidSeed, [], true);
    const { host: hSeed, root: rSeed } = mountHost();
    await act(async () => {
      rSeed.render(
        <MessageList
          sessionId={sidSeed}
          messages={[]}
          progressiveMount={true}
          atBottom={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
          onMountedBatch={onBatch}
        />,
      );
    });
    expect(hSeed.querySelectorAll('[data-msg-id]')).toHaveLength(0);

    await act(async () => {
      seedSession(sidSeed, msgsSeed, true);
      rSeed.render(
        <MessageList
          sessionId={sidSeed}
          messages={msgsSeed}
          progressiveMount={true}
          atBottom={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
          onMountedBatch={onBatch}
        />,
      );
    });
    expect(hSeed.querySelectorAll('[data-msg-id]')).toHaveLength(40);
    expect(onBatch).not.toHaveBeenCalled();

    // 2. 回合折叠（70 -> 66）：start 保持 30 不变，不误前插隐藏前缀；
    //    继续缩减至 35（严格满足 0 < mountState.start(30) < items.length(35) <= 40，精准隔离 items.length <= PROGRESSIVE_INITIAL_TAIL，
    //    不落入 mountState.start >= items.length 掩盖分支）：effectiveStart 必须归零全挂 35 项并移除占位节点。
    await act(async () => {
      rSeed.render(
        <MessageList
          sessionId={sidSeed}
          messages={msgsSeed.slice(0, 66)}
          progressiveMount={true}
          atBottom={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
          onMountedBatch={onBatch}
        />,
      );
    });
    expect(hSeed.querySelectorAll('[data-msg-id]')).toHaveLength(36);
    expect(onBatch).not.toHaveBeenCalled();

    await act(async () => {
      rSeed.render(
        <MessageList
          sessionId={sidSeed}
          messages={msgsSeed.slice(0, 35)}
          progressiveMount={true}
          atBottom={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
          onMountedBatch={onBatch}
        />,
      );
    });
    expect(hSeed.querySelectorAll('[data-msg-id]')).toHaveLength(35);
    expect(hSeed.querySelector('[data-progressive-placeholder]')).toBeNull();
    await unmountRoot(rSeed);

    // 2b. hydrated: false -> true 复位（即使水合前已有部分消息导致 seeded=true，水合完成仍须复位尾 40 项，
    //     且水合前残留的 direct=true 必须一并清零；使用订阅 store 的包裹组件与真实 ChatView 同构，
    //     确保 messages 与 hydrated 在同一次 SyncLane 批次内原子提交）。
    const EMPTY_MSGS: UnifiedMessage[] = [];
    function StoreBoundMessageList({ sessionId }: { sessionId: string }): JSX.Element {
      const storeMsgs = useChatStore((s) => s.ui[sessionId]?.messages ?? EMPTY_MSGS);
      return (
        <MessageList
          sessionId={sessionId}
          messages={storeMsgs}
          progressiveMount={true}
          atBottom={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />
      );
    }
    const sidHyd = 'sess-hyd-false-to-true';
    const msgsHyd = makeMessages(70, 'hy');
    seedSession(sidHyd, msgsHyd.slice(0, 5), false);
    const { host: hHyd, root: rHyd } = mountHost();
    await act(async () => {
      rHyd.render(<StoreBoundMessageList sessionId={sidHyd} />);
    });
    expect(hHyd.querySelectorAll('[data-msg-id]')).toHaveLength(5);

    await act(async () => {
      seedSession(sidHyd, msgsHyd, true);
    });
    expect(hHyd.querySelectorAll('[data-msg-id]')).toHaveLength(40);
    await unmountRoot(rHyd);

    const sidHydVis = 'sess-hyd-clear-direct';
    seedSession(sidHydVis, msgsHyd, false);
    const { root: rHydVis } = mountHost();
    await act(async () => {
      rHydVis.render(<StoreBoundMessageList sessionId={sidHydVis} />);
    });
    await io.emitDirect(true, 450);
    expect(raf.callbacks.size).toBe(1);
    await act(async () => {
      seedSession(sidHydVis, msgsHyd, true);
    });
    expect(raf.callbacks.size).toBe(0);
    await unmountRoot(rHydVis);

    // 3. undoToMessage 截断：同时覆盖 start >= items.length（回落 targetStart）与
    //    start < items.length（精准命中 lastPinnable >= 0 ? Math.min(mountState.start, lastPinnable)）。
    const sidUndo = 'sess-undo';
    // 3a. 构造 100 项：Q14 在 52，Q15 在 58 → initial start = 58；截断到 58（start >= length）→ 回落 targetStart，Q14 已挂载且非 1 条坍缩。
    const undoMsgs: UnifiedMessage[] = Array.from({ length: 100 }, (_, i) =>
      i === 52 || i === 58
        ? { kind: 'user', id: `q-${i}`, turnId: i, text: `question ${i}`, createdAt: i + 1 }
        : { kind: 'text', id: `tx-${i}`, turnId: i, text: `reply ${i}`, streaming: false, createdAt: i + 1 },
    );
    seedSession(sidUndo, undoMsgs, true);
    const { host: hUndo, root: rUndo } = mountHost();
    await act(async () => {
      rUndo.render(
        <MessageList
          sessionId={sidUndo}
          messages={undoMsgs}
          progressiveMount={true}
          atBottom={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    expect(hUndo.querySelector('[data-msg-id="q-58"]')).not.toBeNull();
    expect(hUndo.querySelector('[data-msg-id="q-52"]')).toBeNull();

    await act(async () => {
      rUndo.render(
        <MessageList
          sessionId={sidUndo}
          messages={undoMsgs.slice(0, 58)}
          progressiveMount={true}
          atBottom={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    expect(hUndo.querySelector('[data-msg-id="q-52"]')).not.toBeNull();
    expect(hUndo.querySelectorAll('[data-msg-id]').length).toBeGreaterThanOrEqual(40);
    await unmountRoot(rUndo);

    // 3b. 构造 100 项：Q14 在 52，Q15 在 65 → initial start = min(60, 65) = 60；
    //     截断到 65（删掉 Q15）：此时 mountState.start(60) < items.length(65)，精准命中 Math.min(60, 52)=52 保证 Q14 可见。
    const sidUndoMid = 'sess-undo-mid';
    const undoMidMsgs: UnifiedMessage[] = Array.from({ length: 100 }, (_, i) =>
      i === 52 || i === 65
        ? { kind: 'user', id: `qm-${i}`, turnId: i, text: `question ${i}`, createdAt: i + 1 }
        : { kind: 'text', id: `txm-${i}`, turnId: i, text: `reply ${i}`, streaming: false, createdAt: i + 1 },
    );
    seedSession(sidUndoMid, undoMidMsgs, true);
    const { host: hUndoMid, root: rUndoMid } = mountHost();
    await act(async () => {
      rUndoMid.render(
        <MessageList
          sessionId={sidUndoMid}
          messages={undoMidMsgs}
          progressiveMount={true}
          atBottom={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    expect(hUndoMid.querySelector('[data-msg-id="qm-65"]')).not.toBeNull();
    expect(hUndoMid.querySelector('[data-msg-id="qm-52"]')).toBeNull();

    await act(async () => {
      rUndoMid.render(
        <MessageList
          sessionId={sidUndoMid}
          messages={undoMidMsgs.slice(0, 65)}
          progressiveMount={true}
          atBottom={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    expect(hUndoMid.querySelector('[data-msg-id="qm-52"]')).not.toBeNull();
    expect(hUndoMid.querySelectorAll('[data-msg-id]')).toHaveLength(13);
    await unmountRoot(rUndoMid);

    // 4. 快速 A (direct=true) -> B (hasHiddenPrefix=true, IO 未回调) -> A：
    //    切走时必须无条件重置 placeholderVisibility，切回 A 首帧不得因残留 direct=true 误排队 rAF 32 项加速。
    const sidA = 'sess-rapid-a';
    const sidB = 'sess-rapid-b';
    const msgsA = makeMessages(70, 'ra');
    const msgsB = makeMessages(70, 'rb');
    seedSession(sidA, msgsA, true);
    const { root: rRapid } = mountHost();
    await act(async () => {
      rRapid.render(
        <MessageList
          sessionId={sidA}
          messages={msgsA}
          progressiveMount={true}
          atBottom={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    await io.emitDirect(true, 450);
    expect(raf.callbacks.size).toBe(1);

    await act(async () => {
      seedSession(sidB, msgsB, true);
      rRapid.render(
        <MessageList
          sessionId={sidB}
          messages={msgsB}
          progressiveMount={true}
          atBottom={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    expect(raf.callbacks.size).toBe(0);
    expect(idle.callbacks.size).toBe(0);

    // 在 B 的 IO 尚未触发前立即切回 A：不得复用旧 direct=true。
    await act(async () => {
      seedSession(sidA, msgsA, true);
      rRapid.render(
        <MessageList
          sessionId={sidA}
          messages={msgsA}
          progressiveMount={true}
          atBottom={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    expect(raf.callbacks.size).toBe(0);
    expect(idle.callbacks.size).toBe(0);
    await unmountRoot(rRapid);
  });

  it('supports hasRestoreRatio, searchHighlight bypass, ensureMountedRef, and clean unmount cancellation', async () => {
    const idle = installIdleStub();
    const io = installIntersectionStub();
    const sid = 'sess-prog-bypass';
    const msgs = makeMessages(70);
    seedSession(sid, msgs, true);

    // hasRestoreRatio=true 立即全挂
    const { host: hRestore, root: rRestore } = mountHost();
    await act(async () => {
      rRestore.render(
        <MessageList
          sessionId={sid}
          messages={msgs}
          progressiveMount={true}
          hasRestoreRatio={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    expect(hRestore.querySelectorAll('[data-msg-id]')).toHaveLength(70);
    await unmountRoot(rRestore);

    // searchHighlight 首挂命中早期消息：仅挂锚点周边窗口（不再从 start=0 全挂）
    const { host: hSearch, root: rSearch } = mountHost();
    await act(async () => {
      useChatStore.setState({ searchHighlight: { sessionId: sid, messageId: 'm-3', query: '', nonce: 1 } });
      rSearch.render(
        <MessageList
          sessionId={sid}
          messages={msgs}
          progressiveMount={true}
          hasRestoreRatio={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    expect(hSearch.querySelectorAll('[data-msg-id]')).toHaveLength(40);
    expect(hSearch.querySelector('[data-msg-id="m-3"]')).not.toBeNull();
    expect(hSearch.querySelector('[data-progressive-placeholder="top"]')).toBeNull();
    expect(hSearch.querySelector('[data-progressive-placeholder="bottom"]')).not.toBeNull();
    await unmountRoot(rSearch);
    useChatStore.setState({ searchHighlight: null });

    // searchHighlight 运行时命中大历史中间位置（200 条里命中 m-80）：仅挂锚点周边窗口 [60, 101) = 41 项，
    // 清空 searchHighlight 后维持窗口不弹回，向上/向下均按需补挂，点「回到底部」一键切回尾部 40 项。
    const sidLong = 'sess-prog-anchor-long';
    const longMsgs = makeMessages(200, 'lm');
    seedSession(sidLong, longMsgs, true);
    const onSearchBatch = vi.fn();
    const onHiddenSuffixChange = vi.fn();
    const jumpToTailRef = createRef<(() => boolean) | null>() as { current: (() => boolean) | null };
    const { host: hSearchRt, root: rSearchRt } = mountHost();
    await act(async () => {
      rSearchRt.render(
        <MessageList
          sessionId={sidLong}
          messages={longMsgs}
          progressiveMount={true}
          atBottom={false}
          hasRestoreRatio={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
          jumpToTailRef={jumpToTailRef}
          onMountedBatch={onSearchBatch}
          onHiddenSuffixChange={onHiddenSuffixChange}
        />,
      );
    });
    expect(hSearchRt.querySelectorAll('[data-msg-id]')).toHaveLength(200);
    await act(async () => {
      useChatStore.setState({ searchHighlight: { sessionId: sidLong, messageId: 'lm-80', query: '', nonce: 2 } });
    });
    // 从全挂切到另一个冷/未全挂会话验证锚点窗口（含 hasRestoreRatio=true 仍不爆炸全挂）
    const sidAnchor = 'sess-prog-anchor-restore';
    seedSession(sidAnchor, longMsgs, true);
    onSearchBatch.mockClear();
    onHiddenSuffixChange.mockClear();
    await act(async () => {
      rSearchRt.render(
        <MessageList
          sessionId={sidAnchor}
          messages={longMsgs}
          progressiveMount={true}
          atBottom={false}
          hasRestoreRatio={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
          jumpToTailRef={jumpToTailRef}
          onMountedBatch={onSearchBatch}
          onHiddenSuffixChange={onHiddenSuffixChange}
        />,
      );
    });
    await act(async () => {
      useChatStore.setState({ searchHighlight: { sessionId: sidAnchor, messageId: 'lm-80', query: '', nonce: 3 } });
    });
    // 注意：sidAnchor 初始因 hasRestoreRatio 挂了 200 项，换新会话带 searchHighlight 挂载验证首帧锚点窗口：
    await unmountRoot(rSearchRt);
    const sidAnchorFresh = 'sess-prog-anchor-fresh';
    seedSession(sidAnchorFresh, longMsgs, true);
    onSearchBatch.mockClear();
    onHiddenSuffixChange.mockClear();
    useChatStore.setState({ searchHighlight: { sessionId: sidAnchorFresh, messageId: 'lm-80', query: '', nonce: 4 } });
    const { host: hFresh, root: rFresh } = mountHost();
    await act(async () => {
      rFresh.render(
        <MessageList
          sessionId={sidAnchorFresh}
          messages={longMsgs}
          progressiveMount={true}
          atBottom={false}
          hasRestoreRatio={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
          jumpToTailRef={jumpToTailRef}
          onMountedBatch={onSearchBatch}
          onHiddenSuffixChange={onHiddenSuffixChange}
        />,
      );
    });
    // 窗口居中于 lm-80：[60, 101) = 41 项；同时存在上下双占位，且定位期间暂停自动扩窗
    expect(hFresh.querySelectorAll('[data-msg-id]')).toHaveLength(41);
    expect(hFresh.querySelector('[data-msg-id="lm-80"]')).not.toBeNull();
    expect(hFresh.querySelector('[data-progressive-placeholder="top"]')).not.toBeNull();
    expect(hFresh.querySelector('[data-progressive-placeholder="bottom"]')).not.toBeNull();
    expect(onHiddenSuffixChange).toHaveBeenLastCalledWith(true);
    // 定位期间即使触发 near/direct IO，也必须暂停扩窗
    await io.emitNear(true);
    await io.emitDirect(true);
    expect(idle.callbacks.size).toBe(0);
    expect(hFresh.querySelectorAll('[data-msg-id]')).toHaveLength(41);
    // 消费 searchHighlight 后仍稳稳停留在锚点窗口（不回弹到尾部，也不因 hasRestoreRatio 爆炸全挂）
    await act(async () => {
      useChatStore.setState({ searchHighlight: null });
    });
    expect(hFresh.querySelectorAll('[data-msg-id]')).toHaveLength(41);
    expect(hFresh.querySelector('[data-msg-id="lm-80"]')).not.toBeNull();
    // 底部占位触发 nearIo 后向下按需扩展 +12 项（41 -> 53，挂出 lm-112）
    await io.emitDirect(false);
    await io.emitNear(true);
    expect(idle.callbacks.size).toBeGreaterThan(0);
    await idle.flushOneIdle();
    expect(hFresh.querySelectorAll('[data-msg-id]')).toHaveLength(53);
    expect(hFresh.querySelector('[data-msg-id="lm-112"]')).not.toBeNull();
    expect(onSearchBatch).toHaveBeenCalledWith({ done: false, kind: 'suffix' });
    // 即使仍有活跃 searchHighlight，点击「回到底部」也会清掉高亮并一键切回尾部 40 项（不受 hasRestoreRatio 影响）
    await act(async () => {
      useChatStore.setState({ searchHighlight: { sessionId: sidAnchorFresh, messageId: 'lm-80', query: '', nonce: 5 } });
    });
    let teleported = false;
    await act(async () => {
      teleported = jumpToTailRef.current?.() === true;
    });
    expect(teleported).toBe(true);
    expect(useChatStore.getState().searchHighlight).toBeNull();
    expect(hFresh.querySelectorAll('[data-msg-id]')).toHaveLength(40);
    expect(hFresh.querySelector('[data-msg-id="lm-199"]')).not.toBeNull();
    expect(hFresh.querySelector('[data-progressive-placeholder="bottom"]')).toBeNull();
    expect(hFresh.querySelector('[data-progressive-placeholder="top"]')).not.toBeNull();
    expect(onHiddenSuffixChange).toHaveBeenLastCalledWith(false);
    await unmountRoot(rFresh);
    useChatStore.setState({ searchHighlight: null });

    // ensureMountedRef 同步全挂 + 断开双 observer
    const ensureMountedRef = createRef<(() => void) | null>() as { current: (() => void) | null };
    const onMountedBatch = vi.fn();
    const { host: hEnsure, root: rEnsure } = mountHost();
    await act(async () => {
      rEnsure.render(
        <MessageList
          sessionId={sid}
          messages={msgs}
          progressiveMount={true}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
          ensureMountedRef={ensureMountedRef}
          onMountedBatch={onMountedBatch}
        />,
      );
    });
    const ensureNear = io.findLatestByMargin('600px 0px')!;
    const ensureDirect = io.findLatestByMargin('0px')!;
    expect(hEnsure.querySelectorAll('[data-msg-id]')).toHaveLength(40);
    await act(async () => {
      ensureMountedRef.current?.();
    });
    expect(hEnsure.querySelectorAll('[data-msg-id]')).toHaveLength(70);
    expect(onMountedBatch).toHaveBeenCalledWith({ done: true, kind: 'prefix' });
    expect(ensureNear.disconnected).toBe(true);
    expect(ensureDirect.disconnected).toBe(true);
    await unmountRoot(rEnsure);

    // 卸载时断开双 observer 并取消已排队 idle 句柄
    const { root: rUnmount } = mountHost();
    await act(async () => {
      rUnmount.render(
        <MessageList
          sessionId={sid}
          messages={msgs}
          progressiveMount={true}
          atBottom={false}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    const unmountNear = io.findLatestByMargin('600px 0px')!;
    const unmountDirect = io.findLatestByMargin('0px')!;
    await io.emitNear(true);
    expect(idle.callbacks.size).toBe(1);
    const cancelsBefore = idle.cancelCalls.length;
    await unmountRoot(rUnmount);
    expect(unmountNear.disconnected).toBe(true);
    expect(unmountDirect.disconnected).toBe(true);
    expect(idle.cancelCalls.length).toBeGreaterThan(cancelsBefore);
  });

  it('StreamViewport wires atBottom, flushes trailing 250ms, refreshes trailing stamp, cancels trailing on done & sessionId switch', async () => {
    const idle = installIdleStub();
    const io = installIntersectionStub();
    const sid1 = 'sess-sv-1';
    const sid2 = 'sess-sv-2';
    const sid3 = 'sess-sv-3';
    // 61 turns = 122 render items -> tail 40 (start=82), batches: 82->70->58->46->34->22->10->0（7 批）
    const msgs1 = makeTurnMessages(61, 's1');
    const msgs2 = makeTurnMessages(61, 's2');
    const msgs3 = makeTurnMessages(61, 's3');
    // QuestionPin 与 TurnRail 均已收敛为单次 querySelectorAll('[data-msg-id]')，每批重测共 2 次 qsa + 0 次 qs。
    const perTickQsa = 2;
    seedSession(sid1, msgs1, true);
    const acknowledgePrependScroll = vi.fn();
    const baseStick = {
      scrollRef: createRef<HTMLDivElement>(),
      contentRef: createRef<HTMLDivElement>(),
      onScroll: vi.fn(),
      scrollToBottom: vi.fn(),
      interrupt: vi.fn(),
      acknowledgePrependScroll,
    };

    const { host, root } = mountHost();
    // 1. 先验证 stick.atBottom=true 透传给 MessageList：nearIo 触发也不排队批次
    await act(async () => {
      root.render(
        <StreamViewport
          surface="main"
          sessionId={sid1}
          messages={msgs1}
          stick={{ ...baseStick, atBottom: true }}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    // 独立 act 冲完首次挂载后 TurnRail 排队的初始 rAF，避免计入后续批次窗口。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    await io.emitNear(true);
    expect(idle.callbacks.size).toBe(0);

    // 切为 atBottom=false 解锁预载
    await act(async () => {
      root.render(
        <StreamViewport
          surface="main"
          sessionId={sid1}
          messages={msgs1}
          stick={{ ...baseStick, atBottom: false }}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    expect(idle.callbacks.size).toBe(1);

    const scroller = host.querySelector<HTMLDivElement>('[data-chat-scroll]')!;
    const qsSpy = vi.spyOn(scroller, 'querySelector');
    const qsaSpy = vi.spyOn(scroller, 'querySelectorAll');
    cleanups.push(() => {
      qsSpy.mockRestore();
      qsaSpy.mockRestore();
    });

    // Batch 1 (82 -> 70, done=false, t=20): 首沿放行
    await idle.flushOneIdle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    const callsAfterB1 = qsaSpy.mock.calls.length;
    expect(qsSpy).toHaveBeenCalledTimes(0);
    expect(callsAfterB1).toBe(perTickQsa);
    expect(acknowledgePrependScroll).toHaveBeenCalledTimes(1);
    expect(acknowledgePrependScroll).toHaveBeenLastCalledWith({ snapToBottomIfFollowing: true });

    // Batch 2 (70 -> 58, done=false, t=40, elapsed=20<250 挂 230ms 尾沿到期 t=270) 后离开预载区暂停；
    // 被节流的批次仍必须无条件调用 acknowledgePrependScroll。
    await idle.flushOneIdle();
    await io.emitNear(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(qsaSpy.mock.calls.length).toBe(callsAfterB1);
    expect(acknowledgePrependScroll).toHaveBeenCalledTimes(2);
    expect(acknowledgePrependScroll).toHaveBeenLastCalledWith({ snapToBottomIfFollowing: true });

    // 推进至尾沿到期（t=60 -> 270）：即使 done=false，尾沿仍补发重测并刷新 lastBatchVersionAtRef=270；
    // 再单独推进 20ms（t=290）冲完 TurnRail 由本次尾沿排队的 rAF。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(210);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    const callsAfterTrailingB2 = qsaSpy.mock.calls.length;
    expect(callsAfterTrailingB2).toBe(perTickQsa * 2);

    // t=290 推 Batch 3 (58 -> 46)：距首沿 270ms>=250，但距尾沿仅 20ms<250，
    // 必须重新被节流（在假时钟下严格证明尾沿刷新了 lastBatchVersionAtRef），且仍调用 acknowledgePrependScroll！
    await io.emitNear(true);
    await idle.flushOneIdle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(qsaSpy.mock.calls.length).toBe(callsAfterTrailingB2);
    expect(acknowledgePrependScroll).toHaveBeenCalledTimes(3);

    // 推进 210ms（t=310 -> 520）让 Batch 3 尾沿触发（并单独推进 20ms 冲完 TurnRail rAF -> t=540）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(210);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    const callsAfterTrailingB3 = qsaSpy.mock.calls.length;
    expect(callsAfterTrailingB3).toBe(perTickQsa * 3);

    // 再推进 240ms（t=540 -> 780，elapsed=260>=250）窗口重开后跑 Batch 4 (46 -> 34) 首沿
    await act(async () => {
      await vi.advanceTimersByTimeAsync(240);
    });
    await idle.flushOneIdle(); // Batch 4: 46 -> 34 首沿（lastBatchVersionAtRef=780）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    const callsAfterB4 = qsaSpy.mock.calls.length;
    expect(callsAfterB4).toBe(perTickQsa * 4);
    expect(acknowledgePrependScroll).toHaveBeenCalledTimes(4);

    // 同一 250ms 节流窗口内连续触发两批（B5a: 34->22、B5b: 22->10）：
    // B5a 挂出唯一尾沿定时器，B5b 命中 trailingBatchTimerRef.current !== null 不得重复挂第二个定时器！
    await idle.flushOneIdle(); // B5a: 34 -> 22
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(qsaSpy.mock.calls.length).toBe(callsAfterB4);
    expect(acknowledgePrependScroll).toHaveBeenCalledTimes(5);
    const timersAfterB5a = vi.getTimerCount();
    expect(timersAfterB5a).toBe(1);

    await idle.flushOneIdle(); // B5b: 22 -> 10（同窗第二批）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(qsaSpy.mock.calls.length).toBe(callsAfterB4);
    expect(acknowledgePrependScroll).toHaveBeenCalledTimes(6);
    expect(vi.getTimerCount()).toBe(timersAfterB5a);

    // Batch 6 (10 -> 0, done=true) 取消尾沿并立即冲刷 -> 定时器归零，再推进 300ms 绝无残留尾沿补发！
    await idle.flushOneIdle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    const callsAfterDone = qsaSpy.mock.calls.length;
    expect(callsAfterDone).toBe(perTickQsa * 5);
    expect(acknowledgePrependScroll).toHaveBeenCalledTimes(7);
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(qsaSpy.mock.calls.length).toBe(callsAfterDone);
    expect(qsSpy).toHaveBeenCalledTimes(0);
    expect(host.querySelector('[data-progressive-placeholder="top"]')).toBeNull();
    // Phase 1A 双向回收：122 项触及前缀 0 时超过滞回阈值 112，底部自动回收为 96 项有界窗口并挂出底部占位。
    expect(host.querySelector('[data-progressive-placeholder="bottom"]')).not.toBeNull();

    // 2. 切 sessionId 清理挂起尾沿定时器 + 复位 lastBatchVersionAtRef：
    //    先在 sid2 跑两批（B1 首沿 + B2 挂尾沿），立即切回 sid1（2 条短消息），推进 300ms 确认旧尾沿已取消。
    await act(async () => {
      seedSession(sid2, msgs2, true);
      root.render(
        <StreamViewport
          surface="main"
          sessionId={sid2}
          messages={msgs2}
          stick={{ ...baseStick, atBottom: false }}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    await io.emitNear(true);
    await idle.flushOneIdle(); // sid2 B1 首沿
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    await idle.flushOneIdle(); // sid2 B2 挂尾沿（230ms 后到期）
    await act(async () => {
      seedSession(sid1, makeTurnMessages(2, 's1short'), true);
      root.render(
        <StreamViewport
          surface="main"
          sessionId={sid1}
          messages={makeTurnMessages(2, 's1short')}
          stick={{ ...baseStick, atBottom: false }}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    const callsAfterSwitchShort = qsaSpy.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(qsaSpy.mock.calls.length).toBe(callsAfterSwitchShort);

    // 再验证 250ms 窗口内切 sessionId 立刻复位 lastBatchVersionAtRef：
    // sid2 B1 首沿触发后仅过 20ms 立即切到 sid3，sid3 的 B1 必须当场首沿放行而不被 sid2 残余窗口节流！
    await act(async () => {
      seedSession(sid2, msgs2, true);
      root.render(
        <StreamViewport
          surface="main"
          sessionId={sid2}
          messages={msgs2}
          stick={{ ...baseStick, atBottom: false }}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    await io.emitNear(true);
    await idle.flushOneIdle(); // sid2 B1 首沿（写下时间戳 t）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    // 仅过 20ms（<250ms）立即切换到 sid3
    await act(async () => {
      seedSession(sid3, msgs3, true);
      root.render(
        <StreamViewport
          surface="main"
          sessionId={sid3}
          messages={msgs3}
          stick={{ ...baseStick, atBottom: false }}
          fetchTurnCosts={false}
          disableTranscriptHost={true}
        />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    const callsBeforeSid3B1 = qsaSpy.mock.calls.length;
    await io.emitNear(true);
    await idle.flushOneIdle(); // 距 sid2 B1 仅 40ms<250，但 sessionId 已切换，必须首沿立即放行！
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(qsaSpy.mock.calls.length).toBe(callsBeforeSid3B1 + perTickQsa);
    expect(qsSpy).toHaveBeenCalledTimes(0);

    // 3. 卸载时必须清理仍在挂起的尾沿定时器（精准覆盖 StreamViewport effect cleanup）：
    await idle.flushOneIdle(); // sid3 B2 挂起尾沿定时器
    expect(vi.getTimerCount()).toBe(1);
    await unmountRoot(root);
    expect(vi.getTimerCount()).toBe(0);
  });
});
