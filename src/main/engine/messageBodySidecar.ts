/**
 * messageBodySidecar — Phase 2 扩展侧车外置与单条消息按需正文水合（全异步，零同步 FS）。
 *
 * 覆盖对象（全部零截断、内容寻址、原子写，与 `<sessionId>.transcripts/` 共用会话物理隔离目录）：
 *  - `tool_call.content.patch` → `patchRef`（保留 `additions`/`deletions`）
 *  - `tool_call.content.input` → `inputRef`
 *  - `tool_call.content.taskPrompt` → `taskPromptRef`
 *  - `user.selections` → `selectionsRef`（保留 `selectionCount` 与轻量 `pinLabel`）
 *  - 统一 `resolveMessageBodyAsync`：支持按需无损回读工具卡/用户选区/超大文本的完整正文。
 */

import { createHash } from 'node:crypto';
import { access, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { editChangeCounts } from '@shared/editChangeCounts';
import type { MessageBodyPayload, MessageBodyResult } from '@shared/messagePage';
import { toSelectionSummaries } from '@shared/selectionChips';
import { cutText } from '@shared/text';
import { isSidecarBlobRef } from '@shared/types';
import type {
  ChatSelection,
  SidecarBlobRef,
  SubagentTranscriptEntry,
  ToolCallContent,
  UnifiedMessage,
} from '@shared/types';
import { isTerminalToolStatus } from '@shared/workflowSettle';

import { log } from '../log/logger';
import { writeFileAtomic } from '../util/atomicFile';
import {
  asValidToolDiff,
  INLINE_DEFERRED_SIDECAR_REF,
  isSafeSessionId,
  isSafeSidecarRef,
  OFFLOAD_TOOL_BLOB_MIN_BYTES,
  readSidecarJsonAsync,
  transcriptSidecarDir,
} from './sidecarCommon';

export const OFFLOAD_EXTENDED_BLOB_MIN_BYTES = OFFLOAD_TOOL_BLOB_MIN_BYTES;
export const INLINE_DEFERRED_BODY_REF = INLINE_DEFERRED_SIDECAR_REF;

const PIN_LABEL_MAX_CHARS = 120;

export type UserMsg = Extract<UnifiedMessage, { kind: 'user' }>;
export type ToolCallMessage = Extract<UnifiedMessage, { kind: 'tool_call' }>;

export interface ExtendedToolBlobs {
  readonly patch?: string;
  readonly input?: string;
  readonly taskPrompt?: string;
}

export interface ExtendedOffloadResult {
  messages: UnifiedMessage[];
  replacements: Map<UnifiedMessage, UnifiedMessage>;
  offloadedCards: number;
  offloadedBytes: number;
}

export function estimateSelectionsBytes(selections: readonly ChatSelection[] | undefined): number {
  if (!selections || selections.length === 0) return 0;
  let total = 0;
  for (const s of selections) {
    total += 128;
    if ('text' in s && typeof s.text === 'string') total += s.text.length;
    if ('instruction' in s && typeof s.instruction === 'string') total += s.instruction.length;
    if ('html' in s && typeof s.html === 'string') total += s.html.length;
    if ('elementText' in s && typeof s.elementText === 'string') total += s.elementText.length;
    if ('consoleErrors' in s && Array.isArray(s.consoleErrors)) {
      for (const e of s.consoleErrors) total += e.length;
    }
    if ('recording' in s && Array.isArray(s.recording)) {
      total += s.recording.length * 256;
    }
  }
  return total;
}

export function deriveUserPinLabel(msg: Pick<UserMsg, 'text' | 'selections' | 'selectionSummaries' | 'pinLabel'>): string | undefined {
  if (typeof msg.pinLabel === 'string' && msg.pinLabel.trim()) {
    return cutText(msg.pinLabel.trim(), PIN_LABEL_MAX_CHARS);
  }
  const rawText = typeof msg.text === 'string' ? msg.text : '';
  const firstLine = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine) return cutText(firstLine, PIN_LABEL_MAX_CHARS);
  const firstSel = msg.selections?.[0];
  if (firstSel) {
    if ('kind' in firstSel && firstSel.kind === 'annotation') {
      const label = firstSel.instruction || firstSel.title || firstSel.url;
      return label ? cutText(label.trim(), PIN_LABEL_MAX_CHARS) : undefined;
    }
    if ('kind' in firstSel && firstSel.kind === 'race_artifact') {
      return firstSel.title ? cutText(firstSel.title.trim(), PIN_LABEL_MAX_CHARS) : undefined;
    }
    if ('fileName' in firstSel && firstSel.fileName) {
      return cutText(firstSel.fileName.trim(), PIN_LABEL_MAX_CHARS);
    }
  }
  const firstSum = msg.selectionSummaries?.[0];
  if (firstSum) {
    if (firstSum.kind === 'annotation') {
      const label = firstSum.instruction || firstSum.url;
      return label ? cutText(label.trim(), PIN_LABEL_MAX_CHARS) : undefined;
    }
    if (firstSum.kind === 'race_artifact') {
      return firstSum.title ? cutText(firstSum.title.trim(), PIN_LABEL_MAX_CHARS) : undefined;
    }
    return firstSum.fileName ? cutText(firstSum.fileName.trim(), PIN_LABEL_MAX_CHARS) : undefined;
  }
  return undefined;
}

