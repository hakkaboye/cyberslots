/**
 * useRaceDistillController — 跨端通道 A 异步需求提炼无头状态机（R7-P 纯净，零 DOM / store / useT）。
 *
 * 核心不变量（Final v7 §3.3.3）：
 *  - 绑定 `hostSessionId + taskId + launchRunId + mode`，切宿主/关重开完全隔离，同宿主在途可续接进度；
 *  - 自动写入强制校验 `launchRunId === currentRunId && taskId === activeTaskId && !hasSourcePlan && !hasCloneSource`，
 *    其余已完成任务一律退化为 `pendingOffer`，绝不自动污染新表单或跨宿主串写；
 *  - 提炼写入后自动收起原对话文本上下文（防双注），并独立保留 `inheritedAttachmentTurnIds` 随行参考图；
 *  - 确定性双段 Diff 锚点（边界纯前后缀优先 + 最长公共前后缀 + `insertedHash` 校验 + IME 组合延后）：
 *      · 纯前缀编辑（含在 `start` 边界插同字符如 `#`）：严格归属前缀，平移 `[start, end]`；
 *      · 纯后缀编辑（含在 `end` 边界追加）：严格归属后缀，保持 `[start, end]` 不动；
 *      · 严格块内编辑：标记 `editedInBlock = true`，调整 `end`，重提炼触发确认态并回传 `<user_edits>`；
 *      · 跨边界粘贴/删除或外部替换（克隆/STT）：安全失效，绝不静默覆盖用户文本；
 *  - 输出 `userAuthoredPrefix`（供 `reclassifySeedItems` 使用）及 `pendingConfirmCount` / `pendingConfirmRange`。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type {
  RaceDistillEvent,
  RaceDistillJobSnapshot,
  RaceDistillStartRequest,
  RaceDistillStatus,
} from '@shared/raceDistill';
import type { RaceWorkflowMode } from '@shared/raceFlow';
import {
  countPendingConfirmItems,
  findPendingConfirmRange,
  shortStableHash,
} from '@shared/raceRequirementContext';

export type RaceDistillSeedMode = 'conversation' | 'user-only';

export interface RaceDistillAnchor {
  readonly start: number;
  readonly end: number;
  /** 插入时前置的分隔符长度（撤销时一并干净移除）。 */
  readonly leadingSepLen: number;
  readonly insertedHash: string;
  readonly editedInBlock: boolean;
  readonly prevWithContext: boolean;
  readonly prevSeedMode: RaceDistillSeedMode;
  readonly inheritedTurnIds: readonly string[];
}

export interface RaceDistillTransport {
  start(req: RaceDistillStartRequest): Promise<{ taskId: string }>;
  cancel(hostSessionId: string, taskId?: string): Promise<{ cancelled: boolean }>;
  get(hostSessionId: string): Promise<RaceDistillJobSnapshot | null>;
  subscribe(listener: (event: RaceDistillEvent) => void): () => void;
}

export interface UseRaceDistillControllerParams {
  open: boolean;
  /** 面板重开预填完成标志（缺省等于 `open`，避免 `resetFromPrefill` 前以旧 `launchRunId` 探针）。 */
  probeReady?: boolean;
  /** 网络重连等场景触发补拉 `distillGet` 的单调序号。 */
  resyncToken?: number;
  hostSessionId: string | undefined;
  mode: RaceWorkflowMode;
  launchRunId: number;
  hasSourcePlan: boolean;
  hasCloneSource?: boolean;
  prompt: string;
  onPromptChange: (next: string) => void;
  /** 程序化写入 prompt 时触发（调用方据此跳过 reclassifySeedItems）。 */
  onProgrammaticPromptWrite?: (next: string) => void;
  getContextRecipe: () => string | undefined;
  getWithContext: () => boolean;
  getSeedMode: () => RaceDistillSeedMode;
  /** 返回当前勾选轮次 id，供提炼后自动收起文本上下文时保留随行参考图片 `[图 N]`。 */
  getCheckedTurnIds?: () => readonly string[];
  setContextState?: (next: { withContext: boolean; seedMode: RaceDistillSeedMode }) => void;
  transport: RaceDistillTransport;
}

