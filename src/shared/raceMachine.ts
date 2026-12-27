/**
 * raceMachine — 赛马「命令 × 状态」准入的单一真源（纯逻辑，零平台依赖）。
 *
 * 背景（git 历史实证）：赛马每个用户命令（采纳 / 批注 / 定稿 / 剔除 / 重试 / 放行…）的状态前置条件
 * 曾在四处各写一遍 —— 编排器内联 `if (g.stage !== 'judging' || …) return`（约 12 处）、RPC 层
 * `rpcHandler.ts` 同口径手抄（注释里靠「同批同口径」互相承诺）、桌面 UI、手机 UI。口径一旦漂移就是
 * 「桌面能放行、手机报 race_invalid_state」「桌面静默、手机显示需要处理」（契约 250 / 339 / 350）。
 * 本模块把前置条件收成一张数据表 + 一个 {@link raceCommandAllowed}，编排器与 RPC 全部委托它。
 *
 * 纪律：
 *   - 新增/修改命令准入，只改本文件的 {@link COMMAND_STAGES}（粗粒度阶段窗，数据）与
 *     {@link EXTRA_RULES}（细粒度谓词），然后跑 `raceMachine.test.ts`；严禁在编排器 / RPC / UI 再写
 *     `stage !== 'judging'` 之类的内联判据（编排器 / RPC 全部走 raceCommandAllowed）。
 *   - 本文件只依赖 `./race` 的类型与常量，同时被主进程、渲染层、手机端打包。
 */
import {
  RACER_ROLES,
  activeAuditorRoles,
  isAuditorRole,
  isRoleParticipatingInMode,
  raceFlowSpec,
  raceOutcome,
} from './race';
import type { RaceGroup, RaceOutcome, RaceRole, RaceStage, RacerRole } from './race';

/** 命令词汇表（与编排器公开方法一一对应）。 */
export type RaceCommand =
  | { type: 'adopt' }
  | { type: 'revise' }
  | { type: 'finalize' }
  | { type: 'rerunJudge' }
  | { type: 'revokeAdopt' }
  | { type: 'acceptPreJudge' }
  | { type: 'dismissPreJudge' }
  | { type: 'restartPlanning' }
  | { type: 'eliminateRacer'; role: RaceRole }
  | { type: 'retryRacer'; role: RaceRole }
  | { type: 'setAuditorRoster' }
  | { type: 'retryAuditor'; role: RaceRole }
  | { type: 'eliminateAuditor'; role: RaceRole }
  | { type: 'updateRole'; role: RaceRole }
  | { type: 'stopRole'; role: RaceRole }
  | { type: 'overrideAudit' }
  | { type: 'reopen' }
  | { type: 'setPreJudgeMode' }
  | { type: 'resume'; forceTakeover?: boolean }
  | { type: 'cancel' };

export type RaceCommandType = RaceCommand['type'];

/** 无效状态的统一错误码（RPC 层映射为 4009 `race_invalid_state`）。 */
export const RACE_INVALID_STATE = 'race_invalid_state' as const;

/** 修复回环中执行者正在写盘或准备启动时暂锁人工放行的统一原因码。 */
export const RACE_OVERRIDE_BLOCKED_BY_REPAIR = 'race_override_blocked_by_repair' as const;

export type RaceCommandVerdict = { ok: true } | { ok: false; code: typeof RACE_INVALID_STATE };

/** 准入判定读取的 RaceGroup 最小结构子集（不把任何端的协议类型带进来）。 */
export type RaceMachineState = Pick<
  RaceGroup,
  | 'stage'
  | 'adopt'
  | 'finalPlan'
  | 'preJudgeMode'
  | 'preJudgeRecommendation'
  | 'roles'
  | 'eliminated'
  | 'audit'
  | 'delivered'
  | 'auditOverridden'
  | 'outcome'
  | 'repairRound'
  | 'maxRepairRounds'
  | 'revertingBuilder'
> &
  Partial<Pick<RaceGroup, 'mode' | 'planSubject' | 'pendingSubAudits' | 'eliminatedAuditors' | 'auditSlotFaults'>> & {
    /** 可选显式标记是否携带审辩原方案（供无 `planSubject` 的远端投影使用）。 */
    hasSourcePlan?: boolean;
  };

const ALL_STAGES: readonly RaceStage[] = ['planning', 'rebuttal', 'judging', 'building', 'auditing', 'repairing', 'done'];
const NOT_DONE: readonly RaceStage[] = ALL_STAGES.filter((s) => s !== 'done');
const PICK_WINDOW: readonly RaceStage[] = ['planning', 'rebuttal', 'judging'];
const PRE_AUDIT_ROSTER_WINDOW: readonly RaceStage[] = ['planning', 'rebuttal', 'judging', 'building'];

