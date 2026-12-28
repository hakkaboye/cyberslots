/**
 * changeTrackerTurnChanges — 本轮文件变更（只读）窗口解析、多根分桶与双侧快照 diff。
 *
 * 硬约束：
 * - 列表查询零 git 子进程 spawn、零锁竞争、绝对只读；
 * - 仅破坏性拒因（`drive-root` / `too-large`）短路为 `shadow-disabled`，保库拒因 `repo-too-large` 保持历史可读；
 * - 无匹配且非在途时，`expired` 判定后使用顺序独立 `if` 检查瞬时拒因（绝不用 `else if` 吞掉）；
 * - 优先读 `t.stats`（`lookupTurnStat`），仅 `!t.stats` 时回退 `t.files` 并标记 `legacy-no-stats`；
 * - `diffable` 仅查 `before/after` 树 hash 合法性与过滤清单，绝不查 `st.afterHash`（删除态为 null）。
 */

import { basename } from 'node:path';

import {
  summarizeTurnChangeFiles,
  TURN_FILE_DIFF_LOCAL_MAX_BYTES,
  type TurnChangeFile,
  type TurnChangesDegradedReason,
  type TurnChangesResult,
  type TurnChangesStatus,
  type TurnChangesSummaryResult,
  type TurnFileDiffMissing,
  type TurnFileDiffResult,
} from '@shared/turnChanges';
import type { ShadowRefusal } from '@shared/types';
import { pathKeyOf } from '../util/pathFlavor';
import { isPathWithinPhysical, samePhysicalPath } from '../util/pathIdentity';
import { isPermanentShadowRefusal } from './changeTrackerFallback';
import { lookupTurnStat, relKeyOf } from './changeTrackerHistorical';
import {
  MAX_MARKS,
  MAX_TURNS,
  type InFlightTurnStart,
  type PendingTurn,
  type PromptMark,
  type SessionState,
  type TurnFileStat,
  type TurnRecord,
} from './changeTrackerTypes';
import type { ReadOnlySnapshotPairOpts, ReadOnlySnapshotPairResult } from './shadowGitReadOnly';

const VALID_TREE_HASH_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export interface TurnChangesHost {
  sessions: Map<string, SessionState>;
  deleted: Set<string>;
  pendingTurns: Map<string, PendingTurn>;
  closedPendings: Map<string, PendingTurn[]>;
  scanningPendings: Map<string, PendingTurn[]>;
  inFlightTurnStarts: Map<string, InFlightTurnStart>;
  closedInFlightStarts: Map<string, InFlightTurnStart[]>;
  awaitRebind(sessionId: string): Promise<void>;
  ensureLoaded(sessionId: string): void;
  ensureCanonicalPaths(sessionId: string, root: string): void;
  state(sessionId: string): SessionState;
  shadowCheckForRoot(root: string): { refusal: ShadowRefusal | null; unavailable: boolean };
  readSnapshotPairReadOnly(
    root: string,
    beforeHash: string,
    afterHash: string,
    abs: string,
    opts: ReadOnlySnapshotPairOpts,
  ): Promise<ReadOnlySnapshotPairResult>;
  isHeavyShadowExcludedRel(rel: string, root?: string): boolean;
  isShadowBinarySkippedRel(rel: string, root?: string): boolean;
  canonicalAbs(root: string, rawPath: string): string;
  relOf(root: string, abs: string): string;
}

export type MessageCreatedAtResolver = () => number | undefined | Promise<number | undefined>;

function isDestructiveShadowRefusal(refusal: ShadowRefusal | null): boolean {
  return refusal !== null && (refusal.reason === 'drive-root' || refusal.reason === 'too-large');
}

function emptyResult(
  status: TurnChangesStatus,
  messageId: string,
  extra?: Partial<Omit<TurnChangesResult, 'status' | 'messageId' | 'files' | 'totalAdds' | 'totalDels'>>,
): TurnChangesResult {
  return {
    status,
    messageId,
    files: [],
    totalAdds: 0,
    totalDels: 0,
    ...extra,
  };
}

