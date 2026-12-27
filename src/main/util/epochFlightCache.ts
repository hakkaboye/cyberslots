/**
 * epochFlightCache — 通用代次感知 TTL + 在途单飞缓存（L1 工具层，零领域依赖）。
 *
 * 特性：
 *   - `ttlMs = 0` → 纯在途单飞（不落结果缓存，适用于 `sessionGitState` / `worktreeMerge.precheck`）；
 *   - `fresh: true` → 旁路结果缓存并强制启动新一轮请求（不写回覆盖更新代次的并发结果）；
 *   - 代次校验：写入前复核 `getEpoch(key)` 未变更，防止旧在途请求污染新代次缓存。
 */

interface CacheEntry<V> {
  value: V;
  epoch: string | number;
  expiresAt: number;
}

interface FlightEntry<V> {
  epoch: string | number;
  promise: Promise<V>;
}

export interface EpochFlightCacheOptions<V> {
  readonly ttlMs: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
  readonly shouldCache?: (value: V) => boolean;
}

export class EpochFlightCache<V> {
  private readonly entries = new Map<string, CacheEntry<V>>();
  private readonly inflight = new Map<string, FlightEntry<V>>();
  private readonly now: () => number;
  private readonly maxEntries: number;

  constructor(private readonly opts: EpochFlightCacheOptions<V>) {
    this.now = opts.now ?? (() => Date.now());
    this.maxEntries = opts.maxEntries ?? 256;
  }

  get(
    key: string,
    getEpoch: () => string | number,
    loader: () => Promise<V>,
    callOpts?: { fresh?: boolean },
  ): Promise<V> {
    const fresh = callOpts?.fresh === true;
    const epoch = getEpoch();
    const t = this.now();

    if (!fresh && this.opts.ttlMs > 0) {
      const hit = this.entries.get(key);
      if (hit && hit.epoch === epoch && hit.expiresAt > t) {
        this.entries.delete(key);
        this.entries.set(key, hit);
        return Promise.resolve(hit.value);
      }
      if (hit) this.entries.delete(key);
    }

    if (!fresh) {
      const existing = this.inflight.get(key);
      if (existing && existing.epoch === epoch) {
        return existing.promise;
      }
    }

    const flight: FlightEntry<V> = {
      epoch,
      promise: Promise.resolve()
        .then(loader)
        .then((value) => {
          const curEpoch = getEpoch();
          if (
            this.opts.ttlMs > 0 &&
            curEpoch === epoch &&
            (!this.opts.shouldCache || this.opts.shouldCache(value))
          ) {
            this.entries.delete(key);
            this.entries.set(key, { value, epoch, expiresAt: this.now() + this.opts.ttlMs });
            while (this.entries.size > this.maxEntries) {
              const oldest = this.entries.keys().next().value;
              if (oldest === undefined) break;
              this.entries.delete(oldest);
            }
          }
          return value;
        })
        .finally(() => {
          if (this.inflight.get(key) === flight) this.inflight.delete(key);
        }),
    };
    this.inflight.set(key, flight);
    return flight.promise;
  }

  invalidate(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
  }
}
