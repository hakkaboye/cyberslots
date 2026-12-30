/**
 * searchNavPerf — 零正文搜索跳转与定位分段埋点。
 *
 * 严格遵守日志规范：只记录会话 ID、消息 ID、条目数、窗口边界与毫秒耗时，
 * 绝不接收也不落盘搜索词（query）、消息正文或代码片段。
 */

import { perfLoggingEnabled } from '@shared/perfBudgets';
import { perfNow } from '@shared/perfWindow';
import { rlog } from './logger';

export type SearchNavigateSource = 'global-search' | 'archived-search' | 'rail' | 'sidechat';
export type SearchNavigateOutcome = 'located' | 'timeout' | 'aborted' | 'session-only';

const MAX_ACTIVE_NAV_AGE_MS = 15_000;

interface ActiveSearchNavigation {
  readonly navId: number;
  readonly sessionId: string;
  readonly messageId?: string;
  readonly source: SearchNavigateSource;
  readonly startedAt: number;
  selectMs?: number;
  wasHydrated?: boolean;
  mountMs?: number;
  totalItems?: number;
  mountedItems?: number;
  windowStart?: number;
  windowEnd?: number;
  anchored?: boolean;
  mountLogged?: boolean;
  highlightStartedAt?: number;
  highlightNonce?: number;
}

type NavLogger = Pick<typeof rlog, 'info' | 'warn'>;

let nextNavId = 0;
let activeNav: ActiveSearchNavigation | undefined;
let lastStandaloneMountKey = '';
let loggerImpl: NavLogger = rlog;
let nowImpl: () => number = perfNow;

function roundMs(ms: number): number {
  return Math.round(Math.max(0, ms) * 10) / 10;
}

/** 测试注入时钟与日志器；不传参数恢复默认实现并清状态。 */
export function configureSearchNavPerfForTest(opts?: {
  logger?: NavLogger;
  now?: () => number;
}): void {
  loggerImpl = opts?.logger ?? rlog;
  nowImpl = opts?.now ?? perfNow;
  activeNav = undefined;
  lastStandaloneMountKey = '';
  nextNavId = 0;
}

/** 若在途导航已超过最大窗口（15s），视为遗留并静默清理，避免毒化后续无关导航。 */
function dropStaleActiveNav(): void {
  if (!activeNav) return;
  if (nowImpl() - activeNav.startedAt > MAX_ACTIVE_NAV_AGE_MS) {
    activeNav = undefined;
  }
}

/** 渲染热路径 O(1) 守卫：仅当该会话存在在途搜索导航时才进入挂载埋点，避免普通 60Hz 流式渲染调用 perfNow()。 */
export function hasActiveSearchNavigation(sessionId: string): boolean {
  if (!activeNav) return false;
  dropStaleActiveNav();
  return activeNav?.sessionId === sessionId;
}

/** 记录一次搜索跳转起点（由 GlobalSearchDialog 等入口触发，零搜索词/正文）。 */
export function beginSearchNavigation(opts: {
  sessionId: string;
  messageId?: string;
  source: SearchNavigateSource;
}): number {
  if (activeNav) {
    finishActiveNavigation('aborted');
  }
  const navId = ++nextNavId;
  const startedAt = nowImpl();
  activeNav = {
    navId,
    sessionId: opts.sessionId,
    ...(opts.messageId ? { messageId: opts.messageId } : {}),
    source: opts.source,
    startedAt,
  };
  loggerImpl.info('ui.search', 'search-navigate-start', {
    navId,
    sessionId: opts.sessionId,
    hasMessageId: Boolean(opts.messageId),
    ...(opts.messageId ? { messageId: opts.messageId } : {}),
    source: opts.source,
  });
  return navId;
}

