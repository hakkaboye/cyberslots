/**
 * taskProgressOverlay — 手机端 `session.taskProgress` / `session.toolActivity` 轻量实时叠加层。
 *
 * 为什么拆分并单调合并：
 *  1) 抽离自祖父基线 `remoteStore.ts`（契约 452 体量棘轮），守住主 store 预算；
 *  2) 与 `session.invalidate`（2.5s refetch）+ `getMessagesTail` 并发到达时，任一侧都可能
 *     携带更早或更晚的快照：合并遵循单调推进（代次 runEpoch → 终态/settled → 字节长度），
 *     绝不让迟到的旧推送或正在途中的旧列表回退已完成的步骤。
 */

import type { SubagentTranscriptEntry } from '@shared/types';
import type { RemoteSubagentActivity } from '@shared/subagentLiveness';
import { mergeSubagentTranscript } from '@shared/messageFold';
import type {
  RemoteMessage,
  RemoteTaskCardView,
  RemoteTaskProgressEvent,
  RemoteToolActivity,
  RemoteTranscriptEntry,
  RemoteWorkflowRunView,
  ToolCallStatus,
} from '../rpc/protocol';

const MAX_TASK_PROGRESS_OVERLAYS = 120;

export type ToolActivityMap = Record<string, { browser?: RemoteToolActivity; computer?: RemoteToolActivity }>;

export interface TaskProgressOverlay {
  sessionId: string;
  messageId: string;
  status: ToolCallStatus;
  runEpoch?: number;
  wave?: number;
  line?: string;
  transcriptReset?: boolean;
  transcript?: RemoteTranscriptEntry[];
  transcriptIds?: string[];
  activity?: RemoteSubagentActivity;
  workflow?: RemoteWorkflowRunView;
  durationMs?: number;
  receipt?: boolean;
  bgTracking?: 'live' | 'detached';
  bgFallbackSettled?: boolean;
  subagent?: RemoteTaskProgressEvent['subagent'];
  updatedAt: number;
}

export type TaskProgressMap = Record<string, TaskProgressOverlay>;

export function taskProgressKey(sessionId: string, messageId: string): string {
  return `${sessionId}\0${messageId}`;
}

export function isActiveToolStatus(status: ToolCallStatus): boolean {
  return status === 'pending' || status === 'in_progress';
}

const toolActivityLocalAt = new Map<string, number>();

export function getToolActivityLocalAt(sessionId: string): number | undefined {
  return toolActivityLocalAt.get(sessionId);
}

export function clearToolActivityLocalAt(sessionId?: string): void {
  if (sessionId === undefined) toolActivityLocalAt.clear();
  else toolActivityLocalAt.delete(sessionId);
}

export function applyToolActivityEvent(
  curMap: ToolActivityMap,
  payload: unknown,
  now = Date.now(),
): ToolActivityMap {
  const a = payload as RemoteToolActivity;
  const sid = String(a?.sessionId ?? '');
  if (!sid || (a.kind !== 'browser' && a.kind !== 'computer')) return curMap;
  const cur = curMap[sid] ?? {};
  const prev = cur[a.kind];
  if (a.acting || prev?.acting) {
    toolActivityLocalAt.set(sid, now);
  }
  // 仅在收口进入驻留展示（!acting）时沿用上帧摘要；新轮次 acting=true 未带摘要时绝不继承上一轮/上一子代理的陈旧摘要
  const merged: RemoteToolActivity =
    !a.acting && a.summary === undefined && prev?.summary
      ? { ...a, summary: prev.summary }
      : a;
  return { ...curMap, [sid]: { ...cur, [a.kind]: merged } };
}

/**
 * Reconciles a session's authoritative tool-activity snapshot (from `screencast.activity` RPC).
 * When a kind is present, updates it; when absent, clears stale `acting: true` entries
 * while preserving already-settled `acting: false` records used for the 30s linger pill.
 */
