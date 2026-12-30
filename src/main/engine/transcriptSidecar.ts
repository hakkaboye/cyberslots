/**
 * transcriptSidecar — 终态大子代理转录（`content.progress.transcript`）的独立侧车存储与桌面按需投影。
 *
 * 背景（2026-12-07 Windows 实测诊断）：
 *  - 子代理过程流数据层零截断（契约 154 / 225），多任务卡累积可达 38–109 MB/会话（占磁盘 JSON 95–98%）；
 *  - 全部内联在 `<sessionId>.json` 内会导致主进程（160 MiB 堆预算）与渲染进程（24 MiB 闲置预算）
 *    双层缓存反复失效、同步全量读盘解析与淘汰期 600–800ms 同步 JSON.stringify 抖动。
 *
 * 设计红线：
 *  1. **零截断**：外置只转移存储介质与传输时机，完整转录条目逐字节落入
 *     `<messagesDir>/<sessionId>.transcripts/<sha256-32>.json`（内容寻址、不可变、原子写）。
 *  2. **崩溃安全写入序**：永远先原子写侧车文件，再原子写瘦身后的 `<sessionId>.json`；
 *     单卡写侧车失败时保留该卡内联，绝不丢数据。
 *  3. **仅作用于终态且超阈值的任务卡**：进行中子代理恒内联直播；小转录（< 16 KiB）留内联免碎文件。
 *  4. **按会话物理隔离**：fork / 切引擎 / 派生 worktree 复制历史时将引用的侧车复制到目标会话目录，
 *     删源会话绝不破坏子会话；删会话时递归清理 `<sessionId>.transcripts`。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { copyFile, access, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { PerfBudgetViolationError, perfStrictEnabled, samplePayloadBytes, type PayloadSizeSample } from '@shared/channelPerfPolicy';
import { perfLoggingEnabled } from '@shared/perfBudgets';
import { editChangeCounts } from '@shared/editChangeCounts';
import { cutTail, detachDisplayText } from '@shared/text';
import { isSidecarBlobRef, UNIFIED_MESSAGE_KNOWN_FIELDS } from '@shared/types';
import type { SidecarBlobRef, SubagentTranscriptEntry, ToolCallContent, UnifiedMessage } from '@shared/types';
import { isTerminalToolStatus } from '@shared/workflowSettle';

import { log } from '../log/logger';
import { renameWithRetry, writeFileAtomic } from '../util/atomicFile';

/** 触发侧车外置与桌面 IPC 延迟下发的转录估算体量下限（16 KiB）。
 *  小转录（几条短过程）留内联零额外文件开销；大转录（数十 KB ~ 数 MB）全部外置。 */
export const OFFLOAD_TRANSCRIPT_MIN_BYTES = 16 * 1024;
/** 触发终态 `content.diff` / `content.text` 外置的体量下限（8 KiB）。
 *  2026-12-28 实测：50.45 MiB 会话快照中 80.5%（40.63 MiB）集中在 ≥8 KiB 的终态 diff 与 text。 */
export const OFFLOAD_TOOL_BLOB_MIN_BYTES = 8 * 1024;
/** 终态任务卡 `progress.tail` 预览单行安全上限（字符）与保留条数上限（与 claudeWire.SUBAGENT_TAIL_MAX=40 对齐）。
 *  仅作用于进度预览窗 `tail`，绝不碰零截断的 `progress.transcript` 与 `content.text`（契约 154）。 */
export const MAX_TERMINAL_PROGRESS_TAIL_LINE_CHARS = 300;
export const MAX_TERMINAL_PROGRESS_TAIL_LINES = 40;
export const UNOFFLOADED_LARGE_FIELD_MIN_BYTES = 64 * 1024;

export interface ToolBlobPayload {
  readonly diff?: { readonly path: string; readonly oldText?: string; readonly newText?: string };
  readonly text?: string;
}
export const MESSAGE_FIELD_INSPECTION_MAX_DEPTH = 4;
export const MESSAGE_FIELD_INSPECTION_MAX_NODES = 128;

export interface LargeMessageFieldInspection extends PayloadSizeSample {
  readonly messageId: string;
  readonly fields: readonly string[];
}

export function inspectUnoffloadedLargeFields(
  messages: readonly UnifiedMessage[],
  minBytes = UNOFFLOADED_LARGE_FIELD_MIN_BYTES,
): LargeMessageFieldInspection[] {
  const findings: LargeMessageFieldInspection[] = [];
  for (const message of messages) {
    if ((message.kind === 'text' || message.kind === 'thinking') && message.streaming) continue;
    if (message.kind === 'tool_call' && !isTerminalToolStatus(message.status)) continue;
    const unknown: Record<string, unknown> = {};
    const fields: string[] = [];
    let visitedTopLevel = 0;
    for (const key in message) {
      if (visitedTopLevel >= MESSAGE_FIELD_INSPECTION_MAX_NODES) break;
      visitedTopLevel += 1;
      if (!Object.prototype.hasOwnProperty.call(message, key) || UNIFIED_MESSAGE_KNOWN_FIELDS.has(key)) continue;
      const value = (message as unknown as Record<string, unknown>)[key];
      if (isSidecarBlobRef(value)) continue;
      unknown[key] = value;
      if (fields.length < 8) fields.push(key);
    }
    if (fields.length === 0) continue;
    const sample = samplePayloadBytes(unknown, MESSAGE_FIELD_INSPECTION_MAX_DEPTH, MESSAGE_FIELD_INSPECTION_MAX_NODES, undefined, -1);
    if (sample.bytes >= minBytes) findings.push({ messageId: message.id, fields, ...sample });
  }
  return findings;
}