function isTurnMarkUnsettled(
  host: TurnChangesHost,
  sessionId: string,
  mark: PromptMark,
  s: SessionState,
): boolean {
  const pendings: PendingTurn[] = [];
  const open = host.pendingTurns.get(sessionId);
  if (open) pendings.push(open);
  for (const p of host.closedPendings.get(sessionId) ?? []) pendings.push(p);
  for (const p of host.scanningPendings.get(sessionId) ?? []) pendings.push(p);

  for (const p of pendings) {
    if (mark.turnSeq !== undefined) {
      if (p.seq === mark.turnSeq) return true;
      if (p.seq === undefined && !p.closed && mark.turnSeq >= s.nextTurnSeq && p.ts >= mark.ts) return true;
    } else if (p.ts >= mark.ts) {
      return true;
    }
  }

  const starts: InFlightTurnStart[] = [];
  const openStart = host.inFlightTurnStarts.get(sessionId);
  if (openStart) starts.push(openStart);
  for (const st of host.closedInFlightStarts.get(sessionId) ?? []) starts.push(st);

  for (const st of starts) {
    if (mark.turnSeq !== undefined) {
      if (st.seq === mark.turnSeq) return true;
      if (st.seq === undefined && mark.turnSeq >= s.nextTurnSeq && st.createdAt >= mark.ts) return true;
    } else if (st.createdAt >= mark.ts) {
      return true;
    }
  }

  if (mark.turnSeq !== undefined && mark.turnSeq >= s.nextTurnSeq && (pendings.length > 0 || starts.length > 0)) {
    return true;
  }
  return false;
}

interface ResolvedWindow {
  status: TurnChangesStatus;
  records: TurnRecord[];
  sharedTurn?: boolean;
  unsettled?: boolean;
  hasLinkedExcluded?: boolean;
  hasUnattributedSubTurns?: boolean;
  unverifiedTurn?: boolean;
  degradedReason?: TurnChangesDegradedReason;
}

function findNextMarkTs(marks: readonly PromptMark[], idx: number): number | undefined {
  for (let i = idx + 1; i < marks.length; i += 1) {
    if (marks[i]!.ts >= marks[idx]!.ts) return marks[i]!.ts;
  }
  return undefined;
}

function matchMarkTurnRecords(
  s: SessionState,
  mark: PromptMark,
  markIdx: number,
): { records: TurnRecord[]; hasUnattributedSubTurns: boolean; degradedReason?: TurnChangesDegradedReason } {
  if (mark.turnSeq !== undefined) {
    const nextMarkTs = findNextMarkTs(s.marks, markIdx);
    const records = s.turns.filter((t) => t.turnSeq === mark.turnSeq);
    const hasUnattributedSubTurns = s.turns.some(
      (t) =>
        t.turnSeq === undefined &&
        t.ts >= mark.ts &&
        (nextMarkTs === undefined || t.ts < nextMarkTs),
    );
    return { records, hasUnattributedSubTurns };
  }
  const nextMarkTs = findNextMarkTs(s.marks, markIdx);
  const records = s.turns.filter(
    (t) => t.ts >= mark.ts && (nextMarkTs === undefined || t.ts < nextMarkTs),
  );
  return { records, hasUnattributedSubTurns: false, degradedReason: 'no-turn-seq' };
}

function isBucketNetNoop(bucket: TurnFileBucket): boolean {
  return bucket.firstStatus === 'added' && bucket.lastStatus === 'deleted';
}

