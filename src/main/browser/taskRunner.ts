/**
 * taskRunner —— 浏览器树形并发队列调度器（Step 2.3 纯叶子，零 electron / playwright 依赖）。
 *
 * 调度模型（按 sessionId 分桶）：
 * 1. `runSessionExclusive(sid, fn)`：会话级写排他（`new_page`/`close_page`/`select_page`/`show_page`/
 *    `scope:"session"` mock/含 `ruleId` 的 mock 控制/会话级 `initScript`/`resetRef`/`$host` 切换）。
 *    采用**写者优先**：一旦有写者排队，新到的普通读者必须等待，防止切页/关页饿死。
 * 2. `runSessionRead(sid, fn)`：会话级只读（`list_pages`/`get_capabilities`/`list_mocks`），
 *    持会话读锁，彼此并发且与页级任务并发，只与会话排他写互斥。
 * 3. `runOnPage(sid, resolvePageKey, fn)`：页级操作。
 *    **先获取会话读锁（排空挂起的写者如 `select_page`/`show_page`/`close_page`），再调用
 *    `resolvePageKey()` 读取最新 `selectedPageId` 或显式 `pageId`**，随后进入该 `pageKey` 的
 *    FIFO 串行队列；不同 `pageId` 之间真正并行，同一 `pageId` 严格串行；锁尾始终跟随真实 `fn`
 *    的终态，不因 caller abort 提前放行后续动作。
 * 4. `runDialogRescue(sid, fn)`：`handle_dialog` Phase 1 专属救援通道。
 *    只要当前无活跃写者（`!writerActive`），**插队绕过 `pendingWriters` 与全部 `pageQueues`**
 *    立即获取救援读锁，彻底消除「`click→alert` + 已排队 `close_page`/`resetRef` + `handle_dialog`」死锁；
 *    Phase 1 返回后立即释放读锁，Phase 2（等屏障 + 刷快照）在锁外执行。
 */

import { actionAbortedError } from "./toolResult";

export interface TaskRunnerExecutionHook {
  actionSettled?: boolean;
  onRunningAbort?: () => void;
  /** Wave 4 跨页秘密上下文互斥：非写者持对应 secretContextId 读锁，秘密写者已持排他写锁时置 true 避免重入。 */
  secretContextId?: string;
  holdsSecretContextWrite?: boolean;
}

interface SecretContextLock {
  activeReaders: number;
  writerActive: boolean;
  pendingWriters: Waiter[];
  pendingReaders: Waiter[];
}

interface Waiter {
  resolve: () => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface SessionScheduler {
  activeReaders: number;
  writerActive: boolean;
  cleared: boolean;
  pendingRescue: Waiter[];
  pendingWriters: Waiter[];
  pendingReaders: Waiter[];
  pageQueues: Map<string, Promise<void>>;
  idleWaiters: Set<() => void>;
}

function createScheduler(): SessionScheduler {
  return {
    activeReaders: 0,
    writerActive: false,
    cleared: false,
    pendingRescue: [],
    pendingWriters: [],
    pendingReaders: [],
    pageQueues: new Map(),
    idleWaiters: new Set(),
  };
}

function isSchedulerIdle(s: SessionScheduler): boolean {
  return (
    s.activeReaders === 0 &&
    !s.writerActive &&
    s.pendingRescue.length === 0 &&
    s.pendingWriters.length === 0 &&
    s.pendingReaders.length === 0 &&
    s.pageQueues.size === 0
  );
}

export class TaskRunner {
  private readonly sessions = new Map<string, SessionScheduler>();
  // 宿主级读写锁（固定锁序：先取 host 锁，再取 session 锁，绝不反向）：
  // - 所有会话任务持 host 读锁，跨会话并发；
  // - `runHostExclusive`（如 syncHost 宿主切换）持 host 排他写锁（写者优先），与所有会话任务互斥；
  // - `runDialogRescue` 在 `!hostWriterActive` 时可绕过 `hostPendingWriters` 立即救援，防宿主切换排队引发弹窗死锁。
  private hostActiveReaders = 0;
  private hostWriterActive = false;
  private readonly hostPendingRescue: Waiter[] = [];
  private readonly hostPendingWriters: Waiter[] = [];
  private readonly hostPendingReaders: Waiter[] = [];
  // 秘密上下文跨页读写锁（严格锁序：secretContext -> host -> session -> page，写者优先）：
  // 任意秘密填充写者在 `prepareSecretFill` 前取得排他写锁，先排空同上下文全部在途页级/会话读动作，
  // 且阻断新读者进入直至秘密写入与回执收口完成；读锁随真实任务终态（`tail`/`runHeld`）释放，不因 abort 早放。
  private readonly secretLocks = new Map<string, SecretContextLock>();