/** 记录 selectSession 起点（仅存在在途搜索导航时记账；若切到其他会话则立即中止旧导航）。 */
export function noteSelectSessionStart(opts: {
  sessionId: string;
  fromSessionId: string | null;
  wasHydrated: boolean;
}): number {
  if (!activeNav) return 0;
  dropStaleActiveNav();
  if (!activeNav) return 0;
  if (activeNav.sessionId !== opts.sessionId) {
    finishActiveNavigation('aborted');
    return 0;
  }
  const startedAt = nowImpl();
  activeNav.wasHydrated = opts.wasHydrated;
  if (perfLoggingEnabled()) {
    loggerImpl.info('perf.renderer', 'selectSession-start', {
      navId: activeNav.navId,
      sessionId: opts.sessionId,
      sameSession: opts.fromSessionId === opts.sessionId,
      wasHydrated: opts.wasHydrated,
    });
  }
  return startedAt;
}

/** 记录 selectSession 终点（同步收尾耗时；同会话纯切会话或跳转至赛马视图时立即闭合导航）。 */
export function noteSelectSessionEnd(opts: {
  sessionId: string;
  startedAt: number;
  wasHydrated: boolean;
  sameSession?: boolean;
  openedRace?: boolean;
}): void {
  if (!activeNav || activeNav.sessionId !== opts.sessionId || opts.startedAt <= 0) return;
  const durationMs = roundMs(nowImpl() - opts.startedAt);
  activeNav.selectMs = durationMs;
  activeNav.wasHydrated = opts.wasHydrated;
  if (perfLoggingEnabled()) {
    loggerImpl.info('perf.renderer', 'selectSession-end', {
      navId: activeNav.navId,
      sessionId: opts.sessionId,
      durationMs,
      wasHydrated: opts.wasHydrated,
    });
  }
  if (opts.openedRace) {
    finishActiveNavigation('aborted');
    return;
  }
  // 同会话标题点击（无 messageId）且已水合时 MessageList 不会重跑挂载 effect：在此立即收口避免 activeNav 泄漏。
  if (!activeNav.messageId && opts.sameSession && opts.wasHydrated) {
    finishActiveNavigation('session-only');
  }
}

/**
 * 记录 MessageList 挂载窗口与实际挂载条数。
 * 仅在存在在途搜索导航或当前存在活跃高亮时记录，常态浏览零日志噪音。
 */
export function noteSearchMountMetrics(opts: {
  sessionId: string;
  totalItems: number;
  mountedItems: number;
  windowStart: number;
  windowEnd: number;
  anchored: boolean;
  mountMs: number;
  hasHighlight: boolean;
  hydrated?: boolean;
  highlightNonce?: number;
}): void {
  dropStaleActiveNav();
  const nav = activeNav && activeNav.sessionId === opts.sessionId ? activeNav : undefined;
  if (!nav && !opts.hasHighlight) return;

  const isHydrated = opts.hydrated !== false;
  if (nav && nav.totalItems === 0 && opts.totalItems === 0 && !isHydrated) return;

  const mountMs = roundMs(opts.mountMs);
  if (nav) {
    nav.totalItems = opts.totalItems;
    nav.mountedItems = opts.mountedItems;
    nav.windowStart = opts.windowStart;
    nav.windowEnd = opts.windowEnd;
    nav.anchored = opts.anchored;
    nav.mountMs = mountMs;
  }

  let shouldEmitMountLog = false;
  if (nav) {
    // 冷会话水合前的空态/半态渲染不锁死 mountLogged，等真正水合（或命中目标）后再记完整挂载样本。
    const readyToLatch = isHydrated || opts.hasHighlight;
    if (!nav.mountLogged && readyToLatch) {
      nav.mountLogged = true;
      shouldEmitMountLog = true;
    }
  } else {
    // 非 beginSearchNavigation 触发的高亮（ArchivedView / BackgroundRail / SideChatPanel）按 sessionId+nonce 去重。
    const standaloneKey = `${opts.sessionId}\0${opts.highlightNonce ?? ''}\0${opts.windowStart}:${opts.windowEnd}`;
    if (standaloneKey !== lastStandaloneMountKey) {
      lastStandaloneMountKey = standaloneKey;
      shouldEmitMountLog = true;
    }
  }

  if (perfLoggingEnabled() && shouldEmitMountLog) {
    loggerImpl.info('perf.renderer', 'search-mount', {
      ...(nav ? { navId: nav.navId } : {}),
      sessionId: opts.sessionId,
      totalItems: opts.totalItems,
      mountedItems: opts.mountedItems,
      windowStart: opts.windowStart,
      windowEnd: opts.windowEnd,
      anchored: opts.anchored,
      mountMs,
    });
  }

  // 仅切换会话（无目标 messageId）在挂载后即可收口 search-navigate-end（含已水合空会话）。
  if (nav && !nav.messageId && isHydrated) {
    finishActiveNavigation('session-only');
  }
}

