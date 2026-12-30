/**
 * screencastTaintGuard —— Wave 4 Step 4.1e 远程推流与无订阅快照污点守卫（通道 E，叶子模块）。
 *
 * 架构红线（严守 check-deps D8/D17 与 arch-budget-guard 400 分支上限）：
 * - 仅依赖 `../infra/secretContextRegistry`（D17 叶子）与共享类型；
 * - 负责 `ScreencastHub` 在 `onTainted` 时的同步清场（停播 `browserCast` / 全局 `computerHandle`、
 *   递增 `browserStartSeq`、取消重试、按 `secretContextId` 清除 `lastFrame`/`lastJpeg`/`sub.deferred`、
 *   推送 `{ paused: true, reason: 'locked' }`）；
 * - 负责 `sendFrame` / 新订阅回放 / ACK 释放 `deferred` 二次复核并剥离任何内部 `secretContextId`；
 * - 负责无订阅亦生效的 `snapshot(sessionId)` 前后双检（含 `taintedGeneration()` 与 `browserStartSeq`，
 *   目标 browser tainted 时严禁回退 `computer` 源）。
 */

import type {
  RemoteScreencastFrame,
  RemoteScreencastKind,
  RemoteScreencastSnapshotResult,
  RemoteScreencastState,
} from '@shared/remote';
import type { SecretContextId, SecretContextRegistry } from '../infra/secretContextRegistry';

export interface ScreencastBrowserTaintPort {
  activeSecretContextId?(sessionId: string): SecretContextId | undefined;
  isTargetTainted?(sessionId: string): boolean;
  captureNow(sessionId: string): Promise<{ data: string; width: number; height: number } | undefined>;
}

export interface ScreencastComputerTaintPort {
  captureNow(): Promise<{ data: string; width: number; height: number } | undefined>;
}

export interface GuardedDeferredFrame {
  frame: RemoteScreencastFrame;
  jpeg?: Buffer;
  secretContextId?: SecretContextId;
}

export interface GuardedSubscriptionLike {
  deferred?: GuardedDeferredFrame;
}

export interface GuardedSessionStreamLike {
  sessionId: string;
  subs: Map<string, GuardedSubscriptionLike>;
  activeKind: RemoteScreencastKind | null;
  browserCast?: { stop: () => Promise<void> };
  browserTargetSessionId?: string;
  browserStartSeq: number;
  browserStarting: boolean;
  browserRestartPending: boolean;
  computerAttached: boolean;
  suspended: boolean;
  lastFrame?: RemoteScreencastFrame;
  lastJpeg?: Buffer;
  lastFrameContextId?: SecretContextId;
  retryTimer?: NodeJS.Timeout;
  state: RemoteScreencastState;
}

export interface ScreencastHubTaintHost {
  readonly streams: ReadonlyMap<string, GuardedSessionStreamLike>;
  readonly secretRegistry?: SecretContextRegistry;
  readonly browser?: ScreencastBrowserTaintPort;
  resolveBrowserTargetSessionId(sessionId: string): string;
  stopGlobalComputerSource(): void;
  resetGlobalComputerPausedState(): void;
  pushStreamState(stream: GuardedSessionStreamLike, partial: Partial<RemoteScreencastState>): void;
  reevaluateStream(stream: GuardedSessionStreamLike): boolean;
  updateObservers(): void;
}

/** 判定全局 `computer` 推流/快照是否因任意存活 tainted 上下文处于全局黑屏态。 */
export function isComputerSourceTaintBlocked(
  secretRegistry: SecretContextRegistry | undefined,
): boolean {
  return Boolean(secretRegistry?.hasAnyTaintedContext());
}