export function reconcileToolActivitiesSnapshot(
  curMap: ToolActivityMap,
  sessionId: string,
  activities: readonly RemoteToolActivity[],
  now = Date.now(),
): ToolActivityMap {
  if (!sessionId) return curMap;
  const curEntry = curMap[sessionId];
  const byKind: { browser?: RemoteToolActivity; computer?: RemoteToolActivity } = {};
  for (const act of activities) {
    if (!act || act.sessionId !== sessionId) continue;
    if (act.kind === 'browser' || act.kind === 'computer') {
      byKind[act.kind] = act;
    }
  }
  if (!byKind.browser && curEntry?.browser && !curEntry.browser.acting) {
    byKind.browser = curEntry.browser;
  }
  if (!byKind.computer && curEntry?.computer && !curEntry.computer.acting) {
    byKind.computer = curEntry.computer;
  }
  if ((byKind.browser?.acting && !curEntry?.browser?.acting) || (byKind.computer?.acting && !curEntry?.computer?.acting)) {
    toolActivityLocalAt.set(sessionId, now);
  }
  const hasAny = Boolean(byKind.browser || byKind.computer);
  if (!hasAny) {
    toolActivityLocalAt.delete(sessionId);
    if (!(sessionId in curMap)) return curMap;
    const next = { ...curMap };
    delete next[sessionId];
    return next;
  }
  if (curEntry && curEntry.browser === byKind.browser && curEntry.computer === byKind.computer) {
    return curMap;
  }
  return { ...curMap, [sessionId]: byKind };
}

export function applyTaskProgressEvent(
  curMap: TaskProgressMap,
  payload: unknown,
  now = Date.now(),
): TaskProgressMap {
  const ev = payload as Partial<RemoteTaskProgressEvent> | null | undefined;
  const sid = String(ev?.sessionId ?? '');
  const mid = String(ev?.messageId ?? '');
  if (!sid || !mid || !ev?.status) return curMap;

  const key = taskProgressKey(sid, mid);
  const prev = curMap[key];
  const prevEpoch = prev?.runEpoch ?? 1;
  const evEpoch = ev.runEpoch ?? 1;
  if (prev !== undefined && evEpoch < prevEpoch) {
    return curMap;
  }
  const epochChanged = prev !== undefined && evEpoch > prevEpoch;
  if (!epochChanged && prev !== undefined && (ev.wave ?? 1) < (prev.wave ?? 1)) {
    return curMap;
  }
  const waveChanged =
    !epochChanged && prev !== undefined && (ev.wave ?? 1) > (prev.wave ?? 1);
  const resetRunMeta = epochChanged || waveChanged;
  const nextWave =
    epochChanged
      ? ev.wave !== undefined && ev.wave > 1
        ? ev.wave
        : undefined
      : Math.max(prev?.wave ?? 1, ev.wave ?? 1) > 1
        ? Math.max(prev?.wave ?? 1, ev.wave ?? 1)
        : undefined;
  const reset = !!ev.transcriptReset || epochChanged;

  const prevTx = reset ? undefined : prev?.transcript;
  const mergedTx = ev.transcript?.length
    ? (mergeSubagentTranscript(
        prevTx as SubagentTranscriptEntry[] | undefined,
        ev.transcript as SubagentTranscriptEntry[],
      ) as RemoteTranscriptEntry[])
    : prevTx;

  const prevSub = epochChanged
    ? undefined
    : waveChanged && prev?.subagent
      ? { ...prev.subagent, stats: undefined, resultSource: undefined }
      : prev?.subagent;
  const nextSubagent: RemoteTaskProgressEvent['subagent'] | undefined =
    prevSub || ev.subagent ? { ...prevSub, ...ev.subagent } : undefined;
  const nextDurationMs =
    ev.durationMs !== undefined ? ev.durationMs : resetRunMeta ? undefined : prev?.durationMs;
  const nextReceipt =
    ev.receipt !== undefined ? ev.receipt : resetRunMeta ? undefined : prev?.receipt;
  const nextBgTracking =
    ev.bgTracking !== undefined ? ev.bgTracking : resetRunMeta ? undefined : prev?.bgTracking;
  const nextBgFallbackSettled =
    ev.bgFallbackSettled !== undefined
      ? ev.bgFallbackSettled
      : resetRunMeta
        ? undefined
        : prev?.bgFallbackSettled;

  const next: TaskProgressOverlay = {
    sessionId: sid,
    messageId: mid,
    status: ev.status,
    runEpoch: ev.runEpoch ?? prev?.runEpoch,
    ...(nextWave !== undefined ? { wave: nextWave } : {}),
    line: ev.line !== undefined ? (ev.line || undefined) : (resetRunMeta ? undefined : prev?.line),
    ...(reset || prev?.transcriptReset ? { transcriptReset: true } : {}),
    ...(mergedTx ? { transcript: mergedTx } : {}),
    transcriptIds: ev.transcriptIds?.length ? ev.transcriptIds : prev?.transcriptIds,
    activity: ev.activity ?? (reset || waveChanged ? undefined : prev?.activity),
    workflow: (ev.workflow as RemoteWorkflowRunView | undefined) ?? (epochChanged ? undefined : prev?.workflow),
    ...(nextDurationMs !== undefined ? { durationMs: nextDurationMs } : {}),
    ...(nextReceipt !== undefined ? { receipt: nextReceipt } : {}),
    ...(nextBgTracking !== undefined ? { bgTracking: nextBgTracking } : {}),
    ...(nextBgFallbackSettled !== undefined ? { bgFallbackSettled: nextBgFallbackSettled } : {}),
    ...(nextSubagent ? { subagent: nextSubagent } : {}),
    updatedAt: now,
  };

  const out: TaskProgressMap = { ...curMap, [key]: next };
  const keys = Object.keys(out);
  if (keys.length > MAX_TASK_PROGRESS_OVERLAYS) {
    // 先淘汰已终态的最旧条目，再淘汰活跃的最旧条目，保证活跃视图不被挤掉。
    let evictKey: string | undefined;
    let oldestSettledAt = Infinity;
    let oldestAnyKey: string | undefined;
    let oldestAnyAt = Infinity;
    for (const k of keys) {
      if (k === key) continue;
      const item = out[k];
      if (item.updatedAt < oldestAnyAt) {
        oldestAnyAt = item.updatedAt;
        oldestAnyKey = k;
      }
      if (!isActiveToolStatus(item.status) && item.updatedAt < oldestSettledAt) {
        oldestSettledAt = item.updatedAt;
        evictKey = k;
      }
    }
    const target = evictKey ?? oldestAnyKey;
    if (target) delete out[target];
  }
  return out;
}

