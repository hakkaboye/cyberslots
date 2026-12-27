/**
 * messageMetaIndex — O(1) 纯消息事实伴生索引（`userData/message-meta-index.json`）。
 *
 * 严格约束（v7.0 Final §B.2）：
 *   1. 存放在 `messages/` 之外（绝不污染 `messages/*.json` 扫描）；
 *   2. 对齐 `usage-row-cache.json` 模式：`version` 校验（损坏静默丢弃重建、不走 `retainCorruptCopy`）、
 *      2000ms debounce 串行 `writeJsonAtomic`、`delete()` 删条目、启动裁剪孤儿、`disposeAll()` flush；
 *   3. 严格只存与 `SessionMeta` 无关的纯消息事实（含 5 态 `tailActivities`），
 *      绝不缓存 `degraded` 或 `SessionMeta` 字段；
 *   4. `lastPlanSummary` 严格对齐 `SessionDigest.plan`（无 `current`，遇 `entries: []` 覆写 `undefined`）；
 *      `lastValidContextUsed` 对齐 `usageSeedFromMessages`（遇 `isCompletedCompactionMessage` 重置 `null`）。
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isCompletedCompactionMessage } from '@shared/compaction';
import { formatSessionLinkPlainText } from '@shared/sessionLinkChips';
import type { UnifiedMessage } from '@shared/types';
import { isImplausibleContextUsed } from '@shared/usageSeed';

import { log } from '../log/logger';
import { writeJsonAtomic } from '../util/atomicFile';
import { firstNonEmptyLine, firstTwoNonEmptyLines, oneLineDigest } from '../util/digestText';

export const CURRENT_RECONCILE_VERSION = 1;
const INDEX_FILE_VERSION = 1;
const INDEX_FILE_NAME = 'message-meta-index.json';
const FLUSH_DEBOUNCE_MS = 2_000;

export interface TailActivities {
  error?: string;
  awaiting?: string;
  running?: string;
  interrupted?: string;
  done?: string;
}

export interface MessageMetaIndexEntry {
  diskFullStamp: string;
  snapshotStamp: string;
  reconcileVersion: number;
  reconciledClean: boolean;
  messageCount: number;
  hasPlan: boolean;
  lastPlanSummary?: { done: number; total: number };
  lastValidContextUsed: number | null;
  hasRaceResultCard: boolean;
  tailActivities: TailActivities;
}

interface IndexFileShape {
  version: number;
  entries: Record<string, MessageMetaIndexEntry>;
}

function isValidEntry(v: unknown): v is MessageMetaIndexEntry {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const e = v as Record<string, unknown>;
  if (typeof e.diskFullStamp !== 'string' || typeof e.snapshotStamp !== 'string') return false;
  if (typeof e.reconcileVersion !== 'number' || typeof e.reconciledClean !== 'boolean') return false;
  if (typeof e.messageCount !== 'number' || !Number.isInteger(e.messageCount) || e.messageCount < 0) return false;
  if (typeof e.hasPlan !== 'boolean' || typeof e.hasRaceResultCard !== 'boolean') return false;
  if (e.lastValidContextUsed !== null && typeof e.lastValidContextUsed !== 'number') return false;
  if (e.lastPlanSummary !== undefined) {
    const p = e.lastPlanSummary as Record<string, unknown>;
    if (!p || typeof p !== 'object' || typeof p.done !== 'number' || typeof p.total !== 'number') return false;
  }
  if (!e.tailActivities || typeof e.tailActivities !== 'object' || Array.isArray(e.tailActivities)) return false;
  return true;
}

/** 计算与 `SessionMeta` 完全正交的 5 态尾活动摘要（与 `digestActivity` 严格同源）。 */
export function extractTailActivities(msgs: readonly UnifiedMessage[]): TailActivities {
  const out: TailActivities = {};
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i]!;
    if (m.kind === 'error') {
      out.error = oneLineDigest(m.message, 160);
      break;
    }
    if (m.kind === 'user') break;
  }
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i]!;
    if (m.kind === 'permission' && m.answeredOptionId === undefined) {
      out.awaiting = oneLineDigest(m.title, 160);
      break;
    }
    if (
      m.kind === 'ask_user' &&
      m.answeredOptionId === undefined &&
      !(m.multiSelect && m.answeredOptionIds?.length)
    ) {
      out.awaiting = oneLineDigest(m.question, 160);
      break;
    }
    if (m.kind === 'user') break;
  }
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i]!;
    if (m.kind === 'tool_call' && m.status !== 'canceled' && m.title.trim()) {
      out.running = oneLineDigest(m.title, 120);
      break;
    }
    if (m.kind === 'text' && m.text.trim()) {
      out.running = firstNonEmptyLine(m.text, 120);
      break;
    }
    if (m.kind === 'user') break;
  }
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i]!;
    if (m.kind === 'tool_call' && m.status !== 'canceled' && m.title.trim()) {
      out.interrupted = oneLineDigest(m.title, 120);
      break;
    }
    if (m.kind === 'text' && m.text.trim()) {
      out.interrupted = firstNonEmptyLine(m.text, 120);
      break;
    }
    if (m.kind === 'user' && (m.text.trim() || m.sessionLinks?.length)) {
      const clean = formatSessionLinkPlainText(m.text, m.sessionLinks);
      if (clean) {
        out.interrupted = firstNonEmptyLine(clean, 120);
        break;
      }
    }
  }
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i]!;
    if (m.kind === 'text' && m.text.trim()) {
      out.done = firstTwoNonEmptyLines(m.text, 160);
      break;
    }
    if (m.kind === 'user') break;
  }
  return out;
}

