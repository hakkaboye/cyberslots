/**
 * 内置浏览器 CDP 桥传输层（Step 2.5a 精简为纯 HTTP/WS 传输、生命周期与 RPC 超时层；
 * Target / Session / OOPIF / 回滚 / 防抢焦状态机单一真源在 `builtinBridgeModel.ts`）。
 *
 * 本文件不 import electron（backend 接口注入），vitest 可直接起真实 ws 对测。
 */

import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';

import { WebSocket, WebSocketServer } from 'ws';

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

export {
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

/** 单条 playwright WS 连接的传输与超时外壳（协议状态机委托至 `BuiltinBridgeModel`）。 */
class BridgeConn {
  private static nextConnId = 0;
  private readonly connId = ++BridgeConn.nextConnId;
  private readonly pending = new Map<number, PendingRpc>();
  private accepting = true;
  private sendable = true;
  private closing: Promise<void> | undefined;
  private readonly model: BuiltinBridgeModel;

  constructor(
    bridge: BuiltinCdpBridge,
    private readonly ws: WebSocket,
  ) {
    this.model = new BuiltinBridgeModel(this.connId, bridge, {
      isAccepting: () => this.accepting,
      isSendable: () => this.sendable,
      send: (payload) => this.send(payload),
      respond: (id, result, error, sessionId) => this.respond(id, result, error, sessionId),
      settleSession: (sessionId, message) => this.settleSession(sessionId, message),
    });
  }

  /** playwright 根会话 id 约定：root 消息不带 sessionId 字段。 */
  handle(raw: string): void {
    if (!this.accepting) return;
    let msg: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.id !== 'number' || typeof msg.method !== 'string') return;
    const { id, method, params = {}, sessionId } = msg;
    if (this.pending.has(id)) return;
    this.beginRpc(id, sessionId, method);
    void this.model.dispatchCommand(id, method, params, sessionId);
  }

  onTargets(
    added: BuiltinBridgeTarget[],
    removed: BuiltinBridgeTarget[],
    infoChanged: BuiltinBridgeTarget[],
  ): void {
    this.model.onTargets(added, removed, infoChanged);
  }

  /** 终态结算（幂等）：关闸停止接新命令，把全部在途 RPC 以固定文案回包。 */
  flushPending(reason: string): void {
    this.accepting = false;
    for (const [id, p] of [...this.pending]) {
      this.respond(id, undefined, { code: -32000, message: reason }, p.sessionId);
    }
  }

  /** flush 后关 WS：close(1001) → 等对端 close（≤250ms）→ terminate 兜底。 */
  closeAfterFlush(): Promise<void> {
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

  /** socket 已断后的就地清理（幂等；委托 model 回滚有状态域）。 */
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

  private send(payload: Record<string, unknown>): void {
    if (!this.sendable) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch {
      /* 连接已断：dispose 随 close 事件收尾 */
    }
  }
}

export class BuiltinCdpBridge {
  readonly log = log;
  private http: Server | undefined;
  private wss: WebSocketServer | undefined;
  private readonly conns = new Set<BridgeConn>();
  private readonly sharedState = new BuiltinBridgeSharedState();
  private port = 0;
  private lifecycle = 0;
  private starting: Promise<number> | undefined;
  private stopping: Promise<void> | undefined;
  private readonly sockets = new Set<Socket>();

  constructor(private readonly backend: BuiltinBridgeBackend) {}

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

  /** 启动 HTTP(/json/version) + WS(/cdp) 端点（127.0.0.1 随机端口；幂等）。 */
  async start(): Promise<number> {
    while (this.stopping) await this.stopping.catch(() => undefined);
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
      const conn = new BridgeConn(this, ws);
      this.conns.add(conn);
      ws.on('message', (data: Buffer | string) =>
        conn.handle(typeof data === 'string' ? data : data.toString('utf8')),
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
      const url = req.url ?? '';
      if (req.method === 'GET' && url.startsWith('/json/version')) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            Browser: `Chrome/${process.versions.chrome}`,
            'Protocol-Version': '1.3',
            webSocketDebuggerUrl: `ws://127.0.0.1:${this.port}/cdp`,
          }),
        );
        return;
      }
      if (req.method === 'GET' && (url.startsWith('/json/list') || url === '/json' || url === '/json/')) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify(
            this.currentTargets().map((t) => ({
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
      if (!(req.url ?? '').startsWith('/cdp')) {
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
