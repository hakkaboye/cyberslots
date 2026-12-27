/**
 * gitShipOps — 统一提交与安全推送执行内核。
 *
 * 纪律：
 *  - 严禁 import worktreeMerge / worktreeManage / WorktreeService（单向无环）；
 *  - 全链路走常规 Git 钩子，禁用 --no-verify；
 *  - selected-paths 使用独立临时 GIT_INDEX_FILE（失败/崩溃对真实 .git/index 零残留！）；
 *  - commit 与 push 严格拆开；push 持独立 token 不堵 repoWriteGate。
 */

import { mkdtempSync } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const GIT_FULL_SHA_RE = /^[0-9a-f]{40,64}$/i;

async function probePathExists(p: string): Promise<'exists' | 'missing' | 'error'> {
  try {
    await lstat(p);
    return 'exists';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'error';
  }
}

import {
  classifyGitShipError,
  formatGitErrorOutput,
  type GitCommitRepoResult,
  type GitPushRepoResult,
  type GitShipErrorCode,
} from '@shared/gitShip';
import { log } from '../log/logger';
import { applyLinuxStaticPathFallback, waitForDarwinLoginShellEnv } from '../platform/loginShellPath';
import { gitRaw, gitRawPathspec, gitRead, gitReadRaw, gitSpawnRaw } from './gitRunner';
import {
  computePathSignature,
  detectRepoOpInProgress,
  expandPorcelainEntries,
  isInsideNestedGitRepo,
  isUnmergedCode,
  listGitRemotes,
  readGitlinkPaths,
  readHeadAndBranch,
  resolvePushTarget,
  resolveSafeSingleRelPath,
} from './gitShipProbe';
import { acquirePushBranch, pushBranchKey, resolveRepoLockKey, withRepoWrite } from './repoWriteGate';
import { isUnderSharedDepLinks, listSharedDepLinks } from './sharedDeps';

export const GIT_COMMIT_TIMEOUT_MS = 10 * 60_000;
export const GIT_PUSH_TIMEOUT_MS = 120_000;
const GIT_MSG_UNSET_ENV: readonly string[] = ['LC_ALL'];
const GIT_MSG_ENV: Record<string, string> = { LC_MESSAGES: 'C', LANGUAGE: 'C' };

let linuxPathFallbackApplied = false;

/** 确保提交/推送子进程具备完整工具链 PATH（darwin 登录 shell + linux 静态工具链兜底）。 */
export async function ensureGitShipEnv(): Promise<void> {
  await waitForDarwinLoginShellEnv();
  if (!linuxPathFallbackApplied && process.platform === 'linux') {
    linuxPathFallbackApplied = true;
    applyLinuxStaticPathFallback();
  }
}

function classifyCommitFailure(raw: string, timedOut: boolean, exitCode: number | null): GitShipErrorCode {
  const code = classifyGitShipError(raw, timedOut);
  if (code !== 'UNKNOWN' || timedOut) return code;
  // git commit 直接透传 pre-commit / commit-msg 钩子自身输出，常不含 "hook" 字样；排除 -1/126/127/128 及已知 git 自身错误。
  if (
    exitCode !== null &&
    exitCode > 0 &&
    exitCode < 126 &&
    !/nothing to commit|nothing added to commit|no changes added to commit|author identity unknown|please tell me who you are|empty(?: merge)? commit message|aborting commit as it would be empty|pathspec .* did not match|insufficient permission/i.test(raw)
  ) {
    return 'HOOK_FAILED';
  }
  return code;
}

function makeCommitError(
  checkoutKey: string,
  repoLockKey: string,
  branch: string,
  code: GitShipErrorCode,
  rawOutput: string,
): GitCommitRepoResult {
  const formatted = formatGitErrorOutput(rawOutput);
  return {
    checkoutKey,
    repoLockKey,
    branch,
    status: 'error',
    code,
    stderrTail: formatted.stderrTail,
    detail: formatted.detail,
    truncated: formatted.truncated,
  };
}

