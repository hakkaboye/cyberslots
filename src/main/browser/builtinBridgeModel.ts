/**
 * builtinBridgeModel —— 内置浏览器 CDP 桥纯 Target / Session / OOPIF 映射状态机（Step 2.5a）。
 *
 * 架构边界：
 * - 零 `node:http` / `node:net` / `ws` / `electron` / `playwright-core` 依赖；
 * - 承载完整协议路由、Target diff、flatten Session/OOPIF 映射、`CdpSessionLedger` 回滚（契约 606）、
 *   `Page.bringToFront` 防抢焦拦截（契约 772）、`Runtime.enable` 上下文缓存重放与去重、
 *   `Page.captureScreenshot` 裁剪/错误白名单、以及共享页签 screencast 引用计数；
 * - 既供 `builtinCdpBridge.ts` 的 WS 传输层复用，也为后续零 TCP 进程内传输（Wave 4 Step 4.1）
 *   提供单一协议真源。
 */

import { L } from '../i18n';
import type { SecretContextRegistry } from '../infra/secretContextRegistry';
import { withTimeout } from '../util/async';
import { SAFE_CAPTURE_ERROR_CODES, STRUCTURED_CAPTURE_ERROR_RE } from '../util/captureSurfacePolicy';
import { CdpSessionLedger, rollbackCommandsForSingle } from './cdpSessionLedger';

/** 桥暴露的单个 CDP 目标 = 某会话内置浏览器的活动 tab（targetId 稳定绑定当前主 frame）。 */
export interface BuiltinBridgeTarget {
  targetId: string;
  sessionId: string;
  webContentsId: number;
  url: string;
  title: string;
  tabId: string;
  owner: 'user' | 'agent';
  active: boolean;
  /** 隔离秘密上下文 ID（来自 `WebTab.secretContextId`；Wave 4 Step 4.1 污点闸单源依据）。 */
  secretContextId?: string;
  /** 隔离分区名（仅诊断/路由感知，不出协议线）。 */
  partitionOverride?: string;
}

export interface BuiltinExecutionContext {
  id: number;
  origin: string;
  name: string;
  uniqueId?: string;
  auxData?: Record<string, unknown>;
}

export interface BuiltinOopifTargetInfo {
  sessionId: string;
  targetId: string;
  type: 'iframe';
  url: string;
  title: string;
  browserContextId?: string;
  /** 继承父目标的隔离秘密上下文 ID。 */
  secretContextId?: string;
}

export type BuiltinOopifBridgeEvent =
  | { kind: 'attached'; target: BuiltinOopifTargetInfo }
  | { kind: 'detached'; target: BuiltinOopifTargetInfo }
  | { kind: 'event'; targetSessionId: string; method: string; params: Record<string, unknown> };

export type BuiltinCaptureQualityOrOpts =
  | number
  | {
      format?: 'png' | 'jpeg' | 'webp';
      quality?: number;
      clip?: { x: number; y: number; width: number; height: number; scale?: number };
      captureBeyondViewport?: boolean;
      fullPage?: boolean;
      fromSurface?: boolean;
      scaleMode?: 'css' | 'device';
    };

/** 桥的后端能力（生产实现 = WebBrowserService 的 agent* 方法组；测试 = fake）。 */
export interface BuiltinBridgeBackend {
  listTargets(): BuiltinBridgeTarget[];
  sendCdp(
    webContentsId: number,
    method: string,
    params: Record<string, unknown>,
    targetSessionId?: string,
  ): Promise<unknown>;
  onCdpEvent(webContentsId: number, cb: (method: string, params: unknown) => void): () => void;
  getExecutionContexts?(webContentsId: number, targetSessionId?: string): BuiltinExecutionContext[];
  listOopifTargets?(webContentsId: number): BuiltinOopifTargetInfo[];
  onOopifEvent?(webContentsId: number, cb: (ev: BuiltinOopifBridgeEvent) => void): () => void;
  captureJpeg(webContentsId: number, qualityOrOpts: BuiltinCaptureQualityOrOpts): Promise<string>;
  userAgent(): string;
}

/** CDP 错误回包（code 沿用 Chromium 惯例：-32601 方法不存在 / -32000 通用服务错误）。 */
export interface CdpError {
  code: number;
  message: string;
}

/**
 * 回包错误文案白名单。**绝不透传 `err.message`**（契约 415）。
 */
export const ERR_TARGET_CLOSED = 'Target closed';
export const ERR_SESSION_DETACHED = 'Session detached';
export const ERR_DISPOSED = 'Bridge disposed';
export const ERR_COMMAND_FAILED = 'Command failed';
export const ERR_TAINTED_BLOCKED = 'Target blocked: secret context tainted';
export const ERR_CONTEXT_DESTROYED = 'Execution context was destroyed.';
export const ERR_CANNOT_FIND_CONTEXT = 'Cannot find context with specified id';

/** 进程内传输在目标 tainted 后硬拒的全部非盲态观测/搜索/外带 CDP 命令。 */
const TAINTED_BLOCKED_CDP_EXACT: ReadonlySet<string> = new Set([
  'Page.captureScreenshot',
  'Page.startScreencast',
  'Page.printToPDF',
  'Page.captureSnapshot',
  'Page.getResourceContent',
  'Page.searchInResource',
  'Page.getNavigationHistory',
  'Network.getResponseBody',
  'Network.getResponseBodyForInterception',
  'Network.getRequestPostData',
  'Network.searchInResponseBody',
  'Network.getCookies',
  'Network.getAllCookies',
  'IO.read',
  'DOM.getOuterHTML',
  'DOM.performSearch',
  'DOM.getSearchResults',
]);

const TAINTED_BLOCKED_CDP_PREFIXES: readonly string[] = [
  'Storage.',
  'DOMStorage.',
  'DOMSnapshot.',
  'IndexedDB.',
  'CacheStorage.',
  'Accessibility.',
  'CSS.',
  'Fetch.',
  'Debugger.',
  'Tracing.',
  'Profiler.',
  'HeapProfiler.',
];