let lastLargeFieldWarnAt = 0;

export function guardUnoffloadedLargeFields(sessionId: string, messages: readonly UnifiedMessage[]): void {
  const findings = inspectUnoffloadedLargeFields(messages);
  if (findings.length === 0) return;
  const first = findings[0]!;
  if (perfStrictEnabled()) {
    throw new PerfBudgetViolationError(
      `messageStore:${sessionId}`,
      first.bytes,
      UNOFFLOADED_LARGE_FIELD_MIN_BYTES,
      'unoffloaded large field',
    );
  }
  if (!perfLoggingEnabled()) return;
  const now = Date.now();
  if (now - lastLargeFieldWarnAt < 30_000) return;
  lastLargeFieldWarnAt = now;
  log.warn('perf.store', 'unoffloaded large field', {
    sessionId,
    messageId: first.messageId,
    fields: first.fields,
    estimatedBytes: first.bytes,
    sampledNodes: first.nodes,
    truncated: first.truncated,
    findingCount: findings.length,
  });
}

const KNOWN_LARGE_TOOL_SUBFIELDS = [
  'input',
  'diff',
  'patch',
  'text',
  'taskPrompt',
  'skillMd',
  'findings',
] as const;

const OFFLOAD_CONTRACT_LARGE_SUBFIELDS = new Set<string>(['content.diff', 'content.text']);

let lastKnownSubfieldWarnAt = 0;

/**
 * 已知大子字段巡检：
 *  - 已纳入侧车外置契约的终态字段（`content.diff` / `content.text`）在 `CS_PERF_STRICT=1` 下抛 `PerfBudgetViolationError`；
 *  - 其余尚未外置的已知大字段（`content.input` / `patch` / `taskPrompt` / `skillMd` / `findings` 与顶层 `text`）
 *    仅做只读节流告警，避免误伤合法长回复。
 */
export function inspectLargeKnownSubfields(
  messages: readonly UnifiedMessage[],
  minBytes = UNOFFLOADED_LARGE_FIELD_MIN_BYTES,
): LargeMessageFieldInspection[] {
  const findings: LargeMessageFieldInspection[] = [];
  for (const message of messages) {
    if ((message.kind === 'text' || message.kind === 'thinking') && message.streaming) continue;
    if (message.kind === 'tool_call' && !isTerminalToolStatus(message.status)) continue;
    const fields: string[] = [];
    let totalBytes = 0;
    let totalNodes = 0;
    let truncated = false;
    let remainingNodes = MESSAGE_FIELD_INSPECTION_MAX_NODES;
    const sampleSubfield = (name: string, value: unknown): void => {
      if (value === undefined || value === null || isSidecarBlobRef(value)) return;
      if (remainingNodes <= 0) {
        truncated = true;
        return;
      }
      const sample = samplePayloadBytes(
        value,
        MESSAGE_FIELD_INSPECTION_MAX_DEPTH,
        remainingNodes,
        undefined,
        -1,
      );
      remainingNodes = Math.max(0, remainingNodes - sample.nodes);
      if (sample.bytes >= minBytes) {
        if (fields.length < 8) fields.push(name);
        totalBytes += sample.bytes;
        totalNodes += sample.nodes;
        if (sample.truncated) truncated = true;
      }
    };
    if (message.kind === 'tool_call' && message.content && typeof message.content === 'object') {
      const content = message.content as Record<string, unknown>;
      for (const key of KNOWN_LARGE_TOOL_SUBFIELDS) {
        sampleSubfield(`content.${key}`, content[key]);
      }
    } else if ('text' in message && typeof message.text === 'string') {
      sampleSubfield('text', message.text);
    }
    if (fields.length > 0) {
      findings.push({
        messageId: message.id,
        fields,
        bytes: totalBytes,
        nodes: totalNodes,
        truncated,
      });
    }
  }
  return findings;
}

/** 巡检并节流记录已知大子字段元数据；已外置契约字段（diff/text）在 `CS_PERF_STRICT=1` 下硬阻断。 */
export function logLargeKnownSubfieldsIfNeeded(
  sessionId: string,
  messages: readonly UnifiedMessage[],
): void {
  const strict = perfStrictEnabled();
  const logEnabled = perfLoggingEnabled();
  if (!strict && !logEnabled) return;
  const now = Date.now();
  if (!strict && now - lastKnownSubfieldWarnAt < 60_000) return;
  const findings = inspectLargeKnownSubfields(messages);
  if (findings.length === 0) return;
  if (strict) {
    const violated = findings.find((f) =>
      f.fields.some((field) => OFFLOAD_CONTRACT_LARGE_SUBFIELDS.has(field)),
    );
    if (violated) {
      throw new PerfBudgetViolationError(
        `messageStore:${sessionId}`,
        violated.bytes,
        UNOFFLOADED_LARGE_FIELD_MIN_BYTES,
        `unoffloaded known large subfield (${violated.fields.join(', ')})`,
      );
    }
  }
  if (!logEnabled || now - lastKnownSubfieldWarnAt < 60_000) return;
  lastKnownSubfieldWarnAt = now;
  const first = findings[0]!;
  log.warn('perf.store', 'large known subfields observed', {
    sessionId,
    messageId: first.messageId,
    fields: first.fields,
    estimatedBytes: first.bytes,
    sampledNodes: first.nodes,
    truncated: first.truncated,
    findingCount: findings.length,
  });
}

