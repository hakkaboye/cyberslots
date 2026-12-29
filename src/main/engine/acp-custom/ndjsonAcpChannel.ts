/**
 * ndjsonAcpChannel — 面向通用外部 ACP CLI 的加固型原始 NDJSON JSON-RPC 2.0 传输层。
 *
 * 与 SDK `ClientSideConnection` 相比的 5 项加固：
 *  1. 容忍非 JSON stdout 噪声（启动横幅/普通日志只记脱敏 debug，不崩会话）；
 *  2. 真正背压解耦：字节有界行缓冲（单行上限 16 MiB 防 OOM）+ 入站队列高/低水位 pause/resume `stdout`；
 *  3. 500ms EOF drain 窗：子进程输出末尾响应后立刻退出时，先把队列里尚未派发的入站帧排空再结算退出；
 *  4. 5 类 waiter 统一终结（出站 RPC waiter + 超时器、入站 pump waiter、出站写 drain waiter、
 *     EOF drain 定时器、外部 `onClosed` 监听器），无悬空 Promise / 定时器泄漏；
 *  5. JSON-RPC 线网解析全部委托给 `./dialect/jsonRpc.ts`（守 D14 与 G6 规则 9）。
 */

import type { Readable, Writable } from 'node:stream';

import { log } from '../../log/logger';
import type { AcpChannel, AcpRequestHandler } from '../acp/acpChannel';
import {
  CustomAcpRpcError,
  inspectOversizedRpcFrame,
  parseNdjsonRpcLine,
  redactUnknownValue,
  type JsonRpcInboundMessage,
} from './dialect/jsonRpc';

const MAX_LINE_BYTES = 16 * 1024 * 1024;
const OVERSIZED_HEAD_BYTES = 2048;
const OVERSIZED_TAIL_BYTES = 1024;
const INBOUND_HIGH_WATER = 128;
const INBOUND_LOW_WATER = 32;
const INBOUND_HIGH_WATER_BYTES = 16 * 1024 * 1024;
const INBOUND_LOW_WATER_BYTES = 4 * 1024 * 1024;
const DEFAULT_EOF_DRAIN_MS = 500;

export interface NdjsonAcpChannelOptions {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly close: () => Promise<void>;
  readonly eofDrainMs?: number;
  readonly maxLineBytes?: number;
  readonly logScope?: string;
  readonly redact?: (text: string) => string;
  readonly onNonJsonLine?: (redactedLine: string) => void;
  readonly onClosed?: (reason: Error) => void;
}

interface PendingRpc {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
}

export class NdjsonAcpChannel implements AcpChannel {
  private readonly stdin: Writable;
  private readonly stdout: Readable;
  private readonly closeFn: () => Promise<void>;
  private readonly eofDrainMs: number;
  private readonly maxLineBytes: number;
  private readonly logScope: string;
  private readonly redact: (text: string) => string;
  private readonly onNonJsonLine?: (line: string) => void;
  private readonly onClosed?: (reason: Error) => void;

  private readonly handlers = new Map<string, AcpRequestHandler>();
  private readonly pending = new Map<string, PendingRpc>();
  private readonly inboundQueue: Array<{
    readonly msg: Extract<JsonRpcInboundMessage, { kind: 'request' | 'notification' | 'response' }>;
    readonly bytes: number;
  }> = [];
  private inboundQueueBytes = 0;
  private readonly writeDrainWaiters = new Set<() => void>();
  private readonly pumpIdleWaiters = new Set<() => void>();

  private nextId = 1;
  private carryBuf: Buffer = Buffer.alloc(0);
  private droppingOversizedLine = false;
  private oversizedHead: Buffer = Buffer.alloc(0);
  private oversizedTail: Buffer = Buffer.alloc(0);
  private oversizedTotalBytes = 0;
  private stdoutPaused = false;
  private pumping = false;
  private stdoutEnded = false;
  private eofDrainTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private closeError: Error | undefined;
  private closePromise: Promise<void> | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private nonJsonCount = 0;

  private appendOversizedSlice(slice: Buffer): void {
    if (slice.length === 0) return;
    this.oversizedTotalBytes += slice.length;
    if (this.oversizedHead.length < OVERSIZED_HEAD_BYTES) {
      const need = OVERSIZED_HEAD_BYTES - this.oversizedHead.length;
      const headPart = Buffer.from(slice.subarray(0, Math.min(need, slice.length)));
      this.oversizedHead = this.oversizedHead.length === 0 ? headPart : Buffer.concat([this.oversizedHead, headPart]);
    }
    if (slice.length >= OVERSIZED_TAIL_BYTES) {
      this.oversizedTail = Buffer.from(slice.subarray(slice.length - OVERSIZED_TAIL_BYTES));
    } else if (this.oversizedTail.length === 0) {
      this.oversizedTail = Buffer.from(slice);
    } else {
      const combined = Buffer.concat([this.oversizedTail, slice]);
      this.oversizedTail = combined.length > OVERSIZED_TAIL_BYTES
        ? Buffer.from(combined.subarray(combined.length - OVERSIZED_TAIL_BYTES))
        : combined;
    }
  }

