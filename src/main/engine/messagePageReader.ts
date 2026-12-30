/**
 * messagePageReader — 热冷统一消息分页、按需正文读取与冷态存在性查询（全异步零同步 FS）。
 *
 * 红线不变量：
 *  1. 单页硬上限 `min(req.maxBytes, MESSAGE_PAGE_MAX_BYTES)`（512 KiB），同时满足
 *     `Buffer.byteLength(JSON.stringify(result), 'utf8') <= maxBytes` 与 `samplePayloadBytes(result).bytes <= maxBytes`；
 *  2. `direction === 'anchor'` 未命中目标 id 必须显式抛 `MessagePageError('ANCHOR_NOT_FOUND')`，严禁静默回退尾部；
 *  3. 超大单条消息通过 `bodyRef` 延迟占位而非丢消息，客户端经 `session:message-body-get` 无损回读全文；
 *  4. 冷会话优先走 `<sessionId>.idx.json` 局部字节切片，回退 `readMessagesColdAsync`，绝不触发同步读盘或常驻污染。
 */

import { samplePayloadBytes } from '@shared/channelPerfPolicy';
import {
  MESSAGE_PAGE_DEFAULT_LIMIT,
  MESSAGE_PAGE_MAX_BYTES,
  MessagePageError,
  type MessageBodyResult,
  type MessagePageDirection,
  type MessagePageRequest,
  type MessagePageResult,
} from '@shared/messagePage';
import { toSelectionSummaries } from '@shared/selectionChips';
import { cutText } from '@shared/text';
import type { SidecarBlobRef, ToolCallContent, UnifiedMessage } from '@shared/types';

import {
  deriveUserPinLabel,
  INLINE_DEFERRED_BODY_REF,
  resolveMessageBodyAsync,
} from './messageBodySidecar';
import {
  coldIndexFileForSnapshot,
  readColdSliceByOffsetsAsync,
  readValidColdIndexAsync,
  type ColdMessageIndexItem,
} from './messageColdIndex';
import { projectMessagesForDesktop } from './transcriptSidecar';

const MIN_PAGE_MAX_BYTES = 4 * 1024;
const MAX_PAGE_LIMIT = 200;

export interface ColdReadToken {
  readonly abortedByDelete: boolean;
  done(): void;
}

/** 活跃冷读令牌注册表：跟踪在途冷分页/冷索引/存在性读并在会话删除时原子标废，零分支侵入 MessageStore。 */
export class ColdReadTokenRegistry {
  private readonly active = new Map<string, Set<{ abortedByDelete: boolean }>>();

  begin(sessionId: string, initiallyDeleting: boolean, onEmpty?: () => void): ColdReadToken {
    const token = { abortedByDelete: initiallyDeleting };
    let set = this.active.get(sessionId);
    if (!set) {
      set = new Set();
      this.active.set(sessionId, set);
    }
    set.add(token);
    return {
      get abortedByDelete(): boolean {
        return token.abortedByDelete;
      },
      done: () => {
        const cur = this.active.get(sessionId);
        if (!cur) return;
        cur.delete(token);
        if (cur.size === 0) {
          this.active.delete(sessionId);
          onEmpty?.();
        }
      },
    };
  }

  abort(sessionId: string): void {
    const set = this.active.get(sessionId);
    if (!set) return;
    for (const token of set) token.abortedByDelete = true;
  }

  has(sessionId: string): boolean {
    return (this.active.get(sessionId)?.size ?? 0) > 0;
  }
}

export interface MessagePageHost {
  readonly messagesDir: () => string;
  readonly snapshotFile: (sessionId: string) => string;
  readonly journalFile: (sessionId: string) => string;
  readonly isDeleting: (sessionId: string) => boolean;
  readonly deleteGenOf?: (sessionId: string) => number;
  readonly stateGenOf?: (sessionId: string) => number;
  readonly hasPendingEvict?: (sessionId: string) => boolean;
  readonly revFloorOf?: (sessionId: string) => number;
  readonly awaitPendingEvict?: (sessionId: string) => Promise<void>;
  readonly beginColdRead?: (sessionId: string) => { readonly abortedByDelete: boolean; done: () => void };
  readonly peekResident: (sessionId: string) => { messages: readonly UnifiedMessage[]; rev: number } | undefined;
  readonly readMessagesColdAsync: (
    sessionId: string,
  ) => Promise<{ messages: UnifiedMessage[]; stamp: string; resident: boolean; degraded?: boolean }>;
}

interface IndexedMeta {
  readonly id: string;
  readonly turnId: number;
}

interface NormalizedPageReq {
  readonly direction: MessagePageDirection;
  readonly cursorId?: string;
  readonly anchorId?: string;
  readonly limit: number;
  readonly maxBytes: number;
}

function normalizePageRequest(req?: MessagePageRequest): NormalizedPageReq {
  const direction: MessagePageDirection = req?.direction ?? 'tail';
  const rawLimit = req?.limit ?? MESSAGE_PAGE_DEFAULT_LIMIT;
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(rawLimit)))
    : MESSAGE_PAGE_DEFAULT_LIMIT;
  const rawMaxBytes = req?.maxBytes ?? MESSAGE_PAGE_MAX_BYTES;
  const maxBytes = Number.isFinite(rawMaxBytes)
    ? Math.max(MIN_PAGE_MAX_BYTES, Math.min(MESSAGE_PAGE_MAX_BYTES, Math.floor(rawMaxBytes)))
    : MESSAGE_PAGE_MAX_BYTES;
  return {
    direction,
    cursorId: req?.cursorId,
    anchorId: req?.anchorId,
    limit,
    maxBytes,
  };
}

