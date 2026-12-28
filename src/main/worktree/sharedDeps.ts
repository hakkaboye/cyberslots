/**
 * 共享依赖软链（隔离检出开箱可验证）：
 * worktree 检出创建/重建后，把检出内各 package 根的 node_modules 软链到源检出
 * 对应目录 —— 闸口 = 源仓 package-lock.json 依赖语义满足检出所需（快路径逐字节
 * 相等；差异时忽略根包自身 version / license / funding 元字段，且允许源仓仅做
 * 增量加包 `source ⊇ checkout`——检出所需全部条目版本/完整性严格一致、无源仓
 * 嵌套 node_modules 遮蔽；任一侧缺 lockfile 则退比 package.json 依赖字段；解析
 * 失败 fail-closed 判漂移）；不一致（检出新增/改版依赖或源仓删改既有依赖）、
 * 目标已存在、源仓无依赖一律跳过不阻断。会话借此免 npm install 直接跑 typecheck / vitest。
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

/**
 * 只读快速判定：某条 porcelain 相对路径是否可能是本程序自建的共享依赖软链（无需全树 findPackageRoots 扫描）。
 * 严格对齐全部 4 条语义约束：
 *  1. 叶子名为 `node_modules` 且父目录层级深度 `<= SCAN_MAX_DEPTH`；
 *  2. 任一祖先目录段不以 `.` 开头且不为 `node_modules`；
 *  3. 父目录路径（含自身与祖先）均非软链，且父目录存在 `package.json`；
 *  4. 叶子自身经 `lstat` 确为 symlink / junction。
 */
export async function isSharedDepLinkCandidate(checkoutTop: string, relPosix: string): Promise<boolean> {
  const clean = relPosix.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!clean) return false;
  const parts = clean.split('/').filter(Boolean);
  if (parts.length === 0 || parts[parts.length - 1] !== 'node_modules') return false;
  const parentParts = parts.slice(0, -1);
  if (parentParts.length > SCAN_MAX_DEPTH) return false;
  for (const seg of parentParts) {
    if (seg === 'node_modules' || seg.startsWith('.')) return false;
  }
  let cur = checkoutTop;
  for (const seg of parentParts) {
    cur = join(cur, seg);
    const pst = await lstat(cur).catch(() => null);
    if (!pst || pst.isSymbolicLink() || !pst.isDirectory()) return false;
  }
  const pkgSt = await lstat(join(cur, 'package.json')).catch(() => null);
  if (!pkgSt || pkgSt.isDirectory()) return false;
  const leafSt = await lstat(join(cur, 'node_modules')).catch(() => null);
  return Boolean(leafSt?.isSymbolicLink());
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

/** 允许「源仓 ⊇ 检出」单向增包的依赖声明表（源仓纯新增依赖不破坏检出所需集合）。 */
const ADDITIVE_DEP_MAP_KEYS = new Set([
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
]);

/** 依赖条目中允许从 dev 提升为非 dev 的记账标志（源仓删去 dev/devOptional 只表示已提升为生产依赖，磁盘内容不变）。 */
const PROMOTABLE_DEV_FLAGS = new Set(['dev', 'devOptional']);