/** 从完整消息数组派生纯消息事实伴生索引项。 */
export function buildMessageMetaIndexEntry(
  messages: readonly UnifiedMessage[],
  opts: {
    diskFullStamp: string;
    snapshotStamp: string;
    reconciledClean: boolean;
  },
): MessageMetaIndexEntry {
  let hasPlan = false;
  let lastPlanSummary: { done: number; total: number } | undefined;
  let hasRaceResultCard = false;
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (m.kind === 'plan') {
      hasPlan = true;
      // 遇空表 entries: [] 必须显式覆写为 undefined（P7）。
      lastPlanSummary =
        m.entries.length === 0
          ? undefined
          : { done: m.entries.filter((e) => e.status === 'completed').length, total: m.entries.length };
    } else if (m.kind === 'user' && m.raceResult) {
      hasRaceResultCard = true;
    }
  }
  let lastValidContextUsed: number | null = null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (isCompletedCompactionMessage(m)) {
      lastValidContextUsed = null;
      break;
    }
    if (m.kind === 'turn_end' && m.usage?.contextUsed && m.usage.contextUsed > 0) {
      if (isImplausibleContextUsed(m.usage.contextUsed, m.usage.contextMax)) continue;
      lastValidContextUsed = m.usage.contextUsed;
      break;
    }
  }
  return {
    diskFullStamp: opts.diskFullStamp,
    snapshotStamp: opts.snapshotStamp,
    reconcileVersion: CURRENT_RECONCILE_VERSION,
    reconciledClean: opts.reconciledClean,
    messageCount: messages.length,
    hasPlan,
    ...(lastPlanSummary ? { lastPlanSummary } : {}),
    lastValidContextUsed,
    hasRaceResultCard,
    tailActivities: extractTailActivities(messages),
  };
}