/** 桌面 IPC 投影哨兵：主进程尚未完成后台侧车外置（如首次打开旧版 100 MB 会话）时，
 *  IPC 先剥离大转录并标此哨兵；用户点击展开时 `readTranscriptAsync` 直接从内存内联返回。
 *  本哨兵绝不写入磁盘快照。 */
export const INLINE_DEFERRED_TRANSCRIPT_REF = '__inline__';

const SIDECAR_REF_RE = /^[0-9a-f]{32}\.json$/;

export type ToolCallMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;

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

/** 校验侧车引用文件名（32 位小写十六进制 + `.json`，天然防路径穿越与 Windows 非法字符）。 */
export function isSafeSidecarRef(ref: unknown): ref is string {
  return typeof ref === 'string' && SIDECAR_REF_RE.test(ref);
}

/** 轻量估算转录体量（字符/近似字节下界，零 JSON.stringify 分配）。 */
export function estimateTranscriptBytes(entries: readonly SubagentTranscriptEntry[] | undefined): number {
  if (!entries || entries.length === 0) return 0;
  let total = 0;
  for (const e of entries) {
    total += 64;
    if (e.text) total += e.text.length;
    if (e.input) total += e.input.length;
    if (e.output) total += e.output.length;
    if (e.patch) total += e.patch.length;
    if (e.diff) {
      if (e.diff.oldText) total += e.diff.oldText.length;
      if (e.diff.newText) total += e.diff.newText.length;
    }
  }
  return total;
}

/** 判定单条消息是否满足「终态 + 内联大转录」外置条件。 */
export function isOffloadableToolCall(
  msg: UnifiedMessage,
  minBytes: number = OFFLOAD_TRANSCRIPT_MIN_BYTES,
): msg is ToolCallMsg {
  if (msg.kind !== 'tool_call') return false;
  if (!isTerminalToolStatus(msg.status)) return false;
  const tx = msg.content?.progress?.transcript;
  if (!Array.isArray(tx) || tx.length === 0) return false;
  return estimateTranscriptBytes(tx) >= minBytes;
}

/** 消息数组是否包含可外置的终态大转录（冷加载后判断是否调度一次性后台瘦身）。 */
export function hasOffloadableTranscript(
  messages: readonly UnifiedMessage[],
  minBytes: number = OFFLOAD_TRANSCRIPT_MIN_BYTES,
): boolean {
  for (const msg of messages) {
    if (isOffloadableToolCall(msg, minBytes)) return true;
  }
  return false;
}

function slimProgressWithRef(
  progress: NonNullable<ToolCallContent['progress']>,
  ref: string,
  count: number,
): NonNullable<ToolCallContent['progress']> {
  const { transcript: _omitted, ...rest } = progress;
  return {
    ...rest,
    transcriptRef: ref,
    transcriptCount: count,
  };
}

export interface OffloadTranscriptResult {
  messages: UnifiedMessage[];
  /** 原消息引用 → 瘦身消息引用（仅在对象引用仍未变化时才回填进驻留内存，避免覆盖并发复醒）。 */
  replacements: Map<UnifiedMessage, UnifiedMessage>;
  offloadedCards: number;
  offloadedBytes: number;
}

/**
 * 将终态大转录原子写入会话侧车目录，并返回瘦身后的消息数组（原数组不就地修改）。
 * 任意单卡落盘失败时保留该卡内联，绝不丢数据。
 */
export async function offloadTerminalTranscripts(
  messagesDir: string,
  sessionId: string,
  messages: UnifiedMessage[],
  minBytes: number = OFFLOAD_TRANSCRIPT_MIN_BYTES,
): Promise<OffloadTranscriptResult> {
  if (!isSafeSessionId(sessionId)) {
    log.warn('messageStore', 'skip transcript sidecar offload for unsafe sessionId', { sessionId });
    return { messages, replacements: new Map(), offloadedCards: 0, offloadedBytes: 0 };
  }
  if (!hasOffloadableTranscript(messages, minBytes)) {
    return { messages, replacements: new Map(), offloadedCards: 0, offloadedBytes: 0 };
  }
  const sidecarDir = transcriptSidecarDir(messagesDir, sessionId);
  let dirReady = false;
  const replacements = new Map<UnifiedMessage, UnifiedMessage>();
  let offloadedCards = 0;
  let offloadedBytes = 0;
  let out: UnifiedMessage[] | undefined;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (!isOffloadableToolCall(msg, minBytes)) continue;
    const progress = msg.content?.progress;
    const transcript = progress?.transcript;
    if (!progress || !transcript?.length) continue;

    let payload: string;
    try {
      payload = JSON.stringify(transcript);
    } catch (err) {
      log.warn('messageStore', 'transcript sidecar stringify failed; keeping inline', { sessionId, messageId: msg.id }, err);
      continue;
    }
    const ref = `${createHash('sha256').update(payload).digest('hex').slice(0, 32)}.json`;
    const file = join(sidecarDir, ref);
    try {
      if (!dirReady) {
        mkdirSync(sidecarDir, { recursive: true });
        dirReady = true;
      }
      // 内容寻址不可变：同 hash 文件已存在即跳过重复写入。
      if (!existsSync(file)) {
        await writeFileAtomic(file, payload);
      }
    } catch (err) {
      log.warn('messageStore', 'transcript sidecar write failed; keeping inline', { sessionId, messageId: msg.id, ref }, err);
      continue;
    }

    const slim: ToolCallMsg = {
      ...msg,
      content: {
        ...msg.content,
        progress: slimProgressWithRef(progress, ref, transcript.length),
      },
    };
    out ??= messages.slice();
    out[i] = slim;
    replacements.set(msg, slim);
    offloadedCards += 1;
    offloadedBytes += payload.length;
  }

  return {
    messages: out ?? messages,
    replacements,
    offloadedCards,
    offloadedBytes,
  };
}

