import { describe, expect, it } from 'vitest';

import {
  buildRaceBattleReportModel,
  canExportRaceBattleReport,
  type RaceBattleReportOptions,
} from './raceBattleReport';
import { buildRaceBattleReportMarkdown } from './raceBattleReportMarkdown';
import type { RaceViewModel } from './raceViewModel';

const CJK_RE = /[\u4e00-\u9fff]/;

function makeRaceViewModel(overrides: Partial<RaceViewModel> = {}): RaceViewModel {
  return {
    head: { producerEpoch: 1, seq: 10, revision: 5 },
    id: 'race-test-1',
    mode: 'full',
    prompt: '重构 /home/dev/project/src/state.ts 多引擎状态机与跨端同步',
    stage: 'done',
    circuitRank: 5,
    fillRank: 6,
    stageClock: { running: false, elapsedMs: 0, clockId: 'race-test-1:done' },
    outcomeKind: 'delivered',
    delivered: true,
    running: false,
    needsAttention: false,
    canResumeDirectly: false,
    awaitingDecision: false,
    awaitingFinalize: false,
    preJudgeReviewing: false,
    preJudgeMode: 'suggest',
    preJudgeRecommendation: {
      strategy: 'preferB',
      summary: 'B 的状态机隔离更严谨，建议以 B 为主并吸纳 A 的单调投影。',
      hasDetail: true,
    },
    adoptStrategy: 'preferB',
    annotationsCount: 0,
    artifacts: { planA: true, planB: true, rebuttalA: true, rebuttalB: true },
    finalPlanVersion: 2,
    hasFinalPlan: true,
    audit: {
      passed: true,
      issues: [],
      hasBody: true,
      subAudits: [
        { role: 'auditor', presetId: 'builtin:security', label: '安全与权限', passed: true, issues: [], hasBody: true },
        { role: 'auditor2', presetId: 'builtin:edge', label: '边界与回归', passed: true, issues: [], hasBody: true },
      ],
    },
    auditRoleBindings: {
      auditor: { presetId: 'builtin:security', focusPrompt: '', isBuiltinText: true },
      auditor2: { presetId: 'builtin:edge', focusPrompt: '', isBuiltinText: true },
    },
    repairRound: 1,
    maxRepairRounds: 5,
    repairHistory: [
      {
        round: 1,
        trigger: {
          passed: false,
          issues: ['未校验 /home/dev/project/src/auth.ts 越权路径', '并发重入导致旧状态回写'],
        },
        decision: 'accept_all',
        outcome: { passed: true, issues: [] },
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_060_000,
      },
    ],
    roles: {
      racerA: { engine: 'claude', modelId: 'opus', effort: 'high' },
      racerB: { engine: 'codex', modelId: 'gpt-5.4', effort: 'xhigh' },
      judge: { engine: 'claude', modelId: 'opus' },
      builder: { engine: 'codex', modelId: 'gpt-5.4' },
      auditor: { engine: 'claude', modelId: 'sonnet' },
      auditor2: { engine: 'codex', modelId: 'gpt-5.4' },
      preJudge: { engine: 'kimi', modelId: 'kimi-k2' },
    },
    sessions: { racerA: 's-a', racerB: 's-b', judge: 's-j', builder: 's-build', auditor: 's-aud1', auditor2: 's-aud2' },
    eliminated: [],
    availableRoles: ['racerA', 'racerB', 'preJudge', 'judge', 'builder', 'auditor', 'auditor2'],
    pitRoles: ['racerA', 'racerB', 'judge', 'builder', 'auditor', 'auditor2'],
    roleViews: {
      racerA: {
        role: 'racerA',
        memberStatus: 'finished',
        finished: true,
        active: false,
        hasSession: true,
        presetLocked: false,
        displayModelLabel: 'Claude Opus 4.6',
        inputTokens: 48_000,
        outputTokens: 6_200,
        costUsd: 0.42,
        canStop: false,
        canRetry: false,
        canTune: false,
        canEliminate: false,
      },
      racerB: {
        role: 'racerB',
        memberStatus: 'finished',
        finished: true,
        active: false,
        hasSession: true,
        presetLocked: false,
        displayModelLabel: 'GPT-5.4',
        inputTokens: 39_000,
        outputTokens: 5_400,
        costUsd: 0.28,
        canStop: false,
        canRetry: false,
        canTune: false,
        canEliminate: false,
      },
      builder: {
        role: 'builder',
        memberStatus: 'finished',
        finished: true,
        active: false,
        hasSession: true,
        presetLocked: false,
        displayModelLabel: 'GPT-5.4',
        builderChangeSummary: { fileCount: 7, canRollback: true },
        canStop: false,
        canRetry: false,
        canTune: false,
        canEliminate: false,
      },
    },
    availableCommands: [],
    banner: { kind: 'none', haltedAvailable: false, canResumeDirectly: false, canRevokeAdopt: false, tuneableRoles: [] },
    pill: { kind: 'done', action: 'open', roleError: false },
    noticeSignature: 'done:race-test-1',
    stats: {
      planning: { durationMs: 92_000, inputTokens: 87_000, outputTokens: 11_600, cachedTokens: 45_000, costUsd: 0.7, roleDurations: { racerA: 92_000, racerB: 78_000 } },
      rebuttal: { durationMs: 54_000, inputTokens: 64_000, outputTokens: 7_200, cachedTokens: 42_000, costUsd: 0.32 },
      judging: { durationMs: 41_000, inputTokens: 52_000, outputTokens: 4_800, cachedTokens: 30_000, costUsd: 0.24 },
      building: { durationMs: 120_000, inputTokens: 110_000, outputTokens: 9_100, cachedTokens: 76_000, costUsd: 0.35 },
      auditing: { durationMs: 65_000, inputTokens: 70_000, outputTokens: 4_200, cachedTokens: 45_000, costUsd: 0.22 },
      repairing: { durationMs: 48_000, inputTokens: 45_000, outputTokens: 3_500, cachedTokens: 28_000, costUsd: 0.14 },
    },
    bodies: {
      artifacts: {
        rebuttalA: '## ⚔ 反驳\n- 选手 B 缺少断开重连的兜底队列。\n## 🤝 吸纳\n- 认可选手 B 的原子迁移设计。',
        rebuttalB: '## ⚔ 反驳\n- 选手 A 的局部缓存会引发双端读数分叉。',
      },
      finalPlan: `
# 一、最终方案
1. 实施状态机迁移。

# 二、设计溯源
| 设计点 | 来源 | 说明 |
| --- | --- | --- |
| 状态机隔离 | 选手 B | 核心主干 |
| 投影单调序列 | 选手 A | 跨端一致 |
| 原子落盘 | 共识 | 双方一致 |
| 兼容旧字段 | 裁判补充 | 必须粘合 |

# 三、取舍说明
- 舍弃双份缓存以降低复杂度。
`,
    },
    createdAt: 1_735_344_000_000,
    updatedAt: 1_735_344_500_000,
    ...overrides,
  };
}

