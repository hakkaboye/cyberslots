/**
 * inlineUpload（B-18）—— `upload_file` 内联 base64 暂存叶子模块。
 *
 * 职责单一：把小体量（<= 5 MiB）内联文件内容校验后，以无符号链接、互斥创建、
 * 0600 权限原子落盘到 `<payloadDirOf(sessionId)>/uploads/<randomHex>/<safeName>`，
 * 返回 `realpath` 后的绝对路径供 `DOM.setFileInputFiles` / Playwright `setInputFiles` 使用。
 * 零 electron（仅通过 `payloadSpill` 共享 payload 目录规则）/ 零 playwright。
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { L } from "../i18n";
import { log } from "../log/logger";
import { isPathWithin } from "../util/pathFlavor";
import {
  ensureSafePayloadDir,
  PAYLOAD_KEEP_PER_SESSION,
  payloadDirOf,
} from "./payloadSpill";

import {
  decodeInlineUploadBase64,
  INLINE_UPLOAD_MAX_BYTES,
  prevalidateInlineUpload,
  validateInlineFileName,
} from "./inlineUploadArgs";
export {
  decodeInlineUploadBase64,
  INLINE_UPLOAD_MAX_BYTES,
  prevalidateInlineUpload,
  validateInlineFileName,
};

/** 暂存文件最长保留窗口（30 分钟）；到期后由 unref() 定时器自动清理（并在下次暂存修剪兜底）。 */
export const INLINE_UPLOAD_TTL_MS = 30 * 60 * 1000;

const stagedTimers = new Map<string, { sessionId: string; timer: ReturnType<typeof setTimeout> }>();

function cancelStagedTimer(dirPath: string | undefined): void {
  if (!dirPath) return;
  const entry = stagedTimers.get(dirPath);
  if (entry) {
    clearTimeout(entry.timer);
    stagedTimers.delete(dirPath);
  }
}

function scheduleUploadTtlCleanup(sessionId: string, stagingDir: string): void {
  cancelStagedTimer(stagingDir);
  const timer = setTimeout(() => {
    stagedTimers.delete(stagingDir);
    cleanupStagedUpload(sessionId, stagingDir);
  }, INLINE_UPLOAD_TTL_MS);
  (timer as { unref?: () => void }).unref?.();
  stagedTimers.set(stagingDir, { sessionId, timer });
}

/** 停止服务或测试收尾时取消所有未触发的暂存清理定时器。 */
export function clearAllInlineUploadTimers(): void {
  for (const entry of stagedTimers.values()) {
    clearTimeout(entry.timer);
  }
  stagedTimers.clear();
}

function ensureSafeChildDir(parentReal: string, name: string): string {
  const dir = resolve(parentReal, name);
  if (!isPathWithin(dir, parentReal)) {
    throw new Error(L("上传暂存目录越界", "Inline upload staging directory escaped root"));
  }
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(L("上传暂存目录存在符号链接或非目录", "Inline upload directory is a symlink or non-directory"));
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    mkdirSync(dir, { mode: 0o700 });
    const created = lstatSync(dir);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw new Error(L("上传暂存目录存在符号链接或非目录", "Inline upload directory is a symlink or non-directory"));
    }
  }
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* Windows 等不支持 POSIX mode 的平台静默跳过 */
  }
  const realDir = realpathSync(dir);
  if (!isPathWithin(realDir, parentReal)) {
    throw new Error(L("上传暂存目录越界", "Inline upload staging directory escaped root"));
  }
  return realDir;
}

function pruneStagedUploadDirs(uploadsRootReal: string): void {
  try {
    const now = Date.now();
    const entries: Array<{ name: string; mtime: number }> = [];
    for (const name of readdirSync(uploadsRootReal)) {
      const full = join(uploadsRootReal, name);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        if (now - st.mtimeMs > INLINE_UPLOAD_TTL_MS) {
          cancelStagedTimer(full);
          rmSync(full, { recursive: true, force: true });
          continue;
        }
        entries.push({ name, mtime: st.mtimeMs });
      } catch {
        /* ignore vanished */
      }
    }
    entries.sort((a, b) => b.mtime - a.mtime);
    for (const old of entries.slice(PAYLOAD_KEEP_PER_SESSION)) {
      const target = join(uploadsRootReal, old.name);
      cancelStagedTimer(target);
      rmSync(target, { recursive: true, force: true });
    }
  } catch {
    /* best-effort 清理 */
  }
}

