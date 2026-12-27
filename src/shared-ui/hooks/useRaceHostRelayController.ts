/**
 * useRaceHostRelayController — `plan_only` 只读完赛页三出口控制器（纯 headless hook，零 store / i18n / DOM）。
 *
 * 三出口（v12）：
 *  - Exit ①（主 CTA）：`triggerHandoff()` → 调用注入的 `onHandoff`；若宿主忙返回
 *    `host_busy_confirm_required` 则转入 `confirm_takeover` 二次确认态；确认后带
 *    `confirmTakeover: true` 重入，成功后调用 `onHandoffSuccess`；
 *  - Exit ②（次级）：`triggerQuoteToChat()` → 引用最终方案到主对话输入框并返回；
 *  - Exit ③（次级）：`triggerContinueBuildAudit()` → 保持按 `(raceId, finalPlanVersion)` 稳定的
 *    幂等键 `continuationRequestId`，打开预填 `mode: 'build_audit'` 的发起页。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type { RaceContinuationRef } from '@shared/race';

export type RaceHandoffResultLike =
  | {
      ok: true;
      status: 'delivered' | 'queued';
      hostSessionId: string;
      userMessageId: string;
    }
  | {
      ok: false;
      reason:
        | 'host_busy_confirm_required'
        | 'host_not_found'
        | 'host_readonly'
        | 'host_archived'
        | 'race_not_ready'
        | 'lease_busy'
        | 'quiescence_timeout'
        | 'background_work_active'
        | 'worktree_busy'
        | 'dispatch_failed';
      hostSessionId?: string;
      hostStatus?: string;
      hasPendingApproval?: boolean;
      error?: string;
    };

export interface RaceHostRelayContinuePayload {
  mode: 'build_audit';
  sourcePlan: string;
  continuation: RaceContinuationRef;
  continuationRequestId: string;
}

export type RaceHostRelayPhase = 'idle' | 'submitting' | 'confirm_takeover';

export interface RaceHostRelayTakeoverInfo {
  hostSessionId?: string;
  hostStatus?: string;
  hasPendingApproval?: boolean;
}

export interface RaceHostRelayControllerOptions {
  raceId: string;
  finalPlanVersion: number;
  canRelay: boolean;
  onHandoff: (req: { raceId: string; confirmTakeover?: boolean; note?: string }) => Promise<RaceHandoffResultLike>;
  onHandoffSuccess?: (res: Extract<RaceHandoffResultLike, { ok: true }>) => void;
  onHandoffFailure?: (res: Extract<RaceHandoffResultLike, { ok: false }>) => void;
  onQuoteToChat?: () => Promise<void> | void;
  onPrepareContinuePlan?: () => Promise<string | undefined> | string | undefined;
  onContinueBuildAudit?: (payload: RaceHostRelayContinuePayload) => void;
  createRequestId?: () => string;
}

export interface RaceHostRelayControllerResult {
  readonly phase: RaceHostRelayPhase;
  readonly busy: boolean;
  readonly takeoverInfo: RaceHostRelayTakeoverInfo | null;
  readonly lastErrorReason: Extract<RaceHandoffResultLike, { ok: false }>['reason'] | null;
  readonly lastErrorMessage: string | null;
  readonly continuing: boolean;
  readonly quoting: boolean;
  triggerHandoff: (opts?: { confirmTakeover?: boolean; note?: string }) => Promise<void>;
  cancelTakeover: () => void;
  clearError: () => void;
  triggerQuoteToChat: () => Promise<void>;
  triggerContinueBuildAudit: () => Promise<void>;
}

function defaultContinuationRequestId(raceId: string, version: number): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `cont-${raceId}-v${version}-${Date.now().toString(36)}-${rand}`;
}

export function useRaceHostRelayController(
  opts: RaceHostRelayControllerOptions,
): RaceHostRelayControllerResult {
  const {
    raceId,
    finalPlanVersion,
    canRelay,
    onHandoff,
    onHandoffSuccess,
    onHandoffFailure,
    onQuoteToChat,
    onPrepareContinuePlan,
    onContinueBuildAudit,
    createRequestId,
  } = opts;

  const [phase, setPhase] = useState<RaceHostRelayPhase>('idle');
  const [takeoverInfo, setTakeoverInfo] = useState<RaceHostRelayTakeoverInfo | null>(null);
  const [lastErrorReason, setLastErrorReason] = useState<
    Extract<RaceHandoffResultLike, { ok: false }>['reason'] | null
  >(null);
  const [lastErrorMessage, setLastErrorMessage] = useState<string | null>(null);
  const [continuing, setContinuing] = useState(false);
  const [quoting, setQuoting] = useState(false);

  const submittingRef = useRef(false);
  const continuationKeyRef = useRef<{ sig: string; requestId: string } | null>(null);

  useEffect(() => {
    setPhase('idle');
    setTakeoverInfo(null);
    setLastErrorReason(null);
    setLastErrorMessage(null);
    submittingRef.current = false;
  }, [raceId, finalPlanVersion]);

  const stableContinuationRequestId = useCallback((): string => {
    const sig = `${raceId}:v${finalPlanVersion}`;
    if (continuationKeyRef.current?.sig === sig) {
      return continuationKeyRef.current.requestId;
    }
    const requestId = createRequestId
      ? createRequestId()
      : defaultContinuationRequestId(raceId, finalPlanVersion);
    continuationKeyRef.current = { sig, requestId };
    return requestId;
  }, [createRequestId, finalPlanVersion, raceId]);

  const triggerHandoff = useCallback(
    async (callOpts?: { confirmTakeover?: boolean; note?: string }): Promise<void> => {
      if (!canRelay || submittingRef.current) return;
      submittingRef.current = true;
      setPhase('submitting');
      setLastErrorReason(null);
      setLastErrorMessage(null);
      try {
        const res = await onHandoff({
          raceId,
          ...(callOpts?.confirmTakeover ? { confirmTakeover: true } : {}),
          ...(callOpts?.note ? { note: callOpts.note } : {}),
        });
        if (res.ok) {
          setPhase('idle');
          setTakeoverInfo(null);
          onHandoffSuccess?.(res);
          return;
        }
        if (res.reason === 'host_busy_confirm_required') {
          setTakeoverInfo({
            hostSessionId: res.hostSessionId,
            hostStatus: res.hostStatus,
            hasPendingApproval: res.hasPendingApproval,
          });
          setPhase('confirm_takeover');
          return;
        }
        setPhase('idle');
        setTakeoverInfo(null);
        setLastErrorReason(res.reason);
        setLastErrorMessage(res.error ?? null);
        onHandoffFailure?.(res);
      } catch (err) {
        setPhase('idle');
        setTakeoverInfo(null);
        setLastErrorReason('dispatch_failed');
        setLastErrorMessage(err instanceof Error ? err.message : String(err));
        onHandoffFailure?.({
          ok: false,
          reason: 'dispatch_failed',
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        submittingRef.current = false;
      }
    },
    [canRelay, onHandoff, onHandoffFailure, onHandoffSuccess, raceId],
  );

  const cancelTakeover = useCallback(() => {
    setPhase('idle');
    setTakeoverInfo(null);
  }, []);

  const clearError = useCallback(() => {
    setLastErrorReason(null);
    setLastErrorMessage(null);
  }, []);

  const triggerQuoteToChat = useCallback(async (): Promise<void> => {
    if (!canRelay || quoting || !onQuoteToChat) return;
    setQuoting(true);
    try {
      await onQuoteToChat();
    } finally {
      setQuoting(false);
    }
  }, [canRelay, onQuoteToChat, quoting]);

  const triggerContinueBuildAudit = useCallback(async (): Promise<void> => {
    if (!canRelay || continuing || !onContinueBuildAudit) return;
    setContinuing(true);
    try {
      const planText = (await onPrepareContinuePlan?.())?.trim() ?? '';
      if (!planText) return;
      onContinueBuildAudit({
        mode: 'build_audit',
        sourcePlan: planText,
        continuation: {
          fromRaceId: raceId,
          fromPlanVersion: finalPlanVersion,
        },
        continuationRequestId: stableContinuationRequestId(),
      });
    } finally {
      setContinuing(false);
    }
  }, [
    canRelay,
    continuing,
    finalPlanVersion,
    onContinueBuildAudit,
    onPrepareContinuePlan,
    raceId,
    stableContinuationRequestId,
  ]);

  return {
    phase,
    busy: phase === 'submitting',
    takeoverInfo,
    lastErrorReason,
    lastErrorMessage,
    continuing,
    quoting,
    triggerHandoff,
    cancelTakeover,
    clearError,
    triggerQuoteToChat,
    triggerContinueBuildAudit,
  };
}
