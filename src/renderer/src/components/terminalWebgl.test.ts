// @vitest-environment jsdom
import type { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const warnMock = vi.hoisted(() => vi.fn());
const addonBehavior = vi.hoisted(() => ({
  events: [] as string[],
  instances: [] as FakeWebglAddon[],
  throwOnActivate: null as Error | null,
  insertHalfCanvasOnThrow: false,
  contextLost: false,
  setTimeoutHandle: null as ReturnType<typeof setTimeout> | null,
}));

interface FakeWebglAddon {
  _renderer?: {
    handleBlur: ReturnType<typeof vi.fn>;
    _contextRestorationTimeout?: ReturnType<typeof setTimeout>;
  };
  onContextLoss: (cb: () => void) => { dispose: () => void };
  fireContextLoss: () => void;
  dispose: ReturnType<typeof vi.fn>;
  lossDisposed: boolean;
  activate: () => void;
}

vi.mock('../log/logger', () => ({
  rlog: { debug: vi.fn(), info: vi.fn(), warn: warnMock, error: vi.fn() },
}));

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class MockWebglAddon implements FakeWebglAddon {
    private lossCb: (() => void) | null = null;
    lossDisposed = false;
    _renderer = {
      handleBlur: vi.fn(() => addonBehavior.events.push('renderer.handleBlur')),
      _contextRestorationTimeout: undefined as ReturnType<typeof setTimeout> | undefined,
    };
    dispose = vi.fn(() => {
      addonBehavior.events.push('addon.dispose');
    });
    constructor() {
      addonBehavior.instances.push(this);
    }
    activate(): void {
      if (addonBehavior.setTimeoutHandle) {
        this._renderer!._contextRestorationTimeout = addonBehavior.setTimeoutHandle;
      }
      if (addonBehavior.throwOnActivate) {
        throw addonBehavior.throwOnActivate;
      }
    }
    onContextLoss(cb: () => void): { dispose: () => void } {
      this.lossCb = cb;
      return {
        dispose: () => {
          this.lossDisposed = true;
          this.lossCb = null;
          addonBehavior.events.push('lossDisp.dispose');
        },
      };
    }
    fireContextLoss(): void {
      this.lossCb?.();
    }
  },
}));

import {
  MAX_ACTIVE_WEBGL_TERMINALS,
  MAX_CONTEXT_LOSS_RETRIES,
  MAX_TRANSIENT_CONTEXT_FAILURES,
  createTerminalWebglController,
  resetTerminalWebglStateForTest,
} from './terminalWebgl';

interface FakeGlState {
  loseContext: ReturnType<typeof vi.fn>;
  isContextLost: ReturnType<typeof vi.fn>;
}

function makeFakeGl(opts?: { lost?: boolean }): FakeGlState {
  return {
    loseContext: vi.fn(() => addonBehavior.events.push('gl.loseContext')),
    isContextLost: vi.fn(() => opts?.lost ?? addonBehavior.contextLost),
  };
}

function makeTerm(): {
  term: Terminal;
  gl: FakeGlState;
  glCanvas: HTMLCanvasElement;
  measure: ReturnType<typeof vi.fn>;
  loadAddon: ReturnType<typeof vi.fn>;
} {
  const el = document.createElement('div');
  el.className = 'xterm';
  const screen = document.createElement('div');
  screen.className = 'xterm-screen';
  el.appendChild(screen);

  const gl = makeFakeGl();
  const glCanvas = document.createElement('canvas');
  glCanvas.width = 400;
  glCanvas.height = 200;

  const measure = vi.fn();
  const loadAddon = vi.fn((addon: FakeWebglAddon) => {
    screen.appendChild(glCanvas);
    if (addonBehavior.insertHalfCanvasOnThrow) {
      const linkCanvas = document.createElement('canvas');
      linkCanvas.className = 'xterm-link-layer';
      screen.appendChild(linkCanvas);
    }
    addon.activate();
  });

  const term = {
    element: el,
    loadAddon,
    _core: { _charSizeService: { measure } },
  } as unknown as Terminal;

  return { term, gl, glCanvas, measure, loadAddon };
}