export function isOffloadableToolPatch(
  msg: UnifiedMessage,
  minBytes: number = OFFLOAD_EXTENDED_BLOB_MIN_BYTES,
): msg is ToolCallMessage {
  if (msg.kind !== 'tool_call') return false;
  if (!isTerminalToolStatus(msg.status)) return false;
  if (isSidecarBlobRef(msg.content?.patchRef)) return false;
  return typeof msg.content?.patch === 'string' && msg.content.patch.length >= minBytes;
}

export function isOffloadableToolInput(
  msg: UnifiedMessage,
  minBytes: number = OFFLOAD_EXTENDED_BLOB_MIN_BYTES,
): msg is ToolCallMessage {
  if (msg.kind !== 'tool_call') return false;
  if (!isTerminalToolStatus(msg.status)) return false;
  if (isSidecarBlobRef(msg.content?.inputRef)) return false;
  return typeof msg.content?.input === 'string' && msg.content.input.length >= minBytes;
}

export function isOffloadableToolTaskPrompt(
  msg: UnifiedMessage,
  minBytes: number = OFFLOAD_EXTENDED_BLOB_MIN_BYTES,
): msg is ToolCallMessage {
  if (msg.kind !== 'tool_call') return false;
  if (!isTerminalToolStatus(msg.status)) return false;
  if (isSidecarBlobRef(msg.content?.taskPromptRef)) return false;
  return typeof msg.content?.taskPrompt === 'string' && msg.content.taskPrompt.length >= minBytes;
}

export function isOffloadableUserSelections(
  msg: UnifiedMessage,
  minBytes: number = OFFLOAD_EXTENDED_BLOB_MIN_BYTES,
): msg is UserMsg {
  if (msg.kind !== 'user') return false;
  if (isSidecarBlobRef(msg.selectionsRef)) return false;
  if (!Array.isArray(msg.selections) || msg.selections.length === 0) return false;
  return estimateSelectionsBytes(msg.selections) >= minBytes;
}

export function hasOffloadableExtendedBlobs(
  messages: readonly UnifiedMessage[],
  minBytes: number = OFFLOAD_EXTENDED_BLOB_MIN_BYTES,
): boolean {
  for (const msg of messages) {
    if (
      isOffloadableToolPatch(msg, minBytes) ||
      isOffloadableToolInput(msg, minBytes) ||
      isOffloadableToolTaskPrompt(msg, minBytes) ||
      isOffloadableUserSelections(msg, minBytes)
    ) {
      return true;
    }
  }
  return false;
}

/** 收集扩展侧车引用文件名（供 `copyTranscriptSidecars` 在 fork/切引擎/worktree 时完整复制）。 */
export function collectExtendedSidecarRefs(messages: readonly UnifiedMessage[]): string[] {
  const refs: string[] = [];
  for (const msg of messages) {
    if (msg.kind === 'tool_call') {
      const c = msg.content;
      if (isSafeSidecarRef(c?.patchRef?.ref)) refs.push(c.patchRef.ref);
      if (isSafeSidecarRef(c?.inputRef?.ref)) refs.push(c.inputRef.ref);
      if (isSafeSidecarRef(c?.taskPromptRef?.ref)) refs.push(c.taskPromptRef.ref);
      if (isSafeSidecarRef(c?.commandRef?.ref)) refs.push(c.commandRef.ref);
    } else if (msg.kind === 'user') {
      if (isSafeSidecarRef(msg.selectionsRef?.ref)) refs.push(msg.selectionsRef.ref);
      if (isSafeSidecarRef(msg.bodyRef?.ref)) refs.push(msg.bodyRef.ref);
    } else if (
      (msg.kind === 'text' ||
        msg.kind === 'thinking' ||
        msg.kind === 'race_result' ||
        msg.kind === 'error' ||
        msg.kind === 'system' ||
        msg.kind === 'permission' ||
        msg.kind === 'ask_user') &&
      isSafeSidecarRef(msg.bodyRef?.ref)
    ) {
      refs.push(msg.bodyRef.ref);
    }
  }
  return refs;
}