/** 异步读回单张卡的外置转录（按需展开 / 大窗 / 手机 messageBody）。 */
export async function readTranscriptSidecarAsync(
  messagesDir: string,
  sessionId: string,
  ref: string,
): Promise<SubagentTranscriptEntry[] | undefined> {
  if (!isSafeSessionId(sessionId) || !isSafeSidecarRef(ref)) return undefined;
  const file = join(transcriptSidecarDir(messagesDir, sessionId), ref);
  try {
    const raw = await readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as SubagentTranscriptEntry[]) : undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('messageStore', 'transcript sidecar read failed', { sessionId, ref }, err);
    }
    return undefined;
  }
}

/** 共享同步 JSON 侧车读取（仅用于波次复醒重水合与极少数同步主进程路径）。 */
function readSidecarJsonSync(
  messagesDir: string,
  sessionId: string,
  ref: string,
  label: string,
): unknown {
  if (!isSafeSessionId(sessionId) || !isSafeSidecarRef(ref)) return undefined;
  const file = join(transcriptSidecarDir(messagesDir, sessionId), ref);
  try {
    if (!existsSync(file)) return undefined;
    const raw = readFileSync(file, 'utf8');
    return JSON.parse(raw) as unknown;
  } catch (err) {
    log.warn('messageStore', label, { sessionId, ref }, err);
    return undefined;
  }
}

/** 同步读回单张卡的外置转录（仅用于波次复醒重水合与极少数同步主进程路径）。 */
export function readTranscriptSidecarSync(
  messagesDir: string,
  sessionId: string,
  ref: string,
): SubagentTranscriptEntry[] | undefined {
  const parsed = readSidecarJsonSync(messagesDir, sessionId, ref, 'transcript sidecar sync read failed');
  return Array.isArray(parsed) ? (parsed as SubagentTranscriptEntry[]) : undefined;
}

let copyTmpSeq = 0;

/** 复制历史到新会话（fork / 切引擎 / 派生 worktree）前，将引用的侧车原子复制到目标会话目录。 */
export async function copyTranscriptSidecars(
  messagesDir: string,
  fromSessionId: string,
  toSessionId: string,
  messages: readonly UnifiedMessage[],
): Promise<void> {
  if (!isSafeSessionId(fromSessionId) || !isSafeSessionId(toSessionId) || fromSessionId === toSessionId) return;
  const refs = new Set<string>();
  for (const msg of messages) {
    if (msg.kind !== 'tool_call') continue;
    const ref = msg.content?.progress?.transcriptRef;
    if (isSafeSidecarRef(ref)) refs.add(ref);
    const diffRef = msg.content?.diffRef?.ref;
    if (isSafeSidecarRef(diffRef)) refs.add(diffRef);
    const textRef = msg.content?.textRef?.ref;
    if (isSafeSidecarRef(textRef)) refs.add(textRef);
  }
  if (refs.size === 0) return;
  const fromDir = transcriptSidecarDir(messagesDir, fromSessionId);
  const toDir = transcriptSidecarDir(messagesDir, toSessionId);
  let toReady = false;
  for (const ref of refs) {
    const src = join(fromDir, ref);
    const dst = join(toDir, ref);
    if (!existsSync(src) || existsSync(dst)) continue;
    copyTmpSeq = (copyTmpSeq + 1) % Number.MAX_SAFE_INTEGER;
    const tmp = `${dst}.tmp-${process.pid}-${copyTmpSeq}`;
    try {
      if (!toReady) {
        await mkdir(toDir, { recursive: true });
        toReady = true;
      }
      // 原子复制（先写独立临时文件再 rename）：防止中断/崩溃留下半写残片，被后续 existsSync 永久放过。
      await copyFile(src, tmp);
      await renameWithRetry(tmp, dst);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      log.warn('messageStore', 'copy transcript sidecar failed', { fromSessionId, toSessionId, ref }, err);
    }
  }
}

function toolDiffBodyBytes(diff: ToolCallContent['diff']): number {
  if (!diff) return 0;
  return (diff.oldText?.length ?? 0) + (diff.newText?.length ?? 0);
}

/** 判定单条消息是否含可外置的终态大 `content.diff`（oldText/newText）。 */
export function isOffloadableToolDiff(
  msg: UnifiedMessage,
  minBytes: number = OFFLOAD_TOOL_BLOB_MIN_BYTES,
): msg is ToolCallMsg {
  if (msg.kind !== 'tool_call') return false;
  if (!isTerminalToolStatus(msg.status)) return false;
  if (isSidecarBlobRef(msg.content?.diffRef)) return false;
  return toolDiffBodyBytes(msg.content?.diff) >= minBytes;
}

/** 判定单条消息是否含可外置的终态大 `content.text`。 */
export function isOffloadableToolText(
  msg: UnifiedMessage,
  minBytes: number = OFFLOAD_TOOL_BLOB_MIN_BYTES,
): msg is ToolCallMsg {
  if (msg.kind !== 'tool_call') return false;
  if (!isTerminalToolStatus(msg.status)) return false;
  if (isSidecarBlobRef(msg.content?.textRef)) return false;
  return typeof msg.content?.text === 'string' && msg.content.text.length >= minBytes;
}

