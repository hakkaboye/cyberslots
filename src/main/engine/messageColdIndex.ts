/**
 * messageColdIndex — 冷快照字节偏移伴生索引（`<sessionId>.idx.json`，全异步零同步 FS）。
 *
 * 严格四门控：
 *  1. 无活跃 journal（journal 不存在或 size === 0）；
 *  2. `reconciledClean === true`（无需运行加载期 reconcile 改写）；
 *  3. `version === COLD_INDEX_VERSION`；
 *  4. `snapSize === snapStat.size && Math.abs(snapMtimeMs - snapStat.mtimeMs) < 1`。
 *
 * 满足门控时，冷分页与单条存在性/正文读取只需按字节区间 `fh.read(byteStart, byteEnd)` 局部切片，
 * 零全文件读盘、零全量 JSON.parse、零污染 `MessageStore.states`。任一门控不满足立即返回 null 回退冷读核。
 */

import { open, readFile, rm, stat } from 'node:fs/promises';

import { isRaceResultMessage, type UnifiedMessage } from '@shared/types';

import { log } from '../log/logger';
import { writeFileAtomic } from '../util/atomicFile';
import { deriveUserPinLabel } from './messageBodySidecar';
import type { MessageLoadReconcile } from './messageStoreRecovery';

export const COLD_INDEX_VERSION = 2;
/** 单次冷切片字节读硬上限（128 MiB），防损坏 `.idx.json` 伪造超大 byteEnd 触发 RangeError/OOM。 */
const MAX_COLD_SLICE_BYTES = 128 * 1024 * 1024;

export interface MessageByteOffset {
  readonly byteStart: number;
  readonly byteEnd: number;
}

export interface ColdMessageIndexItem {
  readonly id: string;
  readonly kind: UnifiedMessage['kind'];
  readonly turnId: number;
  readonly byteStart: number;
  readonly byteEnd: number;
  readonly createdAt: number;
  readonly pinLabel?: string;
  readonly selectionCount?: number;
  readonly isSwitchDivider?: true;
  readonly raceId?: string;
  readonly raceDelivered?: boolean;
  readonly hasPendingPlan?: true;
}

export interface ColdMessageIndexFile {
  readonly version: 1 | typeof COLD_INDEX_VERSION;
  readonly reconciledClean: true;
  readonly snapMtimeMs: number;
  readonly snapSize: number;
  readonly snapIno?: string;
  readonly snapMtimeNs?: string;
  readonly totalCount: number;
  readonly items: readonly ColdMessageIndexItem[];
}

export function coldIndexFileForSnapshot(snapFile: string): string {
  return snapFile.endsWith('.json') ? `${snapFile.slice(0, -5)}.idx.json` : `${snapFile}.idx.json`;
}

export function buildColdIndexItems(
  messages: readonly UnifiedMessage[],
  offsets: readonly MessageByteOffset[],
): ColdMessageIndexItem[] {
  const items = new Array<ColdMessageIndexItem>(messages.length);
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    const off = offsets[i]!;
    let pinLabel: string | undefined;
    let selectionCount: number | undefined;
    let isSwitchDivider: true | undefined;
    let raceId: string | undefined;
    let raceDelivered: boolean | undefined;
    let hasPendingPlan: true | undefined;

    if (m.kind === 'user') {
      pinLabel = deriveUserPinLabel(m);
      selectionCount = m.selectionCount ?? m.selections?.length;
    }
    if (m.kind === 'system' && typeof m.text === 'string' && m.text.trimStart().startsWith('⇄')) {
      isSwitchDivider = true;
    }
    if (isRaceResultMessage(m)) {
      raceId = m.raceResult.raceId;
      raceDelivered = m.raceResult.delivered;
    }
    if (m.kind === 'plan' && !m.sessionLevel && m.entries.some((e) => e.status !== 'completed')) {
      hasPendingPlan = true;
    }

    items[i] = {
      id: m.id,
      kind: m.kind,
      turnId: m.turnId,
      byteStart: off.byteStart,
      byteEnd: off.byteEnd,
      createdAt: m.createdAt,
      ...(pinLabel ? { pinLabel } : {}),
      ...(selectionCount && selectionCount > 0 ? { selectionCount } : {}),
      ...(isSwitchDivider ? { isSwitchDivider } : {}),
      ...(raceId ? { raceId, raceDelivered } : {}),
      ...(hasPendingPlan ? { hasPendingPlan } : {}),
    };
  }
  return items;
}

