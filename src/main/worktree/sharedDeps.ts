/**
 * 共享依赖软链（隔离检出开箱可验证）：
 * worktree 检出创建/重建后，把检出内各 package 根的 node_modules 软链到源检出
 * 对应目录 —— 闸口 = 两侧 package-lock.json 依赖语义一致（快路径逐字节相等，
 * 差异时忽略根包自身 version / license / funding 元字段；任一侧缺 lockfile
 * 则退比 package.json 依赖相关字段；解析失败 fail-closed 判漂移）；不一致
 * （检出基于旧提交或分支改过依赖）、目标已存在、源仓无依赖一律跳过不阻断。
 * 会话借此免 npm install 直接跑 typecheck / vitest。
 * 红线：只读消费源仓依赖 —— 严禁经此软链执行 npm install / ci / prune（junction
 * 透明可写，会穿透写源仓依赖造成静默漂移）；任务需改依赖时必须先摘链真实安装。
 * 删除安全由 stripLinks 防线保证（只摘链不碰目标）。
 */

import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, symlink } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import { log } from '../log/logger';

/** package 根扫描深度上限（根=0；本仓 mobile 一层、resources/* 两层内足够）。 */
const SCAN_MAX_DEPTH = 3;

export interface SharedDepsResult {
  /** 已建链的 package 根（相对检出路径，'' = 检出根）。 */
  linked: string[];
  /** 依赖清单漂移跳过的 package 根（防链错版本，检出该根退回无依赖现状）。 */
  drifted: string[];
}

/** 由台账条目推导源检出顶层（sourceRepo 可能是顶层下 relCwd 处的子目录）。 */
export function sourceTopOf(e: { sourceRepo: string; relCwd?: string }): string {
  if (!e.relCwd) return e.sourceRepo;
  let p = e.sourceRepo;
  for (const _seg of e.relCwd.split('/').filter(Boolean)) p = dirname(p);
  return p;
}

/** 建共享依赖链主入口：全函数不抛 —— 任何失败只记日志，检出无依赖照常可用。 */
export async function linkSharedDeps(checkoutPath: string, sourceTop: string): Promise<SharedDepsResult> {
  const result: SharedDepsResult = { linked: [], drifted: [] };
  try {
    for (const rel of await findPackageRoots(checkoutPath)) {
      try {
        const status = await linkOne(checkoutPath, sourceTop, rel);
        if (status === 'linked') result.linked.push(rel);
        else if (status === 'drifted') result.drifted.push(rel);
      } catch (err) {
        log.warn('worktree', 'shared deps link failed', { checkoutPath, pkgRoot: rel || '.' }, err instanceof Error ? err : undefined);
      }
    }
    if (result.linked.length > 0 || result.drifted.length > 0) {
      log.info('worktree', 'shared deps resolved', { checkoutPath, linked: result.linked.length, drifted: result.drifted.length });
    }
  } catch (err) {
    log.warn('worktree', 'shared deps scan failed', { checkoutPath }, err instanceof Error ? err : undefined);
  }
  return result;
}

/** 单 package 根建链：目标已存在 / 源仓无依赖 → skipped；清单漂移 → drifted。 */
async function linkOne(checkoutPath: string, sourceTop: string, rel: string): Promise<'linked' | 'drifted' | 'skipped'> {
  const destDir = rel ? join(checkoutPath, ...rel.split('/')) : checkoutPath;
  const srcDir = rel ? join(sourceTop, ...rel.split('/')) : sourceTop;
  // 幂等只增不覆盖：目标已存在（真实目录 = 会话自装 / 既有软链）一律不碰。
  if (await lstat(join(destDir, 'node_modules')).catch(() => null)) return 'skipped';
  const srcModules = join(srcDir, 'node_modules');
  if (!existsSync(srcModules)) return 'skipped';
  if (!(await depsMatch(destDir, srcDir))) return 'drifted';
  await symlink(srcModules, join(destDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  return 'linked';
}

/** 列出检出内本程序自建的共享依赖软链（相对检出根的 posix 路径，如
 *  `node_modules` / `mobile/node_modules`）：package 根扫描口径同 linkSharedDeps，
 *  只认 symlink/junction（真实目录 = 会话自装，与本通道无关）。
 *  用途 = 脏判定与提交排除：软链在 git 视角是非目录条目，仓库 `node_modules/`
 *  目录型 ignore（尾斜杠只匹配目录）覆盖不到它，裸 `git status` 会把自建软链
 *  误报成未提交产出，堵死合流/预检，甚至被 add -A 收进任务分支。 */
export async function listSharedDepLinks(checkoutPath: string): Promise<string[]> {
  const out: string[] = [];
  try {
    for (const rel of await findPackageRoots(checkoutPath)) {
      const nm = rel ? `${rel}/node_modules` : 'node_modules';
      const st = await lstat(join(checkoutPath, ...nm.split('/'))).catch(() => null);
      if (st?.isSymbolicLink()) out.push(nm);
    }
  } catch (err) {
    // 同 linkSharedDeps：扫描失败不阻断主流程，退化为无豁免（裸 porcelain 口径）。
    log.warn('worktree', 'shared deps link scan failed', { checkoutPath }, err instanceof Error ? err : undefined);
  }
  return out;
}

/** 判断相对检出路径是否就是某条自建共享依赖软链（或其内部路径）；兼容尾斜杠形态。 */
export function isUnderSharedDepLinks(rel: string, links: readonly string[]): boolean {
  if (links.length === 0) return false;
  const norm = rel.endsWith('/') ? rel.slice(0, -1) : rel;
  for (const raw of links) {
    const link = raw.endsWith('/') ? raw.slice(0, -1) : raw;
    if (!link) continue;
    if (norm === link || norm.startsWith(`${link}/`)) return true;
  }
  return false;
}

/** package-lock.json 根包自身（`packages[""]`）纯描述性元字段：变动不影响 node_modules 依赖树。 */
const LOCK_ROOT_IGNORED_KEYS = new Set(['version', 'license', 'funding']);

/** 缺 lockfile 退比 package.json 时的依赖影响字段集合（其余如 version / scripts / description 不影响 node_modules）。 */
const PKG_DEP_KEYS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'bundleDependencies',
  'bundledDependencies',
  'overrides',
  'resolutions',
  'workspaces',
  'pnpm',
  'packageManager',
  'engines',
  'os',
  'cpu',
] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseJsonObject(buf: Buffer): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(buf.toString('utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b) || typeof a !== 'object') return false;
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.hasOwn(objB, k)) return false;
    if (!deepEqualJson(objA[k], objB[k])) return false;
  }
  return true;
}