/** 消息数组是否包含可外置的终态大 `content.diff` / `content.text`。 */
export function hasOffloadableToolBlobs(
  messages: readonly UnifiedMessage[],
  minBytes: number = OFFLOAD_TOOL_BLOB_MIN_BYTES,
): boolean {
  for (const msg of messages) {
    if (isOffloadableToolDiff(msg, minBytes) || isOffloadableToolText(msg, minBytes)) return true;
  }
  return false;
}

/**
 * 将终态大 `content.diff` 与 `content.text` 原子写入会话侧车目录，并返回瘦身后的消息数组（原数组不就地修改）。
 * 保留 `content.diff.path` 与预统计 `additions`/`deletions`，折叠态渲染零读盘、零信息丢失。
 */
export async function offloadTerminalToolBlobs(
  messagesDir: string,
  sessionId: string,
  messages: UnifiedMessage[],
  minBytes: number = OFFLOAD_TOOL_BLOB_MIN_BYTES,
): Promise<OffloadTranscriptResult> {
  if (!isSafeSessionId(sessionId)) {
    log.warn('messageStore', 'skip tool blob sidecar offload for unsafe sessionId', { sessionId });
    return { messages, replacements: new Map(), offloadedCards: 0, offloadedBytes: 0 };
  }
  if (!hasOffloadableToolBlobs(messages, minBytes)) {
    return { messages, replacements: new Map(), offloadedCards: 0, offloadedBytes: 0 };
  }
  const sidecarDir = transcriptSidecarDir(messagesDir, sessionId);
  let dirReady = false;
  const replacements = new Map<UnifiedMessage, UnifiedMessage>();
  let offloadedCards = 0;
  let offloadedBytes = 0;
  let out: UnifiedMessage[] | undefined;

  const writeBlob = async (payload: string, messageId: string, field: string): Promise<string | undefined> => {
    const ref = `${createHash('sha256').update(payload).digest('hex').slice(0, 32)}.json`;
    const file = join(sidecarDir, ref);
    try {
      if (!dirReady) {
        await mkdir(sidecarDir, { recursive: true });
        dirReady = true;
      }
      try {
        await access(file);
      } catch {
        await writeFileAtomic(file, payload);
      }
      return ref;
    } catch (err) {
      log.warn('messageStore', 'tool blob sidecar write failed; keeping inline', { sessionId, messageId, field, ref }, err);
      return undefined;
    }
  };

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    const offloadDiff = isOffloadableToolDiff(msg, minBytes);
    const offloadText = isOffloadableToolText(msg, minBytes);
    if (!offloadDiff && !offloadText) continue;
    const content = msg.content;
    if (!content) continue;

    let nextContent: ToolCallContent | undefined;
    let cardBytes = 0;

    if (offloadDiff && content.diff) {
      let payload: string | undefined;
      try {
        payload = JSON.stringify(content.diff);
      } catch (err) {
        log.warn('messageStore', 'tool diff sidecar stringify failed; keeping inline', { sessionId, messageId: msg.id }, err);
      }
      if (payload !== undefined) {
        const ref = await writeBlob(payload, msg.id, 'diff');
        if (ref) {
          const stats =
            content.additions == null && content.deletions == null ? editChangeCounts(content) : null;
          const diffRef: SidecarBlobRef = { kind: 'sidecar-blob', ref, bytes: payload.length };
          nextContent = {
            ...(nextContent ?? content),
            diff: { path: content.diff.path },
            diffRef,
            ...(stats ? { additions: stats.adds, deletions: stats.dels } : {}),
          };
          cardBytes += payload.length;
        }
      }
    }

    if (offloadText && typeof content.text === 'string') {
      let payload: string | undefined;
      try {
        payload = JSON.stringify(content.text);
      } catch (err) {
        log.warn('messageStore', 'tool text sidecar stringify failed; keeping inline', { sessionId, messageId: msg.id }, err);
      }
      if (payload !== undefined) {
        const ref = await writeBlob(payload, msg.id, 'text');
        if (ref) {
          const textRef: SidecarBlobRef = { kind: 'sidecar-blob', ref, bytes: payload.length };
          const { text: _omitted, ...rest } = nextContent ?? content;
          nextContent = { ...rest, textRef };
          cardBytes += payload.length;
        }
      }
    }

    if (!nextContent) continue;
    const slim: ToolCallMsg = { ...msg, content: nextContent };
    out ??= messages.slice();
    out[i] = slim;
    replacements.set(msg, slim);
    offloadedCards += 1;
    offloadedBytes += cardBytes;
  }

  return {
    messages: out ?? messages,
    replacements,
    offloadedCards,
    offloadedBytes,
  };
}

/** 异步读回单条工具卡的外置 diff/text 侧车载荷（按需展开 / 远端 messageBody）。 */
export async function readToolBlobSidecarAsync(
  messagesDir: string,
  sessionId: string,
  ref: string,
): Promise<unknown> {
  if (!isSafeSessionId(sessionId) || !isSafeSidecarRef(ref)) return undefined;
  const file = join(transcriptSidecarDir(messagesDir, sessionId), ref);
  try {
    const raw = await readFile(file, 'utf8');
    return JSON.parse(raw) as unknown;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('messageStore', 'tool blob sidecar read failed', { sessionId, ref }, err);
    }
    return undefined;
  }
}