  private getOrCreateSecretLock(secretContextId: string): SecretContextLock {
    let lock = this.secretLocks.get(secretContextId);
    if (!lock) {
      lock = { activeReaders: 0, writerActive: false, pendingWriters: [], pendingReaders: [] };
      this.secretLocks.set(secretContextId, lock);
    }
    return lock;
  }

  private pumpSecretLock(secretContextId: string, lock: SecretContextLock): void {
    if (!lock.writerActive && lock.activeReaders === 0 && lock.pendingWriters.length > 0) {
      const next = lock.pendingWriters.shift()!;
      lock.writerActive = true;
      next.resolve();
      return;
    }
    if (!lock.writerActive && lock.pendingWriters.length === 0) {
      while (lock.pendingReaders.length > 0) {
        const next = lock.pendingReaders.shift()!;
        lock.activeReaders += 1;
        next.resolve();
      }
    }
    if (
      !lock.writerActive &&
      lock.activeReaders === 0 &&
      lock.pendingWriters.length === 0 &&
      lock.pendingReaders.length === 0 &&
      this.secretLocks.get(secretContextId) === lock
    ) {
      this.secretLocks.delete(secretContextId);
    }
  }

  private enqueueSecretWaiter(
    secretContextId: string,
    lock: SecretContextLock,
    queue: Waiter[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return Promise.reject(actionAbortedError());
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve: () => {
          if (signal && waiter.onAbort) signal.removeEventListener("abort", waiter.onAbort);
          resolve();
        },
        reject: (err) => {
          if (signal && waiter.onAbort) signal.removeEventListener("abort", waiter.onAbort);
          reject(err);
        },
        signal,
      };
      if (signal) {
        waiter.onAbort = () => {
          this.detachWaiter(queue, waiter);
          this.pumpSecretLock(secretContextId, lock);
          reject(actionAbortedError());
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      queue.push(waiter);
    });
  }

  /** 获取指定秘密上下文的读锁（同上下文多页并发读，但排队让位于秘密写者）。 */
  async acquireSecretContextRead(
    secretContextId: string,
    signal?: AbortSignal,
  ): Promise<() => void> {
    if (signal?.aborted) throw actionAbortedError();
    const lock = this.getOrCreateSecretLock(secretContextId);
    if (!lock.writerActive && lock.pendingWriters.length === 0) {
      lock.activeReaders += 1;
    } else {
      await this.enqueueSecretWaiter(secretContextId, lock, lock.pendingReaders, signal);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      lock.activeReaders = Math.max(0, lock.activeReaders - 1);
      this.pumpSecretLock(secretContextId, lock);
    };
  }

  /** 获取指定秘密上下文的排他写锁（写者优先：先排空同上下文全部在途读者并阻止新读者进入）。 */
  async acquireSecretContextWrite(
    secretContextId: string,
    signal?: AbortSignal,
  ): Promise<() => void> {
    if (signal?.aborted) throw actionAbortedError();
    const lock = this.getOrCreateSecretLock(secretContextId);
    if (!lock.writerActive && lock.activeReaders === 0 && lock.pendingWriters.length === 0) {
      lock.writerActive = true;
    } else {
      await this.enqueueSecretWaiter(secretContextId, lock, lock.pendingWriters, signal);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      lock.writerActive = false;
      this.pumpSecretLock(secretContextId, lock);
    };
  }

  private secretReadCtxId(execution?: TaskRunnerExecutionHook): string | undefined {
    return execution && !execution.holdsSecretContextWrite ? execution.secretContextId : undefined;
  }

