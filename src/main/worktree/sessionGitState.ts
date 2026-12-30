/**
 * sessionGitState — 会话变更文件相对真实 Git 仓库 HEAD 的只读提交态核验（唯一真源）。
 *
 * 服务两条链路：
 *  1. `countUncommittedSessionPaths`：转入隔离 Worktree 预检（fail-closed 核验本会话
 *     改动是否已全部干净提交进 HEAD）；
 *  2. `classifySessionChangeGitStates`：文件变更 Rail 与文件变更 Tab 的逐文件提交态分类
 *     （uncommitted / staged / partial / committed / ignored），支持多根工作区、大小写不敏感
 *     文件系统、符号链接双向核验、嵌套仓库豁免、单飞并发去重，全链路只读 `GIT_OPTIONAL_LOCKS=0`。
 */

import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { lstat as lstatAsync, readFile as readFileAsync } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path';

import { BoundedLruCache } from '@shared/boundedCache';
import type { ChangeGitState } from '@shared/changesVisibility';

import { chunkPathspecs, parsePorcelainV1Z, PathspecTooLongError } from '../util/gitPathspec';
import { isAbsolutePath, pathOpsForPaths, relativePath } from '../util/pathFlavor';
import { createScopedDirRealpathCache, type ScopedDirRealpathCache } from '../util/pathIdentity';
import { canonicalWorkspaceRoot, workspacePathKey } from '../workspace/workspacePaths';
import {
  existsOnDisk,
  GIT_SHA_RE,
  gitRead,
  gitReadExact,
  gitReadRaw,
  LIT,
  probeRepoHead,
} from './gitRunner';
import {
  checkoutGitSnapshotService,
  computeCheckoutMetaFingerprint,
  readSmallUtf8,
  statToken,
} from './checkoutGitSnapshotService';

const IGNORED_STATUS_PREFIX = ['status', '--porcelain', '-z', '-uall', '--ignored=traditional', '--no-renames', '--'] as const;

export interface SessionChangeGitInput {
  readonly path: string;
  readonly status?: 'modified' | 'added' | 'deleted' | 'accepted';
  readonly tracked?: boolean;
  /** 变更台账预置状态（如影子 git E2 忽略条目带 'ignored'，允许进入真实 Git 复核真实状态）。 */
  readonly gitState?: ChangeGitState;
  /** 条目自身归属会话的基线 HEAD（同仓挂接子会话如赛马 Builder 与宿主基线不同时按条目独立对齐）。 */
  readonly baselineGitHead?: string;
}

export interface ClassifySessionChangesOptions {
  /** 会话基线时刻的真实 Git HEAD sha（'' = 当时为空仓无 commit，undefined = 未知/旧台账）。 */
  baselineGitHead?: string;
  /** `baselineGitHead` 所属的会话根目录（多根工作区下避免跨仓错配 HEAD）。 */
  baselineGitRoot?: string;
  /** 多根工作区按目录根映射的基线 HEAD（rootPath → sha / ''），优先于单根 baselineGitHead。 */
  baselineGitHeads?: ReadonlyMap<string, string>;
  /** 跳过单飞共享表，强制现场现查（回退/接受安全闸必传，严禁读提交前在飞承诺）。 */
  fresh?: boolean;
  /** 跳过 2s 工作树快照短缓存（不触发双 HEAD 探测），用于 revalidate 或文件 mtime 变动后防止读到旧 porcelain。 */
  snapshotFresh?: boolean;
  /** 仅跳过起始序列号 `<= minSnapshotSeq` 的既有工作树快照缓存（冷分类未命中防旧干净快照误判脏文件，同时保留同批并发共享）。 */
  minSnapshotSeq?: number;
}

export interface ClassifySessionChangesDetailedResult {
  readonly states: Map<string, ChangeGitState>;
  /** 有效 Git 仓库且存在 HEAD，但 git status / 忽略探测失败（安全闸据此 fail-closed）。 */
  readonly checkFailed: boolean;
}

function normalizeRepoRelKey(rel: string, caseInsensitive: boolean): string {
  // POSIX 下反斜杠是合法文件名字符，不可折叠为目录分隔符，否则 `a\b` 与 `a/b` 会发生键冲突。
  const clean = (process.platform === 'win32' ? rel.replace(/\\/g, '/') : rel)
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  return caseInsensitive ? clean.toLowerCase() : clean;
}

export function isRelativeEscape(rel: string, pathSep: string): boolean {
  return !rel || rel === '.' || rel === '..' || rel.startsWith(`..${pathSep}`) || rel.startsWith('../') || isAbsolute(rel);
}

function toRepoRel(
  rawTop: string,
  canonicalTop: string,
  abs: string,
): { abs: string; rel: string } | null {
  let rel = relative(canonicalTop, abs);
  if (isRelativeEscape(rel, sep) && workspacePathKey(rawTop) !== workspacePathKey(canonicalTop)) {
    const rawRel = relative(rawTop, abs);
    if (!isRelativeEscape(rawRel, sep)) {
      rel = rawRel;
    }
  }
  if (isRelativeEscape(rel, sep)) return null;
  const posixRel = rel.split(sep).join('/').replace(/^\.\//, '');
  if (!posixRel || posixRel === '.' || posixRel === '..' || posixRel.startsWith('../')) return null;
  if (posixRel === '.git' || posixRel.startsWith('.git/')) return null;
  return { abs: join(canonicalTop, ...posixRel.split('/')), rel: posixRel };
}

function hasNestedGitRoot(canonicalTop: string, abs: string, cache: Map<string, boolean>): boolean {
  const topKey = workspacePathKey(canonicalTop);
  const checkDir = (dir: string): boolean => {
    const key = workspacePathKey(dir);
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const has = existsSync(join(dir, '.git'));
    cache.set(key, has);
    return has;
  };
  if (workspacePathKey(abs) !== topKey && checkDir(abs)) return true;
  let dir = dirname(abs);
  for (;;) {
    const key = workspacePathKey(dir);
    if (key === topKey) return false;
    if (checkDir(dir)) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

export type SessionPathClassifyResult =
  | { kind: 'in-repo'; rels: string[] }
  | { kind: 'blocked' }
  | { kind: 'external'; key: string };

const MAX_EXTERNAL_SYMLINK_HOPS = 16;

/** 解析仓外路径上的符号链接（含悬空软链与悬空父目录软链，有限跳数防环）。
 *  返回 `null` = 路径上不存在符号链接；`'blocked'` = 读取失败/成环/超限；字符串 = 归一化目标路径。 */
function resolveExternalSymlinkTarget(absPath: string, dirCache: ScopedDirRealpathCache): string | 'blocked' | null {
  let currentPath = absPath;
  const seen = new Set<string>();
  let hops = 0;

  for (;;) {
    let cur = currentPath;
    const tail: string[] = [];
    let foundStat: ReturnType<typeof lstatSync> | null = null;
    for (;;) {
      try {
        foundStat = lstatSync(cur);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          return 'blocked';
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        tail.push(basename(cur));
        cur = parent;
      }
    }

    if (!foundStat || !foundStat.isSymbolicLink()) {
      return hops === 0 ? null : dirCache.canonicalizeAncestorDir(currentPath);
    }

    if (hops >= MAX_EXTERNAL_SYMLINK_HOPS) return 'blocked';
    let baseDir: string;
    try {
      baseDir = realpathSync.native(dirname(cur));
    } catch {
      return 'blocked';
    }
    const key = workspacePathKey(join(baseDir, basename(cur)));
    if (seen.has(key)) return 'blocked';
    seen.add(key);

    try {
      const real = realpathSync.native(cur);
      const joined = tail.length > 0 ? join(real, ...tail.slice().reverse()) : real;
      return dirCache.canonicalizeAncestorDir(joined);
    } catch {
      let rawTarget: string;
      try {
        rawTarget = readlinkSync(cur);
      } catch {
        return 'blocked';
      }
      const nextBase = isAbsolutePath(rawTarget) ? rawTarget : resolvePath(baseDir, rawTarget);
      currentPath = tail.length > 0 ? join(nextBase, ...tail.slice().reverse()) : nextBase;
      hops += 1;
    }
  }
}

function isInsideTopLexically(top: string, abs: string): boolean {
  const rel = relativePath(top, abs);
  if (rel === undefined) return false;
  const ops = pathOpsForPaths(top, abs);
  return (
    rel === '' ||
    rel === '.' ||
    (rel !== '..' &&
      !rel.startsWith(`..${ops.sep}`) &&
      !rel.startsWith('../') &&
      !ops.isAbsolute(rel) &&
      !/^[A-Za-z]:[\\/]/.test(rel))
  );
}

function isLexicallyInsideRepo(rawTop: string, canonicalTop: string, abs: string): boolean {
  if (isInsideTopLexically(canonicalTop, abs)) return true;
  return workspacePathKey(rawTop) !== workspacePathKey(canonicalTop) && isInsideTopLexically(rawTop, abs);
}

/** 将单条会话路径分类为仓内相对路径集合、仓内不安全/受阻路径（.git / 逃逸或悬空入仓软链 / 嵌套仓）或纯仓外路径。 */
export function classifySessionPathCandidate(
  rawTop: string,
  canonicalTop: string,
  rawAbs: string,
  folderPairs: ReadonlyArray<{ raw: string; canonical: string }>,
  nestedCache: Map<string, boolean>,
  dirCache: ScopedDirRealpathCache = createScopedDirRealpathCache(),
): SessionPathClassifyResult {
  let abs = rawAbs;
  for (const pair of folderPairs) {
    if (workspacePathKey(pair.raw) === workspacePathKey(pair.canonical)) continue;
    const ops = pathOpsForPaths(pair.raw, rawAbs);
    const fromRaw = ops.relative(pair.raw, rawAbs);
    if (
      fromRaw === '' ||
      (fromRaw !== '..' &&
        !fromRaw.startsWith(`..${ops.sep}`) &&
        !fromRaw.startsWith('../') &&
        !ops.isAbsolute(fromRaw))
    ) {
      abs = join(pair.canonical, fromRaw);
      break;
    }
  }
  if (!isAbsolutePath(abs)) return { kind: 'blocked' };
  if (relativePath(canonicalTop, abs) === undefined && relativePath(rawTop, abs) === undefined) {
    return { kind: 'external', key: workspacePathKey(abs) };
  }

  const lexicalInside = isLexicallyInsideRepo(rawTop, canonicalTop, abs);
  const ancestorResolved = dirCache.canonicalizeAncestorDir(abs);
  const base = toRepoRel(rawTop, canonicalTop, ancestorResolved);
  if (!base) {
    if (lexicalInside) return { kind: 'blocked' };
    const linkTarget = resolveExternalSymlinkTarget(ancestorResolved, dirCache);
    if (linkTarget === 'blocked') return { kind: 'blocked' };
    if (linkTarget !== null) {
      const target = toRepoRel(rawTop, canonicalTop, linkTarget);
      if (target) {
        return hasNestedGitRoot(canonicalTop, target.abs, nestedCache)
          ? { kind: 'blocked' }
          : { kind: 'in-repo', rels: [target.rel] };
      }
      if (isLexicallyInsideRepo(rawTop, canonicalTop, linkTarget)) {
        return { kind: 'blocked' };
      }
      return { kind: 'external', key: workspacePathKey(linkTarget) };
    }
    return { kind: 'external', key: workspacePathKey(ancestorResolved) };
  }

  if (hasNestedGitRoot(canonicalTop, base.abs, nestedCache)) return { kind: 'blocked' };

  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(base.abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'in-repo', rels: [base.rel] };
    }
    return { kind: 'blocked' };
  }

  if (st.isSymbolicLink()) {
    try {
      const targetReal = realpathSync.native(base.abs);
      const target = toRepoRel(rawTop, canonicalTop, targetReal);
      if (!target || hasNestedGitRoot(canonicalTop, target.abs, nestedCache)) {
        return { kind: 'blocked' };
      }
      return { kind: 'in-repo', rels: target.rel === base.rel ? [base.rel] : [base.rel, target.rel] };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { kind: 'in-repo', rels: [base.rel] };
      }
      return { kind: 'blocked' };
    }
  }

  try {
    const leafReal = realpathSync.native(base.abs);
    const resolved = toRepoRel(rawTop, canonicalTop, leafReal);
    if (!resolved || hasNestedGitRoot(canonicalTop, resolved.abs, nestedCache)) return { kind: 'blocked' };
    return { kind: 'in-repo', rels: [resolved.rel] };
  } catch {
    return { kind: 'blocked' };
  }
}

