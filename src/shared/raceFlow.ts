/**
 * raceFlow — 赛马 4 档工作流模式（full / plan_only / build_audit / audit_repair）、
 * 电路进度双值秩、写锁判定与参赛角色集合的声明式单一真源（纯函数，零平台依赖）。
 *
 * 由 `src/shared/raceSpec.ts` 与 `src/shared/race.ts` 重导出（遵守契约 693）。
 */

import { activeAuditorRoles, isAuditorRole, type AuditorRole } from './raceAuditRoles';
import type { RacePreJudgeMode, RaceRole, RaceStage, RacerRole } from './race';

export type RaceWorkflowMode = 'full' | 'plan_only' | 'build_audit' | 'audit_repair';

export const RACE_WORKFLOW_MODES: readonly RaceWorkflowMode[] = [
  'full',
  'plan_only',
  'build_audit',
  'audit_repair',
] as const;

export type RaceDeliveryKind = 'code' | 'plan' | 'audit';
export type RaceAuditStatus = 'passed' | 'failed' | 'not_run';
export type RaceAuditEvidenceKind = 'builder_diff' | 'workspace_review' | 'none';
export type RaceFinalizeTarget = 'building' | 'done_plan';

export interface RaceFlowLoopEdge {
  readonly from: number;
  readonly to: number;
}

export type RaceContextChannel = 'planning-snapshot' | 'staged-block';
export type RaceDefaultSeedPolicy = 'planning-user-only' | 'staged-auto';
export type RaceEmptyPromptBasis = 'sourcePlan' | 'checkedContext' | 'hostChanges';

export interface RaceFlowSpec {
  readonly mode: RaceWorkflowMode;
  readonly entryStage: Exclude<RaceStage, 'config' | 'done'>;
  readonly circuitStages: readonly RaceStage[];
  /** 修复回环在轨道上的锚点节点（无回环为 undefined）。 */
  readonly repairAnchorStage?: RaceStage;
  /** 电路轨道上的回环连线下标（无回环为 undefined）。 */
  readonly loopEdge?: RaceFlowLoopEdge;
  readonly finalizeAs: RaceFinalizeTarget;
  readonly deliveryKind: RaceDeliveryKind;
  readonly auditEvidence: RaceAuditEvidenceKind;
  readonly participatesInPlanning: boolean;
  readonly participatesInBuilding: boolean;
  readonly participatesInAuditing: boolean;
  /** 需求与背景上下文运送通道（规划模式走原生快照，分阶段模式走第三人称参考数据块）。 */
  readonly contextChannel: RaceContextChannel;
  /** 是否接收源方案/草案输入（plan_only critique / build_audit 实施方案）。 */
  readonly acceptsSourcePlan: boolean;
  /** 默认历史摘录隔离策略。 */
  readonly defaultSeedPolicy: RaceDefaultSeedPolicy;
  /** 允许主框 prompt 留空时的合法替代需求依据。 */
  readonly emptyPromptBasis: readonly RaceEmptyPromptBasis[];
}