  private getOrCreate(sessionId: string): SessionScheduler {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = createScheduler();
      this.sessions.set(sessionId, s);
    } else if (s.cleared) {
      s.cleared = false;
    }
    return s;
  }

  private maybeCleanup(sessionId: string, s: SessionScheduler): void {
    if (!isSchedulerIdle(s)) return;
    const waiters = [...s.idleWaiters];
    s.idleWaiters.clear();
    if (this.sessions.get(sessionId) === s) {
      this.sessions.delete(sessionId);
    }
    for (const wake of waiters) wake();
  }

  private detachWaiter(queue: Waiter[], waiter: Waiter): void {
    const idx = queue.indexOf(waiter);
    if (idx >= 0) queue.splice(idx, 1);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
  }

  private enqueueWaiter(
    sessionId: string,
    s: SessionScheduler,
    queue: Waiter[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return Promise.reject(actionAbortedError());
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve: () => {
          if (signal && waiter.onAbort) signal.removeEventListener("abort", waiter.onAbort);
          resolve();
        },
        reject: (err) => {
          if (signal && waiter.onAbort) signal.removeEventListener("abort", waiter.onAbort);
          reject(err);
        },
        signal,
      };
      if (signal) {
        waiter.onAbort = () => {
          this.detachWaiter(queue, waiter);
          this.pump(sessionId, s);
          reject(actionAbortedError());
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      queue.push(waiter);
    });
  }

  private pump(sessionId: string, s: SessionScheduler): void {
    // 1. 若无活跃写者，救援读锁（handle_dialog）永远最先放行，绕过 pendingWriters 防死锁
    while (!s.writerActive && s.pendingRescue.length > 0) {
      const next = s.pendingRescue.shift()!;
      s.activeReaders += 1;
      next.resolve();
    }
    // 2. 若彻底空闲且有等待写者，按 FIFO 唤醒唯一写者（写者优先）
    if (!s.writerActive && s.activeReaders === 0 && s.pendingWriters.length > 0) {
      const next = s.pendingWriters.shift()!;
      s.writerActive = true;
      next.resolve();
      return;
    }
    // 3. 若无活跃写者且无排队写者，唤醒全部排队读者并发进入
    if (!s.writerActive && s.pendingWriters.length === 0) {
      while (s.pendingReaders.length > 0) {
        const next = s.pendingReaders.shift()!;
        s.activeReaders += 1;
        next.resolve();
      }
    }
    this.maybeCleanup(sessionId, s);
  }

