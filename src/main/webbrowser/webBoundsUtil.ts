/**
 * webBoundsUtil — 主窗停靠 WebContentsView 矩形校验与主窗生命周期事件绑定（契约 877）。
 */

import type { BrowserWindow, WebContentsView } from 'electron';

import { cssPxToDip } from '../windowPlacement';
import { ensureChildViewAttached, popInViews, type PopInTabLike } from './webViewMount';

const MAX_INT32 = 0x7fffffff;

/** 判断宿主 BrowserWindow 是否存在且尚未销毁。 */
export function hasLiveWindow(win: BrowserWindow | null | undefined): win is BrowserWindow {
  return Boolean(win && !win.isDestroyed());
}

/**
 * 校验渲染层上报的 CSS 矩形并按当前缩放换算为有效 DIP 矩形；
 * 任一输入/输出分量非有限/安全整数、超 int32 上界、CSS 或 DIP 宽高 <= 0、
 * 或 CSS/DIP 坐标落出 contentView 左/上界（< 0）一律返回 null（按隐藏处理），同时将 -0 归一为 0。
 */
export function resolveValidDockDipRect(
  rect: Electron.Rectangle | null,
  zoom: number,
): Electron.Rectangle | null {
  if (!rect) return null;
  if (
    typeof rect.x !== 'number' ||
    typeof rect.y !== 'number' ||
    typeof rect.width !== 'number' ||
    typeof rect.height !== 'number' ||
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height)
  ) {
    return null;
  }
  if (rect.width <= 0 || rect.height <= 0 || rect.x < 0 || rect.y < 0) return null;
  const dip = cssPxToDip(rect, zoom);
  if (
    !Number.isSafeInteger(dip.x) ||
    !Number.isSafeInteger(dip.y) ||
    !Number.isSafeInteger(dip.width) ||
    !Number.isSafeInteger(dip.height)
  ) {
    return null;
  }
  if (
    dip.width <= 0 ||
    dip.height <= 0 ||
    dip.x < 0 ||
    dip.y < 0 ||
    dip.x > MAX_INT32 ||
    dip.y > MAX_INT32 ||
    dip.width > MAX_INT32 ||
    dip.height > MAX_INT32
  ) {
    return null;
  }
  return {
    x: dip.x || 0,
    y: dip.y || 0,
    width: dip.width,
    height: dip.height,
  };
}

/** 仅在主窗存活时校验并换算停靠 DIP 矩形；主窗已销毁一律返回 null 触发安全隐藏。 */
export function resolveLiveDockDipRect(
  win: BrowserWindow | null | undefined,
  rect: Electron.Rectangle | null,
  zoom: number,
): Electron.Rectangle | null {
  if (!hasLiveWindow(win)) return null;
  return resolveValidDockDipRect(rect, zoom);
}

interface EmitterLike {
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

function offSafe(emitter: EmitterLike | undefined, event: string, fn: (...args: unknown[]) => void): void {
  if (!emitter) return;
  try {
    if (typeof emitter.off === 'function') emitter.off(event, fn);
    else if (typeof emitter.removeListener === 'function') emitter.removeListener(event, fn);
  } catch {
    /* webContents / window already destroyed */
  }
}

/**
 * 绑定主窗渲染进程复位事件与可见性同步事件，并返回幂等解绑函数（供 attach 换窗与 dispose 调用）。
 *
 * 刻意监听 `did-navigate` 而非 `did-start-navigation`：`did-start-navigation` 早于
 * `will-navigate` 触发，点击被主进程拦截转交系统浏览器的外链或未提交即中止的导航也会触发，
 * 导致文档未重载却永久隐藏停靠视图；`did-navigate` 仅在主帧跨文档导航真正提交替换旧文档时触发
 * （早于 `dom-ready` 且天然排除 `#hash` / `pushState` / 子帧 iframe）。
 */
export function bindMainWindowLifecycle(
  win: BrowserWindow,
  handlers: { onReset: () => void; onVisibilityChange: () => void },
): () => void {
  const { onReset, onVisibilityChange } = handlers;
  const wc = win.webContents as unknown as EmitterLike | undefined;
  const winEmitter = win as unknown as EmitterLike;
  const wcEvents = ['dom-ready', 'render-process-gone', 'did-navigate'] as const;
  const winResetEvents = ['closed'] as const;
  const winVisibilityEvents = ['minimize', 'restore', 'hide', 'show'] as const;

  if (wc && typeof wc.on === 'function') {
    for (const ev of wcEvents) wc.on(ev, onReset);
  }
  if (typeof winEmitter.on === 'function') {
    for (const ev of winResetEvents) winEmitter.on(ev, onReset);
    for (const ev of winVisibilityEvents) winEmitter.on(ev, onVisibilityChange);
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const ev of wcEvents) offSafe(wc, ev, onReset);
    for (const ev of winResetEvents) offSafe(winEmitter, ev, onReset);
    for (const ev of winVisibilityEvents) offSafe(winEmitter, ev, onVisibilityChange);
  };
}