/** 判定目标 browser 会话的活动页上下文是否处于 tainted 态。 */
export function isBrowserTargetTainted(opts: {
  targetSessionId: string;
  browser?: ScreencastBrowserTaintPort;
  secretRegistry?: SecretContextRegistry;
  knownContextId?: SecretContextId;
}): boolean {
  const { targetSessionId, browser, secretRegistry, knownContextId } = opts;
  if (!secretRegistry) return false;
  if (knownContextId && secretRegistry.isContextTainted(knownContextId)) return true;
  if (typeof browser?.isTargetTainted === 'function') {
    try {
      if (browser.isTargetTainted(targetSessionId)) return true;
    } catch {
      return true;
    }
  }
  if (typeof browser?.activeSecretContextId === 'function') {
    try {
      const activeCtx = browser.activeSecretContextId(targetSessionId);
      if (activeCtx && secretRegistry.isContextTainted(activeCtx)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * 判定一帧（实时出帧 / `lastFrame` 回放 / ACK 释放 `sub.deferred`）是否允许外发。
 * - `computer` 帧：存在任意存活 tainted 上下文即硬拒；
 * - `browser` 帧：帧绑定的 `secretContextId` 已 tainted、或所属目标当前已 tainted 即硬拒。
 */
export function canDispatchScreencastFrame(opts: {
  kind: RemoteScreencastKind;
  frameContextId?: SecretContextId;
  targetSessionId: string;
  browser?: ScreencastBrowserTaintPort;
  secretRegistry?: SecretContextRegistry;
}): boolean {
  const { kind, frameContextId, targetSessionId, browser, secretRegistry } = opts;
  if (!secretRegistry) return true;
  if (kind === 'computer') {
    return !secretRegistry.hasAnyTaintedContext();
  }
  if (frameContextId && secretRegistry.isContextTainted(frameContextId)) {
    return false;
  }
  return !isBrowserTargetTainted({
    targetSessionId,
    browser,
    secretRegistry,
    knownContextId: frameContextId,
  });
}

/** 纵深剥离外发帧对象上可能残留的任何主进程内部 `secretContextId` 字段（永不出主机）。 */
export function stripInternalScreencastFrame(frame: RemoteScreencastFrame): RemoteScreencastFrame {
  if (!('secretContextId' in (frame as unknown as Record<string, unknown>))) {
    return frame;
  }
  const clone = { ...(frame as unknown as Record<string, unknown>) };
  delete clone.secretContextId;
  return clone as unknown as RemoteScreencastFrame;
}

/** 判定 browser 推流错误是否为污点上下文硬拒（禁止 scheduleRetry 自动重试循环）。 */
export function isTaintedScreencastError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.message === 'TAINTED_CONTEXT_BLOCKED' || err.name === 'SecretGuardError';
}

function shouldScrubBrowserFrameForContext(
  stream: GuardedSessionStreamLike,
  ctxId: SecretContextId,
  host: ScreencastHubTaintHost,
): boolean {
  if (stream.lastFrameContextId === ctxId) return true;
  const targetSid = stream.browserTargetSessionId ?? host.resolveBrowserTargetSessionId(stream.sessionId);
  if (
    isBrowserTargetTainted({
      targetSessionId: targetSid,
      browser: host.browser,
      secretRegistry: host.secretRegistry,
      knownContextId: stream.lastFrameContextId,
    })
  ) {
    return true;
  }
  // 若该流正在推 browser 但无已知上下文归属（保守全清，防止漏清 taint 前无标注帧）。
  if (stream.activeKind === 'browser' && !stream.lastFrameContextId) {
    const activeCtx = host.browser?.activeSecretContextId?.(targetSid);
    if (!activeCtx || activeCtx === ctxId) return true;
  }
  return false;
}

/**
 * `SecretContextRegistry.onTainted(ctxId)` 在 ScreencastHub 的同步清场协调器：
 * 1. 全局立即停止 `computer` 推流、清空全局缓冲与全部 `computer` 订阅帧/deferred，并推 `{ paused: true, reason: 'locked' }`；
 * 2. 对匹配 `ctxId`（或保守归属不明）的 `browser` 流递增 `browserStartSeq`、停止 `browserCast`、取消 `retryTimer`、
 *    清空 `lastFrame`/`lastJpeg`/`lastFrameContextId`/`sub.deferred` 并推 `{ paused: true, reason: 'locked' }`；
 * 3. 清扫全部其余流中残留的匹配 `sub.deferred` 与 `lastFrame`。
 */
export function handleScreencastHubTainted(
  host: ScreencastHubTaintHost,
  ctxId: SecretContextId,
): void {
  // 1) 全局停播 computer 单源并清掉全局原始帧缓存
  host.stopGlobalComputerSource();

  let observersChanged = false;
  for (const stream of host.streams.values()) {
    // 清理该流上的 computer 附着或残留帧
    if (stream.activeKind === 'computer' || stream.computerAttached) {
      stream.computerAttached = false;
      if (stream.retryTimer) {
        clearTimeout(stream.retryTimer);
        stream.retryTimer = undefined;
      }
      stream.lastFrame = undefined;
      stream.lastJpeg = undefined;
      stream.lastFrameContextId = undefined;
      for (const sub of stream.subs.values()) {
        sub.deferred = undefined;
      }
      host.pushStreamState(stream, { paused: true, reason: 'locked', degraded: undefined, message: undefined });
      observersChanged = true;
      continue;
    }

    // 清理匹配/受影响的 browser 流
    const browserAffected =
      stream.activeKind === 'browser' && shouldScrubBrowserFrameForContext(stream, ctxId, host);
    if (browserAffected) {
      stream.browserStartSeq++;
      if (stream.retryTimer) {
        clearTimeout(stream.retryTimer);
        stream.retryTimer = undefined;
      }
      if (stream.browserCast) {
        void stream.browserCast.stop().catch(() => undefined);
        stream.browserCast = undefined;
      }
      stream.browserStarting = false;
      stream.browserRestartPending = false;
      stream.lastFrame = undefined;
      stream.lastJpeg = undefined;
      stream.lastFrameContextId = undefined;
      for (const sub of stream.subs.values()) {
        sub.deferred = undefined;
      }
      host.pushStreamState(stream, { paused: true, reason: 'locked', degraded: undefined, message: undefined });
      observersChanged = true;
      continue;
    }

    // 纵深扫描其余流上的 lastFrame 与 sub.deferred
    if (
      stream.lastFrame &&
      (stream.lastFrame.kind === 'computer' ||
        stream.lastFrameContextId === ctxId ||
        (stream.lastFrame.kind === 'browser' && !stream.lastFrameContextId))
    ) {
      stream.lastFrame = undefined;
      stream.lastJpeg = undefined;
      stream.lastFrameContextId = undefined;
    }
    for (const sub of stream.subs.values()) {
      const d = sub.deferred;
      if (!d) continue;
      if (
        d.frame.kind === 'computer' ||
        d.secretContextId === ctxId ||
        (d.frame.kind === 'browser' && !d.secretContextId)
      ) {
        sub.deferred = undefined;
      }
    }
  }

  if (observersChanged) {
    host.updateObservers();
  }
}

/**
 * `SecretContextRegistry.onReleased` 恢复协调：
 * 仅在全进程无存活 tainted 上下文时复位全局 computer 锁屏态，并按需重估仍存活的非暂停流。
 */
export function handleScreencastHubReleased(host: ScreencastHubTaintHost): void {
  if (host.secretRegistry?.hasAnyTaintedContext()) return;
  host.resetGlobalComputerPausedState();
  let changed = false;
  for (const stream of host.streams.values()) {
    if (stream.subs.size === 0 || stream.suspended) continue;
    if (stream.state.paused || stream.activeKind === null) {
      if (host.reevaluateStream(stream)) changed = true;
    }
  }
  if (changed) host.updateObservers();
}

/**
 * 无订阅亦生效的 `ScreencastHub.snapshot(sessionId)` 污点双检入口：
 * - 入口记录 `genBefore = secretRegistry.taintedGeneration()` 与 `seqBefore = stream?.browserStartSeq`；
 * - 若 browser 目标已 tainted，直接返回 `{ frame: null }`（严禁回退 `computer` 源）；
 * - 若走 `computer` 源，任何存活 tainted 上下文直接返回 `{ frame: null }`；
 * - 异步 `captureNow` 返回后再次复核 `!isTainted && genBefore === taintedGeneration() && (!stream || seqBefore === stream.browserStartSeq)`。
 */
export async function runScreencastSnapshotWithTaintGuard(opts: {
  sessionId: string;
  stream: GuardedSessionStreamLike | undefined;
  secretRegistry?: SecretContextRegistry;
  browser?: ScreencastBrowserTaintPort;
  computer?: ScreencastComputerTaintPort;
  kindAvailable: (kind: RemoteScreencastKind) => boolean;
  hasKnownBrowserTarget: (sessionId: string) => boolean;
  resolveBrowserTargetSessionId: (sessionId: string) => string;
}): Promise<RemoteScreencastSnapshotResult> {
  const { sessionId, stream, secretRegistry, browser, computer } = opts;
  const genBefore = secretRegistry?.taintedGeneration() ?? 0;
  const seqBefore = stream?.browserStartSeq;

  const browserTargetSid =
    stream?.browserTargetSessionId ?? opts.resolveBrowserTargetSessionId(sessionId);

  // 目标 browser 若已 tainted，无论有无订阅均直接返回 null，绝不回退 computer。
  if (
    browser &&
    isBrowserTargetTainted({
      targetSessionId: browserTargetSid,
      browser,
      secretRegistry,
      knownContextId: stream?.lastFrameContextId,
    })
  ) {
    return { frame: null };
  }

  const kind: RemoteScreencastKind | null =
    stream?.activeKind ??
    (opts.kindAvailable('browser') && opts.hasKnownBrowserTarget(sessionId)
      ? 'browser'
      : opts.kindAvailable('computer') && !isComputerSourceTaintBlocked(secretRegistry)
        ? 'computer'
        : null);

  if (kind === 'browser' && browser) {
    const r = await browser.captureNow(browserTargetSid).catch(() => undefined);
    if (!r) return { frame: null };
    if (
      isBrowserTargetTainted({
        targetSessionId: browserTargetSid,
        browser,
        secretRegistry,
        knownContextId: stream?.lastFrameContextId,
      })
    ) {
      return { frame: null };
    }
    if (secretRegistry && secretRegistry.taintedGeneration() !== genBefore) {
      return { frame: null };
    }
    if (stream && stream.browserStartSeq !== seqBefore) {
      return { frame: null };
    }
    return {
      frame: {
        kind: 'browser',
        data: r.data,
        width: r.width,
        height: r.height,
        timestamp: Date.now(),
      },
    };
  }

  if (kind === 'computer' && computer) {
    if (isComputerSourceTaintBlocked(secretRegistry)) return { frame: null };
    const r = await computer.captureNow().catch(() => undefined);
    if (!r) return { frame: null };
    if (isComputerSourceTaintBlocked(secretRegistry)) return { frame: null };
    if (secretRegistry && secretRegistry.taintedGeneration() !== genBefore) {
      return { frame: null };
    }
    return {
      frame: {
        kind: 'computer',
        data: r.data,
        width: r.width,
        height: r.height,
        timestamp: Date.now(),
      },
    };
  }

  return { frame: null };
}
