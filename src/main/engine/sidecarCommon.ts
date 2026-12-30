/**
 * sidecarCommon — 会话侧车存储共享常量、路径/引用安全校验与 JSON 读写真源（契约 202）。
 *
 * 由 `transcriptSidecar.ts` 与 `messageBodySidecar.ts` 共同消费，消除跨文件重复定义与循环依赖。
 */

import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { ToolCallContent } from '@shared/types';

import { log } from '../log/logger';

/** 桌面 IPC 投影哨兵：主进程尚未完成后台侧车外置时，IPC 先剥离大字段并标此哨兵；绝不写入磁盘快照。 */
export const INLINE_DEFERRED_SIDECAR_REF = '__inline__';

/** 触发终态工具大字段（diff/text/patch/input/taskPrompt）与用户大 selections 外置的体量下限（8 KiB）。 */
export const OFFLOAD_TOOL_BLOB_MIN_BYTES = 8 * 1024;

export const SIDECAR_REF_RE = /^[0-9a-f]{32}\.json$/;

/** 校验 sessionId 单段文件名安全性，防路径穿越（`/` `\` `..` `\0`）。 */
export function isSafeSessionId(sessionId: unknown): sessionId is string {
  return (
    typeof sessionId === 'string' &&
    sessionId.length > 0 &&
    sessionId !== '.' &&
    !sessionId.includes('/') &&
    !sessionId.includes('\\') &&
    !sessionId.includes('..') &&
    !sessionId.includes('\0')
  );
}

/** 校验侧车引用文件名（32 位小写十六进制 + `.json`，天然防路径穿越与 Windows 非法字符）。 */
export function isSafeSidecarRef(ref: unknown): ref is string {
  return typeof ref === 'string' && SIDECAR_REF_RE.test(ref);
}

/** 会话级侧车目录（与 `<sessionId>.json` 平级，不以 `.json` 结尾，不干扰 pathRebase/搜索扫描）。 */
export function transcriptSidecarDir(messagesDir: string, sessionId: string): string {
  if (!isSafeSessionId(sessionId)) {
    throw new Error(`Invalid sessionId for transcript sidecar: ${String(sessionId)}`);
  }
  const dir = join(messagesDir, `${sessionId}.transcripts`);
  if (dirname(resolve(dir)) !== resolve(messagesDir)) {
    throw new Error(`Unsafe transcript sidecar directory for sessionId: ${sessionId}`);
  }
  return dir;
}

export function asValidToolDiff(raw: unknown): ToolCallContent['diff'] | undefined {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as { path?: unknown }).path === 'string') {
    return raw as ToolCallContent['diff'];
  }
  return undefined;
}

export interface FileStatStamp {
  mtimeMs: number;
  size: number;
  ino?: string;
}

/** 统一磁盘内容戳：保持 `statSync(f)` 签名不变，原子 rename 后仍可凭 `ino` 区分同毫秒同字节重写。 */
export function formatFileStamp(s: FileStatStamp): string {
  const base = `m${Math.floor(s.mtimeMs)}:${s.size}`;
  return s.ino !== undefined ? `${base}:i${s.ino}` : base;
}

export async function readSidecarJsonAsync(
  messagesDir: string,
  sessionId: string,
  ref: string,
  label: string = 'sidecar read failed',
): Promise<unknown> {
  if (!isSafeSessionId(sessionId) || !isSafeSidecarRef(ref)) return undefined;
  const file = join(transcriptSidecarDir(messagesDir, sessionId), ref);
  try {
    const raw = await readFile(file, 'utf8');
    return JSON.parse(raw) as unknown;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('messageStore', label, { sessionId, ref }, err);
    }
    return undefined;
  }
}