let probeGl: FakeGlState | null = null;
let canvasGlMap = new WeakMap<HTMLCanvasElement, FakeGlState>();

beforeEach(() => {
  resetTerminalWebglStateForTest();
  warnMock.mockClear();
  addonBehavior.events = [];
  addonBehavior.instances = [];
  addonBehavior.throwOnActivate = null;
  addonBehavior.insertHalfCanvasOnThrow = false;
  addonBehavior.contextLost = false;
  addonBehavior.setTimeoutHandle = null;
  canvasGlMap = new WeakMap();
  probeGl = makeFakeGl();

  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    type: string,
  ) {
    if (type !== 'webgl2') return null;
    return (canvasGlMap.get(this) ?? probeGl) as unknown as WebGL2RenderingContext | null;
  });
  Object.defineProperty(probeGl, 'getExtension', {
    configurable: true,
    value: () => ({ loseContext: probeGl!.loseContext }),
  });
});

afterEach(() => {
  resetTerminalWebglStateForTest();
  vi.restoreAllMocks();
});

function bindGlToCanvas(canvas: HTMLCanvasElement, gl: FakeGlState): void {
  Object.defineProperty(gl, 'getExtension', {
    configurable: true,
    value: () => ({ loseContext: gl.loseContext }),
  });
  canvasGlMap.set(canvas, gl);
}