/** 同步读回单条工具卡的外置 diff/text 侧车载荷（仅用于同步主进程路径如手机 messageBody）。 */
export function readToolBlobSidecarSync(
  messagesDir: string,
  sessionId: string,
  ref: string,
): unknown {
  return readSidecarJsonSync(messagesDir, sessionId, ref, 'tool blob sidecar sync read failed');
}

function asValidToolDiff(raw: unknown): ToolBlobPayload['diff'] | undefined {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as { path?: unknown }).path === 'string') {
    return raw as ToolBlobPayload['diff'];
  }
  return undefined;
}

function finalizeToolBlobs(
  diff: ToolBlobPayload['diff'] | undefined,
  text: string | undefined,
): ToolBlobPayload | undefined {
  if (diff === undefined && text === undefined) return undefined;
  return { ...(diff ? { diff } : {}), ...(text !== undefined ? { text } : {}) };
}

/** 从消息列表按 id 异步还原单张工具卡的外置 `content.diff` / `content.text`（支持内联与外置侧车，数据零截断）。 */
export async function resolveToolBlobsAsync(
  messagesDir: string,
  sessionId: string,
  messages: readonly UnifiedMessage[],
  messageId: string,
): Promise<ToolBlobPayload | undefined> {
  const msg = messages.find((m): m is ToolCallMsg => m.kind === 'tool_call' && m.id === messageId);
  const content = msg?.content;
  if (!content) return undefined;
  let diff: ToolBlobPayload['diff'] = content.diff;
  if (
    diff &&
    diff.oldText === undefined &&
    diff.newText === undefined &&
    isSidecarBlobRef(content.diffRef) &&
    isSafeSidecarRef(content.diffRef.ref)
  ) {
    diff = asValidToolDiff(await readToolBlobSidecarAsync(messagesDir, sessionId, content.diffRef.ref)) ?? diff;
  }
  let text = content.text;
  if (text === undefined && isSidecarBlobRef(content.textRef) && isSafeSidecarRef(content.textRef.ref)) {
    const raw = await readToolBlobSidecarAsync(messagesDir, sessionId, content.textRef.ref);
    if (typeof raw === 'string') text = raw;
  }
  return finalizeToolBlobs(diff, text);
}

/** 从消息列表按 id 同步还原单张工具卡的外置 `content.diff` / `content.text`（供手机端 `session.messageBody` 等同步路径）。 */
export function resolveToolBlobsSync(
  messagesDir: string,
  sessionId: string,
  messages: readonly UnifiedMessage[],
  messageId: string,
): ToolBlobPayload | undefined {
  const msg = messages.find((m): m is ToolCallMsg => m.kind === 'tool_call' && m.id === messageId);
  const content = msg?.content;
  if (!content) return undefined;
  let diff: ToolBlobPayload['diff'] = content.diff;
  if (
    diff &&
    diff.oldText === undefined &&
    diff.newText === undefined &&
    isSidecarBlobRef(content.diffRef) &&
    isSafeSidecarRef(content.diffRef.ref)
  ) {
    diff = asValidToolDiff(readToolBlobSidecarSync(messagesDir, sessionId, content.diffRef.ref)) ?? diff;
  }
  let text = content.text;
  if (text === undefined && isSidecarBlobRef(content.textRef) && isSafeSidecarRef(content.textRef.ref)) {
    const raw = readToolBlobSidecarSync(messagesDir, sessionId, content.textRef.ref);
    if (typeof raw === 'string') text = raw;
  }
  return finalizeToolBlobs(diff, text);
}

function slimTerminalTailLines(
  tail: readonly string[],
  computeSavedBytes = true,
): { tail: string[]; savedBytes: number } {
  const windowed =
    tail.length > MAX_TERMINAL_PROGRESS_TAIL_LINES
      ? tail.slice(tail.length - MAX_TERMINAL_PROGRESS_TAIL_LINES)
      : tail;
  const out: string[] = [];
  let beforeBytes = 0;
  if (computeSavedBytes) {
    for (const line of tail) beforeBytes += typeof line === 'string' ? Buffer.byteLength(line, 'utf8') : 0;
  }
  let afterBytes = 0;
  for (const raw of windowed) {
    if (typeof raw !== 'string') continue;
    const capped =
      raw.length > MAX_TERMINAL_PROGRESS_TAIL_LINE_CHARS
        ? detachDisplayText(cutTail(raw, MAX_TERMINAL_PROGRESS_TAIL_LINE_CHARS))
        : raw;
    if (out[out.length - 1] !== capped) {
      out.push(capped);
      if (computeSavedBytes) afterBytes += Buffer.byteLength(capped, 'utf8');
    }
  }
  return { tail: out, savedBytes: computeSavedBytes ? Math.max(0, beforeBytes - afterBytes) : 0 };
}

/** 判定单条终态任务卡是否残留超体量（UTF-8 ≥ minBytes）且超长/超量的 `progress.tail` 预览行（历史 1.5MB/卡膨胀自愈）。 */
export function isSlimmableTerminalProgressTail(
  msg: UnifiedMessage,
  minBytes: number = OFFLOAD_TOOL_BLOB_MIN_BYTES,
): msg is ToolCallMsg {
  if (msg.kind !== 'tool_call' || !isTerminalToolStatus(msg.status)) return false;
  const tail = msg.content?.progress?.tail;
  if (!Array.isArray(tail) || tail.length === 0) return false;
  let totalBytes = 0;
  let hasOversizeLine = false;
  for (const line of tail) {
    if (typeof line !== 'string') continue;
    if (line.length > MAX_TERMINAL_PROGRESS_TAIL_LINE_CHARS) hasOversizeLine = true;
    totalBytes += Buffer.byteLength(line, 'utf8');
  }
  if (totalBytes < minBytes) return false;
  return hasOversizeLine || tail.length > MAX_TERMINAL_PROGRESS_TAIL_LINES;
}