export function isTaintedBlockedCdpMethod(method: string): boolean {
  if (TAINTED_BLOCKED_CDP_EXACT.has(method)) return true;
  for (const prefix of TAINTED_BLOCKED_CDP_PREFIXES) {
    if (method.startsWith(prefix)) return true;
  }
  return false;
}

/** 进程内传输对 tainted 目标的事件脱敏/抑制判定。 */
export function filterTaintedCdpEvent(
  method: string,
  params: unknown,
): { drop: true } | { drop: false; params: unknown } {
  if (
    method === 'Page.screencastFrame' ||
    method.startsWith('Console.') ||
    method === 'Runtime.consoleAPICalled' ||
    method === 'Runtime.exceptionThrown' ||
    method === 'Log.entryAdded' ||
    method === 'Network.requestWillBeSentExtraInfo' ||
    method === 'Network.responseReceivedExtraInfo'
  ) {
    return { drop: true };
  }
  if (method === 'Page.javascriptDialogOpening' && params && typeof params === 'object') {
    return {
      drop: false,
      params: {
        ...(params as Record<string, unknown>),
        message: '',
        defaultPrompt: '',
        url: '',
      },
    };
  }
  if (method === 'Runtime.executionContextCreated' && params && typeof params === 'object') {
    const rec = params as { context?: Record<string, unknown> };
    if (rec.context && typeof rec.context === 'object') {
      return {
        drop: false,
        params: {
          ...rec,
          context: { ...rec.context, origin: '' },
        },
      };
    }
  }
  return { drop: false, params };
}

/** 导航期上下文销毁错误分级（只返回固定协议常量，绝不透传 err.message / URL / token）。 */
export function benignNavigationCdpError(err: unknown): string | undefined {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (/Cannot find context with specified id|Cannot find default execution context/i.test(msg)) {
    return ERR_CANNOT_FIND_CONTEXT;
  }
  if (/Execution context was destroyed|Inspected target navigated or closed/i.test(msg)) {
    return ERR_CONTEXT_DESTROYED;
  }
  return undefined;
}

const RPC_TIMEOUT_DEFAULT_MS = 10_000;

/** 单命令超时表（表驱动，禁止在调用点硬编码 10s）。 */
const RPC_TIMEOUT_MS: Record<string, number> = {
  'Runtime.callFunctionOn': 125_000,
  'Runtime.evaluate': 125_000,
  'Page.captureScreenshot': 20_000,
  'Page.navigate': 15_000,
  'Page.reload': 15_000,
  'DOM.getDocument': 15_000,
  'Accessibility.getFullAXTree': 15_000,
  'HeapProfiler.takeHeapSnapshot': 60_000,
  'HeapProfiler.collectGarbage': 30_000,
  'Profiler.takePreciseCoverage': 30_000,
  'CSS.stopRuleUsageTracking': 20_000,
  'Audits.enable': 15_000,
};

/** 单命令超时上限（导出供测试钉表；调用点不得另写档位）。 */
export function rpcTimeoutMs(method: string): number {
  return RPC_TIMEOUT_MS[method] ?? RPC_TIMEOUT_DEFAULT_MS;
}

/** 状态类命令：超时后必须额外 detach 会话，避免客户端在半初始化会话上继续撞超时。 */
export const STATE_CLASS_METHODS: ReadonlySet<string> = new Set([
  'Target.attachToTarget',
  'Target.attachToBrowserTarget',
  'Target.setAutoAttach',
  'Runtime.enable',
]);

/** 内置浏览器寄宿于用户窗口内，Page.bringToFront 会抢占 OS/输入框焦点（契约 772）。 */
export function isFocusOnlyCdpCommand(method: string): boolean {
  return method === 'Page.bringToFront';
}

/** targetInfo 线型：browserContextId 必须存在（playwright _onAttachedToTarget 有断言）；tainted 目标统一清空 title/url。 */
export function targetInfoOf(t: BuiltinBridgeTarget, redacted = false): Record<string, unknown> {
  return {
    targetId: t.targetId,
    type: 'page',
    title: redacted ? '' : t.title,
    url: redacted ? '' : t.url,
    attached: true,
    canAccessOpener: false,
    browserContextId: 'builtin',
  };
}

export function oopifTargetInfoOf(t: BuiltinOopifTargetInfo, redacted = false): Record<string, unknown> {
  return {
    targetId: t.targetId,
    type: 'iframe',
    title: redacted ? '' : t.title,
    url: redacted ? '' : t.url,
    attached: true,
    canAccessOpener: false,
    browserContextId: t.browserContextId || 'builtin',
  };
}

export function versionPayload(userAgent: string): Record<string, unknown> {
  const chrome = process.versions.chrome ?? '130.0.0.0';
  return {
    protocolVersion: '1.3',
    product: `Chrome/${chrome}`,
    revision: '',
    userAgent,
    jsVersion: process.versions.v8 ?? '',
  };
}

export function captureErrorCode(err: unknown): string | undefined {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const m = STRUCTURED_CAPTURE_ERROR_RE.exec(msg);
  return m && SAFE_CAPTURE_ERROR_CODES.has(m[0]) ? m[0] : undefined;
}

export function parseCaptureClip(
  raw: unknown,
): { x: number; y: number; width: number; height: number; scale?: number } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(L('INVALID_CLIP: clip 必须为对象', 'INVALID_CLIP: clip must be an object'));
  }
  const r = raw as Record<string, unknown>;
  if (
    typeof r.x !== 'number' ||
    typeof r.y !== 'number' ||
    typeof r.width !== 'number' ||
    typeof r.height !== 'number'
  ) {
    throw new Error(
      L(
        'INVALID_CLIP: clip 缺少数值坐标或宽高',
        'INVALID_CLIP: clip is missing numeric coordinates or width/height',
      ),
    );
  }
  if (
    !Number.isFinite(r.x) ||
    !Number.isFinite(r.y) ||
    !Number.isFinite(r.width) ||
    !Number.isFinite(r.height) ||
    r.width <= 0 ||
    r.height <= 0
  ) {
    throw new Error(
      L(
        'INVALID_CLIP: clip 坐标须有限且宽高大于 0',
        'INVALID_CLIP: clip coordinates must be finite with positive width/height',
      ),
    );
  }
  if (
    r.scale !== undefined &&
    (typeof r.scale !== 'number' || !Number.isFinite(r.scale) || r.scale <= 0)
  ) {
    throw new Error(
      L('INVALID_CLIP: clip.scale 必须为正数', 'INVALID_CLIP: clip.scale must be positive'),
    );
  }
  return {
    x: r.x,
    y: r.y,
    width: r.width,
    height: r.height,
    ...(typeof r.scale === 'number' ? { scale: r.scale } : {}),
  };
}

