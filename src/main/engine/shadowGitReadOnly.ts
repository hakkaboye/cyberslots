/**
 * shadowGitReadOnly — 零副作用只读影子快照双侧读取器。
 *
 * 与 ShadowGit 写入/diff 主链路彻底隔离：
 * - 绝不调用 `ensure()` / `assessRoot()` / `refuse()` / `destroyUnlocked()` / `existingGitdir()`；
 * - 绝不传 `-c core.excludesFile=...`（防止 `ensureEmptyExcludesFile` 写盘）；
 * - 纯 JSON 读取 `<gitdir>/info/skipped-paths`（剥 BOM、校验数组、非 ENOENT → `unavailable`，绝不 `lstat` 现盘）；
 * - 自带只读 `execFile`，显式区分 `isTimeoutKill` / `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` / spawn 错误 → `unavailable`；
 * - `before` / `after` 合并进**单次** `lockRepo(repoKey, fn, signal)` 临界区，进入前算 `deadline` 并透传 `AbortSignal.timeout`。
 */

import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { relativePath } from '../util/pathFlavor';
import { buildShadowGitEnv, SHADOW_SKIPPED_PATHS_NAME, shadowRepoNameFor } from './shadowGitStaging';

export type ReadOnlySnapshotSideResult =
  | { status: 'ok'; content: string }
  | { status: 'missing' }
  | { status: 'object-missing' }
  | { status: 'binary-or-oversized' }
  | { status: 'no-repo' }
  | { status: 'unavailable' };

export type ReadOnlySnapshotPairResult =
  | {
      status: 'ok';
      before: { status: 'ok'; content: string } | { status: 'missing' };
      after: { status: 'ok'; content: string } | { status: 'missing' };
    }
  | { status: 'no-repo' }
  | { status: 'object-missing' }
  | { status: 'binary-or-oversized' }
  | { status: 'unavailable' };

export interface ReadOnlySnapshotPairOpts {
  maxBytes: number;
  cmdTimeoutMs?: number;
  totalDeadlineMs?: number;
}

export interface ReadOnlySnapshotDeps {
  gitdirFor(root: string): string;
  lockRepo<T>(repoKey: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  normalizeRel(raw: string, root?: string): string;
  isValidRel(clean: string): boolean;
  isWinFlavor(root?: string): boolean;
  isBinarySkippedRel(rel: string, root?: string): boolean;
  isTimeoutKill(err: unknown): boolean;
  validTreeHashRe: RegExp;
}

const DEFAULT_CMD_TIMEOUT_MS = 8_000;
const DEFAULT_TOTAL_DEADLINE_MS = 20_000;
const LS_TREE_MAX_BUFFER = 8 * 1024 * 1024;
const LS_TREE_LONG_RE = /^(\d{6}) (\w+) ([0-9a-f]+)\s+(-|\d+)\t([\s\S]+)$/;

type RawGitOutcome =
  | { kind: 'ok'; stdout: Buffer }
  | { kind: 'exit'; code: number; stdout: Buffer }
  | { kind: 'unavailable' };

function runGitReadOnly(
  gitdir: string,
  args: string[],
  timeoutMs: number,
  maxBuffer: number,
  isTimeoutKill: (err: unknown) => boolean,
): Promise<RawGitOutcome> {
  if (timeoutMs <= 0) return Promise.resolve({ kind: 'unavailable' });
  const argv = [
    '-c',
    'core.quotePath=false',
    '--literal-pathspecs',
    '--git-dir',
    gitdir,
    ...args,
  ];
  return new Promise((resolve) => {
    execFile(
      'git',
      argv,
      {
        env: buildShadowGitEnv(),
        encoding: 'buffer',
        maxBuffer,
        timeout: Math.max(1, Math.floor(timeoutMs)),
        windowsHide: true,
      },
      (err, stdout) => {
        const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? '');
        if (!err) {
          resolve({ kind: 'ok', stdout: buf });
          return;
        }
        const e = err as { code?: unknown };
        if (isTimeoutKill(err) || e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          resolve({ kind: 'unavailable' });
          return;
        }
        if (typeof e.code === 'number') {
          resolve({ kind: 'exit', code: e.code, stdout: buf });
          return;
        }
        // spawn 错误（如 ENOENT / EACCES / 被信号杀死）一律归为不可用，绝不伪造成对象缺失。
        resolve({ kind: 'unavailable' });
      },
    );
  });
}