/** 消息数组是否包含可瘦身的终态超长 `progress.tail`（供历史快照一次性后台压缩调度）。 */
export function hasSlimmableTerminalProgressTail(messages: readonly UnifiedMessage[]): boolean {
  for (const msg of messages) {
    if (isSlimmableTerminalProgressTail(msg)) return true;
  }
  return false;
}

/**
 * 瘦身终态任务卡中膨胀的 `progress.tail`：
 * 过滤非字符串元素、至多保留最近 40 行、每行尾保 ≤300 字符并 `detachDisplayText` 断开 V8 SlicedString 父串引用、
 * 合并相邻重复行；原数组与原消息对象均不就地修改。
 */
export function slimTerminalProgressTails(messages: UnifiedMessage[]): OffloadTranscriptResult {
  if (!hasSlimmableTerminalProgressTail(messages)) {
    return { messages, replacements: new Map(), offloadedCards: 0, offloadedBytes: 0 };
  }
  const replacements = new Map<UnifiedMessage, UnifiedMessage>();
  let offloadedCards = 0;
  let offloadedBytes = 0;
  let out: UnifiedMessage[] | undefined;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (!isSlimmableTerminalProgressTail(msg)) continue;
    const progress = msg.content?.progress;
    const rawTail = progress?.tail;
    if (!progress || !rawTail?.length) continue;
    const { tail, savedBytes } = slimTerminalTailLines(rawTail);
    const slim: ToolCallMsg = {
      ...msg,
      content: {
        ...msg.content,
        progress: { ...progress, tail },
      },
    };
    out ??= messages.slice();
    out[i] = slim;
    replacements.set(msg, slim);
    offloadedCards += 1;
    offloadedBytes += savedBytes;
  }
  return { messages: out ?? messages, replacements, offloadedCards, offloadedBytes };
}

/** 串联执行终态大 `content.diff`/`content.text` 外置与膨胀 `progress.tail` 瘦身，并将结果合并进前置转录外置映射。 */
export async function offloadTerminalToolBlobsAndMerge(
  messagesDir: string,
  sessionId: string,
  prior: OffloadTranscriptResult,
): Promise<OffloadTranscriptResult> {
  const mergeStep = (
    base: OffloadTranscriptResult,
    step: OffloadTranscriptResult,
  ): OffloadTranscriptResult => {
    if (step.replacements.size === 0) return base;
    const replacements = new Map(base.replacements);
    for (const [origMsg, nextSlim] of step.replacements) {
      let matchedOrig = origMsg;
      for (const [k, v] of base.replacements) {
        if (v === origMsg) {
          matchedOrig = k;
          break;
        }
      }
      replacements.set(matchedOrig, nextSlim);
    }
    return {
      messages: step.messages,
      replacements,
      offloadedCards: base.offloadedCards + step.offloadedCards,
      offloadedBytes: base.offloadedBytes + step.offloadedBytes,
    };
  };
  const blobsOffloaded = await offloadTerminalToolBlobs(messagesDir, sessionId, prior.messages);
  const afterBlobs = mergeStep(prior, blobsOffloaded);
  const tailSlimmed = slimTerminalProgressTails(afterBlobs.messages);
  return mergeStep(afterBlobs, tailSlimmed);
}

/**
 * 桌面 IPC 轻量投影：即使旧会话尚未完成后台侧车瘦身，也绝不把数十 MB 终态转录或大 diff/text 随
 * `sessionMessagesGet` 整包发往渲染层；未命中外置条件的会话零拷贝返回。
 */
export function projectMessagesForDesktop(
  messages: readonly UnifiedMessage[],
  minBytes: number = OFFLOAD_TRANSCRIPT_MIN_BYTES,
  blobMinBytes: number = OFFLOAD_TOOL_BLOB_MIN_BYTES,
): UnifiedMessage[] {
  let out: UnifiedMessage[] | undefined;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    const offloadTx = isOffloadableToolCall(msg, minBytes);
    const offloadDiff = isOffloadableToolDiff(msg, blobMinBytes);
    const offloadText = isOffloadableToolText(msg, blobMinBytes);
    const slimTail = isSlimmableTerminalProgressTail(msg, blobMinBytes);
    if (!offloadTx && !offloadDiff && !offloadText && !slimTail) continue;

    let nextContent: ToolCallContent = msg.content ?? {};
    if (offloadTx) {
      const progress = msg.content?.progress;
      const transcript = progress?.transcript;
      if (progress && transcript?.length) {
        nextContent = {
          ...nextContent,
          progress: slimProgressWithRef(progress, INLINE_DEFERRED_TRANSCRIPT_REF, transcript.length),
        };
      }
    }
    if (slimTail && nextContent.progress?.tail?.length) {
      const { tail } = slimTerminalTailLines(nextContent.progress.tail, false);
      nextContent = {
        ...nextContent,
        progress: { ...nextContent.progress, tail },
      };
    }
    if (offloadDiff && msg.content?.diff) {
      const stats =
        nextContent.additions == null && nextContent.deletions == null ? editChangeCounts(msg.content) : null;
      nextContent = {
        ...nextContent,
        diff: { path: msg.content.diff.path },
        diffRef: {
          kind: 'sidecar-blob',
          ref: INLINE_DEFERRED_TRANSCRIPT_REF,
          bytes: toolDiffBodyBytes(msg.content.diff),
        },
        ...(stats ? { additions: stats.adds, deletions: stats.dels } : {}),
      };
    }
    if (offloadText && typeof msg.content?.text === 'string') {
      const { text: _omitted, ...rest } = nextContent;
      nextContent = {
        ...rest,
        textRef: {
          kind: 'sidecar-blob',
          ref: INLINE_DEFERRED_TRANSCRIPT_REF,
          bytes: msg.content.text.length,
        },
      };
    }
    out ??= messages.slice();
    out[i] = { ...msg, content: nextContent };
  }
  return out ?? messages.slice();
}