export function pruneTaskProgressForSession(curMap: TaskProgressMap, sessionId: string): TaskProgressMap {
  if (!sessionId) return curMap;
  const prefix = `${sessionId}\0`;
  let touched = false;
  for (const k of Object.keys(curMap)) {
    if (k.startsWith(prefix)) {
      touched = true;
      break;
    }
  }
  if (!touched) return curMap;
  const next: TaskProgressMap = {};
  for (const [k, v] of Object.entries(curMap)) {
    if (!k.startsWith(prefix)) next[k] = v;
  }
  return next;
}

export interface PruneTaskProgressOptions {
  /** 保护尚未被本次拉取覆盖的 prefix 消息 ID，禁止被 `staleBeforeMs` 盲清。 */
  excludeMessageIds?: ReadonlySet<string>;
  /** 仅针对指定 messageId 集合执行水位裁剪（用于拆批续拉逐批精准清旧）。 */
  onlyMessageIds?: ReadonlySet<string>;
}

/** 清除早于水位 `cutoffMs`（例如 `stale` 重连前残留）的叠加层；支持会话范围与 ID 保护/白名单。 */
export function pruneTaskProgressBefore(
  curMap: TaskProgressMap,
  cutoffMs: number,
  sessionId?: string,
  opts?: PruneTaskProgressOptions,
): TaskProgressMap {
  if (!(cutoffMs > 0)) return curMap;
  const prefix = sessionId ? `${sessionId}\0` : '';
  const exclude = opts?.excludeMessageIds;
  const only = opts?.onlyMessageIds;
  let next: TaskProgressMap | null = null;
  for (const k of Object.keys(curMap)) {
    if (prefix && !k.startsWith(prefix)) continue;
    const item = curMap[k]!;
    if (exclude?.has(item.messageId)) continue;
    if (only && !only.has(item.messageId)) continue;
    if (item.updatedAt < cutoffMs) {
      if (!next) next = { ...curMap };
      delete next[k];
    }
  }
  return next ?? curMap;
}

