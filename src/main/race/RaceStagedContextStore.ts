/**
 * RaceStagedContextStore — 分阶段赛马 sidecar 不可变发令载荷存储。
 *
 * 目录布局：
 *   - `<root>/<raceId>.json`：轻量元数据 + `stagedContextBlock` + `launchSupplement` + `attachmentManifest`
 *   - `<root>/<raceId>-att/<attFile>`：拷贝冻结后的全部继承与直传附件文件（仅存相对文件名，数据目录迁移零 pathRebase）
 *
 * 缓存一致性：
 *   - 组合根创建唯一单例，同时注入 `RaceManager` 与 `RaceControlAppService`；
 *   - `save` / `cloneBundle` / `delete` / `retain` 同步失效或更新对应 `raceId` 的 LRU 条目。
 */

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, extname, join, resolve } from 'node:path';
import type { RaceAttachmentManifestItem } from '@shared/race';
import { writeJsonAtomicSync } from '../util/atomicFile';
import { log } from '../log/logger';

const SCOPE = 'race.stagedStore';
const SAFE_ID_RE = /^[\w-]+$/;
const SAFE_ATT_FILE_RE = /^[A-Za-z0-9._-]+$/;
const STAGED_CACHE_MAX = 8;

export interface RaceStagedBundle {
  version: 1;
  raceId: string;
  stagedContextBlock?: string;
  stagedContextHash?: string;
  stagedTurnCount?: number;
  launchSupplement?: string;
  launchSupplementHash?: string;
  attachmentManifest?: RaceAttachmentManifestItem[];
  createdAt: number;
}

export function isSafeStagedId(id: string | undefined): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 160 && SAFE_ID_RE.test(id);
}

export function isSafeAttFileName(name: string | undefined): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 200 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    SAFE_ATT_FILE_RE.test(name)
  );
}

function sanitizeExtension(filePath: string): string {
  const ext = extname(filePath).toLowerCase().replace(/[^a-z0-9.]/g, '');
  return ext.length <= 16 ? ext : '';
}

function isWithinRealRoot(realRoot: string, realTarget: string): boolean {
  const normRoot = realRoot.replace(/[\\/]+$/, '');
  return realTarget.startsWith(`${normRoot}/`) || realTarget.startsWith(`${normRoot}\\`);
}

function assertNotSymlinkFileWithin(realRootDir: string, filePath: string): void {
  const lst = lstatSync(filePath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error('invalid_params: race_attachment_unsafe_path');
  }
  const realFile = realpathSync(filePath);
  if (!isWithinRealRoot(realRootDir, realFile)) {
    throw new Error('invalid_params: race_attachment_unsafe_path');
  }
}

