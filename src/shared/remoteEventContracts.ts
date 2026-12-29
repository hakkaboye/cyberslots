/**
 * Single source of truth for all desktop -> client JSON-RPC push events.
 *
 * Keeps payload types, delivery mode, resume/replay strategy, entity key derivation,
 * and host sync lane assignments unified across RemoteService, RemoteSessionResume,
 * Mobile RpcClient, and rpc-wire-parity-guard (W5/W6).
 */
import type { ArchiveDeleteFlowStatus } from './archiveDeleteFlow';
import type { AntigravityAccountPoolSnapshot } from './antigravity';
import type { AntigravityWarmupStatus } from './antigravityWarmup';
import type { DevicePerformanceMetrics } from './deviceMetrics';
import type { RaceDistillEvent } from './raceDistill';
import type { CronRun } from './domain/session';
import type {
  PendingApproval,
  PublicSettings,
  RemoteCronTask,
  RemoteNotificationItem,
  RemoteQueueConsumedItem,
  RemoteQueuedItem,
  RemoteRaceUpdatedEvent,
  RemoteScreencastFrame,
  RemoteScreencastState,
  RemoteSelectionRef,
  RemoteSubagentApplyStatus,
  RemoteTaskProgressEvent,
  RemoteToolActivity,
  SessionRuntimeView,
  SessionSummary,
} from './remote';
import type { RemoteSyncLane } from './remoteSync';
import { estimateRemotePayloadBytes } from './remoteMessageRefresh';
import type { XAgentTaskPublicView } from './xagent';
import type { SessionLinkLoopAlert, SessionLinkRecordView } from './sessionLink';

export interface RemoteDispatchAbortedEvent {
  sessionId: string;
  messageId?: string;
  origin: string;
  persisted?: boolean;
  phase?: string;
  text?: string;
  fileAttachments?: string[];
  selections?: RemoteSelectionRef[];
  reason?: string;
}

export interface RemoteEventMap {
  'antigravity.accountsUpdated': AntigravityAccountPoolSnapshot;
  'archive.deleteFlow': ArchiveDeleteFlowStatus;
  'antigravity.warmup': AntigravityWarmupStatus;
  'approval.new': PendingApproval;
  'approval.resolved': { sessionId: string; requestId: string; optionId?: string };
  'cron.runsUpdated': { runs: CronRun[] };
  'cron.updated': { items: RemoteCronTask[] };
  'device.metrics': DevicePerformanceMetrics;
  'device.revoked': Record<string, never>;
  'notification.updated': { items: RemoteNotificationItem[] };
  'race.updated': RemoteRaceUpdatedEvent;
  'race.distill': RaceDistillEvent;
  'screencast.frame': RemoteScreencastFrame;
  'screencast.state': RemoteScreencastState;
  'session.changesInvalidated': { sessionId: string };
  'session.dispatchAborted': RemoteDispatchAbortedEvent;
  'session.dispatching': { sessionId: string; active: boolean };
  'session.invalidate': { sessionId: string; reason?: string };
  'session.listChanged': { reason?: string };
  'session.queueConsumed': { sessionId: string; item: RemoteQueueConsumedItem };
  'session.queued': { sessionId: string; items: RemoteQueuedItem[] };
  'session.runtime': {
    sessionId: string;
    runtime: Partial<SessionRuntimeView> | Record<string, unknown>;
    partial?: boolean;
    producerEpoch?: number;
    runtimeSeq?: number;
  };
  'session.steerCancelled': { sessionId: string; messageId: string; reason: 'user' | 'engine' };
  'session.stream': { sessionId: string; turnId: number; append: string; offset?: number };
  'session.taskProgress': RemoteTaskProgressEvent;
  'session.thinking': {
    sessionId: string;
    turnId: number;
    append: string;
    offset?: number;
    reset?: boolean;
    ended?: boolean;
    messageId?: string;
  };
  'session.toolActivity': RemoteToolActivity;
  'session.turnEnded': { sessionId: string; turnId: number };
  'session.updated': SessionSummary;
  'settings.updated': PublicSettings;
  'subagent.applyStatus': RemoteSubagentApplyStatus;
  'terminal.data': { sessionId: string; terminalId?: string; data: string };
  'usage.update': {
    sessionId: string;
    used: number;
    size: number;
    producerEpoch?: number;
    runtimeSeq?: number;
  };
  'xagent.askReturnReady': { parentSessionId: string; tasks: XAgentTaskPublicView[] };
  'xagent.tasksChanged': { parentSessionId: string; tasks: XAgentTaskPublicView[] };
  'sessionLink.changed': { records: SessionLinkRecordView[]; alerts: SessionLinkLoopAlert[] };
  'prompts.changed': { count: number; updatedAt: number };
}