/** 统一比较 overlay 与消息的 `(runEpoch, wave)` 代次关系（全仓缺省 runEpoch 统一归一为 1，单源防漂移）。 */
function compareOverlayGeneration(
  overlay: TaskProgressOverlay | undefined,
  msgEpoch: number | undefined,
  msgWave: number,
): { stale: boolean; epochAhead: boolean; waveAhead: boolean; overlayAhead: boolean } {
  if (!overlay) {
    return { stale: false, epochAhead: false, waveAhead: false, overlayAhead: false };
  }
  const ovEpoch = overlay.runEpoch ?? 1;
  const mEpoch = msgEpoch ?? 1;
  const staleByEpoch = ovEpoch < mEpoch;
  const sameEpoch = ovEpoch === mEpoch;
  const staleByWave = sameEpoch && (overlay.wave ?? 1) < msgWave;
  const stale = staleByEpoch || staleByWave;
  if (stale) {
    return { stale: true, epochAhead: false, waveAhead: false, overlayAhead: false };
  }
  const epochAhead = ovEpoch > mEpoch;
  const waveAhead = sameEpoch && (overlay.wave ?? 1) > msgWave;
  return { stale: false, epochAhead, waveAhead, overlayAhead: epochAhead || waveAhead };
}

/**
 * 判定服务端落盘基线 `base` 的过程流是否**严格领先**于本地 `overlayTx`：
 *  - 任一方为空一律返回 `false`（绝不让旧基线压掉仅推 `line` 的纯进度行 overlay）；
 *  - 仅在末条 `seq` 严格更大、或同 `seq` 且基线条目严格更成熟时返回 `true`。
 */
export function isBaseTranscriptAhead(
  base: readonly RemoteTranscriptEntry[] | undefined,
  overlayTx: readonly RemoteTranscriptEntry[] | undefined,
): boolean {
  if (!base?.length || !overlayTx?.length) return false;
  const baseLast = base[base.length - 1]!;
  const ovLast = overlayTx[overlayTx.length - 1]!;
  if (baseLast.seq !== ovLast.seq) return baseLast.seq > ovLast.seq;
  return isEntryMoreAdvanced(baseLast, ovLast) && !isEntryMoreAdvanced(ovLast, baseLast);
}

/** 收集当前窗口中存在未过期活跃/领先叠加层的消息 ID（供 `collectMutableWindowIds` 覆盖 Wave 2 续跑卡）。 */
export function collectOverlayActiveMessageIds(
  curMap: TaskProgressMap,
  sessionId: string,
  items: readonly RemoteMessage[],
): Set<string> {
  const out = new Set<string>();
  if (!sessionId || items.length === 0) return out;
  const prefix = `${sessionId}\0`;
  let hasAny = false;
  for (const k of Object.keys(curMap)) {
    if (k.startsWith(prefix)) {
      hasAny = true;
      break;
    }
  }
  if (!hasAny) return out;
  for (let i = 0; i < items.length; i += 1) {
    const m = items[i]!;
    if (m.kind !== 'tool_call') continue;
    const ov = curMap[taskProgressKey(sessionId, m.id)];
    if (!ov) continue;
    const gen = compareOverlayGeneration(ov, m.task?.subagent?.runEpoch, m.task?.subagent?.wave ?? 1);
    if (!gen.stale && (isActiveToolStatus(ov.status) || gen.overlayAhead)) out.add(m.id);
  }
  return out;
}

function entryPayloadLength(e: RemoteTranscriptEntry): number {
  return (
    (e.text?.length ?? 0) +
    (e.input?.length ?? 0) +
    (e.output?.length ?? 0) +
    (e.patch?.length ?? 0) +
    (e.diff?.oldText?.length ?? 0) +
    (e.diff?.newText?.length ?? 0)
  );
}

function entryEditMetaCount(e: RemoteTranscriptEntry): number {
  let n = 0;
  if (e.locations?.length) n += 1;
  if (e.diff !== undefined) n += 1;
  if (e.patch !== undefined) n += 1;
  if (e.changeKind !== undefined) n += 1;
  if (e.additions !== undefined) n += 1;
  if (e.deletions !== undefined) n += 1;
  return n;
}

function isEntryMoreAdvanced(cand: RemoteTranscriptEntry, base: RemoteTranscriptEntry): boolean {
  const candSettled = cand.streaming !== true;
  const baseSettled = base.streaming !== true;
  if (candSettled !== baseSettled) return candSettled;
  if (cand.ok !== undefined && base.ok === undefined) return true;
  if (cand.ok === undefined && base.ok !== undefined) return false;
  const candHasStructured = cand.diff !== undefined || cand.patch !== undefined;
  const baseHasStructured = base.diff !== undefined || base.patch !== undefined;
  if (candHasStructured !== baseHasStructured) return candHasStructured;
  const candMeta = entryEditMetaCount(cand);
  const baseMeta = entryEditMetaCount(base);
  if (candMeta < baseMeta) return false;
  return entryPayloadLength(cand) >= entryPayloadLength(base);
}