describe('terminalWebgl', () => {
  it('WebGL2 预探测失败时绝不构造 WebglAddon，仅首次记 3 参 warn 并熔断', () => {
    probeGl = null;
    const t1 = makeTerm();
    const t2 = makeTerm();
    const c1 = createTerminalWebglController({
      termId: 't1',
      term: t1.term,
      isHidden: () => false,
      onAfterRendererSwitch: vi.fn(),
    });
    const c2 = createTerminalWebglController({
      termId: 't2',
      term: t2.term,
      isHidden: () => false,
      onAfterRendererSwitch: vi.fn(),
    });

    expect(c1.attachIfVisible()).toBe(false);
    expect(c2.attachIfVisible()).toBe(false);
    expect(addonBehavior.instances).toHaveLength(0);
    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock).toHaveBeenCalledWith('terminal', 'webgl2 unavailable, using dom renderer', {
      termId: 't1',
    });
  });

  it('预探测返回的上下文已处于 lost 状态或纹理上限为 0 时熔断且回收正常上下文', () => {
    const lostProbe = makeFakeGl({ lost: true });
    Object.defineProperty(lostProbe, 'getExtension', {
      configurable: true,
      value: () => ({ loseContext: lostProbe.loseContext }),
    });
    probeGl = lostProbe;

    const t = makeTerm();
    const ctrl = createTerminalWebglController({
      termId: 't-lost',
      term: t.term,
      isHidden: () => false,
      onAfterRendererSwitch: vi.fn(),
    });

    expect(ctrl.attachIfVisible()).toBe(false);
    expect(addonBehavior.instances).toHaveLength(0);
    expect(lostProbe.loseContext).not.toHaveBeenCalled();

    resetTerminalWebglStateForTest();
    const zeroLimitProbe = makeFakeGl();
    Object.defineProperty(zeroLimitProbe, 'MAX_TEXTURE_IMAGE_UNITS', { value: 0x8872 });
    Object.defineProperty(zeroLimitProbe, 'MAX_TEXTURE_SIZE', { value: 0x0d33 });
    Object.defineProperty(zeroLimitProbe, 'getParameter', { value: () => 0 });
    Object.defineProperty(zeroLimitProbe, 'getExtension', {
      configurable: true,
      value: () => ({ loseContext: zeroLimitProbe.loseContext }),
    });
    probeGl = zeroLimitProbe;
    expect(ctrl.attachIfVisible()).toBe(false);
    expect(addonBehavior.instances).toHaveLength(0);
    expect(zeroLimitProbe.loseContext).toHaveBeenCalledTimes(1);
  });

  it('3 步销毁止血严格按 handleBlur + 清 timeout → addon.dispose → gl.loseContext 顺序执行并归零 canvas', () => {
    const timer = setTimeout(() => undefined, 3000);
    try {
      addonBehavior.setTimeoutHandle = timer;
      const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
      const t = makeTerm();
      bindGlToCanvas(t.glCanvas, t.gl);

      const onResize = vi.fn();
      const ctrl = createTerminalWebglController({
        termId: 't-order',
        term: t.term,
        isHidden: () => false,
        onAfterRendererSwitch: onResize,
      });

      expect(ctrl.attachIfVisible()).toBe(true);
      expect(t.measure).toHaveBeenCalledTimes(1);
      expect(onResize).toHaveBeenCalledTimes(1);
      addonBehavior.events = [];

      ctrl.dispose();
      expect(addonBehavior.events).toEqual([
        'lossDisp.dispose',
        'renderer.handleBlur',
        'addon.dispose',
        'gl.loseContext',
      ]);
      expect(clearSpy).toHaveBeenCalledWith(timer);
      expect(t.glCanvas.width).toBe(0);
      expect(t.glCanvas.height).toBe(0);
      expect(onResize).toHaveBeenCalledTimes(1);
    } finally {
      clearTimeout(timer);
    }
  });

  it('isContextLost() 为 true 时 Step 3 跳过 loseContext，仍归零 canvas', () => {
    const t = makeTerm();
    t.gl.isContextLost.mockReturnValue(true);
    bindGlToCanvas(t.glCanvas, t.gl);

    const ctrl = createTerminalWebglController({
      termId: 't-already-lost',
      term: t.term,
      isHidden: () => false,
      onAfterRendererSwitch: vi.fn(),
    });

    expect(ctrl.attachIfVisible()).toBe(true);
    ctrl.dispose();
    expect(t.gl.loseContext).not.toHaveBeenCalled();
    expect(t.glCanvas.width).toBe(0);
    expect(t.glCanvas.height).toBe(0);
  });

  it('超 6 槽上限时驱逐最早的 hidden 实例（不发 resize 回调、不计 contextLossCount），切回可重挂', () => {
    const total = MAX_ACTIVE_WEBGL_TERMINALS + 1;
    const items = Array.from({ length: total }, (_, i) => {
      const hidden = { value: false };
      const t = makeTerm();
      bindGlToCanvas(t.glCanvas, t.gl);
      const onResize = vi.fn();
      const ctrl = createTerminalWebglController({
        termId: `t-${i}`,
        term: t.term,
        isHidden: () => hidden.value,
        onAfterRendererSwitch: onResize,
      });
      return { hidden, t, onResize, ctrl };
    });

    // 全部先挂满 6 个；第 0 个隐藏后，第 1 个刷新为 MRU
    for (let i = 0; i < MAX_ACTIVE_WEBGL_TERMINALS; i += 1) {
      expect(items[i]!.ctrl.attachIfVisible()).toBe(true);
    }
    items[0]!.hidden.value = true;
    items[1]!.hidden.value = true;
    expect(items[2]!.ctrl.attachIfVisible()).toBe(true);

    // 挂载第 7 个应驱逐最早隐藏的 items[0]
    expect(items[MAX_ACTIVE_WEBGL_TERMINALS]!.ctrl.attachIfVisible()).toBe(true);
    expect(addonBehavior.instances[0]!.dispose).toHaveBeenCalledTimes(1);
    expect(items[0]!.onResize).toHaveBeenCalledTimes(1);

    // 全部仍可见时第 7 个新挂防御性返回 false
    items[0]!.hidden.value = false;
    items[1]!.hidden.value = false;
    const extra = makeTerm();
    bindGlToCanvas(extra.glCanvas, extra.gl);
    const extraCtrl = createTerminalWebglController({
      termId: 'extra',
      term: extra.term,
      isHidden: () => false,
      onAfterRendererSwitch: vi.fn(),
    });
    expect(extraCtrl.attachIfVisible()).toBe(false);

    // 隐藏 items[2] 后 items[0] 切回可无缝重挂
    items[2]!.hidden.value = true;
    expect(items[0]!.ctrl.attachIfVisible()).toBe(true);
    expect(items[0]!.onResize).toHaveBeenCalledTimes(2);
    expect(warnMock).not.toHaveBeenCalled();

    for (const item of items) item.ctrl.dispose();
  });

  it('onContextLoss 具备身份守卫、记录 3 参 warn，且严格限制最多重试 2 次', () => {
    const t = makeTerm();
    bindGlToCanvas(t.glCanvas, t.gl);
    const onResize = vi.fn();
    const ctrl = createTerminalWebglController({
      termId: 't-loss',
      term: t.term,
      isHidden: () => false,
      onAfterRendererSwitch: onResize,
    });

    // 初次挂载 + MAX_CONTEXT_LOSS_RETRIES 次重试
    for (let i = 0; i <= MAX_CONTEXT_LOSS_RETRIES; i += 1) {
      expect(ctrl.attachIfVisible()).toBe(true);
      const current = addonBehavior.instances.at(-1)!;
      current.fireContextLoss();
      // 同一实例重复触发不得二次计数
      current.fireContextLoss();
      expect(warnMock).toHaveBeenCalledTimes(i + 1);
      expect(warnMock).toHaveBeenLastCalledWith('terminal', 'webgl context lost, falling back to dom', {
        termId: 't-loss',
        contextLossCount: i + 1,
      });
    }

    // 超过重试上限后不再挂载；每次挂载 + 每次 lost 恢复均各触发 1 次 onResize
    expect(onResize).toHaveBeenCalledTimes((MAX_CONTEXT_LOSS_RETRIES + 1) * 2);
    expect(ctrl.attachIfVisible()).toBe(false);
    expect(addonBehavior.instances).toHaveLength(MAX_CONTEXT_LOSS_RETRIES + 1);
  });

  it('隐藏态 onContextLoss 跳过 onResize 回调；onAfterRendererSwitch 抛错不回滚或误熔断已挂载实例', () => {
    const hidden = { value: false };
    const t1 = makeTerm();
    bindGlToCanvas(t1.glCanvas, t1.gl);
    const onResize1 = vi.fn();
    const ctrl1 = createTerminalWebglController({
      termId: 't-hidden-loss',
      term: t1.term,
      isHidden: () => hidden.value,
      onAfterRendererSwitch: onResize1,
    });
    expect(ctrl1.attachIfVisible()).toBe(true);
    expect(onResize1).toHaveBeenCalledTimes(1);
    hidden.value = true;
    addonBehavior.instances[0]!.fireContextLoss();
    expect(onResize1).toHaveBeenCalledTimes(1);

    const t2 = makeTerm();
    bindGlToCanvas(t2.glCanvas, t2.gl);
    const boom = new Error('resize boom');
    const onResize2 = vi.fn(() => {
      throw boom;
    });
    const ctrl2 = createTerminalWebglController({
      termId: 't-cb-throw',
      term: t2.term,
      isHidden: () => false,
      onAfterRendererSwitch: onResize2,
    });
    expect(() => ctrl2.attachIfVisible()).toThrow(boom);
    expect(addonBehavior.instances[1]!.dispose).not.toHaveBeenCalled();
    expect(warnMock).toHaveBeenCalledTimes(1);

    // 确认未误熔断全局 WebGL2
    const t3 = makeTerm();
    bindGlToCanvas(t3.glCanvas, t3.gl);
    const ctrl3 = createTerminalWebglController({
      termId: 't-after-cb-throw',
      term: t3.term,
      isHidden: () => false,
      onAfterRendererSwitch: vi.fn(),
    });
    expect(ctrl3.attachIfVisible()).toBe(true);
    ctrl2.dispose();
    ctrl3.dispose();
  });

  it('瞬态 WebGL2 上下文获取失败允许有界重试，成功归零，连续达上限后熔断', () => {
    addonBehavior.throwOnActivate = new Error('WebGL2 not supported null');
    const t1 = makeTerm();
    bindGlToCanvas(t1.glCanvas, t1.gl);
    const c1 = createTerminalWebglController({
      termId: 't-transient',
      term: t1.term,
      isHidden: () => false,
      onAfterRendererSwitch: vi.fn(),
    });
    expect(c1.attachIfVisible()).toBe(false);
    expect(warnMock).toHaveBeenLastCalledWith('terminal', 'webgl renderer unavailable, falling back to dom', {
      termId: 't-transient',
      error: 'WebGL2 not supported null',
      transient: true,
    });

    // 成功后连续瞬态计数清零
    addonBehavior.throwOnActivate = null;
    expect(c1.attachIfVisible()).toBe(true);
    c1.dispose();

    // 连续瞬态失败达到上限后熔断，不再尝试构造
    addonBehavior.throwOnActivate = new Error('WebGL2 not supported null');
    const countBefore = addonBehavior.instances.length;
    for (let i = 0; i < MAX_TRANSIENT_CONTEXT_FAILURES; i += 1) {
      const t = makeTerm();
      bindGlToCanvas(t.glCanvas, t.gl);
      const ctrl = createTerminalWebglController({
        termId: `t-tr-${i}`,
        term: t.term,
        isHidden: () => false,
        onAfterRendererSwitch: vi.fn(),
      });
      expect(ctrl.attachIfVisible()).toBe(false);
    }
    expect(warnMock).toHaveBeenLastCalledWith('terminal', 'webgl renderer unavailable, falling back to dom', {
      termId: `t-tr-${MAX_TRANSIENT_CONTEXT_FAILURES - 1}`,
      error: 'WebGL2 not supported null',
      transient: true,
      fused: true,
    });
    addonBehavior.throwOnActivate = null;
    const tAfter = makeTerm();
    bindGlToCanvas(tAfter.glCanvas, tAfter.gl);
    const cAfter = createTerminalWebglController({
      termId: 't-after-fused',
      term: tAfter.term,
      isHidden: () => false,
      onAfterRendererSwitch: vi.fn(),
    });
    expect(cAfter.attachIfVisible()).toBe(false);
    expect(addonBehavior.instances).toHaveLength(countBefore + MAX_TRANSIENT_CONTEXT_FAILURES);
  });

  it('loadAddon 抛错时清理半成品 canvas、模块熔断并记 3 参 warn（含 error 字符串）', () => {
    addonBehavior.throwOnActivate = new Error('shader compile failed');
    addonBehavior.insertHalfCanvasOnThrow = true;
    const t = makeTerm();
    bindGlToCanvas(t.glCanvas, t.gl);
    const onResize = vi.fn();
    const ctrl = createTerminalWebglController({
      termId: 't-shader',
      term: t.term,
      isHidden: () => false,
      onAfterRendererSwitch: onResize,
    });

    expect(ctrl.attachIfVisible()).toBe(false);
    expect(t.term.element?.querySelectorAll('.xterm-screen > canvas')).toHaveLength(0);
    expect(addonBehavior.instances[0]!.dispose).toHaveBeenCalledTimes(1);
    expect(onResize).not.toHaveBeenCalled();
    expect(warnMock).toHaveBeenCalledWith('terminal', 'webgl renderer unavailable, falling back to dom', {
      termId: 't-shader',
      error: 'shader compile failed',
      fused: true,
    });

    // 已熔断，后续不再尝试构造
    addonBehavior.throwOnActivate = null;
    expect(ctrl.attachIfVisible()).toBe(false);
    expect(addonBehavior.instances).toHaveLength(1);
  });
});