function resolveRangeFromMeta(
  items: readonly IndexedMeta[],
  req: NormalizedPageReq,
): { startIndex: number; endIndex: number; focusIndex: number } {
  const total = items.length;
  if (total === 0) {
    if (req.direction === 'anchor') {
      throw new MessagePageError('ANCHOR_NOT_FOUND', `Anchor message not found: ${req.anchorId ?? ''}`);
    }
    if ((req.direction === 'before' || req.direction === 'after') && req.cursorId) {
      throw new MessagePageError('CURSOR_NOT_FOUND', `Cursor message not found: ${req.cursorId}`);
    }
    return { startIndex: 0, endIndex: 0, focusIndex: -1 };
  }

  let startIndex = 0;
  let endIndex = total;
  let focusIndex = total - 1;

  if (req.direction === 'anchor') {
    const anchorId = req.anchorId;
    const anchorIdx = anchorId ? items.findIndex((item) => item.id === anchorId) : -1;
    if (anchorIdx < 0) {
      throw new MessagePageError('ANCHOR_NOT_FOUND', `Anchor message not found: ${anchorId ?? ''}`);
    }
    focusIndex = anchorIdx;
    const half = Math.floor(req.limit / 2);
    startIndex = Math.max(0, anchorIdx - half);
    endIndex = Math.min(total, startIndex + req.limit);
    startIndex = Math.max(0, endIndex - req.limit);
  } else if (req.direction === 'before') {
    let cursorIdx = total;
    if (req.cursorId) {
      cursorIdx = items.findIndex((item) => item.id === req.cursorId);
      if (cursorIdx < 0) {
        throw new MessagePageError('CURSOR_NOT_FOUND', `Cursor message not found: ${req.cursorId}`);
      }
    }
    endIndex = cursorIdx;
    startIndex = Math.max(0, endIndex - req.limit);
    focusIndex = Math.max(0, endIndex - 1);
  } else if (req.direction === 'after') {
    let cursorIdx = -1;
    if (req.cursorId) {
      cursorIdx = items.findIndex((item) => item.id === req.cursorId);
      if (cursorIdx < 0) {
        throw new MessagePageError('CURSOR_NOT_FOUND', `Cursor message not found: ${req.cursorId}`);
      }
    }
    startIndex = Math.min(total, cursorIdx + 1);
    endIndex = Math.min(total, startIndex + req.limit);
    focusIndex = Math.min(total - 1, startIndex);
  } else {
    endIndex = total;
    startIndex = Math.max(0, total - req.limit);
    focusIndex = total - 1;
  }

  // 对齐回合边界（不越界、最多温和扩展 24 条避免超巨型单回合读穿）。
  // `direction === 'after'` 绝不向 cursor 左侧回扩，否则会与已加载页重叠并在超预算裁尾时陷入原地死循环。
  const maxTurnExpand = 24;
  if (req.direction !== 'after' && startIndex > 0 && startIndex < endIndex) {
    const startTurn = items[startIndex]!.turnId;
    if (startTurn > 0) {
      let expanded = 0;
      while (startIndex > 0 && expanded < maxTurnExpand && items[startIndex - 1]!.turnId === startTurn) {
        startIndex -= 1;
        expanded += 1;
      }
    }
  }
  if (
    (req.direction === 'after' || req.direction === 'anchor') &&
    endIndex < total &&
    startIndex < endIndex
  ) {
    const endTurn = items[endIndex - 1]!.turnId;
    if (endTurn > 0) {
      let expanded = 0;
      while (endIndex < total && expanded < maxTurnExpand && items[endIndex]!.turnId === endTurn) {
        endIndex += 1;
        expanded += 1;
      }
    }
  }

  return { startIndex, endIndex, focusIndex };
}

function makeInlineRef(bytes: number, count?: number): SidecarBlobRef {
  return {
    kind: 'sidecar-blob',
    ref: INLINE_DEFERRED_BODY_REF,
    bytes: Math.max(0, Math.floor(bytes)),
    ...(count !== undefined ? { count } : {}),
  };
}