function makePushError(
  checkoutKey: string,
  repoLockKey: string,
  branch: string,
  code: GitShipErrorCode,
  rawOutput: string,
  remote?: string,
  remoteBranch?: string,
): GitPushRepoResult {
  const formatted = formatGitErrorOutput(rawOutput);
  return {
    checkoutKey,
    repoLockKey,
    branch,
    ...(remote ? { remote } : {}),
    ...(remoteBranch ? { remoteBranch } : {}),
    status: 'error',
    code,
    stderrTail: formatted.stderrTail,
    detail: formatted.detail,
    truncated: formatted.truncated,
  };
}

export interface SelectedPathsCommitInput {
  mode: 'selected-paths';
  checkoutKey: string;
  repoLockKey: string;
  checkoutTop: string;
  expectedBranch: string;
  /** unborn 传 ''。 */
  expectedHead: string;
  message: string;
  entries: ReadonlyArray<{ path: string; signature: string }>;
}

export interface WorktreeAllCommitInput {
  mode: 'worktree-all';
  checkoutKey: string;
  repoLockKey: string;
  checkoutTop: string;
  message: string;
}

export type CommitCheckoutInput = SelectedPathsCommitInput | WorktreeAllCommitInput;

/** 读取真实索引已暂存但不在 HEAD 树的路径（用于准确触发 git add -f --）；失败 fail-closed。 */
async function readIndexOnlyPaths(
  checkoutTop: string,
  hasHead: boolean,
): Promise<{ ok: true; paths: Set<string> } | { ok: false; stderr: string }> {
  const idxRes = await gitReadRaw(checkoutTop, ['ls-files', '--cached', '-z'], 15_000);
  if (idxRes.code !== 0) return { ok: false, stderr: idxRes.stderr || 'git ls-files --cached failed' };
  const inIndex = new Set(idxRes.stdout.split('\0').filter(Boolean));
  if (!hasHead) return { ok: true, paths: inIndex };
  const headRes = await gitReadRaw(checkoutTop, ['ls-tree', '-r', '--name-only', '-z', 'HEAD'], 15_000);
  if (headRes.code !== 0) return { ok: false, stderr: headRes.stderr || 'git ls-tree HEAD failed' };
  for (const p of headRes.stdout.split('\0')) {
    if (p) inIndex.delete(p);
  }
  return { ok: true, paths: inIndex };
}

/**
 * 锁内提交内核（调用方必须已持有 repoWriteGate.withRepoWrite(repoLockKey)）。
 */