export function mergeLiveTranscript(params: {
  base: RemoteTranscriptEntry[] | undefined;
  overlay: TaskProgressOverlay | undefined;
  msgRunEpoch: number | undefined;
}): RemoteTranscriptEntry[] {
  const { base, overlay, msgRunEpoch } = params;
  if (!overlay) return base ?? [];
  const overlayTx = overlay.transcript;

  const ovEpoch = overlay.runEpoch ?? 1;
  const mEpoch = msgRunEpoch ?? 1;
  if (ovEpoch < mEpoch) {
    return base ?? [];
  }
  // 代次领先时（含 1-RTT 剥离 transcript 的终态 Epoch 2 回放或重跑首帧）：绝不泄漏 Epoch 1 旧 base。
  if (ovEpoch > mEpoch) {
    return overlayTx ?? [];
  }
  if (!overlayTx?.length) return base ?? [];
  if (
    overlay.transcriptReset &&
    base?.length &&
    base.every((b) => !overlayTx.some((o) => o.seq === b.seq)) &&
    base[0].seq < overlayTx[0].seq
  ) {
    return overlayTx;
  }

  const out: RemoteTranscriptEntry[] = base ? [...base] : [];
  const at = new Map<number, number>();
  out.forEach((e, i) => at.set(e.seq, i));
  const minBaseSeq = out.length ? out[0].seq : -Infinity;
  let lastOutSeq = out.length ? out[out.length - 1].seq : -Infinity;
  let needsSort = false;

  for (const cand of overlayTx) {
    const idx = at.get(cand.seq);
    if (idx !== undefined) {
      if (isEntryMoreAdvanced(cand, out[idx])) out[idx] = cand;
      continue;
    }
    if (out.length === 0 || cand.seq > minBaseSeq) {
      if (cand.seq < lastOutSeq) needsSort = true;
      else lastOutSeq = cand.seq;
      at.set(cand.seq, out.length);
      out.push(cand);
    }
  }
  if (needsSort) out.sort((a, b) => a.seq - b.seq);
  return out;
}

type TaskSubagentView = RemoteTaskCardView['subagent'];

function mergeSubagentFields(
  base: TaskSubagentView | undefined,
  over: Partial<NonNullable<TaskSubagentView>> | undefined,
): TaskSubagentView | undefined {
  if (!base && !over) return undefined;
  const merged = { ...base, ...over } as Record<string, unknown>;
  for (const k of Object.keys(merged)) {
    if (merged[k] === undefined) delete merged[k];
  }
  return Object.keys(merged).length > 0 ? (merged as TaskSubagentView) : undefined;
}