/**
 * 粗粒度阶段窗（数据表）：命令只允许在这些环节发起。
 * 细节（是否已采纳 / 已出方案 / 终局性质等）由 {@link EXTRA_RULES} 补充。
 */
export const COMMAND_STAGES: Readonly<Record<RaceCommandType, readonly RaceStage[]>> = {
  adopt: ['judging'],
  revise: ['judging'],
  finalize: ['judging'],
  rerunJudge: ['judging'],
  revokeAdopt: ['judging'],
  acceptPreJudge: ['judging'],
  dismissPreJudge: ['judging'],
  restartPlanning: PICK_WINDOW,
  eliminateRacer: PICK_WINDOW,
  retryRacer: ['planning', 'rebuttal'],
  setAuditorRoster: PRE_AUDIT_ROSTER_WINDOW,
  retryAuditor: ['auditing'],
  eliminateAuditor: ['auditing'],
  updateRole: NOT_DONE,
  // 单角色停止：只中止该角色在飞回合（不终止整场赛马，与 cancel 严格区分）。
  stopRole: NOT_DONE,
  // 放行是按「终局性质」判的，不是按 stage：done 之后「预算耗尽未交付」仍可事后放行，见 EXTRA_RULES。
  overrideAudit: ALL_STAGES,
  reopen: ['done'],
  setPreJudgeMode: PICK_WINDOW,
  resume: NOT_DONE,
  cancel: NOT_DONE,
};

type ExtraRule = (g: RaceMachineState, cmd: RaceCommand) => boolean;

/** 细粒度谓词：与阶段窗取交集。缺省 = 无附加条件。 */
const EXTRA_RULES: Partial<Record<RaceCommandType, ExtraRule>> = {
  adopt: (g) => raceFlowSpec(g.mode).participatesInPlanning && !g.adopt,
  revise: (g) => raceFlowSpec(g.mode).participatesInPlanning && !!g.finalPlan,
  finalize: (g) => raceFlowSpec(g.mode).participatesInPlanning && !!g.finalPlan,
  rerunJudge: (g) => raceFlowSpec(g.mode).participatesInPlanning && !!g.adopt,
  revokeAdopt: (g) => raceFlowSpec(g.mode).participatesInPlanning && !!g.adopt && !g.finalPlan,
  acceptPreJudge: (g) => raceFlowSpec(g.mode).participatesInPlanning && !!g.preJudgeRecommendation && !g.adopt,
  dismissPreJudge: (g) => raceFlowSpec(g.mode).participatesInPlanning && !g.adopt,
  // 重赛只在裁判选策略前且模式包含规划阶段：已采纳或已出方案后不提供回退。
  restartPlanning: (g) => raceFlowSpec(g.mode).participatesInPlanning && !g.adopt && !g.finalPlan,
  // 剔除窗口：judging 仅限未采纳；铁规：剩余参赛选手 ≥ 2。
  eliminateRacer: (g, cmd) => {
    if (cmd.type !== 'eliminateRacer') return false;
    if (!raceFlowSpec(g.mode).participatesInPlanning) return false;
    if (g.stage === 'judging' && g.adopt) return false;
    if (!(RACER_ROLES as readonly string[]).includes(cmd.role)) return false;
    const racer = cmd.role as RacerRole;
    if (!g.roles[racer] || g.eliminated?.includes(racer)) return false;
    return RACER_ROLES.filter((r) => !!g.roles[r] && !g.eliminated?.includes(r)).length > 2;
  },
  retryRacer: (g, cmd) =>
    cmd.type === 'retryRacer' &&
    raceFlowSpec(g.mode).participatesInPlanning &&
    (RACER_ROLES as readonly string[]).includes(cmd.role),
  // 审计前编组调整仅在参与审计的模式且未进入 auditing 前开放；异步回退改动期间锁住。
  setAuditorRoster: (g) => raceFlowSpec(g.mode).participatesInAuditing && !g.revertingBuilder,
  // 单槽位审计重试：仅限参与审计的模式、auditing 阶段、已配置且未移除的审计槽位。
  retryAuditor: (g, cmd) => {
    if (cmd.type !== 'retryAuditor') return false;
    if (!raceFlowSpec(g.mode).participatesInAuditing) return false;
    if (!isAuditorRole(cmd.role)) return false;
    return Boolean(g.roles[cmd.role]) && !g.eliminatedAuditors?.includes(cmd.role);
  },
  // 方案 A（严禁删反对票）：仅允许移除当轮在 auditSlotFaults 有故障且无有效裁决的槽位，且至少保留 1 路活跃审计。
  eliminateAuditor: (g, cmd) => {
    if (cmd.type !== 'eliminateAuditor') return false;
    if (!raceFlowSpec(g.mode).participatesInAuditing) return false;
    if (!isAuditorRole(cmd.role)) return false;
    if (!g.roles[cmd.role] || g.eliminatedAuditors?.includes(cmd.role)) return false;
    if (!g.auditSlotFaults?.[cmd.role]) return false;
    if (g.pendingSubAudits?.[cmd.role]) return false;
    return activeAuditorRoles(g).length > 1;
  },
  // 仅放行当前模式实际参赛的角色；未参赛 / 已剔除的选手不接受调整；已移除的故障审计槽位不可再调。
  updateRole: (g, cmd) => {
    if (cmd.type !== 'updateRole') return false;
    if (g.revertingBuilder) return false;
    if (!isRoleParticipatingInMode(cmd.role, g.mode)) return false;
    if (cmd.role === 'judge') return true;
    if (cmd.role === 'preJudge') {
      if (g.preJudgeMode === 'off' || g.preJudgeMode === 'designate') return false;
      return Boolean(g.roles.preJudge || g.preJudgeMode === 'suggest' || g.preJudgeMode === 'auto');
    }
    if (!g.roles[cmd.role]) return false;
    if (isAuditorRole(cmd.role)) return !g.eliminatedAuditors?.includes(cmd.role);
    return !g.eliminated?.includes(cmd.role as RacerRole);
  },
  // 单角色停止：参赛资格同 updateRole（未参赛/已剔除者无回合可停）。
  stopRole: (g, cmd) => {
    if (cmd.type !== 'stopRole') return false;
    if (g.revertingBuilder) return false;
    if (!isRoleParticipatingInMode(cmd.role, g.mode)) return false;
    if (cmd.role === 'preJudge') return true;
    if (!g.roles[cmd.role]) return false;
    if (isAuditorRole(cmd.role)) return !g.eliminatedAuditors?.includes(cmd.role);
    return !g.eliminated?.includes(cmd.role as RacerRole);
  },
  // 按终局性质判：有审计结论且未通过、未交付；plan_only 不参与审计一律拒绝。
  overrideAudit: (g) => {
    if (!raceFlowSpec(g.mode).participatesInAuditing) return false;
    if (g.revertingBuilder) return false;
    if (!g.audit || g.audit.passed || g.delivered) return false;
    const outcome = raceOutcome(g);
    return outcome === undefined || outcome === 'undelivered';
  },
  // 预算耗尽未交付允许显式追加轮数重进 repairing；plan_only 不参与审修禁止重开。
  reopen: (g) => raceFlowSpec(g.mode).participatesInAuditing && raceOutcome(g) === 'undelivered',
  // 赛中允许在包含规划的模式的规划/反驳/未采纳裁判窗切换初审模式；已采纳后锁定。
  setPreJudgeMode: (g) => raceFlowSpec(g.mode).participatesInPlanning && (g.stage !== 'judging' || !g.adopt),
  // 异步回退前任 builder 改动期间阻塞普通 resume，只放行显式 forceTakeover 接管（P0-4）。
  resume: (g, cmd) => (cmd.type === 'resume' && cmd.forceTakeover === true) || !g.revertingBuilder,
};