function deferMessagePayloadForPage(msg: UnifiedMessage): { next: UnifiedMessage; changed: boolean } {
  if (msg.kind === 'user') {
    let changed = false;
    let next = msg;
    if (next.selections && next.selections.length > 0) {
      const { selections, ...rest } = next;
      const pinLabel = deriveUserPinLabel(next);
      const selectionSummaries = toSelectionSummaries(selections);
      next = {
        ...rest,
        selectionsRef: makeInlineRef(Buffer.byteLength(JSON.stringify(selections), 'utf8'), selections.length),
        ...(selectionSummaries ? { selectionSummaries } : {}),
        selectionCount: selections.length,
        ...(pinLabel ? { pinLabel } : {}),
      };
      changed = true;
    }
    if (next.selectionSummaries && next.selectionSummaries.length > 0) {
      const summaryBytes = Buffer.byteLength(JSON.stringify(next.selectionSummaries), 'utf8');
      if (summaryBytes > 1024) {
        const { selectionSummaries: _dropSummaries, ...rest } = next;
        const pinLabel = deriveUserPinLabel(next);
        next = {
          ...rest,
          selectionsRef: next.selectionsRef ?? makeInlineRef(summaryBytes, next.selectionCount ?? next.selectionSummaries.length),
          selectionCount: next.selectionCount ?? next.selectionSummaries.length,
          ...(pinLabel ? { pinLabel } : {}),
        };
        changed = true;
      }
    }
    if (typeof next.text === 'string' && next.text.length > 0) {
      const pinLabel = deriveUserPinLabel(next);
      next = {
        ...next,
        text: '',
        ...(pinLabel ? { pinLabel } : {}),
        bodyRef: makeInlineRef(Buffer.byteLength(next.text, 'utf8')),
      };
      changed = true;
    }
    const legacyRr = next.raceResult;
    if (
      legacyRr &&
      ((typeof legacyRr.finalPlan === 'string' && legacyRr.finalPlan.length > 0) ||
        (typeof legacyRr.auditSummary === 'string' && legacyRr.auditSummary.length > 0) ||
        (typeof legacyRr.prompt === 'string' && legacyRr.prompt.length > 512))
    ) {
      const rrBytes = Buffer.byteLength(JSON.stringify(legacyRr), 'utf8');
      const { finalPlan: _dropFp, auditSummary: _dropAs, ...restRr } = legacyRr;
      next = {
        ...next,
        raceResult: {
          ...restRr,
          prompt: typeof legacyRr.prompt === 'string' ? cutText(legacyRr.prompt, 512) : legacyRr.prompt,
        },
        bodyRef: makeInlineRef((next.bodyRef?.bytes ?? 0) + rrBytes),
      };
      changed = true;
    }
    return { next, changed };
  }
  if (msg.kind === 'text' || msg.kind === 'thinking') {
    if (typeof msg.text !== 'string' || msg.text.length === 0) return { next: msg, changed: false };
    return {
      next: {
        ...msg,
        text: '',
        bodyRef: makeInlineRef(Buffer.byteLength(msg.text, 'utf8')),
      },
      changed: true,
    };
  }
  if (msg.kind === 'race_result') {
    let changed = false;
    let next = msg;
    let deferredBytes = 0;
    if (typeof next.text === 'string' && next.text.length > 0) {
      deferredBytes += Buffer.byteLength(next.text, 'utf8');
      next = { ...next, text: '' };
      changed = true;
    }
    const rr = next.raceResult;
    if (
      rr &&
      ((typeof rr.finalPlan === 'string' && rr.finalPlan.length > 0) ||
        (typeof rr.auditSummary === 'string' && rr.auditSummary.length > 0) ||
        (typeof rr.prompt === 'string' && rr.prompt.length > 512))
    ) {
      deferredBytes += Buffer.byteLength(JSON.stringify(rr), 'utf8');
      const { finalPlan: _dropFp, auditSummary: _dropAs, ...restRr } = rr;
      next = {
        ...next,
        raceResult: {
          ...restRr,
          prompt: typeof rr.prompt === 'string' ? cutText(rr.prompt, 512) : rr.prompt,
        },
      };
      changed = true;
    }
    if (changed) {
      next = { ...next, bodyRef: makeInlineRef(deferredBytes) };
    }
    return { next, changed };
  }
  if (msg.kind === 'plan') {
    if (!Array.isArray(msg.entries) || msg.entries.length === 0) return { next: msg, changed: false };
    return {
      next: {
        ...msg,
        entries: [],
        bodyRef: makeInlineRef(Buffer.byteLength(JSON.stringify(msg.entries), 'utf8'), msg.entries.length),
      },
      changed: true,
    };
  }
  if (msg.kind === 'tool_call') {
    const c = msg.content;
    let nextContent: ToolCallContent | undefined = c ? { ...c } : undefined;
    let nextLocations = msg.locations;
    let changed = false;
    let bodyRefBytes = 0;
    if (nextContent) {
      if (typeof nextContent.text === 'string' && nextContent.text.length > 0) {
        const bytes = Buffer.byteLength(nextContent.text, 'utf8');
        const { text: _drop, ...rest } = nextContent;
        nextContent = { ...rest, textRef: makeInlineRef(bytes) };
        changed = true;
      }
      if (nextContent.diff && (nextContent.diff.oldText !== undefined || nextContent.diff.newText !== undefined)) {
        const bytes = Buffer.byteLength(JSON.stringify(nextContent.diff), 'utf8');
        nextContent = {
          ...nextContent,
          diff: { path: nextContent.diff.path },
          diffRef: makeInlineRef(bytes),
        };
        changed = true;
      }
      if (typeof nextContent.patch === 'string' && nextContent.patch.length > 0) {
        const bytes = Buffer.byteLength(nextContent.patch, 'utf8');
        const { patch: _drop, ...rest } = nextContent;
        nextContent = { ...rest, patchRef: makeInlineRef(bytes) };
        changed = true;
      }
      if (typeof nextContent.input === 'string' && nextContent.input.length > 0) {
        const bytes = Buffer.byteLength(nextContent.input, 'utf8');
        const { input: _drop, ...rest } = nextContent;
        nextContent = { ...rest, inputRef: makeInlineRef(bytes) };
        changed = true;
      }
      if (typeof nextContent.taskPrompt === 'string' && nextContent.taskPrompt.length > 0) {
        const bytes = Buffer.byteLength(nextContent.taskPrompt, 'utf8');
        const { taskPrompt: _drop, ...rest } = nextContent;
        nextContent = { ...rest, taskPromptRef: makeInlineRef(bytes) };
        changed = true;
      }
      if (nextContent.progress?.transcript?.length) {
        const count = nextContent.progress.transcript.length;
        const { transcript: _drop, ...restProgress } = nextContent.progress;
        nextContent = {
          ...nextContent,
          progress: { ...restProgress, transcriptRef: INLINE_DEFERRED_BODY_REF, transcriptCount: count },
        };
        changed = true;
      }
      if (nextContent.progress?.events?.length) {
        bodyRefBytes += Buffer.byteLength(JSON.stringify(nextContent.progress.events), 'utf8');
        const { events: _drop, ...restProgress } = nextContent.progress;
        nextContent = { ...nextContent, progress: restProgress };
        changed = true;
      }
      if (Array.isArray(nextContent.progress?.tail) && nextContent.progress.tail.length > 0) {
        bodyRefBytes += Buffer.byteLength(JSON.stringify(nextContent.progress.tail), 'utf8');
        const { tail: _drop, ...restProgress } = nextContent.progress;
        nextContent = { ...nextContent, progress: restProgress };
        changed = true;
      }
      if (
        nextContent.skillProposals &&
        Array.isArray(nextContent.skillProposals.items) &&
        nextContent.skillProposals.items.some((p) => typeof p.skillMd === 'string' && p.skillMd.length > 0)
      ) {
        bodyRefBytes += Buffer.byteLength(JSON.stringify(nextContent.skillProposals), 'utf8');
        nextContent = {
          ...nextContent,
          skillProposals: {
            ...nextContent.skillProposals,
            items: nextContent.skillProposals.items.map((p) => ({ ...p, skillMd: '' })),
          },
        };
        changed = true;
      }
      if (nextContent.findings) {
        bodyRefBytes += Buffer.byteLength(JSON.stringify(nextContent.findings), 'utf8');
        const { findings: _dropFindings, ...rest } = nextContent;
        nextContent = rest;
        changed = true;
      }
      if (nextContent.workflow) {
        bodyRefBytes += Buffer.byteLength(JSON.stringify(nextContent.workflow), 'utf8');
        const { workflow: _dropWorkflow, ...rest } = nextContent;
        nextContent = rest;
        changed = true;
      }
      if (nextContent.monitor) {
        bodyRefBytes += Buffer.byteLength(JSON.stringify(nextContent.monitor), 'utf8');
        const { monitor: _dropMonitor, ...rest } = nextContent;
        nextContent = rest;
        changed = true;
      }
      if (Array.isArray(nextContent.images) && nextContent.images.length > 0) {
        bodyRefBytes += Buffer.byteLength(JSON.stringify(nextContent.images), 'utf8');
        const { images: _dropImages, ...rest } = nextContent;
        nextContent = rest;
        changed = true;
      }
      if (typeof nextContent.command === 'string' && nextContent.command.length > 1024) {
        const bytes = Buffer.byteLength(nextContent.command, 'utf8');
        nextContent = {
          ...nextContent,
          command: cutText(nextContent.command, 1024),
          commandRef: makeInlineRef(bytes),
        };
        changed = true;
      }
    }
    if (nextLocations && nextLocations.length > 20) {
      bodyRefBytes += Buffer.byteLength(JSON.stringify(nextLocations), 'utf8');
      nextLocations = nextLocations.slice(0, 20);
      changed = true;
    }
    if (changed) {
      return {
        next: {
          ...msg,
          ...(nextContent ? { content: nextContent } : {}),
          ...(nextLocations !== msg.locations ? { locations: nextLocations } : {}),
          ...(bodyRefBytes > 0 ? { bodyRef: makeInlineRef(bodyRefBytes) } : {}),
        },
        changed: true,
      };
    }
    return { next: msg, changed: false };
  }
  if (msg.kind === 'permission') {
    let changed = false;
    let next = msg;
    let deferredBytes = 0;
    if (typeof next.body === 'string' && next.body.length > 0) {
      deferredBytes += Buffer.byteLength(next.body, 'utf8');
      next = { ...next, body: '' };
      changed = true;
    }
    if (next.browserAction?.previewImage) {
      deferredBytes += Buffer.byteLength(next.browserAction.previewImage, 'utf8');
      const { previewImage: _dropImg, ...restAction } = next.browserAction;
      next = { ...next, browserAction: restAction };
      changed = true;
    }
    if (next.computerAction?.previewImage) {
      deferredBytes += Buffer.byteLength(next.computerAction.previewImage, 'utf8');
      const { previewImage: _dropImg, ...restAction } = next.computerAction;
      next = { ...next, computerAction: restAction };
      changed = true;
    }
    if (changed) {
      return { next: { ...next, bodyRef: makeInlineRef(deferredBytes) }, changed: true };
    }
    return { next: msg, changed: false };
  }
  if (msg.kind === 'ask_user') {
    let changed = false;
    let next = msg;
    let deferredBytes = next.bodyRef?.bytes ?? 0;
    const isUnanswered = next.answeredOptionId === undefined;
    if (typeof next.body === 'string' && next.body.length > 0) {
      deferredBytes += Buffer.byteLength(next.body, 'utf8');
      next = { ...next, body: '' };
      changed = true;
    }
    // 未作答提问优先仅延迟 body（保留选项内联）；若去完 body 后单条仍超页预算，下一轮再延迟 question/options，
    // 消费端 PermissionSheet 会按 bodyRef 自动水合并阻断未水合作答。
    if (!isUnanswered || !changed) {
      if (typeof next.question === 'string' && next.question.length > 512) {
        deferredBytes += Buffer.byteLength(next.question, 'utf8');
        next = { ...next, question: cutText(next.question, 512) };
        changed = true;
      }
      if (Array.isArray(next.options) && next.options.length > 0 && Buffer.byteLength(JSON.stringify(next.options), 'utf8') > 2048) {
        deferredBytes += Buffer.byteLength(JSON.stringify(next.options), 'utf8');
        next = { ...next, options: [] };
        changed = true;
      }
    }
    if (changed) {
      return { next: { ...next, bodyRef: makeInlineRef(deferredBytes) }, changed: true };
    }
    return { next: msg, changed: false };
  }
  if (msg.kind === 'error') {
    let changed = false;
    let next = msg;
    let deferredBytes = next.bodyRef?.bytes ?? 0;
    if (typeof next.message === 'string' && next.message.length > 2048) {
      deferredBytes += Buffer.byteLength(next.message, 'utf8');
      next = { ...next, message: cutText(next.message, 2048) };
      changed = true;
    }
    if (next.detail) {
      deferredBytes += Buffer.byteLength(JSON.stringify(next.detail), 'utf8');
      const { detail: _dropDetail, ...rest } = next;
      next = rest;
      changed = true;
    }
    if (changed) {
      return { next: { ...next, bodyRef: makeInlineRef(deferredBytes) }, changed: true };
    }
    return { next: msg, changed: false };
  }
  if (msg.kind === 'system') {
    let changed = false;
    let next = msg;
    let deferredBytes = next.bodyRef?.bytes ?? 0;
    if (typeof next.text === 'string' && next.text.length > 2048) {
      deferredBytes += Buffer.byteLength(next.text, 'utf8');
      next = { ...next, text: cutText(next.text, 2048) };
      changed = true;
    }
    if (typeof next.detail === 'string' && next.detail.length > 0) {
      deferredBytes += Buffer.byteLength(next.detail, 'utf8');
      const { detail: _dropDetail, ...rest } = next;
      next = rest;
      changed = true;
    }
    if (changed) {
      return { next: { ...next, bodyRef: makeInlineRef(deferredBytes) }, changed: true };
    }
    return { next: msg, changed: false };
  }
  return { next: msg, changed: false };
}