/** 将终态大 `patch`/`input`/`taskPrompt` 与用户超大 `selections` 原子外置到会话侧车目录（零同步 FS）。 */
export async function offloadExtendedMessageBlobs(
  messagesDir: string,
  sessionId: string,
  messages: UnifiedMessage[],
  minBytes: number = OFFLOAD_EXTENDED_BLOB_MIN_BYTES,
): Promise<ExtendedOffloadResult> {
  if (!isSafeSessionId(sessionId)) {
    return { messages, replacements: new Map(), offloadedCards: 0, offloadedBytes: 0 };
  }
  if (!hasOffloadableExtendedBlobs(messages, minBytes)) {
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
      log.warn('messageStore', 'extended body sidecar write failed; keeping inline', { sessionId, messageId, field, ref }, err);
      return undefined;
    }
  };

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.kind === 'tool_call') {
      const doPatch = isOffloadableToolPatch(msg, minBytes);
      const doInput = isOffloadableToolInput(msg, minBytes);
      const doPrompt = isOffloadableToolTaskPrompt(msg, minBytes);
      if (!doPatch && !doInput && !doPrompt) continue;
      const content = msg.content;
      if (!content) continue;
      let nextContent: ToolCallContent | undefined;
      let cardBytes = 0;

      if (doPatch && typeof content.patch === 'string') {
        const payload = JSON.stringify(content.patch);
        const payloadBytes = Buffer.byteLength(payload, 'utf8');
        const ref = await writeBlob(payload, msg.id, 'patch');
        if (ref) {
          const stats =
            content.additions == null && content.deletions == null ? editChangeCounts(content) : null;
          const { patch: _omitted, ...rest } = nextContent ?? content;
          const patchRef: SidecarBlobRef = { kind: 'sidecar-blob', ref, bytes: payloadBytes };
          nextContent = {
            ...rest,
            patchRef,
            ...(stats ? { additions: stats.adds, deletions: stats.dels } : {}),
          };
          cardBytes += payloadBytes;
        }
      }

      if (doInput && typeof content.input === 'string') {
        const payload = JSON.stringify(content.input);
        const payloadBytes = Buffer.byteLength(payload, 'utf8');
        const ref = await writeBlob(payload, msg.id, 'input');
        if (ref) {
          const { input: _omitted, ...rest } = nextContent ?? content;
          const inputRef: SidecarBlobRef = { kind: 'sidecar-blob', ref, bytes: payloadBytes };
          nextContent = { ...rest, inputRef };
          cardBytes += payloadBytes;
        }
      }

      if (doPrompt && typeof content.taskPrompt === 'string') {
        const payload = JSON.stringify(content.taskPrompt);
        const payloadBytes = Buffer.byteLength(payload, 'utf8');
        const ref = await writeBlob(payload, msg.id, 'taskPrompt');
        if (ref) {
          const { taskPrompt: _omitted, ...rest } = nextContent ?? content;
          const taskPromptRef: SidecarBlobRef = { kind: 'sidecar-blob', ref, bytes: payloadBytes };
          nextContent = { ...rest, taskPromptRef };
          cardBytes += payloadBytes;
        }
      }

      if (!nextContent) continue;
      const slim: ToolCallMessage = { ...msg, content: nextContent };
      out ??= messages.slice();
      out[i] = slim;
      replacements.set(msg, slim);
      offloadedCards += 1;
      offloadedBytes += cardBytes;
    } else if (isOffloadableUserSelections(msg, minBytes) && msg.selections) {
      let payload: string | undefined;
      try {
        payload = JSON.stringify(msg.selections);
      } catch (err) {
        log.warn('messageStore', 'user selections sidecar stringify failed; keeping inline', { sessionId, messageId: msg.id }, err);
      }
      if (!payload) continue;
      const payloadBytes = Buffer.byteLength(payload, 'utf8');
      const ref = await writeBlob(payload, msg.id, 'selections');
      if (!ref) continue;
      const { selections: _omitted, ...rest } = msg;
      const pinLabel = deriveUserPinLabel(msg);
      const selectionSummaries = toSelectionSummaries(msg.selections);
      const selectionsRef: SidecarBlobRef = {
        kind: 'sidecar-blob',
        ref,
        bytes: payloadBytes,
        count: msg.selections.length,
      };
      const slim: UserMsg = {
        ...rest,
        selectionsRef,
        ...(selectionSummaries ? { selectionSummaries } : {}),
        selectionCount: msg.selections.length,
        ...(pinLabel ? { pinLabel } : {}),
      };
      out ??= messages.slice();
      out[i] = slim;
      replacements.set(msg, slim);
      offloadedCards += 1;
      offloadedBytes += payloadBytes;
    }
  }

  return {
    messages: out ?? messages,
    replacements,
    offloadedCards,
    offloadedBytes,
  };
}

