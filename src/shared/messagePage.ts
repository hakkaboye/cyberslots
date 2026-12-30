/**
 * messagePage — 热冷统一消息分页、单条正文按需水合与全史轻索引共享契约（Phase 2 SSOT）。
 *
 * 设计红线：
 *  - `session:messages-page` 单页硬上限 `MESSAGE_PAGE_MAX_BYTES`（512 KiB），不豁免 `bulk-transfer`；
 *  - `direction === 'anchor'` 找不到 `anchorId` 时必须显式抛 `MessagePageError('ANCHOR_NOT_FOUND')`，严禁静默回退尾部；
 *  - 超大单条消息（如 > 512 KiB 纯文本）以 `bodyRef` 占位而非丢弃消息，用户展开/复制时经 `session:message-body-get` 无损回读；
 *  - `MessageHistoryIndex` 提供轻量的回合目录、未完成计划、跨引擎切换前错误定位与赛马锚点，冷会话零同步读盘、不污染常驻缓存。
 */

import type { SubagentProgressEvent, SubagentTranscriptEntry } from './domain/engine';
import type {
  ChatSelection,
  MonitorTaskView,
  PermissionOptionView,
  PlanEntry,
  RaceResultPayload,
  ReviewFindings,
  UnifiedMessage,
  WorkflowRunView,
} from './domain/session';
import type { ErrorDetail } from './errorDetail';
import type { SkillProposalsView } from './skillProposal';

/** 单页 IPC 传输体量硬上限（512 KiB，与 `CHANNEL_RESPONSE_WARN_BYTES` 严格同源）。 */
export const MESSAGE_PAGE_MAX_BYTES = 512 * 1024;

/** 默认每页目标消息条数（仍受回合边界对齐与 512 KiB 硬上限约束）。 */
export const MESSAGE_PAGE_DEFAULT_LIMIT = 40;

export type MessagePageDirection = 'tail' | 'before' | 'after' | 'anchor';

export interface MessagePageRequest {
  direction: MessagePageDirection;
  /** `before` / `after` 游标消息 id。 */
  cursorId?: string;
  /** `anchor` 定位目标消息 id（不存在时显式抛 `ANCHOR_NOT_FOUND`）。 */
  anchorId?: string;
  /** 期望最大消息条数（默认 40；对齐回合边界后若超字节预算会自动收窄）。 */
  limit?: number;
  /** 单页字节上限（自动封顶至 `MESSAGE_PAGE_MAX_BYTES`）。 */
  maxBytes?: number;
}

export interface MessagePageResult {
  sessionId: string;
  /** 主进程消息库权威修订号（冷会话为 0，热会话与 `MessageStore.revOf` 同源）。 */
  storeRev: number;
  /** 会话全量消息条数。 */
  totalCount: number;
  /** 本页在全量消息中的起始下标（含；空会话为 0）。 */
  startIndex: number;
  /** 本页在全量消息中的结束下标（不含；空会话为 0）。 */
  endIndex: number;
  hasBefore: boolean;
  hasAfter: boolean;
  messages: UnifiedMessage[];
  /** 因单条超页预算而转为 `bodyRef` 延迟加载的消息 id 列表（绝不丢消息）。 */
  omittedMessageIds?: string[];
  /** 本页实际估算/序列化 UTF-8 字节数（严格 `<= min(req.maxBytes, MESSAGE_PAGE_MAX_BYTES)`）。 */
  approxBytes: number;
}

export type MessagePageErrorCode = 'ANCHOR_NOT_FOUND' | 'CURSOR_NOT_FOUND' | 'COLD_READ_DEGRADED';

export class MessagePageError extends Error {
  override readonly name = 'MessagePageError';

  constructor(
    readonly code: MessagePageErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface MessageBodyPayload {
  text?: string;
  command?: string;
  diff?: { path: string; oldText?: string; newText?: string };
  patch?: string;
  input?: string;
  taskPrompt?: string;
  transcript?: SubagentTranscriptEntry[];
  events?: SubagentProgressEvent[];
  tail?: string[];
  skillProposals?: SkillProposalsView;
  findings?: ReviewFindings;
  workflow?: WorkflowRunView;
  monitor?: MonitorTaskView;
  images?: string[];
  locations?: string[];
  previewImage?: string;
  raceResult?: RaceResultPayload;
  planEntries?: PlanEntry[];
  question?: string;
  options?: PermissionOptionView[];
  errorDetail?: ErrorDetail;
  systemDetail?: string;
  selections?: ChatSelection[];
}

export interface MessageBodyResult {
  sessionId: string;
  storeRev: number;
  messageId: string;
  kind: UnifiedMessage['kind'];
  body: MessageBodyPayload;
}

export interface HistoryTurnOutlineItem {
  turnId: number;
  userMsgId?: string;
  firstMsgId: string;
  lastMsgId: string;
  msgStartIndex: number;
  msgEndIndex: number;
  messageCount: number;
  createdAt: number;
  /** 首条用户消息的轻量展示摘录（≤120 字，不携带大选区或整篇文本）。 */
  pinLabel?: string;
  selectionCount?: number;
  hasError?: boolean;
  hasPlan?: boolean;
}

export interface PendingPlanAnchor {
  id: string;
  turnId: number;
  msgIndex: number;
  entries: PlanEntry[];
  sessionLevel?: boolean;
}

export interface RaceAnchorItem {
  id: string;
  raceId: string;
  turnId: number;
  msgIndex: number;
  delivered: boolean;
}

export interface MessageHistoryIndex {
  sessionId: string;
  storeRev: number;
  totalCount: number;
  tailId: string | null;
  latestTurnId: number;
  turns: HistoryTurnOutlineItem[];
  /** 最新未完成计划锚点（向后兼容旧消费方）。 */
  pendingPlan?: PendingPlanAnchor;
  /** 全量 `PlanVisibilitySnapshot` 对应数据（含本回合已完成计划，供 `resolveVisiblePlanFromSnapshot` 运行态复用）。 */
  latestPlan?: PendingPlanAnchor;
  planCurrentTurnId?: number;
  /** 最后一个系统引擎切换分割线之前的错误消息 id 集合（与 `engineSwitch` 口径一致）。 */
  preSwitchErrorIds: string[];
  raceAnchors: RaceAnchorItem[];
}