function measurePageBytes(page: MessagePageResult): { utf8Bytes: number; sampledBytes: number } {
  const utf8Bytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
  const sampledBytes = samplePayloadBytes(page).bytes;
  return { utf8Bytes, sampledBytes };
}

function buildBudgetedPageResult(opts: {
  sessionId: string;
  storeRev: number;
  totalCount: number;
  startIndex: number;
  endIndex: number;
  focusIndex: number;
  direction: MessagePageDirection;
  maxBytes: number;
  slice: readonly UnifiedMessage[];
}): MessagePageResult {
  let startIndex = opts.startIndex;
  let endIndex = opts.endIndex;
  const messages = projectMessagesForDesktop(opts.slice);
  const omittedSet = new Set<string>();
  const localFocus = () => Math.max(0, Math.min(messages.length - 1, opts.focusIndex - startIndex));

  // 计量阶段以 `opts.maxBytes` 占位（最坏位数宽度），确保回填实际 approxBytes 后字节数绝不超界。
  const assemble = (): MessagePageResult => ({
    sessionId: opts.sessionId,
    storeRev: opts.storeRev,
    totalCount: opts.totalCount,
    startIndex,
    endIndex,
    hasBefore: startIndex > 0,
    hasAfter: endIndex < opts.totalCount,
    messages,
    ...(omittedSet.size > 0 ? { omittedMessageIds: [...omittedSet] } : {}),
    approxBytes: opts.maxBytes,
  });

  // Step 1: 估算并按远离焦点侧收窄消息窗口（永不丢弃 anchor/focus 消息）。
  let candidate = assemble();
  let sizes = measurePageBytes(candidate);
  const exceeds = () => sizes.utf8Bytes > opts.maxBytes || sizes.sampledBytes > opts.maxBytes;

  while (exceeds() && messages.length > 1) {
    const focus = localFocus();
    if (opts.direction === 'after') {
      if (focus < messages.length - 1) {
        messages.pop();
        endIndex -= 1;
      } else {
        break;
      }
    } else if (opts.direction === 'anchor') {
      const leftDist = focus;
      const rightDist = messages.length - 1 - focus;
      if (leftDist >= rightDist && focus > 0) {
        messages.shift();
        startIndex += 1;
      } else if (focus < messages.length - 1) {
        messages.pop();
        endIndex -= 1;
      } else {
        break;
      }
    } else {
      messages.shift();
      startIndex += 1;
    }
    candidate = assemble();
    sizes = measurePageBytes(candidate);
  }

  // Step 2: 若单条消息（或收窄后余下消息）仍超页预算，将其正文转为 `bodyRef` 按需延迟占位（绝不丢消息）。
  // 允许每条消息最多 2 轮渐进降级（如未作答 ask_user 先降 body 再降 options）。
  if (exceeds()) {
    for (let guard = 0; guard < messages.length * 2 && exceeds(); guard += 1) {
      let largestIdx = -1;
      let largestLen = 0;
      for (let i = 0; i < messages.length; i += 1) {
        const len = Buffer.byteLength(JSON.stringify(messages[i]), 'utf8');
        if (len > largestLen) {
          largestLen = len;
          largestIdx = i;
        }
      }
      if (largestIdx < 0) break;
      const target = messages[largestIdx]!;
      const deferred = deferMessagePayloadForPage(target);
      if (!deferred.changed) break;
      messages[largestIdx] = deferred.next;
      omittedSet.add(target.id);
      candidate = assemble();
      sizes = measurePageBytes(candidate);
    }
  }

  let finalApproxBytes = sizes.utf8Bytes;
  for (let i = 0; i < 2; i += 1) {
    const nextBytes = Buffer.byteLength(
      JSON.stringify({ ...candidate, approxBytes: finalApproxBytes }),
      'utf8',
    );
    if (nextBytes === finalApproxBytes) break;
    finalApproxBytes = nextBytes;
  }
  return {
    ...candidate,
    approxBytes: finalApproxBytes,
  };
}