/** 安全删除单次内联上传暂存子目录（严格限定在 `<payloadDirOf(sessionId)>/uploads/` 内）。 */
export function cleanupStagedUpload(sessionId: string, stagingDir: string | undefined): void {
  if (!sessionId || !stagingDir) return;
  cancelStagedTimer(stagingDir);
  try {
    const baseReal = realpathSync(payloadDirOf(sessionId));
    const uploadsRoot = resolve(baseReal, "uploads");
    const uploadsSt = lstatSync(uploadsRoot);
    if (uploadsSt.isSymbolicLink() || !uploadsSt.isDirectory()) return;
    const uploadsRootReal = realpathSync(uploadsRoot);
    const targetSt = lstatSync(stagingDir);
    if (targetSt.isSymbolicLink()) return;
    const targetReal = realpathSync(stagingDir);
    cancelStagedTimer(targetReal);
    if (targetReal === uploadsRootReal || !isPathWithin(targetReal, uploadsRootReal)) return;
    rmSync(targetReal, { recursive: true, force: true });
  } catch {
    /* ENOENT 或路径已不存在时静默忽略 */
  }
}

/** 会话结束 / reset / clear 时清理整桶内联上传暂存目录 `<payloadDirOf(sessionId)>/uploads`。 */
export function cleanupSessionUploads(sessionId: string): void {
  if (!sessionId) return;
  for (const [dir, entry] of stagedTimers) {
    if (entry.sessionId === sessionId) {
      clearTimeout(entry.timer);
      stagedTimers.delete(dir);
    }
  }
  try {
    const baseReal = realpathSync(payloadDirOf(sessionId));
    const uploadsRoot = resolve(baseReal, "uploads");
    const st = lstatSync(uploadsRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    const uploadsRootReal = realpathSync(uploadsRoot);
    if (uploadsRootReal === baseReal || !isPathWithin(uploadsRootReal, baseReal)) return;
    rmSync(uploadsRootReal, { recursive: true, force: true });
  } catch {
    /* ENOENT 或未创建时静默忽略 */
  }
}

/**
 * 将 base64 内联上传文件安全暂存至 `<payloadDirOf(sessionId)>/uploads/<randomHex>/<safeName>`。
 * 只记 bytes 与文件路径摘要，文件内容绝不入日志。
 */
export function stageInlineUpload(
  sessionId: string,
  contentBase64: string,
  fileName: string,
): { ok: true; realPath: string; stagingDir: string; bytes: number } | { ok: false; error: string } {
  const nameVerdict = validateInlineFileName(fileName);
  if (!nameVerdict.ok) return nameVerdict;
  const dataVerdict = decodeInlineUploadBase64(contentBase64);
  if (!dataVerdict.ok) return dataVerdict;

  let subReal: string | undefined;
  try {
    const baseReal = ensureSafePayloadDir(payloadDirOf(sessionId));
    const uploadsRootReal = ensureSafeChildDir(baseReal, "uploads");
    subReal = ensureSafeChildDir(uploadsRootReal, randomBytes(16).toString("hex"));
    const target = resolve(subReal, nameVerdict.safeName);
    if (!isPathWithin(target, subReal)) {
      rmSync(subReal, { recursive: true, force: true });
      return {
        ok: false,
        error: L("上传暂存文件名越界，拒绝写入", "Inline upload target escaped staging directory"),
      };
    }
    const flags =
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      (constants.O_NOFOLLOW ?? 0);
    let fd: number | undefined;
    try {
      fd = openSync(target, flags, 0o600);
      try {
        fchmodSync(fd, 0o600);
      } catch {
        /* best-effort */
      }
      writeFileSync(fd, dataVerdict.buffer);
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
    const realPath = realpathSync(target);
    if (!isPathWithin(realPath, subReal)) {
      rmSync(subReal, { recursive: true, force: true });
      return {
        ok: false,
        error: L("上传暂存文件真实路径越界，拒绝使用", "Inline upload real path escaped staging directory"),
      };
    }
    pruneStagedUploadDirs(uploadsRootReal);
    scheduleUploadTtlCleanup(sessionId, subReal);
    log.info("browser", "inline upload staged", {
      sessionId,
      bytes: dataVerdict.buffer.byteLength,
      file: realPath,
    });
    return { ok: true, realPath, stagingDir: subReal, bytes: dataVerdict.buffer.byteLength };
  } catch (err) {
    if (subReal) {
      try {
        rmSync(subReal, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    const msg = err instanceof Error ? err.message : String(err);
    log.warn("browser", "inline upload staging failed", {
      sessionId,
      bytes: dataVerdict.buffer.byteLength,
      error: msg,
    });
    return {
      ok: false,
      error: L(`内联上传暂存失败：${msg}`, `Inline upload staging failed: ${msg}`),
    };
  }
}
