/**
 * raceBattleReport — 赛马结果战报的跨端领域模型与纯构造函数（零平台依赖）。
 *
 * 架构纪律：
 *  - 只消费权威只读投影 `RaceViewModel`（遵守 R8），不反向依赖编排器或桌面/移动 store；
 *  - `preJudge` 存在性与流程参与度统一消费 `@shared/raceSpec` 与 `@shared/raceFlow` 单一真源（契约 693）；
 *  - 完整适配 4 档赛马模式与 4 种终局性质，终局徽标、特征标与 KPI 交付格均严守诚信红线
 *    （绝不在进行中/人工放行/未交付/中止时伪造「一次通过审计」或「修复闭环」）。
 */

import { engineRoleModelLabel } from './claudeModelLabels';
import { two } from './dates';
import { effortLabel, fmtCost, fmtDurationPadded, fmtTokens } from './format';
import {
  RACE_WORK_STAGES,
  RACER_ROLES,
  formatAuditIssueCount,
  formatRaceStatsCost,
  raceFlowSpec,
  resolveRaceStats,
  resolveRaceWorkflowMode,
  strategyTargetRacer,
  type RaceArtifacts,
  type RaceOutcome,
  type RaceRepairDecision,
  type RaceRole,
  type RaceWorkStage,
  type RaceWorkflowMode,
  type RacerRole,
} from './race';
import {
  activeAuditorRoles,
  BUILTIN_AUDIT_ROLE_PRESET_MAP,
  DEFAULT_BUILTIN_AUDIT_PRESET_ID,
  resolveAuditRoleLabels,
  type AuditorRole,
} from './raceAuditRoles';
import {
  parseProvenanceTable,
  parseRebuttalHighlights,
  parseTradeoffHighlights,
  sanitizePublicText,
  type HighlightKind,
  type ParsedProvenanceSummary,
  type ProvenanceSourceKind,
} from './raceBattleReportParsers';
import { preJudgeModeHasRole } from './raceSpec';
import type { RaceViewBodies, RaceViewModel } from './raceViewModel';
import { coerceEngineId, engineLabel, type EngineId } from './types';

export const CYBERSLOTS_REPO_LABEL = 'github.com/seeyaSisyphus/cyberslots';
export const CYBERSLOTS_REPO_URL = 'https://github.com/seeyaSisyphus/cyberslots';

export type BattleReportThemeId = 'editorial-light' | 'pure-studio' | 'onyx-gold';
export type BattleReportLayout = 'card' | 'poster';
export type BattleReportLang = 'zh' | 'en';
export type BattleReportCurrency = 'usd' | 'cny';

export interface BattleReportPrivacy {
  redactPaths: boolean;
  hideAuditDetails: boolean;
  hideCost: boolean;
}

export interface BattleReportOverrides {
  title?: string;
  hiddenHighlightIds?: readonly string[];
  customHighlights?: Readonly<Record<string, string>>;
}

export interface RaceBattleReportOptions {
  lang: BattleReportLang;
  currency: BattleReportCurrency;
  cnyRate: number;
  privacy: BattleReportPrivacy;
  overrides?: BattleReportOverrides;
  /** 可选正文覆盖（手机端按需拉取后透传；桌面缺省直接读 `race.bodies`）。 */
  bodies?: RaceViewBodies;
  /** 可选覆盖日期戳（显式传入优先，缺省取 `race.updatedAt || race.createdAt`）。 */
  nowMs?: number;
}

export type BattleVerdictTone = 'ok' | 'accent' | 'warn' | 'err' | 'neutral';

export interface BattleVerdictBadge {
  label: string;
  tone: BattleVerdictTone;
  icon: 'check' | 'warn' | 'fail' | 'trophy';
}

export interface BattleFeatureTag {
  label: string;
  tone: BattleVerdictTone;
}

export interface BattleRacerItem {
  role: RacerRole;
  letter: 'A' | 'B' | 'C';
  engine: EngineId;
  engineName: string;
  modelName: string;
  effort?: string;
  isPrimaryWinner: boolean;
  winnerTag?: string;
  eliminated: boolean;
  durationText?: string;
  tokensText?: string;
  costText?: string;
}

export interface BattleSupportRoleItem {
  roleKey: 'preJudge' | 'judge' | 'builder' | 'auditor';
  roleLabel: string;
  engine: EngineId;
  engineName: string;
  modelName: string;
  effort?: string;
  /** 非默认审计角色名（如「安全与权限」），用于多路审计或自定义人设展示。 */
  detail?: string;
}

export interface BattleHighlightView {
  id: string;
  kind: HighlightKind;
  tag: string;
  text: string;
  visible: boolean;
}

export interface BattleAuditVoteView {
  role: AuditorRole;
  label: string;
  engine: EngineId;
  modelName: string;
  status: 'pass' | 'fail' | 'fault';
  issueCountText?: string;
}

export interface BattleRepairStepView {
  label: string;
  sublabel?: string;
  tone: BattleVerdictTone;
}

export interface BattleAuditSection {
  ran: boolean;
  passed: boolean;
  overridden: boolean;
  repairRounds: number;
  maxRepairRounds: number;
  filesChangedCount?: number;
  votes: BattleAuditVoteView[];
  timeline: BattleRepairStepView[];
  topIssues: string[];
  totalCaughtIssues: number;
  totalCaughtIssuesTruncated: boolean;
  issuesHiddenByPrivacy: boolean;
}

export interface BattleStageLedgerRow {
  stage: RaceWorkStage;
  label: string;
  durationMs: number;
  durationText: string;
  sharePct: number;
  inputTokensText: string;
  outputTokensText: string;
  costText: string;
  settled: boolean;
}

export interface BattleTelemetrySummary {
  totalDurationText: string;
  totalTokensText: string;
  tokenBreakdownText: string;
  cacheHitPct?: number;
  totalCostText: string;
  secondaryCostText?: string;
  costPartial: boolean;
  costHidden: boolean;
  outcomeMetricValue: string;
  outcomeMetricSub: string;
  outcomeMetricIsProse: boolean;
  stages: BattleStageLedgerRow[];
}