/** 将单条会话路径解析为需要在仓库内核验的相对路径集合（叶节点符号链接返回 [链本体, 目标]）；
 *  逃出检出根、指向仓外/嵌套仓或不可读时返回 null。 */
function resolveSessionPathCandidates(
  rawTop: string,
  canonicalTop: string,
  rawAbs: string,
  folderPairs: ReadonlyArray<{ raw: string; canonical: string }>,
  nestedCache: Map<string, boolean>,
  dirCache: ScopedDirRealpathCache,
): string[] | null {
  const res = classifySessionPathCandidate(rawTop, canonicalTop, rawAbs, folderPairs, nestedCache, dirCache);
  return res.kind === 'in-repo' ? res.rels : null;
}

interface PorcelainDirtyIndex {
  readonly exact: Map<string, string[]>;
  readonly dirs: Array<{ prefix: string; xy: string }>;
  readonly exactEntries: Array<{ key: string; xy: string }>;
}

function indexPorcelainDirty(rawOut: string, caseInsensitive: boolean): PorcelainDirtyIndex {
  const exact = new Map<string, string[]>();
  const dirs: Array<{ prefix: string; xy: string }> = [];
  const exactEntries: Array<{ key: string; xy: string }> = [];
  if (!rawOut) return { exact, dirs, exactEntries };
  for (const rec of parsePorcelainV1Z(rawOut)) {
    const gitPath = rec.path;
    const xy = rec.xy;
    if (gitPath.endsWith('/')) {
      dirs.push({ prefix: `${normalizeRepoRelKey(gitPath, caseInsensitive)}/`, xy });
    } else {
      const k = normalizeRepoRelKey(gitPath, caseInsensitive);
      const list = exact.get(k);
      if (list) list.push(xy);
      else exact.set(k, [xy]);
      exactEntries.push({ key: k, xy });
    }
  }
  return { exact, dirs, exactEntries };
}

interface PorcelainMatchDetail {
  readonly codes: string[];
  /** 仅命中折叠的未跟踪目录条目（`?? dir/`），未命中任何精确文件/子项条目 —— 需进一步排除目录内 `.gitignore` 叶子文件。 */
  readonly onlyCollapsedUntrackedDir: boolean;
}

function matchPorcelainDetail(rel: string, dirty: PorcelainDirtyIndex, caseInsensitive: boolean): PorcelainMatchDetail {
  const rk = normalizeRepoRelKey(rel, caseInsensitive);
  const codes: string[] = [];
  let exactOrChildHit = false;
  const hit = dirty.exact.get(rk);
  if (hit && hit.length > 0) {
    codes.push(...hit);
    exactOrChildHit = true;
  }
  const dirCodes: string[] = [];
  for (const d of dirty.dirs) {
    if (rk.startsWith(d.prefix) || d.prefix === `${rk}/` || d.prefix.startsWith(`${rk}/`)) {
      codes.push(d.xy);
      dirCodes.push(d.xy);
    }
  }
  const rkDir = `${rk}/`;
  for (const e of dirty.exactEntries) {
    if (e.key.startsWith(rkDir)) {
      codes.push(e.xy);
      exactOrChildHit = true;
    }
  }
  return {
    codes,
    onlyCollapsedUntrackedDir: !exactOrChildHit && dirCodes.length > 0 && dirCodes.every((xy) => xy === '??'),
  };
}

function matchPorcelainCodes(rel: string, dirty: PorcelainDirtyIndex, caseInsensitive: boolean): string[] {
  return matchPorcelainDetail(rel, dirty, caseInsensitive).codes;
}

function matchesDirtyIndex(rel: string, dirty: PorcelainDirtyIndex, caseInsensitive: boolean): boolean {
  return matchPorcelainCodes(rel, dirty, caseInsensitive).length > 0;
}

/** 仅暂存区有变更且工作树与暂存区一致（排除 `??`/`!!` 与全部冲突态 `UU/AA/DD/AU/UD/UA/DU`）。 */
function isIndexOnlyStaged(xy: string): boolean {
  if (xy.length < 2) return false;
  const x = xy[0]!;
  const y = xy[1]!;
  return x !== ' ' && x !== '?' && x !== '!' && y === ' ';
}

async function detectCaseInsensitive(canonicalTop: string): Promise<boolean> {
  return checkoutGitSnapshotService.detectCaseInsensitive(canonicalTop, workspacePathKey(canonicalTop));
}

const BAD_OBJECT_RE = /(?:bad object|unknown revision|invalid object name|not a valid object|not a commit)/i;