/** 桌面传输投影：对尚未落盘外置的存量扩展大字段打 `__inline__` 延迟标记，保留行统计与轻摘要。 */
export function projectExtendedBlobsForDesktop(
  messages: readonly UnifiedMessage[],
  minBytes: number = OFFLOAD_EXTENDED_BLOB_MIN_BYTES,
): UnifiedMessage[] {
  let out: UnifiedMessage[] | undefined;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.kind === 'tool_call') {
      const doPatch = isOffloadableToolPatch(msg, minBytes);
      const doInput = isOffloadableToolInput(msg, minBytes);
      const doPrompt = isOffloadableToolTaskPrompt(msg, minBytes);
      if (!doPatch && !doInput && !doPrompt) continue;
      let nextContent: ToolCallContent = msg.content ?? {};
      if (doPatch && typeof msg.content?.patch === 'string') {
        const stats =
          nextContent.additions == null && nextContent.deletions == null ? editChangeCounts(msg.content) : null;
        const { patch: _omitted, ...rest } = nextContent;
        nextContent = {
          ...rest,
          patchRef: {
            kind: 'sidecar-blob',
            ref: INLINE_DEFERRED_BODY_REF,
            bytes: Buffer.byteLength(msg.content.patch, 'utf8'),
          },
          ...(stats ? { additions: stats.adds, deletions: stats.dels } : {}),
        };
      }
      if (doInput && typeof msg.content?.input === 'string') {
        const { input: _omitted, ...rest } = nextContent;
        nextContent = {
          ...rest,
          inputRef: {
            kind: 'sidecar-blob',
            ref: INLINE_DEFERRED_BODY_REF,
            bytes: Buffer.byteLength(msg.content.input, 'utf8'),
          },
        };
      }
      if (doPrompt && typeof msg.content?.taskPrompt === 'string') {
        const { taskPrompt: _omitted, ...rest } = nextContent;
        nextContent = {
          ...rest,
          taskPromptRef: {
            kind: 'sidecar-blob',
            ref: INLINE_DEFERRED_BODY_REF,
            bytes: Buffer.byteLength(msg.content.taskPrompt, 'utf8'),
          },
        };
      }
      out ??= messages.slice();
      out[i] = { ...msg, content: nextContent };
    } else if (isOffloadableUserSelections(msg, minBytes) && msg.selections) {
      const { selections: _omitted, ...rest } = msg;
      const pinLabel = deriveUserPinLabel(msg);
      const selectionSummaries = toSelectionSummaries(msg.selections);
      out ??= messages.slice();
      out[i] = {
        ...rest,
        selectionsRef: {
          kind: 'sidecar-blob',
          ref: INLINE_DEFERRED_BODY_REF,
          bytes: estimateSelectionsBytes(msg.selections),
          count: msg.selections.length,
        },
        ...(selectionSummaries ? { selectionSummaries } : {}),
        selectionCount: msg.selections.length,
        ...(pinLabel ? { pinLabel } : {}),
      };
    }
  }
  return out ?? (messages as UnifiedMessage[]);
}

export async function resolveExtendedToolBlobsAsync(
  messagesDir: string,
  sessionId: string,
  content: ToolCallContent,
): Promise<ExtendedToolBlobs> {
  let patch = content.patch;
  if (patch === undefined && isSidecarBlobRef(content.patchRef) && isSafeSidecarRef(content.patchRef.ref)) {
    const raw = await readSidecarJsonAsync(messagesDir, sessionId, content.patchRef.ref, 'extended body sidecar read failed');
    if (typeof raw === 'string') patch = raw;
  }
  let input = content.input;
  if (input === undefined && isSidecarBlobRef(content.inputRef) && isSafeSidecarRef(content.inputRef.ref)) {
    const raw = await readSidecarJsonAsync(messagesDir, sessionId, content.inputRef.ref, 'extended body sidecar read failed');
    if (typeof raw === 'string') input = raw;
  }
  let taskPrompt = content.taskPrompt;
  if (taskPrompt === undefined && isSidecarBlobRef(content.taskPromptRef) && isSafeSidecarRef(content.taskPromptRef.ref)) {
    const raw = await readSidecarJsonAsync(messagesDir, sessionId, content.taskPromptRef.ref, 'extended body sidecar read failed');
    if (typeof raw === 'string') taskPrompt = raw;
  }
  return {
    ...(patch !== undefined ? { patch } : {}),
    ...(input !== undefined ? { input } : {}),
    ...(taskPrompt !== undefined ? { taskPrompt } : {}),
  };
}