/** `userData/message-meta-index.json` 内存表 + 2s 防抖串行落盘。 */
export class MessageMetaIndexStore {
  private readonly entries = new Map<string, MessageMetaIndexEntry>();
  private readonly writtenBeforeLoad = new Set<string>();
  private readonly deletedBeforeLoad = new Set<string>();
  private pendingPruneLiveIds: ReadonlySet<string> | undefined;
  private loaded = false;
  private disposed = false;
  private loadPromise: Promise<void> | undefined;
  private dirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly userDataDir: () => string) {}

  private filePath(): string {
    return join(this.userDataDir(), INDEX_FILE_NAME);
  }

  preload(): Promise<void> {
    if (this.loaded) return Promise.resolve();
    if (this.loadPromise) return this.loadPromise;
    const file = this.filePath();
    let deletedExistingOnDisk = false;
    this.loadPromise = readFile(file, 'utf8')
      .then((raw) => {
        const parsed = JSON.parse(raw) as Partial<IndexFileShape>;
        if (!parsed || parsed.version !== INDEX_FILE_VERSION || !parsed.entries || typeof parsed.entries !== 'object') {
          return;
        }
        for (const [id, entry] of Object.entries(parsed.entries)) {
          if (this.writtenBeforeLoad.has(id)) continue;
          if (this.deletedBeforeLoad.has(id)) {
            deletedExistingOnDisk = true;
            continue;
          }
          if (isValidEntry(entry)) this.entries.set(id, entry);
        }
      })
      .catch(() => {
        // 不存在或损坏：静默丢弃重建，绝不留 .corrupt-* 副本。
      })
      .finally(() => {
        this.loaded = true;
        const writtenDuringLoad = new Set(this.writtenBeforeLoad);
        this.writtenBeforeLoad.clear();
        this.deletedBeforeLoad.clear();
        if (deletedExistingOnDisk) {
          this.dirty = true;
        }
        if (this.pendingPruneLiveIds) {
          const live = this.pendingPruneLiveIds;
          this.pendingPruneLiveIds = undefined;
          let pruned = 0;
          for (const id of [...this.entries.keys()]) {
            if (!live.has(id) && !writtenDuringLoad.has(id)) {
              this.entries.delete(id);
              pruned += 1;
            }
          }
          if (pruned > 0) this.dirty = true;
        }
        if (this.dirty && !this.disposed) {
          this.scheduleFlush();
        }
      });
    return this.loadPromise;
  }

  get(sessionId: string): MessageMetaIndexEntry | undefined {
    if (!this.loaded) void this.preload();
    return this.entries.get(sessionId);
  }

  set(sessionId: string, entry: MessageMetaIndexEntry): void {
    if (!this.loaded) {
      this.writtenBeforeLoad.add(sessionId);
      this.deletedBeforeLoad.delete(sessionId);
      void this.preload();
    }
    this.entries.set(sessionId, entry);
    this.scheduleFlush();
  }

  invalidate(sessionId: string): void {
    if (!this.loaded) {
      this.deletedBeforeLoad.add(sessionId);
      const hadInMemory = this.writtenBeforeLoad.delete(sessionId);
      const removedFromEntries = this.entries.delete(sessionId);
      void this.preload();
      if (hadInMemory || removedFromEntries) this.scheduleFlush();
      return;
    }
    if (this.entries.delete(sessionId)) {
      this.scheduleFlush();
    }
  }

  delete(sessionId: string): void {
    this.invalidate(sessionId);
  }

  pruneOrphans(liveSessionIds: ReadonlySet<string>): number {
    if (!this.loaded) {
      this.pendingPruneLiveIds = liveSessionIds;
      void this.preload();
      return 0;
    }
    let pruned = 0;
    for (const id of [...this.entries.keys()]) {
      if (!liveSessionIds.has(id)) {
        this.entries.delete(id);
        pruned += 1;
      }
    }
    if (pruned > 0) this.scheduleFlush();
    return pruned;
  }

  private scheduleFlush(): void {
    this.dirty = true;
    if (this.disposed || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flushNow();
    }, FLUSH_DEBOUNCE_MS);
    this.flushTimer.unref?.();
  }

  flushNow(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.dirty && !this.pendingPruneLiveIds && this.deletedBeforeLoad.size === 0) return this.writeChain;
    const file = this.filePath();
    this.writeChain = this.writeChain.then(async () => {
      await this.preload();
      if (!this.dirty) return;
      this.dirty = false;
      const payload: IndexFileShape = {
        version: INDEX_FILE_VERSION,
        entries: Object.fromEntries(this.entries.entries()),
      };
      try {
        await writeJsonAtomic(file, payload);
      } catch (err) {
        this.dirty = true;
        log.warn('messageMetaIndex', 'persist failed', { file }, err);
      }
    });
    return this.writeChain;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.flushNow();
  }
}

export function isMetaIndexUsableForDigest(
  entry: MessageMetaIndexEntry | undefined,
  diskFullStamp: string | undefined,
): entry is MessageMetaIndexEntry {
  return Boolean(
    entry &&
      diskFullStamp !== undefined &&
      entry.diskFullStamp === diskFullStamp &&
      entry.reconcileVersion === CURRENT_RECONCILE_VERSION &&
      entry.reconciledClean &&
      !entry.hasRaceResultCard,
  );
}
