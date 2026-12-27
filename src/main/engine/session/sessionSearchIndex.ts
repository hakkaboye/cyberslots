/**
 * sessionSearchIndex — 从 sessionPersistenceHelpers.ts 外拆的流式会话搜索索引构建器（守 400/400）。
 *
 * 规则（v7.0 Final §B.1.2）：
 *   1. `searchIndexCache` 按完整 `diskFullStamp`（或驻留态 `r<rev>`）键控；
 *   2. 无 journal 大快照流式逐条提炼搜索条目（不拼全包大字符串）；
 *   3. 有 journal 走共享恢复核 `readColdRecoveryAsync`（`retainEvidence: false`）；
 *   4. 保留 `searchIo` 注入兼容性（默认真实 fs 路径走流式读取）。
 */

import { stat as fsStat, readFile as fsReadFile } from 'node:fs/promises';
import { isLegacyStrippedNote } from '@shared/legacyNotes';
import { sliceInheritedHistory } from '@shared/raceContext';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import {
  computeFileStampAsync,
  diskFullStampFromStats,
  readColdRecoveryAsync,
  streamSnapshotMessagesAsync,
} from '../messageStoreRecovery';

export function reclaimTranscriptMap(cache: Map<string, unknown>, severe: boolean): number {
  if (severe) {
    const cleared = cache.size;
    cache.clear();
    return cleared;
  }
  if (cache.size <= 2) return 0;
  let cleared = 0;
  const drop = cache.size - 2;
  for (const key of [...cache.keys()].slice(0, drop)) {
    cache.delete(key);
    cleared += 1;
  }
  return cleared;
}

export interface SearchIndexItem {
  messageId: string;
  kind: string;
  text: string;
  lowerText: string;
}

export interface SearchIndexEntry {
  /** 跨驻留态完整内容戳（驻留 `r<rev>`；冷态 `diskFullStamp`）。兼容旧 `mtimeMs` 数值测试比较。 */
  mtimeMs: number | string;
  stamp?: string;
  at: number;
  bytes: number;
  entries: SearchIndexItem[];
}

export interface PersistenceSearchIo {
  stat: (path: Parameters<typeof fsStat>[0]) => Promise<{ mtimeMs: number; size?: number }>;
  readFile: (path: Parameters<typeof fsReadFile>[0], encoding: 'utf8') => Promise<string>;
}

const DEFAULT_STAT = fsStat;
const DEFAULT_READ_FILE = fsReadFile;

export function isDefaultSearchIo(io: PersistenceSearchIo): boolean {
  return io.stat === DEFAULT_STAT && io.readFile === DEFAULT_READ_FILE;
}

/** 计算冷态搜索缓存键（有 default searchIo 时附带完整 journal 戳，避免 journal 新增漏搜）。 */
export async function resolveColdSearchStamp(
  file: string,
  io: PersistenceSearchIo,
): Promise<{ key: string | number; mtimeMs: number; hasJournal: boolean } | null> {
  if (!isDefaultSearchIo(io)) {
    try {
      const s = await io.stat(file);
      return { key: s.mtimeMs, mtimeMs: s.mtimeMs, hasJournal: false };
    } catch {
      return null;
    }
  }
  const jrnFile = file.replace(/\.json$/, '.journal.jsonl');
  const [snapMeta, jrnMeta] = await Promise.all([
    computeFileStampAsync(file),
    computeFileStampAsync(jrnFile, { emptyAsZero: true }),
  ]);
  if (snapMeta.stamp === undefined || snapMeta.stamp === '0') return null;
  const full = diskFullStampFromStats(
    { mtimeMs: snapMeta.mtimeMs, size: snapMeta.size },
    jrnMeta.stamp === undefined ? undefined : jrnMeta.stamp === '0' ? null : { mtimeMs: jrnMeta.mtimeMs, size: jrnMeta.size },
  );
  if (!full) return null;
  return { key: full, mtimeMs: snapMeta.mtimeMs, hasJournal: jrnMeta.size > 0 };
}

/**
 * 构建单个冷会话搜索索引条目：
 * - 注入了自定义 `searchIo` → 保留原 `readFile + JSON.parse` 路径（兼容既有单测桩）；
 * - 真实磁盘且无 journal → 走 raw `Buffer` 32 KiB 逐条流式回调提炼（零全包驻留）；
 * - 真实磁盘且有 journal → 走共享冷恢复核 `readColdRecoveryAsync`（不留 `.corrupt-*` 副本）。
 */
export async function buildColdSearchIndexItems(opts: {
  meta: SessionMeta;
  file: string;
  hasJournal: boolean;
  io: PersistenceSearchIo;
  extractSearchText: (msg: UnifiedMessage) => string | undefined;
}): Promise<{ entries: SearchIndexItem[]; bytes: number } | null> {
  const { meta, file, hasJournal, io, extractSearchText } = opts;
  const entries: SearchIndexItem[] = [];
  let bytes = 0;

  const pushMsg = (msg: UnifiedMessage): void => {
    const text = extractSearchText(msg);
    if (!text) return;
    const lowerText = text.toLowerCase();
    bytes += (text.length + lowerText.length) * 2;
    entries.push({ messageId: msg.id, kind: msg.kind, text, lowerText });
  };

  if (!isDefaultSearchIo(io)) {
    const disk = JSON.parse(await io.readFile(file, 'utf8')) as UnifiedMessage[];
    const unscoped = disk.filter((m) => !(m.kind === 'system' && isLegacyStrippedNote(m.text)));
    const messages = meta.raceId ? sliceInheritedHistory(unscoped, meta.forkSeedCount) : unscoped;
    for (const msg of messages) pushMsg(msg);
    return { entries, bytes };
  }

  if (hasJournal) {
    const jrnFile = file.replace(/\.json$/, '.journal.jsonl');
    const rec = await readColdRecoveryAsync({ sessionId: meta.id, snapFile: file, jrnFile });
    const unscoped = rec.messages.filter((m) => !(m.kind === 'system' && isLegacyStrippedNote(m.text)));
    const messages = meta.raceId ? sliceInheritedHistory(unscoped, meta.forkSeedCount) : unscoped;
    for (const msg of messages) pushMsg(msg);
    return { entries, bytes };
  }

  const skipCount = meta.raceId ? (meta.forkSeedCount ?? 0) : 0;
  let seen = 0;
  const streamed = await streamSnapshotMessagesAsync(file, (msg) => {
    if (msg.kind === 'system' && isLegacyStrippedNote(msg.text)) return;
    seen += 1;
    if (skipCount > 0 && seen <= skipCount) return;
    pushMsg(msg);
  });
  if (streamed.snapshotCorrupt || streamed.readErr !== undefined) return null;
  return { entries, bytes };
}
