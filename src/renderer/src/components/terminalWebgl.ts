/**
 * terminalWebgl — 桌面端内置终端 WebGL2 渲染器懒加载保活与安全生命周期管理。
 *
 * 针对 @xterm/addon-webgl@0.18.0（唯一适配 xterm@5.5.0）的两项已核实上游缺陷做主动止血：
 *  1. WebglRenderer.ts:32,139-145 漏注册 _cursorBlinkStateManager（非 blur 销毁时
 *     600ms setInterval 永不停止且强引用整棵渲染树阻断 GC），且 dispose() 从不调用
 *     WEBGL_lose_context.loseContext()（脱离 DOM 的 canvas 持续占 Chromium WebGL 槽位）。
 *     → 采用「首次可见懒加载保活 + 6 槽 LRU + 3 步安全销毁止血序列」。
 *  2. WebglRenderer.ts:78-136 在 getContext('webgl2') 与 _initializeWebGLState() 抛错前
 *     已挂载孤儿 LinkRenderLayer 并注册监听/定时器，此时 addon._renderer 仍为 undefined
 *     导致 addon.dispose() 无法回收。
 *     → 在 new WebglAddon() 前执行离屏 WebGL2 预探测并校验纹理能力上限，尽早拦截确定性
 *       不支持环境（瞬态槽位耗尽或着色器编译失败仍受限于上游 0.18.0 构造路径）。
 */

import type { Terminal } from '@xterm/xterm';
import { WebglAddon } from '@xterm/addon-webgl';

import { rlog } from '../log/logger';

/** 桌面端同时保活的 WebGL2 终端实例上限（避免触顶 Chromium 8–16 槽位限制）。 */
export const MAX_ACTIVE_WEBGL_TERMINALS = 6;

/** 单实例 context lost 后允许的最大重试次数（不含首次挂载）。 */
export const MAX_CONTEXT_LOSS_RETRIES = 2;

/** 连续瞬态 WebGL2 上下文获取失败上限，达到后熔断避免反复泄漏构造期资源。 */
export const MAX_TRANSIENT_CONTEXT_FAILURES = 3;

interface ActiveWebglEntry {
  isHidden: () => boolean;
  evict: () => void;
}

interface InternalWebglRenderer {
  handleBlur?: () => void;
  _contextRestorationTimeout?: ReturnType<typeof setTimeout>;
}

interface InternalWebglAddon {
  _renderer?: InternalWebglRenderer;
}

interface InternalTerminalCore {
  _charSizeService?: { measure?: () => void };
}

/** 模块级 WebGL2 能力探测缓存、瞬态失败计数与一次性日志去重。 */
let webgl2Supported: boolean | null = null;
let loggedUnavailable = false;
let consecutiveTransientFailures = 0;

/** 模块级活跃 WebGL 实例 LRU 表（Set 插入序：头部最旧，尾部 MRU）。 */
const activeEntries = new Set<ActiveWebglEntry>();

export interface TerminalWebglController {
  /** 在终端可见时挂载 WebGL（已挂载则仅刷新 LRU 顺位）；返回本次是否成功附着或已附着。 */
  attachIfVisible: () => boolean;
  /** 主动释放当前 WebGL 实例并回退 DOM（卸载时调用，不触发 resize 回调）。 */
  dispose: () => void;
}

/** 仅供单测重置模块级探测缓存、日志标记与活跃 LRU 表。 */
export function resetTerminalWebglStateForTest(): void {
  webgl2Supported = null;
  loggedUnavailable = false;
  consecutiveTransientFailures = 0;
  activeEntries.clear();
}

