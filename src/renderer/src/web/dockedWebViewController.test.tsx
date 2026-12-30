// @vitest-environment jsdom
/**
 * DockedWebViewController、useDockedWebView 与 DockReveal 状态机边界单测（契约 843 / 877）：
 *   1. 切会话 A↔B（含重叠挂载 B 先挂 A 后卸）在 t=0ms 同步发出 webSetBounds('A', null)；
 *   2. 路由切至 Usage/Settings/Cron/Archived/MissionControl/NewSession/Race 时 t=0ms 即隐；
 *   3. 壳层视图离场动画期间持续隐藏，注销后经 rAF 恢复；
 *   4. DockReveal 收起动画期跟手裁剪，裁至 ≤4px 归一化隐藏一次，中途切路由 t=0ms 即隐；
 *   5. overlay 冻帧抓图与在途竞态（升级 view/route、恢复、detached、background tab t=0ms 作废与 resetKey）；
 *   6. view.epoch 换代、逐帧 boundsSeq 隔离、confirmedShownSessionId 防漏隐藏与瞬态/持续失败重试上限；
 *   7. blocking 故障与恢复、重叠 null-host 与同元素重附着 token 隔离、disposeForHmr 安全隐藏；
 *   8. visibleRectOf 独立 X/Y overflow 裁剪、border 扣减、fixed 截断与视口四边裁剪；
 *   9. 真实 React <StrictMode> 下的 useDockedWebView（含 blocking 切换）与 DockReveal 双 rAF/350ms 兜底。
 */

import { act, StrictMode, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WebViewState, WebViewStateNormal } from '@shared/webBrowser';
import { DockReveal } from '../components/ChatView';
import { useAirspaceStore } from '../store/airspaceStore';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import { dockedWebViewController, formatDockedWebResetKey, resolveDesiredDockMode } from './dockedWebViewController';
import { useDockedWebView } from './useDockedWebView';

function readyView(sessionId: string, overrides: Partial<WebViewStateNormal> = {}): WebViewState {
  return {
    sessionId,
    status: 'ready',
    epoch: 1,
    url: 'http://127.0.0.1:5173/',
    title: 'dev',
    canBack: false,
    canForward: false,
    annotating: false,
    recording: { active: false, paused: false, stepCount: 0 },
    consoleErrorCount: 0,
    netErrorCount: 0,
    downloadActive: 0,
    downloadUnread: 0,
    downloadFailed: 0,
    narrowViewport: false,
    viewportPreset: 'adaptive',
    visible: false,
    popped: false,
    ownership: 'local',
    annotateSupported: true,
    devtoolsOpen: false,
    devtoolsMode: 'detach',
    tabs: [{ id: 't1', title: 'dev', url: 'http://127.0.0.1:5173/', frozen: false, keepAlive: true, owner: 'user', sessionId }],
    activeTabId: 't1',
    tabLimit: 8,
    ...overrides,
  };
}

const roInstances: FakeResizeObserver[] = [];
class FakeResizeObserver {
  private readonly cb: ResizeObserverCallback;
  disconnected = false;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
    roInstances.push(this);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void { this.disconnected = true; }
  trigger(): void { this.cb([], this as unknown as ResizeObserver); }
}

let nextRafId = 1;
const rafMap = new Map<number, FrameRequestCallback>();
const roots: Root[] = [];
let prevCyberslots: unknown;
let prevSidebarWidth = 260;

function flushOneRaf(time = 0): void {
  const entries = [...rafMap.entries()];
  rafMap.clear();
  for (const [, cb] of entries) cb(time);
}

function makeHostEl(rect = { left: 500, top: 60, width: 420, height: 700 }): HTMLElement {
  const el = document.createElement('div');
  el.getBoundingClientRect = () =>
    ({
      x: rect.left,
      y: rect.top,
      left: rect.left,
      top: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      width: rect.width,
      height: rect.height,
      toJSON: () => ({}),
    }) as DOMRect;
  document.body.appendChild(el);
  return el;
}

const webSetBounds = vi.fn(async (_sid: string, _rect: unknown) => undefined);
const webFreezeFrame = vi.fn(async (_sid: string): Promise<string | null> => null);

beforeEach(() => {
  prevCyberslots = window.cyberslots;
  prevSidebarWidth = useSidebarLayoutStore.getState().sidebarWidth;
  dockedWebViewController.resetForTest();
  rafMap.clear();
  roInstances.length = 0;
  nextRafId = 1;
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextRafId++;
    rafMap.set(id, cb);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    rafMap.delete(id);
  });
  webSetBounds.mockReset();
  webSetBounds.mockImplementation(async () => undefined);
  webFreezeFrame.mockReset();
  webFreezeFrame.mockImplementation(async () => null);
  window.cyberslots = {
    ...window.cyberslots,
    webSetBounds,
    webFreezeFrame,
  } as unknown as typeof window.cyberslots;
  useAirspaceStore.getState().clear();
  useRaceStore.setState({ activeRaceId: null });
  useChatStore.setState({
    activeSessionId: 'A',
    homeView: 'dashboard',
    shellView: null,
    sidebarCollapsed: false,
    dockFocusBySession: {},
    webViews: { A: readyView('A'), B: readyView('B') },
    rightPanels: {
      A: { open: true, activeTab: 'web' },
      B: { open: true, activeTab: 'web' },
    },
  });
});

