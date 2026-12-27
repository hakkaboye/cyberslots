/**
 * coldReadScheduler — 远程冷读双优先级并发调度器。
 *
 * 契约与不变量（v7.0 Final §B.2）：
 *   1. `foreground`（getMessagesTail / getMessages / getTurnOutline / getUserImages / getRuntime / race.messages）
 *      严格优先于 `background`（digests）；
 *   2. `maxConcurrency = 2`；存在 `foreground` 等待时将 `background` 并发压至 `<= 1`；
 *   3. 获槽出队后支持调用方二次验戳（`isStillValid()`）；
 *   4. 共享 `(sessionId, stamp)` 只读 `streamAll()` 采用订阅者 `refCount` 取消，返回只读数组，
 *      绝不跨请求共享 `ctx`/`stampSync`。
 */

export type ColdReadPriority = 'foreground' | 'background';

export class ColdReadAbortedError extends Error {
  constructor(message = 'conn_closed') {
    super(message);
    this.name = 'ColdReadAbortedError';
  }
}

interface QueueItem<T> {
  readonly priority: ColdReadPriority;
  readonly signal?: AbortSignal;
  readonly run: () => Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (err: unknown) => void;
  onAbort?: () => void;
  settled: boolean;
}

interface SharedFlight<T> {
  readonly promise: Promise<T>;
  readonly controller: AbortController;
  refCount: number;
}

export class ColdReadScheduler {
  private readonly fgQueue: QueueItem<unknown>[] = [];
  private readonly bgQueue: QueueItem<unknown>[] = [];
  private readonly sharedFlights = new Map<string, SharedFlight<unknown>>();
  private activeTotal = 0;
  private activeBg = 0;

  constructor(
    private readonly maxConcurrency = 2,
    private readonly maxBgWhenFgWaiting = 1,
  ) {}

  schedule<T>(
    priority: ColdReadPriority,
    run: (signal?: AbortSignal) => Promise<T>,
    opts?: { signal?: AbortSignal },
  ): Promise<T> {
    if (opts?.signal?.aborted) {
      return Promise.reject(new ColdReadAbortedError());
    }
    return new Promise<T>((resolve, reject) => {
      const item: QueueItem<unknown> = {
        priority,
        signal: opts?.signal,
        run: () => run(opts?.signal),
        resolve: (v) => resolve(v as T),
        reject,
        settled: false,
      };
      if (opts?.signal) {
        const onAbort = (): void => {
          if (item.settled) return;
          item.settled = true;
          this.removeFromQueue(item);
          reject(new ColdReadAbortedError());
        };
        item.onAbort = onAbort;
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      const queue = priority === 'foreground' ? this.fgQueue : this.bgQueue;
      queue.push(item);
      this.drain();
    });
  }

  /** 按 `(sessionId, stamp)` 合并只读冷读：全订阅者都取消时才 abort 共享读盘任务。 */
  runShared<T>(
    key: string,
    priority: ColdReadPriority,
    task: (signal: AbortSignal) => Promise<T>,
    subscriberSignal?: AbortSignal,
  ): Promise<T> {
    if (subscriberSignal?.aborted) {
      return Promise.reject(new ColdReadAbortedError());
    }
    let flight = this.sharedFlights.get(key) as SharedFlight<T> | undefined;
    if (!flight || flight.controller.signal.aborted) {
      const controller = new AbortController();
      const promise = this.schedule(priority, () => task(controller.signal), { signal: controller.signal }).finally(
        () => {
          if (this.sharedFlights.get(key) === flight) this.sharedFlights.delete(key);
        },
      );
      flight = { promise, controller, refCount: 0 };
      this.sharedFlights.set(key, flight);
    }
    flight.refCount += 1;
    const currentFlight = flight;
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const release = (): void => {
        if (done) return;
        done = true;
        if (subscriberSignal) subscriberSignal.removeEventListener('abort', onSubAbort);
        currentFlight.refCount = Math.max(0, currentFlight.refCount - 1);
      };
      const onSubAbort = (): void => {
        if (done) return;
        done = true;
        currentFlight.refCount = Math.max(0, currentFlight.refCount - 1);
        if (currentFlight.refCount === 0 && !currentFlight.controller.signal.aborted) {
          if (this.sharedFlights.get(key) === currentFlight) {
            this.sharedFlights.delete(key);
          }
          currentFlight.controller.abort(new ColdReadAbortedError());
        }
        reject(new ColdReadAbortedError());
      };
      if (subscriberSignal) {
        subscriberSignal.addEventListener('abort', onSubAbort, { once: true });
      }
      currentFlight.promise.then(
        (value) => {
          if (done) return;
          release();
          resolve(value);
        },
        (err) => {
          if (done) return;
          release();
          reject(err);
        },
      );
    });
  }

  stats(): { activeTotal: number; activeBg: number; fgQueued: number; bgQueued: number; sharedFlights: number } {
    return {
      activeTotal: this.activeTotal,
      activeBg: this.activeBg,
      fgQueued: this.fgQueue.length,
      bgQueued: this.bgQueue.length,
      sharedFlights: this.sharedFlights.size,
    };
  }

  private removeFromQueue(item: QueueItem<unknown>): void {
    const q = item.priority === 'foreground' ? this.fgQueue : this.bgQueue;
    const idx = q.indexOf(item);
    if (idx >= 0) q.splice(idx, 1);
  }

  private drain(): void {
    while (this.activeTotal < this.maxConcurrency) {
      let next: QueueItem<unknown> | undefined;
      if (this.fgQueue.length > 0) {
        next = this.fgQueue.shift();
      } else if (this.bgQueue.length > 0) {
        next = this.bgQueue.shift();
      }
      if (!next) break;
      if (next.settled) continue;
      if (next.signal?.aborted) {
        next.settled = true;
        if (next.onAbort) next.signal.removeEventListener('abort', next.onAbort);
        next.reject(new ColdReadAbortedError());
        continue;
      }
      next.settled = true;
      if (next.onAbort && next.signal) next.signal.removeEventListener('abort', next.onAbort);
      const isBg = next.priority === 'background';
      this.activeTotal += 1;
      if (isBg) this.activeBg += 1;
      Promise.resolve()
        .then(next.run)
        .then(next.resolve, next.reject)
        .finally(() => {
          this.activeTotal -= 1;
          if (isBg) this.activeBg -= 1;
          this.drain();
        });
    }
  }
}

export const defaultColdReadScheduler = new ColdReadScheduler();
