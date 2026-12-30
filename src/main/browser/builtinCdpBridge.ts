/**
 * 内置浏览器 CDP 桥传输层（Step 2.5a + Wave 4 Step 4.1 Channel F）：
 * - 生产 builtin 宿主唯一走 `createInProcessTransport()` 零 TCP 进程内 `ConnectOverCDPTransport`：
 *   直接收发 JS 对象（零 JSON 编解码）、全量 `onmessage`/`onclose` 走单一 FIFO 队列 + `queueMicrotask`
 *   异步派发（绝不走同步快路径，保证 Playwright `CRSession.send` 先登记回调且 `flushPending` 先于 `onclose`）、
 *   `onmessage`/`onclose` setter 忽略非函数置空；
 * - 保留的诊断/测试用 TCP `start()` 仅作显式 opt-in 入口：
 *   每实例随机 256-bit `authToken`（仅认 `Authorization: Bearer` / `x-devtools-auth-token`，禁 `?token=` query）、
 *   硬拒携带任意 `Origin` 头、精确解析 `pathname`、对 tainted 目标及 OOPIF 一律 fail-closed（隐身 + 拒一切命令 + taint 即 detach）；
 * - 协议状态机单一真源在 `builtinBridgeModel.ts`；本文件不 import electron。
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Socket } from 'node:net';

import { WebSocket, WebSocketServer } from 'ws';

import type { SecretContextRegistry } from '../infra/secretContextRegistry';
import { log } from '../log/logger';
import { withTimeout } from '../util/async';
import {
  BuiltinBridgeModel,
  BuiltinBridgeSharedState,
  ERR_DISPOSED,
  STATE_CLASS_METHODS,
  rpcTimeoutMs,
  targetInfoOf,
  type BuiltinBridgeBackend,
  type BuiltinBridgeTarget,
  type BuiltinCaptureQualityOrOpts,
  type BuiltinExecutionContext,
  type BuiltinOopifBridgeEvent,
  type BuiltinOopifTargetInfo,
  type CdpError,
} from './builtinBridgeModel';
import type { ConnectOverCDPTransport } from './connection/devtoolsAuth';

export {
  ERR_TAINTED_BLOCKED,
  isTaintedBlockedCdpMethod,
  rpcTimeoutMs,
  type BuiltinBridgeBackend,
  type BuiltinBridgeTarget,
  type BuiltinExecutionContext,
  type BuiltinOopifBridgeEvent,
  type BuiltinOopifTargetInfo,
} from './builtinBridgeModel';

/** 在途 RPC：入站即登记，终态帧（成功/失败/超时/关停）只发一次。 */
interface PendingRpc {
  sessionId: string | undefined;
  method: string;
  timer: ReturnType<typeof setTimeout>;
}

/** 内部抽象单条连接（WS 诊断连接与进程内传输连接共用统一超时与协议状态机）。 */
interface BridgeConnLike {
  onTargets(
    added: BuiltinBridgeTarget[],
    removed: BuiltinBridgeTarget[],
    infoChanged: BuiltinBridgeTarget[],
  ): void;
  onContextTainted(secretContextId: string): void;
  flushPending(reason: string): void;
  closeAfterFlush(): Promise<void>;
  dispose(): void;
}

class BridgeConnBase implements BridgeConnLike {
  private static nextConnId = 0;
  protected readonly connId = ++BridgeConnBase.nextConnId;
  protected readonly pending = new Map<number, PendingRpc>();
  protected accepting = true;
  protected sendable = true;
  protected readonly model: BuiltinBridgeModel;

  constructor(
    bridge: BuiltinCdpBridge,
    private readonly emitFrame: (payload: Record<string, unknown>) => void,
    opts?: { secretRegistry?: SecretContextRegistry; diagnosticTcp?: boolean },
  ) {
    this.model = new BuiltinBridgeModel(
      this.connId,
      bridge,
      {
        isAccepting: () => this.accepting,
        isSendable: () => this.sendable,
        send: (payload) => this.send(payload),
        respond: (id, result, error, sessionId) => this.respond(id, result, error, sessionId),
        settleSession: (sessionId, message) => this.settleSession(sessionId, message),
      },
      opts,
    );
  }