/** 纯内存/已读数组分页（供热态驻留与冷读回退共用）。 */
export function sliceMessagesForPage(
  messages: readonly UnifiedMessage[],
  req: MessagePageRequest | undefined,
  sessionId: string,
  storeRev: number,
): MessagePageResult {
  const norm = normalizePageRequest(req);
  const { startIndex, endIndex, focusIndex } = resolveRangeFromMeta(messages, norm);
  return buildBudgetedPageResult({
    sessionId,
    storeRev,
    totalCount: messages.length,
    startIndex,
    endIndex,
    focusIndex,
    direction: norm.direction,
    maxBytes: norm.maxBytes,
    slice: messages.slice(startIndex, endIndex),
  });
}

function isDeletedSince(
  host: MessagePageHost,
  sessionId: string,
  delGenAtStart: number,
  coldToken?: { readonly abortedByDelete: boolean },
): boolean {
  return (
    coldToken?.abortedByDelete === true ||
    host.isDeleting(sessionId) ||
    (host.deleteGenOf?.(sessionId) ?? 0) !== delGenAtStart
  );
}

function coldRevOf(host: MessagePageHost, sessionId: string): number {
  return host.revFloorOf?.(sessionId) ?? 0;
}

function coldReadRaced(host: MessagePageHost, sessionId: string, stateGenAtStart: number): boolean {
  return (
    Boolean(host.peekResident(sessionId)) ||
    host.hasPendingEvict?.(sessionId) === true ||
    (host.stateGenOf?.(sessionId) ?? 0) !== stateGenAtStart
  );
}

const COLD_READ_MAX_ATTEMPTS = 6;

