/**
 * remoteHeavyReadGate — 远程连接级断连取消、重型读有界排队与背压准入闸（从 remoteService.ts 外拆）。
 *
 * 契约与不变量（v7.0 Final §B.2 / 契约 638 / 863）：
 *   1. 每条 `ConnState` 绑定专属 `AbortController`，4 处断连入口立即 `abort('conn_closed')`；
 *   2. 连接内重型读并发上限（3）走有界排队 + 超时拒绝；
 *   3. `bufferedAmount` 经 `leg.bufferedAmount` 读取置于执行准入前，非 `4029` 错误码（`5003`）不计 `overLimitStreak`；
 *   4. 严禁在 `stampSync` 与 `respond` 之间 `await`。
 */

export const HEAVY_READ_METHODS: ReadonlySet<string> = new Set([
  'session.getMessagesTail',
  'session.getMessages',
  'session.getTurnOutline',
  'session.getUserImages',
  'session.getRuntime',
  'session.digests',
  'race.messages',
  'race.seedCandidates',
]);

export const CONN_HEAVY_READ_MAX_CONCURRENCY = 3;
export const CONN_HEAVY_READ_MAX_QUEUE = 16;
export const CONN_HEAVY_READ_QUEUE_TIMEOUT_MS = 15_000;
export const RELAY_BUFFERED_AMOUNT_HIGH_WATER = 4 * 1024 * 1024;

export interface ConnHeavyReadSlot {
  active: number;
  queue: Array<{
    run: () => void;
    cancel: (reason: string) => void;
    timer: ReturnType<typeof setTimeout>;
  }>;
}

export class HeavyReadGateError extends Error {
  constructor(
    public readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'HeavyReadGateError';
  }
}

export function isConnClosedAbort(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err && typeof err === 'object') {
    const e = err as { name?: string; message?: string };
    // ColdReadAbortedError 仅在本请求自己的 signal 已 aborted 时静默吞掉；
    // 绝不误吞共享 flight 中因他方取消抛出的错误，防止 B 连接 RPC 永久挂起。
    if (e.name === 'ColdReadAbortedError') return signal?.aborted === true;
    if (e.name === 'AbortError' && (e.message === 'conn_closed' || e.message?.includes('conn_closed'))) return true;
    if (e.message === 'conn_closed') return true;
  }
  return false;
}

export class RemoteHeavyReadGate {
  private readonly controllers = new Map<string, AbortController>();
  private readonly slots = new Map<string, ConnHeavyReadSlot>();

  ensureController(connId: string): AbortController {
    let ctrl = this.controllers.get(connId);
    if (!ctrl || ctrl.signal.aborted) {
      ctrl = new AbortController();
      this.controllers.set(connId, ctrl);
    }
    return ctrl;
  }

  signalOf(connId: string): AbortSignal {
    return this.ensureController(connId).signal;
  }

  abortConn(connId: string, reason = 'conn_closed'): void {
    const ctrl = this.controllers.get(connId);
    if (ctrl && !ctrl.signal.aborted) ctrl.abort(reason);
    this.controllers.delete(connId);
    const slot = this.slots.get(connId);
    if (slot) {
      const pending = slot.queue.splice(0, slot.queue.length);
      for (const item of pending) {
        clearTimeout(item.timer);
        item.cancel(reason);
      }
      if (slot.active <= 0) this.slots.delete(connId);
    }
  }

  abortAll(reason = 'conn_closed'): void {
    for (const connId of [...new Set([...this.controllers.keys(), ...this.slots.keys()])]) {
      this.abortConn(connId, reason);
    }
  }

  async runWithGate<T>(
    connId: string,
    method: string,
    bufferedAmount: number,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (!HEAVY_READ_METHODS.has(method)) {
      return fn(this.signalOf(connId));
    }
    if (bufferedAmount > RELAY_BUFFERED_AMOUNT_HIGH_WATER) {
      // 非 4029 错误码：不触发 overLimitStreak 断开连接。
      throw new HeavyReadGateError(5003, 'relay_backpressure');
    }
    const signal = this.signalOf(connId);
    if (signal.aborted) throw new HeavyReadGateError(499, 'conn_closed');

    let slot = this.slots.get(connId);
    if (!slot) {
      slot = { active: 0, queue: [] };
      this.slots.set(connId, slot);
    }

    if (slot.active >= CONN_HEAVY_READ_MAX_CONCURRENCY) {
      if (slot.queue.length >= CONN_HEAVY_READ_MAX_QUEUE) {
        throw new HeavyReadGateError(5003, 'heavy_read_queue_full');
      }
      await new Promise<void>((resolve, reject) => {
        const entry = {
          run: () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            resolve();
          },
          cancel: (reason: string) => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            reject(new HeavyReadGateError(499, reason));
          },
          timer: undefined as unknown as ReturnType<typeof setTimeout>,
        };
        const onAbort = (): void => {
          const idx = slot!.queue.indexOf(entry);
          if (idx >= 0) slot!.queue.splice(idx, 1);
          entry.cancel('conn_closed');
        };
        const timer = setTimeout(() => {
          const idx = slot!.queue.indexOf(entry);
          if (idx >= 0) slot!.queue.splice(idx, 1);
          signal.removeEventListener('abort', onAbort);
          reject(new HeavyReadGateError(5003, 'heavy_read_queue_timeout'));
        }, CONN_HEAVY_READ_QUEUE_TIMEOUT_MS);
        timer.unref?.();
        entry.timer = timer;
        slot!.queue.push(entry);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }

    if (signal.aborted) throw new HeavyReadGateError(499, 'conn_closed');
    slot.active += 1;
    try {
      return await fn(signal);
    } finally {
      slot.active = Math.max(0, slot.active - 1);
      const next = slot.queue.shift();
      if (next) {
        next.run();
      } else if (slot.active === 0 && !this.controllers.has(connId)) {
        this.slots.delete(connId);
      }
    }
  }
}