  handleObject(msg: unknown): void {
    if (!this.accepting || !msg || typeof msg !== 'object') return;
    const raw = msg as {
      id?: unknown;
      method?: unknown;
      params?: unknown;
      sessionId?: unknown;
    };
    if (typeof raw.id !== 'number' || typeof raw.method !== 'string') return;
    const id = raw.id;
    const method = raw.method;
    const params =
      raw.params && typeof raw.params === 'object' && !Array.isArray(raw.params)
        ? (raw.params as Record<string, unknown>)
        : {};
    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : undefined;
    if (this.pending.has(id)) return;
    this.beginRpc(id, sessionId, method);
    void this.model.dispatchCommand(id, method, params, sessionId);
  }

  handleRaw(raw: string): void {
    if (!this.accepting) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    this.handleObject(parsed);
  }

  onTargets(
    added: BuiltinBridgeTarget[],
    removed: BuiltinBridgeTarget[],
    infoChanged: BuiltinBridgeTarget[],
  ): void {
    this.model.onTargets(added, removed, infoChanged);
  }

  onContextTainted(secretContextId: string): void {
    this.model.onContextTainted(secretContextId);
  }

  flushPending(reason: string): void {
    this.accepting = false;
    for (const [id, p] of [...this.pending]) {
      this.respond(id, undefined, { code: -32000, message: reason }, p.sessionId);
    }
  }

  closeAfterFlush(): Promise<void> {
    this.flushPending(ERR_DISPOSED);
    this.dispose();
    return Promise.resolve();
  }

  dispose(): void {
    this.accepting = false;
    this.sendable = false;
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
    this.model.dispose();
  }

  private beginRpc(id: number, sessionId: string | undefined, method: string): void {
    const timeout = rpcTimeoutMs(method);
    const timer = setTimeout(() => {
      this.respond(
        id,
        undefined,
        { code: -32000, message: `${method} timed out after ${timeout}ms` },
        sessionId,
      );
      if (STATE_CLASS_METHODS.has(method) && sessionId !== undefined) {
        this.model.detachAfterTimeout(sessionId);
      }
    }, timeout);
    timer.unref?.();
    this.pending.set(id, { sessionId, method, timer });
  }

  private settleSession(sessionId: string, message: string): void {
    for (const [id, p] of [...this.pending]) {
      if (p.sessionId === sessionId) {
        this.respond(id, undefined, { code: -32000, message }, sessionId);
      }
    }
  }

  private respond(
    id: number,
    result?: Record<string, unknown>,
    error?: CdpError,
    sessionId?: string,
  ): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    this.send(
      error
        ? { id, error, ...(sessionId !== undefined ? { sessionId } : {}) }
        : { id, result: result ?? {}, ...(sessionId !== undefined ? { sessionId } : {}) },
    );
  }

  protected send(payload: Record<string, unknown>): void {
    if (!this.sendable) return;
    this.emitFrame(payload);
  }
}

/** 诊断/测试用 WS 连接外壳（strict `diagnosticTcp: true`）。 */
class WsBridgeConn extends BridgeConnBase {
  private closing: Promise<void> | undefined;

  constructor(
    bridge: BuiltinCdpBridge,
    private readonly ws: WebSocket,
    secretRegistry?: SecretContextRegistry,
  ) {
    super(
      bridge,
      (payload) => {
        try {
          ws.send(JSON.stringify(payload));
        } catch {
          /* 连接已断：dispose 随 close 事件收尾 */
        }
      },
      { secretRegistry, diagnosticTcp: true },
    );
  }

  override closeAfterFlush(): Promise<void> {
    if (this.closing) return this.closing;
    this.flushPending(ERR_DISPOSED);
    this.sendable = false;
    const ws = this.ws;
    this.closing = (async () => {
      await new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try { ws.terminate(); } catch { /* 已断 */ }
          finish();
        }, 250);
        timer.unref?.();
        ws.once('close', finish);
        try { ws.close(1001, 'bridge stopped'); } catch { finish(); }
      });
      this.dispose();
    })();
    return this.closing;
  }
}