export function resolveExtendedToolBlobsWithReaderSync(
  readJsonSync: (ref: string) => unknown,
  content: ToolCallContent,
): ExtendedToolBlobs {
  let patch = content.patch;
  if (patch === undefined && isSidecarBlobRef(content.patchRef) && isSafeSidecarRef(content.patchRef.ref)) {
    const raw = readJsonSync(content.patchRef.ref);
    if (typeof raw === 'string') patch = raw;
  }
  let input = content.input;
  if (input === undefined && isSidecarBlobRef(content.inputRef) && isSafeSidecarRef(content.inputRef.ref)) {
    const raw = readJsonSync(content.inputRef.ref);
    if (typeof raw === 'string') input = raw;
  }
  let taskPrompt = content.taskPrompt;
  if (taskPrompt === undefined && isSidecarBlobRef(content.taskPromptRef) && isSafeSidecarRef(content.taskPromptRef.ref)) {
    const raw = readJsonSync(content.taskPromptRef.ref);
    if (typeof raw === 'string') taskPrompt = raw;
  }
  return {
    ...(patch !== undefined ? { patch } : {}),
    ...(input !== undefined ? { input } : {}),
    ...(taskPrompt !== undefined ? { taskPrompt } : {}),
  };
}

/** 异步还原单条用户消息的外置 `selections`（供 `undoToMessage` 与 `session:message-body-get`）。 */
export async function hydrateUserSelectionsAsync(
  messagesDir: string,
  sessionId: string,
  msg: UserMsg,
): Promise<ChatSelection[] | undefined> {
  if (msg.selections && msg.selections.length > 0) return msg.selections;
  if (isSidecarBlobRef(msg.selectionsRef) && isSafeSidecarRef(msg.selectionsRef.ref)) {
    const raw = await readSidecarJsonAsync(messagesDir, sessionId, msg.selectionsRef.ref, 'extended body sidecar read failed');
    if (Array.isArray(raw)) return raw as ChatSelection[];
  }
  return undefined;
}

/** 优先经 MessageStore 水合单条用户选区（供分支预算吃紧的协调器零分支委托）。 */
export function hydrateUserSelectionsFromStore(
  store: { hydrateUserSelectionsAsync?: (sessionId: string, msg: UserMsg) => Promise<ChatSelection[] | undefined> },
  messagesDir: string,
  sessionId: string,
  msg: UserMsg,
): Promise<ChatSelection[] | undefined> {
  if (typeof store.hydrateUserSelectionsAsync === 'function') {
    return store.hydrateUserSelectionsAsync(sessionId, msg);
  }
  return hydrateUserSelectionsAsync(messagesDir, sessionId, msg);
}

/** 同步还原单条用户消息的外置 `selections`（复用调用方已登记的同步 reader）。 */
export function hydrateUserSelectionsWithReaderSync(
  readJsonSync: (ref: string) => unknown,
  msg: UserMsg,
): ChatSelection[] | undefined {
  if (msg.selections && msg.selections.length > 0) return msg.selections;
  if (isSidecarBlobRef(msg.selectionsRef) && isSafeSidecarRef(msg.selectionsRef.ref)) {
    const raw = readJsonSync(msg.selectionsRef.ref);
    if (Array.isArray(raw)) return raw as ChatSelection[];
  }
  return undefined;
}