export type RemoteEventMethod = keyof RemoteEventMap;

export type RemotePushFn = <M extends RemoteEventMethod>(method: M, params: RemoteEventMap[M]) => void;

export type RemotePushToFn = <M extends RemoteEventMethod>(
  connId: string,
  method: M,
  params: RemoteEventMap[M],
) => void;

export type RemoteDeliveryKind = 'broadcast' | 'unicast' | 'both';
export type RemotePayloadKind = 'snapshot' | 'entity' | 'entity-delete' | 'stream' | 'ephemeral' | 'invalidation' | 'edge-event' | 'lifecycle';
export type RemoteConsumerKind = 'store' | 'overlay' | 'client-lifecycle';

export type RemoteReplayPolicy =
  | { kind: 'ignore' }
  | { kind: 'append' }
  | { kind: 'global-idempotent' }
  | { kind: 'stream-fold'; sessionField: string }
  | {
      kind: 'entity-latest';
      keyFields: readonly string[];
      /** Optional shared dedupe namespace across paired events (e.g. approval.new + approval.resolved). */
      entityFamily?: string;
    }
  | {
      kind: 'entity-latest-unless';
      keyFields: readonly string[];
      unlessField: string;
      unlessEquals: string;
    };

export interface RemoteSyncTargetSpec {
  lane: RemoteSyncLane;
  keyFields: readonly string[];
  /** True for full-lane snapshots emitted over push (e.g. cron.updated, notification.updated). */
  authoritative?: boolean;
}

export type RemoteBackpressurePolicy = 'shed-ephemeral' | 'coalesce-latest' | 'reliable-ordered' | 'drop-frame';
export type RemotePayloadTier = 'tiny' | 'standard' | 'large-stream';

export interface RemoteEventContract<M extends RemoteEventMethod = RemoteEventMethod> {
  readonly method: M;
  readonly delivery: RemoteDeliveryKind;
  readonly payloadKind: RemotePayloadKind;
  readonly consumer: RemoteConsumerKind;
  readonly replay: RemoteReplayPolicy;
  readonly backpressure: RemoteBackpressurePolicy;
  readonly maxPayloadTier: RemotePayloadTier;
  readonly rateLimit?: 'exempt';
  readonly sync?: RemoteSyncTargetSpec;
}