type InProcessQueuedEvent =
  | { kind: 'message'; data: object }
  | { kind: 'close'; reason?: string };

/**
 * 生产零 TCP 进程内 `ConnectOverCDPTransport` 连接（Channel F）：
 * - 直接传递 JS 对象，零 JSON 编解码、零 TCP 端口；
 * - 所有 `onmessage` 帧与 `onclose` 通知一律入单一 FIFO 队列经 `queueMicrotask` 异步派发
 *   （即便进入活跃态亦严禁同步派发，保证 Playwright `CRSession.send` 先写 `_callbacks` 且
 *   `bridge.stop()` 的 `flushPending` 恒先于单次 `onclose` 到达）；
 * - `onmessage` / `onclose` setter 忽略非函数赋值（防止 `CRConnection._onClose` 置空丢排空队列）。
 */
class InProcessBridgeConn extends BridgeConnBase {
  private readonly queue: InProcessQueuedEvent[] = [];
  private onmessageFn: ((message: object) => void) | undefined;
  private oncloseFn: ((reason?: string) => void) | undefined;
  private drainScheduled = false;
  private closed = false;
  private closeQueued = false;
  private closeNotified = false;
  readonly transport: ConnectOverCDPTransport & { isClosed(): boolean };

  constructor(
    bridge: BuiltinCdpBridge,
    private readonly onRemoved: () => void,
    secretRegistry?: SecretContextRegistry,
  ) {
    super(
      bridge,
      (payload) => {
        if (this.closeQueued || this.closeNotified) return;
        this.queue.push({ kind: 'message', data: payload });
        this.scheduleDrain();
      },
      { secretRegistry, diagnosticTcp: false },
    );
    const self = this;
    this.transport = {
      send(message: object): void {
        if (self.closed || self.closeQueued) {
          throw new Error('In-process builtin CDP transport is closed');
        }
        self.handleObject(message);
      },
      close(): void {
        self.closeFromConsumer('transport-closed');
      },
      isClosed(): boolean {
        return self.closed || self.closeQueued;
      },
      get onmessage(): ((message: object) => void) | undefined {
        return self.onmessageFn;
      },
      set onmessage(fn: ((message: object) => void) | undefined) {
        if (typeof fn !== 'function') return;
        self.onmessageFn = fn;
        self.scheduleDrain();
      },
      get onclose(): ((reason?: string) => void) | undefined {
        return self.oncloseFn;
      },
      set onclose(fn: ((reason?: string) => void) | undefined) {
        if (typeof fn !== 'function') return;
        self.oncloseFn = fn;
        self.scheduleDrain();
      },
    };
  }

  private scheduleDrain(): void {
    if (this.drainScheduled || this.closeNotified) return;
    if (!this.onmessageFn && !this.oncloseFn) return;
    this.drainScheduled = true;
    queueMicrotask(() => this.drain());
  }

  private drain(): void {
    this.drainScheduled = false;
    while (this.queue.length > 0) {
      if (this.closeNotified) {
        this.queue.length = 0;
        return;
      }
      const next = this.queue[0]!;
      if (next.kind === 'message') {
        if (!this.onmessageFn) return;
        this.queue.shift();
        try {
          this.onmessageFn(next.data);
        } catch {
          /* 单帧消费异常不得中断 FIFO 排空 */
        }
      } else {
        if (!this.oncloseFn) return;
        this.queue.shift();
        this.closeNotified = true;
        this.closed = true;
        try {
          this.oncloseFn(next.reason);
        } catch {
          /* ignore */
        }
        this.queue.length = 0;
        return;
      }
    }
  }

  private enqueueCloseOnce(reason?: string): void {
    if (this.closeQueued) return;
    this.closeQueued = true;
    this.closed = true;
    this.sendable = false;
    this.queue.push({ kind: 'close', reason });
    this.scheduleDrain();
  }