export interface BridgeTargetDiff {
  added: BuiltinBridgeTarget[];
  removed: BuiltinBridgeTarget[];
  infoChanged: BuiltinBridgeTarget[];
}

/** 桥级跨连接共享状态：目标 diff 基线 + 共享页签 screencast 引用计数。 */
export class BuiltinBridgeSharedState {
  private known = new Map<string, BuiltinBridgeTarget>();
  private readonly activeScreencasts = new Map<number, Set<string>>();

  /** setAutoAttach 重放时并入 known（只增不改删）：防止下一次 diff 重复广播 attachedToTarget。 */
  markTargetsKnown(targets: readonly BuiltinBridgeTarget[]): void {
    for (const t of targets) this.known.set(t.targetId, t);
  }

  /** 对最新目标列表计算 added / removed / infoChanged 并更新 diff 基线。 */
  diffTargets(targets: readonly BuiltinBridgeTarget[]): BridgeTargetDiff {
    const next = new Map(targets.map((t) => [t.targetId, t]));
    const added: BuiltinBridgeTarget[] = [];
    const removed: BuiltinBridgeTarget[] = [];
    const infoChanged: BuiltinBridgeTarget[] = [];
    for (const [targetId, t] of next) {
      const prev = this.known.get(targetId);
      if (!prev) added.push(t);
      else if (prev.url !== t.url || prev.title !== t.title) infoChanged.push(t);
    }
    for (const [targetId, t] of this.known) if (!next.has(targetId)) removed.push(t);
    this.known = next;
    return { added, removed, infoChanged };
  }

  clearKnown(): void {
    this.known.clear();
  }

  markScreencastActive(webContentsId: number, sessionKey: string): void {
    let set = this.activeScreencasts.get(webContentsId);
    if (!set) {
      set = new Set();
      this.activeScreencasts.set(webContentsId, set);
    }
    set.add(sessionKey);
  }

  releaseScreencastAndCheckHeld(webContentsId: number, sessionKey: string): boolean {
    const set = this.activeScreencasts.get(webContentsId);
    if (!set) return false;
    set.delete(sessionKey);
    if (set.size === 0) {
      this.activeScreencasts.delete(webContentsId);
      return false;
    }
    return true;
  }

  hasActiveScreencast(webContentsId: number): boolean {
    return (this.activeScreencasts.get(webContentsId)?.size ?? 0) > 0;
  }

  clearScreencastsForWc(webContentsId: number): void {
    this.activeScreencasts.delete(webContentsId);
  }

  clearScreencastKey(sessionKey: string): void {
    for (const [wcId, set] of this.activeScreencasts) {
      if (set.delete(sessionKey) && set.size === 0) {
        this.activeScreencasts.delete(wcId);
      }
    }
  }
}

/** 一个挂接会话（flatten 模型）：browser / page / oopif。 */
export interface BridgeSession {
  id: string;
  kind: 'browser' | 'page' | 'oopif';
  targetId?: string;
  parentId?: string;
  unsub?: () => void;
  unsubOopif?: () => void;
  autoAttachChildren?: boolean;
  oopifTargetSessionId?: string;
  oopifTargetId?: string;
  oopifUrl?: string;
  oopifTitle?: string;
  emittedCtxIds?: Set<number>;
}

/** 桥模型依赖的宿主能力面（解耦 HTTP/WS 传输）。 */
export interface BuiltinBridgeModelHost {
  currentTargets(): BuiltinBridgeTarget[];
  markTargetsKnown(targets: BuiltinBridgeTarget[]): void;
  forward(
    webContentsId: number,
    method: string,
    params: Record<string, unknown>,
    targetSessionId?: string,
  ): Promise<unknown>;
  subscribe(webContentsId: number, cb: (method: string, params: unknown) => void): () => void;
  executionContexts(webContentsId: number, targetSessionId?: string): BuiltinExecutionContext[];
  listOopifTargets(webContentsId: number): BuiltinOopifTargetInfo[];
  subscribeOopif(webContentsId: number, cb: (ev: BuiltinOopifBridgeEvent) => void): () => void;
  capture(webContentsId: number, qualityOrOpts: BuiltinCaptureQualityOrOpts): Promise<string>;
  userAgent(): string;
  markScreencastActive(webContentsId: number, sessionKey: string): void;
  releaseScreencastAndCheckHeld(webContentsId: number, sessionKey: string): boolean;
  hasActiveScreencast(webContentsId: number): boolean;
  clearScreencastsForWc(webContentsId: number): void;
  clearScreencastKey(sessionKey: string): void;
  log?: {
    debug(scope: string, msg: string, data?: Record<string, unknown>): void;
    warn(scope: string, msg: string, data?: Record<string, unknown>): void;
  };
}

/** 传输层向状态机提供的帧回包与在途 RPC 结算接口。 */
export interface BridgeConnectionTransport {
  isAccepting(): boolean;
  isSendable(): boolean;
  send(payload: Record<string, unknown>): void;
  respond(
    id: number,
    result?: Record<string, unknown>,
    error?: CdpError,
    sessionId?: string,
  ): void;
  settleSession(sessionId: string, message: string): void;
}

export interface BuiltinBridgeModelOptions {
  secretRegistry?: SecretContextRegistry;
  /** true = 诊断/测试用 TCP 模式，对所有 tainted 目标与 OOPIF 子目标一律 fail-closed（隐身 + 拒一切命令 + taint 即 detach）。 */
  diagnosticTcp?: boolean;
}