async function checkSkippedPathsReadOnly(
  gitdir: string,
  rel: string,
  winFlavor: boolean,
): Promise<'hit' | 'miss' | 'unavailable'> {
  const file = join(gitdir, 'info', SHADOW_SKIPPED_PATHS_NAME);
  try {
    const text = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '');
    const raw = JSON.parse(text) as { paths?: unknown; truncated?: unknown };
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.paths)) return 'unavailable';
    if (raw.truncated === true) return 'unavailable';
    const target = winFlavor ? rel.toLowerCase() : rel;
    for (const item of raw.paths) {
      if (typeof item !== 'string' || !item) return 'unavailable';
      const candidate = winFlavor ? item.toLowerCase() : item;
      if (candidate === target) return 'hit';
    }
    return 'miss';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return 'miss';
    return 'unavailable';
  }
}

interface ParsedLongLsTreeEntry {
  mode: string;
  type: string;
  sha: string;
  size: number | null;
  path: string;
}

function parseLongLsTree(stdout: string): ParsedLongLsTreeEntry[] {
  const out: ParsedLongLsTreeEntry[] = [];
  for (const rec of stdout.split('\0')) {
    const m = LS_TREE_LONG_RE.exec(rec);
    if (!m) continue;
    const rawSize = m[4]!;
    out.push({
      mode: m[1]!,
      type: m[2]!,
      sha: m[3]!,
      size: rawSize === '-' ? null : Number(rawSize),
      path: m[5]!,
    });
  }
  return out;
}