  private closeFromConsumer(reason: string): void {
    if (this.closed && this.closeQueued) return;
    this.flushPending(reason);
    this.dispose();
    this.enqueueCloseOnce(reason);
    this.onRemoved();
  }

  override closeAfterFlush(): Promise<void> {
    // 先把全部在途 RPC 终态帧压入 FIFO 队列，再压入单次 onclose，最后做本地资源清理
    this.flushPending(ERR_DISPOSED);
    this.enqueueCloseOnce(ERR_DISPOSED);
    this.dispose();
    return Promise.resolve();
  }
}

function constantTimeTokenEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function parseDiagnosticPathname(rawUrl: string | undefined): { pathname: string; hasQuery: boolean } | null {
  try {
    const parsed = new URL(rawUrl ?? '/', 'http://127.0.0.1');
    return {
      pathname: parsed.pathname,
      hasQuery: parsed.search.length > 0,
    };
  } catch {
    return null;
  }
}

/** 诊断 TCP 鉴权：硬拒任何 `Origin` 头、禁止任意查询串（含 `?token=`）、拒绝冲突重复鉴权头、严格校验 256-bit Bearer Token。 */
function isAuthorizedDiagnosticRequest(req: IncomingMessage, expectedToken: string): boolean {
  if (req.headers.origin !== undefined) return false;
  const parsed = parseDiagnosticPathname(req.url);
  if (!parsed || parsed.hasQuery) return false;
  const tokens: string[] = [];
  const authHeader = req.headers.authorization;
  if (authHeader !== undefined) {
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return false;
    const t = authHeader.slice('Bearer '.length).trim();
    if (!t) return false;
    tokens.push(t);
  }
  const devtoolsHeader = req.headers['x-devtools-auth-token'];
  if (devtoolsHeader !== undefined) {
    if (typeof devtoolsHeader !== 'string') return false;
    const t = devtoolsHeader.trim();
    if (!t) return false;
    tokens.push(t);
  }
  if (tokens.length === 0) return false;
  return tokens.every((t) => constantTimeTokenEquals(t, expectedToken));
}

export interface BuiltinCdpBridgeOptions {
  secretRegistry?: SecretContextRegistry;
}

export class BuiltinCdpBridge {
  readonly log = log;
  /** 仅用于显式 opt-in 诊断/测试 TCP 模式的 256-bit Bearer Token（生产零 TCP 不监听端口）。 */
  readonly authToken: string = randomBytes(32).toString('hex');
  private http: Server | undefined;
  private wss: WebSocketServer | undefined;
  private readonly conns = new Set<BridgeConnLike>();
  private readonly sharedState = new BuiltinBridgeSharedState();
  private readonly secretRegistry?: SecretContextRegistry;
  private unsubTaint?: () => void;
  private port = 0;
  private lifecycle = 0;
  private starting: Promise<number> | undefined;
  private stopping: Promise<void> | undefined;
  private readonly sockets = new Set<Socket>();

  constructor(
    private readonly backend: BuiltinBridgeBackend,
    opts?: BuiltinCdpBridgeOptions,
  ) {
    this.secretRegistry = opts?.secretRegistry;
    this.ensureTaintSubscribed();
  }

  private ensureTaintSubscribed(): void {
    if (!this.secretRegistry || this.unsubTaint) return;
    this.unsubTaint = this.secretRegistry.onTainted((ctxId) => {
      for (const conn of [...this.conns]) {
        conn.onContextTainted(ctxId);
      }
    });
  }

  markScreencastActive(webContentsId: number, sessionKey: string): void {
    this.sharedState.markScreencastActive(webContentsId, sessionKey);
  }

  releaseScreencastAndCheckHeld(webContentsId: number, sessionKey: string): boolean {
    return this.sharedState.releaseScreencastAndCheckHeld(webContentsId, sessionKey);
  }

  hasActiveScreencast(webContentsId: number): boolean {
    return this.sharedState.hasActiveScreencast(webContentsId);
  }

