/**
 * changeTrackerBusyFallback — `ChangeTracker` 在 ShadowGit 写锁繁忙期的非安全闸快返缓存与解锁收敛器。
 *
 * 设计红线：
 *  - 仅服务被动 UI 模式（`cached` / `revalidate`），`safetyGate`（`fresh: true` / revert / accept / commit plan）绝不走本快返；
 *  - 仅当目标 root 的 ShadowGit 串行锁正被持有且存在同 `(root, baselineHash, scope)` 的最近一次可信 diff 快照时才快返；
 *  - 快返同时跳过 `shadow.hasSnapshot` 二次排队加锁，并在锁释放后按 `(repoName, sessionId)` 单飞触发 `onUnlocked(sessionId)`
 *    经 `session.changesInvalidated` 自动收敛到最新数据；
 *  - 全部缓存字段收拢在类实例内（BoundedLruCache），满足 perf-hygiene P7。
 */

import { BoundedLruCache } from '@shared/boundedCache';

import { canonicalPathKey } from '../util/pathIdentity';
import type { DetailedDiffEntry, DiffEntry } from './changeTrackerTypes';
import { ShadowGit } from './shadowGit';

export interface BusyFallbackShadowLike {
  isRepoLocked(repoKey: string): boolean;
  whenRepoUnlocked?(repoKey: string): Promise<void>;
}

function makeBusyKey(root: string, hash: string, scope: readonly string[] | undefined): string {
  const normRoot = canonicalPathKey(root);
  const scopeSig = scope && scope.length > 0 ? scope.join('\u0000') : '*';
  return `${normRoot}|${hash}|${scopeSig}`;
}

export class LastGoodDiffCache {
  private readonly plain = new BoundedLruCache<string, Map<string, DiffEntry>>({
    maxEntries: 64,
    maxBytes: 4 * 1024 * 1024,
    sizeOf: (k, v) => k.length * 2 + v.size * 96 + 64,
  });

  private readonly detailed = new BoundedLruCache<string, Map<string, DetailedDiffEntry>>({
    maxEntries: 64,
    maxBytes: 4 * 1024 * 1024,
    sizeOf: (k, v) => k.length * 2 + v.size * 128 + 64,
  });

  private readonly pendingUnlockNotifies = new Set<string>();

  recordPlain(root: string, hash: string, scope: readonly string[] | undefined, value: Map<string, DiffEntry>): void {
    this.plain.set(makeBusyKey(root, hash, scope), new Map(value));
  }

  recordDetailed(
    root: string,
    hash: string,
    scope: readonly string[] | undefined,
    value: Map<string, DetailedDiffEntry>,
  ): void {
    this.detailed.set(makeBusyKey(root, hash, scope), new Map(value));
  }

  getPlainIfBusy(
    shadow: BusyFallbackShadowLike,
    root: string,
    hash: string,
    scope: readonly string[] | undefined,
  ): Map<string, DiffEntry> | undefined {
    const repoKey = ShadowGit.repoNameFor(root);
    if (!shadow.isRepoLocked(repoKey)) return undefined;
    const hit = this.plain.get(makeBusyKey(root, hash, scope));
    return hit ? new Map(hit) : undefined;
  }

  getDetailedIfBusy(
    shadow: BusyFallbackShadowLike,
    root: string,
    hash: string,
    scope: readonly string[] | undefined,
  ): Map<string, DetailedDiffEntry> | undefined {
    const repoKey = ShadowGit.repoNameFor(root);
    if (!shadow.isRepoLocked(repoKey)) return undefined;
    const hit = this.detailed.get(makeBusyKey(root, hash, scope));
    return hit ? new Map(hit) : undefined;
  }

  /** 在 ShadowGit 写锁释放后单飞触发会话变更失效通知，推动 UI 自动收敛到新鲜态。 */
  scheduleUnlockConvergence(
    shadow: BusyFallbackShadowLike,
    root: string,
    sessionId: string,
    onUnlocked: ((sessionId: string) => void) | undefined,
  ): void {
    if (!onUnlocked || !shadow.whenRepoUnlocked) return;
    const repoKey = ShadowGit.repoNameFor(root);
    const notifyKey = `${repoKey}\0${sessionId}`;
    if (this.pendingUnlockNotifies.has(notifyKey)) return;
    this.pendingUnlockNotifies.add(notifyKey);
    // 有界兜底超时（30s）：若持锁方子进程挂死导致 whenRepoUnlocked 永不 settle，仍触发一次重探；
    // 超时分支不释放 notifyKey（避免挂死锁下每 30s 泄漏 idleWaiters）；
    // 锁真实释放后清理 notifyKey 并触发收敛通知（若 30s 探针曾提前触发，解锁时再补推一次新态）。
    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      timer = undefined;
      onUnlocked(sessionId);
    }, 30_000);
    timer.unref?.();
    // 必须保留 shadow 方法绑定（严禁解构丢失 this），并用 try/catch 防同步抛错永久占用 notifyKey（Round-10 P0）。
    let unlockedPromise: Promise<unknown>;
    try {
      unlockedPromise = Promise.resolve(shadow.whenRepoUnlocked(repoKey));
    } catch {
      unlockedPromise = Promise.resolve();
    }
    void unlockedPromise
      .catch(() => undefined)
      .finally(() => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.pendingUnlockNotifies.delete(notifyKey);
        try {
          onUnlocked(sessionId);
        } catch {
          /* non-fatal */
        }
      });
  }

  clearForRoots(roots?: readonly string[]): void {
    if (!roots || roots.length === 0) {
      this.plain.clear();
      this.detailed.clear();
      return;
    }
    const targets = new Set(roots.filter(Boolean).map((r) => canonicalPathKey(r)));
    const prune = <V,>(cache: BoundedLruCache<string, V>): void => {
      for (const key of cache.keys()) {
        const sep = key.indexOf('|');
        const keyRoot = sep >= 0 ? key.slice(0, sep) : key;
        if (targets.has(keyRoot)) cache.delete(key);
      }
    };
    prune(this.plain);
    prune(this.detailed);
  }
}