export const REMOTE_EVENT_CONTRACTS: { readonly [M in RemoteEventMethod]: RemoteEventContract<M> } = {
  'antigravity.accountsUpdated': {
    method: 'antigravity.accountsUpdated',
    delivery: 'broadcast',
    payloadKind: 'snapshot',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'global-idempotent' },
  },
  'archive.deleteFlow': {
    method: 'archive.deleteFlow',
    delivery: 'broadcast',
    payloadKind: 'snapshot',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'global-idempotent' },
  },
  'antigravity.warmup': {
    method: 'antigravity.warmup',
    delivery: 'broadcast',
    payloadKind: 'snapshot',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'global-idempotent' },
    sync: { lane: 'antigravityWarmup', keyFields: [], authoritative: true },
  },
  'approval.new': {
    method: 'approval.new',
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'entity-latest', keyFields: ['sessionId', 'requestId'], entityFamily: 'approval' },
    sync: { lane: 'approvals', keyFields: ['sessionId', 'requestId'] },
  },
  'approval.resolved': {
    method: 'approval.resolved',
    delivery: 'broadcast',
    payloadKind: 'entity-delete',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'entity-latest', keyFields: ['sessionId', 'requestId'], entityFamily: 'approval' },
    sync: { lane: 'approvals', keyFields: ['sessionId', 'requestId'] },
  },
  'cron.runsUpdated': {
    method: 'cron.runsUpdated',
    delivery: 'broadcast',
    payloadKind: 'snapshot',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'global-idempotent' },
    sync: { lane: 'cronRuns', keyFields: [], authoritative: true },
  },
  'cron.updated': {
    method: 'cron.updated',
    delivery: 'broadcast',
    payloadKind: 'snapshot',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'global-idempotent' },
    sync: { lane: 'crons', keyFields: [], authoritative: true },
  },
  'device.metrics': {
    method: 'device.metrics',
    delivery: 'both',
    payloadKind: 'ephemeral',
    consumer: 'store',
    backpressure: 'shed-ephemeral',
    maxPayloadTier: 'tiny',
    replay: { kind: 'ignore' },
  },
  'device.revoked': {
    method: 'device.revoked',
    delivery: 'unicast',
    payloadKind: 'lifecycle',
    consumer: 'client-lifecycle',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'ignore' },
  },
  'notification.updated': {
    method: 'notification.updated',
    delivery: 'broadcast',
    payloadKind: 'snapshot',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'global-idempotent' },
    sync: { lane: 'notifications', keyFields: [], authoritative: true },
  },
  'race.updated': {
    method: 'race.updated',
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'entity-latest', keyFields: ['raceId'] },
  },
  'race.distill': {
    method: 'race.distill',
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'entity-latest', keyFields: ['hostSessionId', 'taskId'] },
  },
  'screencast.frame': {
    method: 'screencast.frame',
    delivery: 'unicast',
    payloadKind: 'ephemeral',
    consumer: 'overlay',
    backpressure: 'drop-frame',
    maxPayloadTier: 'large-stream',
    rateLimit: 'exempt',
    replay: { kind: 'ignore' },
  },
  'screencast.state': {
    method: 'screencast.state',
    delivery: 'unicast',
    payloadKind: 'snapshot',
    consumer: 'overlay',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'ignore' },
  },
  'session.changesInvalidated': {
    method: 'session.changesInvalidated',
    delivery: 'broadcast',
    payloadKind: 'invalidation',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'entity-latest', keyFields: ['sessionId'] },
  },
  'session.dispatchAborted': {
    method: 'session.dispatchAborted',
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'append' },
  },
  'session.dispatching': {
    method: 'session.dispatching',
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'entity-latest', keyFields: ['sessionId'] },
  },
  'session.invalidate': {
    method: 'session.invalidate',
    delivery: 'both',
    payloadKind: 'invalidation',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: {
      kind: 'entity-latest-unless',
      keyFields: ['sessionId'],
      unlessField: 'reason',
      unlessEquals: 'undo',
    },
  },
  'session.listChanged': {
    method: 'session.listChanged',
    delivery: 'broadcast',
    payloadKind: 'invalidation',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'global-idempotent' },
  },
  'session.queueConsumed': {
    method: 'session.queueConsumed',
    delivery: 'broadcast',
    payloadKind: 'edge-event',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'append' },
  },
  'session.queued': {
    method: 'session.queued',
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'entity-latest', keyFields: ['sessionId'] },
    sync: { lane: 'queues', keyFields: ['sessionId'] },
  },
  'session.runtime': {
    method: 'session.runtime',
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'large-stream',
    replay: { kind: 'append' },
  },
  'session.steerCancelled': {
    method: 'session.steerCancelled',
    delivery: 'broadcast',
    payloadKind: 'edge-event',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'append' },
  },
  'session.stream': {
    method: 'session.stream',
    delivery: 'both',
    payloadKind: 'stream',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'large-stream',
    replay: { kind: 'stream-fold', sessionField: 'sessionId' },
  },
  'session.taskProgress': {
    method: 'session.taskProgress',
    delivery: 'both',
    payloadKind: 'stream',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'large-stream',
    replay: { kind: 'stream-fold', sessionField: 'sessionId' },
  },
  'session.thinking': {
    method: 'session.thinking',
    delivery: 'both',
    payloadKind: 'stream',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'large-stream',
    replay: { kind: 'stream-fold', sessionField: 'sessionId' },
  },
  'session.toolActivity': {
    method: 'session.toolActivity',
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'entity-latest', keyFields: ['sessionId', 'kind'] },
    sync: { lane: 'toolActivity', keyFields: ['sessionId', 'kind'] },
  },
  'session.turnEnded': {
    method: 'session.turnEnded',
    delivery: 'both',
    payloadKind: 'edge-event',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'append' },
  },
  'session.updated': {
    method: 'session.updated',
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'entity-latest', keyFields: ['id'] },
    sync: { lane: 'sessions', keyFields: ['id'] },
  },
  'settings.updated': {
    method: 'settings.updated',
    delivery: 'broadcast',
    payloadKind: 'snapshot',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'global-idempotent' },
    sync: { lane: 'settings', keyFields: [], authoritative: true },
  },
  'subagent.applyStatus': {
    method: 'subagent.applyStatus',
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'entity-latest', keyFields: ['engine'] },
    sync: { lane: 'subagentApply', keyFields: ['engine'] },
  },
  'terminal.data': {
    method: 'terminal.data',
    delivery: 'broadcast',
    payloadKind: 'ephemeral',
    consumer: 'overlay',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'large-stream',
    rateLimit: 'exempt',
    replay: { kind: 'ignore' },
  },
  'usage.update': {
    method: 'usage.update',
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'tiny',
    replay: { kind: 'append' },
  },
  'xagent.askReturnReady': {
    method: 'xagent.askReturnReady',
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'entity-latest', keyFields: ['parentSessionId'] },
    sync: { lane: 'xagent', keyFields: ['parentSessionId'] },
  },
  'xagent.tasksChanged': {
    method: 'xagent.tasksChanged',
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'entity-latest', keyFields: ['parentSessionId'] },
    sync: { lane: 'xagent', keyFields: ['parentSessionId'] },
  },
  'sessionLink.changed': {
    method: 'sessionLink.changed',
    delivery: 'broadcast',
    payloadKind: 'snapshot',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'standard',
    replay: { kind: 'global-idempotent' },
    sync: { lane: 'sessionLinks', keyFields: [], authoritative: true },
  },
  'prompts.changed': {
    method: 'prompts.changed',
    delivery: 'broadcast',
    payloadKind: 'invalidation',
    consumer: 'store',
    backpressure: 'reliable-ordered',
    maxPayloadTier: 'tiny',
    replay: { kind: 'global-idempotent' },
  },
};