/** 轻量离屏 WebGL2 能力预探测：失败即模块级熔断，绝不构造 WebglAddon。 */
export function probeWebgl2Support(termId?: string): boolean {
  if (webgl2Supported !== null) return webgl2Supported;
  let canvas: HTMLCanvasElement | null = null;
  let gl: WebGL2RenderingContext | null = null;
  try {
    canvas = document.createElement('canvas');
    gl = canvas.getContext('webgl2', { antialias: false, depth: false });
  } catch {
    gl = null;
  }

  let usable = false;
  let lost = false;
  if (gl) {
    try {
      lost = gl.isContextLost?.() === true;
      usable = !lost;
      if (usable && typeof gl.getParameter === 'function') {
        try {
          const maxUnits = Number(gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS));
          const maxSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE));
          if (!(maxUnits > 0 && maxSize > 0)) usable = false;
        } catch {
          usable = false;
        }
      }
    } catch {
      lost = true;
      usable = false;
    }
  }

  if (!gl || !usable) {
    webgl2Supported = false;
    if (!loggedUnavailable) {
      loggedUnavailable = true;
      rlog.warn('terminal', 'webgl2 unavailable, using dom renderer', {
        ...(termId ? { termId } : {}),
      });
    }
    if (gl && !lost) {
      try {
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {
        /* ignore */
      }
    }
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    return false;
  }

  try {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    /* ignore */
  }
  if (canvas) {
    canvas.width = 0;
    canvas.height = 0;
  }
  webgl2Supported = true;
  return true;
}