function computeFileSha256Sync(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export class RaceStagedContextStore {
  private readonly cache = new Map<string, RaceStagedBundle>();

  constructor(private readonly dir: string) {}

  private ensureSafeDir(dirPath: string): { realDir: string; created: boolean } {
    const created = !existsSync(dirPath);
    if (created) {
      mkdirSync(dirPath, { recursive: true });
    }
    const lst = lstatSync(dirPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error('invalid_params: race_attachment_unsafe_path');
    }
    return { realDir: realpathSync(dirPath), created };
  }

  private assertExistingSafeDir(dirPath: string, realRootDir?: string): string {
    const lst = lstatSync(dirPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error('invalid_params: race_attachment_unsafe_path');
    }
    const realDir = realpathSync(dirPath);
    if (realRootDir && !isWithinRealRoot(realRootDir, realDir)) {
      throw new Error('invalid_params: race_attachment_unsafe_path');
    }
    return realDir;
  }

  private jsonPath(raceId: string): string {
    return join(this.dir, `${raceId}.json`);
  }

  attDir(raceId: string): string {
    return join(this.dir, `${raceId}-att`);
  }

  /** 安全解析相对附件文件名对应的磁盘绝对路径（仅词法校验，供写前/测试路径构造使用）。 */
  resolveAttachmentPath(raceId: string, attFile: string): string | null {
    if (!isSafeStagedId(raceId) || !isSafeAttFileName(attFile)) return null;
    const base = resolve(this.attDir(raceId));
    const target = resolve(base, attFile);
    if (!target.startsWith(`${base}/`) && !target.startsWith(`${base}\\`)) return null;
    return target;
  }

  /** 投递期安全解析冻结附件路径：强制校验根目录、附件目录与文件均非符号链接且 `realpath` 严格受限。 */
  resolveSafeAttachmentPath(raceId: string, attFile: string): string | null {
    const candidate = this.resolveAttachmentPath(raceId, attFile);
    if (!candidate || !existsSync(this.dir) || !existsSync(this.attDir(raceId)) || !existsSync(candidate)) {
      return null;
    }
    const realRoot = this.assertExistingSafeDir(this.dir);
    const realAttDir = this.assertExistingSafeDir(this.attDir(raceId), realRoot);
    assertNotSymlinkFileWithin(realAttDir, candidate);
    return candidate;
  }

  private setCache(bundle: RaceStagedBundle): void {
    this.cache.delete(bundle.raceId);
    if (this.cache.size >= STAGED_CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(bundle.raceId, bundle);
  }

  invalidate(raceId: string): void {
    this.cache.delete(raceId);
  }

  /** 将源文件拷贝冻结至 `<root>/<raceId>-att/<attFile>`，返回安全相对文件名。
   *  写入前对 store 根目录、附件目录及目标路径执行 `lstat` + `realpath` 非符号链接校验；
   *  注：与操作系统 `copyFileSync` 之间仍存在本机用户可写目录的极短 TOCTOU 边界。 */
  freezeAttachmentFile(raceId: string, sourceAbsPath: string, seqIndex: number, sha256: string): string {
    if (!isSafeStagedId(raceId)) throw new Error('invalid_params: raceId');
    const rootInfo = this.ensureSafeDir(this.dir);
    const dir = this.attDir(raceId);
    const attInfo = this.ensureSafeDir(dir);
    if (!isWithinRealRoot(rootInfo.realDir, attInfo.realDir)) {
      if (attInfo.created) rmSync(dir, { recursive: true, force: true });
      throw new Error('invalid_params: race_attachment_unsafe_path');
    }
    const ext = sanitizeExtension(sourceAbsPath);
    const stem = basename(sourceAbsPath, extname(sourceAbsPath))
      .replace(/[^A-Za-z0-9_-]/g, '_')
      .slice(0, 24) || 'att';
    const attFile = `${String(seqIndex).padStart(2, '0')}_${sha256.slice(0, 12)}_${stem}${ext}`;
    if (!isSafeAttFileName(attFile)) throw new Error('invalid_params: attFile');
    const dest = join(dir, attFile);
    try {
      if (existsSync(dest)) assertNotSymlinkFileWithin(attInfo.realDir, dest);
      // 拷贝前紧邻复核目标目录未被替换成符号链接
      this.assertExistingSafeDir(dir, rootInfo.realDir);
      copyFileSync(sourceAbsPath, dest);
      assertNotSymlinkFileWithin(attInfo.realDir, dest);
      return attFile;
    } catch (err) {
      if (attInfo.created) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // best-effort rollback
        }
      }
      throw err;
    }
  }

  save(bundle: RaceStagedBundle): void {
    if (!isSafeStagedId(bundle.raceId)) throw new Error('invalid_params: raceId');
    const rootInfo = this.ensureSafeDir(this.dir);
    const jsonFile = this.jsonPath(bundle.raceId);
    if (existsSync(jsonFile)) assertNotSymlinkFileWithin(rootInfo.realDir, jsonFile);
    writeJsonAtomicSync(jsonFile, bundle);
    this.setCache(bundle);
  }

  readStagedBundle(raceId: string): RaceStagedBundle | undefined {
    if (!isSafeStagedId(raceId)) return undefined;
    const hit = this.cache.get(raceId);
    if (hit) {
      this.cache.delete(raceId);
      this.cache.set(raceId, hit);
      return hit;
    }
    const file = this.jsonPath(raceId);
    if (!existsSync(file)) return undefined;
    try {
      const realRoot = this.assertExistingSafeDir(this.dir);
      assertNotSymlinkFileWithin(realRoot, file);
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<RaceStagedBundle>;
      if (!parsed || parsed.version !== 1 || parsed.raceId !== raceId) return undefined;
      const bundle: RaceStagedBundle = {
        version: 1,
        raceId,
        ...(typeof parsed.stagedContextBlock === 'string' ? { stagedContextBlock: parsed.stagedContextBlock } : {}),
        ...(typeof parsed.stagedContextHash === 'string' ? { stagedContextHash: parsed.stagedContextHash } : {}),
        ...(typeof parsed.stagedTurnCount === 'number' ? { stagedTurnCount: parsed.stagedTurnCount } : {}),
        ...(typeof parsed.launchSupplement === 'string' ? { launchSupplement: parsed.launchSupplement } : {}),
        ...(typeof parsed.launchSupplementHash === 'string' ? { launchSupplementHash: parsed.launchSupplementHash } : {}),
        ...(Array.isArray(parsed.attachmentManifest) ? { attachmentManifest: parsed.attachmentManifest } : {}),
        createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : Date.now(),
      };
      this.setCache(bundle);
      return bundle;
    } catch (err) {
      log.warn(SCOPE, 'failed to read staged bundle', { raceId }, err instanceof Error ? err : undefined);
      return undefined;
    }
  }

  /** 深拷贝原 bundle（JSON + 附件目录）到 `newRaceId`，避免跨场次共享引用被清扫误删。
   *  任一源附件缺失、为符号链接逃逸或 SHA 不匹配时立即回滚 `newRaceId` 并抛错（绝不静默丢件或错号）。 */
  cloneBundle(fromBundleRef: string, newRaceId: string): RaceStagedBundle | undefined {
    if (!isSafeStagedId(fromBundleRef) || !isSafeStagedId(newRaceId)) return undefined;
    const src = this.readStagedBundle(fromBundleRef);
    if (!src) return undefined;
    const copiedManifest: RaceAttachmentManifestItem[] = [];
    let dstCreated = false;
    try {
      if (src.attachmentManifest?.length) {
        const rootInfo = this.ensureSafeDir(this.dir);
        const srcAttDir = this.attDir(fromBundleRef);
        if (!existsSync(srcAttDir)) {
          throw new Error('invalid_params: race_attachment_missing');
        }
        const realSrcAttDir = this.assertExistingSafeDir(srcAttDir, rootInfo.realDir);
        const dstAttDir = this.attDir(newRaceId);
        const dstInfo = this.ensureSafeDir(dstAttDir);
        dstCreated = dstInfo.created;
        if (!isWithinRealRoot(rootInfo.realDir, dstInfo.realDir)) {
          throw new Error('invalid_params: race_attachment_unsafe_path');
        }
        for (const item of src.attachmentManifest) {
          const srcFile = this.resolveAttachmentPath(fromBundleRef, item.attFile);
          const dstFile = this.resolveAttachmentPath(newRaceId, item.attFile);
          if (!srcFile || !dstFile || !existsSync(srcFile)) {
            throw new Error('invalid_params: race_attachment_missing');
          }
          assertNotSymlinkFileWithin(realSrcAttDir, srcFile);
          if (existsSync(dstFile)) assertNotSymlinkFileWithin(dstInfo.realDir, dstFile);
          if (item.sha256 && computeFileSha256Sync(srcFile) !== item.sha256) {
            throw new Error('invalid_params: race_attachment_missing');
          }
          // 拷贝前紧邻复核源/目标目录未被替换为符号链接
          this.assertExistingSafeDir(srcAttDir, rootInfo.realDir);
          this.assertExistingSafeDir(dstAttDir, rootInfo.realDir);
          copyFileSync(srcFile, dstFile);
          assertNotSymlinkFileWithin(dstInfo.realDir, dstFile);
          copiedManifest.push({ ...item });
        }
      }
      const cloned: RaceStagedBundle = {
        ...src,
        version: 1,
        raceId: newRaceId,
        ...(copiedManifest.length ? { attachmentManifest: copiedManifest } : { attachmentManifest: undefined }),
        createdAt: Date.now(),
      };
      if (!cloned.attachmentManifest) delete cloned.attachmentManifest;
      this.cache.delete(newRaceId);
      this.save(cloned);
      return cloned;
    } catch (err) {
      if (dstCreated || copiedManifest.length > 0) {
        this.delete(newRaceId);
      }
      throw err;
    }
  }

  /** 删除指定 `raceId` 的 bundle JSON、残留 tmp 与附件目录，并同步驱逐 LRU 缓存（单项故障隔离 + 根目录非符号链接守卫）。 */
  delete(raceId: string): void {
    this.cache.delete(raceId);
    if (!isSafeStagedId(raceId) || !existsSync(this.dir)) return;
    try {
      this.assertExistingSafeDir(this.dir);
    } catch (err) {
      log.warn(SCOPE, 'aborted delete because staged root is unsafe', { raceId }, err instanceof Error ? err : undefined);
      return;
    }
    const targets = [this.jsonPath(raceId), this.attDir(raceId)];
    for (const target of targets) {
      try {
        if (existsSync(target) || (() => { try { lstatSync(target); return true; } catch { return false; } })()) {
          rmSync(target, { recursive: true, force: true });
        }
      } catch (err) {
        log.warn(SCOPE, 'failed to remove staged path during delete', { raceId, target }, err instanceof Error ? err : undefined);
      }
    }
    if (existsSync(this.dir)) {
      try {
        for (const entry of readdirSync(this.dir)) {
          if (!entry.startsWith(`${raceId}.json.tmp-`)) continue;
          try {
            rmSync(join(this.dir, entry), { force: true });
          } catch (err) {
            log.warn(SCOPE, 'failed to remove staged tmp during delete', { raceId, entry }, err instanceof Error ? err : undefined);
          }
        }
      } catch (err) {
        log.warn(SCOPE, 'failed to scan staged tmp during delete', { raceId }, err instanceof Error ? err : undefined);
      }
    }
  }

  /**
   * 保留集为 `activeRaceIds ∪ liveBundleRefs`；按 `raceId` 聚合后整组清扫过期/孤儿 `.json` 与 `-att` 目录，
   * 对 `.json.tmp-*` 独立按年龄清扫（含活跃 ID 的超龄残留 tmp），并同步驱逐已删除条目的 LRU 缓存。
   */
  retain(
    activeRaceIds: ReadonlySet<string>,
    liveBundleRefs: ReadonlySet<string>,
    opts?: { maxAgeMs?: number; now?: number },
  ): string[] {
    if (!existsSync(this.dir)) return [];
    try {
      this.assertExistingSafeDir(this.dir);
    } catch (err) {
      log.warn(SCOPE, 'aborted retain because staged root is unsafe', {}, err instanceof Error ? err : undefined);
      return [];
    }
    const maxAgeMs = opts?.maxAgeMs;
    const tmpKeepAgeMs = maxAgeMs ?? 3_600_000;
    const now = opts?.now ?? Date.now();
    const removed = new Set<string>();
    const keep = new Set<string>([...activeRaceIds, ...liveBundleRefs]);
    let entries: string[];
    try {
      entries = readdirSync(this.dir);
    } catch {
      return [];
    }
    const grouped = new Map<string, { paths: string[]; tmps: string[] }>();
    for (const entry of entries) {
      let id: string | null = null;
      let isTmp = false;
      if (entry.endsWith('.json')) {
        id = entry.slice(0, -'.json'.length);
      } else if (entry.includes('.json.tmp-')) {
        id = entry.slice(0, entry.indexOf('.json.tmp-'));
        isTmp = true;
      } else if (entry.endsWith('-att')) {
        id = entry.slice(0, -'-att'.length);
      }
      if (!id || !isSafeStagedId(id)) continue;
      let g = grouped.get(id);
      if (!g) {
        g = { paths: [], tmps: [] };
        grouped.set(id, g);
      }
      if (isTmp) g.tmps.push(join(this.dir, entry));
      else g.paths.push(join(this.dir, entry));
    }

    for (const [id, g] of grouped) {
      const kept = keep.has(id);
      // 独立清扫残留 tmp：非保留集按 maxAgeMs（或立即）清理；保留集仅清理超龄残留。
      for (const tmpPath of g.tmps) {
        const ageThreshold = kept ? tmpKeepAgeMs : maxAgeMs;
        if (ageThreshold !== undefined) {
          try {
            if (now - lstatSync(tmpPath).mtimeMs <= ageThreshold) continue;
          } catch {
            continue;
          }
        }
        try {
          rmSync(tmpPath, { force: true });
          if (!kept) removed.add(id);
        } catch (err) {
          log.warn(SCOPE, 'failed to remove stale staged tmp', { raceId: id, tmpPath }, err instanceof Error ? err : undefined);
        }
      }
      if (kept || g.paths.length === 0) continue;
      // 整组判定最新 mtime，避免 JSON 与 -att 半删残缺。
      if (maxAgeMs !== undefined) {
        let newestMtime = 0;
        let unreadable = false;
        for (const p of g.paths) {
          try {
            const m = lstatSync(p).mtimeMs;
            if (m > newestMtime) newestMtime = m;
          } catch {
            unreadable = true;
          }
        }
        if (unreadable || now - newestMtime <= maxAgeMs) continue;
      }
      let anyDeleted = false;
      for (const p of g.paths) {
        try {
          rmSync(p, { recursive: true, force: true });
          anyDeleted = true;
        } catch (err) {
          log.warn(SCOPE, 'failed to remove expired staged entry', { raceId: id, path: p }, err instanceof Error ? err : undefined);
        }
      }
      if (anyDeleted) {
        this.cache.delete(id);
        removed.add(id);
      }
    }
    return [...removed];
  }
}
