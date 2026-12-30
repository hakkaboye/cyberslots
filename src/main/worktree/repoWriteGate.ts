/**
 * repoWriteGate — 仓库写互斥闸与 worktree 写世代的唯一真源。
 *
 * 合体承载：
 *  1. 规范化 KeyedMutex（以 repoLockKey = canonical(path.resolve(checkoutTop, gitCommonDir)) 为键）；
 *  2. 全局 worktree 写世代（worktreeWriteEpoch / activeWorktreeWriters），供 mergePrecheck 判定写前/写后边界；
 *  3. activePushBranches（token 引用计数），阻止并发删检出/删分支击穿在途网络 push。
 *
 * 依赖方向：仅依赖 gitRunner + concurrency + workspacePaths（严禁反向引入 worktreeMerge / WorktreeService）。
 */

import { resolve as resolvePath } from 'node:path';

import { createKeyedMutex } from '../util/concurrency';
import { canonicalWorkspaceRoot, workspacePathKey } from '../workspace/workspacePaths';
import { checkoutGitSnapshotService } from './checkoutGitSnapshotService';
import { gitReadRaw, NOT_GIT_REPO_RE } from './gitRunner';

const repoLocks = createKeyedMutex<string>();

let worktreeWriteEpoch = 0;
let activeWorktreeWriters = 0;

/** 规范化同步锁键（调用方已掌握绝对路径如 repoRoot / commonDir / checkoutTop 时直接用）。 */
export function normalizeRepoLockKey(key: string): string {
  try {
    return workspacePathKey(canonicalWorkspaceRoot(key));
  } catch {
    return workspacePathKey(key);
  }
}

/**
 * 解析仓库级写互斥键（repoLockKey）：
 * 先调 `git rev-parse --git-common-dir`（普通仓返回相对 `.git`、子目录 `../../.git`、linked worktree 绝对路径），
 * 先相对 `cwd` `path.resolve`，再 `workspacePathKey(canonicalWorkspaceRoot(...))`。
 * 源仓已删或探测失败时回落规范化 `cwd`。
 */
export async function resolveRepoLockKey(
  cwd: string,
  opts?: { strict?: boolean },
): Promise<string> {
  let res = await gitReadRaw(cwd, ['rev-parse', '--git-common-dir'], 5000);
  if (res.code === -1) {
    res = await gitReadRaw(cwd, ['rev-parse', '--git-common-dir'], 5000);
  }
  if (res.code === 0) {
    const raw = res.stdout.trim();
    if (raw) {
      return normalizeRepoLockKey(resolvePath(cwd, raw));
    }
  }
  if (
    opts?.strict &&
    (res.code !== 128 || !NOT_GIT_REPO_RE.test(res.stderr) || /not a git repository:/i.test(res.stderr))
  ) {
    throw new Error(`resolveRepoLockKey failed (code=${res.code}): ${res.stderr.trim()}`);
  }
  return normalizeRepoLockKey(cwd);
}

/** 读取当前 worktree 写操作世代与活跃写者数。 */
export function getWorktreeWriteState(): { epoch: number; activeWriters: number } {
  return { epoch: worktreeWriteEpoch, activeWriters: activeWorktreeWriters };
}

/** 包裹任何会修改 worktree / 分支 / stash / ref 的写块：入场与 finally 均推进世代，多仓写全程维持 activeWriters > 0。 */
export async function withWorktreeWrite<T>(fn: () => Promise<T>): Promise<T> {
  worktreeWriteEpoch += 1;
  activeWorktreeWriters += 1;
  try {
    return await fn();
  } finally {
    activeWorktreeWriters -= 1;
    worktreeWriteEpoch += 1;
  }
}

/** 持规范化仓库级互斥锁并推进写世代（唯一写入口，消除死锁与世代脱钩；写完即失效该仓库全部检出快照缓存）。 */
export function withRepoWrite<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const normKey = normalizeRepoLockKey(lockKey);
  return repoLocks.run(normKey, async () => {
    try {
      return await withWorktreeWrite(fn);
    } finally {
      checkoutGitSnapshotService.invalidate(lockKey, 'repo');
    }
  });
}

/** 观测锁是否正被持有（仅单测与诊断使用）。 */
export function isRepoLockHeld(lockKey: string): boolean {
  return repoLocks.isLocked(normalizeRepoLockKey(lockKey));
}

/** ── 在途网络 Push 分支登记（token 引用计数，避免并发删检出/删分支） ── */

const activePushTokens = new Map<string, Set<symbol>>();

export function pushBranchKey(repoLockKey: string, branch: string): string {
  const normRepo = normalizeRepoLockKey(repoLockKey);
  const normBranch =
    process.platform === 'win32' || process.platform === 'darwin' ? branch.toLowerCase() : branch;
  return `${normRepo}\u0000${normBranch}`;
}

export function acquirePushBranch(repoLockKey: string, branch: string): { release: () => void } {
  const key = pushBranchKey(repoLockKey, branch);
  const token = Symbol('push');
  let set = activePushTokens.get(key);
  if (!set) {
    set = new Set();
    activePushTokens.set(key, set);
  }
  set.add(token);
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      const cur = activePushTokens.get(key);
      if (!cur) return;
      cur.delete(token);
      if (cur.size === 0) activePushTokens.delete(key);
    },
  };
}

export function isPushActive(repoLockKey: string, branch: string): boolean {
  const set = activePushTokens.get(pushBranchKey(repoLockKey, branch));
  return !!set && set.size > 0;
}