  private settleOversizedLine(completeLine = true): void {
    const headStr = this.oversizedHead.toString('utf8');
    const tailStr = this.oversizedTail.toString('utf8');
    const totalBytes = this.oversizedTotalBytes;
    this.droppingOversizedLine = false;
    this.oversizedHead = Buffer.alloc(0);
    this.oversizedTail = Buffer.alloc(0);
    this.oversizedTotalBytes = 0;

    const inspected = inspectOversizedRpcFrame(headStr, tailStr, { completeLine });
    log.warn(this.logScope, 'ACP stdout line exceeded maxLineBytes; discarding line', {
      maxLineBytes: this.maxLineBytes,
      totalBytes,
      inspectedKind: inspected.kind,
    });

    if (inspected.kind === 'response' && this.pending.has(String(inspected.id))) {
      this.enqueueInboundMessage(
        {
          kind: 'response',
          id: inspected.id,
          error: {
            code: -32603,
            message: `ACP response exceeded maxLineBytes (${this.maxLineBytes} bytes)`,
          },
        },
        128,
      );
      return;
    }
    if (inspected.kind === 'request') {
      this.respondError(
        inspected.id,
        -32603,
        `ACP request exceeded maxLineBytes (${this.maxLineBytes} bytes)`,
      );
    }
  }

  private readonly handleData = (chunk: Buffer | string): void => {
    if (this.closed) return;
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    let offset = 0;

    while (offset < buf.length) {
      const nl = buf.indexOf(0x0a, offset);
      if (nl === -1) {
        const rest = buf.subarray(offset);
        if (this.droppingOversizedLine) {
          this.appendOversizedSlice(rest);
        } else if (this.carryBuf.length + rest.length > this.maxLineBytes) {
          this.droppingOversizedLine = true;
          this.appendOversizedSlice(this.carryBuf);
          this.carryBuf = Buffer.alloc(0);
          this.appendOversizedSlice(rest);
        } else {
          this.carryBuf = this.carryBuf.length === 0 ? Buffer.from(rest) : Buffer.concat([this.carryBuf, rest]);
        }
        break;
      }

      const segment = buf.subarray(offset, nl);
      offset = nl + 1;
      if (this.droppingOversizedLine) {
        this.appendOversizedSlice(segment);
        this.settleOversizedLine();
        continue;
      }

      let lineBuf: Buffer;
      if (this.carryBuf.length > 0) {
        if (this.carryBuf.length + segment.length > this.maxLineBytes) {
          this.appendOversizedSlice(this.carryBuf);
          this.carryBuf = Buffer.alloc(0);
          this.appendOversizedSlice(segment);
          this.settleOversizedLine();
          continue;
        }
        lineBuf = Buffer.concat([this.carryBuf, segment]);
        this.carryBuf = Buffer.alloc(0);
      } else if (segment.length > this.maxLineBytes) {
        this.appendOversizedSlice(segment);
        this.settleOversizedLine();
        continue;
      } else {
        lineBuf = segment;
      }

      this.enqueueRawLine(lineBuf.toString('utf8'), lineBuf.length);
    }
  };

  private readonly handleEnd = (): void => {
    if (this.closed) return;
    this.stdoutEnded = true;
    if (this.droppingOversizedLine) {
      this.settleOversizedLine(false);
    } else if (this.carryBuf.length > 0) {
      const tailBytes = this.carryBuf.length;
      const tail = this.carryBuf.toString('utf8');
      this.carryBuf = Buffer.alloc(0);
      this.enqueueRawLine(tail, tailBytes);
    }
    this.scheduleEofDrain(new Error('ACP stdout stream ended'), true);
  };

  private readonly handleStdoutError = (err: Error): void => {
    log.debug(this.logScope, 'ACP stdout error', { code: (err as NodeJS.ErrnoException).code });
    this.stdoutEnded = true;
    this.scheduleEofDrain(err, true);
  };

  private readonly handleStdinDrain = (): void => {
    for (const resolve of [...this.writeDrainWaiters]) resolve();
    this.writeDrainWaiters.clear();
  };