export interface RaceDistillControllerResult {
  readonly status: 'idle' | RaceDistillStatus;
  readonly snapshot: RaceDistillJobSnapshot | null;
  readonly pendingOffer: RaceDistillJobSnapshot | null;
  readonly anchorValid: boolean;
  readonly editedInBlock: boolean;
  readonly confirmRedistillPending: boolean;
  readonly canUndo: boolean;
  readonly inheritedAttachmentTurnIds: readonly string[] | undefined;
  readonly pendingConfirmCount: number;
  readonly pendingConfirmRange: { start: number; end: number } | null;
  readonly userAuthoredPrefix: string;
  readonly error: string | null;
  readonly warnings: readonly string[];
  readonly startDistill: (opts?: { confirmOverwrite?: boolean }) => Promise<void>;
  readonly dismissConfirmRedistill: () => void;
  readonly cancelDistill: () => Promise<void>;
  readonly applyOffer: () => void;
  readonly dismissOffer: () => void;
  readonly undoDistill: () => void;
  readonly invalidateAnchor: () => void;
  readonly handlePromptChange: (next: string) => void;
  readonly onCompositionStart: () => void;
  readonly onCompositionEnd: (currentValue: string) => void;
}

/** 最长公共前后缀推进双段锚点（纯函数，先判定边界纯前/后缀防同字符滑移）。 */
export function advanceDistillAnchor(
  prev: string,
  next: string,
  anchor: RaceDistillAnchor | null,
): RaceDistillAnchor | null {
  if (!anchor || prev === next) return anchor;
  if (anchor.start < 0 || anchor.end > prev.length || anchor.start >= anchor.end) {
    return null;
  }
  const delta = next.length - prev.length;

  // 1. 纯前缀改动（`[anchor.start..]` 逐字未变，含在 `start` 边界插入同字符如 `#`）→ 严格归属前缀
  const shiftedStart = anchor.start + delta;
  if (shiftedStart >= 0 && shiftedStart < next.length && next.slice(shiftedStart) === prev.slice(anchor.start)) {
    const shiftedEnd = anchor.end + delta;
    if (shiftedEnd > shiftedStart && shiftedEnd <= next.length) {
      return { ...anchor, start: shiftedStart, end: shiftedEnd };
    }
    return null;
  }

  // 2. 纯后缀改动（`[0..anchor.end)` 逐字未变，含在 `end` 边界追加任意字符）→ 严格归属后缀
  if (anchor.end <= next.length && next.slice(0, anchor.end) === prev.slice(0, anchor.end)) {
    return anchor;
  }

  let lcp = 0;
  const minLen = Math.min(prev.length, next.length);
  while (lcp < minLen && prev.charCodeAt(lcp) === next.charCodeAt(lcp)) {
    lcp += 1;
  }
  let lcs = 0;
  const maxSuffix = minLen - lcp;
  while (
    lcs < maxSuffix &&
    prev.charCodeAt(prev.length - 1 - lcs) === next.charCodeAt(next.length - 1 - lcs)
  ) {
    lcs += 1;
  }
  const editStart = lcp;
  const editEnd = prev.length - lcs;

  // 3. 前缀编辑（非整尾匹配情形）
  if (editEnd <= anchor.start) {
    const nextStart = anchor.start + delta;
    const nextEnd = anchor.end + delta;
    if (nextStart < 0 || nextEnd > next.length || nextStart >= nextEnd) return null;
    return { ...anchor, start: nextStart, end: nextEnd };
  }
  // 4. 后缀编辑
  if (editStart >= anchor.end) {
    return anchor;
  }
  // 5. 严格块内编辑（不触碰首尾边界）→ 标记 editedInBlock 并调整 end
  if (editStart > anchor.start && editEnd < anchor.end) {
    const nextEnd = anchor.end + delta;
    if (nextEnd <= anchor.start || nextEnd > next.length) return null;
    return { ...anchor, end: nextEnd, editedInBlock: true };
  }
  // 6. 跨边界粘贴/删除或删除块首尾字符 → 安全失效
  return null;
}