const DEFAULT_OPTS: RaceBattleReportOptions = {
  lang: 'zh',
  currency: 'cny',
  cnyRate: 7.2,
  privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
};

describe('canExportRaceBattleReport', () => {
  it('gates early planning stages and enables judging-with-plan, audit, and done races', () => {
    expect(canExportRaceBattleReport(undefined)).toBe(false);
    expect(
      canExportRaceBattleReport({ stage: 'planning', hasFinalPlan: false, audit: undefined }),
    ).toBe(false);
    expect(
      canExportRaceBattleReport({ stage: 'judging', hasFinalPlan: true, audit: undefined }),
    ).toBe(true);
    expect(canExportRaceBattleReport({ stage: 'done', hasFinalPlan: false, audit: undefined })).toBe(
      true,
    );
  });
});

describe('buildRaceBattleReportModel', () => {
  it('builds a full-mode report with provenance, highlights, individual auditor entries, and redacted paths', () => {
    const model = buildRaceBattleReportModel(makeRaceViewModel(), DEFAULT_OPTS);
    expect(model.verdict.tone).toBe('ok');
    expect(model.featureTag?.label).toContain('拦截 2 坑');
    expect(model.title).not.toContain('/home/dev/project');
    expect(model.title).toContain('state.ts');
    expect(model.racers).toHaveLength(2);
    expect(model.racers[0]!.modelName).toBe('Claude Opus 4.6');
    expect(model.racers[1]!.isPrimaryWinner).toBe(true);
    // 多路审计逐条列出真实引擎与模型（不再捏造 "2×"）
    const auditorSupports = model.supportRoles.filter((s) => s.roleKey === 'auditor');
    expect(auditorSupports).toHaveLength(2);
    expect(auditorSupports.map((a) => a.engine)).toEqual(['claude', 'codex']);
    expect(auditorSupports.every((a) => a.modelName !== '2×')).toBe(true);
    expect(model.audit.timeline[1]!.label).toBe('首轮审计');
    expect(model.telemetry.tokenBreakdownText).toContain('↓');
    expect(model.telemetry.tokenBreakdownText).toContain('缓');
  });

  it('honestly represents mid-race, overridden, undelivered, and aborted outcomes in BOTH verdict and KPI #4', () => {
    const midRace = buildRaceBattleReportModel(
      makeRaceViewModel({
        stage: 'building',
        outcomeKind: undefined,
        delivered: false,
        audit: undefined,
        repairHistory: undefined,
        repairRound: 0,
        stageClock: { running: true, elapsedMs: 35_000, clockId: 'r:building' },
      }),
      DEFAULT_OPTS,
    );
    expect(midRace.verdict.tone).toBe('accent');
    expect(midRace.featureTag).toBeUndefined();
    expect(midRace.telemetry.outcomeMetricSub).not.toContain('通过审计');

    const overridden = buildRaceBattleReportModel(
      makeRaceViewModel({
        outcomeKind: 'overridden',
        delivered: true,
        auditOverridden: true,
        audit: { passed: false, issues: [], hasBody: true },
        repairHistory: undefined,
        repairRound: 0,
      }),
      DEFAULT_OPTS,
    );
    expect(overridden.verdict.tone).toBe('warn');
    expect(overridden.featureTag).toBeUndefined(); // 不再与 verdict 重复双胶囊
    expect(overridden.telemetry.outcomeMetricSub).toContain('人工放行');
    expect(overridden.audit.timeline[1]!.sublabel).toBe('未通过'); // 空 issues 绝不印 "0 项问题"

    const undelivered = buildRaceBattleReportModel(
      makeRaceViewModel({
        outcomeKind: 'undelivered',
        delivered: false,
        repairRound: 5,
        maxRepairRounds: 5,
        audit: { passed: false, issues: ['未通过'], hasBody: true },
      }),
      DEFAULT_OPTS,
    );
    expect(undelivered.verdict.tone).toBe('err');
    expect(undelivered.telemetry.outcomeMetricValue).toBe('5/5 轮');
    expect(undelivered.telemetry.outcomeMetricSub).toContain('未交付');

    const aborted = buildRaceBattleReportModel(
      makeRaceViewModel({ outcomeKind: 'aborted', delivered: false }),
      DEFAULT_OPTS,
    );
    expect(aborted.verdict.tone).toBe('neutral');
    expect(aborted.featureTag).toBeUndefined();
    expect(aborted.telemetry.outcomeMetricValue).toBe('已中止');
  });

  it('collapses >=2 repair rounds cleanly while ALWAYS preserving initial failure and final outcome', () => {
    const multiRound = buildRaceBattleReportModel(
      makeRaceViewModel({
        repairRound: 3,
        repairHistory: [
          { round: 1, trigger: { passed: false, issues: ['a', 'b'] }, decision: 'accept_all', outcome: { passed: false, issues: ['b'] }, startedAt: 1, endedAt: 2 },
          { round: 2, trigger: { passed: false, issues: ['b'] }, decision: undefined, outcome: { passed: false, issues: ['c'] }, startedAt: 3, endedAt: 4 },
          { round: 3, trigger: { passed: false, issues: ['c'] }, decision: 'accept_partial', outcome: { passed: true, issues: [] }, startedAt: 5, endedAt: 6 },
        ],
      }),
      DEFAULT_OPTS,
    );
    expect(multiRound.audit.timeline.length).toBeLessThanOrEqual(4);
    expect(multiRound.audit.timeline[multiRound.audit.timeline.length - 1]!.tone).toBe('ok');
    expect(multiRound.audit.timeline[multiRound.audit.timeline.length - 1]!.sublabel).toBe('通过');
    expect(multiRound.audit.timeline.some((s) => s.label.includes('3 轮修复'))).toBe(true);
  });

  it('translates builtin auditor presets cleanly into English with zero CJK leakage and sanitizes customHighlights', () => {
    const enModel = buildRaceBattleReportModel(
      makeRaceViewModel({
        prompt: 'Refactor multi-engine state machine',
        preJudgeRecommendation: undefined,
        bodies: {
          artifacts: {
            rebuttalA: '## Rebuttal\n- Racer B misses reconnect backpressure handling.',
          },
          finalPlan:
            '## II. Design Provenance\n| Design Point | Source | Notes |\n| --- | --- | --- |\n| Guard | Racer B | Safe |',
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        nowMs: Date.UTC(2026, 5, 15, 12, 0, 0),
        privacy: { redactPaths: true, hideAuditDetails: true, hideCost: true },
        overrides: {
          customHighlights: {
            'rebuttal:racerA:0': 'Caught secret OPENAI_API_KEY=sk-secret1234567890 in /home/bob/app.ts',
          },
        },
      },
    );
    expect(enModel.dateLabel).toBe('2026-06-15');
    expect(enModel.audit.votes.map((v) => v.label)).toEqual(['Security & Auth', 'Edge & Regression']);
    expect(enModel.highlights[0]!.text).not.toContain('sk-secret1234567890');
    expect(enModel.highlights[0]!.text).not.toContain('/home/bob');
    const md = buildRaceBattleReportMarkdown(enModel);
    expect(CJK_RE.test(md)).toBe(false);
    expect(md).toContain('Generated by [CyberSlots]');
    expect(md).not.toContain('Est. Cost');
    expect(md).toContain('Audit details redacted');
  });

  it('handles plan_only, build_audit, audit_repair (no builder ran), and zero-duration sharePct=0', () => {
    const buildAudit = buildRaceBattleReportModel(
      makeRaceViewModel({
        mode: 'build_audit',
        stats: { building: { durationMs: 0, inputTokens: 1000, outputTokens: 200 }, auditing: { durationMs: 10_000, inputTokens: 1000, outputTokens: 200 } },
      }),
      DEFAULT_OPTS,
    );
    expect(buildAudit.racers).toHaveLength(0);
    expect(buildAudit.telemetry.stages.find((s) => s.stage === 'building')?.sharePct).toBe(0);

    const cleanAuditRepair = buildRaceBattleReportModel(
      makeRaceViewModel({
        mode: 'audit_repair',
        repairRound: 0,
        repairHistory: undefined,
        sessions: { auditor: 's-aud1' },
      }),
      DEFAULT_OPTS,
    );
    expect(cleanAuditRepair.supportRoles.some((r) => r.roleKey === 'builder')).toBe(false);
  });
});