  constructor(opts: NdjsonAcpChannelOptions) {
    this.stdin = opts.stdin;
    this.stdout = opts.stdout;
    this.closeFn = opts.close;
    this.eofDrainMs = opts.eofDrainMs ?? DEFAULT_EOF_DRAIN_MS;
    this.maxLineBytes = opts.maxLineBytes ?? MAX_LINE_BYTES;
    this.logScope = opts.logScope ?? 'engine.acp-custom';
    this.redact = opts.redact ?? ((s) => s);
    this.onNonJsonLine = opts.onNonJsonLine;
    this.onClosed = opts.onClosed;

    this.stdout.on('data', this.handleData);
    this.stdout.on('end', this.handleEnd);
    this.stdout.on('close', this.handleEnd);
    this.stdout.on('error', this.handleStdoutError);
    this.stdin.on('drain', this.handleStdinDrain);
  }

  onRequest(method: string, handler: AcpRequestHandler): void {
    this.handlers.set(method, handler);
  }

  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(this.closeError ?? new Error(`ACP channel closed before ${method}`));
    }
    const id = this.nextId++;
    const key = String(id);
    return new Promise<unknown>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = this.pending.get(key);
          if (!entry) return;
          this.pending.delete(key);
          entry.reject(new Error(`ACP ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }
      this.pending.set(key, { method, resolve, reject, timer });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      this.enqueueWrite(`${payload}\n`).catch((err) => {
        const entry = this.pending.get(key);
        if (!entry) return;
        this.pending.delete(key);
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.closed) return;
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params });
    void this.enqueueWrite(`${payload}\n`).catch((err) => {
      log.debug(this.logScope, 'ACP notify write failed', {
        method,
        message: err instanceof Error ? err.message : String(err),
      });
    });
  }

  respond(id: number | string, result: unknown): void {
    if (this.closed) return;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, result });
    void this.enqueueWrite(`${payload}\n`).catch((err) => {
      log.debug(this.logScope, 'ACP respond write failed', {
        message: err instanceof Error ? err.message : String(err),
      });
    });
  }

  respondError(id: number | string, code: number, message: string): void {
    if (this.closed) return;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
    void this.enqueueWrite(`${payload}\n`).catch((err) => {
      log.debug(this.logScope, 'ACP respondError write failed', {
        message: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /** 子进程退出通知：触发 500ms EOF drain（若仍有未处理入站帧或未结束的 stdout 管道则先排空）。 */
  notifyProcessExit(reason: Error): void {
    if (this.closed) return;
    this.scheduleEofDrain(reason, false);
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      this.terminateAllWaiters(new Error('ACP channel closed'));
      await this.closeFn();
    })();
    return this.closePromise;
  }

  private enqueueWrite(line: string): Promise<void> {
    const next = this.writeChain.then(async () => {
      if (this.closed || this.stdin.destroyed || this.stdin.writableEnded) {
        throw this.closeError ?? new Error('ACP stdin is not writable');
      }
      const ok = this.stdin.write(line, 'utf8');
      if (!ok) {
        await new Promise<void>((resolve) => {
          if (this.closed || this.stdin.destroyed) {
            resolve();
            return;
          }
          this.writeDrainWaiters.add(resolve);
        });
      }
    });
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  private enqueueRawLine(rawLine: string, byteLength: number): void {
    const msg = parseNdjsonRpcLine(rawLine);
    if (!msg) return;
    if (msg.kind === 'non-json' || msg.kind === 'invalid-json-object') {
      this.nonJsonCount += 1;
      if (this.nonJsonCount <= 20) {
        log.debug(this.logScope, 'Ignored non-JSON stdout line from custom ACP process', {
          count: this.nonJsonCount,
          bytes: Buffer.byteLength(msg.raw, 'utf8'),
        });
      }
      this.onNonJsonLine?.(this.redact(msg.raw).slice(0, 400));
      return;
    }

    // 所有 JSON-RPC 帧（notification / request / response）严格按线缆 FIFO 入队：
    // 确保 agent 在 session/prompt 或 session/load 应答前发出的全部 session/update
    // 一定先于 RPC Promise 结算送达上层（且 server->client request 异步非阻塞派发，不会队头阻塞）。
    this.enqueueInboundMessage(msg, Math.max(1, byteLength));
  }

  private enqueueInboundMessage(
    msg: Extract<JsonRpcInboundMessage, { kind: 'request' | 'notification' | 'response' }>,
    bytes: number,
  ): void {
    this.inboundQueue.push({ msg, bytes });
    this.inboundQueueBytes += bytes;
    if (
      !this.stdoutPaused &&
      (this.inboundQueue.length >= INBOUND_HIGH_WATER || this.inboundQueueBytes >= INBOUND_HIGH_WATER_BYTES)
    ) {
      this.stdoutPaused = true;
      this.stdout.pause();
    }
    this.startPump();
  }

  private startPump(): void {
    if (this.pumping) return;
    this.pumping = true;
    void (async () => {
      try {
        while (!this.closed && this.inboundQueue.length > 0) {
          const item = this.inboundQueue.shift()!;
          this.inboundQueueBytes = Math.max(0, this.inboundQueueBytes - item.bytes);
          if (
            this.stdoutPaused &&
            this.inboundQueue.length <= INBOUND_LOW_WATER &&
            this.inboundQueueBytes <= INBOUND_LOW_WATER_BYTES
          ) {
            this.stdoutPaused = false;
            this.stdout.resume();
          }
          await this.dispatchInbound(item.msg);
        }
      } finally {
        this.pumping = false;
        for (const resolve of [...this.pumpIdleWaiters]) resolve();
        this.pumpIdleWaiters.clear();
        if (this.stdoutEnded && !this.closed && this.inboundQueue.length === 0) {
          this.terminateAllWaiters(this.closeError ?? new Error('ACP transport EOF'));
        }
      }
    })();
  }

  private async dispatchInbound(
    msg: Extract<JsonRpcInboundMessage, { kind: 'request' | 'notification' | 'response' }>,
  ): Promise<void> {
    if (msg.kind === 'response') {
      const key = String(msg.id);
      const entry = this.pending.get(key);
      if (entry) {
        this.pending.delete(key);
        if (entry.timer) clearTimeout(entry.timer);
        if (msg.error) {
          const safeData = msg.error.data !== undefined ? redactUnknownValue(msg.error.data, this.redact) : undefined;
          entry.reject(new CustomAcpRpcError(msg.error.code, this.redact(msg.error.message), safeData));
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }
    const handler = this.handlers.get(msg.method);
    if (msg.kind === 'notification') {
      if (!handler) return;
      try {
        await handler(msg.params);
      } catch (err) {
        log.warn(this.logScope, 'ACP notification handler threw', { method: msg.method }, err instanceof Error ? err : undefined);
      }
      return;
    }

    // Server -> Client JSON-RPC request（如 session/request_permission）：
    // 绝不 await 阻塞整个入站队列（审批请求等待用户作答期间仍须继续接收 session/update！）。
    if (!handler) {
      this.respondError(msg.id, -32601, `Method not found: ${msg.method}`);
      return;
    }
    void Promise.resolve()
      .then(() => handler(msg.params))
      .then(
        (result) => {
          this.respond(msg.id, result ?? null);
        },
        (err) => {
          const message = this.redact(err instanceof Error ? err.message : String(err));
          this.respondError(msg.id, -32603, message);
        },
      );
  }

  private scheduleEofDrain(reason: Error, streamEnded: boolean): void {
    if (this.closed) return;
    if (!this.closeError) this.closeError = reason;

    if (streamEnded && !this.pumping && this.inboundQueue.length === 0) {
      this.terminateAllWaiters(this.closeError);
      return;
    }
    if (this.eofDrainTimer) return;
    const waitMs = Math.max(0, this.eofDrainMs);
    if (waitMs === 0) {
      this.terminateAllWaiters(this.closeError);
      return;
    }
    this.eofDrainTimer = setTimeout(() => {
      this.eofDrainTimer = undefined;
      this.terminateAllWaiters(this.closeError ?? reason);
    }, waitMs);
    this.eofDrainTimer.unref?.();
  }

  private terminateAllWaiters(reason: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = this.closeError ?? reason;

    // 1. 清 EOF drain 定时器
    if (this.eofDrainTimer) {
      clearTimeout(this.eofDrainTimer);
      this.eofDrainTimer = undefined;
    }

    // 解绑 stdio 监听防止泄漏
    this.stdout.off('data', this.handleData);
    this.stdout.off('end', this.handleEnd);
    this.stdout.off('close', this.handleEnd);
    this.stdout.off('error', this.handleStdoutError);
    this.stdin.off('drain', this.handleStdinDrain);
    this.inboundQueue.length = 0;
    this.inboundQueueBytes = 0;
    this.carryBuf = Buffer.alloc(0);
    this.droppingOversizedLine = false;
    this.oversizedHead = Buffer.alloc(0);
    this.oversizedTail = Buffer.alloc(0);
    this.oversizedTotalBytes = 0;

    // 2. 结清出站 RPC waiters + 超时定时器
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(this.closeError);
    }
    this.pending.clear();

    // 3. 结清 stdin 写 drain waiters
    for (const resolve of [...this.writeDrainWaiters]) resolve();
    this.writeDrainWaiters.clear();

    // 4. 结清入站 pump waiters
    for (const resolve of [...this.pumpIdleWaiters]) resolve();
    this.pumpIdleWaiters.clear();

    // 5. 通知外部监听器（Adapter 据此统一取消挂起审批与回放 waiter）
    try {
      this.onClosed?.(this.closeError);
    } catch {
      /* ignore listener errors */
    }
  }
}