/** 统一单条消息正文水合：覆盖工具卡全部侧车字段、用户选区及超大文本无损回读。 */
export async function resolveMessageBodyAsync(
  messagesDir: string,
  sessionId: string,
  messages: readonly UnifiedMessage[],
  messageId: string,
  storeRev: number,
): Promise<MessageBodyResult | undefined> {
  const msg = messages.find((m) => m.id === messageId);
  if (!msg) return undefined;
  if (msg.kind === 'tool_call') {
    const c = msg.content;
    const body: MessageBodyPayload = {};
    if (c) {
      let diff = c.diff;
      if (
        diff &&
        diff.oldText === undefined &&
        diff.newText === undefined &&
        isSidecarBlobRef(c.diffRef) &&
        isSafeSidecarRef(c.diffRef.ref)
      ) {
        diff = asValidToolDiff(await readSidecarJsonAsync(messagesDir, sessionId, c.diffRef.ref, 'extended body sidecar read failed')) ?? diff;
      }
      if (diff) body.diff = diff;

      let text = c.text;
      if (text === undefined && isSidecarBlobRef(c.textRef) && isSafeSidecarRef(c.textRef.ref)) {
        const raw = await readSidecarJsonAsync(messagesDir, sessionId, c.textRef.ref, 'extended body sidecar read failed');
        if (typeof raw === 'string') text = raw;
      }
      if (text !== undefined) body.text = text;

      let command = c.command;
      if (isSidecarBlobRef(c.commandRef) && isSafeSidecarRef(c.commandRef.ref)) {
        const raw = await readSidecarJsonAsync(messagesDir, sessionId, c.commandRef.ref, 'extended body sidecar read failed');
        if (typeof raw === 'string') command = raw;
      }
      if (command !== undefined) body.command = command;

      const ext = await resolveExtendedToolBlobsAsync(messagesDir, sessionId, c);
      if (ext.patch !== undefined) body.patch = ext.patch;
      if (ext.input !== undefined) body.input = ext.input;
      if (ext.taskPrompt !== undefined) body.taskPrompt = ext.taskPrompt;

      let transcript = c.progress?.transcript;
      if ((!transcript || transcript.length === 0) && isSafeSidecarRef(c.progress?.transcriptRef)) {
        const raw = await readSidecarJsonAsync(messagesDir, sessionId, c.progress.transcriptRef, 'extended body sidecar read failed');
        if (Array.isArray(raw)) transcript = raw as SubagentTranscriptEntry[];
      }
      if (transcript && transcript.length > 0) body.transcript = transcript;
      if (c.progress?.events && c.progress.events.length > 0) body.events = c.progress.events;
      if (Array.isArray(c.progress?.tail) && c.progress.tail.length > 0) body.tail = c.progress.tail;
      if (c.skillProposals && Array.isArray(c.skillProposals.items) && c.skillProposals.items.length > 0) {
        body.skillProposals = c.skillProposals;
      }
      if (c.findings) body.findings = c.findings;
      if (c.workflow) body.workflow = c.workflow;
      if (c.monitor) body.monitor = c.monitor;
      if (Array.isArray(c.images) && c.images.length > 0) body.images = c.images;
    }
    if (msg.locations && msg.locations.length > 0) body.locations = msg.locations;
    return { sessionId, storeRev, messageId, kind: msg.kind, body };
  }
  if (msg.kind === 'user') {
    const selections = await hydrateUserSelectionsAsync(messagesDir, sessionId, msg);
    let text = msg.text;
    if (!text && isSidecarBlobRef(msg.bodyRef) && isSafeSidecarRef(msg.bodyRef.ref)) {
      const raw = await readSidecarJsonAsync(messagesDir, sessionId, msg.bodyRef.ref, 'extended body sidecar read failed');
      if (typeof raw === 'string') text = raw;
    }
    return {
      sessionId,
      storeRev,
      messageId,
      kind: msg.kind,
      body: {
        text,
        ...(selections ? { selections } : {}),
        ...(msg.raceResult ? { raceResult: msg.raceResult } : {}),
      },
    };
  }
  if (msg.kind === 'text' || msg.kind === 'thinking') {
    let text = msg.text;
    if (!text && isSidecarBlobRef(msg.bodyRef) && isSafeSidecarRef(msg.bodyRef.ref)) {
      const raw = await readSidecarJsonAsync(messagesDir, sessionId, msg.bodyRef.ref, 'extended body sidecar read failed');
      if (typeof raw === 'string') text = raw;
    }
    return { sessionId, storeRev, messageId, kind: msg.kind, body: { text } };
  }
  if (msg.kind === 'race_result') {
    let text = msg.text;
    if (!text && isSidecarBlobRef(msg.bodyRef) && isSafeSidecarRef(msg.bodyRef.ref)) {
      const raw = await readSidecarJsonAsync(messagesDir, sessionId, msg.bodyRef.ref, 'extended body sidecar read failed');
      if (typeof raw === 'string') text = raw;
    }
    return {
      sessionId,
      storeRev,
      messageId,
      kind: msg.kind,
      body: { text, raceResult: msg.raceResult },
    };
  }
  if (msg.kind === 'plan') {
    return { sessionId, storeRev, messageId, kind: msg.kind, body: { planEntries: msg.entries } };
  }
  if (msg.kind === 'error') {
    let text = msg.message;
    if (isSidecarBlobRef(msg.bodyRef) && isSafeSidecarRef(msg.bodyRef.ref)) {
      const raw = await readSidecarJsonAsync(messagesDir, sessionId, msg.bodyRef.ref, 'extended body sidecar read failed');
      if (typeof raw === 'string') text = raw;
    }
    return {
      sessionId,
      storeRev,
      messageId,
      kind: msg.kind,
      body: {
        text,
        ...(msg.detail ? { errorDetail: msg.detail } : {}),
      },
    };
  }
  if (msg.kind === 'system') {
    let text = msg.text;
    if (isSidecarBlobRef(msg.bodyRef) && isSafeSidecarRef(msg.bodyRef.ref)) {
      const raw = await readSidecarJsonAsync(messagesDir, sessionId, msg.bodyRef.ref, 'extended body sidecar read failed');
      if (typeof raw === 'string') text = raw;
    }
    return {
      sessionId,
      storeRev,
      messageId,
      kind: msg.kind,
      body: {
        text,
        ...(msg.detail !== undefined ? { systemDetail: msg.detail } : {}),
      },
    };
  }
  if (msg.kind === 'permission') {
    let text = msg.body;
    if (isSidecarBlobRef(msg.bodyRef) && isSafeSidecarRef(msg.bodyRef.ref)) {
      const raw = await readSidecarJsonAsync(messagesDir, sessionId, msg.bodyRef.ref, 'extended body sidecar read failed');
      if (typeof raw === 'string') text = raw;
    }
    const previewImage = msg.browserAction?.previewImage ?? msg.computerAction?.previewImage;
    return {
      sessionId,
      storeRev,
      messageId,
      kind: msg.kind,
      body: {
        ...(text !== undefined ? { text } : {}),
        ...(previewImage ? { previewImage } : {}),
        ...(Array.isArray(msg.options) && msg.options.length > 0 ? { options: msg.options } : {}),
      },
    };
  }
  if (msg.kind === 'ask_user') {
    let text = msg.body;
    if (isSidecarBlobRef(msg.bodyRef) && isSafeSidecarRef(msg.bodyRef.ref)) {
      const raw = await readSidecarJsonAsync(messagesDir, sessionId, msg.bodyRef.ref, 'extended body sidecar read failed');
      if (typeof raw === 'string') text = raw;
    }
    return {
      sessionId,
      storeRev,
      messageId,
      kind: msg.kind,
      body: {
        ...(text !== undefined ? { text } : {}),
        question: msg.question,
        ...(Array.isArray(msg.options) && msg.options.length > 0 ? { options: msg.options } : {}),
      },
    };
  }
  return { sessionId, storeRev, messageId, kind: msg.kind, body: {} };
}