/** 赛马 4 档工作流声明式真源。 */
export const RACE_FLOW_SPECS: Readonly<Record<RaceWorkflowMode, RaceFlowSpec>> = {
  full: {
    mode: 'full',
    entryStage: 'planning',
    circuitStages: ['planning', 'rebuttal', 'judging', 'building', 'auditing', 'done'],
    repairAnchorStage: 'building',
    loopEdge: { from: 3, to: 4 },
    finalizeAs: 'building',
    deliveryKind: 'code',
    auditEvidence: 'builder_diff',
    participatesInPlanning: true,
    participatesInBuilding: true,
    participatesInAuditing: true,
    contextChannel: 'planning-snapshot',
    acceptsSourcePlan: true,
    defaultSeedPolicy: 'planning-user-only',
    emptyPromptBasis: ['sourcePlan', 'checkedContext'],
  },
  plan_only: {
    mode: 'plan_only',
    entryStage: 'planning',
    circuitStages: ['planning', 'rebuttal', 'judging', 'done'],
    finalizeAs: 'done_plan',
    deliveryKind: 'plan',
    auditEvidence: 'none',
    participatesInPlanning: true,
    participatesInBuilding: false,
    participatesInAuditing: false,
    contextChannel: 'planning-snapshot',
    acceptsSourcePlan: true,
    defaultSeedPolicy: 'planning-user-only',
    emptyPromptBasis: ['sourcePlan', 'checkedContext'],
  },
  build_audit: {
    mode: 'build_audit',
    entryStage: 'building',
    circuitStages: ['building', 'auditing', 'done'],
    repairAnchorStage: 'building',
    loopEdge: { from: 0, to: 1 },
    finalizeAs: 'building',
    deliveryKind: 'code',
    auditEvidence: 'builder_diff',
    participatesInPlanning: false,
    participatesInBuilding: true,
    participatesInAuditing: true,
    contextChannel: 'staged-block',
    acceptsSourcePlan: true,
    defaultSeedPolicy: 'staged-auto',
    emptyPromptBasis: ['sourcePlan', 'checkedContext'],
  },
  audit_repair: {
    mode: 'audit_repair',
    entryStage: 'auditing',
    circuitStages: ['auditing', 'repairing', 'done'],
    repairAnchorStage: 'repairing',
    loopEdge: { from: 0, to: 1 },
    finalizeAs: 'building',
    deliveryKind: 'audit',
    auditEvidence: 'workspace_review',
    participatesInPlanning: false,
    participatesInBuilding: true,
    participatesInAuditing: true,
    contextChannel: 'staged-block',
    acceptsSourcePlan: false,
    defaultSeedPolicy: 'staged-auto',
    emptyPromptBasis: ['checkedContext', 'hostChanges'],
  },
};

export function isRaceWorkflowMode(raw: unknown): raw is RaceWorkflowMode {
  return typeof raw === 'string' && (RACE_WORKFLOW_MODES as readonly string[]).includes(raw);
}

/** 将可选/历史缺失的模式归一为合法 4 档之一（缺省 `'full'`）。 */
export function resolveRaceWorkflowMode(mode?: RaceWorkflowMode | string): RaceWorkflowMode {
  return isRaceWorkflowMode(mode) ? mode : 'full';
}

export function raceFlowSpec(mode?: RaceWorkflowMode): RaceFlowSpec {
  return RACE_FLOW_SPECS[resolveRaceWorkflowMode(mode)];
}

/** 纯静态节点下标：只查 `RACE_FLOW_SPECS[mode].circuitStages.indexOf(nodeStage)`，永不依赖 `repairRound`。 */
export function raceCircuitNodeIndex(nodeStage: RaceStage, mode: RaceWorkflowMode = 'full'): number {
  return raceFlowSpec(mode).circuitStages.indexOf(nodeStage);
}

export interface RaceCircuitProgress {
  /** 当前活跃节点下标（`config` 为 -1；`done` 为 `N`）。 */
  readonly activeIdx: number;
  /** 历史已到达的最远节点下标（`config` 为 -1；`done` 为 `N - 1`）。 */
  readonly reachedIdx: number;
}

/**
 * 双值电路进度真源：同时表达「当前活跃节点 `activeIdx`」与「已到达最远节点 `reachedIdx`」。
 * - `full` / `build_audit` 的 `repairing` → `{ activeIdx: indexOf('building'), reachedIdx: indexOf('auditing') }`；
 * - `audit_repair` 复审（`stage === 'auditing' && repairRound > 0`）→ `{ activeIdx: 0, reachedIdx: 1 }`；
 * - `done` → `{ activeIdx: N, reachedIdx: N - 1 }`；`config` → `{ -1, -1 }`。
 */