/** 命令在当前状态下是否允许。纯函数：编排器 / RPC / UI 的唯一准入口径。 */
export function raceCommandAllowed(g: RaceMachineState, cmd: RaceCommand): RaceCommandVerdict {
  if (!COMMAND_STAGES[cmd.type].includes(g.stage)) return { ok: false, code: RACE_INVALID_STATE };
  const extra = EXTRA_RULES[cmd.type];
  if (extra && !extra(g, cmd)) return { ok: false, code: RACE_INVALID_STATE };
  return { ok: true };
}

/** 无参数命令里当前可用者（UI 据此决定按钮可用态；带角色参数的命令按角色单独问 {@link raceCommandAllowed}）。 */
export const RACE_PARAMLESS_COMMANDS = [
  'adopt',
  'revise',
  'finalize',
  'rerunJudge',
  'revokeAdopt',
  'acceptPreJudge',
  'dismissPreJudge',
  'restartPlanning',
  'setAuditorRoster',
  'overrideAudit',
  'reopen',
  'setPreJudgeMode',
  'resume',
  'cancel',
] as const satisfies readonly RaceCommandType[];

export function raceAvailableCommands(g: RaceMachineState): RaceCommandType[] {
  return RACE_PARAMLESS_COMMANDS.filter((type) => raceCommandAllowed(g, { type } as RaceCommand).ok);
}

/**
 * 终态盖章（单一派生）：outcome → { stage:'done', outcome, delivered }。
 * 编排器 `finish()` 与 races.json 载入期收敛（宿主已删 → aborted）共用，
 * 杜绝「某条收敛路径手写 outcome 而漏掉 delivered」让 raceOutcome 落进回落分支灰区。
 */
export function raceTerminalPatch(outcome: RaceOutcome): { stage: 'done'; outcome: RaceOutcome; delivered: boolean } {
  return { stage: 'done', outcome, delivered: outcome === 'delivered' || outcome === 'overridden' };
}