export interface DockGroupBoundsState {
  popped: boolean;
  visible: boolean;
  dockRect: Electron.Rectangle | null;
  dockCssRect: Electron.Rectangle | null;
  narrowViewport: boolean;
}

/** 清理停靠组矩形并按需归零活动视图；返回 true 表示视图实际发生隐藏/清理。 */
export function clearDockedGroupBounds(
  g: DockGroupBoundsState,
  activeView: WebContentsView | null,
  offRect: Electron.Rectangle,
  onLogHidden?: () => void,
): boolean {
  if (g.popped) return false;
  const hadDock = g.dockRect !== null || g.dockCssRect !== null;
  g.dockRect = null;
  g.dockCssRect = null;
  if (g.visible) onLogHidden?.();
  if (!g.visible && !hadDock) return false;
  activeView?.setBounds(offRect);
  g.visible = false;
  return true;
}

/** 应用已校验的停靠 DIP 矩形并同步窄视口标记，供 setBounds 与 refitPopups 共用。 */
export function applyDockedGroupBounds(
  win: BrowserWindow | null,
  g: DockGroupBoundsState,
  view: WebContentsView | null,
  rect: Electron.Rectangle,
  narrowThresholdPx: number,
  onNarrowChanged: () => void,
): void {
  if (hasLiveWindow(win) && view) ensureChildViewAttached(win, view);
  view?.setBounds(rect);
  g.dockRect = rect;
  const narrow = rect.width < narrowThresholdPx;
  if (narrow !== g.narrowViewport) {
    g.narrowViewport = narrow;
    onNarrowChanged();
  }
}

/**
 * 主窗换窗（macOS 关窗重开 / 换绑新窗）时迁移全部视图：
 * - 非弹出组：迁移活动页签与后台 zeroMounted 页签；
 * - 弹出组：不触碰仍在存活 popup 内的活动/弹窗页签，仅迁移残留在原主窗的后台 zeroMounted 页签（bgStillInMain）。
 * 仅当 `prevWin && prevWin !== nextWin` 时执行（同窗重复 attach 严禁摘离重挂，契约 814）。
 */
export function migrateDockedGroupsToWindow<
  G extends { popped: boolean; popup: BrowserWindow | null; tabs: readonly PopInTabLike[] },
>(
  prevWin: BrowserWindow | null,
  nextWin: BrowserWindow,
  groups: Iterable<G>,
  activeViewOf: (g: G) => WebContentsView | null,
  offRect: Electron.Rectangle,
  onBeforeMigrate: () => void,
): void {
  if (!prevWin || prevWin === nextWin) return;
  onBeforeMigrate();
  for (const g of groups) {
    const activeView = activeViewOf(g);
    if (!g.popped) {
      popInViews(prevWin, nextWin, g.tabs, activeView, offRect);
      continue;
    }
    const popupChildren = hasLiveWindow(g.popup)
      ? (g.popup.contentView as { children?: unknown[] } | undefined)?.children
      : undefined;
    const residualTabs = g.tabs.filter(
      (t) =>
        t.view !== null &&
        t.view !== activeView &&
        !(Array.isArray(popupChildren) && popupChildren.includes(t.view)),
    );
    if (residualTabs.length > 0) {
      popInViews(prevWin, nextWin, residualTabs, null, offRect);
    }
  }
}
