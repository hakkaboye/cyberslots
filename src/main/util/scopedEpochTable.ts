/**
 * scopedEpochTable — 分片根代次表（L1 工具层，零热路径同步 realpathSync.native）。
 *
 * 严格约束（v7.0 Final §C.1 / D16）：
 *   - 仅依赖同层 `./pathIdentity` 的 `canonicalPathKey`（绝不 import `../workspace/workspacePaths`）；
 *   - 内置有界 LRU 物理路径键缓存（512 项 + 30s TTL + `invalidateRootKey` / `clearForTest`）；
 *   - 同时维护 `globalEpoch`、`scopeEpochs` 与单调递增的 `anyMutationEpoch`
 *     （供无参 `ChangeTracker.getDiffCacheEpoch()` 返回保既有单测兼容）。
 */

import { canonicalPathKey } from './pathIdentity';

const ROOT_KEY_CACHE_MAX = 512;
const ROOT_KEY_CACHE_TTL_MS = 30_000;

interface RootKeyCacheEntry {
  key: string;
  expiresAt: number;
}

export class ScopedEpochTable {
  private globalEpoch = 0;
  private anyMutationEpoch = 0;
  private readonly scopeEpochs = new Map<string, number>();
  private readonly rootKeyCache = new Map<string, RootKeyCacheEntry>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  resolveRootKey(raw: string | undefined | null): string {
    if (!raw) return '';
    const t = this.now();
    const cached = this.rootKeyCache.get(raw);
    if (cached && cached.expiresAt > t) {
      this.rootKeyCache.delete(raw);
      this.rootKeyCache.set(raw, cached);
      return cached.key;
    }
    const key = canonicalPathKey(raw);
    this.rootKeyCache.delete(raw);
    this.rootKeyCache.set(raw, { key, expiresAt: t + ROOT_KEY_CACHE_TTL_MS });
    while (this.rootKeyCache.size > ROOT_KEY_CACHE_MAX) {
      const oldest = this.rootKeyCache.keys().next().value;
      if (oldest === undefined) break;
      this.rootKeyCache.delete(oldest);
    }
    return key;
  }

  invalidateRootKey(raw: string): void {
    this.rootKeyCache.delete(raw);
  }

  bumpGlobal(): number {
    this.globalEpoch += 1;
    this.anyMutationEpoch += 1;
    return this.anyMutationEpoch;
  }

  bumpScope(rawRoot: string | undefined | null): number {
    const key = this.resolveRootKey(rawRoot);
    if (!key) return this.bumpGlobal();
    this.anyMutationEpoch += 1;
    const next = (this.scopeEpochs.get(key) ?? 0) + 1;
    this.scopeEpochs.set(key, next);
    return next;
  }

  getAnyMutationEpoch(): number {
    return this.anyMutationEpoch;
  }

  getScopeEpoch(rawRoot: string | undefined | null): string {
    const key = this.resolveRootKey(rawRoot);
    if (!key) return `${this.globalEpoch}:${this.anyMutationEpoch}`;
    return `${this.globalEpoch}:${this.scopeEpochs.get(key) ?? 0}`;
  }

  getCompositeEpoch(rawRoots: Iterable<string>): string {
    const uniqueKeys = new Set<string>();
    for (const raw of rawRoots) {
      const key = this.resolveRootKey(raw);
      if (key) uniqueKeys.add(key);
    }
    const sorted = [...uniqueKeys].sort();
    const parts = sorted.map((k) => `${k}=${this.scopeEpochs.get(k) ?? 0}`);
    return `${this.globalEpoch}|${parts.join(',')}`;
  }

  clearForTest(): void {
    this.globalEpoch = 0;
    this.anyMutationEpoch = 0;
    this.scopeEpochs.clear();
    this.rootKeyCache.clear();
  }
}