/** 将提炼规格写入 prompt（有效锚点原位替换，否则末尾追加），返回新文本与新锚点。 */
export function spliceDistilledSpec(
  currentPrompt: string,
  spec: string,
  anchor: RaceDistillAnchor | null,
  prevWithContext: boolean,
  prevSeedMode: RaceDistillSeedMode,
  inheritedTurnIds: readonly string[] = [],
): { nextPrompt: string; anchor: RaceDistillAnchor } {
  const cleanSpec = spec.trim();
  const hash = shortStableHash(cleanSpec);
  if (anchor && anchor.start >= 0 && anchor.end <= currentPrompt.length && anchor.start < anchor.end) {
    const nextPrompt = currentPrompt.slice(0, anchor.start) + cleanSpec + currentPrompt.slice(anchor.end);
    return {
      nextPrompt,
      anchor: {
        ...anchor,
        end: anchor.start + cleanSpec.length,
        insertedHash: hash,
        editedInBlock: false,
      },
    };
  }
  const sep =
    currentPrompt.length === 0
      ? ''
      : currentPrompt.endsWith('\n\n')
        ? ''
        : currentPrompt.endsWith('\n')
          ? '\n'
          : '\n\n';
  const start = currentPrompt.length + sep.length;
  const nextPrompt = `${currentPrompt}${sep}${cleanSpec}`;
  return {
    nextPrompt,
    anchor: {
      start,
      end: start + cleanSpec.length,
      leadingSepLen: sep.length,
      insertedHash: hash,
      editedInBlock: false,
      prevWithContext,
      prevSeedMode,
      inheritedTurnIds: [...inheritedTurnIds],
    },
  };
}

/** 提取纯用户手写前缀（不含系统插入的提炼规格块），供 `reclassifySeedItems` 使用。 */
export function extractUserPrefixForDistill(
  prompt: string,
  anchor: RaceDistillAnchor | null,
): string {
  if (!anchor || anchor.start < 0 || anchor.end > prompt.length) return prompt;
  const cutStart = Math.max(0, anchor.start - anchor.leadingSepLen);
  return (prompt.slice(0, cutStart) + prompt.slice(anchor.end)).trim();
}

function isAnchorEdited(prompt: string, anchor: RaceDistillAnchor | null): boolean {
  if (!anchor || anchor.start < 0 || anchor.end > prompt.length || anchor.start >= anchor.end) return false;
  if (anchor.editedInBlock) return true;
  return shortStableHash(prompt.slice(anchor.start, anchor.end)) !== anchor.insertedHash;
}

