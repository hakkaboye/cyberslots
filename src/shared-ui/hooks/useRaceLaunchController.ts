/**
 * useRaceLaunchController — 跨端 4 模式赛马发令状态控制器（纯 headless hook，零 store / i18n / DOM）。
 *
 * 职责（v12）：
 *  - 统一管理 4 档工作流模式（`full` / `plan_only` / `build_audit` / `audit_repair`）、
 *    审辩原方案 / `build_audit` 冻结方案正文（`sourcePlan`）、跨赛接续元信息
 *    （`continuation` + 幂等键 `continuationRequestId`）、以及同工作区写盘并发二次确认态；
 *  - 按 `RACE_FLOW_SPECS[mode]` 推导当前模式可见的非审计角色、是否展示审计/修复/初审区域、
 *    以及 `availableDesignateStrategies(includeC, undefined, { hasSourcePlan })`；
 *  - 支持外部预填（`PlanDoc`「多模型审辩」→ `plan_only + sourcePlan + critiqueSourceMessageId`、
 *    Exit ③「转执行并审修」→ `build_audit + sourcePlan + continuation + continuationRequestId`、
 *    或克隆复跑 `RaceCloneSource`）。
 */

import { useCallback, useMemo, useState } from 'react';

import {
  RACE_ROLES,
  resolveRaceWorkflowMode,
  type RaceAdoptStrategy,
  type RaceContinuationRef,
  type RacePreJudgeMode,
  type RaceRole,
  type RaceWorkflowMode,
} from '@shared/race';
import {
  RACE_FLOW_SPECS,
  RACE_WORKFLOW_MODES,
  isRoleParticipatingInMode,
  type RaceFlowSpec,
} from '@shared/raceFlow';
import { availableDesignateStrategies, normalizeDesignateStrategy } from '@shared/raceM3Ui';
import { preJudgeModeSpec } from '@shared/raceSpec';

export interface RaceLaunchPrefill {
  mode?: RaceWorkflowMode;
  sourcePlan?: string;
  continuation?: RaceContinuationRef;
  continuationRequestId?: string;
  /** 来自宿主 PlanDoc「多模型审辩」入口的原始助手消息 id（用于用户取消勾选原方案时同步剥离该助手分析）。 */
  critiqueSourceMessageId?: string;
}

export interface RaceLaunchControllerResult {
  readonly modes: readonly RaceWorkflowMode[];
  readonly mode: RaceWorkflowMode;
  readonly spec: RaceFlowSpec;
  readonly sourcePlan: string;
  readonly hasSourcePlan: boolean;
  readonly critiqueSourceMessageId: string | undefined;
  readonly continuation: RaceContinuationRef | undefined;
  readonly continuationRequestId: string | undefined;
  readonly cwdConflictOpen: boolean;
  readonly participatesInPlanning: boolean;
  readonly participatesInBuilding: boolean;
  readonly participatesInAuditing: boolean;
  readonly participatesInRepairing: boolean;
  readonly showSourcePlanInput: boolean;
  readonly requiresSourcePlan: boolean;
  readonly showRacerCToggle: boolean;
  readonly showPreJudgeSection: boolean;
  readonly showAuditorSection: boolean;
  readonly showRepairBudgetSection: boolean;
  readonly visibleNonAuditorRoles: readonly RaceRole[];
  readonly validDesignateStrategies: readonly RaceAdoptStrategy[];
  setMode: (next: RaceWorkflowMode) => void;
  setSourcePlan: (next: string) => void;
  setCwdConflictOpen: (open: boolean) => void;
  resetFromPrefill: (prefill?: RaceLaunchPrefill | null) => void;
  convergeDesignateStrategy: (
    strategy: RaceAdoptStrategy | undefined,
    fallback?: RaceAdoptStrategy,
  ) => RaceAdoptStrategy | undefined;
  canSubmit: (params: {
    prompt: string;
    preJudgeMode: RacePreJudgeMode;
    designateStrategy?: RaceAdoptStrategy;
    busy?: boolean;
  }) => boolean;
  buildCreateExtras: (opts?: { forceConcurrentWrite?: boolean }) => {
    mode: RaceWorkflowMode;
    sourcePlan?: string;
    continuation?: RaceContinuationRef;
    continuationRequestId?: string;
    forceConcurrentWrite?: boolean;
  };
}

