/**
 * changesFlightCoordinator — 会话变更清单并发请求单飞去重器（零 store/electron 依赖）。
 *
 * 硬约束：每会话同一时刻最多 1 个在途 IPC。
 * - 同 key 并发复用同一在途 Promise；
 * - 不同 key（如刷新代次递增）不再穿透并发发请求，而是合并为单条 trailing 补拉，
 *   待在途落地后执行一次，既保新鲜度又杜绝慢请求期间 IPC 堆积。
 */

export interface ChangesFlightCoordinatorOptions {
  readonly isDeleted?: (sessionId: string) => boolean;
}

interface SessionFlightState<T> {
  activeKey: string;
  activePromise: Promise<T>;
  pending?: {
    key: string;
    fetcher: () => Promise<T>;
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (err: unknown) => void;
  };
}

export class ChangesFlightCoordinator<T = unknown[]> {
  private readonly flightsBySession = new Map<string, SessionFlightState<T>>();
  private isDeleted: (sessionId: string) => boolean;

  constructor(
    private readonly emptyValue: () => T,
    opts?: ChangesFlightCoordinatorOptions,
  ) {
    this.isDeleted = opts?.isDeleted ?? (() => false);
  }

  configure(opts: ChangesFlightCoordinatorOptions): void {
    if (opts.isDeleted) this.isDeleted = opts.isDeleted;
  }

  clearSession(sessionId: string): void {
    const cur = this.flightsBySession.get(sessionId);
    this.flightsBySession.delete(sessionId);
    if (cur?.pending) cur.pending.resolve(this.emptyValue());
  }

  clearAll(): void {
    const all = [...this.flightsBySession.values()];
    this.flightsBySession.clear();
    for (const cur of all) {
      if (cur.pending) cur.pending.resolve(this.emptyValue());
    }
  }

  hasInFlight(sessionId: string): boolean {
    return this.flightsBySession.has(sessionId);
  }

  fetchDeduped(
    sessionId: string,
    inflightKey: string,
    fetcher: () => Promise<T>,
  ): Promise<T> {
    if (this.isDeleted(sessionId)) {
      return Promise.resolve(this.emptyValue());
    }
    const existing = this.flightsBySession.get(sessionId);
    if (existing) {
      if (existing.activeKey === inflightKey) return existing.activePromise;
      if (existing.pending) {
        existing.pending.key = inflightKey;
        existing.pending.fetcher = fetcher;
        return existing.pending.promise;
      }
      const { promise, resolve, reject } = Promise.withResolvers<T>();
      existing.pending = { key: inflightKey, fetcher, promise, resolve, reject };
      return promise;
    }

    let state!: SessionFlightState<T>;
    const run = (key: string, fn: () => Promise<T>): Promise<T> => {
      let raw: Promise<T>;
      try {
        raw = Promise.resolve(fn());
      } catch (err) {
        raw = Promise.reject(err);
      }
      const active = raw.finally(() => {
        if (this.flightsBySession.get(sessionId) !== state) return;
        const next = state.pending;
        if (next) {
          state.pending = undefined;
          if (this.isDeleted(sessionId)) {
            this.flightsBySession.delete(sessionId);
            next.resolve(this.emptyValue());
            return;
          }
          state.activeKey = next.key;
          const nextPromise = run(next.key, next.fetcher);
          state.activePromise = nextPromise;
          nextPromise.then(next.resolve, next.reject);
          return;
        }
        this.flightsBySession.delete(sessionId);
      });
      return active;
    };

    state = {
      activeKey: inflightKey,
      activePromise: Promise.resolve(this.emptyValue()),
    };
    this.flightsBySession.set(sessionId, state);
    state.activePromise = run(inflightKey, fetcher);
    return state.activePromise;
  }
}

export const changesFlights = new ChangesFlightCoordinator<unknown[]>(() => []);

export function fetchChangesDeduped<T>(
  sessionId: string,
  inflightKey: string,
  fetcher: () => Promise<T[]>,
): Promise<T[]> {
  return changesFlights.fetchDeduped(sessionId, inflightKey, fetcher) as Promise<T[]>;
}