export async function resolveTurnWindow(
  host: TurnChangesHost,
  sessionId: string,
  root: string,
  s: SessionState,
  messageId: string,
  resolveCreatedAt?: MessageCreatedAtResolver,
): Promise<ResolvedWindow> {
  const { refusal } = host.shadowCheckForRoot(root);
  const hasLinkedExcluded = s.linked.size > 0;
  const baseFlags: Partial<ResolvedWindow> = {
    ...(hasLinkedExcluded ? { hasLinkedExcluded: true } : {}),
  };

  if (isDestructiveShadowRefusal(refusal)) {
    return { status: 'shadow-disabled', records: [], ...baseFlags };
  }

  const markIdx = s.marks.findIndex((m) => m.messageId === messageId);
  if (markIdx < 0) {
    if (refusal !== null && !isPermanentShadowRefusal(refusal)) {
      return { status: 'no-snapshot', records: [], degradedReason: 'transient-shadow-error', ...baseFlags };
    }
    if (s.marks.length >= MAX_MARKS && resolveCreatedAt) {
      const oldestMarkTs = Math.min(...s.marks.map((m) => m.ts));
      const serverCreatedAt = await resolveCreatedAt();
      if (host.deleted.has(sessionId) || host.sessions.get(sessionId) !== s || s.marks.length < MAX_MARKS) {
        return { status: 'no-snapshot', records: [], ...baseFlags };
      }
      if (
        Number.isFinite(oldestMarkTs) &&
        typeof serverCreatedAt === 'number' &&
        Number.isFinite(serverCreatedAt) &&
        serverCreatedAt < oldestMarkTs
      ) {
        return { status: 'expired', records: [], degradedReason: 'too-many-turns', ...baseFlags };
      }
    }
    return { status: 'no-snapshot', records: [], ...baseFlags };
  }

  const mark = s.marks[markIdx]!;
  const sharedTurn = mark.sharedTurn === true;
  const { records, hasUnattributedSubTurns, degradedReason } = matchMarkTurnRecords(s, mark, markIdx);

  const flags: Partial<ResolvedWindow> = {
    ...baseFlags,
    ...(sharedTurn ? { sharedTurn: true } : {}),
    ...(hasUnattributedSubTurns ? { hasUnattributedSubTurns: true } : {}),
    ...(degradedReason ? { degradedReason } : {}),
  };

  if (records.length === 0) {
    if (isTurnMarkUnsettled(host, sessionId, mark, s)) {
      return { status: 'unsettled', records: [], unsettled: true, ...flags };
    }
    if (s.turns.length >= MAX_TURNS) {
      let minSeq = Infinity;
      let minTurnTs = Infinity;
      for (const t of s.turns) {
        if (t.turnSeq !== undefined && t.turnSeq < minSeq) minSeq = t.turnSeq;
        if (t.ts < minTurnTs) minTurnTs = t.ts;
      }
      const isExpired =
        mark.turnSeq !== undefined && Number.isFinite(minSeq)
          ? minSeq > mark.turnSeq
          : Number.isFinite(minTurnTs) && mark.ts < minTurnTs;
      if (isExpired) {
        return { status: 'expired', records: [], ...flags, degradedReason: 'too-many-turns' };
      }
    }
    if (refusal !== null && !isPermanentShadowRefusal(refusal)) {
      return { status: 'no-record', records: [], ...flags, degradedReason: 'transient-shadow-error' };
    }
    return {
      status: 'no-record',
      records: [],
      ...flags,
      ...(s.unverifiedClosedTurn ? { unverifiedTurn: true } : {}),
    };
  }

  return { status: 'ok', records, ...flags };
}

interface TurnFileBucket {
  turnRoot: string;
  rel: string;
  absPath: string;
  absKey: string;
  adds: number;
  dels: number;
  firstStatus: 'modified' | 'added' | 'deleted';
  lastStatus: 'modified' | 'added' | 'deleted';
  firstBefore: string;
  lastAfter: string;
  hasStats: boolean;
  statsList: TurnFileStat[];
  diffable: boolean;
}

