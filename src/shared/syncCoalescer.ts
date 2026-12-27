/**
 * syncCoalescer — 桌面与手机共享的防风暴同步状态机（L0 纯共享层，零 Node/DOM/Electron 依赖）。
 *
 * 规则：
 *   - 仅使用 `ReturnType<typeof setTimeout>` 与 `globalThis.setTimeout`/`clearTimeout`；
 *   - 支持尾沿防抖（debounceMs）、在途单飞合并（running 时记 pending + pendingFresh，
 *     并在完成后补跑一次合并请求）以及 `fresh` 语义单调升级（false | true → true）。
 */

export interface SyncCoalescerOptions {
  readonly debounceMs: number;
  readonly run: (opts: { fresh: boolean }) => Promise<void>;
  readonly onError?: (err: unknown) => void;
}

export interface SyncCoalescer {
  request(opts?: { fresh?: boolean; immediate?: boolean }): void;
  dispose(): void;
  isRunning(): boolean;
}

export function createSyncCoalescer(opts: SyncCoalescerOptions): SyncCoalescer {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let disposed = false;
  let pending = false;
  let pendingFresh = false;
  let scheduledFresh = false;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      globalThis.clearTimeout(timer);
      timer = undefined;
    }
  };

  const kick = (fresh: boolean): void => {
    if (disposed) return;
    if (running) {
      pending = true;
      pendingFresh = pendingFresh || fresh;
      return;
    }
    running = true;
    void Promise.resolve()
      .then(() => opts.run({ fresh }))
      .catch((err) => {
        opts.onError?.(err);
      })
      .finally(() => {
        running = false;
        if (disposed) {
          pending = false;
          pendingFresh = false;
          return;
        }
        if (pending) {
          const nextFresh = pendingFresh;
          pending = false;
          pendingFresh = false;
          kick(nextFresh);
        }
      });
  };

  return {
    request(reqOpts?: { fresh?: boolean; immediate?: boolean }): void {
      if (disposed) return;
      const fresh = reqOpts?.fresh === true;
      if (reqOpts?.immediate || opts.debounceMs <= 0) {
        const mergedFresh = scheduledFresh || fresh;
        scheduledFresh = false;
        clearTimer();
        kick(mergedFresh);
        return;
      }
      scheduledFresh = scheduledFresh || fresh;
      clearTimer();
      timer = globalThis.setTimeout(() => {
        timer = undefined;
        const nextFresh = scheduledFresh;
        scheduledFresh = false;
        kick(nextFresh);
      }, opts.debounceMs);
    },
    dispose(): void {
      disposed = true;
      pending = false;
      pendingFresh = false;
      scheduledFresh = false;
      clearTimer();
    },
    isRunning(): boolean {
      return running;
    },
  };
}