/** 缺 lockfile 退比 package.json 时须严格一致的解析/环境字段（变动会影响传递依赖解析或平台匹配）。 */
const PKG_EXACT_KEYS = [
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

/** 校验源仓依赖声明表是否为检出的超集（检出声明的每一项在源仓均存在且完全一致）。 */
function depMapSatisfied(cVal: unknown, sVal: unknown): boolean {
  if (cVal === undefined) return sVal === undefined || isPlainObject(sVal);
  if (!isPlainObject(cVal) || !isPlainObject(sVal)) return false;
  for (const [dep, spec] of Object.entries(cVal)) {
    if (!Object.hasOwn(sVal, dep) || !deepEqualJson(spec, sVal[dep])) return false;
  }
  return true;
}

/** 校验 `packages[""]` 根包条目：忽略纯描述性元字段、允许依赖声明表源仓增量超集、其余字段严格一致。 */
function rootEntrySatisfied(cRoot: Record<string, unknown>, sRoot: Record<string, unknown>): boolean {
  for (const k of Object.keys(cRoot)) {
    if (LOCK_ROOT_IGNORED_KEYS.has(k)) continue;
    if (ADDITIVE_DEP_MAP_KEYS.has(k)) {
      if (!depMapSatisfied(cRoot[k], sRoot[k])) return false;
      continue;
    }
    if (!Object.hasOwn(sRoot, k) || !deepEqualJson(cRoot[k], sRoot[k])) return false;
  }
  for (const k of Object.keys(sRoot)) {
    if (LOCK_ROOT_IGNORED_KEYS.has(k)) continue;
    if (ADDITIVE_DEP_MAP_KEYS.has(k)) {
      if (!Object.hasOwn(cRoot, k) && !depMapSatisfied(undefined, sRoot[k])) return false;
      continue;
    }
    if (!Object.hasOwn(cRoot, k)) return false;
  }
  return true;
}

/** 校验单个非根 package 条目：版本/完整性/依赖全部严格一致，仅允许 dev/devOptional 向生产依赖单向提升。 */
function pkgEntrySatisfied(cEntry: unknown, sEntry: unknown): boolean {
  if (!isPlainObject(cEntry) || !isPlainObject(sEntry)) return deepEqualJson(cEntry, sEntry);
  for (const k of Object.keys(cEntry)) {
    if (PROMOTABLE_DEV_FLAGS.has(k) && cEntry[k] === true && (!Object.hasOwn(sEntry, k) || sEntry[k] === false)) {
      continue;
    }
    if (!Object.hasOwn(sEntry, k) || !deepEqualJson(cEntry[k], sEntry[k])) return false;
  }
  for (const k of Object.keys(sEntry)) {
    if (!Object.hasOwn(cEntry, k)) return false;
  }
  return true;
}

/** 防遮蔽守卫：源仓新增的额外条目必须位于 `node_modules/` 下，且不得在检出已使用的任意包下注入新的嵌套 `node_modules`。 */
function shadowsCheckoutPackage(extraKey: string, cPkgs: Record<string, unknown>): boolean {
  if (!extraKey.startsWith('node_modules/')) return true;
  const marker = '/node_modules/';
  let idx = extraKey.indexOf(marker);
  while (idx !== -1) {
    const ancestor = extraKey.slice(0, idx);
    if (Object.hasOwn(cPkgs, ancestor)) return true;
    idx = extraKey.indexOf(marker, idx + marker.length);
  }
  return false;
}

function packagesSatisfied(cPkgs: Record<string, unknown>, sPkgs: Record<string, unknown>): boolean {
  if (Object.hasOwn(cPkgs, '') !== Object.hasOwn(sPkgs, '')) return false;
  if (Object.hasOwn(cPkgs, '')) {
    const cRoot = cPkgs[''];
    const sRoot = sPkgs[''];
    if (!isPlainObject(cRoot) || !isPlainObject(sRoot) || !rootEntrySatisfied(cRoot, sRoot)) return false;
  }
  for (const [k, cEntry] of Object.entries(cPkgs)) {
    if (k === '') continue;
    if (!Object.hasOwn(sPkgs, k) || !pkgEntrySatisfied(cEntry, sPkgs[k])) return false;
  }
  for (const k of Object.keys(sPkgs)) {
    if (k === '' || Object.hasOwn(cPkgs, k)) continue;
    if (shadowsCheckoutPackage(k, cPkgs)) return false;
  }
  return true;
}

/** 校验 lockfile v1/v2 顶层 `dependencies` 树（允许源仓新增顶层包，禁止修改/删除检出已有包或向其注入嵌套 dependencies）。 */
function legacyDepsSatisfied(cDeps: Record<string, unknown>, sDeps: Record<string, unknown>): boolean {
  for (const [name, cNode] of Object.entries(cDeps)) {
    if (!Object.hasOwn(sDeps, name)) return false;
    const sNode = sDeps[name];
    if (!isPlainObject(cNode) || !isPlainObject(sNode)) {
      if (!deepEqualJson(cNode, sNode)) return false;
      continue;
    }
    for (const k of Object.keys(cNode)) {
      if (PROMOTABLE_DEV_FLAGS.has(k) && cNode[k] === true && (!Object.hasOwn(sNode, k) || sNode[k] === false)) {
        continue;
      }
      if (k === 'dependencies') {
        if (!isPlainObject(cNode.dependencies) || !isPlainObject(sNode.dependencies)) return false;
        if (!legacyDepsSatisfied(cNode.dependencies, sNode.dependencies)) return false;
        continue;
      }
      if (!Object.hasOwn(sNode, k) || !deepEqualJson(cNode[k], sNode[k])) return false;
    }
    for (const k of Object.keys(sNode)) {
      if (!Object.hasOwn(cNode, k)) return false;
    }
  }
  return true;
}

/** 校验源仓 `package-lock.json`（`sLock`）是否满足隔离检出（`cLock`）所需依赖：
 *  快路径逐字节一致；差异时忽略根包自身元字段，允许源仓仅增量新增独立依赖包
 *  （检出所需全部包严格一致且不被源仓嵌套 `node_modules` 遮蔽）；损坏 JSON 一律 fail-closed 返回 false。 */
export function lockfilesMatch(cLock: Buffer, sLock: Buffer): boolean {
  if (cLock.equals(sLock)) return true;
  const cObj = parseJsonObject(cLock);
  const sObj = parseJsonObject(sLock);
  if (!cObj || !sObj) return false;
  for (const k of Object.keys(cObj)) {
    if (k === 'version') continue;
    if (k === 'packages') {
      if (!isPlainObject(cObj.packages) || !isPlainObject(sObj.packages)) return false;
      if (!packagesSatisfied(cObj.packages, sObj.packages)) return false;
      continue;
    }
    if (k === 'dependencies') {
      if (!isPlainObject(cObj.dependencies) || !isPlainObject(sObj.dependencies)) return false;
      if (!legacyDepsSatisfied(cObj.dependencies, sObj.dependencies)) return false;
      continue;
    }
    if (!Object.hasOwn(sObj, k) || !deepEqualJson(cObj[k], sObj[k])) return false;
  }
  for (const k of Object.keys(sObj)) {
    if (k === 'version') continue;
    if (k === 'dependencies' && !Object.hasOwn(cObj, 'dependencies')) {
      if (!isPlainObject(sObj.dependencies)) return false;
      continue;
    }
    if (!Object.hasOwn(cObj, k)) return false;
  }
  return true;
}

/** 缺 lockfile 时校验源仓 `package.json`（`sPkg`）是否满足隔离检出（`cPkg`）依赖声明：
 *  依赖表允许源仓增量超集，解析/环境字段（overrides/workspaces/engines 等）严格一致；损坏 JSON 一律 fail-closed 返回 false。 */
export function packageManifestsMatch(cPkg: Buffer, sPkg: Buffer): boolean {
  if (cPkg.equals(sPkg)) return true;
  const cObj = parseJsonObject(cPkg);
  const sObj = parseJsonObject(sPkg);
  if (!cObj || !sObj) return false;
  for (const k of ADDITIVE_DEP_MAP_KEYS) {
    if (!depMapSatisfied(cObj[k], sObj[k])) return false;
  }
  for (const k of PKG_EXACT_KEYS) {
    if (Object.hasOwn(cObj, k) !== Object.hasOwn(sObj, k)) return false;
    if (Object.hasOwn(cObj, k) && !deepEqualJson(cObj[k], sObj[k])) return false;
  }
  return true;
}

/** 依赖闸口：源仓 package-lock.json 依赖语义满足检出才共享；任一侧缺 lockfile 退比 package.json 依赖字段。 */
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
