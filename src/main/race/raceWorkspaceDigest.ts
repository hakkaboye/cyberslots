/**
 * raceWorkspaceDigest — 赛马 `audit_repair` 模式的真实工作区内容指纹计算器。
 *
 * 纪律：
 *  - 严禁拿路径串指纹（`workspacePaths.workspaceFingerprint`）冒充内容指纹，也不触碰该在用模块；
 *  - 只读 git 调用复用 `src/main/worktree/gitRunner.ts` 的 `gitRead` / `gitReadExact`
 *    （自动携带 `gitEnv({ GIT_OPTIONAL_LOCKS: '0' })` + `-C cwd`，遵守契约 366）；
 *  - 固定 `--porcelain=v1 -z -uall --no-renames` 配合 `porcelainStatus` 解析，杜绝改名三段错位；
 *  - 文件元信息采 `node:fs/promises` 异步 `stat`（并发上限 8，脏文件上限 500），零同步 fs（守 `perf-hygiene-guard` P1）；
 *  - 非 git 目录、超时（3s）、异常或脏文件超限一律返回 `undefined`，绝不阻断 `audit_repair` 运行；
 *  - 进程级 `BOOT_NONCE` 用于 `wsDigest === undefined` 时的同批并发对齐，杜绝跨重启撞键复用旧 `pendingSubAudits`。
 */

import { createHash, randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gitRead, gitReadExact, porcelainStatus } from '../worktree/gitRunner';

/** 进程启动唯一 nonce：缺 `wsDigest` 时供 `batch:${BOOT_NONCE}:${gen}` 对齐同批并发槽，禁跨重启撞键。 */
export const RACE_AUDIT_BOOT_NONCE = randomUUID();

const GIT_DIGEST_TIMEOUT_MS = 3000;
const MAX_DIRTY_ENTRIES = 500;
const STAT_CONCURRENCY = 8;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * 计算工作区轻量内容指纹（HEAD + porcelain 脏文件集合 + 异步 lstat size/mtimeMs → sha256）。
 * 任何非 git / 超时 / 异常 / 超过 500 条脏文件场景均返回 `undefined`。
 */
export async function computeWorkspaceContentDigest(cwd: string): Promise<string | undefined> {
  if (!cwd || !cwd.trim()) return undefined;
  let head: string;
  let statusRaw: string;
  try {
    [head, statusRaw] = await Promise.all([
      gitRead(cwd, ['rev-parse', 'HEAD'], GIT_DIGEST_TIMEOUT_MS).catch(async () => {
        // 合法 0-commit 空仓（unborn HEAD）仍可对工作树脏文件算指纹；非 git 仓库会在下步 status 失败。
        const sym = await gitRead(cwd, ['symbolic-ref', '-q', 'HEAD'], GIT_DIGEST_TIMEOUT_MS);
        return `unborn:${sym}`;
      }),
      gitReadExact(cwd, ['status', '--porcelain=v1', '-z', '-uall', '--no-renames'], GIT_DIGEST_TIMEOUT_MS),
    ]);
  } catch {
    return undefined;
  }

  const statusMap = porcelainStatus(statusRaw);
  const entries = [...statusMap.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length > MAX_DIRTY_ENTRIES) return undefined;

  const sampled = await mapWithConcurrency(entries, STAT_CONCURRENCY, async ([relPath, xy]) => {
    const absPath = resolve(cwd, relPath);
    try {
      const st = await lstat(absPath);
      return `${xy}\0${relPath}\0${st.size}\0${Math.trunc(st.mtimeMs)}`;
    } catch {
      // 工作树已删除文件（D / AD 等）无磁盘实体，按 deleted 占位保证指纹确定性。
      return `${xy}\0${relPath}\0deleted`;
    }
  });

  const hash = createHash('sha256');
  hash.update(`head:${head}\n`);
  for (const line of sampled) {
    hash.update(line);
    hash.update('\n');
  }
  return hash.digest('hex');
}