export async function commitCheckoutUnlocked(input: CommitCheckoutInput): Promise<GitCommitRepoResult> {
  const { checkoutKey, repoLockKey, checkoutTop, message } = input;
  const startedAt = Date.now();

  const dirState = await probePathExists(checkoutTop);
  if (dirState !== 'exists') {
    return makeCommitError(
      checkoutKey,
      repoLockKey,
      '',
      'PROBE_FAILED',
      dirState === 'missing' ? 'checkout directory missing' : 'checkout directory inaccessible',
    );
  }

  let headInfo: Awaited<ReturnType<typeof readHeadAndBranch>>;
  try {
    headInfo = await readHeadAndBranch(checkoutTop);
  } catch (err) {
    return makeCommitError(checkoutKey, repoLockKey, '', 'PROBE_FAILED', err instanceof Error ? err.message : String(err));
  }
  const curBranch = headInfo.branch;

  if (input.mode === 'worktree-all') {
    const porcelain = await expandPorcelainEntries(checkoutTop).catch((err) => {
      return err instanceof Error ? err : new Error(String(err));
    });
    if (porcelain instanceof Error) {
      return makeCommitError(checkoutKey, repoLockKey, curBranch, 'PROBE_FAILED', porcelain.message);
    }
    if (porcelain.dirtyCount === 0) {
      return { checkoutKey, repoLockKey, branch: curBranch, status: 'noop' };
    }
    const links = (await listSharedDepLinks(checkoutTop)).map((l) => (l.endsWith('/') ? l.slice(0, -1) : l));
    const excludeLinks: string[] = [];
    for (const l of links) {
      // 严禁对 check-ignore 叠 LIT（Git 2.43 下 exit 128）；worktree-all 遇 128 保持 fail-closed 严防软链入仓。
      const ig = await gitRaw(checkoutTop, ['check-ignore', '-q', '--', l], 15_000, GIT_MSG_ENV, GIT_MSG_UNSET_ENV);
      if (ig.code === 1) excludeLinks.push(l);
      else if (ig.code !== 0) {
        return makeCommitError(
          checkoutKey,
          repoLockKey,
          curBranch,
          'PROBE_FAILED',
          ig.stderr || `git check-ignore failed with code ${ig.code}`,
        );
      }
    }
    const addArgs = excludeLinks.length
      ? ['add', '-A', '--', '.', ...excludeLinks.map((l) => `:(exclude,literal)${l}`)]
      : ['add', '-A'];
    // 此处绝不叠 LIT，否则 :(exclude,literal) 失效破坏契约 393！
    const addRes = await gitRaw(checkoutTop, addArgs, 30_000, GIT_MSG_ENV, GIT_MSG_UNSET_ENV);
    if (addRes.code !== 0) {
      return makeCommitError(checkoutKey, repoLockKey, curBranch, classifyGitShipError(addRes.stderr), addRes.stderr || addRes.stdout || 'git add failed');
    }
    const beforeHead = headInfo.unborn ? '' : (headInfo.headSha ?? '');
    const commitRes = await gitSpawnRaw(checkoutTop, ['commit', '-F', '-'], {
      input: message,
      timeoutMs: GIT_COMMIT_TIMEOUT_MS,
      extraEnv: GIT_MSG_ENV,
      unsetEnv: GIT_MSG_UNSET_ENV,
    });
    if (commitRes.code !== 0 || commitRes.timedOut) {
      // post-commit / gc --auto 超时可能发生在新 HEAD 已生成之后，先复核 HEAD 避免误报未提交。
      const afterRes = await gitReadRaw(checkoutTop, ['rev-parse', 'HEAD'], 5000);
      const afterHead = afterRes.code === 0 ? afterRes.stdout.trim() : '';
      if (GIT_FULL_SHA_RE.test(afterHead) && afterHead !== beforeHead) {
        log.warn('gitShip', 'worktree-all commit created before hook/gc failure', { checkoutKey, hash: afterHead.slice(0, 7), timedOut: commitRes.timedOut });
        return { checkoutKey, repoLockKey, branch: curBranch, status: 'done', hash: afterHead.slice(0, 7), ...(commitRes.timedOut ? { postCommitTimeout: true } : {}) };
      }
      const combined = `${commitRes.stderr}\n${commitRes.stdout}`;
      const code = classifyCommitFailure(combined, commitRes.timedOut, commitRes.code);
      log.warn('gitShip', 'worktree-all commit failed', { checkoutKey, code, durationMs: Date.now() - startedAt, timedOut: commitRes.timedOut });
      return makeCommitError(checkoutKey, repoLockKey, curBranch, code, combined);
    }
    const hash = await gitRead(checkoutTop, ['rev-parse', '--short', 'HEAD']).catch(() => '');
    log.info('gitShip', 'worktree-all commit done', { checkoutKey, hash, durationMs: Date.now() - startedAt });
    return { checkoutKey, repoLockKey, branch: curBranch, status: 'done', hash };
  }

  // ── 2A: selected-paths（独立临时 GIT_INDEX_FILE，失败/超时对真实 .git/index 零残留） ──
  let op: Awaited<ReturnType<typeof detectRepoOpInProgress>>;
  try {
    op = await detectRepoOpInProgress(checkoutTop);
  } catch (err) {
    return makeCommitError(checkoutKey, repoLockKey, curBranch, 'PROBE_FAILED', err instanceof Error ? err.message : String(err));
  }
  if (op) {
    return makeCommitError(checkoutKey, repoLockKey, curBranch, 'REPO_OP_IN_PROGRESS', `repository operation in progress: ${op}`);
  }
  const actualHead = headInfo.unborn ? '' : (headInfo.headSha ?? '');
  if (curBranch !== input.expectedBranch) {
    return makeCommitError(checkoutKey, repoLockKey, curBranch, 'BRANCH_CHANGED', `branch changed: expected ${input.expectedBranch || '(detached)'}, got ${curBranch || '(detached)'}`);
  }
  if (actualHead !== input.expectedHead) {
    return makeCommitError(checkoutKey, repoLockKey, curBranch, 'PLAN_STALE', 'HEAD changed since commit plan was loaded');
  }

  let porcelain: Awaited<ReturnType<typeof expandPorcelainEntries>>;
  let depLinks: string[];
  let gitlinks: Set<string>;
  try {
    [porcelain, depLinks, gitlinks] = await Promise.all([
      expandPorcelainEntries(checkoutTop),
      listSharedDepLinks(checkoutTop),
      readGitlinkPaths(checkoutTop),
    ]);
  } catch (err) {
    return makeCommitError(checkoutKey, repoLockKey, curBranch, 'PROBE_FAILED', err instanceof Error ? err.message : String(err));
  }
  const linkSet = new Set(depLinks.map((l) => (l.endsWith('/') ? l.slice(0, -1) : l)));

  const validatedEntries: Array<{ rel: string; exists: boolean }> = [];
  for (const item of input.entries) {
    const safeRel = await resolveSafeSingleRelPath(checkoutTop, item.path);
    const isGitlink = Boolean(safeRel && gitlinks.has(safeRel));
    if (
      !safeRel ||
      linkSet.has(safeRel) ||
      isUnderSharedDepLinks(safeRel, depLinks) ||
      (!isGitlink && (await isInsideNestedGitRepo(checkoutTop, safeRel)))
    ) {
      return makeCommitError(checkoutKey, repoLockKey, curBranch, 'PLAN_STALE', `path is not committable: ${item.path}`);
    }
    const codes = porcelain.byPath.get(safeRel) ?? [];
    if (codes.length === 0) continue; // 已经变干净，跳过
    if (codes.some(isUnmergedCode) || (codes.includes('??') && codes.some((c) => c[0] === 'D')) || codes.some((c) => c === 'AD')) {
      return makeCommitError(checkoutKey, repoLockKey, curBranch, 'PLAN_STALE', `path entered blocked state: ${safeRel}`);
    }
    const sig = await computePathSignature(checkoutTop, safeRel, isGitlink);
    if (sig !== item.signature) {
      return makeCommitError(checkoutKey, repoLockKey, curBranch, 'PLAN_STALE', `file changed since plan: ${safeRel}`);
    }
    if (isGitlink && sig.endsWith(':dirty')) {
      return makeCommitError(checkoutKey, repoLockKey, curBranch, 'PLAN_STALE', `submodule has uncommitted changes: ${safeRel}`);
    }
    const abs = join(checkoutTop, ...safeRel.split('/'));
    let fileExists = false;
    try {
      const st = await lstat(abs);
      if (st.isDirectory() && !isGitlink && !st.isSymbolicLink()) {
        return makeCommitError(checkoutKey, repoLockKey, curBranch, 'PLAN_STALE', `directory path is not committable: ${safeRel}`);
      }
      fileExists = true;
      // 大小写不敏感 FS 上 git mv foo.ts Foo.ts 或 dir/a.ts Dir/a.ts 时 lstat('foo.ts') 会命中新路径；
      // 从 checkoutTop 逐段核验 readdir 精确大小写（darwin 统一 NFC 防 APFS NFD 假阴性）。
      if (
        (process.platform === 'win32' || process.platform === 'darwin') &&
        codes.some((c) => c[0] === 'D' || c[1] === 'D')
      ) {
        const normName = (s: string): string => (process.platform === 'darwin' ? s.normalize('NFC') : s);
        let curDir = checkoutTop;
        for (const seg of safeRel.split('/')) {
          const entries = await readdir(curDir);
          const target = normName(seg);
          if (!entries.some((entry) => normName(entry) === target)) {
            fileExists = false;
            break;
          }
          curDir = join(curDir, seg);
        }
      }
    } catch (err) {
      const errCode = (err as NodeJS.ErrnoException).code;
      if (errCode !== 'ENOENT' && errCode !== 'ENOTDIR') {
        return makeCommitError(checkoutKey, repoLockKey, curBranch, 'PROBE_FAILED', `cannot stat ${safeRel}`);
      }
    }
    validatedEntries.push({ rel: safeRel, exists: fileExists });
  }

  if (validatedEntries.length === 0) {
    return { checkoutKey, repoLockKey, branch: curBranch, status: 'noop' };
  }

  const indexOnlyRes = await readIndexOnlyPaths(checkoutTop, !headInfo.unborn);
  if (!indexOnlyRes.ok) {
    return makeCommitError(checkoutKey, repoLockKey, curBranch, 'PROBE_FAILED', indexOnlyRes.stderr);
  }
  const indexOnly = indexOnlyRes.paths;
  const normalAdd: string[] = [];
  const forceAdd: string[] = [];
  const removePaths: string[] = [];

  for (const v of validatedEntries) {
    if (!v.exists) {
      if (!headInfo.unborn) removePaths.push(v.rel);
      continue;
    }
    if (indexOnly.has(v.rel)) {
      // 严格不叠 LIT！--no-index 精确判 staged A/AM 是否命中 .gitignore
      const ig = await gitRaw(checkoutTop, ['check-ignore', '--no-index', '-q', '--', v.rel], 15_000, GIT_MSG_ENV, GIT_MSG_UNSET_ENV);
      if (ig.code === 0) {
        forceAdd.push(v.rel);
        continue;
      }
      // 仓内软链下路径或 :(foo) 魔法名返回 128 → 安全跳过 -f，按普通 add 处理
      if (ig.code !== 1 && ig.code !== 128) {
        return makeCommitError(checkoutKey, repoLockKey, curBranch, 'PROBE_FAILED', ig.stderr || `check-ignore exited ${ig.code}`);
      }
    }
    normalAdd.push(v.rel);
  }

  // 创建临时目录（切勿预建 0 字节 index 文件，交由 git 新建！）
  let tmpDir: string;
  try {
    tmpDir = mkdtempSync(join(tmpdir(), 'cs-gi-'));
  } catch (err) {
    return makeCommitError(checkoutKey, repoLockKey, curBranch, 'PROBE_FAILED', err instanceof Error ? err.message : String(err));
  }
  const tmpIndex = join(tmpDir, 'index');
  const tmpEnv: Record<string, string> = { GIT_INDEX_FILE: tmpIndex, ...GIT_MSG_ENV };
  try {
    if (!headInfo.unborn) {
      const rt = await gitRaw(checkoutTop, ['read-tree', 'HEAD'], 30_000, tmpEnv, GIT_MSG_UNSET_ENV);
      if (rt.code !== 0) {
        return makeCommitError(checkoutKey, repoLockKey, curBranch, 'PROBE_FAILED', rt.stderr || 'git read-tree HEAD failed');
      }
    }
    // 必须先执行 rm --cached 再执行 add/add -f：core.ignorecase=true 下 git mv foo.ts Foo.ts
    // 若后跑 rm --cached foo.ts 会把刚加入 tmpIndex 的 Foo.ts 一并移除。
    if (removePaths.length > 0) {
      const rm = await gitRawPathspec(checkoutTop, ['rm', '--cached', '--ignore-unmatch', '-q'], removePaths, 60_000, true, undefined, tmpEnv);
      if (rm.code !== 0) {
        return makeCommitError(checkoutKey, repoLockKey, curBranch, classifyGitShipError(rm.stderr), rm.stderr || rm.stdout || 'git rm --cached failed');
      }
    }
    if (normalAdd.length > 0) {
      const add = await gitRawPathspec(checkoutTop, ['add'], normalAdd, 60_000, true, undefined, tmpEnv);
      if (add.code !== 0) {
        return makeCommitError(checkoutKey, repoLockKey, curBranch, classifyGitShipError(add.stderr), add.stderr || add.stdout || 'git add failed');
      }
    }
    if (forceAdd.length > 0) {
      const addF = await gitRawPathspec(checkoutTop, ['add', '-f'], forceAdd, 60_000, true, undefined, tmpEnv);
      if (addF.code !== 0) {
        return makeCommitError(checkoutKey, repoLockKey, curBranch, classifyGitShipError(addF.stderr), addF.stderr || addF.stdout || 'git add -f failed');
      }
    }

    const commitRes = await gitSpawnRaw(checkoutTop, ['commit', '-F', '-'], {
      input: message,
      timeoutMs: GIT_COMMIT_TIMEOUT_MS,
      extraEnv: tmpEnv,
      unsetEnv: GIT_MSG_UNSET_ENV,
    });
    let postCommitTimeout = false;
    const newHeadRes = await gitReadRaw(checkoutTop, ['rev-parse', 'HEAD'], 5000);
    const newHead = newHeadRes.code === 0 ? newHeadRes.stdout.trim() : '';
    const headAdvanced = GIT_FULL_SHA_RE.test(newHead) && newHead !== actualHead;
    if (commitRes.code !== 0 || commitRes.timedOut) {
      if (!headAdvanced) {
        const combined = `${commitRes.stderr}\n${commitRes.stdout}`;
        const code = classifyCommitFailure(combined, commitRes.timedOut, commitRes.code);
        log.warn('gitShip', 'selected-paths commit failed', { checkoutKey, code, durationMs: Date.now() - startedAt, timedOut: commitRes.timedOut });
        return makeCommitError(checkoutKey, repoLockKey, curBranch, code, combined);
      }
      postCommitTimeout = commitRes.timedOut;
      log.warn('gitShip', 'selected-paths commit created before hook/gc failure', { checkoutKey, hash: newHead.slice(0, 7), timedOut: commitRes.timedOut });
    }

    const shortHash = headAdvanced ? newHead.slice(0, 7) : '';

    // 仅在提交成功后用「真实前后树差」同步真实 .git/index（覆盖 pre-commit / lint-staged 额外生成/改写文件）
    let indexSyncFailed = false;
    let indexSyncError: string | undefined;
    if (!headAdvanced) {
      indexSyncFailed = true;
      indexSyncError = newHeadRes.stderr || 'failed to read new HEAD after commit';
    } else {
      const diffRes = headInfo.unborn
        ? await gitReadRaw(checkoutTop, ['ls-tree', '-r', '--name-only', '-z', newHead], 15_000)
        : await gitReadRaw(checkoutTop, ['diff', '--name-only', '-z', '--no-renames', actualHead, newHead], 15_000);
      if (diffRes.code !== 0) {
        indexSyncFailed = true;
        indexSyncError = diffRes.stderr || `git diff/ls-tree failed (code=${diffRes.code})`;
        log.warn('gitShip', 'post-commit tree diff failed', { checkoutKey, code: diffRes.code });
      } else {
        const actualPaths = diffRes.stdout.split('\0').filter(Boolean);
        if (actualPaths.length > 0) {
          const resetRes = await gitRawPathspec(checkoutTop, ['reset', '-q', 'HEAD'], actualPaths, 30_000);
          if (resetRes.code !== 0) {
            indexSyncFailed = true;
            indexSyncError = formatGitErrorOutput(resetRes.stderr || resetRes.stdout).stderrTail || `git reset exited ${resetRes.code}`;
            log.warn('gitShip', 'post-commit real index sync failed', { checkoutKey, code: resetRes.code });
          }
        }
      }
    }

    log.info('gitShip', 'selected-paths commit done', { checkoutKey, hash: shortHash, files: validatedEntries.length, durationMs: Date.now() - startedAt, indexSyncFailed });
    return {
      checkoutKey,
      repoLockKey,
      branch: curBranch,
      status: 'done',
      hash: shortHash,
      ...(postCommitTimeout ? { postCommitTimeout: true } : {}),
      ...(indexSyncFailed ? { indexSyncFailed: true, indexSyncError } : {}),
    };
  } finally {
    try {
      await rm(tmpDir, { recursive: true, force: true });
    } catch (err) {
      log.warn('gitShip', 'failed to cleanup temp index dir', { tmpDir }, err instanceof Error ? err : undefined);
    }
  }
}

