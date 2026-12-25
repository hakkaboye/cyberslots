// @vitest-environment node
/**
 * WebBrowserService bounds, refitPopups, recreateTab & main-window lifecycle invariants（契约 814 / 877）：
 *   1. resolveValidDockDipRect 严格校验有限数字、防缩放溢出与负坐标、归一 -0；
 *   2. Late setBounds(oldSid, null) never hides the newly visible session;
 *   3. Single-visible loop clears dockRect/dockCssRect (keeping lastKnownDockCssRect) so
 *      background activateTab/mount cannot resurrect a hidden session over the active page;
 *   4. hideAll() clears dockRect/dockCssRect & zeroes view bounds, bumps freezeSeq, keeps
 *      lastKnownDockCssRect, skips ready popped groups, and never calls removeChildView (契约 814);
 *   5. popOut & popIn (incl. close event & independent non-null dockRect) clear dockRect/dockCssRect;
 *   6. refitPopups() uses resolveValidDockDipRect (0-DIP hides cleanly) and updates narrowViewport;
 *   7. recreateTab bumps freezeSeq and does not resurrect hidden groups;
 *   8. Main window dom-ready / render-process-gone / did-navigate call hideAll(), while
 *      did-start-navigation (provisional/prevented external links) & tab dom-ready do not;
 *      attach() unbinds old window listeners & dispose() unbinds cleanly.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fakeWins, FakeWindow, FakeView } = vi.hoisted(() => {
  type Listener = ((...args: unknown[]) => void) & { listener?: Listener };
  class MiniEmitter {
    private map = new Map<string, Listener[]>();
    on(event: string, fn: Listener): this {
      const list = this.map.get(event) ?? [];
      list.push(fn);
      this.map.set(event, list);
      return this;
    }
    once(event: string, fn: Listener): this {
      const wrap: Listener = (...args) => { this.off(event, wrap); fn(...args); };
      wrap.listener = fn;
      return this.on(event, wrap);
    }
    off(event: string, fn: Listener): this {
      const list = this.map.get(event);
      if (list) this.map.set(event, list.filter((x) => x !== fn && x.listener !== fn));
      return this;
    }
    removeListener(event: string, fn: Listener): this {
      return this.off(event, fn);
    }
    listenerCount(event: string): number {
      return (this.map.get(event) ?? []).length;
    }
    emit(event: string, ...args: unknown[]): boolean {
      const list = [...(this.map.get(event) ?? [])];
      for (const fn of list) fn(...args);
      return list.length > 0;
    }
  }

  class HoistedWebContents extends MiniEmitter {
    private static nextId = 200;
    readonly id = HoistedWebContents.nextId++;
    destroyed = false;
    currentUrl = '';
    zoomFactor = 1;
    navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false,
      getActiveIndex: () => 0,
      getAllEntries: () => [],
      removeEntryAtIndex: () => undefined,
    };
    debugger = {
      isAttached: () => false,
      attach: () => undefined,
      detach: () => undefined,
      sendCommand: async () => ({}),
      on: () => undefined,
    };
    session = { clearCache: async () => undefined };
    isDestroyed(): boolean { return this.destroyed; }
    getZoomFactor(): number { return this.zoomFactor; }
    setZoomFactor(z: number): void { this.zoomFactor = z; }
    getURL(): string { return this.currentUrl; }
    getTitle(): string { return ''; }
    isFocused(): boolean { return false; }
    focus = vi.fn();
    setWindowOpenHandler(): void {}
    setBackgroundThrottling(): void {}
    isDevToolsOpened(): boolean { return false; }
    openDevTools(): void {}
    closeDevTools(): void {}
    enableDeviceEmulation = vi.fn();
    disableDeviceEmulation = vi.fn();
    executeJavaScript = vi.fn(async () => undefined);
    insertCSS = vi.fn(async () => '');
    send = vi.fn();
    loadURL = vi.fn(async (url: string) => { this.currentUrl = url; });
    loadFile = vi.fn(async () => undefined);
    close = vi.fn(() => { this.destroyed = true; });
  }

  const wins: HoistedWindow[] = [];
  class HoistedWindow extends MiniEmitter {
    readonly webContents = new HoistedWebContents();
    private readonly _contentView = {
      children: [] as unknown[],
      addChildView: vi.fn((v: unknown) => {
        this._contentView.children = this._contentView.children.filter((x) => x !== v);
        this._contentView.children.push(v);
      }),
      removeChildView: vi.fn((v: unknown) => {
        this._contentView.children = this._contentView.children.filter((x) => x !== v);
      }),
    };
    get contentView() {
      if (this.destroyed) throw new TypeError('Object has been destroyed');
      return this._contentView;
    }
    destroyed = false;
    alwaysOnTop = false;
    titleText = '';
    bounds = { x: 100, y: 100, width: 1280, height: 800 };
    constructor(opts?: { title?: string }) {
      super();
      this.titleText = opts?.title ?? '';
      wins.push(this);
    }
    isDestroyed(): boolean { return this.destroyed; }
    isVisible(): boolean { return true; }
    isMinimized(): boolean { return false; }
    isMaximized(): boolean { return false; }
    isFullScreen(): boolean { return false; }
    isFocused(): boolean { return true; }
    isAlwaysOnTop(): boolean { return this.alwaysOnTop; }
    setAlwaysOnTop(v: boolean): void { this.alwaysOnTop = v; }
    getTitle(): string { return this.titleText; }
    setTitle(t: string): void { this.titleText = t; }
    setIcon(): void {}
    setBackgroundColor(): void {}
    setTitleBarOverlay(): void {}
    getBounds(): Electron.Rectangle { return { ...this.bounds }; }
    getContentBounds(): Electron.Rectangle { return { x: 0, y: 0, width: this.bounds.width, height: this.bounds.height }; }
    getNormalBounds(): Electron.Rectangle { return { ...this.bounds }; }
    loadURL = vi.fn(async () => undefined);
    loadFile = vi.fn(async () => undefined);
    show(): void {}
    maximize(): void {}
    moveTop(): void {}
    focus(): void {}
    destroy(): void { this.destroyed = true; this.webContents.destroyed = true; this.emit('closed'); }
  }

  class HoistedView {
    readonly webContents = new HoistedWebContents();
    currentBounds: Electron.Rectangle = { x: 0, y: 0, width: 0, height: 0 };
    setBackgroundColor(): void {}
    setBounds(rect: Electron.Rectangle): void { this.currentBounds = { ...rect }; }
    getBounds(): Electron.Rectangle { return { ...this.currentBounds }; }
  }

  return { fakeWins: wins, FakeWindow: HoistedWindow, FakeView: HoistedView };
});

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getAppPath: () => '/tmp', getName: () => 'cyberslots', getVersion: () => '0.0.0', isPackaged: false, userAgentFallback: 'Mozilla/5.0', on: () => undefined },
  nativeTheme: { shouldUseDarkColors: false },
  BrowserWindow: FakeWindow,
  WebContentsView: FakeView,
  dialog: {},
  shell: {},
  ipcMain: { handle: () => undefined, on: () => undefined },
  clipboard: {},
  Menu: { buildFromTemplate: () => ({ popup: () => undefined }) },
  net: {},
  screen: {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    getAllDisplays: () => [{ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
  },
  session: {
    fromPartition: () => ({
      getUserAgent: () => 'Mozilla/5.0',
      setUserAgent: () => undefined,
      setPermissionRequestHandler: () => undefined,
      setPermissionCheckHandler: () => undefined,
      setDevicePermissionHandler: () => undefined,
      on: () => undefined,
      webRequest: { onCompleted: () => undefined, onErrorOccurred: () => undefined },
    }),
  },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { resolveValidDockDipRect } from './webBoundsUtil';
import { WebBrowserService } from './WebBrowserService';
import type { WebGroup } from './webBrowserTypes';

const createdServices: WebBrowserService[] = [];

function createService(): { service: WebBrowserService; mainWin: InstanceType<typeof FakeWindow> } {
  const settings = {
    get: () => ({
      language: 'zh',
      themeMode: 'dark',
      zoomFactor: 1,
      browser: {
        viewportDefault: 'adaptive',
        tabLimit: 8,
        viewLruLimit: 3,
        partitionScope: 'project',
        passwordManager: false,
        devtoolsMode: 'bottom',
        permissions: {},
        restoreTabs: false,
      },
    }),
    set: vi.fn(),
    onChanged: () => () => undefined,
  };
  const service = new WebBrowserService(settings as never, null);
  createdServices.push(service);
  const mainWin = new FakeWindow();
  service.attach(mainWin as unknown as Electron.BrowserWindow);
  return { service, mainWin };
}

function getGroup(service: WebBrowserService, sessionId: string): WebGroup {
  return (service as unknown as { groups: Map<string, WebGroup> }).groups.get(sessionId)!;
}

function viewBoundsOf(tab: { view: unknown }): Electron.Rectangle {
  return (tab.view as { currentBounds: Electron.Rectangle }).currentBounds;
}

const OFF = { x: 0, y: 0, width: 0, height: 0 };
const RECT_A = { x: 500, y: 60, width: 420, height: 700 };
const RECT_B = { x: 520, y: 60, width: 400, height: 700 };

describe('resolveValidDockDipRect boundary validation', () => {
  it('rejects null, non-number fields, NaN/Infinity, scaled overflow, <=0 CSS/DIP sizes, and negative coords; normalizes -0', () => {
    expect(resolveValidDockDipRect(null, 1)).toBeNull();
    expect(resolveValidDockDipRect({ x: null as unknown as number, y: 0, width: 400, height: 700 }, 1)).toBeNull();
    expect(resolveValidDockDipRect({ x: true as unknown as number, y: 0, width: 400, height: 700 }, 1)).toBeNull();
    expect(resolveValidDockDipRect({ x: Number.NaN, y: 0, width: 400, height: 700 }, 1)).toBeNull();
    expect(resolveValidDockDipRect({ x: 1.5e308, y: 0, width: 400, height: 700 }, 1.5)).toBeNull();
    expect(resolveValidDockDipRect({ x: 1e308, y: 0, width: 400, height: 700 }, 1.5)).toBeNull();
    expect(resolveValidDockDipRect({ x: 0x80000000, y: 0, width: 400, height: 700 }, 1)).toBeNull();
    expect(resolveValidDockDipRect({ x: -10, y: 0, width: 400, height: 700 }, 1)).toBeNull();
    expect(resolveValidDockDipRect({ x: -0.4, y: 0, width: 400, height: 700 }, 1)).toBeNull();
    expect(resolveValidDockDipRect({ x: 0, y: -0.4, width: 400, height: 700 }, 1)).toBeNull();
    expect(resolveValidDockDipRect({ x: 0, y: -1, width: 400, height: 700 }, 1)).toBeNull();
    expect(resolveValidDockDipRect({ x: 0, y: 0, width: 0.4, height: 700 }, 1)).toBeNull();
    expect(resolveValidDockDipRect({ x: 0, y: 0, width: 400, height: 0.6 }, 0.75)).toBeNull();
    // -0 normalized to +0, invalid zoom falls back safely to 1 via cssPxToDip
    const norm = resolveValidDockDipRect({ x: -0, y: -0, width: 400, height: 700 }, 0);
    expect(norm).toEqual({ x: 0, y: 0, width: 400, height: 700 });
    expect(Object.is(norm!.x, 0)).toBe(true);
    expect(Object.is(norm!.y, 0)).toBe(true);
  });
});

describe('WebBrowserService setBounds & hideAll invariants', () => {
  beforeEach(() => {
    fakeWins.length = 0;
  });

  afterEach(() => {
    for (const s of createdServices.splice(0)) {
      s.dispose();
    }
    fakeWins.length = 0;
    vi.restoreAllMocks();
  });

  it('late setBounds(A, null) does not hide newly visible session B (checks real view bounds)', () => {
    const { service, mainWin } = createService();
    service.navigate('A', 'http://localhost:3001', '/tmp/a');
    service.navigate('B', 'http://localhost:3002', '/tmp/b');

    service.setBounds('A', RECT_A);
    service.setBounds('B', RECT_B);
    expect(service.getState('A').visible).toBe(false);
    expect(service.getState('B').visible).toBe(true);
    expect(viewBoundsOf(getGroup(service, 'A').tabs[0]!)).toEqual(OFF);
    expect(viewBoundsOf(getGroup(service, 'B').tabs[0]!)).toEqual(RECT_B);

    service.setBounds('A', null);
    expect(service.getState('B').visible).toBe(true);
    expect(getGroup(service, 'B').dockRect).toEqual(RECT_B);
    expect(viewBoundsOf(getGroup(service, 'B').tabs[0]!)).toEqual(RECT_B);
    expect(mainWin.contentView.removeChildView).not.toHaveBeenCalled();
  });

  it('single-visible hide clears dockRect/dockCssRect (keeps lastKnownDockCssRect) so activateTab cannot resurrect A', () => {
    const { service, mainWin } = createService();
    service.navigate('A', 'http://localhost:3001', '/tmp/a');
    const firstTabId = service.getState('A').activeTabId!;
    service.tabNew('A', 'http://localhost:3003');
    service.navigate('B', 'http://localhost:3002', '/tmp/b');

    service.setBounds('A', RECT_A);
    service.setBounds('B', RECT_B);

    const gA = getGroup(service, 'A');
    expect(gA.visible).toBe(false);
    expect(gA.dockRect).toBeNull();
    expect(gA.dockCssRect).toBeNull();
    expect(gA.lastKnownDockCssRect).toEqual(RECT_A);
    expect(viewBoundsOf(gA.tabs.find((t) => t.id === gA.activeTabId)!)).toEqual(OFF);

    service.activateTab('A', firstTabId);
    expect(gA.visible).toBe(false);
    expect(viewBoundsOf(gA.tabs.find((t) => t.id === firstTabId)!)).toEqual(OFF);
    expect(service.getState('B').visible).toBe(true);
    expect(viewBoundsOf(getGroup(service, 'B').tabs[0]!)).toEqual(RECT_B);
    expect(mainWin.contentView.removeChildView).not.toHaveBeenCalled();
  });

  it('hideAll clears docked groups (preserving lastKnownDockCssRect), zeroes bounds, bumps freezeSeq, and skips ready popped groups', () => {
    const { service, mainWin } = createService();
    service.navigate('A', 'http://localhost:3001', '/tmp/a');
    service.navigate('P', 'http://localhost:3002', '/tmp/p');

    service.setBounds('A', RECT_A);
    service.popToggle('P', 'Popup P', '/tmp/p');
    const gA = getGroup(service, 'A');
    const gP = getGroup(service, 'P');
    (gP.popup!.webContents as unknown as { emit: (e: string) => void }).emit('did-finish-load');
    const popupBoundsBefore = { ...viewBoundsOf(gP.tabs[0]!) };
    expect(popupBoundsBefore.width).toBeGreaterThan(0);
    expect(popupBoundsBefore.height).toBeGreaterThan(0);

    const prevSeqA = gA.freezeSeq ?? 0;
    const prevSeqP = gP.freezeSeq ?? 0;
    mainWin.contentView.removeChildView.mockClear();

    service.hideAll();

    expect(gA.visible).toBe(false);
    expect(gA.dockRect).toBeNull();
    expect(gA.dockCssRect).toBeNull();
    expect(gA.lastKnownDockCssRect).toEqual(RECT_A);
    expect(viewBoundsOf(gA.tabs[0]!)).toEqual(OFF);
    expect((gA.freezeSeq ?? 0)).toBeGreaterThan(prevSeqA);
    expect(mainWin.contentView.removeChildView).not.toHaveBeenCalled();

    expect(gP.popped).toBe(true);
    expect(gP.freezeSeq ?? 0).toBe(prevSeqP);
    expect(viewBoundsOf(gP.tabs[0]!)).toEqual(popupBoundsBefore);
  });

  it('popOut and popIn (incl. popup close event & defensive popIn clear) clear dockRect/dockCssRect so background activateTab never resurrects A over B', () => {
    const { service } = createService();
    service.navigate('A', 'http://localhost:3001', '/tmp/a');
    const firstTabId = service.getState('A').activeTabId!;
    service.tabNew('A', 'http://localhost:3003');
    service.navigate('B', 'http://localhost:3002', '/tmp/b');

    service.setBounds('A', RECT_A);
    const gA = getGroup(service, 'A');
    expect(gA.dockRect).toEqual(RECT_A);

    // 1) popOut clears dockRect/dockCssRect immediately while preserving lastKnownDockCssRect
    service.popToggle('A', 'Popup A', '/tmp/a');
    (gA.popup!.webContents as unknown as { emit: (e: string) => void }).emit('did-finish-load');
    expect(gA.popped).toBe(true);
    expect(gA.dockRect).toBeNull();
    expect(gA.dockCssRect).toBeNull();
    expect(gA.lastKnownDockCssRect).toEqual(RECT_A);

    // 2) Independently test popIn's own clear (even if dockRect were somehow non-null before popup close)
    gA.dockRect = { ...RECT_A };
    gA.dockCssRect = { ...RECT_A };
    service.setBounds('B', RECT_B);
    expect(viewBoundsOf(getGroup(service, 'B').tabs[0]!)).toEqual(RECT_B);

    // Close popup via window 'close' event -> triggers popIn(g, true)
    (gA.popup as unknown as { emit: (e: string) => void }).emit('close');
    expect(gA.popped).toBe(false);
    expect(gA.visible).toBe(false);
    expect(gA.dockRect).toBeNull();
    expect(gA.dockCssRect).toBeNull();
    expect(gA.lastKnownDockCssRect).toEqual(RECT_A);
    expect(viewBoundsOf(gA.tabs.find((t) => t.id === gA.activeTabId)!)).toEqual(OFF);

    // Background tab switch on A must NOT resurrect A over B
    service.activateTab('A', firstTabId);
    expect(gA.visible).toBe(false);
    expect(viewBoundsOf(gA.tabs.find((t) => t.id === firstTabId)!)).toEqual(OFF);
    expect(service.getState('B').visible).toBe(true);
    expect(viewBoundsOf(getGroup(service, 'B').tabs[0]!)).toEqual(RECT_B);
  });

  it('setBounds & refitPopups hide subpixel 0-DIP rects, update narrowViewport on zoom change, and wake frozen tabs cleanly', () => {
    const { service, mainWin } = createService();
    mainWin.webContents.setZoomFactor(1);
    service.navigate('A', 'http://localhost:3001', '/tmp/a');
    const gA = getGroup(service, 'A');

    // 0.6px @ zoom=1 -> 1 DIP (visible); shrinking zoom to 0.75 via refitPopups -> 0 DIP -> must hide cleanly!
    service.setBounds('A', { x: 500, y: 60, width: 0.6, height: 700 });
    expect(gA.visible).toBe(true);
    expect(gA.dockRect).toEqual({ x: 500, y: 60, width: 1, height: 700 });

    mainWin.webContents.setZoomFactor(0.75);
    service.refitPopups();
    expect(gA.visible).toBe(false);
    expect(gA.dockRect).toBeNull();
    expect(gA.dockCssRect).toBeNull();
    expect(viewBoundsOf(gA.tabs[0]!)).toEqual(OFF);

    // Normal zoom cross of WEB_NARROW_VIEWPORT_PX (768px): 800px @ zoom 1 -> not narrow; @ zoom 0.75 -> 600px -> narrow + emits webEvent!
    mainWin.webContents.setZoomFactor(1);
    service.setBounds('A', { x: 100, y: 60, width: 800, height: 700 });
    expect(gA.narrowViewport).toBe(false);
    mainWin.webContents.send.mockClear();
    mainWin.webContents.setZoomFactor(0.75);
    service.refitPopups();
    expect(gA.visible).toBe(true);
    expect(gA.dockRect).toEqual({ x: 75, y: 45, width: 600, height: 525 });
    expect(gA.narrowViewport).toBe(true);
    expect(
      mainWin.webContents.send.mock.calls.some(
        ([ch, payload]) => ch === 'web:event' && (payload as { sessionId?: string; narrowViewport?: boolean })?.sessionId === 'A' && (payload as { narrowViewport?: boolean })?.narrowViewport === true,
      ),
    ).toBe(true);

    // Non-finite rect hides cleanly without polluting lastKnownDockCssRect or bumping LRU touch
    const touchSpy = vi.spyOn(service, 'touch');
    service.setBounds('A', { x: Number.NaN, y: 60, width: 400, height: 700 });
    service.setBounds('A', null);
    expect(touchSpy).not.toHaveBeenCalled();
    expect(gA.visible).toBe(false);
    expect(gA.dockRect).toBeNull();
    expect(gA.dockCssRect).toBeNull();
    expect(viewBoundsOf(gA.tabs[0]!)).toEqual(OFF);
    expect(gA.lastKnownDockCssRect).toEqual({ x: 100, y: 60, width: 800, height: 700 });

    // Cold-restored / LRU-evicted frozen active tab wakes cleanly, flips narrowViewport (true -> false), emits webEvent, and attaches to contentView
    gA.tabs[0]!.frozen = true;
    gA.tabs[0]!.view = null;
    mainWin.webContents.setZoomFactor(1);
    mainWin.webContents.send.mockClear();
    const wideRect = { x: 100, y: 60, width: 900, height: 700 };
    service.setBounds('A', wideRect);
    expect(touchSpy).toHaveBeenCalledWith('A');
    expect(gA.tabs[0]!.frozen).toBe(false);
    expect(gA.tabs[0]!.view).not.toBeNull();
    expect(gA.visible).toBe(true);
    expect(gA.narrowViewport).toBe(false);
    expect(viewBoundsOf(gA.tabs[0]!)).toEqual(wideRect);
    expect(mainWin.contentView.children).toContain(gA.tabs[0]!.view);
    expect(
      mainWin.webContents.send.mock.calls.some(
        ([ch, payload]) => ch === 'web:event' && (payload as { sessionId?: string; narrowViewport?: boolean })?.sessionId === 'A' && (payload as { narrowViewport?: boolean })?.narrowViewport === false,
      ),
    ).toBe(true);
    touchSpy.mockRestore();
  });

  it('recreateTab bumps freezeSeq and does not resurrect hidden groups after crash recovery', () => {
    const { service } = createService();
    service.navigate('A', 'http://localhost:3001', '/tmp/a');
    service.setBounds('A', RECT_A);
    service.setBounds('A', null);
    const gA = getGroup(service, 'A');
    expect(gA.visible).toBe(false);
    expect(gA.dockRect).toBeNull();

    // Simulate crash on tab view -> reload triggers recreateTab
    (gA.tabs[0]!.view!.webContents as unknown as { emit: (e: string, ...a: unknown[]) => void }).emit('render-process-gone', {}, { reason: 'crashed' });
    const seqBefore = gA.freezeSeq ?? 0;
    service.reload('A', false);
    expect((gA.freezeSeq ?? 0)).toBeGreaterThan(seqBefore);
    expect(gA.visible).toBe(false);
    expect(viewBoundsOf(gA.tabs[0]!)).toEqual(OFF);
  });

  it('main window dom-ready / render-process-gone / did-navigate hide docked views; did-start-navigation (external link prevented) & tab dom-ready do not; attach/dispose unbind cleanly', () => {
    const { service, mainWin } = createService();
    service.navigate('A', 'http://localhost:3001', '/tmp/a');
    service.navigate('P', 'http://localhost:3002', '/tmp/p');
    service.popToggle('P', 'Popup P', '/tmp/p');
    const gA = getGroup(service, 'A');
    const gP = getGroup(service, 'P');
    (gP.popup!.webContents as unknown as { emit: (e: string) => void }).emit('did-finish-load');
    const popupBoundsBefore = { ...viewBoundsOf(gP.tabs[0]!) };
    expect(popupBoundsBefore.width).toBeGreaterThan(0);

    service.setBounds('A', RECT_A);
    expect(gA.visible).toBe(true);

    // Provisional/prevented external-link did-start-navigation & tab dom-ready MUST NOT hide active docked page!
    (gA.tabs[0]!.view!.webContents as unknown as { emit: (e: string) => void }).emit('dom-ready');
    mainWin.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }, 'https://external.example', false, true);
    expect(gA.visible).toBe(true);
    expect(viewBoundsOf(gA.tabs[0]!)).toEqual(RECT_A);

    // Committed main-frame cross-doc navigation (did-navigate) hides A and preserves popup
    mainWin.webContents.emit('did-navigate', {}, 'http://app/reload');
    expect(gA.visible).toBe(false);
    expect(gA.dockRect).toBeNull();
    expect(gA.dockCssRect).toBeNull();
    expect(gA.lastKnownDockCssRect).toEqual(RECT_A);
    expect(viewBoundsOf(gA.tabs[0]!)).toEqual(OFF);
    expect(viewBoundsOf(gP.tabs[0]!)).toEqual(popupBoundsBefore);

    // dom-ready & render-process-gone also hide A
    service.setBounds('A', RECT_A);
    mainWin.webContents.emit('dom-ready');
    expect(gA.visible).toBe(false);
    service.setBounds('A', RECT_A);
    mainWin.webContents.emit('render-process-gone');
    expect(gA.visible).toBe(false);

    // Duplicate attach(sameWin) MUST be idempotent: zero listener stacking and zero removeChildView (contract 814)
    service.setBounds('A', RECT_A);
    mainWin.contentView.removeChildView.mockClear();
    service.attach(mainWin as unknown as Electron.BrowserWindow);
    expect(mainWin.webContents.listenerCount('dom-ready')).toBe(1);
    expect(mainWin.listenerCount('closed')).toBe(1);
    expect(mainWin.contentView.removeChildView).not.toHaveBeenCalled();
    expect(gA.visible).toBe(true);

    // Add a background zeroMounted keep-alive tab in A to verify cross-window migration moves BOTH active & background tabs
    service.tabNew('A');
    const bgTab = gA.tabs[0]!;
    const activeTab = gA.tabs[1]!;
    bgTab.zeroMounted = true;
    expect(mainWin.contentView.children).toContain(bgTab.view);
    expect(mainWin.contentView.children).toContain(activeTab.view);

    // Re-attaching to a new live window unbinds old listeners, hides A, detaches from old mainWin, and migrates active + zeroMounted tabs
    const newWin = new FakeWindow();
    service.attach(newWin as unknown as Electron.BrowserWindow);
    expect(mainWin.webContents.listenerCount('dom-ready')).toBe(0);
    expect(mainWin.webContents.listenerCount('did-navigate')).toBe(0);
    expect(mainWin.listenerCount('minimize')).toBe(0);
    expect(mainWin.listenerCount('closed')).toBe(0);
    expect(newWin.webContents.listenerCount('dom-ready')).toBe(1);
    expect(gA.visible).toBe(false);
    expect(mainWin.contentView.children).not.toContain(activeTab.view);
    expect(mainWin.contentView.children).not.toContain(bgTab.view);
    expect(newWin.contentView.children).toContain(activeTab.view);
    expect(newWin.contentView.children).toContain(bgTab.view);

    service.setBounds('A', RECT_A);
    expect(gA.visible).toBe(true);
    expect(viewBoundsOf(activeTab)).toEqual(RECT_A);
    // Firing dom-ready on stale old mainWin must NOT hide A on newWin
    mainWin.webContents.emit('dom-ready');
    expect(gA.visible).toBe(true);

    // Closing/destroying the main window hides docked group A via 'closed'; refitPopups() MUST NOT throw and still refits popup P
    newWin.destroy();
    expect(gA.visible).toBe(false);
    // Even if a stale docked group remained visible on a destroyed mainWin, refitPopups must guard !isDestroyed() and refit popup P
    gA.visible = true;
    gA.dockCssRect = RECT_A;
    (gP.popup!.webContents as unknown as { setZoomFactor: (z: number) => void }).setZoomFactor(1.5);
    expect(() => service.refitPopups()).not.toThrow();
    expect(gA.visible).toBe(false);
    expect(viewBoundsOf(gP.tabs[0]!).y).toBeGreaterThan(popupBoundsBefore.y);

    // Re-attaching after destroyed window (macOS dock activate recreate) migrates cleanly to thirdWin
    const thirdWin = new FakeWindow();
    service.attach(thirdWin as unknown as Electron.BrowserWindow);
    expect(thirdWin.contentView.children).toContain(activeTab.view);
    expect(thirdWin.contentView.children).toContain(bgTab.view);
    service.setBounds('A', RECT_A);
    expect(gA.visible).toBe(true);

    // dispose() unbinds all listeners AND detaches child views from live thirdWin.contentView
    service.dispose();
    expect(thirdWin.webContents.listenerCount('dom-ready')).toBe(0);
    expect(thirdWin.webContents.listenerCount('did-navigate')).toBe(0);
    expect(thirdWin.webContents.listenerCount('render-process-gone')).toBe(0);
    expect(thirdWin.listenerCount('minimize')).toBe(0);
    expect(thirdWin.listenerCount('closed')).toBe(0);
    expect(thirdWin.contentView.children).toEqual([]);
  });

  it('attach(newWin) migrates popped-group residual zeroMounted tabs (bgStillInMain) across hot reattach and destroyed-window recreate without disturbing popup', () => {
    const { service, mainWin } = createService();
    service.navigate('P', 'http://localhost:3002', '/tmp/p');
    service.tabNew('P');
    const gP = getGroup(service, 'P');
    const bgTab = gP.tabs[0]!;
    const activeTab = gP.tabs[1]!;
    bgTab.zeroMounted = true;
    expect(mainWin.contentView.children).toContain(bgTab.view);
    expect(mainWin.contentView.children).toContain(activeTab.view);

    // Pop out P: activeTab moves to popup, bgTab remains on mainWin (bgStillInMain)
    service.popToggle('P', 'Popup P', '/tmp/p');
    const popup = gP.popup as unknown as InstanceType<typeof FakeWindow>;
    (popup.webContents as unknown as { emit: (e: string) => void }).emit('did-finish-load');
    expect(gP.popped).toBe(true);
    expect(popup.contentView.children).toContain(activeTab.view);
    expect(popup.contentView.children).not.toContain(bgTab.view);
    expect(mainWin.contentView.children).toContain(bgTab.view);
    const popupBoundsBefore = { ...viewBoundsOf(activeTab) };
    expect(popupBoundsBefore.width).toBeGreaterThan(0);

    // 1) Hot reattach to live win2: bgTab moves from mainWin -> win2, popup activeTab untouched
    const win2 = new FakeWindow();
    service.attach(win2 as unknown as Electron.BrowserWindow);
    expect(mainWin.contentView.children).not.toContain(bgTab.view);
    expect(win2.contentView.children).toContain(bgTab.view);
    expect(bgTab.zeroMounted).toBe(true);
    expect(popup.contentView.children).toContain(activeTab.view);
    expect(viewBoundsOf(activeTab)).toEqual(popupBoundsBefore);

    // 2) Destroy win2 (macOS close main window while popup stays open) and attach win3
    win2.destroy();
    const win3 = new FakeWindow();
    service.attach(win3 as unknown as Electron.BrowserWindow);
    expect(win3.contentView.children).toContain(bgTab.view);
    expect(bgTab.zeroMounted).toBe(true);
    expect(popup.contentView.children).toContain(activeTab.view);
    expect(viewBoundsOf(activeTab)).toEqual(popupBoundsBefore);

    // 3) Pop back in to win3: BOTH activeTab and residual bgTab remain attached on win3
    service.popToggle('P', 'Popup P', '/tmp/p');
    expect(gP.popped).toBe(false);
    expect(win3.contentView.children).toContain(activeTab.view);
    expect(win3.contentView.children).toContain(bgTab.view);
    expect(bgTab.zeroMounted).toBe(true);

    service.dispose();
    expect(win3.contentView.children).toEqual([]);
  });
});
