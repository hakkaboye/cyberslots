/**
 * pathStatMemo — 有界异步 lstat 记忆化表（L1 工具层，仅限 `shadowGitStaging.ts` 热路径使用）。
 *
 * 严格红线（契约 738）：严禁将本模块接入 `shadowGit.ts:197` / `:1822` 同步 `hasSafeShadowParentChain`。
 */

import { lstat } from 'node:fs/promises';
import type { Stats } from 'node:fs';

const DEFAULT_MAX_ENTRIES = 4096;
const DEFAULT_TTL_MS = 2_000;

interface MemoEntry {
  stats: Stats | null;
  expiresAt: number;
}

export class PathStatMemo {
  private readonly cache = new Map<string, MemoEntry>();

  constructor(
    private readonly ttlMs = DEFAULT_TTL_MS,
    private readonly maxEntries = DEFAULT_MAX_ENTRIES,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async lstatAsync(path: string): Promise<Stats | null> {
    const t = this.now();
    const hit = this.cache.get(path);
    if (hit && hit.expiresAt > t) return hit.stats;
    let stats: Stats | null = null;
    try {
      stats = await lstat(path);
    } catch {
      stats = null;
    }
    this.cache.delete(path);
    this.cache.set(path, { stats, expiresAt: t + this.ttlMs });
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    return stats;
  }

  invalidate(path: string): void {
    this.cache.delete(path);
  }

  clear(): void {
    this.cache.clear();
  }
}
