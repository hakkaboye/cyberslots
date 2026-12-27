// @vitest-environment jsdom
/**
 * 对抗单测：TerminalPanel 纯内存滚动保活（onScroll 跟踪、卸载重挂恢复、hidden 切回恢复、会话清理）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import {
  disposeRightPanelSession,
  getTerminalScrollMemory,
  peekSessionMemory,
  resetAllRightPanelMemoryForTest,
} from '../store/rightPanelMemoryStore';

import { rlog } from '../log/logger';
import { resetTerminalWebglStateForTest } from './terminalWebgl';

interface MockTerminalInstance {
  cols: number;
  rows: number;
  element: HTMLElement | null;
  options: Record<string, unknown>;
  ctorOptions: Record<string, unknown>;
  buffer: { active: { baseY: number; viewportY: number } };
  open: (host: HTMLElement) => void;
  write: (data: string, cb?: () => void) => void;
  onDataCb?: (data: string) => void;
  onData: (cb: (data: string) => void) => { dispose: () => void };
  onScroll: (cb: () => void) => { dispose: () => void };
  onResize: (cb: () => void) => { dispose: () => void };
  onSelectionChange: (cb: () => void) => { dispose: () => void };
  registerLinkProvider: (p: unknown) => { dispose: () => void };
  attachCustomKeyEventHandler: (fn: unknown) => void;
  loadAddon: (addon: { activate?: () => void }) => void;
  clearTextureAtlas: ReturnType<typeof vi.fn>;
  parser: {
    registerOscHandler: (ident: number, cb: (data: string) => boolean) => { dispose: () => void };
    registerCsiHandler: (
      id: { prefix?: string; intermediates?: string; final: string },
      cb: (params: (number | number[])[]) => boolean,
    ) => { dispose: () => void };
    registerEscHandler: (id: { final: string }, cb: () => boolean) => { dispose: () => void };
  };
  emitOsc: (ident: number, data: string) => boolean;
  emitCsi: (id: { prefix?: string; intermediates?: string; final: string }, params: (number | number[])[]) => boolean;
  emitEsc: (final: string) => boolean;
  parserDisposedCount: number;
  hasSelection: () => boolean;
  getSelection: () => string;
  getSelectionPosition: () => undefined;
  clearSelection: () => void;
  paste: (s: string) => void;
  focus: ReturnType<typeof vi.fn>;
  resize: (c: number, r: number) => void;
  scrollToBottom: () => void;
  scrollToLine: (line: number) => void;
  dispose: ReturnType<typeof vi.fn>;
  triggerScroll: (baseY: number, viewportY: number) => void;
}

const lifecycleOrder = vi.hoisted(() => [] as string[]);
const webglAddons = vi.hoisted(() => [] as { dispose: ReturnType<typeof vi.fn> }[]);
const instances: MockTerminalInstance[] = [];

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class MockWebglAddon {
    _renderer = { handleBlur: vi.fn() };
    dispose = vi.fn(() => {
      lifecycleOrder.push('webgl.dispose');
    });
    constructor() {
      webglAddons.push(this);
    }
    activate(): void {
      lifecycleOrder.push('webgl.activate');
    }
    onContextLoss(): { dispose: () => void } {
      return { dispose: () => undefined };
    }
  },
}));

vi.mock('@xterm/xterm', () => {
  class MockTerminal implements MockTerminalInstance {
    cols = 80;
    rows = 24;
    element: HTMLElement | null = null;
    options: Record<string, unknown> = {};
    ctorOptions: Record<string, unknown>;
    buffer = { active: { baseY: 100, viewportY: 100 } };
    private scrollCbs = new Set<() => void>();
    private oscHandlers = new Map<number, (data: string) => boolean>();
    private csiHandlers = new Map<string, (params: (number | number[])[]) => boolean>();
    private escHandlers = new Map<string, () => boolean>();
    parserDisposedCount = 0;
    private csiKey(id: { prefix?: string; intermediates?: string; final: string }): string {
      return `${id.prefix ?? ''}|${id.intermediates ?? ''}|${id.final}`;
    }
    parser = {
      registerOscHandler: (ident: number, cb: (data: string) => boolean) => {
        this.oscHandlers.set(ident, cb);
        return {
          dispose: () => {
            this.parserDisposedCount++;
            this.oscHandlers.delete(ident);
          },
        };
      },
      registerCsiHandler: (
        id: { prefix?: string; intermediates?: string; final: string },
        cb: (params: (number | number[])[]) => boolean,
      ) => {
        const key = this.csiKey(id);
        this.csiHandlers.set(key, cb);
        return {
          dispose: () => {
            this.parserDisposedCount++;
            this.csiHandlers.delete(key);
          },
        };
      },
      registerEscHandler: (id: { final: string }, cb: () => boolean) => {
        this.escHandlers.set(id.final, cb);
        return {
          dispose: () => {
            this.parserDisposedCount++;
            this.escHandlers.delete(id.final);
          },
        };
      },
    };
    emitOsc(ident: number, data: string): boolean {
      return this.oscHandlers.get(ident)?.(data) ?? false;
    }
    emitCsi(id: { prefix?: string; intermediates?: string; final: string }, params: (number | number[])[]): boolean {
      return this.csiHandlers.get(this.csiKey(id))?.(params) ?? false;
    }
    emitEsc(final: string): boolean {
      return this.escHandlers.get(final)?.() ?? false;
    }
    clearTextureAtlas = vi.fn();
    scrollToBottom = vi.fn(() => {
      this.buffer.active.viewportY = this.buffer.active.baseY;
    });
    scrollToLine = vi.fn((line: number) => {
      this.buffer.active.viewportY = line;
    });
    constructor(opts?: Record<string, unknown>) {
      this.ctorOptions = opts ?? {};
      this.options = { ...(opts ?? {}) };
      instances.push(this);
    }
    open(host: HTMLElement): void {
      const el = document.createElement('div');
      el.className = 'xterm';
      const screen = document.createElement('div');
      screen.className = 'xterm-screen';
      el.appendChild(screen);
      host.appendChild(el);
      this.element = el;
    }
    loadAddon(addon: { activate?: () => void }): void {
      addon.activate?.();
    }
    write(_data: string, cb?: () => void): void {
      cb?.();
    }
    onDataCb?: (data: string) => void;
    onData(cb: (data: string) => void): { dispose: () => void } {
      this.onDataCb = cb;
      return {
        dispose: () => {
          this.onDataCb = undefined;
        },
      };
    }
    onScroll(cb: () => void): { dispose: () => void } {
      this.scrollCbs.add(cb);
      return { dispose: () => this.scrollCbs.delete(cb) };
    }
    onResize(): { dispose: () => void } {
      return { dispose: () => undefined };
    }
    onSelectionChange(): { dispose: () => void } {
      return { dispose: () => undefined };
    }
    registerLinkProvider(): { dispose: () => void } {
      return { dispose: () => undefined };
    }
    attachCustomKeyEventHandler(): void {}
    hasSelection(): boolean {
      return false;
    }
    getSelection(): string {
      return '';
    }
    getSelectionPosition(): undefined {
      return undefined;
    }
    clearSelection(): void {}
    paste(): void {}
    focus = vi.fn();
    resize(c: number, r: number): void {
      this.cols = c;
      this.rows = r;
    }
    dispose = vi.fn(() => {
      lifecycleOrder.push('term.dispose');
    });
    triggerScroll(baseY: number, viewportY: number): void {
      this.buffer.active.baseY = baseY;
      this.buffer.active.viewportY = viewportY;
      for (const cb of this.scrollCbs) cb();
    }
  }
  return { Terminal: MockTerminal };
});

vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

import TerminalPanel from './TerminalPanel';

const roots: Root[] = [];
const SID = 's-term-keep';
const TID = 'term-1';

async function flushUi(ms = 25): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, ms));
  });
}

const initialDatasetMode = document.documentElement.dataset.mode;

describe('TerminalPanel 滚动偏移纯内存保活与恢复', () => {
  const initial = useChatStore.getState();

  beforeEach(() => {
    instances.length = 0;
    webglAddons.length = 0;
    lifecycleOrder.length = 0;
    resetTerminalWebglStateForTest();
    document.documentElement.dataset.mode = 'light';
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((type: string) => {
      if (type !== 'webgl2') return null;
      return {
        isContextLost: () => false,
        getExtension: () => ({ loseContext: () => undefined }),
      } as unknown as WebGL2RenderingContext;
    });
    resetAllRightPanelMemoryForTest();
    localStorage.clear();
    sessionStorage.clear();
    useChatStore.setState({ settings: { language: 'zh', theme: 'light' } as unknown as AppSettings });
    window.cyberslots = {
      ...window.cyberslots,
      terminalCreate: vi.fn(async () => 'line1\nline2\n'),
      terminalInput: vi.fn(async () => undefined),
      terminalResize: vi.fn(async () => undefined),
      onTerminalData: vi.fn(() => () => undefined),
    } as never;
  });

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    document.body.innerHTML = '';
    if (initialDatasetMode === undefined) delete document.documentElement.dataset.mode;
    else document.documentElement.dataset.mode = initialDatasetMode;
    resetTerminalWebglStateForTest();
    resetAllRightPanelMemoryForTest();
    useChatStore.setState({ settings: initial.settings });
    vi.restoreAllMocks();
  });

  it('上滑行偏移写入 Tier A terminalById，卸载重挂与 hidden 取消隐藏均恢复到同一行偏移', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<TerminalPanel sessionId={SID} termId={TID} cwd="/repo" width={500} hidden={false} />);
    });
    await flushUi();

    expect(window.cyberslots.terminalCreate).toHaveBeenNthCalledWith(1, TID, '/repo', SID);
    const firstInst = instances[0]!;
    expect(firstInst).toBeDefined();

    // 用户上滑距底部 18 行
    await act(async () => {
      firstInst.triggerScroll(120, 102);
    });
    expect(getTerminalScrollMemory(SID, TID)).toEqual({ atBottom: false, offsetFromBottomRows: 18 });

    // hidden 切换再恢复时重新按 offsetFromBottomRows 对齐
    await act(async () => {
      root.render(<TerminalPanel sessionId={SID} termId={TID} cwd="/repo" width={500} hidden={true} />);
    });
    await act(async () => {
      root.render(<TerminalPanel sessionId={SID} termId={TID} cwd="/repo" width={500} hidden={false} />);
    });
    await flushUi();
    expect(firstInst.scrollToLine).toHaveBeenCalledWith(102);

    // 卸载重挂新实例（模拟 RightDock 折叠再展开或会话切回）
    await act(async () => {
      root.unmount();
    });
    roots.length = 0;

    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    roots.push(root2);
    await act(async () => {
      root2.render(<TerminalPanel sessionId={SID} termId={TID} cwd="/repo" width={500} hidden={false} />);
    });
    await flushUi();

    expect(window.cyberslots.terminalCreate).toHaveBeenNthCalledWith(2, TID, '/repo', SID);
    const secondInst = instances[1]!;
    expect(secondInst.scrollToLine).toHaveBeenCalledWith(82); // 100 - 18 = 82
    expect(setItemSpy).not.toHaveBeenCalled();

    // 删除会话后清空全部终端内存记录
    disposeRightPanelSession(SID, { tombstone: true });
    expect(peekSessionMemory(SID)).toBeNull();
    expect(getTerminalScrollMemory(SID, TID)).toBeNull();
  });

  it('隐藏挂载不抢焦点、输入框持焦时不抢焦点，且 terminalCreate pending 数据严格保序合入', async () => {
    const writes: string[] = [];
    let emitDataCb: ((p: { id: string; data: string }) => void) | null = null;
    let resolveCreate!: (replay: string) => void;
    const createPromise = new Promise<string>((r) => {
      resolveCreate = r;
    });
    window.cyberslots = {
      ...window.cyberslots,
      terminalCreate: vi.fn((id: string) => (id === TID ? createPromise : Promise.resolve(''))),
      onTerminalData: vi.fn((cb: (p: { id: string; data: string }) => void) => {
        emitDataCb = cb;
        return () => undefined;
      }),
    } as never;

    const composer = document.createElement('textarea');
    document.body.appendChild(composer);
    composer.focus();

    const hostHidden = document.createElement('div');
    document.body.appendChild(hostHidden);
    const rHidden = createRoot(hostHidden);
    roots.push(rHidden);

    await act(async () => {
      rHidden.render(<TerminalPanel sessionId={SID} termId="t-hid" cwd="/repo" width={500} hidden={true} />);
    });
    await flushUi();
    expect(instances[0]!.focus).not.toHaveBeenCalled();
    expect(window.cyberslots.terminalCreate).toHaveBeenCalledWith('t-hid', '/repo', SID);

    const origProto = instances[0]!.constructor.prototype;
    const origWrite = origProto.write;
    origProto.write = function (this: MockTerminalInstance, data: string, cb?: () => void) {
      if (data) writes.push(data);
      return origWrite.call(this, data, cb);
    };

    try {
      const hostVis = document.createElement('div');
      document.body.appendChild(hostVis);
      const rVis = createRoot(hostVis);
      roots.push(rVis);

      await act(async () => {
        rVis.render(<TerminalPanel sessionId={SID} termId={TID} cwd="/repo" width={500} hidden={false} />);
      });
      expect(window.cyberslots.terminalCreate).toHaveBeenCalledWith(TID, '/repo', SID);
      expect(instances[1]!.focus).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(composer);

      await act(async () => {
        emitDataCb?.({ id: TID, data: 'live-pending;' });
      });
      expect(writes).toEqual([]);

      await act(async () => {
        resolveCreate('replay-history;');
        await Promise.resolve();
      });
      await flushUi();
      await act(async () => {
        emitDataCb?.({ id: TID, data: 'after-live;' });
      });

      expect(writes).toEqual(['replay-history;', 'live-pending;', 'after-live;']);
    } finally {
      origProto.write = origWrite;
    }
  });

  it('开启 minimumContrastRatio 4.5、首次可见懒加载 WebGL 且热切保活、卸载先销毁 WebGL 再销毁终端、data-mode 刷新主题', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    // 初始 hidden=true：不创建 WebGL 实例
    await act(async () => {
      root.render(<TerminalPanel sessionId={SID} termId="t-webgl" cwd="/repo" width={500} hidden={true} />);
    });
    expect(instances[0]!.ctorOptions.minimumContrastRatio).toBe(4.5);
    expect(webglAddons).toHaveLength(0);

    // 切为可见：同步挂载 WebGL
    await act(async () => {
      root.render(<TerminalPanel sessionId={SID} termId="t-webgl" cwd="/repo" width={500} hidden={false} />);
    });
    expect(webglAddons).toHaveLength(1);
    expect(lifecycleOrder).toEqual(['webgl.activate']);

    // 热切 hidden -> visible：保持同一 WebGL 实例，不销毁重建
    await act(async () => {
      root.render(<TerminalPanel sessionId={SID} termId="t-webgl" cwd="/repo" width={500} hidden={true} />);
    });
    await act(async () => {
      root.render(<TerminalPanel sessionId={SID} termId="t-webgl" cwd="/repo" width={500} hidden={false} />);
    });
    expect(webglAddons).toHaveLength(1);
    expect(webglAddons[0]!.dispose).not.toHaveBeenCalled();

    // data-mode 切换：即时刷新主题（含浅色 brightWhite #a5a198 与深色 #f1efe4）
    await act(async () => {
      document.documentElement.dataset.mode = 'dark';
      await Promise.resolve();
    });
    expect((instances[0]!.options.theme as Record<string, string>).brightWhite).toBe('#f1efe4');

    await act(async () => {
      document.documentElement.dataset.mode = 'light';
      await Promise.resolve();
    });
    expect((instances[0]!.options.theme as Record<string, string>).brightWhite).toBe('#a5a198');

    // 卸载严格顺序：先 webgl.dispose 再 term.dispose
    await act(async () => {
      root.unmount();
    });
    roots.length = 0;
    expect(lifecycleOrder).toEqual(['webgl.activate', 'webgl.dispose', 'term.dispose']);
  });

  it('document.fonts.ready 重测并清图集（隐藏态不发 resize）；切换 termId/cwd 时不误挂载到旧实例', async () => {
    const origFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    let resolveFonts!: () => void;
    const readyPromise = new Promise<void>((r) => {
      resolveFonts = r;
    });
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { ready: readyPromise },
    });

    try {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      roots.push(root);

      await act(async () => {
        root.render(<TerminalPanel sessionId={SID} termId="t-fonts" cwd="/repo" width={500} hidden={true} />);
      });
      const firstInst = instances[0]!;
      expect(window.cyberslots.terminalResize).not.toHaveBeenCalled();

      await act(async () => {
        resolveFonts();
        await Promise.resolve();
      });
      expect(firstInst.clearTextureAtlas).toHaveBeenCalledTimes(1);
      expect(window.cyberslots.terminalResize).not.toHaveBeenCalled();

      // 同帧从 hidden 切可见并变更 termId：新实例挂载且 WebGL 只挂 1 次
      await act(async () => {
        root.render(<TerminalPanel sessionId={SID} termId="t-fonts-2" cwd="/repo" width={500} hidden={false} />);
      });
      expect(instances).toHaveLength(2);
      expect(webglAddons).toHaveLength(1);
      expect(webglAddons[0]!.dispose).not.toHaveBeenCalled();
    } finally {
      if (origFonts) Object.defineProperty(document, 'fonts', origFonts);
      else delete (document as unknown as { fonts?: unknown }).fonts;
    }
  });

  it('初始 visible 但 WebGL2 不可用时安全回退 DOM，且隐藏态或尺寸未变时不重复发 terminalResize', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<TerminalPanel sessionId={SID} termId="t-dom-fallback" cwd="/repo" width={500} hidden={false} />);
    });
    expect(webglAddons).toHaveLength(0);
    // jsdom 无布局宽高时 fitTerminal 返回 null，不得发出无效默认 80x24 resize IPC
    expect(window.cyberslots.terminalResize).not.toHaveBeenCalled();
  });

  it('terminalCreate 延迟完成后重置去重缓存并补发一次 terminalResize（防 macOS 冷启动永久卡 80×24）', async () => {
    let resolveCreate!: (replay: string) => void;
    const createPromise = new Promise<string>((r) => {
      resolveCreate = r;
    });
    const resizeSpy = vi.fn(async () => undefined);
    window.cyberslots = {
      ...window.cyberslots,
      terminalCreate: vi.fn(() => createPromise),
      terminalResize: resizeSpy,
    } as never;

    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('flex-1')) {
        return { width: 500, height: 300, top: 0, left: 0, right: 500, bottom: 300, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    // 挂载前预置 _core 单元格尺寸，使挂载期首次 syncSize 即发一次 terminalResize
    const coreStub = { _renderService: { dimensions: { css: { cell: { width: 8, height: 16 } } } } };
    await act(async () => {
      root.render(<TerminalPanel sessionId={SID} termId="t-delayed-create" cwd="/repo" width={500} hidden={true} />);
    });
    const proto = instances[0]!.constructor.prototype;
    await act(async () => {
      root.unmount();
    });
    roots.length = 0;

    Object.defineProperty(proto, '_core', { configurable: true, get: () => coreStub });
    try {
      const host2 = document.createElement('div');
      document.body.appendChild(host2);
      const root2 = createRoot(host2);
      roots.push(root2);

      await act(async () => {
        root2.render(<TerminalPanel sessionId={SID} termId="t-delayed-create-2" cwd="/repo" width={500} hidden={false} />);
      });
      expect(resizeSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveCreate('');
        await Promise.resolve();
      });
      await flushUi();
      expect(resizeSpy).toHaveBeenCalledTimes(2);
    } finally {
      delete proto._core;
    }
  });

  it('terminalCreate/Input/Resize 被拒绝时优雅捕获并告警，create 失败阻断后续 IPC，瞬态 resize 失败可重试', async () => {
    const warnSpy = vi.spyOn(rlog, 'warn').mockImplementation(() => undefined);

    // 预置布局与 _core 单元格尺寸，确保 terminalResize 真实发出并命中 .catch()
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('flex-1')) {
        return { width: 500, height: 300, top: 0, left: 0, right: 500, bottom: 300, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      return origRect.call(this);
    });
    const probeHost = document.createElement('div');
    document.body.appendChild(probeHost);
    const probeRoot = createRoot(probeHost);
    roots.push(probeRoot);
    await act(async () => {
      probeRoot.render(<TerminalPanel sessionId={SID} termId="t-probe" cwd="/repo" width={500} hidden={true} />);
    });
    const proto = instances[0]!.constructor.prototype;
    await act(async () => {
      probeRoot.unmount();
    });
    roots.length = 0;
    instances.length = 0;
    warnSpy.mockClear();

    const coreStub = { _renderService: { dimensions: { css: { cell: { width: 8, height: 16 } } } } };
    Object.defineProperty(proto, '_core', { configurable: true, get: () => coreStub });
    try {
      // 场景 1：Harness 拒绝（create deferred，先挂 writeSpy 再 reject，杜绝假绿）
      let emitDataCb: ((p: { id: string; data: string }) => void) | null = null;
      let rejectCreate!: (err: Error) => void;
      const createPromise = new Promise<string>((_res, rej) => {
        rejectCreate = rej;
      });
      let rejectInput!: (err: Error) => void;
      const inputSpy = vi.fn(
        () =>
          new Promise<void>((_res, rej) => {
            rejectInput = rej;
          }),
      );
      const resizeSpy = vi.fn(async () => {
        throw new Error('[CS_HARNESS_DENIED] Harness blocked terminal:resize');
      });
      window.cyberslots = {
        ...window.cyberslots,
        terminalCreate: vi.fn(() => createPromise),
        terminalResize: resizeSpy,
        terminalInput: inputSpy,
        onTerminalData: vi.fn((cb: (p: { id: string; data: string }) => void) => {
          emitDataCb = cb;
          return () => undefined;
        }),
      } as never;

      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      roots.push(root);
      await act(async () => {
        root.render(<TerminalPanel sessionId={SID} termId="t-denied" cwd="/repo" width={500} hidden={false} />);
      });
      await flushUi();

      // 真实命中的挂载期 terminalResize 被 Harness 拒绝后记录 warn 且不抛未捕获异常
      expect(resizeSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith('terminal', 'terminal resize failed', expect.objectContaining({ termId: 't-denied' }));

      // create 尚未失败前触发键入：真实命中 terminalInput(...).catch(...)
      const inst = instances[0]!;
      await act(async () => {
        inst.onDataCb?.('a');
        rejectInput(new Error('[CS_HARNESS_DENIED] Harness blocked terminal:input'));
        await Promise.resolve();
      });
      await flushUi();
      expect(inputSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith('terminal', 'terminal input failed', expect.objectContaining({ termId: 't-denied' }));

      // 先挂 writeSpy 再 rejectCreate，真正验证 [CS_HARNESS_DENIED] 不写入红字
      const writeSpy = vi.spyOn(inst, 'write');
      await act(async () => {
        rejectCreate(new Error('[CS_HARNESS_DENIED] Harness blocked terminal:create'));
        await Promise.resolve();
      });
      await flushUi();
      expect(writeSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith('terminal', 'terminal create failed', expect.objectContaining({ termId: 't-denied' }));

      // create 失败后到达的输出和键入不再写缓冲、不再发 IPC，切可见也不再发 resize
      await act(async () => {
        emitDataCb?.({ id: 't-denied', data: 'late-data' });
        inst.onDataCb?.('x');
      });
      expect(writeSpy).not.toHaveBeenCalled();
      expect(inputSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        root.render(<TerminalPanel sessionId={SID} termId="t-denied" cwd="/repo" width={500} hidden={true} />);
      });
      await act(async () => {
        root.render(<TerminalPanel sessionId={SID} termId="t-denied" cwd="/repo" width={500} hidden={false} />);
      });
      expect(resizeSpy).toHaveBeenCalledTimes(1);

      // 场景 2：非 Harness 真实 spawn 失败写入清洗并 CRLF 归一化的红字提示；瞬态 resize 失败会回滚缓存以允许重试
      let rejectCreate2!: (err: Error) => void;
      const createErrPromise = new Promise<string>((_res, rej) => {
        rejectCreate2 = rej;
      });
      let resizeCalls2 = 0;
      const resizeSpy2 = vi.fn(async () => {
        resizeCalls2++;
        if (resizeCalls2 === 1) throw new Error('transient ipc timeout');
      });
      window.cyberslots = {
        ...window.cyberslots,
        terminalCreate: vi.fn(() => createErrPromise),
        terminalResize: resizeSpy2,
        terminalInput: vi.fn(async () => undefined),
        onTerminalData: vi.fn(() => () => undefined),
      } as never;
      const host2 = document.createElement('div');
      document.body.appendChild(host2);
      const root2 = createRoot(host2);
      roots.push(root2);
      await act(async () => {
        root2.render(<TerminalPanel sessionId={SID} termId="t-spawn-err" cwd="/repo" width={500} hidden={false} />);
      });
      const inst2 = instances[1]!;
      const writeSpy2 = vi.spyOn(inst2, 'write');
      await act(async () => {
        rejectCreate2(new Error('pty spawn\x1b[0m ENOENT\ndetail'));
        await Promise.resolve();
      });
      await flushUi();
      expect(writeSpy2).toHaveBeenCalledWith('\r\n\x1b[31mpty spawn ENOENT\r\ndetail\x1b[0m\r\n');

      // 瞬态 resize 失败会回滚去重缓存：通过 document.fonts.ready（不 resolve create）触发同尺寸 syncSize，真正验证回滚重发
      const origFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
      let resolveFonts!: () => void;
      const fontsReady = new Promise<void>((r) => {
        resolveFonts = r;
      });
      Object.defineProperty(document, 'fonts', {
        configurable: true,
        value: { ready: fontsReady },
      });
      try {
        window.cyberslots = {
          ...window.cyberslots,
          terminalCreate: vi.fn(() => new Promise<string>(() => undefined)),
          terminalResize: resizeSpy2,
          terminalInput: vi.fn(async () => undefined),
          onTerminalData: vi.fn(() => () => undefined),
        } as never;
        resizeCalls2 = 0;
        resizeSpy2.mockClear();
        const host3 = document.createElement('div');
        document.body.appendChild(host3);
        const root3 = createRoot(host3);
        roots.push(root3);
        await act(async () => {
          root3.render(<TerminalPanel sessionId={SID} termId="t-resize-retry" cwd="/repo" width={500} hidden={false} />);
        });
        await flushUi();
        expect(resizeSpy2).toHaveBeenCalledTimes(1);
        await act(async () => {
          resolveFonts();
          await Promise.resolve();
        });
        await flushUi();
        expect(resizeSpy2).toHaveBeenCalledTimes(2);
      } finally {
        if (origFonts) Object.defineProperty(document, 'fonts', origFonts);
        else delete (document as unknown as { fonts?: unknown }).fonts;
      }

      // [CS_HARNESS_DENIED] 拒绝不回滚去重缓存：同尺寸再次触发 fonts.ready 不重复刷日志
      let resolveFontsDenied!: () => void;
      const fontsReadyDenied = new Promise<void>((r) => {
        resolveFontsDenied = r;
      });
      Object.defineProperty(document, 'fonts', {
        configurable: true,
        value: { ready: fontsReadyDenied },
      });
      try {
        const deniedResizeSpy = vi.fn(async () => {
          throw new Error('[CS_HARNESS_DENIED] Harness blocked terminal:resize');
        });
        let rejectAfterUnmount!: (err: Error) => void;
        const inputPending = new Promise<void>((_res, rej) => {
          rejectAfterUnmount = rej;
        });
        window.cyberslots = {
          ...window.cyberslots,
          terminalCreate: vi.fn(() => new Promise<string>(() => undefined)),
          terminalResize: deniedResizeSpy,
          terminalInput: vi.fn(() => inputPending),
          onTerminalData: vi.fn(() => () => undefined),
        } as never;
        warnSpy.mockClear();
        const host4 = document.createElement('div');
        document.body.appendChild(host4);
        const root4 = createRoot(host4);
        roots.push(root4);
        await act(async () => {
          root4.render(<TerminalPanel sessionId={SID} termId="t-denied-no-loop" cwd="/repo" width={500} hidden={false} />);
        });
        await flushUi();
        expect(deniedResizeSpy).toHaveBeenCalledTimes(1);
        await act(async () => {
          resolveFontsDenied();
          await Promise.resolve();
        });
        await flushUi();
        expect(deniedResizeSpy).toHaveBeenCalledTimes(1);

        // 卸载后在途 terminalInput 拒绝不得再记 rlog.warn
        const inst4 = instances[instances.length - 1]!;
        await act(async () => {
          inst4.onDataCb?.('z');
          root4.unmount();
        });
        roots.pop();
        warnSpy.mockClear();
        await act(async () => {
          rejectAfterUnmount(new Error('closed after unmount'));
          await Promise.resolve();
        });
        await flushUi();
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        if (origFonts) Object.defineProperty(document, 'fonts', origFonts);
        else delete (document as unknown as { fonts?: unknown }).fonts;
      }
    } finally {
      delete proto._core;
    }
  });

  it('DEC Mode 2031 / DSR 996：主题热切实时发送 CSI ?997;1|2n，回放静默恢复状态，复位与卸载干净收口', async () => {
    const inputSpy = vi.fn(async () => undefined);
    window.cyberslots = {
      ...window.cyberslots,
      terminalCreate: vi.fn(async () => ''),
      terminalInput: inputSpy,
      terminalResize: vi.fn(async () => undefined),
      onTerminalData: vi.fn(() => () => undefined),
    } as never;

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<TerminalPanel sessionId={SID} termId="t-2031" cwd="/repo" width={500} hidden={false} />);
    });
    await flushUi();
    const inst = instances[0]!;

    // 1. 非 2031/996 序列透传返回 false
    expect(inst.emitCsi({ prefix: '?', intermediates: '$', final: 'p' }, [2026])).toBe(false);
    expect(inst.emitCsi({ prefix: '?', final: 'n' }, [6])).toBe(false);
    expect(inst.emitCsi({ prefix: '?', final: 'h' }, [2004])).toBe(false);
    expect(inputSpy).not.toHaveBeenCalled();

    // 2. DECRQM 2031 未开启回报 2$y；开启前切换主题不发任何字节
    expect(inst.emitCsi({ prefix: '?', intermediates: '$', final: 'p' }, [2031])).toBe(true);
    expect(inputSpy).toHaveBeenLastCalledWith('t-2031', '\x1b[?2031;2$y');
    inputSpy.mockClear();
    await act(async () => {
      document.documentElement.dataset.mode = 'dark';
      await Promise.resolve();
    });
    expect(inputSpy).not.toHaveBeenCalled();

    // 3. 切回 light，先窥探 OSC 11;?（返回 false 交 xterm），并验证 OSC 11;rgb:...;? 不误判、OSC 10;fg;? 可命中
    await act(async () => {
      document.documentElement.dataset.mode = 'light';
      await Promise.resolve();
    });
    expect(inst.emitOsc(11, '?')).toBe(false);
    await act(async () => {
      document.documentElement.dataset.mode = 'dark';
      await Promise.resolve();
    });
    // OSC 11;rgb:0000/0000/0000;? 实际是设背景 + 查光标，不得把 lastReportedScheme 覆盖为 dark
    expect(inst.emitOsc(11, 'rgb:0000/0000/0000;?')).toBe(false);
    expect(inst.emitCsi({ prefix: '?', final: 'h' }, [2031])).toBe(true);
    expect(inputSpy).toHaveBeenCalledTimes(1);
    expect(inputSpy).toHaveBeenLastCalledWith('t-2031', '\x1b[?997;1n');

    // 验证 OSC 10;rgb:...;? 堆叠背景查询同样可闭环竞态
    expect(inst.emitCsi({ prefix: '?', final: 'l' }, [2031])).toBe(true);
    expect(inst.emitOsc(10, 'rgb:ff/ff/ff;?')).toBe(false);
    await act(async () => {
      document.documentElement.dataset.mode = 'light';
      await Promise.resolve();
    });
    inputSpy.mockClear();
    expect(inst.emitCsi({ prefix: '?', final: 'h' }, [2031])).toBe(true);
    expect(inputSpy).toHaveBeenCalledTimes(1);
    expect(inputSpy).toHaveBeenLastCalledWith('t-2031', '\x1b[?997;2n');
    await act(async () => {
      document.documentElement.dataset.mode = 'dark';
      await Promise.resolve();
    });

    // 已开启时再查 DECRQM 2031 回报 1$y
    expect(inst.emitCsi({ prefix: '?', intermediates: '$', final: 'p' }, [2031])).toBe(true);
    expect(inputSpy).toHaveBeenLastCalledWith('t-2031', '\x1b[?2031;1$y');

    // 4. DSR 996n 回报当前配色
    expect(inst.emitCsi({ prefix: '?', final: 'n' }, [996])).toBe(true);
    expect(inputSpy).toHaveBeenLastCalledWith('t-2031', '\x1b[?997;1n');

    // 5. 主题 dark -> light 发 997;2n；light -> white 不重复发送；white -> dark 发 997;1n
    inputSpy.mockClear();
    await act(async () => {
      document.documentElement.dataset.mode = 'light';
      await Promise.resolve();
    });
    expect(inputSpy).toHaveBeenCalledTimes(1);
    expect(inputSpy).toHaveBeenLastCalledWith('t-2031', '\x1b[?997;2n');

    await act(async () => {
      document.documentElement.dataset.mode = 'white';
      await Promise.resolve();
    });
    expect(inputSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      document.documentElement.dataset.mode = 'dark';
      await Promise.resolve();
    });
    expect(inputSpy).toHaveBeenCalledTimes(2);
    expect(inputSpy).toHaveBeenLastCalledWith('t-2031', '\x1b[?997;1n');

    // 6. 2031l、子参数 2031:0、多参 1004;2031h 及 RIS/DECSTR 复位均按真实状态断言（无假绿）
    expect(inst.emitCsi({ prefix: '?', final: 'l' }, [2031])).toBe(true);
    inputSpy.mockClear();
    await act(async () => {
      document.documentElement.dataset.mode = 'light';
      await Promise.resolve();
    });
    expect(inputSpy).not.toHaveBeenCalled();

    // 子参数 CSI ? 2031:0 h 不应开启 mode2031
    expect(inst.emitCsi({ prefix: '?', final: 'h' }, [2031, [0]])).toBe(false);
    expect(inst.emitCsi({ prefix: '?', intermediates: '$', final: 'p' }, [2031])).toBe(true);
    expect(inputSpy).toHaveBeenLastCalledWith('t-2031', '\x1b[?2031;2$y');

    // 多参 CSI ? 1004;2031 h 返回 false 透传，且确实把 mode2031 置为 true
    expect(inst.emitCsi({ prefix: '?', final: 'h' }, [1004, 2031])).toBe(false);
    expect(inst.emitCsi({ prefix: '?', intermediates: '$', final: 'p' }, [2031])).toBe(true);
    expect(inputSpy).toHaveBeenLastCalledWith('t-2031', '\x1b[?2031;1$y');

    // RIS 复位后确实回到 2$y，切换主题不再发通知
    expect(inst.emitEsc('c')).toBe(false);
    expect(inst.emitCsi({ prefix: '?', intermediates: '$', final: 'p' }, [2031])).toBe(true);
    expect(inputSpy).toHaveBeenLastCalledWith('t-2031', '\x1b[?2031;2$y');
    inputSpy.mockClear();
    await act(async () => {
      document.documentElement.dataset.mode = 'dark';
      await Promise.resolve();
    });
    expect(inputSpy).not.toHaveBeenCalled();

    // DECSTR 复位前先确认 1$y，复位后确认 2$y 且切主题不发通知
    expect(inst.emitCsi({ prefix: '?', final: 'h' }, [2031])).toBe(true);
    expect(inst.emitCsi({ prefix: '?', intermediates: '$', final: 'p' }, [2031])).toBe(true);
    expect(inputSpy).toHaveBeenLastCalledWith('t-2031', '\x1b[?2031;1$y');
    expect(inst.emitCsi({ intermediates: '!', final: 'p' }, [])).toBe(false);
    expect(inst.emitCsi({ prefix: '?', intermediates: '$', final: 'p' }, [2031])).toBe(true);
    expect(inputSpy).toHaveBeenLastCalledWith('t-2031', '\x1b[?2031;2$y');
    inputSpy.mockClear();
    await act(async () => {
      document.documentElement.dataset.mode = 'light';
      await Promise.resolve();
    });
    expect(inputSpy).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
    roots.length = 0;
    expect(inst.parserDisposedCount).toBe(8);

    // 7. 异步回放：抑制纯 OSC 11;?、2031$p、996n 应答（链式 OSC 11;?;rgb:... 仍透传），
    //    回放期切主题在 finishReplay() 后立即补发 997;1n，且 pending 查询在回放结束后正常应答
    const inputSpy2 = vi.fn(async () => undefined);
    let emitDataCb2: ((p: { id: string; data: string }) => void) | null = null;
    let finishReplay!: () => void;
    const origWrite = instances[0]!.constructor.prototype.write;
    const replayWrites: string[] = [];
    instances[0]!.constructor.prototype.write = function (this: MockTerminalInstance, data: string, cb?: () => void) {
      if (data === 'replay-chunk') {
        finishReplay = () => cb?.();
        return;
      }
      replayWrites.push(data);
      cb?.();
    };
    try {
      window.cyberslots = {
        ...window.cyberslots,
        terminalCreate: vi.fn(async () => 'replay-chunk'),
        terminalInput: inputSpy2,
        terminalResize: vi.fn(async () => undefined),
        onTerminalData: vi.fn((cb: (p: { id: string; data: string }) => void) => {
          emitDataCb2 = cb;
          return () => undefined;
        }),
      } as never;
      const host2 = document.createElement('div');
      document.body.appendChild(host2);
      const root2 = createRoot(host2);
      roots.push(root2);
      await act(async () => {
        root2.render(<TerminalPanel sessionId={SID} termId="t-2031-replay" cwd="/repo" width={500} hidden={false} />);
      });
      await flushUi();
      const inst2 = instances[1]!;

      // 回放进行中：纯 OSC 11;?、2031$p 与 996n 被抑制，链式 OSC 11;?;rgb:... 仍透传，2031h 被记录
      expect(inst2.emitOsc(11, '?')).toBe(true);
      expect(inst2.emitOsc(11, '?;rgb:11/22/33')).toBe(false);
      expect(inst2.emitCsi({ prefix: '?', intermediates: '$', final: 'p' }, [2031])).toBe(true);
      expect(inst2.emitCsi({ prefix: '?', final: 'n' }, [996])).toBe(true);
      expect(inst2.emitCsi({ prefix: '?', final: 'h' }, [2031])).toBe(true);
      expect(inputSpy2).not.toHaveBeenCalled();

      // 回放期切 dark + 到达一条实时 pending 输出，回放结束后应先补发 997;1n 再冲刷 pending
      await act(async () => {
        document.documentElement.dataset.mode = 'dark';
        emitDataCb2?.({ id: 't-2031-replay', data: 'live-pending' });
        await Promise.resolve();
      });
      expect(inputSpy2).not.toHaveBeenCalled();
      expect(replayWrites).not.toContain('live-pending');

      await act(async () => {
        finishReplay();
        await Promise.resolve();
      });
      expect(inputSpy2).toHaveBeenCalledTimes(1);
      expect(inputSpy2).toHaveBeenLastCalledWith('t-2031-replay', '\x1b[?997;1n');
      expect(replayWrites).toContain('live-pending');

      // 回放结束后实时到达的 DECRQM 2031 正常应答 1$y
      expect(inst2.emitCsi({ prefix: '?', intermediates: '$', final: 'p' }, [2031])).toBe(true);
      expect(inputSpy2).toHaveBeenCalledTimes(2);
      expect(inputSpy2).toHaveBeenLastCalledWith('t-2031-replay', '\x1b[?2031;1$y');

      // 8. 卸载期间切回 light 再重挂载（模拟 >4MB replay 截尾为空）：靠 Tier A 记忆立即补发 997;2n
      await act(async () => {
        root2.unmount();
      });
      roots.pop();
      expect(inst2.parserDisposedCount).toBe(8);

      await act(async () => {
        document.documentElement.dataset.mode = 'light';
        await Promise.resolve();
      });
      const inputSpy3 = vi.fn(async () => undefined);
      window.cyberslots = {
        ...window.cyberslots,
        terminalCreate: vi.fn(async () => ''),
        terminalInput: inputSpy3,
        terminalResize: vi.fn(async () => undefined),
        onTerminalData: vi.fn(() => () => undefined),
      } as never;
      const host3 = document.createElement('div');
      document.body.appendChild(host3);
      const root3 = createRoot(host3);
      roots.push(root3);
      await act(async () => {
        root3.render(<TerminalPanel sessionId={SID} termId="t-2031-replay" cwd="/repo" width={500} hidden={false} />);
      });
      await flushUi();
      expect(inputSpy3).toHaveBeenCalledTimes(1);
      expect(inputSpy3).toHaveBeenLastCalledWith('t-2031-replay', '\x1b[?997;2n');
    } finally {
      instances[0]!.constructor.prototype.write = origWrite;
    }
  });
});