function resolveEffectiveTaskMeta(params: {
  msgStatus: ToolCallStatus;
  taskView: RemoteTaskCardView | undefined;
  validOverlay: TaskProgressOverlay | undefined;
  epochAhead: boolean;
  overlayAhead: boolean;
  baseAhead: boolean;
  msgDurationMs: number | undefined;
  msgBgFallbackSettled: boolean | undefined;
}): {
  status: ToolCallStatus;
  durationMs: number | undefined;
  receipt: boolean | undefined;
  bgTracking: 'live' | 'detached' | undefined;
  bgFallbackSettled: boolean;
  subagent: TaskSubagentView | undefined;
} {
  const { msgStatus, taskView, validOverlay, epochAhead, overlayAhead, baseAhead, msgDurationMs, msgBgFallbackSettled } = params;
  const msgFallback = msgBgFallbackSettled === true || taskView?.bgFallbackSettled === true;
  if (!validOverlay) {
    return {
      status: msgStatus,
      durationMs: msgDurationMs,
      receipt: taskView?.receipt,
      bgTracking: taskView?.bgTracking,
      bgFallbackSettled: msgFallback,
      subagent: taskView?.subagent,
    };
  }
  if (overlayAhead) {
    const baseSub: TaskSubagentView | undefined = epochAhead
      ? {
          ...(taskView?.subagent?.agentType !== undefined ? { agentType: taskView.subagent.agentType } : {}),
          ...(taskView?.subagent?.name !== undefined ? { name: taskView.subagent.name } : {}),
          ...(validOverlay.transcriptIds?.length
            ? { transcriptIds: validOverlay.transcriptIds }
            : taskView?.subagent?.transcriptIds
              ? { transcriptIds: taskView.subagent.transcriptIds }
              : {}),
          ...(validOverlay.runEpoch !== undefined ? { runEpoch: validOverlay.runEpoch } : {}),
          ...(validOverlay.wave !== undefined ? { wave: validOverlay.wave } : {}),
        }
      : taskView?.subagent
        ? { ...taskView.subagent, stats: undefined, resultSource: undefined }
        : undefined;
    return {
      status: validOverlay.status,
      durationMs: validOverlay.durationMs,
      receipt: validOverlay.receipt,
      bgTracking: epochAhead ? validOverlay.bgTracking : (validOverlay.bgTracking ?? taskView?.bgTracking),
      bgFallbackSettled: validOverlay.bgFallbackSettled ?? false,
      subagent: mergeSubagentFields(baseSub, validOverlay.subagent),
    };
  }
  const msgTerminal = !isActiveToolStatus(msgStatus);
  const overlayTerminal = !isActiveToolStatus(validOverlay.status);
  if (msgTerminal && !overlayTerminal) {
    return {
      status: msgStatus,
      durationMs: msgDurationMs,
      receipt: taskView?.receipt,
      bgTracking: taskView?.bgTracking,
      bgFallbackSettled: msgFallback,
      subagent: taskView?.subagent,
    };
  }
  if (msgTerminal && overlayTerminal) {
    return {
      status: msgStatus,
      durationMs: msgDurationMs ?? validOverlay.durationMs,
      receipt: taskView?.receipt ?? validOverlay.receipt,
      bgTracking: taskView?.bgTracking ?? validOverlay.bgTracking,
      bgFallbackSettled: msgFallback,
      subagent: mergeSubagentFields(validOverlay.subagent, taskView?.subagent),
    };
  }
  if (!msgTerminal && overlayTerminal) {
    return {
      status: validOverlay.status,
      durationMs: validOverlay.durationMs ?? msgDurationMs,
      receipt: validOverlay.receipt ?? taskView?.receipt,
      bgTracking: validOverlay.bgTracking ?? taskView?.bgTracking,
      bgFallbackSettled: validOverlay.bgFallbackSettled ?? false,
      subagent: mergeSubagentFields(taskView?.subagent, validOverlay.subagent),
    };
  }
  // 双非终态：状态单调推进（in_progress 绝不回退成 pending）；
  // 当服务端基线严格领先于冻结 overlay 时，以服务端元信息与兜底收尾标记为准。
  const status: ToolCallStatus =
    msgStatus === 'in_progress' || validOverlay.status === 'in_progress' ? 'in_progress' : validOverlay.status;
  if (baseAhead) {
    return {
      status,
      durationMs: msgDurationMs ?? validOverlay.durationMs,
      receipt: taskView?.receipt ?? validOverlay.receipt,
      bgTracking: taskView?.bgTracking ?? validOverlay.bgTracking,
      bgFallbackSettled: msgFallback,
      subagent: mergeSubagentFields(validOverlay.subagent, taskView?.subagent),
    };
  }
  const preserveMsgModel =
    taskView?.subagent?.modelSource === 'engine' &&
    !!validOverlay.subagent &&
    validOverlay.subagent.modelSource !== 'engine';
  const overlaySub = preserveMsgModel
    ? {
        ...validOverlay.subagent,
        model: taskView?.subagent?.model,
        modelSource: taskView?.subagent?.modelSource,
        modelsUsed: taskView?.subagent?.modelsUsed,
        configured: taskView?.subagent?.configured,
        drift: taskView?.subagent?.drift,
      }
    : validOverlay.subagent;
  return {
    status,
    durationMs: validOverlay.durationMs ?? msgDurationMs,
    receipt: validOverlay.receipt ?? taskView?.receipt,
    bgTracking: validOverlay.bgTracking ?? taskView?.bgTracking,
    bgFallbackSettled: validOverlay.bgFallbackSettled !== undefined ? validOverlay.bgFallbackSettled : msgFallback,
    subagent: mergeSubagentFields(taskView?.subagent, overlaySub),
  };
}

