/**
 * dockedWebViewController — 主窗右侧停靠 WebContentsView 的唯一 IPC 写者与生命周期状态机。
 *
 * 纪律：
 *   - 全渲染层仅允许本模块调用 `webSetBounds` 与（经 `startWebFreezeCapture`）`webFreezeFrame`；
 *   - 严格按白名单优先级判定目标模式：detached > hidden-immediate(route/tab/blocking/view)
 *     > hidden-freeze(overlay/popover) > visible；
 *   - 隐藏在 store 变化瞬间同步发出（t=0ms，不等 React passive effect）；
 *     恢复显示一律经 `requestAnimationFrame`，不在同步 store 订阅里直接报矩形；
 *   - 不以 `panel.open` 判隐藏：让 `DockReveal` 280ms 滑出期间持续跟踪裁剪矩形，
 *     但中途若切会话/切路由/切离 web tab 仍立即归零；
 *   - 订阅 `sidebarCollapsed` / `sidebarWidth` 仅唤醒 rAF，零 React 重渲染。
 */

import { rlog } from '../log/logger';
import { useAirspaceStore, type AirspaceReason } from '../store/airspaceStore';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { resolveActiveChatSessionId } from '../store/shellRoute';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import { startWebFreezeCapture } from './useWebFreezeFrame';

export interface FreezeSnapshot {
  readonly freezeSrc: string | null;
  readonly capturing: boolean;
}

export const EMPTY_FREEZE_SNAPSHOT: FreezeSnapshot = Object.freeze({
  freezeSrc: null,
  capturing: false,
});

interface DockHost {
  sessionId: string;
  element: HTMLElement | null;
  resetKey: string;
}

type ControllerMode =
  | { kind: 'detached' }
  | { kind: 'visible'; sessionId: string; epoch: number }
  | {
      kind: 'hidden-freeze';
      sessionId: string;
      tabKey: string;
      opSeq: number;
      capturing: boolean;
      freezeSrc: string | null;
    }
  | { kind: 'hidden-immediate'; sessionId: string };

export type DesiredDockMode =
  | { kind: 'detached' }
  | { kind: 'hidden-immediate'; sessionId: string }
  | { kind: 'hidden-freeze'; sessionId: string }
  | { kind: 'visible'; sessionId: string };

export interface DesiredDockModeInput {
  hostSessionId: string | null;
  view: { status: string; popped?: boolean } | undefined;
  panel: { open: boolean; activeTab: string } | undefined;
  chat: Parameters<typeof resolveActiveChatSessionId>[0];
  activeRaceId: string | null;
  reasons: ReadonlyMap<string, AirspaceReason>;
}

/** 最小收敛帧数（兼顾 jsdom 测试）与时间窗口（覆盖 144Hz 下 DockReveal 280ms / 侧栏 300ms 动画）。 */
const CALM_MIN_FRAMES = 24;
const CALM_WINDOW_MS = 380;

/** 纯函数：计算停靠 WebContentsView 的期望模式（判定顺序不可颠倒）。 */
export function resolveDesiredDockMode(input: DesiredDockModeInput): DesiredDockMode {
  const { hostSessionId, view, panel, chat, activeRaceId, reasons } = input;
  if (!hostSessionId) return { kind: 'detached' };
  // 契约 771/794：无视图 / off / popped 一律 detached（不发无效 IPC、不碰独立弹出窗）。
  if (!view || view.status === 'off' || view.popped) return { kind: 'detached' };
  // 白名单路由门禁：仅顶层路由恰好为 chat(hostSessionId) 时允许可见（t=0ms）。
  if (resolveActiveChatSessionId(chat, activeRaceId) !== hostSessionId) {
    return { kind: 'hidden-immediate', sessionId: hostSessionId };
  }
  // 刻意不判 panel.open：保留 DockReveal 收起动画期裁剪跟随；切离 web tab 立即归零。
  if (panel?.activeTab !== 'web') {
    return { kind: 'hidden-immediate', sessionId: hostSessionId };
  }
  if (view.status === 'crashed' || view.status === 'unresponsive' || view.status === 'error') {
    return { kind: 'hidden-immediate', sessionId: hostSessionId };
  }
  for (const r of reasons.values()) {
    if (r.kind === 'view') return { kind: 'hidden-immediate', sessionId: hostSessionId };
  }
  if (reasons.size > 0) return { kind: 'hidden-freeze', sessionId: hostSessionId };
  return { kind: 'visible', sessionId: hostSessionId };
}