export const REMOTE_EVENT_METHODS = Object.freeze(Object.keys(REMOTE_EVENT_CONTRACTS) as RemoteEventMethod[]);

function asObjectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function readCompositeKey(rec: Record<string, unknown>, fields: readonly string[]): string | null {
  if (fields.length === 0) return '*';
  const parts: string[] = [];
  for (const field of fields) {
    const val = rec[field];
    if (typeof val !== 'string' || !val) return null;
    parts.push(val);
  }
  return parts.join('\n');
}

export function getRemoteEventContract(method: string): RemoteEventContract | undefined {
  return Object.prototype.hasOwnProperty.call(REMOTE_EVENT_CONTRACTS, method)
    ? REMOTE_EVENT_CONTRACTS[method as RemoteEventMethod]
    : undefined;
}

export function isResumeIgnoredMethod(method: string): boolean {
  const contract = getRemoteEventContract(method);
  return contract ? contract.replay.kind === 'ignore' : false;
}

export function isResumeStreamFoldedMethod(method: string): boolean {
  const contract = getRemoteEventContract(method);
  return contract ? contract.replay.kind === 'stream-fold' : false;
}

export function extractResumeStreamSessionId(method: string, params: unknown): string | null {
  const contract = getRemoteEventContract(method);
  if (!contract || contract.replay.kind !== 'stream-fold') return null;
  const rec = asObjectRecord(params);
  if (!rec) return null;
  const val = rec[contract.replay.sessionField];
  return typeof val === 'string' && val ? val : null;
}

export function dedupeKeyForRemoteEvent(method: string, params: unknown): string | null {
  const contract = getRemoteEventContract(method);
  if (!contract) return null;
  const { replay } = contract;
  if (replay.kind === 'global-idempotent') return `global:${method}`;
  if (replay.kind === 'entity-latest') {
    const rec = asObjectRecord(params);
    if (!rec) return null;
    const key = readCompositeKey(rec, replay.keyFields);
    if (!key) return null;
    return `${replay.entityFamily ?? method}:${key}`;
  }
  if (replay.kind === 'entity-latest-unless') {
    const rec = asObjectRecord(params);
    if (!rec || rec[replay.unlessField] === replay.unlessEquals) return null;
    const key = readCompositeKey(rec, replay.keyFields);
    return key ? `${method}:${key}` : null;
  }
  return null;
}