/** 热冷统一消息分页入口（热态零 IO，冷态等在途淘汰落盘后优先 `.idx.json` 局部字节读，并带 stateGen/pendingEvict/deleteToken 防陈旧重试，退化/耗尽显式抛错绝不静默清空对话）。 */
export async function readMessagePageAsync(
  host: MessagePageHost,
  sessionId: string,
  req?: MessagePageRequest,
): Promise<MessagePageResult> {
  const norm = normalizePageRequest(req);
  const snapFile = host.snapshotFile(sessionId);
  const jrnFile = host.journalFile(sessionId);
  const idxFile = coldIndexFileForSnapshot(snapFile);
  const coldToken = host.beginColdRead?.(sessionId);

  try {
    for (let attempt = 0; attempt < COLD_READ_MAX_ATTEMPTS; attempt += 1) {
      const delGen = host.deleteGenOf?.(sessionId) ?? 0;
      const stateGenAtStart = host.stateGenOf?.(sessionId) ?? 0;
      if (isDeletedSince(host, sessionId, delGen, coldToken)) {
        return sliceMessagesForPage([], req, sessionId, coldRevOf(host, sessionId));
      }
      const resident = host.peekResident(sessionId);
      if (resident) {
        return sliceMessagesForPage(resident.messages, req, sessionId, resident.rev);
      }

      if (host.hasPendingEvict?.(sessionId) && host.awaitPendingEvict) {
        await host.awaitPendingEvict(sessionId);
        if (isDeletedSince(host, sessionId, delGen, coldToken)) {
          return sliceMessagesForPage([], req, sessionId, coldRevOf(host, sessionId));
        }
        continue;
      }

      const coldIdx = await readValidColdIndexAsync(snapFile, jrnFile, idxFile);
      if (isDeletedSince(host, sessionId, delGen, coldToken)) {
        return sliceMessagesForPage([], req, sessionId, coldRevOf(host, sessionId));
      }
      if (coldReadRaced(host, sessionId, stateGenAtStart)) continue;

      if (coldIdx) {
        const { startIndex, endIndex, focusIndex } = resolveRangeFromMeta(coldIdx.items, norm);
        const slice = await readColdSliceByOffsetsAsync(snapFile, coldIdx.items, startIndex, endIndex, {
          snapSize: coldIdx.snapSize,
          snapMtimeMs: coldIdx.snapMtimeMs,
          snapIno: coldIdx.snapIno,
          snapMtimeNs: coldIdx.snapMtimeNs,
        });
        if (isDeletedSince(host, sessionId, delGen, coldToken)) {
          return sliceMessagesForPage([], req, sessionId, coldRevOf(host, sessionId));
        }
        if (coldReadRaced(host, sessionId, stateGenAtStart)) continue;
        if (slice !== null) {
          return buildBudgetedPageResult({
            sessionId,
            storeRev: coldRevOf(host, sessionId),
            totalCount: coldIdx.totalCount,
            startIndex,
            endIndex,
            focusIndex,
            direction: norm.direction,
            maxBytes: norm.maxBytes,
            slice,
          });
        }
      }

      const cold = await host.readMessagesColdAsync(sessionId);
      if (isDeletedSince(host, sessionId, delGen, coldToken)) {
        return sliceMessagesForPage([], req, sessionId, coldRevOf(host, sessionId));
      }
      const postResident = host.peekResident(sessionId);
      if (postResident) {
        return sliceMessagesForPage(postResident.messages, req, sessionId, postResident.rev);
      }
      if (host.hasPendingEvict?.(sessionId) || (host.stateGenOf?.(sessionId) ?? 0) !== stateGenAtStart) {
        continue;
      }
      if (cold.degraded) {
        throw new MessagePageError(
          'COLD_READ_DEGRADED',
          `Cold message page read degraded for session ${sessionId}`,
        );
      }
      return sliceMessagesForPage(cold.messages, req, sessionId, coldRevOf(host, sessionId));
    }

    if (coldToken?.abortedByDelete === true || host.isDeleting(sessionId)) {
      return sliceMessagesForPage([], req, sessionId, coldRevOf(host, sessionId));
    }
    const finalResident = host.peekResident(sessionId);
    if (finalResident) {
      return sliceMessagesForPage(finalResident.messages, req, sessionId, finalResident.rev);
    }
    throw new MessagePageError(
      'COLD_READ_DEGRADED',
      `Cold message page read conflicted after retries for session ${sessionId}`,
    );
  } finally {
    coldToken?.done();
  }
}