/** 单条客户端连接的纯 CDP 协议 / Target / Session / OOPIF / 回滚状态机。 */
export class BuiltinBridgeModel {
  private readonly sessions = new Map<string, BridgeSession>();
  private autoAttach = false;
  private readonly autoAttached = new Map<string, string>();
  private readonly stateLedger = new CdpSessionLedger();
  private readonly secretRegistry?: SecretContextRegistry;
  private readonly diagnosticTcp: boolean;
  private seq = 0;

  constructor(
    private readonly connId: number,
    private readonly host: BuiltinBridgeModelHost,
    private readonly transport: BridgeConnectionTransport,
    opts?: BuiltinBridgeModelOptions,
  ) {
    this.secretRegistry = opts?.secretRegistry;
    this.diagnosticTcp = opts?.diagnosticTcp === true;
  }

  private isTargetTainted(target: BuiltinBridgeTarget | undefined): boolean {
    return Boolean(
      target?.secretContextId && this.secretRegistry?.isContextTainted(target.secretContextId),
    );
  }

  private isOopifTainted(oopif: BuiltinOopifTargetInfo, parent?: BuiltinBridgeTarget): boolean {
    const ctxId = oopif.secretContextId ?? parent?.secretContextId;
    return Boolean(ctxId && this.secretRegistry?.isContextTainted(ctxId));
  }

  /**
   * 上下文切换为 tainted 时由桥广播：
   * - 诊断 TCP 连接：立即 detach 所有命中 `secretContextId` 的 page/OOPIF 会话并结算在途 RPC；
   * - 进程内连接：立即通知目标元数据已脱敏（清空 title/url），保留盲态操作会话。
   */
  onContextTainted(secretContextId: string): void {
    if (!this.transport.isSendable()) return;
    const targets = this.host.currentTargets().filter((t) => t.secretContextId === secretContextId);
    if (targets.length === 0) return;
    const targetIds = new Set(targets.map((t) => t.targetId));
    if (this.diagnosticTcp) {
      for (const t of targets) {
        const autoSesId = this.autoAttached.get(t.targetId);
        if (autoSesId !== undefined) {
          this.autoAttached.delete(t.targetId);
          this.dropSession(autoSesId, ERR_TAINTED_BLOCKED);
          this.transport.send({
            method: 'Target.detachedFromTarget',
            params: { sessionId: autoSesId, targetId: t.targetId },
          });
        }
      }
      for (const ses of [...this.sessions.values()]) {
        if (!this.sessions.has(ses.id)) continue;
        if (!ses.targetId || !targetIds.has(ses.targetId)) continue;
        this.dropSession(ses.id, ERR_TAINTED_BLOCKED);
        this.transport.send({
          method: 'Target.detachedFromTarget',
          params: { sessionId: ses.id, targetId: ses.oopifTargetId ?? ses.targetId },
          ...(ses.parentId ? { sessionId: ses.parentId } : {}),
        });
      }
      return;
    }
    for (const t of targets) {
      if (this.autoAttached.has(t.targetId)) {
        this.transport.send({
          method: 'Target.targetInfoChanged',
          params: { targetInfo: targetInfoOf(t, true) },
        });
      }
    }
  }