export function useRaceDistillController(
  params: UseRaceDistillControllerParams,
): RaceDistillControllerResult {
  const {
    open,
    probeReady = open,
    resyncToken = 0,
    hostSessionId,
    mode,
    launchRunId,
    hasSourcePlan,
    hasCloneSource = false,
    prompt,
    onPromptChange,
    onProgrammaticPromptWrite,
    getContextRecipe,
    getWithContext,
    getSeedMode,
    getCheckedTurnIds,
    setContextState,
    transport,
  } = params;

  const [status, setStatus] = useState<'idle' | RaceDistillStatus>('idle');
  const [snapshot, setSnapshot] = useState<RaceDistillJobSnapshot | null>(null);
  const [pendingOffer, setPendingOffer] = useState<RaceDistillJobSnapshot | null>(null);
  const [anchor, setAnchor] = useState<RaceDistillAnchor | null>(null);
  const [inheritedAttachmentTurnIds, setInheritedAttachmentTurnIds] = useState<readonly string[] | undefined>(undefined);
  const [confirmRedistillPending, setConfirmRedistillPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<readonly string[]>([]);

  // 全部易变外部回调与状态经 ref 托管，避免按键/重渲染触发 `distillGet` 与重复退订重订
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const anchorRef = useRef<RaceDistillAnchor | null>(null);
  anchorRef.current = anchor;
  const snapshotRef = useRef<RaceDistillJobSnapshot | null>(null);
  snapshotRef.current = snapshot;
  const hostSessionIdRef = useRef(hostSessionId);
  hostSessionIdRef.current = hostSessionId;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const runIdStr = String(launchRunId);
  const runIdStrRef = useRef(runIdStr);
  runIdStrRef.current = runIdStr;
  const hasSourcePlanRef = useRef(hasSourcePlan);
  hasSourcePlanRef.current = hasSourcePlan;
  const hasCloneSourceRef = useRef(hasCloneSource);
  hasCloneSourceRef.current = hasCloneSource;
  const onPromptChangeRef = useRef(onPromptChange);
  onPromptChangeRef.current = onPromptChange;
  const onProgrammaticPromptWriteRef = useRef(onProgrammaticPromptWrite);
  onProgrammaticPromptWriteRef.current = onProgrammaticPromptWrite;
  const getContextRecipeRef = useRef(getContextRecipe);
  getContextRecipeRef.current = getContextRecipe;
  const getWithContextRef = useRef(getWithContext);
  getWithContextRef.current = getWithContext;
  const getSeedModeRef = useRef(getSeedMode);
  getSeedModeRef.current = getSeedMode;
  const getCheckedTurnIdsRef = useRef(getCheckedTurnIds);
  getCheckedTurnIdsRef.current = getCheckedTurnIds;
  const setContextStateRef = useRef(setContextState);
  setContextStateRef.current = setContextState;

  const activeTaskIdRef = useRef<string | null>(null);
  const startInFlightRef = useRef(false);
  const startSeqRef = useRef(0);
  const appliedTaskIdsRef = useRef(new Set<string>());
  const dismissedTaskIdsRef = useRef(new Set<string>());
  const composingRef = useRef(false);
  const preCompositionPromptRef = useRef(prompt);

  const writeProgrammatic = useCallback((next: string) => {
    promptRef.current = next;
    if (onProgrammaticPromptWriteRef.current) onProgrammaticPromptWriteRef.current(next);
    else onPromptChangeRef.current(next);
  }, []);

  const applySpecSnapshot = useCallback(
    (snap: RaceDistillJobSnapshot) => {
      if (!snap.spec?.trim()) return;
      appliedTaskIdsRef.current.add(snap.taskId);
      const curAnchor = anchorRef.current;
      const prevWithContext = curAnchor ? curAnchor.prevWithContext : getWithContextRef.current();
      const prevSeedMode = curAnchor ? curAnchor.prevSeedMode : getSeedModeRef.current();
      const turnIds = curAnchor ? curAnchor.inheritedTurnIds : [...(getCheckedTurnIdsRef.current?.() ?? [])];
      const spliced = spliceDistilledSpec(
        promptRef.current,
        snap.spec,
        curAnchor,
        prevWithContext,
        prevSeedMode,
        turnIds,
      );
      anchorRef.current = spliced.anchor;
      setAnchor(spliced.anchor);
      writeProgrammatic(spliced.nextPrompt);
      // 提炼填入后自动收起原对话文本上下文（防双注），同时独立保留勾选轮次参考图片
      setContextStateRef.current?.({ withContext: false, seedMode: prevSeedMode });
      setInheritedAttachmentTurnIds(turnIds.length > 0 ? [...turnIds] : []);
      setPendingOffer(null);
      setConfirmRedistillPending(false);
      snapshotRef.current = snap;
      setSnapshot(snap);
      setStatus('done');
      setWarnings(snap.warnings ?? []);
      setError(null);
    },
    [writeProgrammatic],
  );

  // 切宿主或面板关闭时彻底复位局部状态，杜绝跨宿主串写/误删与旧表单残留
  useEffect(() => {
    if (open && hostSessionId) return;
    startSeqRef.current += 1;
    startInFlightRef.current = false;
    activeTaskIdRef.current = null;
    composingRef.current = false;
    anchorRef.current = null;
    snapshotRef.current = null;
    setAnchor(null);
    setInheritedAttachmentTurnIds(undefined);
    setConfirmRedistillPending(false);
    setPendingOffer(null);
    setSnapshot(null);
    setStatus('idle');
    setError(null);
    setWarnings([]);
  }, [open, hostSessionId]);

  const prevHostRef = useRef<string | undefined>(hostSessionId);
  useEffect(() => {
    if (prevHostRef.current === hostSessionId) return;
    prevHostRef.current = hostSessionId;
    startSeqRef.current += 1;
    startInFlightRef.current = false;
    activeTaskIdRef.current = null;
    composingRef.current = false;
    anchorRef.current = null;
    snapshotRef.current = null;
    setAnchor(null);
    setInheritedAttachmentTurnIds(undefined);
    setConfirmRedistillPending(false);
    setPendingOffer(null);
    setSnapshot(null);
    setStatus('idle');
    setError(null);
    setWarnings([]);
  }, [hostSessionId]);

  // 面板就绪或网络重连时探查宿主后台提炼任务：
  //  - 同宿主 `running` 始终原地接续进度与停止按钮（不受重开递增 `launchRunId` 阻断）；
  //  - 同宿主 `done` 仅在 `launchRunId` 匹配且无 sourcePlan/clone 时自动写入，否则展示 offer。
  useEffect(() => {
    if (!open || !probeReady || !hostSessionId) return;
    let alive = true;
    const probedHost = hostSessionId;
    void transport
      .get(probedHost)
      .then((job) => {
        if (!alive || hostSessionIdRef.current !== probedHost || !job) return;
        if (job.status === 'running') {
          activeTaskIdRef.current = job.taskId;
          snapshotRef.current = job;
          setSnapshot(job);
          setStatus('running');
          setError(null);
          setWarnings(job.warnings ?? []);
          return;
        }
        if (
          job.status === 'done' &&
          job.spec?.trim() &&
          !appliedTaskIdsRef.current.has(job.taskId) &&
          !dismissedTaskIdsRef.current.has(job.taskId)
        ) {
          if (
            job.launchRunId === runIdStrRef.current &&
            !hasSourcePlanRef.current &&
            !hasCloneSourceRef.current
          ) {
            applySpecSnapshot(job);
          } else {
            setPendingOffer(job);
          }
          return;
        }
        if ((job.status === 'error' || job.status === 'contaminated') && job.launchRunId === runIdStrRef.current) {
          snapshotRef.current = job;
          setSnapshot(job);
          setStatus(job.status);
          setError(job.status === 'error' ? (job.error ?? 'distill_failed') : null);
          setWarnings(job.warnings ?? []);
        }
      })
      .catch(() => {
        /* non-fatal reopen probe */
      });
    return () => {
      alive = false;
    };
  }, [applySpecSnapshot, hostSessionId, open, probeReady, resyncToken, transport]);

  // 订阅实时事件：严格按 hostSessionId + activeTaskId 归属校验；自动写入再叠加 launchRunId + !hasSourcePlan + !hasCloneSource
  useEffect(() => {
    if (!hostSessionId) return;
    const unsub = transport.subscribe((ev) => {
      if (ev.hostSessionId !== hostSessionId) return;
      const activeTid = activeTaskIdRef.current;
      if (activeTid !== null) {
        if (ev.taskId !== activeTid) return;
      } else if (startInFlightRef.current && ev.launchRunId === runIdStrRef.current) {
        activeTaskIdRef.current = ev.taskId;
      } else {
        return;
      }
      const snap = ev.snapshot;
      snapshotRef.current = snap;
      setSnapshot(snap);
      setWarnings(snap.warnings ?? []);
      if (snap.status === 'running') {
        setStatus('running');
        setError(null);
        return;
      }
      if (snap.status === 'error') {
        setStatus('error');
        setError(snap.error ?? 'distill_failed');
        activeTaskIdRef.current = null;
        return;
      }
      if (snap.status === 'contaminated') {
        setStatus('contaminated');
        setError(null);
        activeTaskIdRef.current = null;
        return;
      }
      if (snap.status === 'cancelled') {
        setStatus('cancelled');
        setError(null);
        activeTaskIdRef.current = null;
        return;
      }
      if (snap.status === 'done') {
        activeTaskIdRef.current = null;
        if (!snap.spec?.trim()) {
          setStatus('error');
          setError('distill_empty_output');
          return;
        }
        if (appliedTaskIdsRef.current.has(snap.taskId)) return;
        if (
          ev.launchRunId === runIdStrRef.current &&
          !hasSourcePlanRef.current &&
          !hasCloneSourceRef.current
        ) {
          applySpecSnapshot(snap);
        } else {
          setStatus('idle');
          setPendingOffer(snap);
        }
      }
    });
    return typeof unsub === 'function' ? unsub : undefined;
  }, [applySpecSnapshot, hostSessionId, transport]);

  const handlePromptChange = useCallback((next: string) => {
    const prev = promptRef.current;
    promptRef.current = next;
    if (!composingRef.current) {
      const curAnchor = anchorRef.current;
      if (curAnchor) {
        const advanced = advanceDistillAnchor(prev, next, curAnchor);
        anchorRef.current = advanced;
        if (advanced !== curAnchor) {
          setAnchor(advanced);
          if (!advanced) setConfirmRedistillPending(false);
        }
      }
    }
    onPromptChangeRef.current(next);
  }, []);

  const onCompositionStart = useCallback(() => {
    composingRef.current = true;
    preCompositionPromptRef.current = promptRef.current;
  }, []);

  const onCompositionEnd = useCallback((currentValue: string) => {
    composingRef.current = false;
    const prev = preCompositionPromptRef.current;
    promptRef.current = currentValue;
    const curAnchor = anchorRef.current;
    if (curAnchor) {
      const advanced = advanceDistillAnchor(prev, currentValue, curAnchor);
      anchorRef.current = advanced;
      if (advanced !== curAnchor) {
        setAnchor(advanced);
        if (!advanced) setConfirmRedistillPending(false);
      }
    }
  }, []);

  const invalidateAnchor = useCallback(() => {
    anchorRef.current = null;
    setAnchor(null);
    setConfirmRedistillPending(false);
    setInheritedAttachmentTurnIds(undefined);
    setStatus((prev) => (prev === 'done' ? 'idle' : prev));
  }, []);

  const dismissConfirmRedistill = useCallback(() => {
    setConfirmRedistillPending(false);
  }, []);

  const startDistill = useCallback(
    async (opts?: { confirmOverwrite?: boolean }) => {
      const hostId = hostSessionIdRef.current;
      if (!hostId || hasSourcePlanRef.current) return;
      const curAnchor = anchorRef.current;
      const hasValidAnchor = Boolean(
        curAnchor && curAnchor.start >= 0 && curAnchor.end <= promptRef.current.length && curAnchor.start < curAnchor.end,
      );
      const blockEdited = hasValidAnchor && isAnchorEdited(promptRef.current, curAnchor);
      if (blockEdited && !opts?.confirmOverwrite) {
        setConfirmRedistillPending(true);
        return;
      }
      setConfirmRedistillPending(false);

      const userEdits =
        blockEdited && curAnchor
          ? promptRef.current.slice(curAnchor.start, curAnchor.end)
          : undefined;
      const userPrefix = extractUserPrefixForDistill(promptRef.current, hasValidAnchor ? curAnchor : null);
      const previousDraft = hasValidAnchor ? snapshotRef.current?.spec : undefined;

      const reqSeq = ++startSeqRef.current;
      const reqRunId = runIdStrRef.current;
      startInFlightRef.current = true;
      activeTaskIdRef.current = null;
      setError(null);
      setWarnings([]);
      setPendingOffer(null);
      setStatus('running');
      try {
        const res = await transport.start({
          hostSessionId: hostId,
          mode: modeRef.current,
          launchRunId: reqRunId,
          contextRecipe: getContextRecipeRef.current(),
          ...(userPrefix ? { userPrefix } : {}),
          ...(previousDraft ? { previousDraft } : {}),
          ...(userEdits ? { userEdits } : {}),
        });
        if (reqSeq !== startSeqRef.current || hostSessionIdRef.current !== hostId) return;
        startInFlightRef.current = false;
        activeTaskIdRef.current = res.taskId;
      } catch (err) {
        if (reqSeq !== startSeqRef.current || hostSessionIdRef.current !== hostId) return;
        startInFlightRef.current = false;
        activeTaskIdRef.current = null;
        setStatus('error');
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [transport],
  );

  const cancelDistill = useCallback(async () => {
    const hostId = hostSessionIdRef.current;
    if (!hostId) return;
    startSeqRef.current += 1;
    startInFlightRef.current = false;
    const tid = activeTaskIdRef.current ?? undefined;
    activeTaskIdRef.current = null;
    setConfirmRedistillPending(false);
    try {
      await transport.cancel(hostId, tid);
    } catch {
      /* ignore */
    }
    setStatus('cancelled');
  }, [transport]);

  const applyOffer = useCallback(() => {
    if (!pendingOffer) return;
    applySpecSnapshot(pendingOffer);
  }, [applySpecSnapshot, pendingOffer]);

  const dismissOffer = useCallback(() => {
    if (pendingOffer) dismissedTaskIdsRef.current.add(pendingOffer.taskId);
    setPendingOffer(null);
  }, [pendingOffer]);

  const undoDistill = useCallback(() => {
    const curAnchor = anchorRef.current;
    if (!curAnchor || curAnchor.start < 0 || curAnchor.end > promptRef.current.length || curAnchor.start >= curAnchor.end) {
      return;
    }
    const cutStart = Math.max(0, curAnchor.start - curAnchor.leadingSepLen);
    const nextPrompt = promptRef.current.slice(0, cutStart) + promptRef.current.slice(curAnchor.end);
    anchorRef.current = null;
    setAnchor(null);
    setConfirmRedistillPending(false);
    setInheritedAttachmentTurnIds(undefined);
    writeProgrammatic(nextPrompt);
    setContextStateRef.current?.({ withContext: curAnchor.prevWithContext, seedMode: curAnchor.prevSeedMode });
    setStatus('idle');
    setWarnings([]);
  }, [writeProgrammatic]);

  const pendingConfirmCount = useMemo(() => countPendingConfirmItems(prompt), [prompt]);
  const pendingConfirmRange = useMemo(() => findPendingConfirmRange(prompt), [prompt]);
  const userAuthoredPrefix = useMemo(() => extractUserPrefixForDistill(prompt, anchor), [anchor, prompt]);
  const editedInBlock = useMemo(() => isAnchorEdited(prompt, anchor), [anchor, prompt]);

  return {
    status,
    snapshot,
    pendingOffer,
    anchorValid: Boolean(anchor),
    editedInBlock,
    confirmRedistillPending,
    canUndo: Boolean(anchor && anchor.start >= 0 && anchor.end <= prompt.length && anchor.start < anchor.end),
    inheritedAttachmentTurnIds,
    pendingConfirmCount,
    pendingConfirmRange,
    userAuthoredPrefix,
    error,
    warnings,
    startDistill,
    dismissConfirmRedistill,
    cancelDistill,
    applyOffer,
    dismissOffer,
    undoDistill,
    invalidateAnchor,
    handlePromptChange,
    onCompositionStart,
    onCompositionEnd,
  };
}