/** 剥离 package-lock.json 根包自身元字段（顶层 version 与 packages[""] 的 version/license/funding），保留全部依赖树与 workspace 条目。 */
function normalizeLockfile(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'version') continue;
    if (k === 'packages' && isPlainObject(v) && isPlainObject(v[''])) {
      const rootEntry: Record<string, unknown> = {};
      for (const [rk, rv] of Object.entries(v[''])) {
        if (!LOCK_ROOT_IGNORED_KEYS.has(rk)) rootEntry[rk] = rv;
      }
      out.packages = { ...v, '': rootEntry };
    } else {
      out[k] = v;
    }
  }
  return out;
}

function pickPackageDeps(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of PKG_DEP_KEYS) {
    if (Object.hasOwn(raw, k) && raw[k] !== undefined) out[k] = raw[k];
  }
  return out;
}

/** 比较两份 package-lock.json 的依赖语义是否一致：快路径逐字节比较，不一致时忽略根包自身元字段做结构化比对；损坏 JSON 一律 fail-closed 返回 false。 */
export function lockfilesMatch(cLock: Buffer, sLock: Buffer): boolean {
  if (cLock.equals(sLock)) return true;
  const cObj = parseJsonObject(cLock);
  const sObj = parseJsonObject(sLock);
  if (!cObj || !sObj) return false;
  return deepEqualJson(normalizeLockfile(cObj), normalizeLockfile(sObj));
}

/** 缺 lockfile 时比较两份 package.json 的依赖相关字段是否一致；损坏 JSON 一律 fail-closed 返回 false。 */
export function packageManifestsMatch(cPkg: Buffer, sPkg: Buffer): boolean {
  if (cPkg.equals(sPkg)) return true;
  const cObj = parseJsonObject(cPkg);
  const sObj = parseJsonObject(sPkg);
  if (!cObj || !sObj) return false;
  return deepEqualJson(pickPackageDeps(cObj), pickPackageDeps(sObj));
}

/** 依赖闸口：两侧 package-lock.json 依赖语义一致才共享；任一侧缺 lockfile 退比 package.json 依赖字段。 */
async function depsMatch(checkoutDir: string, srcDir: string): Promise<boolean> {
  const [cLock, sLock] = await Promise.all([
    readFile(join(checkoutDir, 'package-lock.json')).catch(() => null),
    readFile(join(srcDir, 'package-lock.json')).catch(() => null),
  ]);
  if (cLock && sLock) return lockfilesMatch(cLock, sLock);
  const [cPkg, sPkg] = await Promise.all([
    readFile(join(checkoutDir, 'package.json')).catch(() => null),
    readFile(join(srcDir, 'package.json')).catch(() => null),
  ]);
  return cPkg !== null && sPkg !== null && packageManifestsMatch(cPkg, sPkg);
}

/** 浅扫检出内 package 根（含根 ''；跳过 node_modules 与隐藏目录，限深 SCAN_MAX_DEPTH）。 */
async function findPackageRoots(checkoutPath: string): Promise<string[]> {
  const roots: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    const names = await readdir(dir).catch(() => [] as string[]);
    if (names.includes('package.json')) roots.push(relative(checkoutPath, dir).split(sep).join('/'));
    if (depth >= SCAN_MAX_DEPTH) return;
    for (const name of names) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const p = join(dir, name);
      const st = await lstat(p).catch(() => null);
      if (st?.isDirectory()) await walk(p, depth + 1);
    }
  };
  await walk(checkoutPath, 0);
  return roots.sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
}