afterEach(async () => {
  vi.useRealTimers();
  for (const r of roots.splice(0)) {
    await act(async () => r.unmount());
  }
  dockedWebViewController.resetForTest();
  useAirspaceStore.getState().clear();
  useRaceStore.setState({ activeRaceId: null });
  useSidebarLayoutStore.setState({ sidebarWidth: prevSidebarWidth });
  useChatStore.setState({
    activeSessionId: null,
    homeView: 'dashboard',
    shellView: null,
    sidebarCollapsed: false,
    dockFocusBySession: {},
    webViews: {},
    rightPanels: {},
  });
  document.body.innerHTML = '';
  if (prevCyberslots === undefined) delete (window as { cyberslots?: unknown }).cyberslots;
  else window.cyberslots = prevCyberslots as typeof window.cyberslots;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('resolveDesiredDockMode priority ordering', () => {
  const base = {
    hostSessionId: 'A',
    view: { status: 'ready', popped: false },
    panel: { open: true, activeTab: 'web' },
    chat: { activeSessionId: 'A', homeView: 'dashboard' as const, shellView: null },
    activeRaceId: null,
    reasons: new Map(),
  };

  it('missing host / popped / off / missing view always return detached', () => {
    expect(resolveDesiredDockMode({ ...base, hostSessionId: null })).toEqual({ kind: 'detached' });
    expect(resolveDesiredDockMode({ ...base, view: { status: 'crashed', popped: true } })).toEqual({ kind: 'detached' });
    expect(resolveDesiredDockMode({ ...base, view: { status: 'off' } })).toEqual({ kind: 'detached' });
    expect(resolveDesiredDockMode({ ...base, view: undefined })).toEqual({ kind: 'detached' });
  });

  it('route allow-list, activeTab, missing panel, blocking statuses, and view reason win over overlay freeze and panel.open=false', () => {
    expect(resolveDesiredDockMode({ ...base, chat: { ...base.chat, shellView: { kind: 'usage' } } })).toEqual({
      kind: 'hidden-immediate',
      sessionId: 'A',
    });
    expect(resolveDesiredDockMode({ ...base, activeRaceId: 'r1' })).toEqual({ kind: 'hidden-immediate', sessionId: 'A' });
    expect(resolveDesiredDockMode({ ...base, panel: undefined })).toEqual({ kind: 'hidden-immediate', sessionId: 'A' });
    expect(resolveDesiredDockMode({ ...base, panel: { open: true, activeTab: 'files' } })).toEqual({
      kind: 'hidden-immediate',
      sessionId: 'A',
    });
    for (const status of ['crashed', 'unresponsive', 'error'] as const) {
      expect(resolveDesiredDockMode({ ...base, view: { status, popped: false } })).toEqual({
        kind: 'hidden-immediate',
        sessionId: 'A',
      });
    }
    const mixed = new Map([
      ['1', { id: '1', kind: 'overlay' as const, source: 'modal' }],
      ['2', { id: '2', kind: 'view' as const, source: 'view.settings' }],
    ]);
    expect(resolveDesiredDockMode({ ...base, reasons: mixed })).toEqual({ kind: 'hidden-immediate', sessionId: 'A' });
    expect(resolveDesiredDockMode({ ...base, panel: { open: false, activeTab: 'web' } })).toEqual({
      kind: 'visible',
      sessionId: 'A',
    });
  });
});

describe('DockedWebViewController runtime transitions', () => {
  it('hides A synchronously at t=0ms on session switch A↔B (including overlapping mount) and all non-chat routes', () => {
    const elA = makeHostEl();
    const elB = makeHostEl({ left: 520, top: 60, width: 400, height: 700 });
    const detachA = dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    flushOneRaf(10);
    expect(webSetBounds).toHaveBeenLastCalledWith('A', { x: 504, y: 60, width: 416, height: 700 });

    webSetBounds.mockClear();
    useChatStore.setState({ activeSessionId: 'B' });
    expect(webSetBounds).toHaveBeenCalledTimes(1);
    expect(webSetBounds).toHaveBeenCalledWith('A', null);

    // Overlapping mount: B attaches BEFORE A detaches -> late detachA must NOT tear down B!
    webSetBounds.mockClear();
    const detachB = dockedWebViewController.attachHost('B', elB, 'B|1|t1');
    detachA();
    flushOneRaf(20);
    expect(webSetBounds).toHaveBeenCalledWith('B', { x: 524, y: 60, width: 396, height: 700 });

    webSetBounds.mockClear();
    useChatStore.setState({ activeSessionId: 'A' });
    expect(webSetBounds).toHaveBeenCalledWith('B', null);
    detachB();

    for (const mutate of [
      () => useChatStore.setState({ shellView: { kind: 'usage' } }),
      () => useChatStore.setState({ shellView: { kind: 'settings' } }),
      () => useChatStore.setState({ shellView: { kind: 'cron', scope: { mode: 'all' } } }),
      () => useChatStore.setState({ shellView: { kind: 'archived' } }),
      () => useRaceStore.setState({ activeRaceId: 'r1' }),
      () => useChatStore.setState({ activeSessionId: null, homeView: 'dashboard' }),
      () => useChatStore.setState({ activeSessionId: null, homeView: 'new-session' }),
    ]) {
      useChatStore.setState({ activeSessionId: 'A', shellView: null, homeView: 'dashboard' });
      useRaceStore.setState({ activeRaceId: null });
      const detach = dockedWebViewController.attachHost('A', elA, 'A|1|t1');
      flushOneRaf(20);
      webSetBounds.mockClear();
      mutate();
      expect(webSetBounds).toHaveBeenCalledWith('A', null);
      detach();
    }
  });

  it('keeps hidden during leaving animation (shellView=null while view.* reason remains), then restores strictly via rAF', () => {
    const elA = makeHostEl();
    dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    flushOneRaf(10);

    webSetBounds.mockClear();
    useChatStore.setState({ shellView: { kind: 'usage' } });
    const releaseView = useAirspaceStore.getState().register({ kind: 'view', source: 'view.usage' });
    expect(webSetBounds).toHaveBeenCalledWith('A', null);

    webSetBounds.mockClear();
    useChatStore.setState({ shellView: null });
    flushOneRaf(100);
    expect(webSetBounds).not.toHaveBeenCalled();

    releaseView();
    expect(webSetBounds).not.toHaveBeenCalled();
    flushOneRaf(300);
    expect(webSetBounds).toHaveBeenCalledWith('A', { x: 504, y: 60, width: 416, height: 700 });
  });

  it('tracks independent X/Y overflow clipping, ancestor border subtraction, position:fixed stop, viewport clip, and <=4px zeroing', () => {
    // 1) Independent X/Y overflow + border subtraction
    const clipParent = document.createElement('div');
    clipParent.style.overflowX = 'clip';
    clipParent.style.overflowY = 'visible';
    clipParent.style.borderLeftWidth = '2px';
    clipParent.style.borderRightWidth = '3px';
    let clipLeft = 500;
    let clipWidth = 420;
    clipParent.getBoundingClientRect = () =>
      ({
        x: clipLeft,
        y: 100,
        left: clipLeft,
        top: 100,
        right: clipLeft + clipWidth,
        bottom: 400,
        width: clipWidth,
        height: 300,
        toJSON: () => ({}),
      }) as DOMRect;
    document.body.appendChild(clipParent);
    const elA = makeHostEl({ left: 500, top: 60, width: 420, height: 700 });
    clipParent.appendChild(elA);

    const detachA = dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    flushOneRaf(10);
    // Clipped X = [502, 917] (width 415); inset left 4px -> x=506, width=411; overflowY='visible' -> y=60, height=700
    expect(webSetBounds).toHaveBeenLastCalledWith('A', { x: 506, y: 60, width: 411, height: 700 });

    // 2) Collapse past <=4px -> single null hide, zero spam, no freeze capture on overlay
    webSetBounds.mockClear();
    clipLeft = 914;
    clipWidth = 7; // inner width = 7 - 2 - 3 = 2 <= 4 -> rect.width = 0
    useChatStore.setState((s) => ({
      rightPanels: { ...s.rightPanels, A: { open: false, activeTab: 'web' } },
    }));
    flushOneRaf(70);
    expect(webSetBounds).toHaveBeenCalledTimes(1);
    expect(webSetBounds).toHaveBeenCalledWith('A', null);
    clipLeft = 920;
    clipWidth = 0;
    flushOneRaf(85);
    expect(webSetBounds).toHaveBeenCalledTimes(1);
    const releaseOverlay = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.zero' });
    expect(webFreezeFrame).not.toHaveBeenCalled();
    releaseOverlay();
    detachA();

    // 3) Intermediate position: fixed ancestor stops outer overflow clipping; viewport [0..innerWidth]×[0..innerHeight] clips all 4 edges
    const outerClip = document.createElement('div');
    outerClip.style.overflow = 'hidden';
    outerClip.getBoundingClientRect = () =>
      ({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100, toJSON: () => ({}) }) as DOMRect;
    document.body.appendChild(outerClip);
    const fixedAncestor = document.createElement('div');
    fixedAncestor.style.position = 'fixed';
    outerClip.appendChild(fixedAncestor);
    const fixedEl = makeHostEl({ left: -20, top: -10, width: 1100, height: 820 }); // exceeds all 4 edges of jsdom 1024×768!
    fixedAncestor.appendChild(fixedEl);
    useChatStore.setState((s) => ({ rightPanels: { ...s.rightPanels, A: { open: true, activeTab: 'web' } } }));
    webSetBounds.mockClear();
    const detachFixed = dockedWebViewController.attachHost('A', fixedEl, 'A|1|t1');
    flushOneRaf(120);
    // Not clipped by outerClip (0..100), clamped by viewport [0..1024]×[0..768] -> inset left 4px -> x=4, y=0, w=1020, h=768
    expect(webSetBounds).toHaveBeenLastCalledWith('A', { x: 4, y: 0, width: 1020, height: 768 });
    detachFixed();
  });

  it('captures freeze frame on overlay hide, settles with hide IPC, restores via rAF, and handles mid-flight escalation / restore / detached / background tab switch at t=0ms', async () => {
    let resolveFreeze!: (v: string | null) => void;
    webFreezeFrame.mockImplementation(() => new Promise<string | null>((r) => { resolveFreeze = r; }));

    const elA = makeHostEl();
    dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    flushOneRaf(10);

    // 1) Normal freeze settle -> hide IPC -> release -> restore via rAF
    webSetBounds.mockClear();
    const releaseNormal = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.normal' });
    expect(webFreezeFrame).toHaveBeenCalledWith('A');
    await act(async () => {
      resolveFreeze('data:image/jpeg;base64,b2s=');
      await Promise.resolve();
    });
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({ freezeSrc: 'data:image/jpeg;base64,b2s=', capturing: false });
    expect(webSetBounds).toHaveBeenCalledWith('A', null);
    webSetBounds.mockClear();
    releaseNormal();
    expect(webSetBounds).not.toHaveBeenCalled();
    flushOneRaf(20);
    expect(webSetBounds).toHaveBeenCalledWith('A', { x: 504, y: 60, width: 416, height: 700 });

    // 2) Background tab switch while hidden-freeze capturing -> t=0ms immediate hide in store.subscribe (before updateResetKey!)
    let resolveBgTab!: (v: string | null) => void;
    webFreezeFrame.mockImplementationOnce(() => new Promise<string | null>((r) => { resolveBgTab = r; }));
    webSetBounds.mockClear();
    const releaseBgTab = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.bgtab' });
    expect(webSetBounds).not.toHaveBeenCalled();
    useChatStore.setState((s) => ({ webViews: { ...s.webViews, A: readyView('A', { activeTabId: 't2' }) } }));
    expect(webSetBounds).toHaveBeenCalledTimes(1);
    expect(webSetBounds).toHaveBeenCalledWith('A', null);
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({ freezeSrc: null, capturing: false });
    await act(async () => { resolveBgTab('data:image/jpeg;base64,c3RhbGU='); await Promise.resolve(); });
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({ freezeSrc: null, capturing: false });
    releaseBgTab();
    flushOneRaf(30);

    // 3) Mid-flight escalation to Settings shellView -> immediate hide, stale capture ignored
    let resolveEscalate!: (v: string | null) => void;
    webFreezeFrame.mockImplementation(() => new Promise<string | null>((r) => { resolveEscalate = r; }));
    const releaseOverlay = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.search' });
    webSetBounds.mockClear();
    useChatStore.setState({ shellView: { kind: 'settings' } });
    expect(webSetBounds).toHaveBeenCalledWith('A', null);
    await act(async () => { resolveEscalate('data:image/jpeg;base64,c3RhbGU='); await Promise.resolve(); });
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({ freezeSrc: null, capturing: false });
    releaseOverlay();

    // 4) Mid-flight restore -> cancel capture without sending hide IPC, restore via rAF
    useChatStore.setState({ shellView: null });
    flushOneRaf(40);
    let resolveRestore!: (v: string | null) => void;
    webFreezeFrame.mockImplementation(() => new Promise<string | null>((r) => { resolveRestore = r; }));
    const releaseOverlay2 = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.two' });
    releaseOverlay2();
    webSetBounds.mockClear();
    await act(async () => { resolveRestore('data:image/jpeg;base64,bGF0ZQ=='); await Promise.resolve(); });
    expect(webSetBounds).not.toHaveBeenCalled();
    flushOneRaf(50);
    expect(webSetBounds).toHaveBeenCalledWith('A', { x: 504, y: 60, width: 416, height: 700 });

    // 5) Mid-flight transition to detached (popped: true) -> never calls webSetBounds(null)
    let resolvePop!: (v: string | null) => void;
    webFreezeFrame.mockImplementation(() => new Promise<string | null>((r) => { resolvePop = r; }));
    const releaseOverlay3 = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.pop' });
    webSetBounds.mockClear();
    useChatStore.setState((s) => ({ webViews: { ...s.webViews, A: readyView('A', { popped: true }) } }));
    expect(webSetBounds).not.toHaveBeenCalled();
    await act(async () => { resolvePop('data:image/jpeg;base64,cG9w'); await Promise.resolve(); });
    expect(webSetBounds).not.toHaveBeenCalled();
    releaseOverlay3();
  });

  it('invalidates displayed freeze image AND sends immediate hide bounds when updateResetKey fires mid-flight', async () => {
    const elA = makeHostEl();
    dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    flushOneRaf(10);

    let resolveInFlight!: (v: string | null) => void;
    webFreezeFrame.mockImplementationOnce(() => new Promise<string | null>((r) => { resolveInFlight = r; }));
    webSetBounds.mockClear();
    const releaseA = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.inflight' });
    expect(webSetBounds).not.toHaveBeenCalled();

    dockedWebViewController.updateResetKey('A', 'A|1|t2');
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({ freezeSrc: null, capturing: false });
    expect(webSetBounds).toHaveBeenCalledTimes(1);
    expect(webSetBounds).toHaveBeenCalledWith('A', null);

    await act(async () => { resolveInFlight('data:image/jpeg;base64,bGF0ZQ=='); await Promise.resolve(); });
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({ freezeSrc: null, capturing: false });
    releaseA();

    // Displayed freeze image invalidated without duplicate hide IPC
    flushOneRaf(20);
    webFreezeFrame.mockResolvedValueOnce('data:image/jpeg;base64,Zm9v');
    const releaseB = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.settled' });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({ freezeSrc: 'data:image/jpeg;base64,Zm9v', capturing: false });
    webSetBounds.mockClear();
    dockedWebViewController.updateResetKey('A', 'A|1|t3');
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({ freezeSrc: null, capturing: false });
    expect(webSetBounds).not.toHaveBeenCalled();
    releaseB();

    // React commit updateResetKey catching up to ALREADY-active hidden-freeze tabKey MUST NOT kill valid freeze capture
    flushOneRaf(30);
    useChatStore.setState((s) => ({
      webViews: { ...s.webViews, A: readyView('A', { epoch: 1, activeTabId: 't2' }) },
    }));
    webFreezeFrame.mockResolvedValueOnce('data:image/jpeg;base64,dDI=');
    const releaseC = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.catchup' });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({ freezeSrc: 'data:image/jpeg;base64,dDI=', capturing: false });
    // Now React commit delivers matching resetKey `A\x001\x00t2`
    dockedWebViewController.updateResetKey('A', 'A\x001\x00t2');
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({ freezeSrc: 'data:image/jpeg;base64,dDI=', capturing: false });
    releaseC();

    // Omitted epoch (undefined) normalized identically by formatDockedWebResetKey and controller tabKey (0)
    flushOneRaf(40);
    useChatStore.setState((s) => ({
      webViews: { ...s.webViews, A: readyView('A', { epoch: undefined, activeTabId: 't3' }) },
    }));
    webFreezeFrame.mockResolvedValueOnce('data:image/jpeg;base64,dDM=');
    const releaseD = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.noepoch' });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({ freezeSrc: 'data:image/jpeg;base64,dDM=', capturing: false });
    dockedWebViewController.updateResetKey('A', formatDockedWebResetKey('A', useChatStore.getState().webViews.A));
    expect(dockedWebViewController.getFreezeSnapshot('A')).toEqual({ freezeSrc: 'data:image/jpeg;base64,dDM=', capturing: false });
    releaseD();
  });

  it('isolates per-frame boundsSeq, keeps confirmedShownSessionId across update failures, retries transient IPC rejection once, and re-reports on epoch bump', async () => {
    let rectWidth = 420;
    const elA = document.createElement('div');
    elA.getBoundingClientRect = () =>
      ({ x: 500, y: 60, left: 500, top: 60, right: 500 + rectWidth, bottom: 760, width: rectWidth, height: 700, toJSON: () => ({}) }) as DOMRect;
    document.body.appendChild(elA);

    // Frame 0 succeeds (confirmed on screen at 416px)
    dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    flushOneRaf(10);
    await act(async () => { await Promise.resolve(); });
    expect(webSetBounds).toHaveBeenCalledTimes(1);

    // Frame 1 (new rect) rejects persistently -> must NOT clear confirmedShownSessionId!
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    webSetBounds.mockRejectedValue(new Error('update failed'));
    rectWidth = 360;
    for (let i = 0; i < 40; i += 1) {
      now += 20;
      flushOneRaf(now);
      await act(async () => { await Promise.resolve(); });
    }
    // 1 initial + 1 retry for R1, then settled cleanly
    expect(webSetBounds).toHaveBeenCalledTimes(3);
    expect(rafMap.size).toBe(0);

    // Opening overlay after R1 failed MUST still hide the confirmed R0 view (never leak over modal!)
    webSetBounds.mockReset();
    webSetBounds.mockImplementation(async () => undefined);
    webFreezeFrame.mockResolvedValueOnce('data:image/jpeg;base64,Zm9v');
    const releaseOverlay = useAirspaceStore.getState().register({ kind: 'overlay', source: 'modal.afterFail' });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(webFreezeFrame).toHaveBeenCalledWith('A');
    expect(webSetBounds).toHaveBeenCalledWith('A', null);
    releaseOverlay();

    // Epoch bump while visible clears lastBoundsKey and re-reports
    flushOneRaf(now + 20);
    webSetBounds.mockClear();
    useChatStore.setState((s) => ({ webViews: { ...s.webViews, A: readyView('A', { epoch: 2 }) } }));
    flushOneRaf(now + 40);
    expect(webSetBounds).toHaveBeenCalledTimes(1);
    expect(webSetBounds).toHaveBeenLastCalledWith('A', { x: 504, y: 60, width: 356, height: 700 });

    // Stale frame rejection arriving AFTER newer frame succeeded must be ignored (boundsSeq isolation)
    let rejectStale!: (e: Error) => void;
    webSetBounds
      .mockImplementationOnce(() => new Promise<undefined>((_, rej) => { rejectStale = rej; }))
      .mockImplementationOnce(async () => undefined);
    rectWidth = 340;
    flushOneRaf(now + 60);
    rectWidth = 320;
    flushOneRaf(now + 80);
    await act(async () => { rejectStale(new Error('stale')); await Promise.resolve(); });
    // Newer 316px frame stays deduped (stale reject did not clear lastBoundsKey)
    webSetBounds.mockClear();
    flushOneRaf(now + 100);
    expect(webSetBounds).not.toHaveBeenCalled();

    // disposeForHmr safely hides confirmed on-screen view
    dockedWebViewController.disposeForHmr();
    expect(webSetBounds).toHaveBeenCalledWith('A', null);

    // Continuous slide-in: Frame 1 resolves ok AFTER Frame 2 sent, then Frame 2 fails -> confirmedShownSessionId preserved so detach still hides;
    // and '0x0' hide increments opSeq so stale pre-0x0 ok callback cannot resurrect confirmedShownSessionId
    dockedWebViewController.resetForTest();
    let resolveF1!: () => void;
    let rejectF2!: (e: Error) => void;
    let rejectF2Retry!: (e: Error) => void;
    webSetBounds.mockReset();
    webSetBounds
      .mockImplementationOnce(() => new Promise<undefined>((res) => { resolveF1 = () => res(undefined); }))
      .mockImplementationOnce(() => new Promise<undefined>((_, rej) => { rejectF2 = rej; }))
      .mockImplementationOnce(() => new Promise<undefined>((_, rej) => { rejectF2Retry = rej; }))
      .mockImplementation(async () => undefined);
    rectWidth = 200;
    const detachSlide = dockedWebViewController.attachHost('A', elA, 'A\x002\x00t1');
    flushOneRaf(200); // Frame 1 (200px) in flight
    rectWidth = 300;
    flushOneRaf(216); // Frame 2 (300px) sent before Frame 1 resolves
    await act(async () => { resolveF1(); await Promise.resolve(); }); // Frame 1 succeeds -> confirms on screen!
    await act(async () => { rejectF2(new Error('f2 fail')); await Promise.resolve(); });
    flushOneRaf(232); // Frame 2 automatic retry
    await act(async () => { rejectF2Retry(new Error('f2 retry fail')); await Promise.resolve(); });
    // Even after Frame 2 + retry failed, Frame 1 confirmed WCV is on screen -> detach MUST send hide IPC
    webSetBounds.mockClear();
    detachSlide();
    expect(webSetBounds).toHaveBeenCalledWith('A', null);

    // Pre-0x0 ok callback arriving after collapse to 0x0 must NOT resurrect confirmedShownSessionId
    let resolvePreZero!: () => void;
    webSetBounds.mockReset();
    webSetBounds
      .mockImplementationOnce(() => new Promise<undefined>((res) => { resolvePreZero = () => res(undefined); }))
      .mockImplementation(async () => undefined);
    rectWidth = 300;
    const detachZero = dockedWebViewController.attachHost('A', elA, 'A\x002\x00t1');
    flushOneRaf(300); // Frame 1 in flight
    rectWidth = 2; // <=4px -> 0x0 hide
    flushOneRaf(316); // sends hide & bumps opSeq
    await act(async () => { resolvePreZero(); await Promise.resolve(); });
    webSetBounds.mockClear();
    detachZero();
    expect(webSetBounds).not.toHaveBeenCalled();

    // Out-of-order rejection: Frame 2 rejects BEFORE Frame 1 settles -> inFlightShowCount > 0 keeps lastShownSessionId so detach/overlay still hides;
    // when Frame 1 ALSO rejects (all in-flight failed), lastShownSessionId cleanly resets to null.
    dockedWebViewController.resetForTest();
    let _rejectEarly1!: (e: Error) => void;
    let rejectLate2!: (e: Error) => void;
    webSetBounds.mockReset();
    webSetBounds
      .mockImplementationOnce(() => new Promise<undefined>((_, rej) => { _rejectEarly1 = rej; }))
      .mockImplementationOnce(() => new Promise<undefined>((_, rej) => { rejectLate2 = rej; }))
      .mockImplementation(async () => undefined);
    rectWidth = 220;
    const detachOoo1 = dockedWebViewController.attachHost('A', elA, 'A\x002\x00t1');
    flushOneRaf(400); // P1 in flight (inFlight=1)
    rectWidth = 280;
    flushOneRaf(416); // P2 in flight (inFlight=2)
    await act(async () => { rejectLate2(new Error('p2 early fail')); await Promise.resolve(); }); // P2 fails while P1 still in flight!
    // Detaching right now while P1 is still unsettled MUST still send hide IPC (defend against P1 already on screen)
    webSetBounds.mockClear();
    detachOoo1();
    expect(webSetBounds).toHaveBeenCalledWith('A', null);

    // Now test both P2 and P1 failing before detach -> inFlightShowCount drops to 0, lastShownSessionId cleared -> detach sends NO redundant hide
    let rejectAll1!: (e: Error) => void;
    let rejectAll2!: (e: Error) => void;
    let rejectAllRetry!: (e: Error) => void;
    webSetBounds.mockReset();
    webSetBounds
      .mockImplementationOnce(() => new Promise<undefined>((_, rej) => { rejectAll1 = rej; }))
      .mockImplementationOnce(() => new Promise<undefined>((_, rej) => { rejectAll2 = rej; }))
      .mockImplementationOnce(() => new Promise<undefined>((_, rej) => { rejectAllRetry = rej; }))
      .mockImplementation(async () => undefined);
    rectWidth = 220;
    const detachOoo2 = dockedWebViewController.attachHost('A', elA, 'A\x002\x00t1');
    flushOneRaf(500); // P1 in flight
    rectWidth = 280;
    flushOneRaf(516); // P2 in flight
    await act(async () => { rejectAll2(new Error('p2 fail')); await Promise.resolve(); });
    flushOneRaf(532); // P2 auto-retry in flight
    await act(async () => { rejectAllRetry(new Error('p2 retry fail')); await Promise.resolve(); });
    await act(async () => { rejectAll1(new Error('p1 fail')); await Promise.resolve(); }); // All in-flight failed!
    webSetBounds.mockClear();
    detachOoo2();
    expect(webSetBounds).not.toHaveBeenCalled();

    // Synchronous throw in webSetBounds must be caught safely (both show retry and hide detach continue)
    webSetBounds.mockReset();
    webSetBounds
      .mockImplementationOnce(() => {
        throw new Error('sync bridge throw on show');
      })
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(() => {
        throw new Error('sync bridge throw on hide');
      });
    rectWidth = 310;
    const detachSyncThrow = dockedWebViewController.attachHost('A', elA, 'A\x002\x00t1');
    expect(() => flushOneRaf(600)).not.toThrow();
    await act(async () => { await Promise.resolve(); });
    // Retry succeeds on next rAF
    flushOneRaf(616);
    expect(webSetBounds).toHaveBeenCalledTimes(2);
    expect(() => detachSyncThrow()).not.toThrow();
    expect(webSetBounds).toHaveBeenCalledTimes(3);
  });

  it('enforces token isolation on both overlapping null-host and same-element re-attach, and verifies blocking fault recovery', () => {
    const elA = makeHostEl();

    // 1) Overlapping same-element re-attach: old disposer d1 must NOT detach d2!
    const d1 = dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    const d2 = dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    d1();
    flushOneRaf(10);
    expect(webSetBounds).toHaveBeenCalledWith('A', { x: 504, y: 60, width: 416, height: 700 });
    d2();

    // 2) Overlapping null-host mounts: prove dNull2 stays alive after dNull1() runs!
    useChatStore.setState((s) => ({ webViews: { ...s.webViews, A: readyView('A', { status: 'off' }) } }));
    webSetBounds.mockClear();
    const dNull1 = dockedWebViewController.attachHost('A', null, 'A|1|t1');
    const dNull2 = dockedWebViewController.attachHost('A', null, 'A|1|t1');
    dNull1();
    // If dNull1 had clobbered this.host, transitioning off -> crashed would NOT call webSetBounds('A', null)!
    useChatStore.setState((s) => ({ webViews: { ...s.webViews, A: readyView('A', { status: 'crashed' }) } }));
    expect(webSetBounds).toHaveBeenCalledWith('A', null);
    expect(webFreezeFrame).not.toHaveBeenCalled();
    dNull2();

    // 3) Recovery from crash -> re-attach real DOM node restores via rAF & cleans up RO on detach
    useChatStore.setState((s) => ({ webViews: { ...s.webViews, A: readyView('A', { status: 'ready' }) } }));
    const dRec = dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    webSetBounds.mockClear();
    flushOneRaf(50);
    expect(webSetBounds).toHaveBeenCalledWith('A', { x: 504, y: 60, width: 416, height: 700 });
    dRec();
    expect(roInstances.every((ro) => ro.disconnected)).toBe(true);
  });

  it('keeps tracking rAF across high-refresh 380ms window and wakes on sidebarWidth / sidebarCollapsed / dockFocus / window.resize / ResizeObserver', () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const elA = makeHostEl();
    dockedWebViewController.attachHost('A', elA, 'A|1|t1');
    flushOneRaf(now);

    for (let i = 0; i < 30; i += 1) {
      now += 6.6;
      flushOneRaf(now);
    }
    expect(rafMap.size).toBe(1);
    now += 250;
    flushOneRaf(now);
    expect(rafMap.size).toBe(0);

    for (const wake of [
      () => useSidebarLayoutStore.setState({ sidebarWidth: 320 }),
      () => useChatStore.setState({ sidebarCollapsed: true }),
      () => useChatStore.setState({ dockFocusBySession: { A: true } }),
      () => window.dispatchEvent(new Event('resize')),
      () => roInstances.at(-1)?.trigger(),
    ]) {
      wake();
      expect(rafMap.size).toBe(1);
      now += 400;
      for (let i = 0; i < 26; i += 1) flushOneRaf(now + i * 20);
      expect(rafMap.size).toBe(0);
    }
  });

  it('useDockedWebView works cleanly under React StrictMode double mount, blocking toggle, resetKey update, and unmount', async () => {
    function Probe({ enabled, blocking, resetKey }: { enabled: boolean; blocking: boolean; resetKey: string }): JSX.Element {
      const boxRef = useRef<HTMLDivElement>(null);
      const snap = useDockedWebView({ sessionId: 'A', boxRef, resetKey, enabled, blocking });
      return (
        <div>
          {!blocking && (
            <div
              ref={(el) => {
                (boxRef as { current: HTMLDivElement | null }).current = el;
                if (el) {
                  el.getBoundingClientRect = () =>
                    el.isConnected
                      ? ({ left: 500, top: 60, right: 920, bottom: 760, x: 500, y: 60, width: 420, height: 700, toJSON: () => ({}) } as DOMRect)
                      : ({ left: 0, top: 0, right: 0, bottom: 0, x: 0, y: 0, width: 0, height: 0, toJSON: () => ({}) } as DOMRect);
                }
              }}
            />
          )}
          <span data-snap={snap.freezeSrc ?? (snap.capturing ? 'capturing' : 'idle')} />
        </div>
      );
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(
        <StrictMode>
          <Probe enabled={true} blocking={false} resetKey="A|1|t1" />
        </StrictMode>,
      );
    });
    expect(webSetBounds).not.toHaveBeenCalled();

    flushOneRaf(10);
    expect(webSetBounds).toHaveBeenLastCalledWith('A', { x: 504, y: 60, width: 416, height: 700 });

    // resetKey update in place does NOT detach/re-attach or send extra hide IPC
    webSetBounds.mockClear();
    await act(async () => {
      root.render(
        <StrictMode>
          <Probe enabled={true} blocking={false} resetKey="A|1|t2" />
        </StrictMode>,
      );
    });
    expect(webSetBounds).not.toHaveBeenCalled();

    // blocking false -> true -> false under StrictMode: immediately hides, then re-attaches DOM node and restores via rAF
    webSetBounds.mockClear();
    await act(async () => {
      useChatStore.setState((s) => ({ webViews: { ...s.webViews, A: readyView('A', { status: 'crashed' }) } }));
      root.render(
        <StrictMode>
          <Probe enabled={true} blocking={true} resetKey="A|1|t2" />
        </StrictMode>,
      );
    });
    expect(webSetBounds).toHaveBeenCalledWith('A', null);

    webSetBounds.mockClear();
    await act(async () => {
      useChatStore.setState((s) => ({ webViews: { ...s.webViews, A: readyView('A', { status: 'ready' }) } }));
      root.render(
        <StrictMode>
          <Probe enabled={true} blocking={false} resetKey="A|1|t2" />
        </StrictMode>,
      );
    });
    flushOneRaf(40);
    expect(webSetBounds).toHaveBeenLastCalledWith('A', { x: 504, y: 60, width: 416, height: 700 });

    await act(async () => { root.unmount(); });
    roots.pop();
    expect(webSetBounds).toHaveBeenCalledWith('A', null);

    // Initial mount with blocking=true (e.g. crashed tab on open) -> recover to blocking=false attaches DOM & reports bounds
    webSetBounds.mockClear();
    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    roots.push(root2);
    await act(async () => {
      useChatStore.setState((s) => ({ webViews: { ...s.webViews, A: readyView('A', { status: 'crashed' }) } }));
      root2.render(
        <StrictMode>
          <Probe enabled={true} blocking={true} resetKey={'A\x001\x00t1'} />
        </StrictMode>,
      );
    });
    expect(rafMap.size).toBe(0);
    await act(async () => {
      useChatStore.setState((s) => ({ webViews: { ...s.webViews, A: readyView('A', { status: 'ready' }) } }));
      root2.render(
        <StrictMode>
          <Probe enabled={true} blocking={false} resetKey={'A\x001\x00t1'} />
        </StrictMode>,
      );
    });
    flushOneRaf(60);
    expect(webSetBounds).toHaveBeenLastCalledWith('A', { x: 504, y: 60, width: 416, height: 700 });
    await act(async () => { root2.unmount(); });
    roots.pop();
  });
});