function buildTurnFileBuckets(
  host: TurnChangesHost,
  defaultRoot: string,
  records: readonly TurnRecord[],
): { buckets: TurnFileBucket[]; legacyNoStats: boolean; multiRecordGap: boolean } {
  const map = new Map<string, TurnFileBucket>();
  let legacyNoStats = false;
  let multiRecordGap = false;

  const sorted = [...records].sort((a, b) => a.ts - b.ts);
  const lastAfterByRoot = new Map<string, string>();
  for (const rec of sorted) {
    const turnRoot = rec.root ?? defaultRoot;
    const rootKey = pathKeyOf(turnRoot);
    const prevAfter = lastAfterByRoot.get(rootKey);
    if (prevAfter !== undefined && prevAfter !== rec.before) {
      multiRecordGap = true;
    }
    lastAfterByRoot.set(rootKey, rec.after);

    if (rec.stats) {
      for (const rel of Object.keys(rec.stats)) {
        const st = lookupTurnStat(rec.stats, turnRoot, rel);
        if (!st) continue;
        const key = `${rootKey}\0${relKeyOf(turnRoot, rel)}`;
        const absPath = host.canonicalAbs(turnRoot, rel);
        const existing = map.get(key);
        if (!existing) {
          map.set(key, {
            turnRoot,
            rel,
            absPath,
            absKey: pathKeyOf(absPath),
            adds: st.adds,
            dels: st.dels,
            firstStatus: st.status,
            lastStatus: st.status,
            firstBefore: rec.before,
            lastAfter: rec.after,
            hasStats: true,
            statsList: [st],
            diffable:
              VALID_TREE_HASH_RE.test(rec.before) &&
              VALID_TREE_HASH_RE.test(rec.after) &&
              !host.isHeavyShadowExcludedRel(rel, turnRoot) &&
              !host.isShadowBinarySkippedRel(rel, turnRoot),
          });
        } else {
          existing.adds += st.adds;
          existing.dels += st.dels;
          existing.lastStatus = st.status;
          existing.lastAfter = rec.after;
          existing.statsList.push(st);
          existing.diffable =
            VALID_TREE_HASH_RE.test(existing.firstBefore) &&
            VALID_TREE_HASH_RE.test(existing.lastAfter) &&
            !host.isHeavyShadowExcludedRel(existing.rel, existing.turnRoot) &&
            !host.isShadowBinarySkippedRel(existing.rel, existing.turnRoot);
        }
      }
      continue;
    }

    legacyNoStats = true;
    for (const rel of rec.files) {
      const key = `${rootKey}\0${relKeyOf(turnRoot, rel)}`;
      const absPath = host.canonicalAbs(turnRoot, rel);
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          turnRoot,
          rel,
          absPath,
          absKey: pathKeyOf(absPath),
          adds: 0,
          dels: 0,
          firstStatus: 'modified',
          lastStatus: 'modified',
          firstBefore: rec.before,
          lastAfter: rec.after,
          hasStats: false,
          statsList: [],
          diffable:
            VALID_TREE_HASH_RE.test(rec.before) &&
            VALID_TREE_HASH_RE.test(rec.after) &&
            !host.isHeavyShadowExcludedRel(rel, turnRoot) &&
            !host.isShadowBinarySkippedRel(rel, turnRoot),
        });
      } else {
        existing.lastAfter = rec.after;
        existing.diffable =
          VALID_TREE_HASH_RE.test(existing.firstBefore) &&
          VALID_TREE_HASH_RE.test(existing.lastAfter) &&
          !host.isHeavyShadowExcludedRel(existing.rel, existing.turnRoot) &&
          !host.isShadowBinarySkippedRel(existing.rel, existing.turnRoot);
      }
    }
  }

  return { buckets: [...map.values()], legacyNoStats, multiRecordGap };
}

function projectBucketToFile(host: TurnChangesHost, bucket: TurnFileBucket): TurnChangeFile {
  const excluded =
    host.isHeavyShadowExcludedRel(bucket.rel, bucket.turnRoot) ||
    host.isShadowBinarySkippedRel(bucket.rel, bucket.turnRoot);
  let status: 'modified' | 'added' | 'deleted';
  let netNoop = false;
  if (isBucketNetNoop(bucket)) {
    status = 'modified';
    netNoop = true;
  } else if (bucket.lastStatus === 'deleted') {
    status = 'deleted';
  } else if (bucket.firstStatus === 'added') {
    status = 'added';
  } else {
    status = 'modified';
  }

  const confidence: 'confirmed' | 'suspected' | 'legacy' = !bucket.hasStats
    ? 'legacy'
    : bucket.statsList.some((x) => x.tier === 'E4')
      ? 'suspected'
      : 'confirmed';

  const fmtKnown =
    bucket.statsList.length > 0 &&
    bucket.statsList.every(
      (x) => x.fmtAdds !== undefined && x.fmtDels !== undefined && x.fmtOnly !== undefined,
    );
  const formatting = fmtKnown
    ? {
        adds: bucket.statsList.reduce((sum, x) => sum + (x.fmtAdds ?? 0), 0),
        dels: bucket.statsList.reduce((sum, x) => sum + (x.fmtDels ?? 0), 0),
        only: bucket.statsList.every((x) => x.fmtOnly === true),
      }
    : undefined;

  const verified =
    bucket.hasStats && bucket.statsList.length > 0
      ? bucket.statsList.every((x) => x.verified === true)
      : undefined;

  return {
    path: bucket.absPath,
    name: basename(bucket.absPath),
    adds: bucket.adds,
    dels: bucket.dels,
    status,
    tracked: !excluded,
    root: bucket.turnRoot,
    confidence,
    ...(formatting ? { formatting } : {}),
    ...(verified !== undefined ? { verified } : {}),
    diffable: bucket.diffable,
    ...(netNoop ? { netNoop: true } : {}),
  };
}