export interface RaceBattleReportModel {
  raceId: string;
  lang: BattleReportLang;
  mode: RaceWorkflowMode;
  modeLabel: string;
  dateLabel: string;
  title: string;
  defaultTitle: string;
  hasSourcePlan: boolean;
  outcome?: RaceOutcome;
  verdict: BattleVerdictBadge;
  featureTag?: BattleFeatureTag;
  adoptSummary?: string;
  racers: BattleRacerItem[];
  supportRoles: BattleSupportRoleItem[];
  provenance?: ParsedProvenanceSummary;
  highlights: BattleHighlightView[];
  visibleHighlights: BattleHighlightView[];
  audit: BattleAuditSection;
  telemetry: BattleTelemetrySummary;
  finalPlanVersion: number;
}

function pluralEn(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

/** 战报内部本地化词典（独立于界面语言，支持用户一键切换中文 / English 出图）。 */
export interface BattleReportStrings {
  mode: Record<RaceWorkflowMode, string>;
  verdictDeliveredCode: string;
  verdictDeliveredPlan: string;
  verdictDeliveredAudit: string;
  verdictOverridden: string;
  verdictUndelivered: string;
  verdictAborted: string;
  verdictInProgress: string;
  racerPrefix: string;
  tagPrimaryFrame: string;
  tagAdopted: string;
  tagEliminated: string;
  rolePreJudge: string;
  roleJudge: string;
  roleBuilder: string;
  roleAuditor: string;
  adoptLabels: Record<string, string>;
  provenanceTitle: string;
  provenanceCount: (n: number) => string;
  provenanceMore: (n: number) => string;
  provenanceSource: Record<ProvenanceSourceKind, string>;
  highlightsTitle: string;
  highlightPreJudge: string;
  highlightTradeoff: string;
  highlightRebuttal: (actor: string, target?: string) => string;
  highlightAdopt: (actor: string, target?: string) => string;
  highlightAudit: string;
  auditSectionTitle: string;
  auditPass: string;
  auditFailPlain: string;
  auditFailCount: (n: string | number) => string;
  auditFault: string;
  auditPrivacyMasked: (n: string | number) => string;
  timelineBuild: (files?: number) => string;
  timelineAuditRound: (round: number) => string;
  timelineRepairRound: (round: number) => string;
  timelineCollapsedRounds: (count: number) => string;
  timelineDecision: Record<RaceRepairDecision | 'unverified' | 'running', string>;
  kpiDuration: string;
  kpiDurationSub: string;
  kpiTokens: string;
  kpiCost: string;
  kpiCostHidden: string;
  kpiCostUnpricedSub: string;
  kpiOutcome: string;
  outcomeDeliveredCode: (files: number | undefined, rounds: number) => [string, string];
  outcomeDeliveredPlan: (version: number, points?: number) => [string, string];
  outcomeOverridden: (files: number | undefined, rounds: number) => [string, string];
  outcomeUndelivered: (rounds: number, maxRounds: number) => [string, string];
  outcomeAborted: (files: number | undefined) => [string, string];
  outcomeInProgress: (version: number, rounds: number) => [string, string];
  stageLabel: (stage: RaceWorkStage, hasRacerC: boolean) => string;
  stageTableTitle: string;
  colStage: string;
  colTime: string;
  colInput: string;
  colOutput: string;
  colCost: string;
  footerTagline: string;
  featureCaughtFixed: (issues: string | number, rounds: number) => string;
  featureMultiAuditPass: (n: number) => string;
  featureCleanPass: string;
  featureBlended: (aLabel: string, aPct: number, bLabel: string, bPct: number) => string;
  featureLowCostPlan: (cost: string) => string;
  featureExhausted: string;
  defaultUntitled: string;
  cacheCompact: (pct: number) => string;
  planVersionSub: (v: number) => string;
}

export const BATTLE_REPORT_STRINGS: Readonly<Record<BattleReportLang, BattleReportStrings>> = {
  zh: {
    mode: {
      full: '全流程对抗赛马',
      plan_only: '方案双盲赛马',
      build_audit: '执行与独立审计',
      audit_repair: '代码审修战报',
    },
    verdictDeliveredCode: '审计通过 · 已交付',
    verdictDeliveredPlan: '方案已定稿',
    verdictDeliveredAudit: '审修通过 · 已交付',
    verdictOverridden: '人工放行交付',
    verdictUndelivered: '修复耗尽 · 未交付',
    verdictAborted: '赛中中止快照',
    verdictInProgress: '赛程进行中',
    racerPrefix: '选手',
    tagPrimaryFrame: '主框架',
    tagAdopted: '采纳',
    tagEliminated: '已剔除',
    rolePreJudge: '初审',
    roleJudge: '裁判',
    roleBuilder: '执行',
    roleAuditor: '审计',
    adoptLabels: {
      adoptA: '采纳选手 A 方案',
      adoptB: '采纳选手 B 方案',
      adoptC: '采纳选手 C 方案',
      preferA: '以选手 A 为主框架，融合其余优点',
      preferB: '以选手 B 为主框架，融合其余优点',
      preferC: '以选手 C 为主框架，融合其余优点',
      aOverB: '以选手 A 为主框架，融合其余优点',
      bOverA: '以选手 B 为主框架，融合其余优点',
      adoptSource: '保留原方案并微调澄清',
      preferSource: '以原方案为主框架，吸纳选手改进',
    },
    provenanceTitle: '方案血统占比',
    provenanceCount: (n) => `裁判溯源 · ${n} 个核心设计点`,
    provenanceMore: (n) => `另有 ${n} 个设计点见完整最终方案`,
    provenanceSource: {
      racerA: '选手 A',
      racerB: '选手 B',
      racerC: '选手 C',
      source: '原方案',
      consensus: '共识',
      judge: '裁判补充',
      user: '用户批注',
    },
    highlightsTitle: '对抗与决策看点',
    highlightPreJudge: 'AI 初审',
    highlightTradeoff: '裁判取舍',
    highlightRebuttal: (actor, target) => (target ? `${actor} 驳 ${target}` : `${actor} 反驳`),
    highlightAdopt: (actor, target) => (target ? `${actor} 吸纳 ${target}` : `${actor} 吸纳`),
    highlightAudit: '审计拦截',
    auditSectionTitle: '独立审计与修复闭环',
    auditPass: '通过',
    auditFailPlain: '未通过',
    auditFailCount: (n) => `${n} 项问题`,
    auditFault: '异常',
    auditPrivacyMasked: (n) => `已隐藏具体审计细节（共拦截 ${n} 项待修复问题）`,
    timelineBuild: (files) => (files && files > 0 ? `实施 (${files} 文件)` : '实施完成'),
    timelineAuditRound: (r) => (r === 0 ? '首轮审计' : `第 ${r + 1} 轮复审`),
    timelineRepairRound: (r) => `第 ${r} 轮修复`,
    timelineCollapsedRounds: (count) => `共 ${count} 轮修复`,
    timelineDecision: {
      accept_all: '全盘接受',
      accept_partial: '部分接受',
      reject_all: '拒绝意见',
      unverified: '未表态',
      running: '修复中',
    },
    kpiDuration: '纯 AI 用时',
    kpiDurationSub: '不含人工等待',
    kpiTokens: '总 Token',
    kpiCost: '估算总费用',
    kpiCostHidden: '已隐藏',
    kpiCostUnpricedSub: '暂无费率数据',
    kpiOutcome: '交付状态',
    outcomeDeliveredCode: (files, rounds) => [
      files && files > 0 ? `${files} 文件` : rounds > 0 ? `${rounds} 轮修复` : '零修复',
      rounds > 0 ? `修复 ${rounds} 轮通过` : '一次通过审计',
    ],
    outcomeDeliveredPlan: (v, points) => [
      v > 0 ? `方案 v${v}` : '规划完成',
      points && points > 0 ? `${points} 个溯源设计点` : '只读定稿未改代码',
    ],
    outcomeOverridden: (files, rounds) => [
      files && files > 0 ? `${files} 文件` : '人工放行',
      rounds > 0 ? `修复 ${rounds} 轮 · 审计未过` : '审计未过 · 人工放行',
    ],
    outcomeUndelivered: (rounds, maxRounds) => [
      `${rounds}/${maxRounds} 轮`,
      '审计未通过 · 未交付',
    ],
    outcomeAborted: (files) => [
      '已中止',
      files && files > 0 ? `保留 ${files} 个改动文件` : '赛程未完成',
    ],
    outcomeInProgress: (v, rounds) => [
      rounds > 0 ? `第 ${rounds} 轮修复` : v > 0 ? `方案 v${v}` : '进行中',
      '赛程尚未收官',
    ],
    stageLabel: (stage, hasRacerC) => {
      switch (stage) {
        case 'planning':
          return hasRacerC ? '三规划' : '双规划';
        case 'rebuttal':
          return '交叉反驳';
        case 'judging':
          return '裁判融合';
        case 'building':
          return '执行实施';
        case 'auditing':
          return '独立审计';
        case 'repairing':
          return '修复回环';
      }
    },
    stageTableTitle: '分阶段用时与成本账单',
    colStage: '阶段',
    colTime: 'AI 用时',
    colInput: '上行',
    colOutput: '下行',
    colCost: '估算费用',
    footerTagline: '多模型对抗赛马工作台',
    featureCaughtFixed: (issues, rounds) => `拦截 ${issues} 坑 · ${rounds} 轮闭环`,
    featureMultiAuditPass: (n) => `${n} 路联审 · ${n}/${n} 通过`,
    featureCleanPass: '一发过审 · 零修复',
    featureBlended: (a, ap, b, bp) => `深度融合 · ${a} ${ap}% / ${b} ${bp}%`,
    featureLowCostPlan: (cost) => `轻量双盲 · ${cost}`,
    featureExhausted: '修复耗尽 · 真实复盘',
    defaultUntitled: '多模型对抗赛马任务',
    cacheCompact: (pct) => `缓${pct}%`,
    planVersionSub: (v) => `v${v}`,
  },
  en: {
    mode: {
      full: 'Adversarial Multi-Agent Race',
      plan_only: 'Blind Plan Race',
      build_audit: 'Build & Independent Audit',
      audit_repair: 'Code Audit & Repair',
    },
    verdictDeliveredCode: 'Audit Passed · Delivered',
    verdictDeliveredPlan: 'Plan Finalized',
    verdictDeliveredAudit: 'Audit Cleared · Delivered',
    verdictOverridden: 'Delivered (Override)',
    verdictUndelivered: 'Repair Limit Reached',
    verdictAborted: 'Aborted Snapshot',
    verdictInProgress: 'Race In Progress',
    racerPrefix: 'Racer',
    tagPrimaryFrame: 'Primary',
    tagAdopted: 'Adopted',
    tagEliminated: 'Eliminated',
    rolePreJudge: 'Pre-Judge',
    roleJudge: 'Judge',
    roleBuilder: 'Builder',
    roleAuditor: 'Audit',
    adoptLabels: {
      adoptA: "Adopted Racer A's plan",
      adoptB: "Adopted Racer B's plan",
      adoptC: "Adopted Racer C's plan",
      preferA: 'Racer A primary, blended with peers',
      preferB: 'Racer B primary, blended with peers',
      preferC: 'Racer C primary, blended with peers',
      aOverB: 'Racer A primary, blended with peers',
      bOverA: 'Racer B primary, blended with peers',
      adoptSource: 'Kept Source Plan with verified fixes',
      preferSource: 'Source Plan primary, blended with critiques',
    },
    provenanceTitle: 'Design Provenance',
    provenanceCount: (n) => `Judge attribution · ${pluralEn(n, 'design point')}`,
    provenanceMore: (n) => `+${n} more in full final plan`,
    provenanceSource: {
      racerA: 'Racer A',
      racerB: 'Racer B',
      racerC: 'Racer C',
      source: 'Source Plan',
      consensus: 'Consensus',
      judge: 'Judge Added',
      user: 'User Edit',
    },
    highlightsTitle: 'Key Critiques & Decisions',
    highlightPreJudge: 'Pre-Judge',
    highlightTradeoff: 'Trade-off',
    highlightRebuttal: (actor, target) => (target ? `${actor} vs ${target}` : `${actor} Critique`),
    highlightAdopt: (actor, target) => (target ? `${actor} + ${target}` : `${actor} Adopt`),
    highlightAudit: 'Audit Catch',
    auditSectionTitle: 'Independent Audit & Repair Loop',
    auditPass: 'PASS',
    auditFailPlain: 'FAIL',
    auditFailCount: (n) => (typeof n === 'number' ? pluralEn(n, 'issue') : `${n} issues`),
    auditFault: 'Fault',
    auditPrivacyMasked: (n) => `Audit details redacted (${n} blocking caught)`,
    timelineBuild: (files) => (files && files > 0 ? `Build (${pluralEn(files, 'file')})` : 'Build Done'),
    timelineAuditRound: (r) => (r === 0 ? 'Audit #1' : `Re-audit #${r + 1}`),
    timelineRepairRound: (r) => `Repair #${r}`,
    timelineCollapsedRounds: (count) => `${pluralEn(count, 'repair round')}`,
    timelineDecision: {
      accept_all: 'Accepted all',
      accept_partial: 'Partial fix',
      reject_all: 'Rejected',
      unverified: 'No verdict',
      running: 'Repairing',
    },
    kpiDuration: 'Pure AI Time',
    kpiDurationSub: 'Excl. human wait',
    kpiTokens: 'Total Tokens',
    kpiCost: 'Est. Cost',
    kpiCostHidden: 'Hidden',
    kpiCostUnpricedSub: 'Unpriced models',
    kpiOutcome: 'Delivery',
    outcomeDeliveredCode: (files, rounds) => [
      files && files > 0 ? pluralEn(files, 'file') : rounds > 0 ? pluralEn(rounds, 'repair') : '0 repairs',
      rounds > 0 ? `Passed after ${pluralEn(rounds, 'round')}` : 'Clean first-pass audit',
    ],
    outcomeDeliveredPlan: (v, points) => [
      v > 0 ? `Plan v${v}` : 'Planned',
      points && points > 0 ? `${pluralEn(points, 'traced point')}` : 'Read-only finalized',
    ],
    outcomeOverridden: (files, rounds) => [
      files && files > 0 ? pluralEn(files, 'file') : 'Override',
      rounds > 0 ? `Audit failed (${rounds}R)` : 'Manual override',
    ],
    outcomeUndelivered: (rounds, maxRounds) => [
      `${rounds}/${maxRounds} R`,
      'Audit failed · undelivered',
    ],
    outcomeAborted: (files) => [
      'Aborted',
      files && files > 0 ? `${pluralEn(files, 'file')} kept` : 'Stopped mid-race',
    ],
    outcomeInProgress: (v, rounds) => [
      rounds > 0 ? `Repair #${rounds}` : v > 0 ? `Plan v${v}` : 'Running',
      'Snapshot in progress',
    ],
    stageLabel: (stage, hasRacerC) => {
      switch (stage) {
        case 'planning':
          return hasRacerC ? 'Triple Plan' : 'Dual Plan';
        case 'rebuttal':
          return 'Cross-Critique';
        case 'judging':
          return 'Judge Fusion';
        case 'building':
          return 'Build';
        case 'auditing':
          return 'Audit';
        case 'repairing':
          return 'Repair Loop';
      }
    },
    stageTableTitle: 'Stage-by-Stage Telemetry & Cost',
    colStage: 'Stage',
    colTime: 'AI Time',
    colInput: 'Input',
    colOutput: 'Output',
    colCost: 'Est. Cost',
    footerTagline: 'Multi-Agent Adversarial Race Workbench',
    featureCaughtFixed: (issues, rounds) => `Caught ${issues} · Fixed in ${rounds}R`,
    featureMultiAuditPass: (n) => `${n}-Way Audit · ${n}/${n} PASS`,
    featureCleanPass: 'Clean Pass · Zero Repair',
    featureBlended: (a, ap, b, bp) => `Blended · ${a} ${ap}% / ${b} ${bp}%`,
    featureLowCostPlan: (cost) => `Low-Cost Plan · ${cost}`,
    featureExhausted: 'Unfiltered Postmortem',
    defaultUntitled: 'Adversarial Multi-Agent Race',
    cacheCompact: (pct) => `${pct}% hit`,
    planVersionSub: (v) => `v${v}`,
  },
};

/** 本场赛马是否具备可导出的战报内容（完赛全模式，或已进入定稿/产出最终方案/审计）。 */
export function canExportRaceBattleReport(
  race: Pick<RaceViewModel<string>, 'stage' | 'hasFinalPlan' | 'audit'> | undefined,
): boolean {
  if (!race) return false;
  return race.stage === 'done' || Boolean(race.hasFinalPlan) || Boolean(race.audit);
}

function formatDateLabel(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

function racerLetter(role: RacerRole): 'A' | 'B' | 'C' {
  return role === 'racerA' ? 'A' : role === 'racerB' ? 'B' : 'C';
}

function resolveModelDisplay(
  race: RaceViewModel<string>,
  role: RaceRole,
  fallbackDefault: string,
  lang: BattleReportLang,
): string {
  const cfg = race.roles[role];
  const rv = race.roleViews[role];
  if (rv?.displayModelLabel?.trim() && rv.displayModelLabel.trim() !== cfg?.modelId?.trim()) {
    return rv.displayModelLabel.trim();
  }
  if (!cfg) return rv?.displayModelLabel?.trim() || fallbackDefault;
  const resolved = engineRoleModelLabel(cfg.engine, cfg.modelId, race.modelLabels, lang);
  return resolved?.trim() || rv?.displayModelLabel?.trim() || cfg.modelId?.trim() || fallbackDefault;
}

function resolveRoleTotalDurationMs(race: RaceViewModel<string>, role: RaceRole): number {
  let sum = 0;
  for (const stage of RACE_WORK_STAGES) {
    const ms = race.stats?.[stage]?.roleDurations?.[role];
    if (typeof ms === 'number' && ms > 0) sum += ms;
  }
  if (sum === 0) {
    const fallback = race.roleViews[role]?.stageRoleDurationMs;
    if (typeof fallback === 'number' && fallback > 0) return fallback;
  }
  return sum;
}

function resolveEffectiveOutcome(race: RaceViewModel<string>, mode: RaceWorkflowMode): RaceOutcome | undefined {
  if (race.stage !== 'done') return undefined;
  if (race.outcomeKind) return race.outcomeKind;
  if (race.delivered) {
    const legacyOverride =
      Boolean(race.auditOverridden) || (mode !== 'plan_only' && race.audit != null && !race.audit.passed);
    return legacyOverride ? 'overridden' : 'delivered';
  }
  return 'aborted';
}

function resolveVerdict(
  race: RaceViewModel<string>,
  mode: RaceWorkflowMode,
  outcome: RaceOutcome | undefined,
  S: BattleReportStrings,
): BattleVerdictBadge {
  if (race.stage !== 'done') {
    return { label: S.verdictInProgress, tone: 'accent', icon: 'trophy' };
  }
  if (outcome === 'overridden') {
    return { label: S.verdictOverridden, tone: 'warn', icon: 'warn' };
  }
  if (outcome === 'delivered') {
    if (mode === 'plan_only') {
      const ver = race.finalPlanVersion > 0 ? ` ${S.planVersionSub(race.finalPlanVersion)}` : '';
      return { label: `${S.verdictDeliveredPlan}${ver}`, tone: 'ok', icon: 'check' };
    }
    if (mode === 'audit_repair') {
      return { label: S.verdictDeliveredAudit, tone: 'ok', icon: 'check' };
    }
    return { label: S.verdictDeliveredCode, tone: 'ok', icon: 'check' };
  }
  if (outcome === 'undelivered') {
    return { label: S.verdictUndelivered, tone: 'err', icon: 'fail' };
  }
  return { label: S.verdictAborted, tone: 'neutral', icon: 'warn' };
}

function formatFailSublabel(
  audit: { issues: string[]; issuesTruncated?: boolean } | undefined,
  S: BattleReportStrings,
): string {
  if (!audit || audit.issues.length === 0) return S.auditFailPlain;
  return S.auditFailCount(formatAuditIssueCount(audit));
}

function resolveAuditorVoteLabel(
  race: RaceViewModel<string>,
  role: AuditorRole,
  roleLabels: Record<AuditorRole, string>,
  sub: { presetId?: string; label?: string } | undefined,
  lang: BattleReportLang,
  fallback: string,
): string {
  const binding = race.auditRoleBindings?.[role];
  if (binding) {
    return roleLabels[role] || fallback;
  }
  if (sub?.presetId && BUILTIN_AUDIT_ROLE_PRESET_MAP.has(sub.presetId)) {
    return BUILTIN_AUDIT_ROLE_PRESET_MAP.get(sub.presetId)!.name[lang];
  }
  return sub?.label?.trim() || roleLabels[role] || fallback;
}

function buildAuditSection(
  race: RaceViewModel<string>,
  mode: RaceWorkflowMode,
  outcome: RaceOutcome | undefined,
  S: BattleReportStrings,
  lang: BattleReportLang,
  privacy: BattleReportPrivacy,
): BattleAuditSection {
  const auditors = activeAuditorRoles({
    roles: race.roles,
    eliminatedAuditors: race.eliminatedAuditors,
  });
  const roleLabels = resolveAuditRoleLabels(auditors, race.auditRoleBindings, lang);
  const filesChangedCount = race.roleViews.builder?.builderChangeSummary?.fileCount;
  const subAudits = race.audit?.subAudits;

  const votes: BattleAuditVoteView[] = auditors.flatMap<BattleAuditVoteView>((role) => {
    const cfg = race.roles[role] ?? race.roles.auditor;
    if (!cfg) return [];
    const engine = coerceEngineId(cfg.engine);
    const modelName = resolveModelDisplay(race, role, engineLabel(engine), lang);
    const sub = subAudits?.find((s) => s.role === role);
    const label = resolveAuditorVoteLabel(race, role, roleLabels, sub, lang, S.roleAuditor);
    if (sub?.fault) {
      return [{ role, label, engine, modelName, status: 'fault' }];
    }
    if (sub) {
      return [
        {
          role,
          label,
          engine,
          modelName,
          status: sub.passed ? 'pass' : 'fail',
          issueCountText: sub.passed || sub.issues.length === 0 ? undefined : String(formatAuditIssueCount(sub)),
        },
      ];
    }
    const singlePassed = race.audit?.passed ?? false;
    return [
      {
        role,
        label,
        engine,
        modelName,
        status: singlePassed ? 'pass' : 'fail',
        issueCountText:
          !singlePassed && race.audit && race.audit.issues.length > 0
            ? String(formatAuditIssueCount(race.audit))
            : undefined,
      },
    ];
  });

  const history = race.repairHistory ?? [];
  const rawTimeline: BattleRepairStepView[] = [];
  if (mode !== 'audit_repair' && mode !== 'plan_only') {
    rawTimeline.push({
      label: S.timelineBuild(filesChangedCount),
      tone: 'neutral',
    });
  }

  let totalCaughtIssues = 0;
  let totalCaughtIssuesTruncated = false;
  const rawCaughtIssues: string[] = [];

  history.forEach((round, idx) => {
    const isFirst = idx === 0;
    const isLast = idx === history.length - 1;
    if (isFirst) {
      totalCaughtIssues = round.trigger.issues.length;
      totalCaughtIssuesTruncated = Boolean(round.trigger.issuesTruncated);
      rawCaughtIssues.push(...round.trigger.issues);
    }
    rawTimeline.push({
      label: S.timelineAuditRound(round.round - 1),
      sublabel: formatFailSublabel(round.trigger, S),
      tone: 'err',
    });
    const decKey: RaceRepairDecision | 'unverified' | 'running' =
      round.decision ?? (round.endedAt === undefined ? 'running' : 'unverified');
    rawTimeline.push({
      label: S.timelineRepairRound(round.round),
      sublabel: S.timelineDecision[decKey],
      tone: round.decision === 'reject_all' ? 'warn' : 'accent',
    });
    if (round.outcome && isLast) {
      rawTimeline.push({
        label: S.timelineAuditRound(round.round),
        sublabel: round.outcome.passed ? S.auditPass : formatFailSublabel(round.outcome, S),
        tone: round.outcome.passed ? 'ok' : 'err',
      });
    }
  });

  if (history.length === 0 && race.audit) {
    if (!race.audit.passed) {
      totalCaughtIssues = race.audit.issues.length;
      totalCaughtIssuesTruncated = Boolean(race.audit.issuesTruncated);
      rawCaughtIssues.push(...race.audit.issues);
    }
    rawTimeline.push({
      label: S.timelineAuditRound(0),
      sublabel: race.audit.passed ? S.auditPass : formatFailSublabel(race.audit, S),
      tone: race.audit.passed ? 'ok' : 'err',
    });
  }

  // 多轮修复（>5 步）折叠中间轮次，确保「起点 + 首轮 FAIL + 最终裁决」永不被裁掉！
  let timeline = rawTimeline;
  if (rawTimeline.length > 5 && history.length >= 2) {
    const first = history[0]!;
    const last = history[history.length - 1]!;
    const compact: BattleRepairStepView[] = [];
    if (mode !== 'audit_repair' && mode !== 'plan_only') {
      compact.push({ label: S.timelineBuild(filesChangedCount), tone: 'neutral' });
    }
    compact.push({
      label: S.timelineAuditRound(0),
      sublabel: formatFailSublabel(first.trigger, S),
      tone: 'err',
    });
    const lastDecKey: RaceRepairDecision | 'unverified' | 'running' =
      last.decision ?? (last.endedAt === undefined ? 'running' : 'unverified');
    compact.push({
      label: S.timelineCollapsedRounds(history.length),
      sublabel: S.timelineDecision[lastDecKey],
      tone: last.decision === 'reject_all' ? 'warn' : 'accent',
    });
    if (last.outcome) {
      compact.push({
        label: S.timelineAuditRound(last.round),
        sublabel: last.outcome.passed ? S.auditPass : formatFailSublabel(last.outcome, S),
        tone: last.outcome.passed ? 'ok' : 'err',
      });
    }
    timeline = compact;
  }

  const sanitizedIssues = rawCaughtIssues
    .map((issue) => sanitizePublicText(issue, { redactPaths: privacy.redactPaths, maxChars: 96 }))
    .filter(Boolean);
  const topIssues = privacy.hideAuditDetails ? [] : sanitizedIssues.slice(0, 3);
  const ran = Boolean(race.audit || history.length > 0);

  return {
    ran,
    passed: Boolean(race.audit?.passed),
    overridden: outcome === 'overridden',
    repairRounds: race.repairRound,
    maxRepairRounds: race.maxRepairRounds,
    filesChangedCount,
    votes: ran ? votes : [],
    timeline,
    topIssues,
    totalCaughtIssues,
    totalCaughtIssuesTruncated,
    issuesHiddenByPrivacy: Boolean(privacy.hideAuditDetails && totalCaughtIssues > 0),
  };
}

function buildFeatureTag(
  stage: RaceViewModel<string>['stage'],
  mode: RaceWorkflowMode,
  outcome: RaceOutcome | undefined,
  audit: BattleAuditSection,
  provenance: ParsedProvenanceSummary | undefined,
  totalCostUsd: number | undefined,
  costText: string,
  privacy: BattleReportPrivacy,
  S: BattleReportStrings,
): BattleFeatureTag | undefined {
  // 进行中、中止与人工放行（verdict 已表达）不堆叠误导性或重复标签
  if (stage !== 'done' || outcome === 'aborted' || outcome === 'overridden') return undefined;
  if (outcome === 'undelivered') return { label: S.featureExhausted, tone: 'err' };

  if (audit.ran && audit.passed && audit.repairRounds > 0 && audit.totalCaughtIssues > 0) {
    const caught = audit.totalCaughtIssuesTruncated
      ? `${audit.totalCaughtIssues}+`
      : audit.totalCaughtIssues;
    return {
      label: S.featureCaughtFixed(caught, audit.repairRounds),
      tone: 'ok',
    };
  }
  if (audit.ran && audit.passed && audit.votes.length >= 2 && audit.votes.every((v) => v.status === 'pass')) {
    return { label: S.featureMultiAuditPass(audit.votes.length), tone: 'ok' };
  }
  if (provenance && provenance.segments.length >= 2) {
    const [first, second] = provenance.segments;
    if (first && second && first.pct <= 65 && second.pct >= 20) {
      return {
        label: S.featureBlended(
          S.provenanceSource[first.source],
          first.pct,
          S.provenanceSource[second.source],
          second.pct,
        ),
        tone: 'accent',
      };
    }
  }
  if (mode === 'plan_only' && !privacy.hideCost && totalCostUsd !== undefined && totalCostUsd > 0 && totalCostUsd <= 0.35) {
    return { label: S.featureLowCostPlan(costText), tone: 'accent' };
  }
  if (audit.ran && audit.passed && audit.repairRounds === 0) {
    return { label: S.featureCleanPass, tone: 'ok' };
  }
  return undefined;
}

function resolveOutcomeMetric(
  stage: RaceViewModel<string>['stage'],
  mode: RaceWorkflowMode,
  outcome: RaceOutcome | undefined,
  audit: BattleAuditSection,
  finalPlanVersion: number,
  provenancePoints: number | undefined,
  S: BattleReportStrings,
): [string, string] {
  if (stage !== 'done') {
    return S.outcomeInProgress(finalPlanVersion, audit.repairRounds);
  }
  if (outcome === 'overridden') {
    return S.outcomeOverridden(audit.filesChangedCount, audit.repairRounds);
  }
  if (outcome === 'undelivered') {
    return S.outcomeUndelivered(audit.repairRounds, audit.maxRepairRounds);
  }
  if (outcome === 'aborted') {
    return S.outcomeAborted(audit.filesChangedCount);
  }
  if (mode === 'plan_only') {
    return S.outcomeDeliveredPlan(finalPlanVersion, provenancePoints);
  }
  return S.outcomeDeliveredCode(audit.filesChangedCount, audit.repairRounds);
}

/** 构造战报跨端权威视图模型（纯函数，无副作用）。 */
export function buildRaceBattleReportModel(
  race: RaceViewModel<string>,
  options: RaceBattleReportOptions,
): RaceBattleReportModel {
  const { lang, currency, cnyRate, privacy, overrides } = options;
  const S = BATTLE_REPORT_STRINGS[lang];
  const mode = resolveRaceWorkflowMode(race.mode);
  const flowSpec = raceFlowSpec(mode);
  const outcome = resolveEffectiveOutcome(race, mode);
  const bodies: RaceViewBodies | undefined = options.bodies ?? race.bodies;
  const hasRacerC = Boolean(race.roles.racerC);

  const defaultTitle =
    sanitizePublicText(race.prompt, { redactPaths: privacy.redactPaths, maxChars: 72 }) || S.defaultUntitled;
  const rawOverrideTitle = overrides?.title?.trim();
  const title = rawOverrideTitle
    ? sanitizePublicText(rawOverrideTitle, { redactPaths: privacy.redactPaths, maxChars: 80 }) || defaultTitle
    : defaultTitle;

  const primaryTarget = strategyTargetRacer(race.adoptStrategy);
  const isStrictAdopt = Boolean(race.adoptStrategy?.startsWith('adopt'));

  const racers: BattleRacerItem[] = [];
  const activeRacers: RacerRole[] = [];
  if (flowSpec.participatesInPlanning) {
    for (const role of RACER_ROLES) {
      const cfg = race.roles[role];
      if (!cfg) continue;
      const eliminated = race.eliminated.includes(role);
      if (!eliminated) activeRacers.push(role);
      const engine = coerceEngineId(cfg.engine);
      const rv = race.roleViews[role];
      const durMs = resolveRoleTotalDurationMs(race, role);
      const totalTok = (rv?.inputTokens ?? 0) + (rv?.outputTokens ?? 0);
      const isPrimaryWinner = !eliminated && primaryTarget === role;
      const costStr =
        !privacy.hideCost && rv?.costUsd && rv.costUsd > 0
          ? formatRaceStatsCost(rv.costUsd, rv.costPartial, currency, cnyRate)
          : undefined;

      racers.push({
        role,
        letter: racerLetter(role),
        engine,
        engineName: engineLabel(engine),
        modelName: resolveModelDisplay(race, role, engineLabel(engine), lang),
        effort: cfg.effort ? effortLabel(cfg.effort) : undefined,
        isPrimaryWinner,
        winnerTag: eliminated
          ? S.tagEliminated
          : isPrimaryWinner
            ? isStrictAdopt
              ? S.tagAdopted
              : S.tagPrimaryFrame
            : undefined,
        eliminated,
        durationText: durMs > 0 ? fmtDurationPadded(durMs) : undefined,
        tokensText: totalTok > 0 ? fmtTokens(totalTok) : undefined,
        costText: costStr && costStr !== '—' ? costStr : undefined,
      });
    }
  }

  const supportRoles: BattleSupportRoleItem[] = [];
  if (flowSpec.participatesInPlanning && preJudgeModeHasRole(race.preJudgeMode)) {
    const pjCfg = race.roles.preJudge ?? race.roles.judge;
    if (pjCfg) {
      const eng = coerceEngineId(pjCfg.engine);
      const sourceRole: RaceRole = race.roles.preJudge ? 'preJudge' : 'judge';
      supportRoles.push({
        roleKey: 'preJudge',
        roleLabel: S.rolePreJudge,
        engine: eng,
        engineName: engineLabel(eng),
        modelName: resolveModelDisplay(race, sourceRole, engineLabel(eng), lang),
        effort: pjCfg.effort ? effortLabel(pjCfg.effort) : undefined,
      });
    }
  }
  if (flowSpec.participatesInPlanning && race.roles.judge) {
    const eng = coerceEngineId(race.roles.judge.engine);
    supportRoles.push({
      roleKey: 'judge',
      roleLabel: S.roleJudge,
      engine: eng,
      engineName: engineLabel(eng),
      modelName: resolveModelDisplay(race, 'judge', engineLabel(eng), lang),
      effort: race.roles.judge.effort ? effortLabel(race.roles.judge.effort) : undefined,
    });
  }
  // `audit_repair` 首轮审计即通过（从未启动过 builder）时跳过未上场执行者
  const builderRanOrExpected =
    flowSpec.participatesInBuilding &&
    Boolean(race.roles.builder) &&
    (mode !== 'audit_repair' || race.repairRound > 0 || Boolean(race.sessions.builder));
  if (builderRanOrExpected && race.roles.builder) {
    const eng = coerceEngineId(race.roles.builder.engine);
    supportRoles.push({
      roleKey: 'builder',
      roleLabel: S.roleBuilder,
      engine: eng,
      engineName: engineLabel(eng),
      modelName: resolveModelDisplay(race, 'builder', engineLabel(eng), lang),
      effort: race.roles.builder.effort ? effortLabel(race.roles.builder.effort) : undefined,
    });
  }

  const auditors = activeAuditorRoles({
    roles: race.roles,
    eliminatedAuditors: race.eliminatedAuditors,
  });
  if (flowSpec.participatesInAuditing && auditors.length > 0) {
    const labels = resolveAuditRoleLabels(auditors, race.auditRoleBindings, lang);
    for (const audRole of auditors) {
      const audCfg = race.roles[audRole];
      if (!audCfg) continue;
      const eng = coerceEngineId(audCfg.engine);
      const binding = race.auditRoleBindings?.[audRole];
      const isDefaultGeneral =
        auditors.length === 1 &&
        (!binding || binding.presetId === DEFAULT_BUILTIN_AUDIT_PRESET_ID);
      supportRoles.push({
        roleKey: 'auditor',
        roleLabel: S.roleAuditor,
        engine: eng,
        engineName: engineLabel(eng),
        modelName: resolveModelDisplay(race, audRole, engineLabel(eng), lang),
        effort: audCfg.effort ? effortLabel(audCfg.effort) : undefined,
        detail: isDefaultGeneral ? undefined : labels[audRole],
      });
    }
  }

  const provenance = parseProvenanceTable(bodies?.finalPlan, { redactPaths: privacy.redactPaths });
  const audit = buildAuditSection(race, mode, outcome, S, lang, privacy);

  // 汇总高光看点：AI 初审摘要 → 交叉反驳/吸纳 → 裁判取舍 → 首轮审计抓坑
  const rawHighlights: Array<{ id: string; kind: HighlightKind; tag: string; text: string }> = [];
  if (race.preJudgeRecommendation?.summary?.trim()) {
    const clean = sanitizePublicText(race.preJudgeRecommendation.summary, {
      redactPaths: privacy.redactPaths,
      maxChars: 110,
    });
    if (clean) {
      rawHighlights.push({
        id: 'preJudge:summary',
        kind: 'preJudge',
        tag: S.highlightPreJudge,
        text: clean,
      });
    }
  }

  const rebuttalItems = parseRebuttalHighlights(bodies?.artifacts as RaceArtifacts | undefined, activeRacers, {
    redactPaths: privacy.redactPaths,
    maxRebuttals: 4,
    maxAdopts: 2,
  });
  for (const item of rebuttalItems) {
    const actorL = item.actor ? racerLetter(item.actor) : '';
    const targetL = item.target ? racerLetter(item.target) : undefined;
    rawHighlights.push({
      id: item.id,
      kind: item.kind,
      tag:
        item.kind === 'rebuttal'
          ? S.highlightRebuttal(actorL, targetL)
          : S.highlightAdopt(actorL, targetL),
      text: item.text,
    });
  }

  const tradeoffItems = parseTradeoffHighlights(bodies?.finalPlan, {
    redactPaths: privacy.redactPaths,
    maxItems: 2,
  });
  for (const item of tradeoffItems) {
    rawHighlights.push({
      id: item.id,
      kind: item.kind,
      tag: S.highlightTradeoff,
      text: item.text,
    });
  }

  if (!privacy.hideAuditDetails && audit.topIssues.length > 0) {
    audit.topIssues.slice(0, 2).forEach((issue, idx) => {
      rawHighlights.push({
        id: `audit:issue:${idx}`,
        kind: 'audit',
        tag: S.highlightAudit,
        text: issue,
      });
    });
  }

  const hiddenSet = new Set(overrides?.hiddenHighlightIds ?? []);
  const customMap = overrides?.customHighlights ?? {};
  const highlights: BattleHighlightView[] = rawHighlights.map((h) => {
    const custom = customMap[h.id]?.trim();
    return {
      ...h,
      text: custom
        ? sanitizePublicText(custom, { redactPaths: privacy.redactPaths, maxChars: 120 }) || h.text
        : h.text,
      visible: !hiddenSet.has(h.id),
    };
  });
  const visibleHighlights = highlights.filter((h) => h.visible);

  // 统计账单（复用 @shared/race.resolveRaceStats，进行中赛马同步计入 stageClock.elapsedMs）
  const liveElapsedMs = race.stage !== 'done' ? Math.max(0, race.stageClock.elapsedMs) : 0;
  const resolvedStats = resolveRaceStats(race, liveElapsedMs);
  const totalDurMs = resolvedStats?.total.durationMs ?? 0;
  const totalIn = resolvedStats?.total.inputTokens ?? 0;
  const totalOut = resolvedStats?.total.outputTokens ?? 0;
  const totalCached = resolvedStats?.total.cachedTokens ?? 0;
  const totalTok = totalIn + totalOut;
  const cacheHitPct =
    totalIn > 0 && totalCached > 0 ? Math.min(99, Math.round((totalCached / totalIn) * 100)) : undefined;

  const costUsd = resolvedStats?.total.costUsd;
  const costPartial = Boolean(resolvedStats?.costPartial);
  const primaryCostText = privacy.hideCost
    ? S.kpiCostHidden
    : formatRaceStatsCost(costUsd, costPartial, currency, cnyRate);
  const altCurrency: BattleReportCurrency = currency === 'cny' ? 'usd' : 'cny';
  const rawAltCost =
    !privacy.hideCost && costUsd !== undefined && costUsd > 0
      ? fmtCost(costUsd, altCurrency, cnyRate)
      : undefined;
  const secondaryCostText = rawAltCost
    ? rawAltCost.startsWith('<')
      ? `≈ ${rawAltCost}`
      : `≈ ${costPartial ? '≥' : ''}${rawAltCost}`
    : !privacy.hideCost
      ? S.kpiCostUnpricedSub
      : undefined;

  const stages: BattleStageLedgerRow[] = (resolvedStats?.rows ?? []).map((row) => ({
    stage: row.stage,
    label: S.stageLabel(row.stage, hasRacerC),
    durationMs: row.durationMs,
    durationText: fmtDurationPadded(row.durationMs),
    sharePct:
      row.durationMs > 0 && totalDurMs > 0
        ? Math.max(4, Math.round((row.durationMs / totalDurMs) * 100))
        : 0,
    inputTokensText: row.settled ? fmtTokens(row.stats.inputTokens) : '—',
    outputTokensText: row.settled ? fmtTokens(row.stats.outputTokens) : '—',
    costText: privacy.hideCost
      ? '—'
      : row.settled
        ? formatRaceStatsCost(row.stats.costUsd, row.stats.costPartial, currency, cnyRate)
        : '—',
    settled: row.settled,
  }));

  const [outcomeMetricValue, outcomeMetricSub] = resolveOutcomeMetric(
    race.stage,
    mode,
    outcome,
    audit,
    race.finalPlanVersion,
    provenance?.totalPoints,
    S,
  );

  // 紧凑 Token 明细：确保 ↑上行、↓下行 与 缓存命中率 在 4 格 KPI 卡片内永不截断
  const tokenBreakdownText =
    totalTok > 0
      ? `↑${fmtTokens(totalIn)} · ↓${fmtTokens(totalOut)}${cacheHitPct ? ` · ${S.cacheCompact(cacheHitPct)}` : ''}`
      : '—';

  const adoptSummary = race.adoptStrategy ? S.adoptLabels[race.adoptStrategy] : undefined;
  const verdict = resolveVerdict(race, mode, outcome, S);
  const featureTag = buildFeatureTag(
    race.stage,
    mode,
    outcome,
    audit,
    provenance,
    costUsd,
    primaryCostText,
    privacy,
    S,
  );

  const dateTs = options.nowMs ?? (race.updatedAt || race.createdAt || Date.now());

  return {
    raceId: race.id,
    lang,
    mode,
    modeLabel: S.mode[mode],
    dateLabel: formatDateLabel(dateTs),
    title,
    defaultTitle,
    hasSourcePlan: Boolean(race.hasSourcePlan),
    outcome,
    verdict,
    featureTag,
    adoptSummary,
    racers,
    supportRoles,
    provenance,
    highlights,
    visibleHighlights,
    audit,
    telemetry: {
      totalDurationText: totalDurMs > 0 ? fmtDurationPadded(totalDurMs) : '—',
      totalTokensText: totalTok > 0 ? fmtTokens(totalTok) : '—',
      tokenBreakdownText,
      cacheHitPct,
      totalCostText: primaryCostText,
      secondaryCostText,
      costPartial,
      costHidden: privacy.hideCost,
      outcomeMetricValue,
      outcomeMetricSub,
      outcomeMetricIsProse: true,
      stages,
    },
    finalPlanVersion: race.finalPlanVersion,
  };
}