/** 异步全量还原外置的 tool blobs（diff/text/patch/input/taskPrompt）与 user.selections（供导出等全量消费路径）。 */
export async function hydrateExtendedSidecarsAsync(
  messagesDir: string,
  sessionId: string,
  messages: readonly UnifiedMessage[],
): Promise<UnifiedMessage[]> {
  if (!isSafeSessionId(sessionId)) return messages as UnifiedMessage[];
  let out: UnifiedMessage[] | undefined;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.kind === 'tool_call' && msg.content) {
      const c = msg.content;
      const needDiff =
        Boolean(c.diff && c.diff.oldText === undefined && c.diff.newText === undefined) &&
        isSidecarBlobRef(c.diffRef) &&
        isSafeSidecarRef(c.diffRef.ref);
      const needText = c.text === undefined && isSidecarBlobRef(c.textRef) && isSafeSidecarRef(c.textRef.ref);
      const needPatch = c.patch === undefined && isSidecarBlobRef(c.patchRef) && isSafeSidecarRef(c.patchRef.ref);
      const needInput = c.input === undefined && isSidecarBlobRef(c.inputRef) && isSafeSidecarRef(c.inputRef.ref);
      const needPrompt =
        c.taskPrompt === undefined && isSidecarBlobRef(c.taskPromptRef) && isSafeSidecarRef(c.taskPromptRef.ref);
      if (!needDiff && !needText && !needPatch && !needInput && !needPrompt) continue;

      let nextContent: ToolCallContent = { ...c };
      let changed = false;
      if (needDiff && c.diffRef) {
        const diff = asValidToolDiff(await readSidecarJsonAsync(messagesDir, sessionId, c.diffRef.ref, 'extended body sidecar read failed'));
        if (diff) {
          const { diffRef: _d, ...rest } = nextContent;
          nextContent = { ...rest, diff };
          changed = true;
        }
      }
      if (needText && c.textRef) {
        const text = await readSidecarJsonAsync(messagesDir, sessionId, c.textRef.ref, 'extended body sidecar read failed');
        if (typeof text === 'string') {
          const { textRef: _t, ...rest } = nextContent;
          nextContent = { ...rest, text };
          changed = true;
        }
      }
      if (needPatch && c.patchRef) {
        const patch = await readSidecarJsonAsync(messagesDir, sessionId, c.patchRef.ref, 'extended body sidecar read failed');
        if (typeof patch === 'string') {
          const { patchRef: _p, ...rest } = nextContent;
          nextContent = { ...rest, patch };
          changed = true;
        }
      }
      if (needInput && c.inputRef) {
        const input = await readSidecarJsonAsync(messagesDir, sessionId, c.inputRef.ref, 'extended body sidecar read failed');
        if (typeof input === 'string') {
          const { inputRef: _i, ...rest } = nextContent;
          nextContent = { ...rest, input };
          changed = true;
        }
      }
      if (needPrompt && c.taskPromptRef) {
        const taskPrompt = await readSidecarJsonAsync(messagesDir, sessionId, c.taskPromptRef.ref, 'extended body sidecar read failed');
        if (typeof taskPrompt === 'string') {
          const { taskPromptRef: _tp, ...rest } = nextContent;
          nextContent = { ...rest, taskPrompt };
          changed = true;
        }
      }
      if (changed) {
        out ??= messages.slice();
        out[i] = { ...msg, content: nextContent };
      }
    } else if (
      msg.kind === 'user' &&
      !msg.selections?.length &&
      isSidecarBlobRef(msg.selectionsRef) &&
      isSafeSidecarRef(msg.selectionsRef.ref)
    ) {
      const selections = await hydrateUserSelectionsAsync(messagesDir, sessionId, msg);
      if (selections && selections.length > 0) {
        const { selectionsRef: _sr, ...rest } = msg;
        out ??= messages.slice();
        out[i] = { ...rest, selections };
      }
    }
  }
  return out ?? (messages as UnifiedMessage[]);
}