export function resolveEffectiveTaskState(params: {
  msgStatus: ToolCallStatus;
  taskView: RemoteTaskCardView | undefined;
  bodyProgress: RemoteTaskCardView['progress'] | undefined;
  overlay: TaskProgressOverlay | undefined;
  msgDurationMs?: number;
  msgBgFallbackSettled?: boolean;
}) {
  const { msgStatus, taskView, bodyProgress, overlay, msgDurationMs, msgBgFallbackSettled } = params;
  const msgEpoch = taskView?.subagent?.runEpoch;
  const msgWave = taskView?.subagent?.wave ?? 1;
  const gen = compareOverlayGeneration(overlay, msgEpoch, msgWave);
  const validOverlay = gen.stale ? undefined : overlay;
  const { epochAhead, overlayAhead } = gen;

  const baseTranscript = taskView?.progress?.transcript ?? bodyProgress?.transcript;
  const baseAhead =
    !overlayAhead && !!validOverlay && isBaseTranscriptAhead(baseTranscript, validOverlay.transcript);
  const meta = resolveEffectiveTaskMeta({
    msgStatus,
    taskView,
    validOverlay,
    epochAhead,
    overlayAhead,
    baseAhead,
    msgDurationMs,
    msgBgFallbackSettled,
  });
  const active = !meta.bgFallbackSettled && isActiveToolStatus(meta.status);
  const msgTerminal = !isActiveToolStatus(msgStatus);
  const msgFallback = msgBgFallbackSettled === true || taskView?.bgFallbackSettled === true;
  const suppressStaleOverlayTx =
    !overlayAhead &&
    !!validOverlay &&
    isActiveToolStatus(validOverlay.status) &&
    (msgTerminal || (msgFallback && validOverlay.bgFallbackSettled !== false));
  const transcript = mergeLiveTranscript({
    base: baseTranscript,
    overlay: suppressStaleOverlayTx ? undefined : validOverlay,
    msgRunEpoch: msgEpoch,
  });

  const progressLine = active
    ? baseAhead
      ? (taskView?.progress?.line ?? validOverlay?.line)
      : validOverlay?.line !== undefined
        ? validOverlay.line
        : overlayAhead
          ? undefined
          : taskView?.progress?.line
    : taskView?.progress?.line;
  const activity = active
    ? baseAhead
      ? (taskView?.progress?.activity ?? validOverlay?.activity)
      : (validOverlay?.activity ?? (overlayAhead ? undefined : taskView?.progress?.activity))
    : undefined;
  const transcriptIds = validOverlay?.transcriptIds?.length
    ? validOverlay.transcriptIds
    : taskView?.subagent?.transcriptIds;
  const resolvedWave = Math.max(msgWave, validOverlay?.wave ?? 1);

  return {
    status: meta.status,
    active,
    wave: resolvedWave > 1 ? resolvedWave : undefined,
    overlayAhead,
    transcript,
    rawTranscriptLen: baseTranscript?.length ?? 0,
    progressLine,
    activity,
    transcriptIds,
    durationMs: meta.durationMs,
    receipt: meta.receipt,
    bgTracking: meta.bgTracking,
    bgFallbackSettled: meta.bgFallbackSettled,
    subagent: meta.subagent,
  };
}

function workflowProgressScore(wf: RemoteWorkflowRunView): number {
  let score = wf.agentsDone * 10_000 + (wf.usage?.toolUses ?? 0) * 5;
  if (!isActiveToolStatus(wf.status)) score += 1_000_000;
  for (const phase of wf.phases) {
    for (const a of phase.agents) {
      if (a.state === 'done' || a.state === 'failed' || a.state === 'cancelled') score += 10_000;
      else if (a.state === 'running') score += 100;
      score += (a.toolCalls ?? 0) + (a.attempt ?? 0) * 10 + (a.lastToolSummary ? 1 : 0);
    }
  }
  return score;
}