/** 记录 ChatView 高亮定位启动。 */
export function noteSearchHighlightStart(opts: {
  sessionId: string;
  messageId: string;
  nonce: number;
}): number {
  dropStaleActiveNav();
  const startedAt = nowImpl();
  const nav =
    activeNav &&
    activeNav.sessionId === opts.sessionId &&
    (!activeNav.messageId || activeNav.messageId === opts.messageId)
      ? activeNav
      : undefined;
  if (nav) {
    nav.highlightStartedAt = startedAt;
    nav.highlightNonce = opts.nonce;
  }
  if (perfLoggingEnabled()) {
    loggerImpl.info('perf.renderer', 'searchHighlight-start', {
      ...(nav ? { navId: nav.navId } : {}),
      sessionId: opts.sessionId,
      messageId: opts.messageId,
      nonce: opts.nonce,
    });
  }
  return startedAt;
}

/** 记录 ChatView 高亮定位完成/超时/取消，并收口本次 search-navigate-end。 */
export function noteSearchHighlightEnd(opts: {
  sessionId: string;
  messageId: string;
  nonce: number;
  startedAt: number;
  outcome: Exclude<SearchNavigateOutcome, 'session-only'>;
  attempts: number;
  groupExpandAttempts: number;
}): void {
  dropStaleActiveNav();
  const locateMs = roundMs(nowImpl() - opts.startedAt);
  // 严格校验 messageId 与 nonce，防止同会话连续跳转时旧 highlight 的 effect cleanup 误杀新 activeNav。
  const matchesActive =
    activeNav !== undefined &&
    activeNav.sessionId === opts.sessionId &&
    (!activeNav.messageId || activeNav.messageId === opts.messageId) &&
    (activeNav.highlightNonce === undefined || activeNav.highlightNonce === opts.nonce);
  const nav = matchesActive ? activeNav : undefined;
  if (perfLoggingEnabled()) {
    const level = opts.outcome === 'timeout' ? 'warn' : 'info';
    loggerImpl[level]('perf.renderer', 'searchHighlight-end', {
      ...(nav ? { navId: nav.navId } : {}),
      sessionId: opts.sessionId,
      messageId: opts.messageId,
      nonce: opts.nonce,
      outcome: opts.outcome,
      locateMs,
      attempts: opts.attempts,
      groupExpandAttempts: opts.groupExpandAttempts,
    });
  }
  if (nav) {
    finishActiveNavigation(opts.outcome, locateMs);
  }
}

function finishActiveNavigation(outcome: SearchNavigateOutcome, locateMs?: number): void {
  const nav = activeNav;
  if (!nav) return;
  activeNav = undefined;
  const totalNavMs = roundMs(nowImpl() - nav.startedAt);
  loggerImpl.info('ui.search', 'search-navigate-end', {
    navId: nav.navId,
    sessionId: nav.sessionId,
    hasMessageId: Boolean(nav.messageId),
    ...(nav.messageId ? { messageId: nav.messageId } : {}),
    source: nav.source,
    outcome,
    totalNavMs,
    ...(nav.selectMs !== undefined ? { selectMs: nav.selectMs } : {}),
    ...(nav.mountMs !== undefined ? { mountMs: nav.mountMs } : {}),
    ...(locateMs !== undefined ? { locateMs } : {}),
    ...(nav.totalItems !== undefined ? { totalItems: nav.totalItems } : {}),
    ...(nav.mountedItems !== undefined ? { mountedItems: nav.mountedItems } : {}),
    ...(nav.windowStart !== undefined ? { windowStart: nav.windowStart } : {}),
    ...(nav.windowEnd !== undefined ? { windowEnd: nav.windowEnd } : {}),
    ...(nav.anchored !== undefined ? { anchored: nav.anchored } : {}),
  });
}