  clearScreencastsForWc(webContentsId: number): void {
    this.sharedState.clearScreencastsForWc(webContentsId);
  }

  clearScreencastKey(sessionKey: string): void {
    this.sharedState.clearScreencastKey(sessionKey);
  }

  userAgent(): string {
    return this.backend.userAgent();
  }

  get listeningPort(): number {
    return this.port;
  }

  currentTargets(): BuiltinBridgeTarget[] {
    return this.backend.listTargets();
  }

  forward(
    webContentsId: number,
    method: string,
    params: Record<string, unknown>,
    targetSessionId?: string,
  ): Promise<unknown> {
    return targetSessionId
      ? this.backend.sendCdp(webContentsId, method, params, targetSessionId)
      : this.backend.sendCdp(webContentsId, method, params);
  }

  subscribe(webContentsId: number, cb: (method: string, params: unknown) => void): () => void {
    return this.backend.onCdpEvent(webContentsId, cb);
  }

  executionContexts(webContentsId: number, targetSessionId?: string): BuiltinExecutionContext[] {
    return this.backend.getExecutionContexts?.(webContentsId, targetSessionId) ?? [];
  }

  listOopifTargets(webContentsId: number): BuiltinOopifTargetInfo[] {
    return this.backend.listOopifTargets?.(webContentsId) ?? [];
  }

  subscribeOopif(webContentsId: number, cb: (ev: BuiltinOopifBridgeEvent) => void): () => void {
    return this.backend.onOopifEvent?.(webContentsId, cb) ?? (() => undefined);
  }

  capture(webContentsId: number, qualityOrOpts: BuiltinCaptureQualityOrOpts): Promise<string> {
    return this.backend.captureJpeg(webContentsId, qualityOrOpts);
  }

  /**
   * 生产 builtin 模式唯一连接通道：创建零 TCP 进程内 `ConnectOverCDPTransport`。
   * 不启动 HTTP/WS 端口，直接走统一 FIFO `queueMicrotask` 对象传递。
   */
  createInProcessTransport(): ConnectOverCDPTransport & { isClosed(): boolean } {
    if (this.stopping) {
      throw new Error('BuiltinCdpBridge is stopping; cannot create in-process transport');
    }
    this.ensureTaintSubscribed();
    const conn = new InProcessBridgeConn(
      this,
      () => {
        this.conns.delete(conn);
      },
      this.secretRegistry,
    );
    this.conns.add(conn);
    return conn.transport;
  }

  /**
   * 显式 opt-in 诊断/测试用 TCP 端点（127.0.0.1 随机端口；生产 `BuiltinBrowserHost` 绝不调用）。
   * 强制每实例 256-bit Bearer Token 鉴权、硬拒 `Origin` 头、精确 `pathname` 匹配并对 tainted 目标 fail-closed。
   */
  async start(): Promise<number> {
    while (this.stopping) await this.stopping.catch(() => undefined);
    this.ensureTaintSubscribed();
    if (this.http && this.port) return this.port;
    if (this.starting) return this.starting;
    const gen = this.lifecycle;
    const p = this.doStart(gen).finally(() => {
      if (this.starting === p) this.starting = undefined;
    });
    this.starting = p;
    return p;
  }