  private async acquireExclusive(
    sessionId: string,
    s: SessionScheduler,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) throw actionAbortedError();
    if (!s.writerActive && s.activeReaders === 0 && s.pendingWriters.length === 0 && s.pendingRescue.length === 0) {
      s.writerActive = true;
      return;
    }
    await this.enqueueWaiter(sessionId, s, s.pendingWriters, signal);
  }

  private releaseExclusive(sessionId: string, s: SessionScheduler): void {
    s.writerActive = false;
    this.pump(sessionId, s);
  }

  private async acquireRead(
    sessionId: string,
    s: SessionScheduler,
    signal?: AbortSignal,
    rescue = false,
  ): Promise<void> {
    if (signal?.aborted) throw actionAbortedError();
    if (rescue) {
      if (!s.writerActive) {
        s.activeReaders += 1;
        return;
      }
      await this.enqueueWaiter(sessionId, s, s.pendingRescue, signal);
      return;
    }
    if (!s.writerActive && s.pendingWriters.length === 0) {
      s.activeReaders += 1;
      return;
    }
    await this.enqueueWaiter(sessionId, s, s.pendingReaders, signal);
  }

  private releaseRead(sessionId: string, s: SessionScheduler): void {
    s.activeReaders = Math.max(0, s.activeReaders - 1);
    this.pump(sessionId, s);
  }

  /**
   * 在持有锁后执行真实任务：caller abort 可早退（但 `execution.actionSettled` 后不覆写结果），
   * 锁释放与队列尾始终跟随真实 `fn` 的终态。
   */
  private runHeld<T>(
    fn: () => Promise<T>,
    release: () => void,
    signal?: AbortSignal,
    execution?: TaskRunnerExecutionHook,
  ): Promise<T> {
    if (signal?.aborted) {
      release();
      return Promise.reject(actionAbortedError());
    }
    let workFinished = false;
    let work: Promise<T>;
    try {
      work = Promise.resolve(fn());
    } catch (err) {
      work = Promise.reject(err);
    }
    void work.then(
      () => {
        workFinished = true;
        release();
      },
      () => {
        workFinished = true;
        release();
      },
    );
    if (!signal) return work;

    let rejectOnAbort!: (err: Error) => void;
    const aborted = new Promise<never>((_, reject) => {
      rejectOnAbort = reject;
    });
    const onAbort = (): void => {
      if (!workFinished && !execution?.actionSettled) {
        execution?.onRunningAbort?.();
        rejectOnAbort(actionAbortedError());
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    return Promise.race([work, aborted]).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  }

  private enqueueHostWaiter(queue: Waiter[], signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(actionAbortedError());
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve: () => {
          if (signal && waiter.onAbort) signal.removeEventListener("abort", waiter.onAbort);
          resolve();
        },
        reject: (err) => {
          if (signal && waiter.onAbort) signal.removeEventListener("abort", waiter.onAbort);
          reject(err);
        },
        signal,
      };
      if (signal) {
        waiter.onAbort = () => {
          this.detachWaiter(queue, waiter);
          this.pumpHost();
          reject(actionAbortedError());
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      queue.push(waiter);
    });
  }

  private pumpHost(): void {
    while (!this.hostWriterActive && this.hostPendingRescue.length > 0) {
      const next = this.hostPendingRescue.shift()!;
      this.hostActiveReaders += 1;
      next.resolve();
    }
    if (!this.hostWriterActive && this.hostActiveReaders === 0 && this.hostPendingWriters.length > 0) {
      const next = this.hostPendingWriters.shift()!;
      this.hostWriterActive = true;
      next.resolve();
      return;
    }
    if (!this.hostWriterActive && this.hostPendingWriters.length === 0) {
      while (this.hostPendingReaders.length > 0) {
        const next = this.hostPendingReaders.shift()!;
        this.hostActiveReaders += 1;
        next.resolve();
      }
    }
  }

  private async acquireHostExclusive(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw actionAbortedError();
    if (
      !this.hostWriterActive &&
      this.hostActiveReaders === 0 &&
      this.hostPendingWriters.length === 0 &&
      this.hostPendingRescue.length === 0
    ) {
      this.hostWriterActive = true;
      return;
    }
    await this.enqueueHostWaiter(this.hostPendingWriters, signal);
  }

  private releaseHostExclusive(): void {
    this.hostWriterActive = false;
    this.pumpHost();
  }

  private tryAcquireHostReadSync(rescue: boolean): boolean {
    if (rescue) {
      if (!this.hostWriterActive) {
        this.hostActiveReaders += 1;
        return true;
      }
      return false;
    }
    if (!this.hostWriterActive && this.hostPendingWriters.length === 0) {
      this.hostActiveReaders += 1;
      return true;
    }
    return false;
  }

  private async acquireHostRead(signal?: AbortSignal, rescue = false): Promise<void> {
    if (signal?.aborted) throw actionAbortedError();
    if (this.tryAcquireHostReadSync(rescue)) return;
    await this.enqueueHostWaiter(rescue ? this.hostPendingRescue : this.hostPendingReaders, signal);
  }

  private releaseHostRead(): void {
    this.hostActiveReaders = Math.max(0, this.hostActiveReaders - 1);
    this.pumpHost();
  }

  /** 宿主级排他锁（用于宿主模式切换 syncHost 等全局操作，与全部会话任务互斥）。 */
  async runHostExclusive<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
    execution?: TaskRunnerExecutionHook,
  ): Promise<T> {
    await this.acquireHostExclusive(signal);
    return this.runHeld(fn, () => this.releaseHostExclusive(), signal, execution);
  }

  /** 会话级排他写锁（写者优先）。 */
  async runSessionExclusive<T>(
    sessionId: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
    execution?: TaskRunnerExecutionHook,
  ): Promise<T> {
    if (signal?.aborted) throw actionAbortedError();
    const secretCtxId = this.secretReadCtxId(execution);
    const releaseSecretRead = secretCtxId
      ? await this.acquireSecretContextRead(secretCtxId, signal)
      : undefined;
    try {
      if (!this.tryAcquireHostReadSync(false)) {
        await this.acquireHostRead(signal, false);
      }
    } catch (err) {
      releaseSecretRead?.();
      throw err;
    }
    const s = this.getOrCreate(sessionId);
    try {
      await this.acquireExclusive(sessionId, s, signal);
    } catch (err) {
      this.releaseHostRead();
      releaseSecretRead?.();
      throw err;
    }
    return this.runHeld(
      fn,
      () => {
        this.releaseExclusive(sessionId, s);
        this.releaseHostRead();
        releaseSecretRead?.();
      },
      signal,
      execution,
    );
  }

  /** 会话级只读锁（多读者并发，与写排他互斥）。 */
  async runSessionRead<T>(
    sessionId: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
    execution?: TaskRunnerExecutionHook,
  ): Promise<T> {
    if (signal?.aborted) throw actionAbortedError();
    const secretCtxId = this.secretReadCtxId(execution);
    const releaseSecretRead = secretCtxId
      ? await this.acquireSecretContextRead(secretCtxId, signal)
      : undefined;
    try {
      if (!this.tryAcquireHostReadSync(false)) {
        await this.acquireHostRead(signal, false);
      }
    } catch (err) {
      releaseSecretRead?.();
      throw err;
    }
    const s = this.getOrCreate(sessionId);
    try {
      await this.acquireRead(sessionId, s, signal, false);
    } catch (err) {
      this.releaseHostRead();
      releaseSecretRead?.();
      throw err;
    }
    return this.runHeld(
      fn,
      () => {
        this.releaseRead(sessionId, s);
        this.releaseHostRead();
        releaseSecretRead?.();
      },
      signal,
      execution,
    );
  }

  /**
   * `handle_dialog` Phase 1 救援通道：绕过 `pendingWriters` 与全部 `pageQueues`，
   * 仅需 `!writerActive` 即可立即执行，并在 Phase 1 结束时立即释放救援读锁。
   */
  async runDialogRescue<T>(
    sessionId: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
    execution?: TaskRunnerExecutionHook,
  ): Promise<T> {
    if (signal?.aborted) throw actionAbortedError();
    if (!this.tryAcquireHostReadSync(true)) {
      await this.acquireHostRead(signal, true);
    }
    const s = this.getOrCreate(sessionId);
    try {
      await this.acquireRead(sessionId, s, signal, true);
    } catch (err) {
      this.releaseHostRead();
      throw err;
    }
    return this.runHeld(
      fn,
      () => {
        this.releaseRead(sessionId, s);
        this.releaseHostRead();
      },
      signal,
      execution,
    );
  }

  /**
   * 页级执行通道：
   * 1. 先取会话读锁（确保排空所有挂起的写者如 `select_page`/`close_page`/`show_page`）；
   * 2. 再调用 `resolvePageKey()` 绑定权威 `pageId`（省略 `pageId` 时总能看到最新 `selectedPageId`）；
   * 3. 入该 `pageKey` 的 FIFO 队列，不同页真正并行，同页严格串行且锁尾跟随真实 `fn`。
   */
  async runOnPage<T>(
    sessionId: string,
    resolvePageKey: () => string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
    execution?: TaskRunnerExecutionHook,
  ): Promise<T> {
    if (signal?.aborted) throw actionAbortedError();
    const secretCtxId = this.secretReadCtxId(execution);
    const releaseSecretRead = secretCtxId
      ? await this.acquireSecretContextRead(secretCtxId, signal)
      : undefined;
    try {
      if (!this.tryAcquireHostReadSync(false)) {
        await this.acquireHostRead(signal, false);
      }
    } catch (err) {
      releaseSecretRead?.();
      throw err;
    }
    const s = this.getOrCreate(sessionId);
    try {
      await this.acquireRead(sessionId, s, signal, false);
    } catch (err) {
      this.releaseHostRead();
      releaseSecretRead?.();
      throw err;
    }
    if (signal?.aborted) {
      this.releaseRead(sessionId, s);
      this.releaseHostRead();
      releaseSecretRead?.();
      throw actionAbortedError();
    }
    let pageKey: string;
    try {
      pageKey = resolvePageKey() || "__default__";
    } catch (err) {
      this.releaseRead(sessionId, s);
      this.releaseHostRead();
      releaseSecretRead?.();
      throw err;
    }
    const prev = s.pageQueues.get(pageKey) ?? Promise.resolve();
    let started = false;
    let workFinished = false;
    const work = prev.then(() => {
      if (signal?.aborted) throw actionAbortedError();
      started = true;
      return fn();
    });
    const tail = work.then(
      () => {
        workFinished = true;
      },
      () => {
        workFinished = true;
      },
    );
    s.pageQueues.set(pageKey, tail);
    void tail.then(() => {
      if (s.pageQueues.get(pageKey) === tail) {
        s.pageQueues.delete(pageKey);
      }
      this.releaseRead(sessionId, s);
      this.releaseHostRead();
      releaseSecretRead?.();
    });

    if (!signal) return work;

    let rejectOnAbort!: (err: Error) => void;
    const aborted = new Promise<never>((_, reject) => {
      rejectOnAbort = reject;
    });
    const onAbort = (): void => {
      if (!workFinished && !execution?.actionSettled) {
        if (started) execution?.onRunningAbort?.();
        rejectOnAbort(actionAbortedError());
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    return Promise.race([work, aborted]).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  }

  /** 公开只读查询：当前存在活跃或排队锁的会话 ID 列表（替代 `.locks.keys()`）。 */
  activeSessionIds(): string[] {
    const ids: string[] = [];
    for (const [sid, s] of this.sessions) {
      if (!s.cleared && !isSchedulerIdle(s)) ids.push(sid);
    }
    return ids;
  }

  /** 清场用查询：所有仍有在途任务槽位的会话 ID（含已 clearSession 仍在收尾的槽位，供 teardownMain 彻底中止）。 */
  inFlightSessionIds(): string[] {
    const ids: string[] = [];
    for (const [sid, s] of this.sessions) {
      if (!isSchedulerIdle(s)) ids.push(sid);
    }
    return ids;
  }

  /** 公开只读查询：指定会话是否存在活跃或排队锁（替代 `.locks.has(sid)`）。 */
  hasSessionLock(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    return s !== undefined && !s.cleared && !isSchedulerIdle(s);
  }

  /** 公开只读查询：指定会话当前是否存在排队的会话级写者（如挂起的 `select_page`）。 */
  hasPendingSessionWriter(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    return s !== undefined && s.pendingWriters.length > 0;
  }

  /** 公开只读查询：当前持锁或排队的会话数量（替代 `.locks.size`）。 */
  sessionLockCount(): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (!s.cleared && !isSchedulerIdle(s)) count += 1;
    }
    return count;
  }

  /** 等待指定会话当前全部活跃/排队任务彻底归零（供测试与生命周期收敛使用）。 */
  waitForSessionIdle(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s || isSchedulerIdle(s)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      s.idleWaiters.add(resolve);
    });
  }

  private abortPendingWaiters(s: SessionScheduler): void {
    const queues = [s.pendingRescue, s.pendingWriters, s.pendingReaders];
    for (const q of queues) {
      for (const waiter of q.splice(0)) {
        waiter.reject(actionAbortedError());
      }
    }
  }

  /** 清理会话锁表登记：中止全部排队等待者并标记 cleared，同时保留仍在运行的槽位直至真实归零，防止复用 sessionId 撞并行。 */
  clearSession(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.cleared = true;
    this.abortPendingWaiters(s);
    this.maybeCleanup(sessionId, s);
  }

  /** 清理全部会话锁表登记（同样保留仍在运行的槽位直到真实归零）。 */
  clearAll(): void {
    for (const [sid, s] of [...this.sessions]) {
      s.cleared = true;
      this.abortPendingWaiters(s);
      this.maybeCleanup(sid, s);
    }
  }
}