/** 同步全量还原外置的 tool blobs（diff/text/patch/input/taskPrompt）与 user.selections（供交接/fork/撤销重放/同步导出）。 */
export function hydrateExtendedSidecarsSync(
  sessionId: string,
  messages: readonly UnifiedMessage[],
  readSync: (ref: string) => unknown,
): UnifiedMessage[] {
  if (!isSafeSessionId(sessionId)) return messages as UnifiedMessage[];
  let out: UnifiedMessage[] | undefined;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.kind === 'tool_call' && msg.content) {
      const c = msg.content;
      const needDiff =
        Boolean(c.diff && c.diff.oldText === undefined && c.diff.newText === undefined) &&
        isSidecarBlobRef(c.diffRef) &&
        isSafeSidecarRef(c.diffRef.ref);
      const needText = c.text === undefined && isSidecarBlobRef(c.textRef) && isSafeSidecarRef(c.textRef.ref);
      const needPatch = c.patch === undefined && isSidecarBlobRef(c.patchRef) && isSafeSidecarRef(c.patchRef.ref);
      const needInput = c.input === undefined && isSidecarBlobRef(c.inputRef) && isSafeSidecarRef(c.inputRef.ref);
      const needPrompt =
        c.taskPrompt === undefined && isSidecarBlobRef(c.taskPromptRef) && isSafeSidecarRef(c.taskPromptRef.ref);
      if (!needDiff && !needText && !needPatch && !needInput && !needPrompt) continue;

      let nextContent: ToolCallContent = { ...c };
      let changed = false;
      if (needDiff && c.diffRef) {
        const diff = asValidToolDiff(readSync(c.diffRef.ref));
        if (diff) {
          const { diffRef: _d, ...rest } = nextContent;
          nextContent = { ...rest, diff };
          changed = true;
        }
      }
      if (needText && c.textRef) {
        const text = readSync(c.textRef.ref);
        if (typeof text === 'string') {
          const { textRef: _t, ...rest } = nextContent;
          nextContent = { ...rest, text };
          changed = true;
        }
      }
      if (needPatch && c.patchRef) {
        const patch = readSync(c.patchRef.ref);
        if (typeof patch === 'string') {
          const { patchRef: _p, ...rest } = nextContent;
          nextContent = { ...rest, patch };
          changed = true;
        }
      }
      if (needInput && c.inputRef) {
        const input = readSync(c.inputRef.ref);
        if (typeof input === 'string') {
          const { inputRef: _i, ...rest } = nextContent;
          nextContent = { ...rest, input };
          changed = true;
        }
      }
      if (needPrompt && c.taskPromptRef) {
        const taskPrompt = readSync(c.taskPromptRef.ref);
        if (typeof taskPrompt === 'string') {
          const { taskPromptRef: _tp, ...rest } = nextContent;
          nextContent = { ...rest, taskPrompt };
          changed = true;
        }
      }
      if (changed) {
        out ??= messages.slice();
        out[i] = { ...msg, content: nextContent };
      }
    } else if (
      msg.kind === 'user' &&
      !msg.selections?.length &&
      isSidecarBlobRef(msg.selectionsRef) &&
      isSafeSidecarRef(msg.selectionsRef.ref)
    ) {
      const selections = hydrateUserSelectionsWithReaderSync(readSync, msg);
      if (selections && selections.length > 0) {
        const { selectionsRef: _sr, ...rest } = msg;
        out ??= messages.slice();
        out[i] = { ...rest, selections };
      }
    }
  }
  return out ?? (messages as UnifiedMessage[]);
}