export function resolveSyncTargetForRemoteEvent(
  method: string,
  params: unknown,
): { lane: RemoteSyncLane; key: string; authoritative: boolean } | null {
  const contract = getRemoteEventContract(method);
  if (!contract?.sync) return null;
  const { lane, keyFields, authoritative } = contract.sync;
  if (keyFields.length === 0) {
    return { lane, key: '*', authoritative: authoritative ?? true };
  }
  const rec = asObjectRecord(params);
  if (!rec) return null;
  const key = readCompositeKey(rec, keyFields);
  if (!key) return null;
  return { lane, key, authoritative: authoritative ?? false };
}

/** 隐藏连接允许直通的轻量终态 `session.taskProgress` 转录字符上限（16 KiB，防慢消费者积压）。 */
export const HIDDEN_TASK_PROGRESS_MAX_CHARS = 16 * 1024;

/** 显式终态白名单：严禁使用排除法（避免把 `running` 或缺省 `status` 误判为终态）。 */
export function isTerminalTaskProgressStatus(status: unknown): boolean {
  return status === 'completed' || status === 'failed' || status === 'canceled';
}

/** 判定是否为终态 `session.taskProgress` 推送（供 `RemoteSessionResume` 回放与隐藏放行共用）。 */
export function isTerminalTaskProgressEvent(method: string, params: unknown): boolean {
  if (method !== 'session.taskProgress') return false;
  const rec = asObjectRecord(params);
  return Boolean(rec && isTerminalTaskProgressStatus(rec.status));
}

/** 任意 `session.taskProgress` 事件的同卡身份键（供回放环驱逐同卡过期终态与去重共用）。 */
export function taskProgressEntityKey(method: string, params: unknown): string | null {
  if (method !== 'session.taskProgress') return null;
  const rec = asObjectRecord(params);
  if (!rec) return null;
  const key = readCompositeKey(rec, ['sessionId', 'messageId']);
  return key ? `taskProgress:${key}` : null;
}

/** 终态 `session.taskProgress` 在回放环内的同卡去重键（保留 `dedupeKeyForRemoteEvent` 既有口径不变）。 */
export function taskProgressReplayDedupeKey(method: string, params: unknown): string | null {
  if (!isTerminalTaskProgressEvent(method, params)) return null;
  return taskProgressEntityKey(method, params);
}

/**
 * 终态 `session.taskProgress` 进回放环前的整字段瘦身（契约 642：只整字段剥离 `transcript`，
 * 严禁任何字符串截断；完整转录由随后同步下发的 `session.invalidate` + 按需拉取兜底）。
 */
export function stripTaskProgressTranscriptForResume(params: unknown): Record<string, unknown> | null {
  const rec = asObjectRecord(params);
  if (!rec) return null;
  const { transcript: _omitted, ...compact } = rec;
  return compact;
}

function stringLen(value: unknown): number {
  return typeof value === 'string' ? value.length : 0;
}

/** 判定终态 `session.taskProgress` 载荷是否足够轻量、可穿透隐藏连接实时送达（同时守住 `transcript` 与大型 `workflow`）。 */
export function isCompactHiddenTaskProgress(params: unknown): boolean {
  const rec = asObjectRecord(params);
  if (!rec) return false;
  if (rec.workflow !== undefined && estimateRemotePayloadBytes(rec.workflow) > HIDDEN_TASK_PROGRESS_MAX_CHARS * 2) {
    return false;
  }
  const tx = rec.transcript;
  if (!Array.isArray(tx) || tx.length === 0) return true;
  let chars = 0;
  for (let i = 0; i < tx.length; i += 1) {
    const entry = asObjectRecord(tx[i]);
    if (!entry) continue;
    const diff = asObjectRecord(entry.diff);
    chars +=
      stringLen(entry.text) +
      stringLen(entry.input) +
      stringLen(entry.output) +
      stringLen(entry.patch) +
      (diff ? stringLen(diff.oldText) + stringLen(diff.newText) : 0);
    if (chars > HIDDEN_TASK_PROGRESS_MAX_CHARS) return false;
  }
  return true;
}

/** Deterministic entity key builder matching sync target conventions. */
export function buildSyncEntityKey(...parts: readonly string[]): string {
  return parts.join('\n');
}