/** 热冷统一单条原始消息读取（冷态走 `.idx.json` 单条字节切片并带并发重试，零常驻污染；供冷 `session.messageBody` 保留元数据）。 */
export async function readSingleMessageColdAwareAsync(
  host: MessagePageHost,
  sessionId: string,
  messageId: string,
): Promise<{ message: UnifiedMessage; storeRev: number } | undefined> {
  const snapFile = host.snapshotFile(sessionId);
  const jrnFile = host.journalFile(sessionId);
  const idxFile = coldIndexFileForSnapshot(snapFile);
  const coldToken = host.beginColdRead?.(sessionId);

  try {
    for (let attempt = 0; attempt < COLD_READ_MAX_ATTEMPTS; attempt += 1) {
      const delGen = host.deleteGenOf?.(sessionId) ?? 0;
      const stateGenAtStart = host.stateGenOf?.(sessionId) ?? 0;
      if (isDeletedSince(host, sessionId, delGen, coldToken)) return undefined;
      const resident = host.peekResident(sessionId);
      if (resident) {
        const hit = resident.messages.find((m) => m.id === messageId);
        return hit ? { message: hit, storeRev: resident.rev } : undefined;
      }

      if (host.hasPendingEvict?.(sessionId) && host.awaitPendingEvict) {
        await host.awaitPendingEvict(sessionId);
        if (isDeletedSince(host, sessionId, delGen, coldToken)) return undefined;
        continue;
      }

      const coldIdx = await readValidColdIndexAsync(snapFile, jrnFile, idxFile);
      if (isDeletedSince(host, sessionId, delGen, coldToken)) return undefined;
      if (coldReadRaced(host, sessionId, stateGenAtStart)) continue;

      if (coldIdx) {
        const targetIdx = coldIdx.items.findIndex((item: ColdMessageIndexItem) => item.id === messageId);
        if (targetIdx < 0) return undefined;
        const single = await readColdSliceByOffsetsAsync(snapFile, coldIdx.items, targetIdx, targetIdx + 1, {
          snapSize: coldIdx.snapSize,
          snapMtimeMs: coldIdx.snapMtimeMs,
          snapIno: coldIdx.snapIno,
          snapMtimeNs: coldIdx.snapMtimeNs,
        });
        if (isDeletedSince(host, sessionId, delGen, coldToken)) return undefined;
        if (coldReadRaced(host, sessionId, stateGenAtStart)) continue;
        if (single && single.length === 1) {
          return { message: single[0]!, storeRev: coldRevOf(host, sessionId) };
        }
      }

      const cold = await host.readMessagesColdAsync(sessionId);
      if (isDeletedSince(host, sessionId, delGen, coldToken)) return undefined;
      const postResident = host.peekResident(sessionId);
      if (postResident) {
        const hit = postResident.messages.find((m) => m.id === messageId);
        return hit ? { message: hit, storeRev: postResident.rev } : undefined;
      }
      if (host.hasPendingEvict?.(sessionId) || (host.stateGenOf?.(sessionId) ?? 0) !== stateGenAtStart) {
        continue;
      }
      if (cold.degraded) {
        throw new MessagePageError(
          'COLD_READ_DEGRADED',
          `Cold message read degraded for session ${sessionId}`,
        );
      }
      const hit = cold.messages.find((m) => m.id === messageId);
      return hit ? { message: hit, storeRev: coldRevOf(host, sessionId) } : undefined;
    }

    if (coldToken?.abortedByDelete === true || host.isDeleting(sessionId)) return undefined;
    const finalResident = host.peekResident(sessionId);
    if (finalResident) {
      const hit = finalResident.messages.find((m) => m.id === messageId);
      return hit ? { message: hit, storeRev: finalResident.rev } : undefined;
    }
    throw new MessagePageError(
      'COLD_READ_DEGRADED',
      `Cold message read conflicted after retries for session ${sessionId}`,
    );
  } finally {
    coldToken?.done();
  }
}

/** 热冷统一单条消息正文按需回读（冷态等在途淘汰后优先 `.idx.json` 单条字节读取，零常驻污染、零同步 FS）。 */
export async function readMessageBodyColdAwareAsync(
  host: MessagePageHost,
  sessionId: string,
  messageId: string,
): Promise<MessageBodyResult | undefined> {
  const single = await readSingleMessageColdAwareAsync(host, sessionId, messageId);
  if (!single) return undefined;
  return resolveMessageBodyAsync(
    host.messagesDir(),
    sessionId,
    [single.message],
    messageId,
    single.storeRev,
  );
}

/** 冷态不触发同步读盘与常驻污染的消息存在性检查（供 `session:message-exists`）。 */
export async function messageExistsColdAwareAsync(
  host: MessagePageHost,
  sessionId: string,
  messageId: string,
): Promise<boolean> {
  const snapFile = host.snapshotFile(sessionId);
  const jrnFile = host.journalFile(sessionId);
  const idxFile = coldIndexFileForSnapshot(snapFile);
  const coldToken = host.beginColdRead?.(sessionId);

  try {
    for (let attempt = 0; attempt < COLD_READ_MAX_ATTEMPTS; attempt += 1) {
      const delGen = host.deleteGenOf?.(sessionId) ?? 0;
      const stateGenAtStart = host.stateGenOf?.(sessionId) ?? 0;
      if (isDeletedSince(host, sessionId, delGen, coldToken)) return false;
      const resident = host.peekResident(sessionId);
      if (resident) {
        return resident.messages.some((m) => m.kind === 'user' && m.id === messageId);
      }
      if (host.hasPendingEvict?.(sessionId) && host.awaitPendingEvict) {
        await host.awaitPendingEvict(sessionId);
        if (isDeletedSince(host, sessionId, delGen, coldToken)) return false;
        continue;
      }
      const coldIdx = await readValidColdIndexAsync(snapFile, jrnFile, idxFile);
      if (isDeletedSince(host, sessionId, delGen, coldToken)) return false;
      if (coldReadRaced(host, sessionId, stateGenAtStart)) continue;
      if (coldIdx) {
        return coldIdx.items.some((item) => item.kind === 'user' && item.id === messageId);
      }
      const cold = await host.readMessagesColdAsync(sessionId);
      if (isDeletedSince(host, sessionId, delGen, coldToken)) return false;
      const postResident = host.peekResident(sessionId);
      if (postResident) return postResident.messages.some((m) => m.kind === 'user' && m.id === messageId);
      if (host.hasPendingEvict?.(sessionId) || (host.stateGenOf?.(sessionId) ?? 0) !== stateGenAtStart) {
        continue;
      }
      if (cold.degraded) {
        throw new MessagePageError(
          'COLD_READ_DEGRADED',
          `Cold message existence check degraded for session ${sessionId}`,
        );
      }
      return cold.messages.some((m) => m.kind === 'user' && m.id === messageId);
    }
    if (coldToken?.abortedByDelete === true || host.isDeleting(sessionId)) return false;
    const finalResident = host.peekResident(sessionId);
    if (finalResident) return finalResident.messages.some((m) => m.kind === 'user' && m.id === messageId);
    throw new MessagePageError(
      'COLD_READ_DEGRADED',
      `Cold message existence check conflicted after retries for session ${sessionId}`,
    );
  } finally {
    coldToken?.done();
  }
}