/** 持 repoWriteGate 互斥锁的统一提交入口。 */
export async function commitCheckout(input: CommitCheckoutInput): Promise<GitCommitRepoResult> {
  await ensureGitShipEnv();
  return withRepoWrite(input.repoLockKey, () => commitCheckoutUnlocked(input));
}

export interface PushBranchInput {
  checkoutKey: string;
  repoLockKey: string;
  checkoutTop: string;
  expectedBranch: string;
  expectedHead: string;
  remote?: string;
  remoteBranch?: string;
  setUpstream?: boolean;
}

const pushFlights = new Map<string, Promise<GitPushRepoResult>>();

/** 独立推送内核：不占 repoWriteGate 阻塞本地读写，不锁会话；防误推 main 与并发删分支。 */
export async function pushBranch(input: PushBranchInput): Promise<GitPushRepoResult> {
  let repoLockKey = input.repoLockKey;
  if (!repoLockKey) {
    try {
      repoLockKey = await resolveRepoLockKey(input.checkoutTop, { strict: true });
    } catch (err) {
      return makePushError(
        input.checkoutKey,
        '',
        input.expectedBranch,
        'PROBE_FAILED',
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  const flightKey = pushBranchKey(repoLockKey, input.expectedBranch);
  const existing = pushFlights.get(flightKey);
  if (existing) {
    return {
      checkoutKey: input.checkoutKey,
      repoLockKey,
      branch: input.expectedBranch,
      status: 'error',
      code: 'PUSH_IN_PROGRESS',
      stderrTail: 'push already in progress',
    };
  }
  const normalizedInput = repoLockKey === input.repoLockKey ? input : { ...input, repoLockKey };
  const run = runPushBranch(normalizedInput).finally(() => {
    if (pushFlights.get(flightKey) === run) pushFlights.delete(flightKey);
  });
  pushFlights.set(flightKey, run);
  return run;
}

async function runPushBranch(input: PushBranchInput): Promise<GitPushRepoResult> {
  const { checkoutKey, checkoutTop, expectedBranch, expectedHead, repoLockKey } = input;
  const startedAt = Date.now();

  await ensureGitShipEnv();

  let pushToken: { release: () => void } | null = null;
  let remote = '';
  let remoteBranch = '';
  let targetRef = '';
  let hadUpstream = false;

  try {
    // 极短锁原子校验并登记 pushToken（防与删分支/删检出并发 TOCTOU）
    const prep = await withRepoWrite<
      | { ok: true; remote: string; remoteBranch: string; targetRef: string; hadUpstream: boolean; token: { release: () => void } }
      | { ok: false; result: GitPushRepoResult }
    >(repoLockKey, async () => {
      if ((await probePathExists(checkoutTop)) !== 'exists') {
        return { ok: false, result: makePushError(checkoutKey, repoLockKey, expectedBranch, 'PROBE_FAILED', 'checkout missing or inaccessible') };
      }
      let headInfo: Awaited<ReturnType<typeof readHeadAndBranch>>;
      try {
        headInfo = await readHeadAndBranch(checkoutTop);
      } catch (err) {
        return { ok: false, result: makePushError(checkoutKey, repoLockKey, expectedBranch, 'PROBE_FAILED', err instanceof Error ? err.message : String(err)) };
      }
      if (headInfo.unborn) {
        return { ok: false, result: makePushError(checkoutKey, repoLockKey, expectedBranch, 'NO_COMMITS', 'no commits on branch') };
      }
      if (headInfo.detached) {
        return { ok: false, result: makePushError(checkoutKey, repoLockKey, '', 'BRANCH_CHANGED', 'detached HEAD cannot be pushed') };
      }
      if (headInfo.branch !== expectedBranch) {
        return { ok: false, result: makePushError(checkoutKey, repoLockKey, headInfo.branch, 'BRANCH_CHANGED', `branch changed to ${headInfo.branch}`) };
      }
      if (headInfo.headSha !== expectedHead) {
        return { ok: false, result: makePushError(checkoutKey, repoLockKey, headInfo.branch, 'PLAN_STALE', 'HEAD changed before push') };
      }
      let remotes: string[];
      try {
        remotes = await listGitRemotes(checkoutTop);
      } catch (err) {
        return { ok: false, result: makePushError(checkoutKey, repoLockKey, headInfo.branch, 'PROBE_FAILED', err instanceof Error ? err.message : String(err)) };
      }
      const resolved = await resolvePushTarget(
        checkoutTop,
        headInfo.branch,
        remotes,
        input.remote !== undefined || input.remoteBranch !== undefined
          ? { remote: input.remote, remoteBranch: input.remoteBranch }
          : undefined,
      );
      if (resolved.kind !== 'resolved' || !resolved.remote || !resolved.remoteBranch || !resolved.targetRef) {
        const code: GitShipErrorCode =
          resolved.kind === 'probe-failed'
            ? 'PROBE_FAILED'
            : resolved.kind === 'url-remote'
              ? 'URL_REMOTE_UPSTREAM'
              : resolved.kind === 'mismatch' || resolved.kind === 'invalid-input'
                ? 'PUSH_TARGET_MISMATCH'
                : 'NO_REMOTE';
        return {
          ok: false,
          result: makePushError(checkoutKey, repoLockKey, headInfo.branch, code, resolved.reason ?? code),
        };
      }
      const lr = await gitReadRaw(
        checkoutTop,
        ['rev-list', '--left-right', '--count', `refs/remotes/${resolved.remote}/${resolved.remoteBranch}...HEAD`],
        5000,
      );
      if (lr.code === 0) {
        const behind = Number(lr.stdout.trim().split(/\s+/)[0]);
        if (Number.isFinite(behind) && behind > 0) {
          return {
            ok: false,
            result: makePushError(
              checkoutKey,
              repoLockKey,
              headInfo.branch,
              'NON_FAST_FORWARD',
              `remote is ahead by ${behind} commit(s)`,
              resolved.remote,
              resolved.remoteBranch,
            ),
          };
        }
      }
      return {
        ok: true,
        remote: resolved.remote,
        remoteBranch: resolved.remoteBranch,
        targetRef: resolved.targetRef,
        hadUpstream: resolved.hasUpstream,
        token: acquirePushBranch(repoLockKey, headInfo.branch),
      };
    });

    if (!prep.ok) return prep.result;
    pushToken = prep.token;
    remote = prep.remote;
    remoteBranch = prep.remoteBranch;
    targetRef = prep.targetRef;
    hadUpstream = prep.hadUpstream;

    // 推送精确 SHA refspec（防校验到推送之间分支推进），不带 -u（不并发写 .git/config）
    const pushRes = await gitSpawnRaw(
      checkoutTop,
      ['push', '--', remote, `${expectedHead}:${targetRef}`],
      {
        timeoutMs: GIT_PUSH_TIMEOUT_MS,
        extraEnv: { ...GIT_MSG_ENV, GCM_INTERACTIVE: 'never' },
        unsetEnv: GIT_MSG_UNSET_ENV,
      },
    );
    if (pushRes.code !== 0 || pushRes.timedOut) {
      const code = classifyGitShipError(`${pushRes.stderr}\n${pushRes.stdout}`, pushRes.timedOut);
      log.warn('gitShip', 'push failed', { checkoutKey, remote, remoteBranch, code, durationMs: Date.now() - startedAt, timedOut: pushRes.timedOut });
      return makePushError(checkoutKey, repoLockKey, expectedBranch, code, `${pushRes.stderr}\n${pushRes.stdout}`, remote, remoteBranch);
    }

    // 仅无上游且未显式禁绑时，持短锁绑 upstream（单分支克隆失败绝不标 error！）
    let upstreamSet: boolean | undefined;
    let upstreamSetError: string | undefined;
    if (!hadUpstream && input.setUpstream !== false) {
      const bindRes = await withRepoWrite(repoLockKey, () =>
        gitRaw(
          checkoutTop,
          ['branch', `--set-upstream-to=${remote}/${remoteBranch}`, '--', expectedBranch],
          15_000,
          GIT_MSG_ENV,
          GIT_MSG_UNSET_ENV,
        ),
      );
      if (bindRes.code === 0) {
        upstreamSet = true;
      } else {
        upstreamSet = false;
        upstreamSetError = formatGitErrorOutput(bindRes.stderr || bindRes.stdout).stderrTail;
        log.warn('gitShip', 'push succeeded but set-upstream-to failed', { checkoutKey, remote, remoteBranch });
      }
    }

    log.info('gitShip', 'push done', { checkoutKey, remote, remoteBranch, upstreamSet, durationMs: Date.now() - startedAt });
    return {
      checkoutKey,
      repoLockKey,
      branch: expectedBranch,
      remote,
      remoteBranch,
      status: 'done',
      ...(upstreamSet !== undefined ? { upstreamSet } : {}),
      ...(upstreamSetError ? { upstreamSetError } : {}),
    };
  } finally {
    pushToken?.release();
  }
}