describe('DockReveal double-rAF cancellation, transition target filtering, and fallback unmount', () => {
  it('cancels inner rAF on fast open→close between frame 1 and frame 2 without getting stuck expanded, handles self vs bubbled/wrong-property transitionend, and unmounts via 350ms fallback', async () => {
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    // 1) Mount closed -> stays unmounted
    await act(async () => { root.render(<DockReveal open={false}><div data-dock-child /></DockReveal>); });
    expect(host.querySelector('[data-dock-child]')).toBeNull();

    // 2) open: false -> true, flush ONLY outer rAF (inner rAF pending), then immediately flip open: false
    await act(async () => { root.render(<DockReveal open={true}><div data-dock-child /></DockReveal>); });
    expect(host.querySelector('[data-dock-child]')).not.toBeNull();
    act(() => { flushOneRaf(16); }); // schedules innerRaf
    expect(rafMap.size).toBe(1);

    await act(async () => { root.render(<DockReveal open={false}><div data-dock-child /></DockReveal>); });
    // innerRaf must be cancelled and unmounted immediately (0 width, never expanded)
    expect(rafMap.size).toBe(0);
    expect(host.querySelector('[data-dock-child]')).toBeNull();

    // 3) Full expand (2 rAFs) -> close -> bubbled child transitionend ignored -> 350ms fallback unmounts cleanly
    await act(async () => { root.render(<DockReveal open={true}><div data-dock-child /></DockReveal>); });
    await act(async () => { flushOneRaf(16); flushOneRaf(32); });
    const gridEl = host.firstElementChild as HTMLElement;
    expect(gridEl.style.gridTemplateColumns).toBe('minmax(0, 1fr)');

    await act(async () => { root.render(<DockReveal open={false}><div data-dock-child /></DockReveal>); });
    expect(gridEl.style.gridTemplateColumns).toBe('minmax(0, 0fr)');
    // Bubbled transitionend from child and non-target propertyName on self must NOT prematurely unmount
    const child = host.querySelector('[data-dock-child]') as HTMLElement;
    const childEvt = new Event('transitionend', { bubbles: true });
    Object.defineProperty(childEvt, 'propertyName', { value: 'grid-template-columns' });
    await act(async () => { child.dispatchEvent(childEvt); });
    expect(host.querySelector('[data-dock-child]')).not.toBeNull();

    const wrongPropEvt = new Event('transitionend', { bubbles: true });
    Object.defineProperty(wrongPropEvt, 'propertyName', { value: 'opacity' });
    await act(async () => { gridEl.dispatchEvent(wrongPropEvt); });
    expect(host.querySelector('[data-dock-child]')).not.toBeNull();

    // Positive path: self transitionend for grid-template-columns unmounts immediately at 0ms (without advancing fallback timer)
    const selfEvt = new Event('transitionend', { bubbles: true });
    Object.defineProperty(selfEvt, 'propertyName', { value: 'grid-template-columns' });
    await act(async () => { gridEl.dispatchEvent(selfEvt); });
    expect(host.querySelector('[data-dock-child]')).toBeNull();

    // Re-expand -> close -> re-opening before 350ms cancels fallback timer
    await act(async () => { root.render(<DockReveal open={true}><div data-dock-child /></DockReveal>); });
    await act(async () => { flushOneRaf(40); flushOneRaf(56); });
    await act(async () => { root.render(<DockReveal open={false}><div data-dock-child /></DockReveal>); });
    await act(async () => { vi.advanceTimersByTime(200); });
    await act(async () => { root.render(<DockReveal open={true}><div data-dock-child /></DockReveal>); });
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(host.querySelector('[data-dock-child]')).not.toBeNull();

    // Closing again without transitionend unmounts cleanly at 350ms fallback
    await act(async () => { flushOneRaf(48); flushOneRaf(64); });
    await act(async () => { root.render(<DockReveal open={false}><div data-dock-child /></DockReveal>); });
    await act(async () => { vi.advanceTimersByTime(360); });
    expect(host.querySelector('[data-dock-child]')).toBeNull();
  });
});