function mapWindowStatusToMissing(status: TurnChangesStatus): TurnFileDiffMissing {
  if (status === 'shadow-disabled') return 'shadow-unavailable';
  if (status === 'no-snapshot') return 'no-snapshot';
  return 'file-not-in-turn';
}

export function changePathInsideTurnRoot(absPath: string, turnRoot: string): boolean {
  return isPathWithinPhysical(absPath, turnRoot);
}

/**
 * 批量返回本会话内「已落账且至少存在 1 条非 netNoop 文件变更」的提问 `messageId`（零 git subprocess、零锁竞争）。
 *
 * 与 `resolveTurnWindow` / `buildTurnFileBuckets` 同源：`shadow-disabled`（破坏性拒因）、
 * `unsettled`、`expired`、`no-record`、`transient-shadow-error` 及纯 `netNoop` 回合均不返回。
 */
export async function runTurnChangesSummary(
  host: TurnChangesHost,
  sessionId: string,
  root: string,
): Promise<TurnChangesSummaryResult> {
  await host.awaitRebind(sessionId);
  if (host.deleted.has(sessionId)) return { messageIds: [] };
  host.ensureLoaded(sessionId);
  const s = host.sessions.get(sessionId);
  if (!s) return { messageIds: [] };
  host.ensureCanonicalPaths(sessionId, root);

  const { refusal } = host.shadowCheckForRoot(root);
  if (isDestructiveShadowRefusal(refusal)) return { messageIds: [] };

  const messageIds: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < s.marks.length; i += 1) {
    const mark = s.marks[i]!;
    if (seen.has(mark.messageId)) continue;
    seen.add(mark.messageId);
    const { records } = matchMarkTurnRecords(s, mark, i);
    if (records.length === 0) continue;
    const { buckets } = buildTurnFileBuckets(host, root, records);
    if (buckets.some((b) => !isBucketNetNoop(b))) {
      messageIds.push(mark.messageId);
    }
  }
  return { messageIds };
}

/** 查询某次提问对应首个已落账物理回合的文件变更清单（零 git subprocess、零锁竞争）。 */
export async function runTurnChangesQuery(
  host: TurnChangesHost,
  sessionId: string,
  root: string,
  messageId: string,
  resolveCreatedAt?: MessageCreatedAtResolver,
): Promise<TurnChangesResult> {
  await host.awaitRebind(sessionId);
  if (host.deleted.has(sessionId)) return emptyResult('no-snapshot', messageId);
  host.ensureLoaded(sessionId);
  const s = host.sessions.get(sessionId);
  if (!s) return emptyResult('no-snapshot', messageId);
  host.ensureCanonicalPaths(sessionId, root);

  const win = await resolveTurnWindow(host, sessionId, root, s, messageId, resolveCreatedAt);
  if (win.status !== 'ok') {
    return emptyResult(win.status, messageId, {
      ...(win.sharedTurn ? { sharedTurn: true } : {}),
      ...(win.unsettled ? { unsettled: true } : {}),
      ...(win.hasLinkedExcluded ? { hasLinkedExcluded: true } : {}),
      ...(win.hasUnattributedSubTurns ? { hasUnattributedSubTurns: true } : {}),
      ...(win.unverifiedTurn ? { unverifiedTurn: true } : {}),
      ...(win.degradedReason ? { degradedReason: win.degradedReason } : {}),
    });
  }

  const { buckets, legacyNoStats, multiRecordGap } = buildTurnFileBuckets(host, root, win.records);
  const files = buckets.map((b) => projectBucketToFile(host, b));
  const { totalAdds, totalDels } = summarizeTurnChangeFiles(files);
  const degradedReason =
    win.degradedReason ??
    (legacyNoStats ? 'legacy-no-stats' : multiRecordGap ? 'multi-record-gap' : undefined);

  return {
    status: 'ok',
    messageId,
    files,
    totalAdds,
    totalDels,
    ...(win.sharedTurn ? { sharedTurn: true } : {}),
    ...(win.hasLinkedExcluded ? { hasLinkedExcluded: true } : {}),
    ...(win.hasUnattributedSubTurns ? { hasUnattributedSubTurns: true } : {}),
    ...(degradedReason ? { degradedReason } : {}),
  };
}