export function resolveEffectiveWorkflowState(params: {
  msgStatus: ToolCallStatus;
  workflow: RemoteWorkflowRunView | undefined;
  overlay: TaskProgressOverlay | undefined;
}): { status: ToolCallStatus; workflow: RemoteWorkflowRunView | undefined; active: boolean } {
  const { msgStatus, workflow, overlay } = params;
  const ovWf = overlay?.workflow;
  if (!overlay || !ovWf) {
    return { status: msgStatus, workflow, active: isActiveToolStatus(msgStatus) };
  }
  if (!workflow) {
    const status = overlay.status;
    return { status, workflow: ovWf, active: isActiveToolStatus(status) };
  }
  const msgActive = isActiveToolStatus(msgStatus);
  const ovActive = isActiveToolStatus(overlay.status);
  if (!msgActive && ovActive) {
    return { status: msgStatus, workflow, active: false };
  }
  if (!ovActive && msgActive) {
    return { status: overlay.status, workflow: ovWf, active: false };
  }
  const preferOverlay = workflowProgressScore(ovWf) >= workflowProgressScore(workflow);
  return {
    status: preferOverlay ? overlay.status : msgStatus,
    workflow: preferOverlay ? ovWf : workflow,
    active: isActiveToolStatus(preferOverlay ? overlay.status : msgStatus),
  };
}

/**
 * 基于本次从服务端新拉回的权威消息安全收敛 `taskProgressByKey`（严守契约 210 & 565②）：
 *  - 仅遍历 `freshMessages`（绝不盲清未刷新前缀或跨回合运行中的后台子代理）；
 *  - 严格保留 `runEpoch` / `wave` 领先的 overlay（Wave 2 续跑）与尚未被 refetch 追平的终态 overlay；
 *  - 清除：过期代次/波次、服务端已终态而 overlay 仍滞留活跃、服务端已终态且非 `transcriptDeferred`、
 *    服务端已兜底收尾且 overlay 为旧活跃、以及双方均活跃但服务端转录/工作流已严格领先于冻结 overlay。
 */
export function reconcileTaskProgressWithMessages(
  curMap: TaskProgressMap,
  sessionId: string,
  freshMessages: readonly RemoteMessage[],
): TaskProgressMap {
  if (!sessionId || freshMessages.length === 0) return curMap;
  let next: TaskProgressMap | null = null;
  for (let i = 0; i < freshMessages.length; i += 1) {
    const m = freshMessages[i]!;
    if (m.kind !== 'tool_call') continue;
    const key = taskProgressKey(sessionId, m.id);
    const ov = (next ?? curMap)[key];
    if (!ov) continue;

    const gen = compareOverlayGeneration(ov, m.task?.subagent?.runEpoch, m.task?.subagent?.wave ?? 1);
    if (gen.overlayAhead) continue;

    const msgTerminal = !isActiveToolStatus(m.status);
    const ovTerminal = !isActiveToolStatus(ov.status);
    const msgFallback = m.bgFallbackSettled === true || m.task?.bgFallbackSettled === true;

    let shouldDrop = gen.stale;
    if (!shouldDrop && msgTerminal && !ovTerminal) {
      shouldDrop = true;
    } else if (!shouldDrop && msgTerminal && ovTerminal) {
      // 终态且无内联转录可兜底（非 transcriptDeferred 或已被回放剥离 transcript）时释放 LRU 槽位。
      if (!m.task?.transcriptDeferred || !ov.transcript?.length) shouldDrop = true;
    } else if (!shouldDrop && !msgTerminal && !ovTerminal) {
      if (msgFallback && ov.bgFallbackSettled !== false) {
        shouldDrop = true;
      } else if (m.task && isBaseTranscriptAhead(m.task.progress?.transcript, ov.transcript)) {
        shouldDrop = true;
      } else if (m.workflow && ov.workflow && workflowProgressScore(m.workflow) > workflowProgressScore(ov.workflow)) {
        shouldDrop = true;
      }
    }

    if (shouldDrop) {
      if (!next) next = { ...curMap };
      delete next[key];
    }
  }
  return next ?? curMap;
}

/** 组合 `stale` 重连水位清理 + 权威消息收敛的单一入口（无变化时原引用返回）。 */
export function reconcileTaskProgressAfterFetch(
  curMap: TaskProgressMap,
  sessionId: string,
  freshMessages: readonly RemoteMessage[],
  opts?: {
    staleBeforeMs?: number;
    excludeMessageIds?: ReadonlySet<string>;
    onlyMessageIds?: ReadonlySet<string>;
  },
): TaskProgressMap {
  const afterStale = opts?.staleBeforeMs
    ? pruneTaskProgressBefore(curMap, opts.staleBeforeMs, sessionId, {
        excludeMessageIds: opts.excludeMessageIds,
        onlyMessageIds: opts.onlyMessageIds,
      })
    : curMap;
  return reconcileTaskProgressWithMessages(afterStale, sessionId, freshMessages);
}