  /** 供单测断言的只读状态视图。 */
  sessionCount(): number {
    return this.sessions.size;
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  autoAttachedSessionId(targetId: string): string | undefined {
    return this.autoAttached.get(targetId);
  }

  /** 分发单条已登记 pending 的 CDP 请求。 */
  dispatchCommand(
    id: number,
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ): Promise<void> {
    if (sessionId !== undefined) {
      const ses = this.sessions.get(sessionId);
      if (!ses) {
        this.transport.respond(
          id,
          undefined,
          { code: -32000, message: 'Session with given id not found' },
          sessionId,
        );
        return Promise.resolve();
      }
      return this.handleSession(ses, id, method, params).catch(() =>
        this.transport.respond(
          id,
          undefined,
          { code: -32000, message: ERR_COMMAND_FAILED },
          sessionId,
        ),
      );
    }
    return this.handleBrowser(undefined, id, method, params).catch(() =>
      this.transport.respond(id, undefined, { code: -32000, message: ERR_COMMAND_FAILED }),
    );
  }

  /** 目标集变化扇出：新目标 auto-attach、消失目标先结算在途再 detach。 */
  onTargets(
    added: BuiltinBridgeTarget[],
    removed: BuiltinBridgeTarget[],
    infoChanged: BuiltinBridgeTarget[],
  ): void {
    if (!this.transport.isAccepting()) return;
    const liveWcs = new Set(this.host.currentTargets().map((t) => t.webContentsId));
    for (const t of removed) {
      if (!liveWcs.has(t.webContentsId)) {
        this.host.clearScreencastsForWc(t.webContentsId);
      }
      if (this.diagnosticTcp && this.isTargetTainted(t)) {
        // 诊断 TCP 对 tainted 目标彻底隐身（不向连接广播 removed）
        const autoSesId = this.autoAttached.get(t.targetId);
        if (autoSesId !== undefined) {
          this.autoAttached.delete(t.targetId);
          this.dropSession(autoSesId, ERR_TAINTED_BLOCKED);
        }
        continue;
      }
      const autoSesId = this.autoAttached.get(t.targetId);
      if (autoSesId !== undefined) {
        this.autoAttached.delete(t.targetId);
        this.dropSession(autoSesId, ERR_TARGET_CLOSED);
        this.transport.send({
          method: 'Target.detachedFromTarget',
          params: { sessionId: autoSesId, targetId: t.targetId },
        });
      }
      for (const ses of [...this.sessions.values()]) {
        if (ses.kind !== 'page' || ses.targetId !== t.targetId) continue;
        this.dropSession(ses.id, ERR_TARGET_CLOSED);
        this.transport.send({
          method: 'Target.detachedFromTarget',
          params: { sessionId: ses.id, targetId: t.targetId },
          ...(ses.parentId ? { sessionId: ses.parentId } : {}),
        });
      }
    }
    if (this.autoAttach) {
      for (const t of added) {
        if (this.diagnosticTcp && this.isTargetTainted(t)) continue;
        this.attachTarget(t, undefined);
      }
    }
    for (const t of infoChanged) {
      if (this.diagnosticTcp && this.isTargetTainted(t)) continue;
      if (this.autoAttached.has(t.targetId)) {
        this.transport.send({
          method: 'Target.targetInfoChanged',
          params: { targetInfo: targetInfoOf(t, this.isTargetTainted(t)) },
        });
      }
    }
  }

  /** 状态类命令超时后的会话收口：摘会话并在父会话上补发 detachedFromTarget。 */
  detachAfterTimeout(sessionId: string): void {
    const ses = this.sessions.get(sessionId);
    if (!ses) return;
    this.dropSession(sessionId);
    this.transport.send({
      method: 'Target.detachedFromTarget',
      params: { sessionId },
      ...(ses.parentId ? { sessionId: ses.parentId } : {}),
    });
  }

  /** 摘会话：递归摘子会话、结算在途命令，并按契约 606 回滚有状态域。 */
  dropSession(sessionId: string, reason = ERR_SESSION_DETACHED): void {
    const ses = this.sessions.get(sessionId);
    if (!ses) return;
    for (const child of [...this.sessions.values()]) {
      if (child.parentId === sessionId) this.dropSession(child.id, reason);
    }
    this.transport.settleSession(sessionId, reason);
    ses.unsub?.();
    ses.unsubOopif?.();
    if (reason !== ERR_TARGET_CLOSED && ses.targetId) {
      const target = this.host.currentTargets().find((t) => t.targetId === ses.targetId);
      this.rollbackBridgeSession(ses, target, true);
    } else {
      const target = ses.targetId
        ? this.host.currentTargets().find((t) => t.targetId === ses.targetId)
        : undefined;
      this.rollbackBridgeSession(ses, target, false);
    }
    this.sessions.delete(sessionId);
    if (ses.targetId && this.autoAttached.get(ses.targetId) === sessionId) {
      this.autoAttached.delete(ses.targetId);
    }
  }

  /** 连接已断后的就地清理（幂等；对存活目标按契约 606 回滚有状态域/仿真）。 */
  dispose(): void {
    const targets = this.host.currentTargets();
    for (const ses of this.sessions.values()) {
      const target = ses.targetId
        ? targets.find((t) => t.targetId === ses.targetId)
        : undefined;
      this.rollbackBridgeSession(ses, target, true);
      ses.unsub?.();
      ses.unsubOopif?.();
    }
    this.stateLedger.clearAll();
    this.sessions.clear();
    this.autoAttached.clear();
  }

  // ------------------------------------------------------------ 浏览器级命令

  private async handleBrowser(
    selfId: string | undefined,
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    switch (method) {
      case 'Browser.getVersion':
        this.transport.respond(id, versionPayload(this.host.userAgent()), undefined, selfId);
        return;
      case 'Browser.setDownloadBehavior':
      case 'Browser.close':
        this.transport.respond(id, {}, undefined, selfId);
        return;
      case 'Target.setAutoAttach': {
        this.autoAttach = true;
        this.transport.respond(id, {}, undefined, selfId);
        const current = this.host.currentTargets();
        for (const t of current) {
          if (this.diagnosticTcp && this.isTargetTainted(t)) continue;
          this.attachTarget(t, selfId);
        }
        this.host.markTargetsKnown(current);
        return;
      }
      case 'Target.getTargets': {
        const current = this.host.currentTargets();
        const targetInfos = current
          .filter((t) => !(this.diagnosticTcp && this.isTargetTainted(t)))
          .map((t) => targetInfoOf(t, this.isTargetTainted(t)));
        this.transport.respond(id, { targetInfos }, undefined, selfId);
        return;
      }
      case 'Target.setDiscoverTargets':
        this.transport.respond(id, {}, undefined, selfId);
        return;
      case 'Target.getTargetInfo':
        this.transport.respond(
          id,
          {
            targetInfo: {
              targetId: 'browser',
              type: 'browser',
              title: '',
              url: '',
              attached: true,
            },
          },
          undefined,
          selfId,
        );
        return;
      case 'Target.attachToBrowserTarget': {
        const ses = this.newSession('browser', undefined, selfId);
        this.transport.respond(id, { sessionId: ses.id }, undefined, selfId);
        return;
      }
      case 'Target.attachToTarget': {
        const targetId = typeof params.targetId === 'string' ? params.targetId : '';
        const target = this.host.currentTargets().find((t) => t.targetId === targetId);
        if (!target || (this.diagnosticTcp && this.isTargetTainted(target))) {
          this.transport.respond(
            id,
            undefined,
            { code: -32000, message: this.diagnosticTcp && target ? ERR_TAINTED_BLOCKED : 'No target with given id' },
            selfId,
          );
          return;
        }
        const ses = this.attachTarget(target, selfId, false);
        this.transport.respond(id, { sessionId: ses.id }, undefined, selfId);
        return;
      }
      case 'Target.detachFromTarget': {
        const sesId = typeof params.sessionId === 'string' ? params.sessionId : '';
        this.dropSession(sesId);
        this.transport.respond(id, {}, undefined, selfId);
        return;
      }
      case 'Target.closeTarget':
        this.transport.respond(id, { success: false }, undefined, selfId);
        return;
      case 'Target.createTarget':
        this.transport.respond(
          id,
          undefined,
          { code: -32000, message: 'Target.createTarget unsupported on builtin browser bridge' },
          selfId,
        );
        return;
      default:
        if (method.startsWith('Browser.') || method.startsWith('Target.')) {
          this.transport.respond(id, {}, undefined, selfId);
          return;
        }
        this.transport.respond(
          id,
          undefined,
          { code: -32601, message: `'${method}' wasn't found` },
          selfId,
        );
    }
  }

  // ------------------------------------------------------------ 页面与 OOPIF 命令

  private ackIfFocusOnlyCommand(ses: BridgeSession, id: number, method: string): boolean {
    if (!isFocusOnlyCdpCommand(method)) return false;
    this.transport.respond(id, {}, undefined, ses.id);
    return true;
  }

  private async handleOopifSession(
    ses: BridgeSession,
    target: BuiltinBridgeTarget,
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const tainted = this.isTargetTainted(target);
    if (this.diagnosticTcp && tainted) {
      this.transport.respond(id, undefined, { code: -32000, message: ERR_TAINTED_BLOCKED }, ses.id);
      return;
    }
    if (!this.diagnosticTcp && tainted && isTaintedBlockedCdpMethod(method)) {
      this.transport.respond(id, undefined, { code: -32000, message: ERR_TAINTED_BLOCKED }, ses.id);
      return;
    }
    if (method === 'Target.getTargetInfo') {
      this.transport.respond(
        id,
        {
          targetInfo: oopifTargetInfoOf(
            {
              sessionId: ses.oopifTargetSessionId ?? ses.id,
              targetId: ses.oopifTargetId ?? ses.id,
              type: 'iframe',
              url: ses.oopifUrl ?? '',
              title: ses.oopifTitle ?? '',
            },
            tainted,
          ),
        },
        undefined,
        ses.id,
      );
      return;
    }
    if (method === 'Runtime.enable') {
      return this.forwardRuntimeEnable(ses, target, id, params, ses.oopifTargetSessionId);
    }
    if (method === 'Target.closeTarget') {
      this.transport.respond(id, { success: false }, undefined, ses.id);
      return;
    }
    if (method.startsWith('Target.')) {
      this.transport.respond(id, {}, undefined, ses.id);
      return;
    }
    if (this.ackIfFocusOnlyCommand(ses, id, method)) return;
    try {
      await this.forwardTrackedCommand(ses, target, id, method, params, ses.oopifTargetSessionId);
    } catch {
      this.host.log?.warn('browser.host', 'cdp oopif command failed', { method });
      this.transport.respond(
        id,
        undefined,
        { code: -32000, message: ERR_COMMAND_FAILED },
        ses.id,
      );
    }
  }

  private async handleSession(
    ses: BridgeSession,
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    if (ses.kind === 'browser') return this.handleBrowser(ses.id, id, method, params);
    const target = this.host.currentTargets().find((t) => t.targetId === ses.targetId);
    if (!target) {
      this.transport.respond(
        id,
        undefined,
        { code: -32000, message: ERR_TARGET_CLOSED },
        ses.id,
      );
      return;
    }
    if (ses.kind === 'oopif') {
      return this.handleOopifSession(ses, target, id, method, params);
    }
    const tainted = this.isTargetTainted(target);
    if (this.diagnosticTcp && tainted) {
      this.transport.respond(id, undefined, { code: -32000, message: ERR_TAINTED_BLOCKED }, ses.id);
      return;
    }
    if (!this.diagnosticTcp && tainted && isTaintedBlockedCdpMethod(method)) {
      this.transport.respond(id, undefined, { code: -32000, message: ERR_TAINTED_BLOCKED }, ses.id);
      return;
    }
    if (method === 'Target.getTargetInfo') {
      this.transport.respond(id, { targetInfo: targetInfoOf(target, tainted) }, undefined, ses.id);
      return;
    }
    if (method === 'Target.setAutoAttach') {
      const enable = params.autoAttach !== false;
      ses.autoAttachChildren = enable;
      this.transport.respond(id, {}, undefined, ses.id);
      if (enable) {
        if (!ses.unsubOopif) {
          ses.unsubOopif = this.host.subscribeOopif(target.webContentsId, (ev) => {
            this.handleOopifEvent(ses, ev);
          });
        }
        for (const oopif of this.host.listOopifTargets(target.webContentsId)) {
          this.attachOopifChild(ses, oopif);
        }
      }
      return;
    }
    if (method.startsWith('Target.')) {
      this.transport.respond(id, {}, undefined, ses.id);
      return;
    }
    if (this.ackIfFocusOnlyCommand(ses, id, method)) return;
    if (method === 'Runtime.enable') {
      return this.forwardRuntimeEnable(ses, target, id, params);
    }
    if (method === 'Page.captureScreenshot') {
      const genBefore = this.secretRegistry?.taintedGeneration() ?? 0;
      try {
        const format =
          params.format === 'png' || params.format === 'webp' ? params.format : undefined;
        const quality =
          typeof params.quality === 'number'
            ? params.quality
            : format === 'webp'
              ? 80
              : 50;
        const clip = params.clip !== undefined ? parseCaptureClip(params.clip) : undefined;
        const captureBeyondViewport = params.captureBeyondViewport === true;
        const fullPage = params.__csFullPage === true;
        const scaleMode = params.__csScaleMode === 'device' ? 'device' : undefined;
        const fromSurface =
          typeof params.fromSurface === 'boolean' ? params.fromSurface : undefined;
        const data =
          format || clip || captureBeyondViewport || fullPage || scaleMode || fromSurface !== undefined
            ? await this.host.capture(target.webContentsId, {
                ...(format !== 'png' ? { quality } : {}),
                ...(format ? { format } : {}),
                ...(clip ? { clip } : {}),
                ...(captureBeyondViewport ? { captureBeyondViewport: true } : {}),
                ...(fullPage ? { fullPage: true } : {}),
                ...(scaleMode ? { scaleMode } : {}),
                ...(fromSurface !== undefined ? { fromSurface } : {}),
              })
            : await this.host.capture(target.webContentsId, quality);
        if (
          this.isTargetTainted(target) ||
          (this.secretRegistry !== undefined &&
            Boolean(target.secretContextId) &&
            genBefore !== this.secretRegistry.taintedGeneration())
        ) {
          this.transport.respond(id, undefined, { code: -32000, message: ERR_TAINTED_BLOCKED }, ses.id);
          return;
        }
        this.transport.respond(id, { data }, undefined, ses.id);
      } catch (err) {
        this.host.log?.warn('browser.host', 'cdp command failed', { method: 'Page.captureScreenshot' });
        const code = captureErrorCode(err);
        this.transport.respond(
          id,
          undefined,
          { code: -32000, message: code ?? ERR_COMMAND_FAILED },
          ses.id,
        );
      }
      return;
    }
    try {
      await this.forwardTrackedCommand(ses, target, id, method, params);
    } catch (err) {
      this.respondForwardError(id, ses.id, method, err);
    }
  }

  private screencastKey(sessionId: string): string {
    return `${this.connId}:${sessionId}`;
  }

  private async forwardTrackedCommand(
    ses: BridgeSession,
    target: BuiltinBridgeTarget,
    id: number,
    method: string,
    params: Record<string, unknown>,
    targetSessionId?: string,
  ): Promise<void> {
    const genBefore = this.secretRegistry?.taintedGeneration() ?? 0;
    const key = this.screencastKey(ses.id);
    if (!targetSessionId && method === 'Page.stopScreencast') {
      const stillHeld = this.host.releaseScreencastAndCheckHeld(target.webContentsId, key);
      if (stillHeld) {
        this.stateLedger.recordCommand(ses.id, method, params);
        this.transport.respond(id, {}, undefined, ses.id);
        return;
      }
    }
    const result = await this.host.forward(
      target.webContentsId,
      method,
      params,
      targetSessionId,
    );
    const lateTaint =
      Boolean(target.secretContextId) &&
      (this.isTargetTainted(target) ||
        (this.secretRegistry !== undefined && genBefore !== this.secretRegistry.taintedGeneration()));
    if (lateTaint && (this.diagnosticTcp || isTaintedBlockedCdpMethod(method))) {
      // 跨 taint（含期间 taint→release）迟到响应绝不透出且绝不记入 stateLedger
      const lateCmds = rollbackCommandsForSingle(method, params);
      for (const cmd of lateCmds) {
        void withTimeout(
          this.host.forward(target.webContentsId, cmd.method, cmd.params, targetSessionId),
          1_500,
          `${cmd.method} late taint rollback timeout`,
        ).catch(() => undefined);
      }
      this.transport.respond(id, undefined, { code: -32000, message: ERR_TAINTED_BLOCKED }, ses.id);
      return;
    }
    if (!this.transport.isAccepting() || !this.sessions.has(ses.id)) {
      const lateCmds = rollbackCommandsForSingle(method, params);
      for (const cmd of lateCmds) {
        if (
          cmd.method === 'Page.stopScreencast' &&
          !targetSessionId &&
          this.host.hasActiveScreencast(target.webContentsId)
        ) {
          continue;
        }
        void withTimeout(
          this.host.forward(target.webContentsId, cmd.method, cmd.params, targetSessionId),
          1_500,
          `${cmd.method} late rollback timeout`,
        ).catch(() => undefined);
      }
      return;
    }
    if (!targetSessionId && method === 'Page.startScreencast') {
      this.host.markScreencastActive(target.webContentsId, key);
    }
    if (method === 'Runtime.disable') {
      ses.emittedCtxIds?.clear();
    }
    this.stateLedger.recordCommand(ses.id, method, params);
    this.transport.respond(id, (result ?? {}) as Record<string, unknown>, undefined, ses.id);
  }

  private rollbackBridgeSession(
    ses: BridgeSession,
    target: BuiltinBridgeTarget | undefined,
    forwardRollback: boolean,
  ): void {
    const key = this.screencastKey(ses.id);
    if (!forwardRollback || !target) {
      this.stateLedger.takeRollbackCommands(ses.id);
      if (!ses.oopifTargetSessionId) {
        if (target) this.host.releaseScreencastAndCheckHeld(target.webContentsId, key);
        else this.host.clearScreencastKey(key);
      }
      return;
    }
    void this.stateLedger.rollbackSession(ses.id, (m, p) => {
      if (m === 'Page.stopScreencast' && !ses.oopifTargetSessionId) {
        if (this.host.releaseScreencastAndCheckHeld(target.webContentsId, key)) {
          return Promise.resolve({});
        }
      }
      return this.host.forward(target.webContentsId, m, p, ses.oopifTargetSessionId);
    });
  }

  private emitSessionEvent(ses: BridgeSession, method: string, params: unknown): void {
    if (!this.transport.isSendable() || !this.sessions.has(ses.id)) return;
    let outParams = params;
    if (ses.targetId && this.secretRegistry) {
      const target = this.host.currentTargets().find((t) => t.targetId === ses.targetId);
      if (this.isTargetTainted(target)) {
        if (this.diagnosticTcp) return;
        const filtered = filterTaintedCdpEvent(method, params);
        if (filtered.drop) return;
        outParams = filtered.params;
      }
    }
    if (method === 'Runtime.executionContextCreated') {
      const ctxId = (outParams as { context?: { id?: unknown } } | undefined)?.context?.id;
      if (typeof ctxId === 'number') {
        if (ses.emittedCtxIds?.has(ctxId)) return;
        (ses.emittedCtxIds ??= new Set()).add(ctxId);
      }
    } else if (method === 'Runtime.executionContextDestroyed') {
      const ctxId = (outParams as { executionContextId?: unknown } | undefined)?.executionContextId;
      if (typeof ctxId === 'number') ses.emittedCtxIds?.delete(ctxId);
    } else if (method === 'Runtime.executionContextsCleared') {
      ses.emittedCtxIds?.clear();
    }
    this.transport.send({ method, params: outParams, sessionId: ses.id });
  }

  private async forwardRuntimeEnable(
    ses: BridgeSession,
    target: BuiltinBridgeTarget,
    id: number,
    params: Record<string, unknown>,
    targetSessionId?: string,
  ): Promise<void> {
    const genBefore = this.secretRegistry?.taintedGeneration() ?? 0;
    const checkRuntimeEnableClean = (): boolean => {
      if (!this.transport.isAccepting() || !this.sessions.has(ses.id)) return false;
      // 仅对诊断 TCP 连接在 tainted/跨代时硬拒 Runtime.enable；进程内传输需保留盲态 Playwright 驱动
      // （`click`/`fill`/`press_key` 含跨站 OOPIF），并通过 `filterTaintedCdpEvent` 脱敏上下文事件。
      if (
        this.diagnosticTcp &&
        this.secretRegistry &&
        (this.isTargetTainted(target) ||
          (target.secretContextId !== undefined &&
            this.secretRegistry.taintedGeneration() !== genBefore))
      ) {
        this.transport.respond(
          id,
          undefined,
          { code: -32000, message: ERR_TAINTED_BLOCKED },
          ses.id,
        );
        return false;
      }
      return true;
    };
    try {
      const cached = this.host.executionContexts(target.webContentsId, targetSessionId);
      if (cached.length > 0) {
        const result = await this.host.forward(
          target.webContentsId,
          'Runtime.enable',
          params,
          targetSessionId,
        );
        if (!checkRuntimeEnableClean()) return;
        const latest = this.host.executionContexts(target.webContentsId, targetSessionId);
        for (const ctx of latest) {
          this.emitSessionEvent(ses, 'Runtime.executionContextCreated', { context: ctx });
        }
        this.transport.respond(
          id,
          (result ?? {}) as Record<string, unknown>,
          undefined,
          ses.id,
        );
      } else {
        if (!targetSessionId) {
          await this.host.forward(target.webContentsId, 'Runtime.disable', {});
          if (!checkRuntimeEnableClean()) return;
        }
        const result = await this.host.forward(
          target.webContentsId,
          'Runtime.enable',
          params,
          targetSessionId,
        );
        if (!checkRuntimeEnableClean()) return;
        this.transport.respond(
          id,
          (result ?? {}) as Record<string, unknown>,
          undefined,
          ses.id,
        );
      }
    } catch (err) {
      this.respondForwardError(id, ses.id, 'Runtime.enable', err);
    }
  }

  private respondForwardError(
    id: number,
    sessionId: string,
    method: string,
    err: unknown,
  ): void {
    const benign = benignNavigationCdpError(err);
    if (benign) {
      this.host.log?.debug('browser.host', 'cdp context gone during navigation', { method });
      this.transport.respond(id, undefined, { code: -32000, message: benign }, sessionId);
      return;
    }
    this.host.log?.warn('browser.host', 'cdp command failed', { method });
    this.transport.respond(
      id,
      undefined,
      { code: -32000, message: ERR_COMMAND_FAILED },
      sessionId,
    );
  }

  private newSession(
    kind: BridgeSession['kind'],
    targetId: string | undefined,
    parentId: string | undefined,
  ): BridgeSession {
    const ses: BridgeSession = { id: `cs-${++this.seq}`, kind, targetId, parentId };
    this.sessions.set(ses.id, ses);
    return ses;
  }

  private attachTarget(
    target: BuiltinBridgeTarget,
    parentId: string | undefined,
    announce = true,
  ): BridgeSession {
    if (announce) {
      const existingId = this.autoAttached.get(target.targetId);
      const existing = existingId ? this.sessions.get(existingId) : undefined;
      if (existing) return existing;
    }
    const ses = this.newSession('page', target.targetId, parentId);
    ses.unsub = this.host.subscribe(target.webContentsId, (method, params) => {
      this.emitSessionEvent(ses, method, params);
    });
    if (announce) {
      this.autoAttached.set(target.targetId, ses.id);
      this.transport.send({
        method: 'Target.attachedToTarget',
        params: {
          targetInfo: targetInfoOf(target, this.isTargetTainted(target)),
          sessionId: ses.id,
          waitingForDebugger: false,
        },
      });
    }
    return ses;
  }

  private attachOopifChild(parent: BridgeSession, oopif: BuiltinOopifTargetInfo): void {
    if (!parent.autoAttachChildren || !this.transport.isSendable()) return;
    const parentTarget = parent.targetId
      ? this.host.currentTargets().find((t) => t.targetId === parent.targetId)
      : undefined;
    const tainted = this.isOopifTainted(oopif, parentTarget);
    if (this.diagnosticTcp && tainted) return;
    for (const existing of this.sessions.values()) {
      if (
        existing.kind === 'oopif' &&
        existing.parentId === parent.id &&
        existing.oopifTargetSessionId === oopif.sessionId
      ) {
        return;
      }
    }
    const child = this.newSession('oopif', parent.targetId, parent.id);
    child.oopifTargetSessionId = oopif.sessionId;
    child.oopifTargetId = oopif.targetId;
    child.oopifUrl = oopif.url;
    child.oopifTitle = oopif.title;
    this.transport.send({
      method: 'Target.attachedToTarget',
      params: {
        targetInfo: oopifTargetInfoOf(oopif, tainted),
        sessionId: child.id,
        waitingForDebugger: false,
      },
      sessionId: parent.id,
    });
  }

  private handleOopifEvent(parent: BridgeSession, ev: BuiltinOopifBridgeEvent): void {
    if (!this.transport.isSendable() || !this.sessions.has(parent.id)) return;
    if (ev.kind === 'attached') {
      this.attachOopifChild(parent, ev.target);
      return;
    }
    if (ev.kind === 'detached') {
      for (const child of [...this.sessions.values()]) {
        if (
          child.kind === 'oopif' &&
          child.parentId === parent.id &&
          child.oopifTargetSessionId === ev.target.sessionId
        ) {
          this.dropSession(child.id, ERR_TARGET_CLOSED);
          this.transport.send({
            method: 'Target.detachedFromTarget',
            params: {
              sessionId: child.id,
              targetId: child.oopifTargetId ?? ev.target.targetId,
            },
            sessionId: parent.id,
          });
        }
      }
      return;
    }
    for (const child of this.sessions.values()) {
      if (
        child.kind === 'oopif' &&
        child.parentId === parent.id &&
        child.oopifTargetSessionId === ev.targetSessionId
      ) {
        this.emitSessionEvent(child, ev.method, ev.params);
        break;
      }
    }
  }
}