/** 只读读取某次提问对应物理回合中单文件的 `before → after` 快照正文。 */
export async function runTurnFileDiff(
  host: TurnChangesHost,
  sessionId: string,
  root: string,
  messageId: string,
  rawPath: string,
  opts?: { maxBytes?: number; resolveCreatedAt?: MessageCreatedAtResolver },
): Promise<TurnFileDiffResult> {
  await host.awaitRebind(sessionId);
  if (host.deleted.has(sessionId)) {
    return { path: rawPath, before: null, after: null, missing: 'no-snapshot' };
  }
  host.ensureLoaded(sessionId);
  const s = host.sessions.get(sessionId);
  if (!s) {
    return { path: rawPath, before: null, after: null, missing: 'no-snapshot' };
  }
  host.ensureCanonicalPaths(sessionId, root);

  const win = await resolveTurnWindow(host, sessionId, root, s, messageId, opts?.resolveCreatedAt);
  if (win.status !== 'ok') {
    return { path: rawPath, before: null, after: null, missing: mapWindowStatusToMissing(win.status) };
  }

  const { buckets } = buildTurnFileBuckets(host, root, win.records);
  const targetKey = pathKeyOf(rawPath);
  let bucket = buckets.find((b) => b.absKey === targetKey);
  if (!bucket) {
    bucket = buckets.find((b) => samePhysicalPath(b.absPath, rawPath));
  }
  if (!bucket) {
    return { path: rawPath, before: null, after: null, missing: 'file-not-in-turn' };
  }
  if (!changePathInsideTurnRoot(bucket.absPath, bucket.turnRoot)) {
    return { path: bucket.absPath, before: null, after: null, missing: 'outside-root' };
  }
  if (!VALID_TREE_HASH_RE.test(bucket.firstBefore) || !VALID_TREE_HASH_RE.test(bucket.lastAfter)) {
    return { path: bucket.absPath, before: null, after: null, missing: 'object-missing' };
  }
  if (
    host.isHeavyShadowExcludedRel(bucket.rel, bucket.turnRoot) ||
    host.isShadowBinarySkippedRel(bucket.rel, bucket.turnRoot)
  ) {
    return { path: bucket.absPath, before: null, after: null, missing: 'binary-or-oversized' };
  }

  const pair = await host.readSnapshotPairReadOnly(
    bucket.turnRoot,
    bucket.firstBefore,
    bucket.lastAfter,
    bucket.absPath,
    { maxBytes: opts?.maxBytes ?? TURN_FILE_DIFF_LOCAL_MAX_BYTES },
  );
  if (pair.status === 'no-repo' || pair.status === 'unavailable') {
    return { path: bucket.absPath, before: null, after: null, missing: 'shadow-unavailable' };
  }
  if (pair.status === 'object-missing') {
    return { path: bucket.absPath, before: null, after: null, missing: 'object-missing' };
  }
  if (pair.status === 'binary-or-oversized') {
    return { path: bucket.absPath, before: null, after: null, missing: 'binary-or-oversized' };
  }

  const before = pair.before.status === 'ok' ? pair.before.content : null;
  const after = pair.after.status === 'ok' ? pair.after.content : null;
  if (before === null && after === null) {
    return { path: bucket.absPath, before: null, after: null, netNoop: true };
  }
  return { path: bucket.absPath, before, after };
}
