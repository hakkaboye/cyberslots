/**
 * racePlanningSupport — 赛马规划与交叉反驳泳道编排支持模块。
 *
 * 从 `RaceOrchestrator.ts` 抽出（S0 体量腾挪，契约 448），
 * 仅通过 `RacePlanningSupportHost` 访问编排器生命周期与纯 reducer 提交入口。
 */

import type { RaceArtifacts, RaceGroup, RaceRole, RaceRoleConfig, RacerRole } from '@shared/race';
import type { RaceRuntimeState, RaceTransition, RaceTransitionResult } from '@shared/raceReducer';
import { L } from '../i18n';
import type { RaceSessionHost } from './RaceOrchestrator';
import { planPrompt, rebuttalPrompt, taskWithRaceContext, withGuard } from './racePrompts';
import { resolvePlanningAttachmentsSafe } from './raceStagedInputSupport';
import { currentRacerRetryToken, isCurrentRacerRetryToken } from './raceRoleSupport';
import type { RoleTurnRunner } from './RoleTurnRunner';

export interface RacePlanningSupportHost {
  readonly groups: Map<string, RaceGroup>;
  readonly host: RaceSessionHost;
  readonly roleRunner: RoleTurnRunner;
  readonly emptyTextRetryDelayMs: number;
  generationOf(raceId: string): number;
  runtimeOf(raceId: string): RaceRuntimeState;
  stale(g: RaceGroup, myGen: number): boolean;
  setStage(g: RaceGroup, stage: RaceGroup['stage']): void;
  ensureRole(g: RaceGroup, role: Exclude<RaceRole, 'preJudge'>): Promise<string>;
  racersOf(g: RaceGroup): RacerRole[];
  planKeyOf(r: RacerRole): 'planA' | 'planB' | 'planC';
  rebutKeyOf(r: RacerRole): 'rebuttalA' | 'rebuttalB' | 'rebuttalC';
  racerLetter(r: RacerRole): string;
  racerLabel(r: RacerRole): string;
  stageComplete(g: RaceGroup, kind: 'plan' | 'rebuttal'): boolean;
  needsGuard(role: RaceRole, cfg: RaceRoleConfig): boolean;
  commitTransition(
    g: RaceGroup,
    transition: RaceTransition,
    opts?: { generation?: number; persist?: boolean; emit?: boolean; forceTouch?: boolean },
  ): RaceTransitionResult;
  runTurnWithRetry(
    g: RaceGroup,
    role: RaceRole,
    sessionId: string,
    text: string,
    cfg: RaceRoleConfig,
    retryText?: string,
    attachments?: string[],
    echoMessageId?: string,
    onDispatched?: () => void,
  ): Promise<string>;
  runRebuttal(g: RaceGroup): Promise<void>;
  runJudging(g: RaceGroup): Promise<void>;
  sleepMs(ms: number): Promise<void>;
}

/** 当前阶段下该选手的回合提示词（规划/反驳共用，含只读护栏；支持审辩已有方案 `planSubject`）。 */
export function buildRacerStagePrompt(ctx: RacePlanningSupportHost, g: RaceGroup, role: RacerRole): string {
  const art = g.artifacts ?? {};
  const cfg = g.roles[role]!;
  const subjectOpts = g.planSubject?.trim() ? { planSubject: g.planSubject } : undefined;
  if (g.stage === 'rebuttal') {
    const own = art[ctx.planKeyOf(role)] ?? '';
    const opponents = ctx
      .racersOf(g)
      .filter((o) => o !== role)
      .map((o) => ({ label: ctx.racerLetter(o), plan: art[ctx.planKeyOf(o)] ?? '' }));
    return withGuard(rebuttalPrompt(own, opponents, subjectOpts), ctx.needsGuard(role, cfg));
  }
  return withGuard(planPrompt(taskWithRaceContext(g), subjectOpts), ctx.needsGuard(role, cfg));
}

/** 等各方都收尾（健康选手不被其它选手的失败中断），返回失败信息。 */
export async function settleRaceRacerTurns(turns: Promise<void>[]): Promise<string[]> {
  const results = await Promise.allSettled(turns);
  return results
    .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    .map((f) => (f.reason instanceof Error ? f.reason.message : String(f.reason)));
}

/** ✂ 剔除选手后的参赛下限检查由前端按钮可见性兼顾；此处为最终门禁。 */
export async function executeRaceRacerTurn(
  ctx: RacePlanningSupportHost,
  g: RaceGroup,
  role: RacerRole,
  sessionId: string,
  key: keyof RaceArtifacts,
  text: string,
  continuePromptText: string,
  attachments?: string[],
  expectedGen?: number,
): Promise<void> {
  const myGen = expectedGen ?? ctx.generationOf(g.id);
  if (ctx.stale(g, myGen) || g.eliminated?.includes(role) || g.sessions[role] !== sessionId || g.artifacts?.[key]) return;
  const cfg = g.roles[role];
  if (!cfg) return;
  let out: string;
  try {
    out = await ctx.runTurnWithRetry(g, role, sessionId, text, cfg, continuePromptText, attachments);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (ctx.stale(g, myGen) || g.eliminated?.includes(role) || msg.includes('superseded')) return;
    throw err;
  }
  if (ctx.stale(g, myGen) || g.sessions[role] !== sessionId) return;
  if (!out.trim()) {
    for (let recheck = 0; recheck < 2 && !out.trim(); recheck++) {
      await ctx.sleepMs(ctx.emptyTextRetryDelayMs);
      if (ctx.stale(g, myGen) || g.eliminated?.includes(role) || g.sessions[role] !== sessionId) return;
      out = ctx.host.transcript(sessionId);
    }
    if (!out.trim()) {
      if (ctx.stale(g, myGen) || g.eliminated?.includes(role) || g.sessions[role] !== sessionId) return;
      throw new Error(
        L(
          `${ctx.racerLabel(role)} 未产出内容（回合异常），可重试当前阶段（可先调整其引擎/模型）`,
          `${ctx.racerLabel(role)} produced no output (abnormal turn) — retry the current stage (optionally adjust its engine/model first)`,
        ),
      );
    }
  }
  ctx.commitTransition(g, { type: 'racer.artifactStored', key, value: out }, { generation: myGen });
}