function isAbortLikeError(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

async function readSingleSide(
  gitdir: string,
  treeHash: string,
  rel: string,
  deadline: number,
  cmdTimeoutMs: number,
  maxBytes: number,
  isTimeoutKill: (err: unknown) => boolean,
): Promise<ReadOnlySnapshotSideResult> {
  const nextTimeout = (): number => {
    const remaining = deadline - Date.now();
    return remaining <= 0 ? 0 : Math.min(cmdTimeoutMs, remaining);
  };

  const t1 = nextTimeout();
  if (t1 <= 0) return { status: 'unavailable' };
  const probe = await runGitReadOnly(gitdir, ['cat-file', '-e', `${treeHash}^{tree}`], t1, 64 * 1024, isTimeoutKill);
  if (probe.kind === 'unavailable') return { status: 'unavailable' };
  if (probe.kind === 'exit') return { status: 'object-missing' };

  const t2 = nextTimeout();
  if (t2 <= 0) return { status: 'unavailable' };
  const ls = await runGitReadOnly(
    gitdir,
    ['ls-tree', '-l', '-z', treeHash, '--', rel],
    t2,
    LS_TREE_MAX_BUFFER,
    isTimeoutKill,
  );
  if (ls.kind === 'unavailable') return { status: 'unavailable' };
  if (ls.kind === 'exit') return { status: 'object-missing' };

  const entries = parseLongLsTree(ls.stdout.toString('utf8'));
  const entry = entries.find((e) => e.path === rel);
  if (!entry) return { status: 'missing' };

  if (
    entry.type !== 'blob' ||
    (entry.mode !== '100644' && entry.mode !== '100755') ||
    entry.size === null ||
    !Number.isFinite(entry.size)
  ) {
    return { status: 'binary-or-oversized' };
  }
  if (entry.size > maxBytes) return { status: 'binary-or-oversized' };

  const t3 = nextTimeout();
  if (t3 <= 0) return { status: 'unavailable' };
  const blobMaxBuf = Math.max(maxBytes + 1024 * 1024, 4 * 1024 * 1024);
  const blob = await runGitReadOnly(gitdir, ['cat-file', 'blob', entry.sha], t3, blobMaxBuf, isTimeoutKill);
  if (blob.kind === 'unavailable') return { status: 'unavailable' };
  if (blob.kind === 'exit') return { status: 'object-missing' };

  if (blob.stdout.length > maxBytes || blob.stdout.includes(0)) {
    return { status: 'binary-or-oversized' };
  }
  const decoded = blob.stdout.toString('utf8');
  if (!Buffer.from(decoded, 'utf8').equals(blob.stdout)) {
    return { status: 'binary-or-oversized' };
  }
  return { status: 'ok', content: decoded };
}

/**
 * 在单次 `lockRepo` 临界区内只读获取 `(beforeHash, afterHash)` 双侧文件正文。
 * 绝不初始化、探测或销毁影子仓库，也不触发任何磁盘写入。
 */
export async function readSnapshotPairReadOnly(
  deps: ReadOnlySnapshotDeps,
  root: string,
  beforeHash: string,
  afterHash: string,
  abs: string,
  opts: ReadOnlySnapshotPairOpts,
): Promise<ReadOnlySnapshotPairResult> {
  if (!deps.validTreeHashRe.test(beforeHash) || !deps.validTreeHashRe.test(afterHash)) {
    return { status: 'object-missing' };
  }
  const rawRel = relativePath(root, abs);
  if (rawRel === undefined) return { status: 'unavailable' };
  const rel = deps.normalizeRel(rawRel, root);
  if (!deps.isValidRel(rel)) return { status: 'unavailable' };

  const gitdir = deps.gitdirFor(root);
  try {
    await access(join(gitdir, 'HEAD'));
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? { status: 'no-repo' } : { status: 'unavailable' };
  }
  if (deps.isBinarySkippedRel(rel, root)) return { status: 'binary-or-oversized' };

  const rawCmdTimeout = opts.cmdTimeoutMs ?? DEFAULT_CMD_TIMEOUT_MS;
  const cmdTimeoutMs = Number.isFinite(rawCmdTimeout) && rawCmdTimeout > 0 ? rawCmdTimeout : DEFAULT_CMD_TIMEOUT_MS;
  const rawTotalDeadline = opts.totalDeadlineMs ?? DEFAULT_TOTAL_DEADLINE_MS;
  const totalDeadlineMs =
    Number.isFinite(rawTotalDeadline) && rawTotalDeadline > 0 ? Math.floor(rawTotalDeadline) : DEFAULT_TOTAL_DEADLINE_MS;
  const deadline = Date.now() + totalDeadlineMs;
  const repoKey = shadowRepoNameFor(root);
  let signal: AbortSignal | undefined;

  try {
    signal = AbortSignal.timeout(totalDeadlineMs);
    return await deps.lockRepo(
      repoKey,
      async (): Promise<ReadOnlySnapshotPairResult> => {
        if (Date.now() >= deadline) return { status: 'unavailable' };
        const skipped = await checkSkippedPathsReadOnly(gitdir, rel, deps.isWinFlavor(root));
        if (skipped === 'hit') return { status: 'binary-or-oversized' };
        if (skipped === 'unavailable') return { status: 'unavailable' };

        const before = await readSingleSide(
          gitdir,
          beforeHash,
          rel,
          deadline,
          cmdTimeoutMs,
          opts.maxBytes,
          deps.isTimeoutKill,
        );
        if (before.status !== 'ok' && before.status !== 'missing') return { status: before.status };

        const after = await readSingleSide(
          gitdir,
          afterHash,
          rel,
          deadline,
          cmdTimeoutMs,
          opts.maxBytes,
          deps.isTimeoutKill,
        );
        if (after.status !== 'ok' && after.status !== 'missing') return { status: after.status };

        return { status: 'ok', before, after };
      },
      signal,
    );
  } catch (err) {
    if (signal && isAbortLikeError(err, signal)) return { status: 'unavailable' };
    return { status: 'unavailable' };
  }
}