export function resolveRaceCircuitProgress(
  mode: RaceWorkflowMode = 'full',
  stage: RaceStage = 'config',
  repairRound = 0,
): RaceCircuitProgress {
  const resolved = resolveRaceWorkflowMode(mode);
  const stages = RACE_FLOW_SPECS[resolved].circuitStages;
  const n = stages.length;
  if (stage === 'config') return { activeIdx: -1, reachedIdx: -1 };
  if (stage === 'done') return { activeIdx: n, reachedIdx: n - 1 };

  if (resolved === 'audit_repair') {
    if (stage === 'auditing' && repairRound > 0) {
      return { activeIdx: 0, reachedIdx: 1 };
    }
    const idx = stages.indexOf(stage);
    return idx >= 0 ? { activeIdx: idx, reachedIdx: idx } : { activeIdx: -1, reachedIdx: -1 };
  }

  if (stage === 'repairing') {
    const buildIdx = stages.indexOf('building');
    const auditIdx = stages.indexOf('auditing');
    if (buildIdx >= 0 && auditIdx >= 0) {
      return { activeIdx: buildIdx, reachedIdx: auditIdx };
    }
  }

  const idx = stages.indexOf(stage);
  return idx >= 0 ? { activeIdx: idx, reachedIdx: idx } : { activeIdx: -1, reachedIdx: -1 };
}

export interface RaceWriteLockLike {
  mode?: RaceWorkflowMode;
  stage: RaceStage;
  repairRound?: number;
  interrupted?: boolean;
}

/**
 * 宿主写锁与同目录写冲突的**唯一真源**：
 * - 已打断或未存在 → `false`；
 * - `building` / `repairing` → `true`；
 * - `auditing` → 仅 `mode !== 'audit_repair' || repairRound > 0` 为 `true`（`audit_repair` 第 0 轮纯只读不锁宿主）；
 * - 其余阶段（含 `plan_only` 全程与 `done`）→ `false`。
 */
export function raceHoldsWriteLock(race: RaceWriteLockLike | null | undefined): boolean {
  if (!race || race.interrupted) return false;
  if (race.stage === 'building' || race.stage === 'repairing') return true;
  if (race.stage === 'auditing') {
    return resolveRaceWorkflowMode(race.mode) !== 'audit_repair' || (race.repairRound ?? 0) > 0;
  }
  return false;
}

/** 宿主写锁单次放行键（含 `mode` 与 `repairRound`，阶段或轮次推进后自动失效）。 */
export function raceHostLockKey(lock: {
  raceId?: string;
  id?: string;
  mode?: RaceWorkflowMode;
  stage: RaceStage;
  repairRound?: number;
}): string {
  const id = lock.raceId ?? lock.id ?? '';
  return `${id}:${resolveRaceWorkflowMode(lock.mode)}:${lock.stage}:${lock.repairRound ?? 0}`;
}

/** 角色是否参与指定赛马模式。 */
export function isRoleParticipatingInMode(role: RaceRole, mode?: RaceWorkflowMode): boolean {
  const spec = raceFlowSpec(mode);
  if (role === 'racerA' || role === 'racerB' || role === 'racerC' || role === 'judge' || role === 'preJudge') {
    return spec.participatesInPlanning;
  }
  if (role === 'builder') {
    return spec.participatesInBuilding;
  }
  if (isAuditorRole(role)) {
    return spec.participatesInAuditing;
  }
  return false;
}

export interface ParticipatingRolesLike {
  mode?: RaceWorkflowMode;
  roles?: Partial<Record<RaceRole, unknown>>;
  preJudgeMode?: RacePreJudgeMode;
  eliminated?: readonly RaceRole[];
  eliminatedAuditors?: readonly AuditorRole[];
}

/** 本场赛马实际参赛角色有序列表（唯一纯函数真源，驱动 spawn/调参/态势/trust/收图上限/终态）。 */
export function participatingRoles(g: ParticipatingRolesLike): RaceRole[] {
  const spec = raceFlowSpec(g.mode);
  const out: RaceRole[] = [];
  const roles = g.roles ?? {};
  if (spec.participatesInPlanning) {
    for (const r of ['racerA', 'racerB', 'racerC'] as readonly RacerRole[]) {
      if (roles[r] && !g.eliminated?.includes(r)) out.push(r);
    }
    if (g.preJudgeMode === 'suggest' || g.preJudgeMode === 'auto') {
      out.push('preJudge');
    }
    if (roles.judge) out.push('judge');
  }
  if (spec.participatesInBuilding && roles.builder) {
    out.push('builder');
  }
  if (spec.participatesInAuditing) {
    const auditors = activeAuditorRoles({ roles, eliminatedAuditors: g.eliminatedAuditors });
    out.push(...auditors);
  }
  return out;
}