export function useRaceLaunchController(opts: {
  includeC: boolean;
  initialMode?: RaceWorkflowMode;
}): RaceLaunchControllerResult {
  const { includeC, initialMode = 'full' } = opts;
  const [mode, setModeState] = useState<RaceWorkflowMode>(resolveRaceWorkflowMode(initialMode));
  const [sourcePlan, setSourcePlanState] = useState('');
  const [critiqueSourceMessageId, setCritiqueSourceMessageId] = useState<string | undefined>(undefined);
  const [continuation, setContinuation] = useState<RaceContinuationRef | undefined>(undefined);
  const [continuationRequestId, setContinuationRequestId] = useState<string | undefined>(undefined);
  const [cwdConflictOpen, setCwdConflictOpen] = useState(false);

  const spec = RACE_FLOW_SPECS[mode];
  const participatesInPlanning = spec.participatesInPlanning;
  const participatesInBuilding = spec.participatesInBuilding;
  const participatesInAuditing = spec.participatesInAuditing;
  const participatesInRepairing = spec.loopEdge !== undefined;
  const trimmedSourcePlan = sourcePlan.trim();
  const hasSourcePlan = trimmedSourcePlan.length > 0 && (mode === 'plan_only' || mode === 'full' || mode === 'build_audit');
  const requiresSourcePlan = mode === 'build_audit';
  const showSourcePlanInput = mode === 'build_audit' || mode === 'plan_only' || (mode === 'full' && trimmedSourcePlan.length > 0);

  const visibleNonAuditorRoles = useMemo(
    () =>
      RACE_ROLES.filter(
        (r) => r !== 'auditor' && (r !== 'racerC' || includeC) && isRoleParticipatingInMode(r, mode),
      ),
    [includeC, mode],
  );

  const validDesignateStrategies = useMemo(
    () =>
      participatesInPlanning
        ? availableDesignateStrategies(
            includeC,
            undefined,
            mode !== 'build_audit' && trimmedSourcePlan.length > 0,
          )
        : [],
    [includeC, mode, participatesInPlanning, trimmedSourcePlan.length],
  );

  const setMode = useCallback((next: RaceWorkflowMode) => {
    const resolved = resolveRaceWorkflowMode(next);
    setModeState(resolved);
    setCwdConflictOpen(false);
    if (resolved !== 'build_audit') {
      setContinuation(undefined);
      setContinuationRequestId(undefined);
    }
  }, []);

  const setSourcePlan = useCallback((next: string) => {
    setSourcePlanState(next);
    setCwdConflictOpen(false);
  }, []);

  const resetFromPrefill = useCallback((prefill?: RaceLaunchPrefill | null) => {
    const nextMode = resolveRaceWorkflowMode(prefill?.mode);
    setModeState(nextMode);
    setSourcePlanState(prefill?.sourcePlan ?? '');
    setCritiqueSourceMessageId(prefill?.critiqueSourceMessageId);
    setContinuation(nextMode === 'build_audit' ? prefill?.continuation : undefined);
    setContinuationRequestId(nextMode === 'build_audit' ? prefill?.continuationRequestId : undefined);
    setCwdConflictOpen(false);
  }, []);

  const convergeDesignateStrategy = useCallback(
    (strategy: RaceAdoptStrategy | undefined, fallback?: RaceAdoptStrategy): RaceAdoptStrategy | undefined => {
      if (!participatesInPlanning) return undefined;
      if (strategy && validDesignateStrategies.includes(strategy)) return strategy;
      return normalizeDesignateStrategy(strategy, {
        hasRacerC: includeC,
        hasSourcePlan: mode !== 'build_audit' && trimmedSourcePlan.length > 0,
        fallback,
      });
    },
    [includeC, mode, participatesInPlanning, trimmedSourcePlan.length, validDesignateStrategies],
  );

  const canSubmit = useCallback(
    (params: {
      prompt: string;
      preJudgeMode: RacePreJudgeMode;
      designateStrategy?: RaceAdoptStrategy;
      busy?: boolean;
    }): boolean => {
      if (params.busy) return false;
      if (!params.prompt.trim()) return false;
      if (requiresSourcePlan && !trimmedSourcePlan) return false;
      if (
        participatesInPlanning &&
        preJudgeModeSpec(params.preJudgeMode).usesDesignateStrategy &&
        (!params.designateStrategy || !validDesignateStrategies.includes(params.designateStrategy))
      ) {
        return false;
      }
      return true;
    },
    [participatesInPlanning, requiresSourcePlan, trimmedSourcePlan, validDesignateStrategies],
  );

  const buildCreateExtras = useCallback(
    (extraOpts?: { forceConcurrentWrite?: boolean }) => ({
      mode,
      ...(trimmedSourcePlan && (mode === 'build_audit' || mode === 'plan_only' || mode === 'full')
        ? { sourcePlan: trimmedSourcePlan }
        : {}),
      ...(mode === 'build_audit' && continuation ? { continuation } : {}),
      ...(mode === 'build_audit' && continuationRequestId ? { continuationRequestId } : {}),
      ...(extraOpts?.forceConcurrentWrite ? { forceConcurrentWrite: true } : {}),
    }),
    [continuation, continuationRequestId, mode, trimmedSourcePlan],
  );

  return {
    modes: RACE_WORKFLOW_MODES,
    mode,
    spec,
    sourcePlan,
    hasSourcePlan,
    critiqueSourceMessageId,
    continuation,
    continuationRequestId,
    cwdConflictOpen,
    participatesInPlanning,
    participatesInBuilding,
    participatesInAuditing,
    participatesInRepairing,
    showSourcePlanInput,
    requiresSourcePlan,
    showRacerCToggle: participatesInPlanning,
    showPreJudgeSection: participatesInPlanning,
    showAuditorSection: participatesInAuditing,
    showRepairBudgetSection: participatesInRepairing,
    visibleNonAuditorRoles,
    validDesignateStrategies,
    setMode,
    setSourcePlan,
    setCwdConflictOpen,
    resetFromPrefill,
    convergeDesignateStrategy,
    canSubmit,
    buildCreateExtras,
  };
}