  private async doStart(gen: number): Promise<number> {
    const stale = (): boolean => gen !== this.lifecycle || this.stopping !== undefined;
    const wss = new WebSocketServer({ noServer: true });
    wss.on('connection', (ws) => {
      if (stale()) {
        try { ws.terminate(); } catch { /* 已断 */ }
        return;
      }
      const conn = new WsBridgeConn(this, ws, this.secretRegistry);
      this.conns.add(conn);
      ws.on('message', (data: Buffer | string) =>
        conn.handleRaw(typeof data === 'string' ? data : data.toString('utf8')),
      );
      ws.on('close', () => {
        conn.dispose();
        this.conns.delete(conn);
      });
      ws.on('error', () => {
        conn.dispose();
        this.conns.delete(conn);
      });
    });
    const http = createServer((req, res) => {
      const parsed = parseDiagnosticPathname(req.url);
      if (!parsed || !isAuthorizedDiagnosticRequest(req, this.authToken)) {
        res.writeHead(req.headers.origin !== undefined ? 403 : 401).end();
        return;
      }
      const { pathname } = parsed;
      if (req.method === 'GET' && pathname === '/json/version') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            Browser: `Chrome/${process.versions.chrome}`,
            'Protocol-Version': '1.3',
            webSocketDebuggerUrl: `ws://127.0.0.1:${this.port}/cdp`,
          }),
        );
        return;
      }
      if (req.method === 'GET' && (pathname === '/json/list' || pathname === '/json' || pathname === '/json/')) {
        const visibleTargets = this.currentTargets().filter(
          (t) => !(t.secretContextId && this.secretRegistry?.isContextTainted(t.secretContextId)),
        );
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify(
            visibleTargets.map((t) => ({
              ...targetInfoOf(t),
              webSocketDebuggerUrl: `ws://127.0.0.1:${this.port}/cdp`,
            })),
          ),
        );
        return;
      }
      res.writeHead(404).end();
    });
    http.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    http.on('upgrade', (req, socket, head) => {
      if (stale()) {
        socket.destroy();
        return;
      }
      const parsed = parseDiagnosticPathname(req.url);
      if (!parsed || parsed.pathname !== '/cdp' || !isAuthorizedDiagnosticRequest(req, this.authToken)) {
        const status = req.headers.origin !== undefined ? '403 Forbidden' : '401 Unauthorized';
        try {
          socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
        } catch {
          /* ignore */
        }
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (stale()) {
          try { ws.terminate(); } catch { /* 已断 */ }
          return;
        }
        wss.emit('connection', ws, req);
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        http.once('error', reject);
        http.listen(0, '127.0.0.1', () => resolve());
      });
    } catch (err) {
      wss.close();
      http.close();
      throw err;
    }
    if (gen !== this.lifecycle) {
      wss.close();
      await withTimeout(new Promise<void>((r) => http.close(() => r())), 1_000, 'bridge start aborted')
        .catch(() => undefined);
      throw new Error('BuiltinCdpBridge start aborted: bridge stopped during startup');
    }
    const address = http.address();
    this.http = http;
    this.wss = wss;
    this.port = typeof address === 'object' && address ? address.port : 0;
    return this.port;
  }

  markTargetsKnown(targets: BuiltinBridgeTarget[]): void {
    this.sharedState.markTargetsKnown(targets);
  }

  notifyTargetsChanged(): void {
    const diff = this.sharedState.diffTargets(this.backend.listTargets());
    if (!diff.added.length && !diff.removed.length && !diff.infoChanged.length) return;
    for (const conn of this.conns) conn.onTargets(diff.added, diff.removed, diff.infoChanged);
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.lifecycle++;
    this.unsubTaint?.();
    this.unsubTaint = undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.stopping = gate;
    try {
      await this.doStop();
    } finally {
      this.stopping = undefined;
      release();
    }
  }

  private async doStop(): Promise<void> {
    const conns = [...this.conns];
    this.conns.clear();
    this.sharedState.clearKnown();
    for (const conn of conns) conn.flushPending(ERR_DISPOSED);
    await Promise.all(conns.map((c) => c.closeAfterFlush()));
    for (const conn of [...this.conns]) conn.dispose();
    this.conns.clear();
    for (const socket of [...this.sockets]) {
      try { socket.destroy(); } catch { /* 已断 */ }
    }
    this.sockets.clear();
    const wss = this.wss;
    this.wss = undefined;
    const http = this.http;
    this.http = undefined;
    this.port = 0;
    wss?.close();
    if (http) {
      await withTimeout(new Promise<void>((r) => http.close(() => r())), 1_000, 'bridge http close timeout')
        .catch(() => undefined);
    }
    const starting = this.starting;
    if (starting) await starting.catch(() => undefined);
  }
}