/** 快照原子写盘完成后异步刷新伴生字节索引（非致命：失败仅清理陈旧索引、记 debug 日志）。 */
export async function writeColdIndexAfterSnapshotAsync(opts: {
  sessionId: string;
  snapFile: string;
  messages: UnifiedMessage[];
  offsets: readonly MessageByteOffset[];
  reconcile?: MessageLoadReconcile;
}): Promise<void> {
  const idxFile = coldIndexFileForSnapshot(opts.snapFile);
  if (opts.offsets.length !== opts.messages.length) {
    await rm(idxFile, { force: true }).catch(() => undefined);
    return;
  }
  // 带 reconcile（生产 SessionManager 注入 healRaceResultCards）且含 race_result 卡片的会话，
  // 冷读时需实时对齐权威交付态，不写冷索引。
  if (opts.reconcile && opts.messages.some((m) => isRaceResultMessage(m))) {
    await rm(idxFile, { force: true }).catch(() => undefined);
    return;
  }
  let reconciledClean = true;
  if (opts.reconcile) {
    try {
      reconciledClean = opts.reconcile(opts.messages, opts.sessionId) === opts.messages;
    } catch {
      reconciledClean = false;
    }
  }
  if (!reconciledClean) {
    await rm(idxFile, { force: true }).catch(() => undefined);
    return;
  }
  try {
    const snapStat = await stat(opts.snapFile, { bigint: true });
    const payload: ColdMessageIndexFile = {
      version: COLD_INDEX_VERSION,
      reconciledClean: true,
      snapMtimeMs: Number(snapStat.mtimeMs),
      snapSize: Number(snapStat.size),
      snapIno: String(snapStat.ino),
      snapMtimeNs: String(snapStat.mtimeNs),
      totalCount: opts.messages.length,
      items: buildColdIndexItems(opts.messages, opts.offsets),
    };
    await writeFileAtomic(idxFile, JSON.stringify(payload));
  } catch (err) {
    log.debug('messageStore', 'cold index write skipped', { sessionId: opts.sessionId, err: String(err) });
    await rm(idxFile, { force: true }).catch(() => undefined);
  }
}

/** 校验并读取有效的冷字节索引；任一门控（无 journal / reconciledClean / mtime+size）失败即返回 null。 */
export async function readValidColdIndexAsync(
  snapFile: string,
  jrnFile: string,
  idxFile: string = coldIndexFileForSnapshot(snapFile),
): Promise<ColdMessageIndexFile | null> {
  try {
    const jrnStat = await stat(jrnFile);
    if (jrnStat.size > 0) return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
  }
  let snapStat: { mtimeMs: number; size: number; ino: string; mtimeNs: string };
  try {
    const s = await stat(snapFile, { bigint: true });
    snapStat = {
      mtimeMs: Number(s.mtimeMs),
      size: Number(s.size),
      ino: String(s.ino),
      mtimeNs: String(s.mtimeNs),
    };
  } catch {
    return null;
  }
  let idxStat: { ino: string; mtimeNs: string } | undefined;
  let parsed: unknown;
  try {
    const s = await stat(idxFile, { bigint: true });
    idxStat = { ino: String(s.ino), mtimeNs: String(s.mtimeNs) };
    parsed = JSON.parse(await readFile(idxFile, 'utf8'));
  } catch {
    return null;
  }
  const removeIfUnchanged = async (): Promise<void> => {
    if (!idxStat) return;
    try {
      const cur = await stat(idxFile, { bigint: true });
      if (String(cur.ino) === idxStat.ino && String(cur.mtimeNs) === idxStat.mtimeNs) {
        await rm(idxFile, { force: true });
      }
    } catch {
      /* ignore */
    }
  };
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    void removeIfUnchanged();
    return null;
  }
  const idx = parsed as Partial<ColdMessageIndexFile>;
  if (
    (idx.version !== 1 && idx.version !== COLD_INDEX_VERSION) ||
    idx.reconciledClean !== true ||
    typeof idx.snapSize !== 'number' ||
    typeof idx.snapMtimeMs !== 'number' ||
    !Array.isArray(idx.items) ||
    idx.totalCount !== idx.items.length
  ) {
    // 删前复核 ino/mtimeNs，避免竞态删掉并发写入的新鲜 v2 索引（Round-9 P2）。
    void removeIfUnchanged();
    return null;
  }
  // v2 索引强制校验 ino + mtimeNs 抗亚毫秒同字节原子替换；存量只读 v1 索引兼容沿用（Round-8 P1）。
  if (
    idx.version === COLD_INDEX_VERSION &&
    (typeof idx.snapIno !== 'string' ||
      typeof idx.snapMtimeNs !== 'string' ||
      idx.snapIno !== snapStat.ino ||
      idx.snapMtimeNs !== snapStat.mtimeNs)
  ) {
    void removeIfUnchanged();
    return null;
  }
  if (idx.snapSize !== snapStat.size || Math.abs(idx.snapMtimeMs - snapStat.mtimeMs) >= 1) {
    void removeIfUnchanged();
    return null;
  }
  return idx as ColdMessageIndexFile;
}