/** 单选手阶段泳道（规划/反驳共用）：将 `ensureRole` 下沉进单泳道，确保过期换模/剔除/异常 spawn 不波及健康选手，并与 `retryRacer` 共享令牌防双发。 */
async function runRaceRacerLane(
  ctx: RacePlanningSupportHost,
  g: RaceGroup,
  role: RacerRole,
  expectedStage: 'planning' | 'rebuttal',
  key: keyof RaceArtifacts,
  continuePromptText: string,
  attachments: string[] | undefined,
  myGen: number,
): Promise<void> {
  const initToken = currentRacerRetryToken(ctx.groups, g.id, role);
  const initCfg = g.roles[role];
  if (!initCfg) return;
  const laneAbandoned = (): boolean =>
    ctx.stale(g, myGen) ||
    g.stage !== expectedStage ||
    Boolean(g.eliminated?.includes(role)) ||
    !isCurrentRacerRetryToken(ctx.groups, g.id, role, initToken) ||
    ctx.runtimeOf(g.id).retryingRoles.includes(role);
  let id: string;
  try {
    id = await ctx.ensureRole(g, role);
  } catch (err) {
    const curCfg = g.roles[role];
    const cfgDrifted =
      !curCfg || curCfg.engine !== initCfg.engine || (curCfg.modelId ?? '') !== (initCfg.modelId ?? '');
    if (laneAbandoned() || cfgDrifted) return;
    throw err;
  }
  if (laneAbandoned() || g.sessions[role] !== id || ctx.roleRunner.hasPendingTurnForSession(g.id, role, id)) return;
  await executeRaceRacerTurn(
    ctx,
    g,
    role,
    id,
    key,
    buildRacerStagePrompt(ctx, g, role),
    continuePromptText,
    attachments,
    myGen,
  );
}

export async function runRacePlanningStage(
  ctx: RacePlanningSupportHost,
  g: RaceGroup,
  continuePromptText: string,
): Promise<void> {
  if (g.stage !== 'planning') return;
  ctx.commitTransition(g, { type: 'runtime.setChainActive', active: true }, { persist: false, emit: false });
  const myGen = ctx.generationOf(g.id);
  const racers = ctx.racersOf(g);
  const safeAttachments = await resolvePlanningAttachmentsSafe(ctx.host, g);
  if (ctx.stale(g, myGen) || g.stage !== 'planning') return;
  const failures = await settleRaceRacerTurns(
    racers.map((r) => runRaceRacerLane(ctx, g, r, 'planning', ctx.planKeyOf(r), continuePromptText, safeAttachments, myGen)),
  );
  if (ctx.stale(g, myGen) || g.stage !== 'planning') return;
  if (!ctx.stageComplete(g, 'plan')) {
    const retryingRoles = ctx.runtimeOf(g.id).retryingRoles;
    const pendingRetry = ctx.racersOf(g).some(
      (r) => !g.artifacts?.[ctx.planKeyOf(r)] && retryingRoles.includes(r),
    );
    if (pendingRetry) {
      ctx.commitTransition(g, { type: 'runtime.setChainActive', active: false }, { persist: false, emit: false });
      return;
    }
    if (ctx.stageComplete(g, 'plan')) {
      await ctx.runRebuttal(g);
      return;
    }
    const defaultErr = g.roles.racerC
      ? L('三规划未完成', 'Triple planning incomplete')
      : L('双规划未完成', 'Dual planning incomplete');
    throw new Error(failures.join(L('；', '; ')) || defaultErr);
  }
  await ctx.runRebuttal(g);
}

export async function runRaceRebuttalStage(
  ctx: RacePlanningSupportHost,
  g: RaceGroup,
  continuePromptText: string,
): Promise<void> {
  ctx.setStage(g, 'rebuttal');
  if (g.stage !== 'rebuttal') return;
  ctx.commitTransition(g, { type: 'runtime.setChainActive', active: true }, { persist: false, emit: false });
  const myGen = ctx.generationOf(g.id);
  const racers = ctx.racersOf(g);
  const failures = await settleRaceRacerTurns(
    racers.map((r) => runRaceRacerLane(ctx, g, r, 'rebuttal', ctx.rebutKeyOf(r), continuePromptText, undefined, myGen)),
  );
  if (ctx.stale(g, myGen) || g.stage !== 'rebuttal') return;
  if (!ctx.stageComplete(g, 'rebuttal')) {
    const retryingRoles = ctx.runtimeOf(g.id).retryingRoles;
    const pendingRetry = ctx.racersOf(g).some(
      (r) => !g.artifacts?.[ctx.rebutKeyOf(r)] && retryingRoles.includes(r),
    );
    if (pendingRetry) {
      ctx.commitTransition(g, { type: 'runtime.setChainActive', active: false }, { persist: false, emit: false });
      return;
    }
    if (ctx.stageComplete(g, 'rebuttal')) {
      await ctx.runJudging(g);
      return;
    }
    throw new Error(failures.join(L('；', '; ')) || L('交叉反驳未完成', 'Cross-rebuttal incomplete'));
  }
  await ctx.runJudging(g);
}
