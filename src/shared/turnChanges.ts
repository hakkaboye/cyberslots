/**
 * turnChanges — 本轮文件变更（TurnStats ⓘ 懒加载入口）共享契约与纯算法。
 *
 * 依赖约束：仅使用相对路径导入 ./changesVisibility 与 ./usageSummary，
 * 零 @shared/* 自别名、零 React / DOM / Electron 依赖。
 */

import { summarizeChanges, type ChangeEntryLike } from './changesVisibility';
import { isInheritedTurnEnd } from './usageSummary';

/** 单侧本地只读快照 diff 字节上限（与 FS_EDIT_MAX_BYTES 同档，2 MiB）。 */
export const TURN_FILE_DIFF_LOCAL_MAX_BYTES = 2 * 1024 * 1024;

/** 远程 RPC 单侧快照 diff UTF-8 字节上限（128 KiB）。 */
export const TURN_FILE_DIFF_REMOTE_MAX_BYTES = 128 * 1024;

/** `messageId` 参数最大长度（双端 IPC/RPC/Harness 统一口径）。 */
export const TURN_CHANGES_MESSAGE_ID_MAX_LEN = 128;

export type TurnChangesStatus =
  | 'ok'
  | 'no-record'
  | 'no-snapshot'
  | 'expired'
  | 'shadow-disabled'
  | 'unsettled';

export type TurnChangesDegradedReason =
  | 'too-many-turns'
  | 'no-turn-seq'
  | 'transient-shadow-error'
  | 'legacy-no-stats'
  | 'multi-record-gap';

export type TurnFileDiffMissing =
  | 'no-snapshot'
  | 'file-not-in-turn'
  | 'object-missing'
  | 'binary-or-oversized'
  | 'outside-root'
  | 'shadow-unavailable';

export interface TurnChangeFile extends ChangeEntryLike {
  name: string;
  status: 'modified' | 'added' | 'deleted';
  tracked: boolean;
  root?: string;
  confidence?: 'confirmed' | 'suspected' | 'legacy';
  formatting?: { adds: number; dels: number; only: boolean };
  verified?: boolean;
  diffable: boolean;
  netNoop?: boolean;
}

export interface TurnChangesResult {
  status: TurnChangesStatus;
  messageId: string;
  files: TurnChangeFile[];
  totalAdds: number;
  totalDels: number;
  sharedTurn?: boolean;
  unsettled?: boolean;
  hasLinkedExcluded?: boolean;
  hasUnattributedSubTurns?: boolean;
  unverifiedTurn?: boolean;
  degradedReason?: TurnChangesDegradedReason;
}

export interface TurnChangesSummaryResult {
  messageIds: string[];
}

export interface TurnFileDiffResult {
  path: string;
  before: string | null;
  after: string | null;
  truncated?: boolean;
  missing?: TurnFileDiffMissing;
  netNoop?: boolean;
}

/** 仅按 tracked !== false 累加增删行数（直接委托 summarizeChanges，单一真源）。 */
export function summarizeTurnChangeFiles(
  files: readonly TurnChangeFile[],
): { totalAdds: number; totalDels: number } {
  const summary = summarizeChanges(files);
  return { totalAdds: summary.totalAdds, totalDels: summary.totalDels };
}

export interface TurnPromptMessageLike {
  kind: string;
  id: string;
  turnId: number;
  createdAt: number;
  steer?: boolean;
  sentAsGoal?: boolean;
}

interface TurnPromptCandidate {
  id: string;
  sentAsGoal: boolean;
}

/**
 * 以 `turn_end.id` 为键（防 turnId 撞号）单趟 O(N) 映射每个物理回合对应的首个用户提问 id。
 *
 * - 与 isPinnableQuestion 彻底解耦；
 * - 每个「由 turn_end 切分的回合代」内同时维护 `firstCandidate` 与 `candidatesByTurnId`：
 *   - 只记录 `m.kind === 'user' && m.turnId > 0 && !m.steer`（含 `sentAsGoal` 占位以抑制 Goal 入口）；
 *   - `turn_end` 优先取 `candidatesByTurnId.get(m.turnId) ?? firstCandidate`（兼容中断无 turn_end 后发新提问）；
 *   - 无候选（重试/后台续跑/压缩/原生继续）、`sentAsGoal === true` 或 `isInheritedTurnEnd(m, sessionCreatedAt)` 时不写入键。
 * - 调用方必须传入**连续消息段**（移动端含 MessageWindow.gap 时须按缺口拆段分别调用）。
 */
export function buildTurnPromptIds(
  messages: readonly TurnPromptMessageLike[],
  sessionCreatedAt?: number,
): Map<string, string> {
  const out = new Map<string, string>();
  let firstCandidate: TurnPromptCandidate | null = null;
  const candidatesByTurnId = new Map<number, TurnPromptCandidate>();

  for (const m of messages) {
    if (m.kind === 'user') {
      if (m.turnId > 0 && !m.steer) {
        const cand: TurnPromptCandidate = { id: m.id, sentAsGoal: m.sentAsGoal === true };
        if (firstCandidate === null) firstCandidate = cand;
        if (!candidatesByTurnId.has(m.turnId)) candidatesByTurnId.set(m.turnId, cand);
      }
      continue;
    }
    if (m.kind === 'turn_end') {
      const chosen = candidatesByTurnId.get(m.turnId) ?? firstCandidate;
      if (chosen && !chosen.sentAsGoal && !isInheritedTurnEnd(m, sessionCreatedAt)) {
        out.set(m.id, chosen.id);
      }
      firstCandidate = null;
      candidatesByTurnId.clear();
    }
  }
  return out;
}

/** 校验 turn-changes IPC/RPC/Harness 通用 messageId 合法性（非空、非纯空白、≤128 字符）。 */
export function isValidTurnChangesMessageId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= TURN_CHANGES_MESSAGE_ID_MAX_LEN
  );
}

/** 防御式归一化 `sessionTurnChangesSummary` 载荷为有效 `messageId` 集合。 */
export function normalizeTurnChangesSummaryResult(raw: unknown): Set<string> {
  const out = new Set<string>();
  if (!raw || typeof raw !== 'object') return out;
  const ids = (raw as { messageIds?: unknown }).messageIds;
  if (!Array.isArray(ids)) return out;
  for (const id of ids) {
    if (isValidTurnChangesMessageId(id)) out.add(id);
  }
  return out;
}

/** 仅保留在 `changedIds` 中确有文件变更记录的 `turn_end.id → promptMessageId` 映射。 */
export function filterTurnPromptIds(
  turnPromptIds: Map<string, string>,
  changedIds: ReadonlySet<string>,
): Map<string, string> {
  const out = new Map<string, string>();
  if (turnPromptIds.size === 0 || changedIds.size === 0) return out;
  for (const [turnEndId, promptId] of turnPromptIds) {
    if (changedIds.has(promptId)) out.set(turnEndId, promptId);
  }
  return out;
}

/** 按内容比较两个字符串集合，供双端保持引用稳定。 */
export function stringSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const v of a) {
    if (!b.has(v)) return false;
  }
  return true;
}