/** 按 `[startIndex, endIndex)` 字节区间异步读取并解析连续消息切片，绝不读整份快照。
 *  打开句柄后复核 `fh.stat({ bigint: true })` 的 size/mtimeMs/ino/mtimeNs 与 `expectedMeta` 一致，防止并发快照替换导致错位切片。 */
export async function readColdSliceByOffsetsAsync(
  snapFile: string,
  items: readonly ColdMessageIndexItem[],
  startIndex: number,
  endIndex: number,
  expectedMeta?: {
    readonly snapSize: number;
    readonly snapMtimeMs: number;
    readonly snapIno?: string;
    readonly snapMtimeNs?: string;
  },
): Promise<UnifiedMessage[] | null> {
  if (startIndex < 0 || endIndex > items.length || startIndex > endIndex) return null;
  if (startIndex === endIndex) return [];
  const first = items[startIndex]!;
  const last = items[endIndex - 1]!;
  const rangeStart = first.byteStart;
  const rangeEnd = last.byteEnd;
  if (
    !Number.isSafeInteger(rangeStart) ||
    !Number.isSafeInteger(rangeEnd) ||
    rangeStart < 0 ||
    rangeEnd < rangeStart
  ) {
    return null;
  }
  const len = rangeEnd - rangeStart;
  if (len > MAX_COLD_SLICE_BYTES) return null;
  if (expectedMeta && rangeEnd > expectedMeta.snapSize) return null;
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  let buf: Buffer;
  try {
    fh = await open(snapFile, 'r');
    const st = await fh.stat({ bigint: true });
    const curSize = Number(st.size);
    if (rangeEnd > curSize) return null;
    if (
      expectedMeta &&
      (curSize !== expectedMeta.snapSize ||
        Math.abs(Number(st.mtimeMs) - expectedMeta.snapMtimeMs) >= 1 ||
        (expectedMeta.snapIno !== undefined && String(st.ino) !== expectedMeta.snapIno) ||
        (expectedMeta.snapMtimeNs !== undefined && String(st.mtimeNs) !== expectedMeta.snapMtimeNs))
    ) {
      return null;
    }
    buf = Buffer.allocUnsafe(len);
    let readTotal = 0;
    while (readTotal < len) {
      const { bytesRead } = await fh.read(buf, readTotal, len - readTotal, rangeStart + readTotal);
      if (bytesRead <= 0) return null;
      readTotal += bytesRead;
    }
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => undefined);
  }
  try {
    const parsed = JSON.parse(`[${buf.toString('utf8')}]`) as unknown;
    return Array.isArray(parsed) ? (parsed as UnifiedMessage[]) : null;
  } catch {
    return null;
  }
}

export async function removeColdIndexAsync(snapFile: string): Promise<void> {
  await rm(coldIndexFileForSnapshot(snapFile), { force: true }).catch(() => undefined);
}