/** 非驻留异步检查会话是否存在消息（不触发同步读盘）。 */
export async function hasMessagesColdAwareAsync(
  host: MessagePageHost,
  sessionId: string,
): Promise<boolean> {
  const snapFile = host.snapshotFile(sessionId);
  const jrnFile = host.journalFile(sessionId);
  const idxFile = coldIndexFileForSnapshot(snapFile);
  const coldToken = host.beginColdRead?.(sessionId);

  try {
    for (let attempt = 0; attempt < COLD_READ_MAX_ATTEMPTS; attempt += 1) {
      const delGen = host.deleteGenOf?.(sessionId) ?? 0;
      const stateGenAtStart = host.stateGenOf?.(sessionId) ?? 0;
      if (isDeletedSince(host, sessionId, delGen, coldToken)) return false;
      const resident = host.peekResident(sessionId);
      if (resident) return resident.messages.length > 0;
      if (host.hasPendingEvict?.(sessionId) && host.awaitPendingEvict) {
        await host.awaitPendingEvict(sessionId);
        if (isDeletedSince(host, sessionId, delGen, coldToken)) return false;
        continue;
      }
      const coldIdx = await readValidColdIndexAsync(snapFile, jrnFile, idxFile);
      if (isDeletedSince(host, sessionId, delGen, coldToken)) return false;
      if (coldReadRaced(host, sessionId, stateGenAtStart)) continue;
      if (coldIdx) return coldIdx.totalCount > 0;
      const cold = await host.readMessagesColdAsync(sessionId);
      if (isDeletedSince(host, sessionId, delGen, coldToken)) return false;
      const postResident = host.peekResident(sessionId);
      if (postResident) return postResident.messages.length > 0;
      if (host.hasPendingEvict?.(sessionId) || (host.stateGenOf?.(sessionId) ?? 0) !== stateGenAtStart) {
        continue;
      }
      if (cold.degraded) {
        throw new MessagePageError(
          'COLD_READ_DEGRADED',
          `Cold hasMessages check degraded for session ${sessionId}`,
        );
      }
      return cold.messages.length > 0;
    }
    if (coldToken?.abortedByDelete === true || host.isDeleting(sessionId)) return false;
    const finalResident = host.peekResident(sessionId);
    if (finalResident) return finalResident.messages.length > 0;
    throw new MessagePageError(
      'COLD_READ_DEGRADED',
      `Cold hasMessages check conflicted after retries for session ${sessionId}`,
    );
  } finally {
    coldToken?.done();
  }
}

/** 非驻留异步读取会话最后一条消息（冷态仅按 `.idx.json` 读末条字节区间）。 */
export async function lastMessageColdAwareAsync(
  host: MessagePageHost,
  sessionId: string,
): Promise<UnifiedMessage | undefined> {
  const snapFile = host.snapshotFile(sessionId);
  const jrnFile = host.journalFile(sessionId);
  const idxFile = coldIndexFileForSnapshot(snapFile);
  const coldToken = host.beginColdRead?.(sessionId);

  try {
    for (let attempt = 0; attempt < COLD_READ_MAX_ATTEMPTS; attempt += 1) {
      const delGen = host.deleteGenOf?.(sessionId) ?? 0;
      const stateGenAtStart = host.stateGenOf?.(sessionId) ?? 0;
      if (isDeletedSince(host, sessionId, delGen, coldToken)) return undefined;
      const resident = host.peekResident(sessionId);
      if (resident) return resident.messages[resident.messages.length - 1];
      if (host.hasPendingEvict?.(sessionId) && host.awaitPendingEvict) {
        await host.awaitPendingEvict(sessionId);
        if (isDeletedSince(host, sessionId, delGen, coldToken)) return undefined;
        continue;
      }
      const coldIdx = await readValidColdIndexAsync(snapFile, jrnFile, idxFile);
      if (isDeletedSince(host, sessionId, delGen, coldToken)) return undefined;
      if (coldReadRaced(host, sessionId, stateGenAtStart)) continue;
      if (coldIdx) {
        if (coldIdx.totalCount === 0) return undefined;
        const last = await readColdSliceByOffsetsAsync(
          snapFile,
          coldIdx.items,
          coldIdx.totalCount - 1,
          coldIdx.totalCount,
          {
            snapSize: coldIdx.snapSize,
            snapMtimeMs: coldIdx.snapMtimeMs,
            snapIno: coldIdx.snapIno,
            snapMtimeNs: coldIdx.snapMtimeNs,
          },
        );
        if (isDeletedSince(host, sessionId, delGen, coldToken)) return undefined;
        if (coldReadRaced(host, sessionId, stateGenAtStart)) continue;
        if (last && last.length === 1) return last[0];
      }
      const cold = await host.readMessagesColdAsync(sessionId);
      if (isDeletedSince(host, sessionId, delGen, coldToken)) return undefined;
      const postResident = host.peekResident(sessionId);
      if (postResident) return postResident.messages[postResident.messages.length - 1];
      if (host.hasPendingEvict?.(sessionId) || (host.stateGenOf?.(sessionId) ?? 0) !== stateGenAtStart) {
        continue;
      }
      if (cold.degraded) {
        throw new MessagePageError(
          'COLD_READ_DEGRADED',
          `Cold lastMessage read degraded for session ${sessionId}`,
        );
      }
      return cold.messages[cold.messages.length - 1];
    }
    if (coldToken?.abortedByDelete === true || host.isDeleting(sessionId)) return undefined;
    const finalResident = host.peekResident(sessionId);
    if (finalResident) return finalResident.messages[finalResident.messages.length - 1];
    throw new MessagePageError(
      'COLD_READ_DEGRADED',
      `Cold lastMessage read conflicted after retries for session ${sessionId}`,
    );
  } finally {
    coldToken?.done();
  }
}

/** 从驻留态提取轻量摘要（零分支供 MessageStore 直接转发，附着到 EngineEventEnvelope）。 */
export function residentSummaryFrom(
  resident: { readonly rev: number; readonly messages: readonly UnifiedMessage[] } | undefined,
): { storeRev: number; totalCount: number; tailId: string | null } | undefined {
  if (!resident) return undefined;
  const len = resident.messages.length;
  return {
    storeRev: resident.rev,
    totalCount: len,
    tailId: len > 0 ? resident.messages[len - 1]!.id : null,
  };
}