/**
 * 在对已外置卡片执行 `tool.upsert` 折叠前（例如 Antigravity send_message 复醒第二波次），
 * 按需把该张卡的侧车转录同步还原回内联数组，确保新旧波次转录无缝拼接。
 * `epochChanged`（runEpoch 变化）本身会清空旧转录，无需回读侧车。
 */
export function rehydrateToolCardForFoldSync(
  messagesDir: string,
  sessionId: string,
  messages: UnifiedMessage[],
  toolCallId: string,
  incomingRunEpoch?: number,
  opts?: { requireWaveAdvance?: number },
): UnifiedMessage[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.kind !== 'tool_call' || msg.toolCallId !== toolCallId) continue;
    const progress = msg.content?.progress;
    const ref = progress?.transcriptRef;
    if (!progress || !isSafeSidecarRef(ref) || (progress.transcript && progress.transcript.length > 0)) {
      return messages;
    }
    if (incomingRunEpoch !== undefined && incomingRunEpoch !== (msg.content?.subagent?.runEpoch ?? 1)) {
      return messages;
    }
    if (
      opts?.requireWaveAdvance !== undefined &&
      opts.requireWaveAdvance <= (msg.content?.subagent?.wave ?? 1)
    ) {
      return messages;
    }
    const hydrated = readTranscriptSidecarSync(messagesDir, sessionId, ref);
    if (!hydrated || hydrated.length === 0) return messages;
    const { transcriptRef: _ref, transcriptCount: _cnt, ...restProgress } = progress;
    const next = messages.slice();
    next[i] = {
      ...msg,
      content: {
        ...msg.content,
        progress: { ...restProgress, transcript: hydrated },
      },
    };
    return next;
  }
  return messages;
}

/** 异步选择性还原指定外置卡片的转录（供 buildAdapter hydrateSubagents / 历史变更补采 / 日志导出等异步路径，避免主线程同步读盘）。 */
export async function hydrateMessagesTranscriptsAsync(
  messagesDir: string,
  sessionId: string,
  messages: readonly UnifiedMessage[],
  predicate?: (msg: ToolCallMsg) => boolean,
): Promise<UnifiedMessage[]> {
  if (!isSafeSessionId(sessionId)) return messages as UnifiedMessage[];
  const targets: Array<{ index: number; msg: ToolCallMsg; progress: NonNullable<ToolCallContent['progress']>; ref: string }> = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.kind !== 'tool_call') continue;
    const progress = msg.content?.progress;
    const ref = progress?.transcriptRef;
    if (!progress || !isSafeSidecarRef(ref) || (progress.transcript && progress.transcript.length > 0)) continue;
    if (predicate && !predicate(msg)) continue;
    targets.push({ index: i, msg, progress, ref });
  }
  if (targets.length === 0) return messages as UnifiedMessage[];
  const loaded = await Promise.all(
    targets.map((t) => readTranscriptSidecarAsync(messagesDir, sessionId, t.ref)),
  );
  let out: UnifiedMessage[] | undefined;
  for (let k = 0; k < targets.length; k++) {
    const hydrated = loaded[k];
    if (!hydrated) continue;
    const { index, msg, progress } = targets[k]!;
    const { transcriptRef: _ref, transcriptCount: _cnt, ...restProgress } = progress;
    out ??= messages.slice();
    out[index] = {
      ...msg,
      content: {
        ...msg.content,
        progress: { ...restProgress, transcript: hydrated },
      },
    };
  }
  return out ?? (messages as UnifiedMessage[]);
}

/** 选择性还原指定外置卡片的转录（供 Antigravity hydrateSubagents / 历史变更补采 / 未完成交接等少数主进程路径使用）。 */
export function hydrateMessagesTranscriptsSync(
  messagesDir: string,
  sessionId: string,
  messages: readonly UnifiedMessage[],
  predicate?: (msg: ToolCallMsg) => boolean,
): UnifiedMessage[] {
  let out: UnifiedMessage[] | undefined;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.kind !== 'tool_call') continue;
    const progress = msg.content?.progress;
    const ref = progress?.transcriptRef;
    if (!progress || !isSafeSidecarRef(ref) || (progress.transcript && progress.transcript.length > 0)) continue;
    if (predicate && !predicate(msg)) continue;
    const hydrated = readTranscriptSidecarSync(messagesDir, sessionId, ref);
    if (!hydrated) continue;
    const { transcriptRef: _ref, transcriptCount: _cnt, ...restProgress } = progress;
    out ??= messages.slice();
    out[i] = {
      ...msg,
      content: {
        ...msg.content,
        progress: { ...restProgress, transcript: hydrated },
      },
    };
  }
  return out ?? (messages as UnifiedMessage[]);
}