/** 祖先 overflow clip/hidden/auto（按 X/Y 轴独立）与视口裁剪后的实际可见矩形。 */
function visibleRectOf(el: HTMLElement): { x: number; y: number; width: number; height: number } {
  const base = el.getBoundingClientRect();
  let left = base.left;
  let top = base.top;
  let right = base.right;
  let bottom = base.bottom;
  let stopAtFixed = getComputedStyle(el).position === 'fixed';
  let node: HTMLElement | null = el.parentElement;
  while (node && !stopAtFixed) {
    const cs = getComputedStyle(node);
    const clipX = cs.overflowX !== 'visible';
    const clipY = cs.overflowY !== 'visible';
    if (clipX || clipY) {
      const c = node.getBoundingClientRect();
      if (clipX) {
        const bl = parseFloat(cs.borderLeftWidth) || 0;
        const br = parseFloat(cs.borderRightWidth) || 0;
        left = Math.max(left, c.left + bl);
        right = Math.min(right, c.right - br);
      }
      if (clipY) {
        const bt = parseFloat(cs.borderTopWidth) || 0;
        const bb = parseFloat(cs.borderBottomWidth) || 0;
        top = Math.max(top, c.top + bt);
        bottom = Math.min(bottom, c.bottom - bb);
      }
    }
    if (cs.position === 'fixed') stopAtFixed = true;
    node = node.parentElement;
  }
  if (typeof window !== 'undefined' && window.innerWidth > 0 && window.innerHeight > 0) {
    left = Math.max(left, 0);
    top = Math.max(top, 0);
    right = Math.min(right, window.innerWidth);
    bottom = Math.min(bottom, window.innerHeight);
  }
  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

export interface DockedWebTabKeySource {
  readonly epoch?: number;
  readonly activeTabId?: string;
}

export function formatDockedWebTabKey(view: DockedWebTabKeySource | undefined): string {
  return `${view?.epoch ?? 0}\0${view?.activeTabId ?? ''}`;
}

export function formatDockedWebResetKey(
  sessionId: string,
  view: DockedWebTabKeySource | undefined,
): string {
  return `${sessionId}\0${formatDockedWebTabKey(view)}`;
}

function sendHideBounds(sessionId: string): void {
  if (typeof window === 'undefined') return;
  const fn = window.cyberslots?.webSetBounds;
  if (typeof fn !== 'function') return;
  try {
    void Promise.resolve(fn(sessionId, null)).catch(() => undefined);
  } catch {
    // 防御异常桥接同步抛错中断宿主切换/隐藏状态推进
  }
}

function sendShowBounds(
  sessionId: string,
  rect: { x: number; y: number; width: number; height: number },
  onSettled?: (ok: boolean) => void,
): boolean {
  if (typeof window === 'undefined') return false;
  const fn = window.cyberslots?.webSetBounds;
  if (typeof fn !== 'function') return false;
  try {
    void Promise.resolve(fn(sessionId, rect)).then(
      () => onSettled?.(true),
      () => onSettled?.(false),
    );
  } catch {
    void Promise.resolve().then(() => onSettled?.(false));
  }
  return true;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export class DockedWebViewController {
  private host: DockHost | null = null;
  private mode: ControllerMode = { kind: 'detached' };
  private lastShownSessionId: string | null = null;
  private confirmedShownSessionId: string | null = null;
  private lastBoundsKey = '';
  private failedBoundsKey = '';
  private raf = 0;
  private calmFrames = 0;
  private lastChangeAt = 0;
  private opSeq = 0;
  private boundsSeq = 0;
  private inFlightShowCount = 0;
  private showFailuresForSeq = 0;
  private freezeSnapshot: FreezeSnapshot = EMPTY_FREEZE_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private ro: ResizeObserver | null = null;
  private mo: MutationObserver | null = null;
  private resizeBound = false;
  private storeUnsubs: Array<() => void> = [];

  private readonly onWindowResize = (): void => {
    this.wakeBoundsLoop();
  };

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getFreezeSnapshot = (sessionId: string): FreezeSnapshot => {
    if (this.mode.kind === 'hidden-freeze' && this.mode.sessionId === sessionId) {
      return this.freezeSnapshot;
    }
    return EMPTY_FREEZE_SNAPSHOT;
  };

  private emitFreeze(next: FreezeSnapshot): void {
    if (this.freezeSnapshot.freezeSrc === next.freezeSrc && this.freezeSnapshot.capturing === next.capturing) {
      return;
    }
    this.freezeSnapshot = next;
    for (const fn of this.listeners) fn();
  }

  private bumpOpSeq(): number {
    this.opSeq += 1;
    this.boundsSeq += 1;
    this.inFlightShowCount = 0;
    this.showFailuresForSeq = 0;
    this.failedBoundsKey = '';
    return this.opSeq;
  }

  private clearFreezeState(): void {
    this.emitFreeze(EMPTY_FREEZE_SNAPSHOT);
  }

  private ensureStoreSubscriptions(): void {
    if (this.storeUnsubs.length > 0) return;
    this.storeUnsubs.push(
      useChatStore.subscribe((s, prev) => {
        if (
          s.activeSessionId !== prev.activeSessionId ||
          s.shellView !== prev.shellView ||
          s.homeView !== prev.homeView ||
          s.webViews !== prev.webViews ||
          s.rightPanels !== prev.rightPanels
        ) {
          this.reconcile();
        }
        if (
          s.sidebarCollapsed !== prev.sidebarCollapsed ||
          s.dockFocusBySession !== prev.dockFocusBySession
        ) {
          this.wakeBoundsLoop();
        }
        if (this.host) {
          const sid = this.host.sessionId;
          if (s.rightPanels[sid]?.open !== prev.rightPanels[sid]?.open) {
            this.wakeBoundsLoop();
          }
        }
      }),
      useRaceStore.subscribe((s, prev) => {
        if (s.activeRaceId !== prev.activeRaceId) this.reconcile();
      }),
      useAirspaceStore.subscribe((s, prev) => {
        if (s.reasons !== prev.reasons) this.reconcile();
      }),
      useSidebarLayoutStore.subscribe((s, prev) => {
        if (s.sidebarWidth !== prev.sidebarWidth) this.wakeBoundsLoop();
      }),
    );
  }

  private teardownStoreSubscriptionsIfIdle(): void {
    if (this.host !== null || this.lastShownSessionId !== null) return;
    if (this.storeUnsubs.length === 0) return;
    for (const unsub of this.storeUnsubs.splice(0)) unsub();
  }

  private attachDomObservers(el: HTMLElement): void {
    this.detachDomObservers();
    if (typeof ResizeObserver === 'function') {
      this.ro = new ResizeObserver(() => this.wakeBoundsLoop());
      this.ro.observe(el);
    }
    const parent = el.parentElement;
    if (parent && typeof MutationObserver === 'function') {
      this.mo = new MutationObserver(() => this.wakeBoundsLoop());
      this.mo.observe(parent, { childList: true });
    }
    if (typeof window !== 'undefined' && !this.resizeBound) {
      window.addEventListener('resize', this.onWindowResize);
      this.resizeBound = true;
    }
  }

  private detachDomObservers(): void {
    this.ro?.disconnect();
    this.ro = null;
    this.mo?.disconnect();
    this.mo = null;
    if (this.resizeBound && typeof window !== 'undefined') {
      window.removeEventListener('resize', this.onWindowResize);
      this.resizeBound = false;
    }
  }

  private cancelRaf(): void {
    if (this.raf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.raf);
    }
    this.raf = 0;
  }

  private wakeBoundsLoop(): void {
    if (this.mode.kind !== 'visible' || !this.host?.element) return;
    this.calmFrames = 0;
    this.lastChangeAt = nowMs();
    if (!this.raf && typeof requestAnimationFrame === 'function') {
      this.raf = requestAnimationFrame(this.runFrame);
    }
  }

  private readonly runFrame = (): void => {
    this.raf = 0;
    if (this.mode.kind !== 'visible' || !this.host?.element) return;
    const { sessionId, element } = this.host;
    const r = visibleRectOf(element);
    // 左缘内缩 4px：让出 dock 左缘 col-resize 把手（w-1），与 data-web-dock-placeholder 口径一致。
    const rect = { x: r.x + 4, y: r.y, width: Math.max(0, r.width - 4), height: r.height };
    const visibleNow = rect.width > 0 && rect.height > 0;
    const key = visibleNow ? `${rect.x}|${rect.y}|${rect.width}|${rect.height}` : '0x0';
    const now = nowMs();
    if (key !== this.lastBoundsKey) {
      this.lastBoundsKey = key;
      this.calmFrames = 0;
      this.lastChangeAt = now;
      if (visibleNow) {
        if (key !== this.failedBoundsKey) {
          this.showFailuresForSeq = 0;
          this.failedBoundsKey = '';
        }
        this.lastShownSessionId = sessionId;
        const seq = this.opSeq;
        const reqSeq = ++this.boundsSeq;
        rlog.debug('web.panel', 'report bounds', { sessionId, x: rect.x, y: rect.y, w: rect.width, h: rect.height });
        const dispatched = sendShowBounds(sessionId, rect, (ok) => {
          if (this.opSeq !== seq) return;
          this.inFlightShowCount = Math.max(0, this.inFlightShowCount - 1);
          if (ok) {
            // 同 opSeq 内任意早先帧回执成功即可确立已上屏态，防止后续连续变宽帧失败误清 lastShownSessionId；
            // 但仅在最新帧命中 boundsSeq 时重置失败计数，避免覆盖后续帧的失败状态。
            this.confirmedShownSessionId = sessionId;
            this.lastShownSessionId = sessionId;
            if (this.boundsSeq === reqSeq) {
              this.showFailuresForSeq = 0;
              this.failedBoundsKey = '';
            }
            return;
          }
          // 仅当同 opSeq 内既无已确认上屏态、又无其他在途请求时，才安全归零 lastShownSessionId；
          // 放在 boundsSeq 短路之前，确保后发先败保底后、若早先帧最终也失败仍能精确归零。
          if (
            this.confirmedShownSessionId !== sessionId &&
            this.inFlightShowCount === 0 &&
            this.lastShownSessionId === sessionId
          ) {
            this.lastShownSessionId = null;
          }
          if (this.boundsSeq !== reqSeq) return;
          this.showFailuresForSeq += 1;
          this.failedBoundsKey = key;
          // 瞬态 IPC 失败允许对同矩形自动重试一次，持续失败保持去重键避免无限 rAF 空转。
          if (this.showFailuresForSeq <= 1 && this.mode.kind === 'visible' && this.mode.sessionId === sessionId) {
            this.lastBoundsKey = '';
            this.wakeBoundsLoop();
          }
        });
        if (dispatched) {
          this.inFlightShowCount += 1;
        } else if (
          this.confirmedShownSessionId !== sessionId &&
          this.inFlightShowCount === 0 &&
          this.lastShownSessionId === sessionId
        ) {
          this.lastShownSessionId = null;
        }
      } else {
        // 同步推进 opSeq 与 boundsSeq，隔离 '0x0' 归零前发出的历史成功回执，防止归零后复活 confirmedShownSessionId。
        this.bumpOpSeq();
        if (this.lastShownSessionId === sessionId || this.confirmedShownSessionId === sessionId) {
          this.lastShownSessionId = null;
          this.confirmedShownSessionId = null;
          if (this.canSafelyHideSession(sessionId)) {
            sendHideBounds(sessionId);
          }
        }
      }
      this.raf = requestAnimationFrame(this.runFrame);
    } else if (this.calmFrames < CALM_MIN_FRAMES || now - this.lastChangeAt < CALM_WINDOW_MS) {
      this.calmFrames += 1;
      this.raf = requestAnimationFrame(this.runFrame);
    }
  };

  private canSafelyHideSession(sessionId: string): boolean {
    const view = useChatStore.getState().webViews[sessionId];
    return Boolean(view && view.status !== 'off' && !view.popped);
  }

  private hideLastShownIfOther(keepSessionId: string | null): void {
    const prev = this.lastShownSessionId ?? this.confirmedShownSessionId;
    if (!prev || prev === keepSessionId) return;
    if (this.canSafelyHideSession(prev)) {
      sendHideBounds(prev);
    }
    this.lastShownSessionId = null;
    this.confirmedShownSessionId = null;
  }

  private invalidateHiddenFreeze(sessionId: string, tabKey: string): void {
    if (this.mode.kind !== 'hidden-freeze' || this.mode.sessionId !== sessionId) return;
    // 页签 / 组代次变更：作废在途冻帧与旧截图（保持隐藏，不重抓错页签）。
    // 若尚在捕获在途（sendHideBounds 尚未发出），必须立即同步归零，
    // 防止主进程 freezeSeq 失配跳过 hideView 且渲染层原回调早退导致新页签盖住浮层。
    const needsHide =
      this.mode.capturing ||
      this.lastShownSessionId === sessionId ||
      this.confirmedShownSessionId === sessionId;
    const nextSeq = this.bumpOpSeq();
    this.mode = {
      kind: 'hidden-freeze',
      sessionId,
      tabKey,
      opSeq: nextSeq,
      capturing: false,
      freezeSrc: null,
    };
    this.clearFreezeState();
    if (needsHide) {
      this.lastShownSessionId = null;
      this.confirmedShownSessionId = null;
      if (this.canSafelyHideSession(sessionId)) {
        sendHideBounds(sessionId);
      }
    }
  }

  attachHost(sessionId: string, element: HTMLElement | null, resetKey: string): () => void {
    if (element !== null && this.host && this.host.sessionId === sessionId && this.host.element === element) {
      // 同元素重附着同样颁发全新 token，防止旧 disposer 误拆新附着。
      const next: DockHost = { sessionId, element, resetKey: this.host.resetKey };
      this.host = next;
      this.updateResetKey(sessionId, resetKey);
      return () => this.detachHostToken(next);
    }
    // 切换宿主前先隐藏旧宿主（除非新旧同 sessionId 或旧已 popped/off）。
    this.cancelRaf();
    this.bumpOpSeq();
    this.lastBoundsKey = '';
    this.clearFreezeState();
    this.hideLastShownIfOther(sessionId);
    const host: DockHost = { sessionId, element, resetKey };
    this.host = host;
    this.mode = { kind: 'detached' };
    this.ensureStoreSubscriptions();
    if (element) this.attachDomObservers(element);
    else this.detachDomObservers();
    this.reconcile();
    return () => this.detachHostToken(host);
  }

  updateResetKey(sessionId: string, resetKey: string): void {
    if (!this.host || this.host.sessionId !== sessionId) return;
    if (this.host.resetKey === resetKey) return;
    this.host.resetKey = resetKey;
    if (this.mode.kind === 'hidden-freeze' && this.mode.sessionId === sessionId) {
      // 若 React commit 的 resetKey 只是追平已生效的 store tabKey，保留当前合法冻帧不误杀。
      if (resetKey === `${sessionId}\0${this.mode.tabKey}`) return;
      const view = useChatStore.getState().webViews[sessionId];
      const tabKey = formatDockedWebTabKey(view);
      this.invalidateHiddenFreeze(sessionId, tabKey);
    }
  }

  private detachHostToken(token: DockHost): void {
    if (this.host !== token) return;
    this.performDetach();
  }

  detachHost(sessionId: string, element: HTMLElement | null): void {
    if (!this.host || this.host.sessionId !== sessionId || this.host.element !== element) return;
    this.performDetach();
  }

  private performDetach(): void {
    this.cancelRaf();
    this.detachDomObservers();
    this.bumpOpSeq();
    this.lastBoundsKey = '';
    this.clearFreezeState();
    this.host = null;
    this.mode = { kind: 'detached' };
    const target = this.lastShownSessionId ?? this.confirmedShownSessionId;
    this.lastShownSessionId = null;
    this.confirmedShownSessionId = null;
    if (target !== null && this.canSafelyHideSession(target)) {
      sendHideBounds(target);
    }
    this.teardownStoreSubscriptionsIfIdle();
  }

  reconcile(): void {
    const chat = useChatStore.getState();
    const race = useRaceStore.getState();
    const airspace = useAirspaceStore.getState();
    const hostSid = this.host?.sessionId ?? null;
    const hostView = hostSid ? chat.webViews[hostSid] : undefined;
    const viewEpoch = hostView?.epoch ?? 0;
    const tabKey = formatDockedWebTabKey(hostView);
    const desired = resolveDesiredDockMode({
      hostSessionId: hostSid,
      view: hostView,
      panel: hostSid ? chat.rightPanels[hostSid] : undefined,
      chat,
      activeRaceId: race.activeRaceId,
      reasons: airspace.reasons,
    });

    if (desired.kind === 'detached') {
      if (this.mode.kind === 'detached' && this.lastShownSessionId === null && this.confirmedShownSessionId === null) {
        this.teardownStoreSubscriptionsIfIdle();
        return;
      }
      this.cancelRaf();
      this.bumpOpSeq();
      this.lastBoundsKey = '';
      this.clearFreezeState();
      const target = this.lastShownSessionId ?? this.confirmedShownSessionId;
      this.lastShownSessionId = null;
      this.confirmedShownSessionId = null;
      this.mode = { kind: 'detached' };
      if (target && this.canSafelyHideSession(target)) {
        sendHideBounds(target);
      }
      this.teardownStoreSubscriptionsIfIdle();
      return;
    }

    const sid = desired.sessionId;
    if (desired.kind === 'hidden-immediate') {
      const alreadyHidden = this.mode.kind === 'hidden-immediate' && this.mode.sessionId === sid;
      if (alreadyHidden && this.lastShownSessionId === null && this.confirmedShownSessionId === null) return;
      this.cancelRaf();
      this.bumpOpSeq();
      this.lastBoundsKey = '';
      this.clearFreezeState();
      this.hideLastShownIfOther(sid);
      this.mode = { kind: 'hidden-immediate', sessionId: sid };
      this.lastShownSessionId = null;
      this.confirmedShownSessionId = null;
      sendHideBounds(sid);
      return;
    }

    if (desired.kind === 'hidden-freeze') {
      if (this.mode.kind === 'hidden-freeze' && this.mode.sessionId === sid) {
        if (this.mode.tabKey !== tabKey) {
          // 捕获在途后台切 tab / 换代：在 store 订阅内 t=0ms 立即作废冻帧并归零，不等 React effect。
          this.invalidateHiddenFreeze(sid, tabKey);
        }
        return;
      }
      const hadShown = this.lastShownSessionId === sid || this.confirmedShownSessionId === sid;
      this.cancelRaf();
      const seq = this.bumpOpSeq();
      this.lastBoundsKey = '';
      this.hideLastShownIfOther(sid);
      if (!hadShown) {
        // 此前未上屏（如启动蒙层期间）：无需抓冻帧，直接维持隐藏态。
        this.mode = { kind: 'hidden-freeze', sessionId: sid, tabKey, opSeq: seq, capturing: false, freezeSrc: null };
        this.clearFreezeState();
        return;
      }
      const freezeFn = typeof window !== 'undefined' ? window.cyberslots?.webFreezeFrame : undefined;
      if (typeof freezeFn !== 'function') {
        this.mode = { kind: 'hidden-freeze', sessionId: sid, tabKey, opSeq: seq, capturing: false, freezeSrc: null };
        this.clearFreezeState();
        this.lastShownSessionId = null;
        this.confirmedShownSessionId = null;
        sendHideBounds(sid);
        return;
      }
      this.mode = { kind: 'hidden-freeze', sessionId: sid, tabKey, opSeq: seq, capturing: true, freezeSrc: null };
      this.emitFreeze({ freezeSrc: null, capturing: true });
      startWebFreezeCapture(sid, freezeFn, (src) => {
        if (this.opSeq !== seq || this.mode.kind !== 'hidden-freeze' || this.mode.sessionId !== sid) {
          return;
        }
        const nextSrc = src ?? null;
        this.mode = { kind: 'hidden-freeze', sessionId: sid, tabKey, opSeq: seq, capturing: false, freezeSrc: nextSrc };
        this.emitFreeze({ freezeSrc: nextSrc, capturing: false });
        this.lastShownSessionId = null;
        this.confirmedShownSessionId = null;
        sendHideBounds(sid);
      });
      return;
    }

    // desired.kind === 'visible'
    if (this.mode.kind === 'visible' && this.mode.sessionId === sid && this.mode.epoch === viewEpoch) return;
    this.bumpOpSeq();
    this.lastBoundsKey = '';
    this.clearFreezeState();
    this.hideLastShownIfOther(sid);
    this.mode = { kind: 'visible', sessionId: sid, epoch: viewEpoch };
    this.wakeBoundsLoop();
  }

  /** HMR 释放旧实例：先安全隐藏已上屏视图，避免热更新后孤儿视图脱管。 */
  disposeForHmr(): void {
    const target = this.lastShownSessionId ?? this.confirmedShownSessionId;
    if (target && this.canSafelyHideSession(target)) {
      sendHideBounds(target);
    }
    this.resetForTest();
  }

  /** 仅测试/HMR 用：彻底复位单例状态与订阅。 */
  resetForTest(): void {
    this.cancelRaf();
    this.detachDomObservers();
    for (const unsub of this.storeUnsubs.splice(0)) unsub();
    this.host = null;
    this.mode = { kind: 'detached' };
    this.lastShownSessionId = null;
    this.confirmedShownSessionId = null;
    this.lastBoundsKey = '';
    this.failedBoundsKey = '';
    this.calmFrames = 0;
    this.lastChangeAt = 0;
    this.bumpOpSeq();
    this.freezeSnapshot = EMPTY_FREEZE_SNAPSHOT;
    this.listeners.clear();
  }
}

export const dockedWebViewController = new DockedWebViewController();

const hot = (import.meta as ImportMeta & { hot?: { dispose(cb: () => void): void } }).hot;
if (hot) {
  hot.dispose(() => {
    dockedWebViewController.disposeForHmr();
  });
}