/** 3 步安全销毁止血序列，避免 @xterm/addon-webgl@0.18.0 定时器与 GL 上下文泄漏。 */
function disposeWebglRenderer(
  term: Terminal,
  addon: WebglAddon,
  lossDisp: { dispose: () => void } | null,
): void {
  try {
    lossDisp?.dispose();
  } catch {
    /* ignore */
  }

  // Step 1a：构造成功后优先暂停 addon._renderer 的闪烁定时器并清理休眠恢复 3s timer
  // （避免误调仍存活 DomRenderer.handleBlur() 摘掉 .xterm-focus）。
  // 注：若 WebglRenderer 在构造函数内（如 _initializeWebGLState）中途抛错，此时
  // addon._renderer 仍为 undefined，上游 0.18.0 不会暴露内部定时器与 LinkRenderLayer。
  const renderer = (addon as unknown as InternalWebglAddon)._renderer;
  try {
    renderer?.handleBlur?.();
  } catch {
    /* ignore */
  }
  if (renderer && renderer._contextRestorationTimeout !== undefined) {
    clearTimeout(renderer._contextRestorationTimeout);
    renderer._contextRestorationTimeout = undefined;
  }

  // Step 1b：按 HTML Canvas 规范取回已有 WebGL2 上下文（不会新建）。
  let glCanvas: HTMLCanvasElement | null = null;
  let gl: WebGL2RenderingContext | null = null;
  try {
    glCanvas = term.element?.querySelector<HTMLCanvasElement>('.xterm-screen > canvas:not(.xterm-link-layer)') ?? null;
    gl = glCanvas?.getContext('webgl2') ?? null;
  } catch {
    gl = null;
  }

  // Step 2：标准释放（摘除 webglcontextlost 监听、删 GL 资源、移除 canvas、切回 DOM）。
  try {
    addon.dispose();
  } catch {
    /* ignore */
  }

  // Step 3：严格在 addon.dispose() 之后主动 loseContext 归还槽位，并将 canvas 尺寸归零。
  // 注：若属构造中途抛错路径（监听未摘除），loseContext 仍优先归还 GL 槽位（仅触发一次 3s 定时器）。
  if (gl) {
    let lost = true;
    try {
      lost = gl.isContextLost?.() === true;
    } catch {
      lost = true;
    }
    if (!lost) {
      try {
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {
        /* ignore */
      }
    }
  }
  if (glCanvas) {
    glCanvas.width = 0;
    glCanvas.height = 0;
  }
}

/** 为单个桌面终端创建 WebGL 懒加载保活控制器。 */
export function createTerminalWebglController(opts: {
  termId: string;
  term: Terminal;
  isHidden: () => boolean;
  onAfterRendererSwitch: () => void;
}): TerminalWebglController {
  const { termId, term, isHidden, onAfterRendererSwitch } = opts;

  let addon: WebglAddon | null = null;
  let lossDisp: { dispose: () => void } | null = null;
  let disposed = false;
  let contextLossCount = 0;

  const release = (releaseOpts: { notifyResize: boolean }): void => {
    activeEntries.delete(lruEntry);
    const currentAddon = addon;
    const currentLossDisp = lossDisp;
    addon = null;
    lossDisp = null;
    if (currentAddon) {
      disposeWebglRenderer(term, currentAddon, currentLossDisp);
    } else if (currentLossDisp) {
      try {
        currentLossDisp.dispose();
      } catch {
        /* ignore */
      }
    }
    if (releaseOpts.notifyResize && currentAddon) {
      onAfterRendererSwitch();
    }
  };

  const lruEntry: ActiveWebglEntry = {
    isHidden,
    // LRU 驱逐针对隐藏态旧 tab：跳过无意义的 0x0 terminalResize IPC，且不记 contextLossCount。
    evict: () => release({ notifyResize: false }),
  };

  const evictOldestHiddenIfNeeded = (): boolean => {
    if (activeEntries.size < MAX_ACTIVE_WEBGL_TERMINALS) return true;
    for (const candidate of activeEntries) {
      if (candidate !== lruEntry && candidate.isHidden()) {
        candidate.evict();
        return true;
      }
    }
    return false;
  };

  const attachIfVisible = (): boolean => {
    if (disposed || isHidden()) return false;

    if (addon) {
      activeEntries.delete(lruEntry);
      activeEntries.add(lruEntry);
      return true;
    }

    if (contextLossCount > MAX_CONTEXT_LOSS_RETRIES) return false;
    if (!probeWebgl2Support(termId)) return false;
    if (!evictOldestHiddenIfNeeded()) return false;

    // 兜底非 OffscreenCanvas 路径在首次 hidden -> visible 时拿到有效字符尺寸。
    try {
      (term as unknown as { _core?: InternalTerminalCore })._core?._charSizeService?.measure?.();
    } catch {
      /* ignore */
    }

    let nextAddon: WebglAddon | null = null;
    let nextLossDisp: { dispose: () => void } | null = null;
    try {
      nextAddon = new WebglAddon();
      term.loadAddon(nextAddon);
      const boundAddon = nextAddon;
      nextLossDisp = boundAddon.onContextLoss(() => {
        if (disposed || addon !== boundAddon) return;
        contextLossCount += 1;
        rlog.warn('terminal', 'webgl context lost, falling back to dom', {
          termId,
          contextLossCount,
        });
        release({ notifyResize: !isHidden() });
      });
      addon = boundAddon;
      lossDisp = nextLossDisp;
      consecutiveTransientFailures = 0;
      activeEntries.add(lruEntry);
    } catch (err) {
      activeEntries.delete(lruEntry);
      addon = null;
      lossDisp = null;
      if (nextAddon) {
        disposeWebglRenderer(term, nextAddon, nextLossDisp);
      } else if (nextLossDisp) {
        try {
          nextLossDisp.dispose();
        } catch {
          /* ignore */
        }
      }
      // 清理着色器编译失败时可能残留在 DomRenderer .xterm-screen 中的半成品 canvas。
      try {
        const leftovers = term.element?.querySelectorAll('.xterm-screen > canvas');
        leftovers?.forEach((node) => node.remove());
      } catch {
        /* ignore */
      }
      // 仅对确定性渲染器错误立即熔断；瞬态 WebGL2 上下文获取失败允许有界重试后熔断。
      const message = err instanceof Error ? err.message : String(err);
      const transientContextFailure = /^WebGL2 not supported\b/i.test(message);
      let fused = false;
      if (transientContextFailure) {
        consecutiveTransientFailures += 1;
        if (consecutiveTransientFailures >= MAX_TRANSIENT_CONTEXT_FAILURES) {
          webgl2Supported = false;
          fused = true;
        }
      } else {
        webgl2Supported = false;
        fused = true;
      }
      rlog.warn('terminal', 'webgl renderer unavailable, falling back to dom', {
        termId,
        error: message,
        ...(transientContextFailure ? { transient: true } : {}),
        ...(fused ? { fused: true } : {}),
      });
      return false;
    }

    // 回调移出 WebGL try/catch：防止宿主回调异常误回滚/误熔断已成功附着的渲染器。
    onAfterRendererSwitch();
    return true;
  };

  const dispose = (): void => {
    disposed = true;
    release({ notifyResize: false });
  };

  return { attachIfVisible, dispose };
}
