import { describe, expect, it } from 'vitest';

import { buildRaceBattleReportModel } from './raceBattleReport';
import { renderRaceBattleReportSvg } from './raceBattleReportSvg';
import { BATTLE_REPORT_THEME_IDS } from './raceBattleReportTheme';
import type { RaceViewModel } from './raceViewModel';
import type { EngineId } from './types';

function sampleRace(engines: [EngineId, EngineId, EngineId?] = ['claude', 'codex']): RaceViewModel {
  return {
    head: { producerEpoch: 1, seq: 1, revision: 1 },
    id: 'svg-race-1',
    mode: 'full',
    prompt: '\u001b[31mRefactor <State> & "Projection"\u0000 Engine \ud83d',
    stage: 'done',
    circuitRank: 5,
    fillRank: 6,
    stageClock: { running: false, elapsedMs: 0, clockId: 'svg-race-1:done' },
    outcomeKind: 'delivered',
    delivered: true,
    running: false,
    needsAttention: false,
    canResumeDirectly: false,
    awaitingDecision: false,
    awaitingFinalize: false,
    preJudgeReviewing: false,
    adoptStrategy: 'preferB',
    annotationsCount: 0,
    artifacts: { planA: true, planB: true, rebuttalA: true, rebuttalB: true },
    finalPlanVersion: 1,
    hasFinalPlan: true,
    audit: {
      passed: true,
      issues: [],
      hasBody: true,
      subAudits: [
        { role: 'auditor', presetId: 'builtin:security', passed: true, issues: [], hasBody: true },
        { role: 'auditor2', presetId: 'builtin:edge', passed: true, issues: [], hasBody: true },
        { role: 'auditor3', presetId: 'builtin:architecture', passed: true, issues: [], hasBody: true },
      ],
    },
    auditRoleBindings: {
      auditor: { presetId: 'builtin:security', focusPrompt: '', isBuiltinText: true },
      auditor2: { presetId: 'builtin:edge', focusPrompt: '', isBuiltinText: true },
      auditor3: { presetId: 'builtin:architecture', focusPrompt: '', isBuiltinText: true },
    },
    repairRound: 1,
    maxRepairRounds: 5,
    repairHistory: [
      {
        round: 1,
        trigger: { passed: false, issues: ['Missing null check in <parser>'] },
        decision: 'accept_all',
        outcome: { passed: true, issues: [] },
        startedAt: 1000,
        endedAt: 2000,
      },
    ],
    roles: {
      racerA: { engine: engines[0], modelId: 'model-a', effort: 'high' },
      racerB: { engine: engines[1], modelId: 'model-b', effort: 'xhigh' },
      ...(engines[2] ? { racerC: { engine: engines[2], modelId: 'model-c', effort: 'medium' } } : {}),
      judge: { engine: 'opencode', modelId: 'judge-model' },
      builder: { engine: 'dsh', modelId: 'builder-model' },
      auditor: { engine: 'pi', modelId: 'audit-model-1' },
      auditor2: { engine: 'codex', modelId: 'audit-model-2' },
      auditor3: { engine: 'claude', modelId: 'sonnet' },
    },
    sessions: {},
    eliminated: [],
    availableRoles: ['racerA', 'racerB', 'judge', 'builder', 'auditor', 'auditor2', 'auditor3'],
    pitRoles: ['racerA', 'racerB'],
    roleViews: {},
    availableCommands: [],
    banner: { kind: 'none', haltedAvailable: false, canResumeDirectly: false, canRevokeAdopt: false, tuneableRoles: [] },
    pill: { kind: 'done', action: 'open', roleError: false },
    noticeSignature: 'done',
    stats: {
      planning: { durationMs: 60_000, inputTokens: 30_000, outputTokens: 4_000, costUsd: 0.2 },
      building: { durationMs: 80_000, inputTokens: 50_000, outputTokens: 5_000, costUsd: 0.3 },
      auditing: { durationMs: 40_000, inputTokens: 20_000, outputTokens: 2_000, costUsd: 0.1 },
    },
    bodies: {
      artifacts: {
        rebuttalA: '## ⚔ 反驳\n- 选手 B 缺少空值保护。',
      },
      finalPlan:
        '## 二、设计溯源\n| 设计点 | 来源 | 说明 |\n| --- | --- | --- |\n| 核心方案 | 选手 B | 主干 |\n| 校验层 | 选手 A | 补充 |\n',
    },
    createdAt: 1_735_344_000_000,
    updatedAt: 1_735_344_200_000,
  };
}

describe('renderRaceBattleReportSvg', () => {
  it('renders XML-safe, encodeURIComponent-safe SVGs for all 3 themes, 3 racers, poster, and dark-on-light QR', () => {
    const model = buildRaceBattleReportModel(sampleRace(['claude', 'codex', 'omp']), {
      lang: 'zh',
      currency: 'cny',
      cnyRate: 7.2,
      privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
    });

    for (const theme of BATTLE_REPORT_THEME_IDS) {
      const card = renderRaceBattleReportSvg(model, { theme, layout: 'card', idPrefix: `t-${theme}` });
      const poster = renderRaceBattleReportSvg(model, {
        theme,
        layout: 'poster',
        idPrefix: `p-${theme}`,
        qrMatrix: { size: 3, data: [1, 0, 1, 0, 1, 0, 1, 0, 1] },
      });

      expect(card.svg.startsWith('<svg ')).toBe(true);
      expect(card.svg.endsWith('</svg>')).toBe(true);
      expect(() => encodeURIComponent(card.svg)).not.toThrow();
      expect(() => encodeURIComponent(poster.svg)).not.toThrow();
      expect(card.svg).not.toContain('\u0000');
      expect(card.svg).not.toContain('\u001b');
      expect(card.svg).toContain('&lt;State&gt; &amp; &quot;Projection&quot;');
      expect(card.svg).toContain(`id="cs-t-${theme}-bg-dots"`);
      expect(poster.height).toBeGreaterThan(card.height);

      if (theme === 'onyx-gold') {
        // 深色主题 QR 必须是深色码点 + 亮底静区（禁止反色不可扫二维码）
        expect(poster.svg).toContain('fill="#F6F4EF"');
        expect(poster.svg).toContain('fill="#191816"');
      }
    }
  });

  it('supports every registered EngineId, English 3-auditor wrap, build_audit primary cast, and hidden cost/audit', () => {
    const enModel = buildRaceBattleReportModel(sampleRace(['antigravity', 'kimi', 'acp']), {
      lang: 'en',
      currency: 'usd',
      cnyRate: 7.2,
      privacy: { redactPaths: true, hideAuditDetails: true, hideCost: true },
    });
    const out = renderRaceBattleReportSvg(enModel, { theme: 'pure-studio', layout: 'card' });
    expect(out.svg).toContain('agy-');
    expect(out.svg).toContain('Security &amp; Auth');
    expect(out.svg).toContain('Edge &amp; Regression');
    expect(out.svg).toContain('Architecture &amp; Standards');
    expect(out.svg).toContain('Audit details redacted');

    const buildAuditModel = buildRaceBattleReportModel(
      { ...sampleRace(['claude', 'codex']), mode: 'build_audit' },
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const baSvg = renderRaceBattleReportSvg(buildAuditModel, { theme: 'editorial-light', layout: 'poster' });
    expect(baSvg.svg).toContain('builder-model');
    expect(baSvg.svg).toContain('audit-model-1');
  });
});