function hasGitMarkerUpward(dir: string): boolean {
  let cur = dir;
  for (;;) {
    if (existsSync(join(cur, '.git'))) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

/** 只读采集工作区根目录当前的 Git HEAD（非 Git 仓或瞬时异常返回 undefined，仅确认真实 0 commit 空仓才返回 ''）。 */
export async function readBaselineGitHead(root: string): Promise<string | undefined> {
  if (!root) return undefined;
  const inside = await gitReadRaw(root, ['rev-parse', '--is-inside-work-tree'], 5000);
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') return undefined;
  const head = await probeRepoHead(root);
  if (head.kind === 'sha') return head.sha;
  if (head.kind === 'unborn') return '';
  return undefined;
}

/** 只读核验一组绝对路径在 checkoutTop 中是否全部已干净提交进 HEAD（fail-closed）。
 *  - 未诞生 HEAD（0 commit）、仓内不安全/受阻路径（经符号链接逃出仓外、位于嵌套仓库/子模块、.git 目录）、
 *    被 .gitignore 忽略但仍落盘、未跟踪/已暂存未提交/工作树已修改/未提交删除/冲突，全部计入 uncommittedCount；
 *  - 纯仓外路径（词法与物理均在仓库之外，且未通过符号链接指向仓内）单独计入 externalCount，不计入 uncommittedCount；
 *  - 全仓 `git status --porcelain -z --no-renames` 兜底大小写不敏感仓库（Windows / macOS core.ignorecase=true），
 *    再仅对磁盘现存路径做作用域 `--ignored=traditional` 探测（避免全仓扫描 node_modules 等大目录）；
 *  - git 探测异常置 checkFailed=true（调用方 fail-closed 拒绝）。 */
export async function countUncommittedSessionPaths(
  rawTop: string,
  canonicalTop: string,
  sessionChangedAbsPaths: readonly string[],
  folderPairs: ReadonlyArray<{ raw: string; canonical: string }>,
): Promise<{ uncommittedCount: number; externalCount: number; checkFailed: boolean }> {
  if (sessionChangedAbsPaths.length === 0) {
    return { uncommittedCount: 0, externalCount: 0, checkFailed: false };
  }

  const caseInsensitive = await detectCaseInsensitive(canonicalTop);

  let uncommittedCount = 0;
  const groups: Array<{ rels: string[] }> = [];
  const seenGroupKeys = new Set<string>();
  const seenExternalKeys = new Set<string>();
  const nestedCache = new Map<string, boolean>();
  const dirCache = createScopedDirRealpathCache();
  for (const rawAbs of sessionChangedAbsPaths) {
    const classified = classifySessionPathCandidate(rawTop, canonicalTop, rawAbs, folderPairs, nestedCache, dirCache);
    if (classified.kind === 'blocked') {
      uncommittedCount += 1;
      continue;
    }
    if (classified.kind === 'external') {
      seenExternalKeys.add(classified.key);
      continue;
    }
    const gKey = classified.rels.map((r) => normalizeRepoRelKey(r, caseInsensitive)).join('\u0000');
    if (seenGroupKeys.has(gKey)) continue;
    seenGroupKeys.add(gKey);
    groups.push({ rels: classified.rels });
  }
  const externalCount = seenExternalKeys.size;

  const headSha = (await gitRead(canonicalTop, ['rev-parse', '--verify', '-q', 'HEAD']).catch(() => '')).trim();
  if (!headSha) {
    return { uncommittedCount: uncommittedCount + groups.length, externalCount, checkFailed: false };
  }

  if (groups.length === 0) {
    return { uncommittedCount, externalCount, checkFailed: false };
  }

  let repoStatusOut: string;
  try {
    repoStatusOut = await gitReadExact(canonicalTop, ['status', '--porcelain', '-z', '-unormal', '--no-renames'], 30000);
  } catch {
    return { uncommittedCount: sessionChangedAbsPaths.length, externalCount, checkFailed: true };
  }
  const repoDirty = indexPorcelainDirty(repoStatusOut, caseInsensitive);

  const remainingGroups: Array<{ rels: string[] }> = [];
  const ignoredCheckRels: string[] = [];
  const seenIgnoredKeys = new Set<string>();
  for (const g of groups) {
    if (g.rels.some((r) => matchesDirtyIndex(r, repoDirty, caseInsensitive))) {
      uncommittedCount += 1;
      continue;
    }
    remainingGroups.push(g);
    for (const r of g.rels) {
      if (!existsOnDisk(canonicalTop, r)) continue;
      const k = normalizeRepoRelKey(r, caseInsensitive);
      if (seenIgnoredKeys.has(k)) continue;
      seenIgnoredKeys.add(k);
      ignoredCheckRels.push(r);
    }
  }

  if (ignoredCheckRels.length === 0) {
    return { uncommittedCount, externalCount, checkFailed: false };
  }

  const ignoredDirty = await scanIgnoredDirty(canonicalTop, ignoredCheckRels, caseInsensitive, 30000);
  if (!ignoredDirty) {
    return { uncommittedCount: sessionChangedAbsPaths.length, externalCount, checkFailed: true };
  }
  for (const g of remainingGroups) {
    if (g.rels.some((r) => matchesDirtyIndex(r, ignoredDirty, caseInsensitive))) {
      uncommittedCount += 1;
    }
  }

  return { uncommittedCount, externalCount, checkFailed: false };
}

async function scanIgnoredDirty(
  canonicalTop: string,
  rels: readonly string[],
  caseInsensitive: boolean,
  timeoutMs: number,
  cacheCtx?: { checkoutKey: string; ignoreSig: string },
): Promise<PorcelainDirtyIndex | null> {
  const exact = new Map<string, string[]>();
  const dirs: Array<{ prefix: string; xy: string }> = [];
  const exactEntries: Array<{ key: string; xy: string }> = [];
  const relsCacheKey = cacheCtx ? [...rels].sort().join('\0') : '';
  if (cacheCtx) {
    const cachedRaw = checkoutGitSnapshotService.getCachedPathIgnore(
      cacheCtx.checkoutKey,
      cacheCtx.ignoreSig,
      relsCacheKey,
    );
    if (cachedRaw !== undefined) {
      return cachedRaw ? indexPorcelainDirty(cachedRaw, caseInsensitive) : { exact, dirs, exactEntries };
    }
  }
  let chunks: string[][];
  try {
    chunks = chunkPathspecs(rels, { prefixArgs: IGNORED_STATUS_PREFIX });
  } catch (err) {
    if (!(err instanceof PathspecTooLongError)) throw err;
    // 单条 pathspec 超预算时回落全树 `-uall --ignored=traditional --no-renames`，避免崩溃或 ENAMETOOLONG。
    let out: string;
    try {
      out = await gitReadExact(
        canonicalTop,
        ['status', '--porcelain', '-z', '-uall', '--ignored=traditional', '--no-renames'],
        timeoutMs,
      );
    } catch {
      return null;
    }
    const fallbackDirty = out ? indexPorcelainDirty(out, caseInsensitive) : { exact, dirs, exactEntries };
    const pureIgnoredFallback =
      fallbackDirty.dirs.every((d) => d.xy === '!!') &&
      fallbackDirty.exactEntries.every((e) => e.xy === '!!');
    if (cacheCtx && pureIgnoredFallback) {
      checkoutGitSnapshotService.setCachedPathIgnore(cacheCtx.checkoutKey, cacheCtx.ignoreSig, relsCacheKey, out);
    }
    return fallbackDirty;
  }
  const rawParts: string[] = [];
  for (const chunk of chunks) {
    let out: string;
    try {
      out = await gitReadExact(canonicalTop, [...IGNORED_STATUS_PREFIX, ...chunk], timeoutMs, LIT);
    } catch {
      return null;
    }
    if (!out) continue;
    rawParts.push(out);
    const chunkDirty = indexPorcelainDirty(out, caseInsensitive);
    for (const [k, list] of chunkDirty.exact) {
      const cur = exact.get(k);
      if (cur) cur.push(...list);
      else exact.set(k, [...list]);
    }
    dirs.push(...chunkDirty.dirs);
    exactEntries.push(...chunkDirty.exactEntries);
  }
  const pureIgnored =
    dirs.every((d) => d.xy === '!!') &&
    exactEntries.every((e) => e.xy === '!!');
  if (cacheCtx && pureIgnored) {
    checkoutGitSnapshotService.setCachedPathIgnore(
      cacheCtx.checkoutKey,
      cacheCtx.ignoreSig,
      relsCacheKey,
      rawParts.join(''),
    );
  }
  return { exact, dirs, exactEntries };
}

interface OwnerRootCandidate {
  readonly raw: string;
  readonly rawKey: string;
  readonly canonKey: string;
}

/** 选出路径最内层归属根（最长前缀优先，双口径兼容符号链接根如 macOS /tmp → /private/tmp）。 */
function ownerRootForPath(
  absPath: string,
  rootCandidates: readonly OwnerRootCandidate[],
  dirCache: ScopedDirRealpathCache,
): string | undefined {
  if (rootCandidates.length === 0) return undefined;
  const matchBest = (pathKey: string): string | undefined => {
    let best: string | undefined;
    let bestLen = -1;
    for (const r of rootCandidates) {
      for (const rk of r.rawKey === r.canonKey ? [r.rawKey] : [r.rawKey, r.canonKey]) {
        if (pathKey === rk || pathKey.startsWith(`${rk}/`)) {
          if (rk.length > bestLen) {
            bestLen = rk.length;
            best = r.raw;
          }
        }
      }
    }
    return best;
  };
  const direct = matchBest(workspacePathKey(absPath));
  if (direct) return direct;
  const canonAbs = dirCache.canonicalizeAncestorDir(absPath);
  if (canonAbs !== absPath) {
    const viaCanon = matchBest(workspacePathKey(canonAbs));
    if (viaCanon) return viaCanon;
  }
  return rootCandidates.length === 1 ? rootCandidates[0]!.raw : undefined;
}

type CommittedSinceBaselineResult =
  | { kind: 'paths'; paths: Set<string> }
  | { kind: 'unknown' }
  | { kind: 'error' };

/** 判定 headSha 是否为基于 baselineSha 的 `git commit --amend` 及其后续演进提交链：
 *  1. 若 baselineSha 有父提交 P：先确认 P 是 headSha 的祖先，取 P..headSha 第一父链上紧邻 P 的首提交 cand；
 *  2. 若 baselineSha 是根提交：取 headSha 第一父链上的根提交 cand；
 *  3. 核验 baselineSha 与 cand 的「第一父提交一致（或同为根提交）」且「作者身份与作者时间戳 `%an/%ae/%at` 一致」。 */
async function isLikelyAmendChainOfBaseline(
  canonicalTop: string,
  baselineSha: string,
  headSha: string,
): Promise<boolean | 'error'> {
  const pbBase = await gitReadRaw(canonicalTop, ['rev-parse', '--verify', '-q', `${baselineSha}^`], 8000);
  const baseIsRoot = pbBase.code === 1 && !pbBase.stdout.trim() && !pbBase.stderr.trim();
  if (pbBase.code !== 0 && !baseIsRoot) return 'error';

  let candSha = headSha;
  if (baseIsRoot) {
    const rootRes = await gitReadRaw(canonicalTop, ['rev-list', '--first-parent', '--max-parents=0', headSha], 8000);
    if (rootRes.code !== 0) return 'error';
    candSha = rootRes.stdout.split(/\r?\n/).find(Boolean)?.trim() ?? '';
    if (!GIT_SHA_RE.test(candSha)) return false;
  } else {
    const baseParent = pbBase.stdout.trim();
    const anc = await gitReadRaw(canonicalTop, ['merge-base', '--is-ancestor', baseParent, headSha], 8000);
    if (anc.code === 1) return false;
    if (anc.code !== 0) return 'error';
    const listRes = await gitReadRaw(
      canonicalTop,
      ['rev-list', '--first-parent', '--reverse', `${baseParent}..${headSha}`],
      8000,
    );
    if (listRes.code !== 0) return 'error';
    candSha = listRes.stdout.split(/\r?\n/).find(Boolean)?.trim() ?? '';
    if (!GIT_SHA_RE.test(candSha)) return false;
  }

  const [pa, pb, auth] = await Promise.all([
    gitReadRaw(canonicalTop, ['rev-parse', '--verify', '-q', `${baselineSha}^`], 8000),
    gitReadRaw(canonicalTop, ['rev-parse', '--verify', '-q', `${candSha}^`], 8000),
    gitReadRaw(canonicalTop, ['show', '-s', '--format=%an%x00%ae%x00%at', baselineSha, candSha], 8000),
  ]);
  const aRoot = pa.code === 1 && !pa.stdout.trim() && !pa.stderr.trim();
  const bRoot = pb.code === 1 && !pb.stdout.trim() && !pb.stderr.trim();
  if ((pa.code !== 0 && !aRoot) || (pb.code !== 0 && !bRoot) || auth.code !== 0) return 'error';
  const sameParent = (aRoot && bRoot) || (pa.code === 0 && pb.code === 0 && pa.stdout.trim() === pb.stdout.trim());
  if (!sameParent) return false;
  const lines = auth.stdout.split(/\r?\n/).filter(Boolean);
  return lines.length === 2 && lines[0] === lines[1];
}

/** 查询从 baselineGitHead 到 headSha 之间真实 Git 树差异触及的规范化相对路径集合：
 *  - 方向校验：HEAD 严格回退到基线祖先（`git reset HEAD~1`）或跳到无关分支（非基线后代且非 amend）→ 返回空集；
 *  - `unknown`：旧台账无 baselineGitHead 或基线提交已被 gc/浅克隆裁掉；
 *  - `error`：git 子进程超时或瞬时 I/O 异常（安全闸据此 fail-closed）。 */
async function readCommittedPathsSinceBaseline(
  canonicalTop: string,
  repoLockKey: string,
  baselineGitHead: string | undefined,
  headSha: string,
  candidateRels: readonly string[],
  caseInsensitive: boolean,
): Promise<CommittedSinceBaselineResult> {
  if (baselineGitHead === undefined) return { kind: 'unknown' };
  if (baselineGitHead === headSha) return { kind: 'paths', paths: new Set() };
  if (baselineGitHead === '') {
    // 会话基线时为空仓（0 commit），现已诞生首个或多个 commit：凡存在于 HEAD 树的候选路径均已被提交过。
    const out = new Set<string>();
    const prefixArgs = ['ls-tree', '-r', '--name-only', '-z', headSha, '--'];
    let chunks: string[][];
    try {
      chunks = chunkPathspecs(candidateRels, { prefixArgs });
    } catch (err) {
      if (!(err instanceof PathspecTooLongError)) throw err;
      // 单条 pathspec 超预算时回落全树 `ls-tree` 并仅保留候选键，避免崩溃或 ENAMETOOLONG。
      const candidateKeys = new Set(candidateRels.map((r) => normalizeRepoRelKey(r, caseInsensitive)));
      const res = await gitReadRaw(canonicalTop, ['ls-tree', '-r', '--name-only', '-z', headSha], 15000);
      if (res.code !== 0) return { kind: 'error' };
      for (const p of res.stdout.split('\0')) {
        if (!p) continue;
        const k = normalizeRepoRelKey(p, caseInsensitive);
        if (candidateKeys.has(k)) out.add(k);
      }
      return { kind: 'paths', paths: out };
    }
    for (const chunk of chunks) {
      const res = await gitReadRaw(canonicalTop, [...prefixArgs, ...chunk], 15000, LIT);
      if (res.code !== 0) return { kind: 'error' };
      for (const p of res.stdout.split('\0')) {
        if (p) out.add(normalizeRepoRelKey(p, caseInsensitive));
      }
    }
    return { kind: 'paths', paths: out };
  }
  if (!GIT_SHA_RE.test(baselineGitHead)) return { kind: 'unknown' };

  const cachedRange = checkoutGitSnapshotService.getCachedCommitRangeDiff(
    repoLockKey,
    baselineGitHead,
    headSha,
    caseInsensitive,
  );
  if (cachedRange) {
    return cachedRange.kind === 'unknown'
      ? { kind: 'unknown' }
      : { kind: 'paths', paths: new Set(cachedRange.paths) };
  }

  // 1. 先判定 headSha 是否为 baselineGitHead 的后代（常规前向提交）。
  const fwd = await gitReadRaw(canonicalTop, ['merge-base', '--is-ancestor', baselineGitHead, headSha], 8000);
  if (fwd.code !== 0) {
    if (fwd.code === 1) {
      // HEAD 未包含基线提交：要么严格回退到基线祖先（git reset HEAD~1），要么 amend，要么跳到无关分支。
      const back = await gitReadRaw(canonicalTop, ['merge-base', '--is-ancestor', headSha, baselineGitHead], 8000);
      if (back.code === 0) {
        const empty = new Set<string>();
        checkoutGitSnapshotService.setCachedCommitRangeDiff(repoLockKey, baselineGitHead, headSha, caseInsensitive, {
          kind: 'paths',
          paths: empty,
        });
        return { kind: 'paths', paths: new Set() };
      }
      if (back.code !== 1) {
        if (BAD_OBJECT_RE.test(back.stderr)) {
          checkoutGitSnapshotService.setCachedCommitRangeDiff(repoLockKey, baselineGitHead, headSha, caseInsensitive, {
            kind: 'unknown',
          });
          return { kind: 'unknown' };
        }
        return { kind: 'error' };
      }
      const amended = await isLikelyAmendChainOfBaseline(canonicalTop, baselineGitHead, headSha);
      if (amended === 'error') return { kind: 'error' };
      if (!amended) {
        // 跳到其他分支的无关提交（不含会话基线且非 amend）：不把两分支历史差异误认成本会话提交。
        const empty = new Set<string>();
        checkoutGitSnapshotService.setCachedCommitRangeDiff(repoLockKey, baselineGitHead, headSha, caseInsensitive, {
          kind: 'paths',
          paths: empty,
        });
        return { kind: 'paths', paths: new Set() };
      }
    } else if (BAD_OBJECT_RE.test(fwd.stderr)) {
      checkoutGitSnapshotService.setCachedCommitRangeDiff(repoLockKey, baselineGitHead, headSha, caseInsensitive, {
        kind: 'unknown',
      });
      return { kind: 'unknown' };
    } else {
      return { kind: 'error' };
    }
  }

  const diffRes = await gitReadRaw(
    canonicalTop,
    ['diff', '--name-only', '-z', '--no-renames', baselineGitHead, headSha],
    15000,
  );
  if (diffRes.code !== 0) {
    if (BAD_OBJECT_RE.test(diffRes.stderr)) {
      checkoutGitSnapshotService.setCachedCommitRangeDiff(repoLockKey, baselineGitHead, headSha, caseInsensitive, {
        kind: 'unknown',
      });
      return { kind: 'unknown' };
    }
    return { kind: 'error' };
  }
  const out = new Set<string>();
  for (const p of diffRes.stdout.split('\0')) {
    if (p) out.add(normalizeRepoRelKey(p, caseInsensitive));
  }
  checkoutGitSnapshotService.setCachedCommitRangeDiff(repoLockKey, baselineGitHead, headSha, caseInsensitive, {
    kind: 'paths',
    paths: new Set(out),
  });
  return { kind: 'paths', paths: out };
}

/** 同请求单飞表 + 2s 短 TTL 有界 LRU 结果缓存（带 fs/git 指纹强校验）+ 按 checkoutKey 隔离代次（零跨仓全局误伤）。 */
const CLASSIFY_RESULT_TTL_MS = 2_000;
const CLASSIFY_RESULT_MAX_ENTRIES = 32;
const CLASSIFY_RESULT_MAX_BYTES = 2 * 1024 * 1024;
const CLASSIFY_CACHE_MAX_FILES = 200;
const MAX_SMALL_GIT_META_BYTES = 4096;
interface PreFlightFsFingerprints {
  readonly entryFp: string;
  readonly ignoreFp: string;
  readonly ignoreDirs: readonly string[];
}

interface ClassifyFlightOutput {
  readonly resolved: ClassifyRunOutput;
  readonly preFp: PreFlightFsFingerprints | null;
  readonly preFpDoneSeq: number;
}

const classifyInflight = new Map<string, { epoch: string; promise: Promise<ClassifyFlightOutput> }>();
interface ClassifyCachedEntry {
  epoch: string;
  at: number;
  startedSeq: number;
  repoTops: readonly string[];
  fsFingerprint: string;
  result: ClassifySessionChangesDetailedResult;
}
const classifyResultCache = new BoundedLruCache<string, ClassifyCachedEntry>({
  maxEntries: CLASSIFY_RESULT_MAX_ENTRIES,
  maxBytes: CLASSIFY_RESULT_MAX_BYTES,
  sizeOf: (k, v) => k.length * 2 + v.fsFingerprint.length * 2 + v.result.states.size * 128 + 256,
});

function compositeEpochForRoots(roots: readonly string[]): string {
  const keys = [...new Set(roots.map((r) => workspacePathKey(canonicalWorkspaceRoot(r))))].sort();
  return keys.map((k) => `${k}=${checkoutGitSnapshotService.epochOf(k)}`).join('|');
}

interface RepoSnapshotAuditMeta {
  readonly metaSig: string | null;
  readonly startedSeq: number;
}

interface ClassifyRunOutput extends ClassifySessionChangesDetailedResult {
  readonly repoTops: readonly string[];
  readonly repoSnapMeta: ReadonlyMap<string, RepoSnapshotAuditMeta>;
}

async function resolveGitDirs(repoTop: string): Promise<{ gitDir: string; commonDir: string } | null> {
  const dotGit = join(repoTop, '.git');
  try {
    const st = await lstatAsync(dotGit);
    if (st.isDirectory()) {
      return { gitDir: dotGit, commonDir: dotGit };
    }
    if (!st.isFile() || st.size > MAX_SMALL_GIT_META_BYTES) return null;
    const raw = (await readFileAsync(dotGit, 'utf8')).trim();
    if (!raw.startsWith('gitdir:')) return null;
    const gitDir = resolvePath(repoTop, raw.slice('gitdir:'.length).trim());
    const commondirText = await readSmallUtf8(join(gitDir, 'commondir'));
    if (commondirText === null) return null;
    const commonDir = commondirText ? resolvePath(gitDir, commondirText) : gitDir;
    return { gitDir, commonDir };
  } catch {
    return null;
  }
}

/** 收集从条目父目录向上直至所属仓库顶层（含中间全部祖先目录）的目录集合，防嵌套 `.gitignore` 改动命中陈旧缓存。 */
function collectAncestorDirsUpToTops(
  entries: readonly { path: string }[],
  stopRoots: readonly string[],
): string[] {
  const stopKeys = new Set(stopRoots.map((r) => workspacePathKey(r)));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const e of entries) {
    let cur = dirname(e.path);
    for (let depth = 0; depth < 64; depth += 1) {
      if (!seen.has(cur)) {
        seen.add(cur);
        out.push(cur);
      }
      if (stopKeys.has(workspacePathKey(cur))) break;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return out.sort();
}

/** 轻量异步条目文件 + 祖先 `.gitignore` 指纹（须在启动 git 采样之前完成，封闭并发编辑污染 `classifyResultCache` 窗口）。 */
async function computePreFlightFsFingerprints(
  entries: readonly SessionChangeGitInput[],
  stopRoots: readonly string[],
): Promise<PreFlightFsFingerprints | null> {
  if (entries.length > CLASSIFY_CACHE_MAX_FILES) return null;
  const ignoreDirs = collectAncestorDirsUpToTops(entries, stopRoots);
  const [entryParts, ignoreParts] = await Promise.all([
    Promise.all(entries.map(async (e) => `E:${e.path}|${await statToken(e.path, false)}`)),
    Promise.all(ignoreDirs.map(async (d) => `IG:${d}|${await statToken(join(d, '.gitignore'), false)}`)),
  ]);
  return {
    entryFp: entryParts.join('\n'),
    ignoreFp: ignoreParts.join('\n'),
    ignoreDirs,
  };
}

/**
 * 轻量异步文件系统与 Git 元数据指纹（零子进程、不阻塞事件循环）：
 * 复用 `computeCheckoutMetaFingerprint`（单一真源）并叠加全祖先目录 `.gitignore` 与条目文件 stat 指纹。
 */
async function computeClassifyFsFingerprint(
  repoTops: readonly string[],
  entries: readonly SessionChangeGitInput[],
): Promise<{
  fullFp: string;
  entryFp: string;
  ignoreFp: string;
  ignoreDirs: readonly string[];
  repoMetaSigs: ReadonlyMap<string, string>;
} | null> {
  if (repoTops.length === 0 || entries.length > CLASSIFY_CACHE_MAX_FILES) return null;
  const repoMetaSigs = new Map<string, string>();
  const repoParts = await Promise.all(
    repoTops.map(async (top): Promise<string | null> => {
      const dirs = await resolveGitDirs(top);
      if (!dirs) return null;
      const fp = await computeCheckoutMetaFingerprint({
        canonicalTop: top,
        gitDir: dirs.gitDir,
        commonDir: dirs.commonDir,
      });
      if (!fp) return null;
      repoMetaSigs.set(top, fp.metaSig);
      return `R:${top}|${fp.metaSig}`;
    }),
  );
  if (repoParts.some((p) => p === null)) return null;

  const ignoreDirs = collectAncestorDirsUpToTops(entries, repoTops);
  const [entryParts, ignoreParts] = await Promise.all([
    Promise.all(entries.map(async (e) => `E:${e.path}|${await statToken(e.path, false)}`)),
    Promise.all(ignoreDirs.map(async (d) => `IG:${d}|${await statToken(join(d, '.gitignore'), false)}`)),
  ]);
  const entryFp = entryParts.join('\n');
  const ignoreFp = ignoreParts.join('\n');
  return {
    fullFp: [...(repoParts as string[]), ...entryParts, ...ignoreParts].join('\n'),
    entryFp,
    ignoreFp,
    ignoreDirs,
    repoMetaSigs,
  };
}

export function invalidateGitClassifyInflight(
  checkoutKey?: string,
  scope: 'checkout' | 'repo' = 'checkout',
): void {
  checkoutGitSnapshotService.invalidate(checkoutKey, scope);
  if (!checkoutKey || scope === 'repo') {
    classifyInflight.clear();
    classifyResultCache.clear();
    return;
  }
  const needle = workspacePathKey(canonicalWorkspaceRoot(checkoutKey)).toLowerCase();
  const rawNeedle = checkoutKey.toLowerCase();
  for (const k of [...classifyInflight.keys()]) {
    const lk = k.toLowerCase();
    if (lk.includes(needle) || lk.includes(rawNeedle)) classifyInflight.delete(k);
  }
  for (const k of classifyResultCache.keys()) {
    const lk = k.toLowerCase();
    if (lk.includes(needle) || lk.includes(rawNeedle)) classifyResultCache.delete(k);
  }
}

/**
 * 批量只读分类会话变更条目的真实 Git 提交态（带探测失败标记）：
 * - 非 Git 仓库 / 嵌套子仓 / 未带预置 `gitState: 'ignored'` 的 `tracked === false`：对应路径不写入 Map（省略 gitState）；
 * - 带预置 `gitState: 'ignored'` 的 `tracked === false`（方案 1A 影子忽略条目）：放行进入真实 Git 复核，以真实状态（如 `git add -f` 的 `staged`/`uncommitted` 或 `committed`）覆写；
 * - 0 commit 空仓（unborn HEAD）：仍读 porcelain 并分类 `staged` / `uncommitted`（含覆写预置 `ignored`）与 `ignored`，绝不标 `committed` / `partial`，普通未跟踪文件保持省略 `gitState`；
 * - 探测异常/超时/并发 HEAD 漂移：置 `checkFailed = true`（安全闸据此 fail-closed）；
 * - `committed`：相对稳定 HEAD 干净、未被 .gitignore 忽略，且（已知基线 HEAD 时）`baselineGitHead..HEAD` 确有该路径提交；
 * - `partial`：仍在 porcelain 脏集里，且基线 HEAD → 当前 HEAD 之间该路径已产生提交（`git add -p` 或提交后再改）；
 * - `staged`：仅暂存区脏（`M `/`A `/`D `），工作树干净且尚未在基线后提交；
 * - `uncommitted`：工作树有未提交改动 / 未跟踪 / 冲突；
 * - `ignored`：命中 `.gitignore` 规则的现存文件（仅 `!!`，不与未跟踪/TOCTOU 脏码混同）。
 */
export async function classifySessionChangeGitStatesDetailed(
  entries: readonly SessionChangeGitInput[],
  roots: readonly string[],
  opts?: ClassifySessionChangesOptions,
): Promise<ClassifySessionChangesDetailedResult> {
  const primaryRootKey = opts?.baselineGitRoot
    ? workspacePathKey(canonicalWorkspaceRoot(opts.baselineGitRoot))
    : roots[0]
      ? workspacePathKey(canonicalWorkspaceRoot(roots[0]))
      : '';
  const hasSecondaryRoot = roots.some(
    (r) => workspacePathKey(canonicalWorkspaceRoot(r)) !== primaryRootKey,
  );
  const trackable = (() => {
    if (!hasSecondaryRoot) {
      return entries.filter((e) => e.tracked !== false || e.gitState === 'ignored');
    }
    const dirCache = createScopedDirRealpathCache();
    const candidates: OwnerRootCandidate[] = roots.map((r) => ({
      raw: r,
      rawKey: workspacePathKey(r),
      canonKey: workspacePathKey(canonicalWorkspaceRoot(r)),
    }));
    return entries.filter((e) => {
      if (e.tracked !== false || e.gitState === 'ignored') return true;
      const owner = ownerRootForPath(e.path, candidates, dirCache);
      if (!owner) return false;
      return workspacePathKey(canonicalWorkspaceRoot(owner)) !== primaryRootKey;
    });
  })();
  if (trackable.length === 0 || roots.length === 0) {
    return { states: new Map(), checkFailed: false };
  }

  if (opts?.fresh) {
    const { states, checkFailed } = await runClassifySessionChangeGitStates(trackable, roots, opts);
    return { states, checkFailed };
  }

  const multiHeadSig = opts?.baselineGitHeads
    ? [...opts.baselineGitHeads.entries()]
        .map(([r, h]) => `${workspacePathKey(r)}=${h}`)
        .sort()
        .join(',')
    : '~';

  const key = [
    [...roots].map(workspacePathKey).sort().join('|'),
    opts?.baselineGitHead ?? '~',
    opts?.baselineGitRoot ? workspacePathKey(opts.baselineGitRoot) : '~',
    multiHeadSig,
    trackable
      .map((e) => `${e.path}\u0001${e.status ?? ''}\u0001${e.gitState ?? ''}\u0001${e.baselineGitHead ?? '~'}`)
      .sort()
      .join('\u0000'),
  ].join('\u0002');

  let slotRetries = 0;
  let epochRetries = 0;
  let forceSnapshotFresh = opts?.snapshotFresh === true;
  for (;;) {
    const callStartedSeq = checkoutGitSnapshotService.nextSnapshotSeq();
    const startEpoch = compositeEpochForRoots(roots);
    if (!forceSnapshotFresh) {
      const cached = classifyResultCache.get(key);
      if (cached && cached.epoch === startEpoch && Date.now() - cached.at < CLASSIFY_RESULT_TTL_MS) {
        const currentFp = await computeClassifyFsFingerprint(cached.repoTops, trackable);
        if (compositeEpochForRoots(roots) !== startEpoch) {
          forceSnapshotFresh = true;
          continue;
        }
        if (classifyResultCache.get(key) !== cached) {
          // 并发刷新已更新或淘汰旧缓存槽位：重查最新槽位，严禁返回已被替换的旧缓存。
          if (slotRetries < 2) {
            slotRetries += 1;
            continue;
          }
          forceSnapshotFresh = true;
          continue;
        }
        if (currentFp !== null && currentFp.fullFp === cached.fsFingerprint) {
          return { states: new Map(cached.result.states), checkFailed: cached.result.checkFailed };
        }
        if (classifyResultCache.get(key) === cached) classifyResultCache.delete(key);
        // 工作树文件 mtime 或 .gitignore 已变：必须穿透 2s snapshotCache 重新采样 porcelain，严禁拿旧干净快照把脏文件误标 committed。
        forceSnapshotFresh = true;
      }
      if (!forceSnapshotFresh) {
        const existing = classifyInflight.get(key);
        if (existing && existing.epoch === startEpoch) {
          const shared = await existing.promise;
          if (compositeEpochForRoots(roots) !== startEpoch && epochRetries < 1) {
            epochRetries += 1;
            continue;
          }
          return { states: new Map(shared.resolved.states), checkFailed: shared.resolved.checkFailed };
        }
      }
    } else {
      classifyResultCache.delete(key);
    }

    // 同步挂入 classifyInflight 保持同 key 并发 N=4 严格单飞，但在内部**先完成** preFp（条目 stat + 祖先 .gitignore）
    // 并拍下严格单调序列号 preFpDoneSeq，再启动 git 采样；写回缓存前双向校验：
    //  1) 每个检出快照启动序号 snapMeta.startedSeq > preFpDoneSeq（保证 preFp 严格先于 git status）；
    //  2) postFp 与 preFp 的 entryFp、ignoreDirs、ignoreFp 及每个检出 snapMeta.metaSig 全部一致（封闭写盘 / .gitignore / 外部 git reset 竞态）。
    const effectiveForceSnapshotFresh = forceSnapshotFresh;
    const runPromise = (async (): Promise<ClassifyFlightOutput> => {
      const preStopRoots = roots.map(
        (r) => checkoutGitSnapshotService.peekCanonicalTop(r) ?? canonicalWorkspaceRoot(r),
      );
      const preFp = await computePreFlightFsFingerprints(trackable, preStopRoots);
      const preFpDoneSeq = checkoutGitSnapshotService.nextSnapshotSeq();
      const effectiveOpts: ClassifySessionChangesOptions = {
        ...opts,
        ...(effectiveForceSnapshotFresh ? { snapshotFresh: true } : {}),
        ...(!effectiveForceSnapshotFresh && opts?.minSnapshotSeq === undefined
          ? { minSnapshotSeq: callStartedSeq }
          : {}),
      };
      const resolved = await runClassifySessionChangeGitStates(trackable, roots, effectiveOpts);
      return { resolved, preFp, preFpDoneSeq };
    })().finally(() => {
      if (classifyInflight.get(key)?.promise === runPromise) classifyInflight.delete(key);
    });
    classifyInflight.set(key, { epoch: startEpoch, promise: runPromise });
    const { resolved, preFp, preFpDoneSeq } = await runPromise;
    if (compositeEpochForRoots(roots) !== startEpoch && epochRetries < 1) {
      epochRetries += 1;
      continue;
    }
    if (!resolved.checkFailed && preFp !== null && compositeEpochForRoots(roots) === startEpoch) {
      const postFp = await computeClassifyFsFingerprint(resolved.repoTops, trackable);
      const ignoreDirsMatch =
        postFp !== null &&
        preFp.ignoreDirs.length === postFp.ignoreDirs.length &&
        preFp.ignoreDirs.every((d, idx) => d === postFp.ignoreDirs[idx]);
      const snapsConsistent =
        postFp !== null &&
        resolved.repoTops.every((top) => {
          const snapMeta = resolved.repoSnapMeta.get(top);
          return (
            snapMeta !== undefined &&
            snapMeta.startedSeq > preFpDoneSeq &&
            snapMeta.metaSig !== null &&
            postFp.repoMetaSigs.get(top) === snapMeta.metaSig
          );
        });
      if (
        postFp !== null &&
        compositeEpochForRoots(roots) === startEpoch &&
        postFp.entryFp === preFp.entryFp &&
        ignoreDirsMatch &&
        postFp.ignoreFp === preFp.ignoreFp &&
        snapsConsistent
      ) {
        const prevCached = classifyResultCache.get(key);
        if (!prevCached || prevCached.epoch !== startEpoch || preFpDoneSeq >= prevCached.startedSeq) {
          classifyResultCache.set(key, {
            epoch: startEpoch,
            at: Date.now(),
            startedSeq: preFpDoneSeq,
            repoTops: resolved.repoTops,
            fsFingerprint: postFp.fullFp,
            result: { states: new Map(resolved.states), checkFailed: false },
          });
        }
      }
    }
    return { states: new Map(resolved.states), checkFailed: resolved.checkFailed };
  }
}

export async function classifySessionChangeGitStates(
  entries: readonly SessionChangeGitInput[],
  roots: readonly string[],
  opts?: ClassifySessionChangesOptions,
): Promise<Map<string, ChangeGitState>> {
  const { states } = await classifySessionChangeGitStatesDetailed(entries, roots, opts);
  return states;
}

async function runClassifySessionChangeGitStates(
  entries: readonly SessionChangeGitInput[],
  roots: readonly string[],
  opts?: ClassifySessionChangesOptions,
): Promise<ClassifyRunOutput> {
  const result = new Map<string, ChangeGitState>();
  let checkFailed = false;
  // 请求作用域祖先目录 realpath 缓存：跨 ownerRootForPath 与候选路径解析复用，请求结束即随函数栈释放。
  const dirCache = createScopedDirRealpathCache();

  // 1. 按归属根分组，并并发探测各根对应的 Git 检出根（仅确认 `not a git repository` 才跳过，其余错误置 checkFailed）。
  const rootCandidates: OwnerRootCandidate[] = roots.map((r) => ({
    raw: r,
    rawKey: workspacePathKey(r),
    canonKey: workspacePathKey(canonicalWorkspaceRoot(r)),
  }));
  const byOwnerRoot = new Map<string, SessionChangeGitInput[]>();
  for (const e of entries) {
    const owner = ownerRootForPath(e.path, rootCandidates, dirCache);
    if (!owner) continue;
    const list = byOwnerRoot.get(owner);
    if (list) list.push(e);
    else byOwnerRoot.set(owner, [e]);
  }

  const rootTargets = new Set<string>(byOwnerRoot.keys());
  if (opts?.baselineGitRoot) rootTargets.add(opts.baselineGitRoot);
  if (opts?.baselineGitHeads) {
    for (const r of opts.baselineGitHeads.keys()) rootTargets.add(r);
  }

  const knownBaselineRoots = new Set<string>();
  if (opts?.baselineGitHead !== undefined && opts?.baselineGitRoot) {
    knownBaselineRoots.add(workspacePathKey(opts.baselineGitRoot));
  }
  if (opts?.baselineGitHeads) {
    for (const r of opts.baselineGitHeads.keys()) knownBaselineRoots.add(workspacePathKey(r));
  }

  const topByRootKey = new Map<
    string,
    { rawTop: string; canonicalTop: string; repoLockKey: string; checkoutKey: string; rawRoot: string; canonicalRoot: string }
  >();
  await Promise.all(
    [...rootTargets].map(async (r) => {
      const idRes = await checkoutGitSnapshotService.resolveCheckoutIdentity(r, { fresh: opts?.fresh });
      if (idRes.kind === 'git') {
        topByRootKey.set(workspacePathKey(r), {
          rawTop: idRes.identity.rawTop,
          canonicalTop: idRes.identity.canonicalTop,
          repoLockKey: idRes.identity.repoLockKey,
          checkoutKey: idRes.identity.checkoutKey,
          rawRoot: r,
          canonicalRoot: canonicalWorkspaceRoot(r),
        });
        return;
      }
      const ownerEntries = byOwnerRoot.get(r);
      if (idRes.kind === 'non-git') {
        // 损坏的 .git/HEAD 或丢失的 .git 也会让 rev-parse 报 not a git repository：
        // 若已知本根/条目曾记录基线 HEAD，或目录向上存在 .git 标记，仍按仓库探测失败 fail-closed。
        const damagedGitRepo =
          ownerEntries !== undefined &&
          (knownBaselineRoots.has(workspacePathKey(r)) ||
            ownerEntries.some((e) => e.baselineGitHead !== undefined) ||
            hasGitMarkerUpward(r));
        if (damagedGitRepo) {
          checkFailed = true;
        }
        return;
      }
      // 仅对存在待检查条目的归属根置 checkFailed（避免无关 baselineGitRoot 失效误伤）。
      if (ownerEntries !== undefined) {
        checkFailed = true;
      }
    }),
  );

  // 汇总每个检出根对应的基线 HEAD（多根 baselineGitHeads 优先且不让后置同仓条目覆盖已有主会话基线，单根兜底）。
  const baselineHeadByRepoKey = new Map<string, string>();
  if (opts?.baselineGitHeads) {
    for (const [r, sha] of opts.baselineGitHeads) {
      const info = topByRootKey.get(workspacePathKey(r));
      if (info) {
        const rk = workspacePathKey(info.canonicalTop);
        if (!baselineHeadByRepoKey.has(rk)) baselineHeadByRepoKey.set(rk, sha);
      }
    }
  }
  if (opts?.baselineGitHead !== undefined && opts?.baselineGitRoot !== undefined) {
    const info = topByRootKey.get(workspacePathKey(opts.baselineGitRoot));
    if (info && !baselineHeadByRepoKey.has(workspacePathKey(info.canonicalTop))) {
      baselineHeadByRepoKey.set(workspacePathKey(info.canonicalTop), opts.baselineGitHead);
    }
  }

  // 2. 合并映射到同一个 Git 检出根（canonicalTop）的条目与 folderPairs。
  interface RepoBucket {
    rawTop: string;
    canonicalTop: string;
    repoLockKey: string;
    checkoutKey: string;
    folderPairs: Array<{ raw: string; canonical: string }>;
    entries: SessionChangeGitInput[];
  }
  const byRepo = new Map<string, RepoBucket>();
  for (const [owner, list] of byOwnerRoot) {
    const info = topByRootKey.get(workspacePathKey(owner));
    if (!info) continue;
    const repoKey = workspacePathKey(info.canonicalTop);
    let bucket = byRepo.get(repoKey);
    if (!bucket) {
      bucket = {
        rawTop: info.rawTop,
        canonicalTop: info.canonicalTop,
        repoLockKey: info.repoLockKey,
        checkoutKey: info.checkoutKey,
        folderPairs: [],
        entries: [],
      };
      byRepo.set(repoKey, bucket);
    }
    bucket.folderPairs.push({ raw: info.rawRoot, canonical: info.canonicalRoot });
    bucket.entries.push(...list);
  }

  // 3. 逐仓库分类。
  const repoSnapMeta = new Map<string, RepoSnapshotAuditMeta>();
  await Promise.all(
    [...byRepo.entries()].map(async ([repoKey, bucket]) => {
      const { rawTop, canonicalTop, repoLockKey, checkoutKey, folderPairs } = bucket;
      const repoBaselineHead =
        baselineHeadByRepoKey.get(repoKey) ??
        (opts?.baselineGitRoot === undefined && byRepo.size === 1 ? opts?.baselineGitHead : undefined);

      const nestedCache = new Map<string, boolean>();
      const resolvedEntries: Array<{ entry: SessionChangeGitInput; rels: string[] }> = [];
      for (const entry of bucket.entries) {
        const rels = resolveSessionPathCandidates(rawTop, canonicalTop, entry.path, folderPairs, nestedCache, dirCache);
        if (!rels) continue;
        resolvedEntries.push({ entry, rels });
      }
      if (resolvedEntries.length === 0) return;

      const knownHeadForProbe =
        repoBaselineHead && GIT_SHA_RE.test(repoBaselineHead)
          ? repoBaselineHead
          : resolvedEntries.find((item) => item.entry.baselineGitHead && GIT_SHA_RE.test(item.entry.baselineGitHead))
              ?.entry.baselineGitHead;

      // 复用按 checkoutKey 单源物化的 Tier-1 快照（fresh 强制原子双检；snapshotFresh / minSnapshotSeq 防旧干净快照误判脏文件）。
      const snapRes = await checkoutGitSnapshotService.getCheckoutSnapshot(canonicalTop, {
        fresh: opts?.fresh,
        bypassSnapshotCache: opts?.snapshotFresh,
        minSnapshotSeq: opts?.minSnapshotSeq,
        knownHeadForProbe,
      });
      if (snapRes.kind !== 'ok') {
        checkFailed = true;
        return;
      }
      const { snapshot } = snapRes;
      repoSnapMeta.set(canonicalTop, { metaSig: snapshot.metaSig, startedSeq: snapRes.startedSeq });
      const caseInsensitive = snapshot.caseInsensitive;
      const headSha = snapshot.head.kind === 'sha' ? snapshot.head.sha : null;
      const repoStatusOut = snapshot.porcelainUnormal;

      const repoDirty = indexPorcelainDirty(repoStatusOut, caseInsensitive);

      // 按条目有效基线 HEAD 分组查询（常规单会话仅 1 组；同仓挂接子会话如赛马 Builder 与宿主基线不同时各自精准对比）。
      const effectiveBaselineOf = (entry: SessionChangeGitInput): string | undefined =>
        entry.baselineGitHead !== undefined ? entry.baselineGitHead : repoBaselineHead;
      const committedByBaseline = new Map<string | undefined, Set<string> | null>();
      if (headSha !== null) {
        const relsByBaseline = new Map<string | undefined, string[]>();
        const seenRelByBaseline = new Map<string | undefined, Set<string>>();
        for (const item of resolvedEntries) {
          const bh = effectiveBaselineOf(item.entry);
          let relList = relsByBaseline.get(bh);
          let seenSet = seenRelByBaseline.get(bh);
          if (!relList || !seenSet) {
            relList = [];
            seenSet = new Set();
            relsByBaseline.set(bh, relList);
            seenRelByBaseline.set(bh, seenSet);
          }
          for (const r of item.rels) {
            const k = normalizeRepoRelKey(r, caseInsensitive);
            if (!seenSet.has(k)) {
              seenSet.add(k);
              relList.push(r);
            }
          }
        }

        for (const [bh, relList] of relsByBaseline) {
          const committedRes = await readCommittedPathsSinceBaseline(
            canonicalTop,
            repoLockKey,
            bh,
            headSha,
            relList,
            caseInsensitive,
          );
          if (committedRes.kind === 'error') {
            checkFailed = true;
            return;
          }
          committedByBaseline.set(bh, committedRes.kind === 'paths' ? committedRes.paths : null);
        }
      }

      const classifyDirtyItem = (
        item: { entry: SessionChangeGitInput; rels: string[] },
        codes: readonly string[],
      ): void => {
        if (headSha === null) {
          // 0 commit 空仓：按真实 porcelain 分类 staged / uncommitted（含 git add -f 覆写预置 ignored）；
          // 普通未跟踪文件（全 ?? 且无预置 ignored）维持省略 gitState。
          if (codes.every(isIndexOnlyStaged)) {
            result.set(item.entry.path, 'staged');
          } else if (codes.some((xy) => xy !== '??') || item.entry.gitState === 'ignored') {
            result.set(item.entry.path, 'uncommitted');
          }
          return;
        }
        const committedSinceBaseline = committedByBaseline.get(effectiveBaselineOf(item.entry)) ?? null;
        const hasPriorCommit =
          committedSinceBaseline !== null &&
          item.rels.some((r) => committedSinceBaseline.has(normalizeRepoRelKey(r, caseInsensitive)));
        if (hasPriorCommit) {
          result.set(item.entry.path, 'partial');
        } else if (codes.every(isIndexOnlyStaged)) {
          result.set(item.entry.path, 'staged');
        } else {
          result.set(item.entry.path, 'uncommitted');
        }
      };

      const deferredEntries: Array<{
        item: { entry: SessionChangeGitInput; rels: string[] };
        fromCollapsedDir: boolean;
      }> = [];
      const ignoredCheckRels: string[] = [];
      const seenIgnoredKeys = new Set<string>();
      const queueIgnoredCheck = (rels: readonly string[]): void => {
        for (const r of rels) {
          if (!existsOnDisk(canonicalTop, r)) continue;
          const k = normalizeRepoRelKey(r, caseInsensitive);
          if (!seenIgnoredKeys.has(k)) {
            seenIgnoredKeys.add(k);
            ignoredCheckRels.push(r);
          }
        }
      };

      for (const item of resolvedEntries) {
        const codes: string[] = [];
        let allMatchedViaCollapsedDir = true;
        for (const r of item.rels) {
          const detail = matchPorcelainDetail(r, repoDirty, caseInsensitive);
          if (detail.codes.length > 0) {
            codes.push(...detail.codes);
            if (!detail.onlyCollapsedUntrackedDir) allMatchedViaCollapsedDir = false;
          }
        }
        if (codes.length > 0) {
          // 仅命中折叠的未跟踪目录 `?? dir/` 且磁盘现存：需用 `-uall --ignored=traditional`
          // 甄别叶子文件是未跟踪 (`??`) 还是被 `.gitignore` 忽略 (`!!`)。
          if (allMatchedViaCollapsedDir && item.rels.some((r) => existsOnDisk(canonicalTop, r))) {
            deferredEntries.push({ item, fromCollapsedDir: true });
            queueIgnoredCheck(item.rels);
            continue;
          }
          classifyDirtyItem(item, codes);
          continue;
        }
        deferredEntries.push({ item, fromCollapsedDir: false });
        queueIgnoredCheck(item.rels);
      }

      if (deferredEntries.length > 0) {
        let ignoredDirty: PorcelainDirtyIndex | null = null;
        if (ignoredCheckRels.length > 0) {
          let ignoreCacheCtx: { checkoutKey: string; ignoreSig: string } | undefined;
          if (!opts?.fresh && snapshot.ignoreSig) {
            // 叠加待检文件全祖先子目录 .gitignore 指纹（含中间祖先目录），防止嵌套 .gitignore 改动命中旧 pathIgnoreCache。
            const topKey = workspacePathKey(canonicalTop);
            const ancestorDirs = new Set<string>();
            for (const rel of ignoredCheckRels) {
              let cur = dirname(join(canonicalTop, rel));
              for (let depth = 0; depth < 64; depth += 1) {
                if (workspacePathKey(cur) === topKey) break;
                ancestorDirs.add(cur);
                const parent = dirname(cur);
                if (parent === cur) break;
                cur = parent;
              }
            }
            const subIgnoreSig =
              ancestorDirs.size === 0
                ? snapshot.ignoreSig
                : `${snapshot.ignoreSig}|S:${(
                    await Promise.all(
                      [...ancestorDirs]
                        .sort()
                        .map(async (d) => `${d}=${await statToken(join(d, '.gitignore'), false)}`),
                    )
                  ).join(',')}`;
            ignoreCacheCtx = { checkoutKey, ignoreSig: subIgnoreSig };
          }
          ignoredDirty = await scanIgnoredDirty(
            canonicalTop,
            ignoredCheckRels,
            caseInsensitive,
            15000,
            ignoreCacheCtx,
          );
          if (!ignoredDirty) {
            checkFailed = true;
            return; // 无法确认是否忽略时保守不标 committed，并向安全闸报探测失败
          }
        }

        for (const { item, fromCollapsedDir } of deferredEntries) {
          const extraCodes: string[] = [];
          if (ignoredDirty) {
            for (const r of item.rels) {
              extraCodes.push(...matchPorcelainCodes(r, ignoredDirty, caseInsensitive));
            }
          }
          if (extraCodes.length > 0) {
            if (extraCodes.every((xy) => xy === '!!')) {
              result.set(item.entry.path, 'ignored');
            } else {
              // 仅把非 `!!` 脏码送入脏态分类（防 TOCTOU 新变脏或未跟踪目录下真文件被误标 ignored）。
              const dirtyCodes = extraCodes.filter((xy) => xy !== '!!');
              classifyDirtyItem(item, dirtyCodes.length > 0 ? dirtyCodes : extraCodes);
            }
            continue;
          }
          if (fromCollapsedDir) {
            classifyDirtyItem(item, ['??']);
            continue;
          }
          if (headSha === null) {
            // 0 commit 空仓无 HEAD，干净或不存在于磁盘的路径绝不标 committed。
            continue;
          }
          const committedSinceBaseline = committedByBaseline.get(effectiveBaselineOf(item.entry)) ?? null;
          if (committedSinceBaseline !== null) {
            // 已知会话基线 HEAD：所有状态均须确认 baselineGitHead..HEAD 确有提交，
            // 防删除未跟踪文件 / 预脏文件改回旧 HEAD / skip-worktree 在零提交时误标 committed 锁死回退。
            const confirmedCommitted = item.rels.some((r) =>
              committedSinceBaseline.has(normalizeRepoRelKey(r, caseInsensitive)),
            );
            if (confirmedCommitted) {
              result.set(item.entry.path, 'committed');
            }
            continue;
          }
          // 旧台账（无 baselineGitHead）或基线提交不可达：非 accepted 洁净条目沿用兼容判定。
          if (item.entry.status !== 'accepted') {
            result.set(item.entry.path, 'committed');
          }
        }
      }

      // 安全闸现查（fresh: true）无条件做最终 HEAD 复核（包含全部为脏态的早路径与 0 commit 空仓），
      // 封闭 `git status` 到分类结束整个窗口内的并发提交交错。
      if (opts?.fresh) {
        const headFinal = await probeRepoHead(canonicalTop, knownHeadForProbe);
        const matched =
          headSha === null
            ? headFinal.kind === 'unborn'
            : headFinal.kind === 'sha' && headFinal.sha === headSha;
        if (!matched) {
          checkFailed = true;
          return;
        }
      }
    }),
  );

  const repoTops = [...byRepo.values()].map((b) => b.canonicalTop).sort();
  return { states: result, checkFailed, repoTops, repoSnapMeta };
}
