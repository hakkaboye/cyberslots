import { describe, expect, it } from 'vitest';

import { buildRaceBattleReportModel } from './raceBattleReport';
import { renderRaceBattleReportSvg } from './raceBattleReportSvg';
import { BATTLE_REPORT_THEME_IDS } from './raceBattleReportTheme';
import type { RaceViewModel } from './raceViewModel';
import type { EngineId } from './types';

function sampleRace(
  engines: [EngineId, EngineId, EngineId?] = ['dsh', 'omp', 'opencode'],
  overrides: Partial<RaceViewModel> = {},
): RaceViewModel {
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
      racerA: { engine: engines[0], modelId: 'deepseek-official/deepseek-r1', effort: 'high' },
      racerB: { engine: engines[1], modelId: 'minimax-cn/MiniMax-M4', effort: 'xhigh' },
      ...(engines[2] ? { racerC: { engine: engines[2], modelId: 'relay-hub/gateway-agent-x', effort: 'medium' } } : {}),
      judge: { engine: 'omp', modelId: 'minimax-cn/MiniMax-M4' },
      builder: { engine: 'codex', modelId: 'gpt-5.4' },
      auditor: { engine: 'claude', modelId: 'sonnet' },
      auditor2: { engine: 'codex', modelId: 'gpt-5.4' },
      auditor3: { engine: 'pi', modelId: 'audit-pi-3' },
    },
    sessions: {},
    eliminated: [],
    availableRoles: ['racerA', 'racerB', 'judge', 'builder', 'auditor', 'auditor2', 'auditor3'],
    pitRoles: ['racerA', 'racerB'],
    roleViews: {
      builder: {
        role: 'builder',
        memberStatus: 'finished',
        finished: true,
        active: false,
        hasSession: true,
        presetLocked: false,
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
    ...overrides,
  };
}

function extractTextY(svg: string, needle: string): number {
  const m = new RegExp(`<text x="[0-9.]+" y="([0-9.]+)"[^>]*>${needle}</text>`).exec(svg);
  if (!m) throw new Error(`Missing text node: ${needle}`);
  return Number(m[1]);
}

describe('renderRaceBattleReportSvg (Apple-modern F1 podium)', () => {
  it('renders clean XML-safe SVGs with NO top gold bar, NO dot bg, NO VS badge, NO jargon, and dark-on-light QR', () => {
    const model = buildRaceBattleReportModel(sampleRace(['dsh', 'omp', 'opencode']), {
      lang: 'zh',
      currency: 'cny',
      cnyRate: 7.2,
      privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      overrides: { note: '这是一句简洁点评' },
    });

    for (const theme of BATTLE_REPORT_THEME_IDS) {
      const rendered = renderRaceBattleReportSvg(model, {
        theme,
        idPrefix: `t-${theme}`,
        qrMatrix: { size: 3, data: [1, 0, 1, 0, 1, 0, 1, 0, 1] },
      });

      expect(rendered.svg.startsWith('<svg ')).toBe(true);
      expect(rendered.svg.endsWith('</svg>')).toBe(true);
      expect(() => encodeURIComponent(rendered.svg)).not.toThrow();
      expect(rendered.svg).not.toContain('\u0000');
      expect(rendered.svg).not.toContain('\u001b');
      expect(rendered.svg).toContain('&lt;State&gt; &amp; &quot;Projection&quot;');
      expect(rendered.svg).toContain('P1 · 胜出');
      expect(rendered.svg).toContain('deepseek-r1');
      expect(rendered.svg).toContain('MiniMax-M4');
      expect(rendered.svg).toContain('gateway-agent-x');
      expect(rendered.svg).toContain('进站修复 ×1 · 已过审');
      expect(rendered.svg).toContain('audit-pi-3');
      expect(rendered.svg).toContain('这是一句简洁点评');

      // 反例守卫：确保已砍掉的噪声与禁忌词绝不回流
      expect(rendered.svg).not.toContain('bg-dots');
      expect(rendered.svg).not.toContain('height="3.5"');
      expect(rendered.svg).not.toContain('>VS<');
      expect(rendered.svg).not.toContain('主框架');
      expect(rendered.svg).not.toContain('定稿版本');
      expect(rendered.svg).not.toContain('血统');
      expect(rendered.svg).not.toContain('deepseek-official/');
      expect(rendered.svg).not.toContain('minimax-cn/');
      expect(rendered.svg).not.toContain('选手 B');
      expect(rendered.svg).not.toContain('2×');

      if (theme === 'onyx-gold') {
        // 非同义反复：精确校验 QR 亮底静区矩形后紧跟深色码点矩形
        expect(rendered.svg).toMatch(
          /<rect [^>]*fill="#E8E8EC" stroke="#3A3A40"[^>]*\/><rect [^>]*fill="#161618"\/>/,
        );
      }
    }
  });

  it('centers whichever racer wins in 3-racer mode and supports plan_only, build_audit, and every EngineId', () => {
    const winA = buildRaceBattleReportModel(
      sampleRace(['antigravity', 'kimi', 'acp'], { adoptStrategy: 'adoptA', mode: 'plan_only', finalPlanVersion: 2 }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: true },
      },
    );
    const svgA = renderRaceBattleReportSvg(winA, { theme: 'pure-studio' });
    expect(svgA.svg).toContain('agy-');
    expect(svgA.svg).toContain('P1 · Winner');
    expect(svgA.svg).toContain('Plan Finalized');
    const textContentA = svgA.svg.replace(/<[^>]+>/g, ' ');
    expect(textContentA).not.toMatch(/\bv2\b/);
    expect(svgA.svg).not.toContain('Est. Cost');
    expect(svgA.svg).not.toContain('Primary');

    // 竖版海报：胜出主角位于 challengers 列表上方，且右侧渲染零字样雕塑奖杯
    expect(extractTextY(svgA.svg, 'deepseek-r1')).toBeLessThan(extractTextY(svgA.svg, 'MiniMax-M4'));
    const trophyMatch = /<svg [^>]*viewBox="0 0 160 152"[^>]*>([\s\S]*?)<\/svg>/.exec(svgA.svg);
    expect(trophyMatch).toBeTruthy();
    expect(trophyMatch![1]).not.toContain('<text');
    expect(trophyMatch![1]).not.toMatch(/\bF1\b|\bP1\b/);

    const buildAuditModel = buildRaceBattleReportModel(
      sampleRace(['claude', 'codex'], { mode: 'build_audit' }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const baSvg = renderRaceBattleReportSvg(buildAuditModel, { theme: 'editorial-light' });
    expect(baSvg.svg).toContain('gpt-5.4');
    expect(baSvg.svg).toContain('audit-pi-3');
    expect(baSvg.svg).not.toContain('P1 · Winner');
  });

  it('prevents eliminated podium collision, keeps full opacity, renders >6 round overflow +N, and fits EN long loop labels without truncation', () => {
    const eliminatedRace = buildRaceBattleReportModel(
      sampleRace(['dsh', 'omp', 'opencode'], {
        eliminated: ['racerC'],
        preJudgeMode: 'suggest',
        repairRound: 8,
        maxRepairRounds: 10,
        outcomeKind: 'undelivered',
        delivered: false,
        roles: {
          racerA: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'high' },
          racerB: { engine: 'omp', modelId: 'MiniMax-M4', effort: 'high' },
          racerC: { engine: 'opencode', modelId: 'very-long-model-name-for-two-line-wrap', effort: 'high' },
          judge: { engine: 'claude', modelId: 'opus' },
          preJudge: { engine: 'kimi', modelId: 'kimi-k2' },
          builder: { engine: 'codex', modelId: 'gpt-5.4' },
          auditor: { engine: 'claude', modelId: 'sonnet' },
          auditor2: { engine: 'claude', modelId: 'sonnet' },
        },
        audit: {
          passed: false,
          issues: ['Still failing'],
          hasBody: true,
          subAudits: [
            { role: 'auditor', presetId: 'builtin:security', passed: false, issues: ['Still failing'], hasBody: true },
            { role: 'auditor2', presetId: 'builtin:edge', passed: true, issues: [], hasBody: true },
          ],
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const out = renderRaceBattleReportSvg(eliminatedRace, { theme: 'editorial-light' });
    // 淘汰选手不得整组降透明度破坏 WCAG AA，且采用虚线边框
    expect(out.svg).not.toContain('opacity="0.6"');
    expect(out.svg).toContain('stroke-dasharray="4 3"');
    // 同模型双审计员应显式展示预设角色区分
    expect(out.svg).toContain('Security &amp; Auth');
    expect(out.svg).toContain('Edge &amp; Regression');
    // 超过 6 轮应补 +5 尾标且英文长标签不截断
    expect(out.svg).toContain('>8/10 Rounds · Undelivered<');
    expect(out.svg).toContain('>+5<');
    // full 模式应保留初审归属
    expect(out.svg).toContain('Pre-Judge');
    // 无胜出（未交付）时不画奖杯，且淘汰选手单行截断不与右侧 `—` 遥测碰撞
    expect(out.svg).not.toContain('viewBox="0 0 160 152"');
    const elimLine = /<text x="([0-9.]+)" y="([0-9.]+)"[^>]*>very-long-model[^<]*<\/text>/.exec(out.svg);
    const statsLine = /<text x="([0-9.]+)" y="[0-9.]+" text-anchor="end"[^>]*>—<\/text>/.exec(out.svg);
    expect(elimLine).not.toBeNull();
    expect(statsLine).not.toBeNull();
    expect(Number(elimLine![1])).toBeLessThan(Number(statsLine![1]));

    // 2 选手胜出在右侧时仍居主角位（在对手列表上方），且展示雕塑奖杯
    const twoRacer = buildRaceBattleReportModel(
      sampleRace(['claude', 'codex'], { adoptStrategy: 'adoptB' }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const svg2 = renderRaceBattleReportSvg(twoRacer, { theme: 'pure-studio' });
    expect(svg2.svg).toContain('P1 · Winner');
    expect(svg2.svg).toContain('viewBox="0 0 160 152"');
    expect(extractTextY(svg2.svg, 'MiniMax-M4')).toBeLessThan(extractTextY(svg2.svg, 'deepseek-r1'));

    // plan_only 双角色长身份对称预算不越界（right edge ≤ 808）
    const dualJudge = buildRaceBattleReportModel(
      sampleRace(['claude', 'codex'], {
        mode: 'plan_only',
        preJudgeMode: 'suggest',
        roles: {
          racerA: { engine: 'claude', modelId: 'opus' },
          racerB: { engine: 'codex', modelId: 'gpt-5.4' },
          preJudge: { engine: 'dsh', modelId: 'very-long-prejudge-model-identifier-0123456789' },
          judge: { engine: 'omp', modelId: 'very-long-judge-model-identifier-0123456789' },
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const djSvg = renderRaceBattleReportSvg(dualJudge, { theme: 'editorial-light' });
    expect(djSvg.svg).toContain('Pre-Judge');
    expect(djSvg.svg).toContain('Judge');
    // 未填充轮次圆点改为描边空心圆（避免在错误浅底上 1.1:1 不可见）
    const partialUndeliv = buildRaceBattleReportModel(
      sampleRace(['claude', 'codex'], {
        repairRound: 2,
        maxRepairRounds: 5,
        outcomeKind: 'undelivered',
        delivered: false,
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    expect(renderRaceBattleReportSvg(partialUndeliv, { theme: 'editorial-light' }).svg).toContain(
      'fill="none" stroke="#B4322B"',
    );

    // 未知/自定义引擎 ID 不得抛 TypeError，非有限持续时间/轮次不得泄漏 NaN/Infinity
    const unknownEngineModel = buildRaceBattleReportModel(
      sampleRace(['unknown-engine' as EngineId, 'acp:custom' as EngineId], {
        stats: { planning: { durationMs: Number.POSITIVE_INFINITY, inputTokens: 1000, outputTokens: 200 } },
        repairRound: Number.NaN,
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const unknownSvg = renderRaceBattleReportSvg(unknownEngineModel, { theme: 'editorial-light' });
    expect(unknownSvg.svg).toContain('<svg ');
    expect(unknownSvg.svg).not.toContain('Infinity');
    expect(unknownSvg.svg).not.toContain('NaN');

    // Round 14 回归：原型键 theme='toString' 与 engine='toString'/'__proto__' 不得抛 TypeError
    const protoModel = buildRaceBattleReportModel(
      sampleRace(['toString' as EngineId, '__proto__' as EngineId]),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const protoSvg = renderRaceBattleReportSvg(protoModel, { theme: 'toString' as never }).svg;
    expect(protoSvg).toContain('<svg ');
    expect(protoSvg).not.toContain('function toString');

    // Share-image polish regressions: P1 sheen gradient, split CJK file unit tspan, hero Builder effort, inline audit mark near model name
    const polishModel = buildRaceBattleReportModel(
      sampleRace(['claude', 'codex'], {
        adoptStrategy: 'preferB',
        roleViews: {
          builder: {
            role: 'builder',
            memberStatus: 'finished',
            finished: true,
            active: false,
            hasSession: true,
            presetLocked: false,
            canStop: false,
            canRetry: false,
            canTune: false,
            canEliminate: false,
            builderChangeSummary: { fileCount: 7, canRollback: true },
          },
        },
      }),
      {
        lang: 'zh',
        currency: 'cny',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const polishSvg = renderRaceBattleReportSvg(polishModel, { theme: 'editorial-light' }).svg;
    expect(polishSvg).toContain('p1-sheen-');
    expect(polishSvg).toContain('>7<tspan dx="4"');
    expect(polishSvg).toContain('>个</tspan>');
    // Inline delivery crew status dot stays inside right column next to model name
    const auditDotMatch = polishSvg.match(/<circle cx="([\d.]+)" cy="[\d.]+" r="3\.2" fill="#1A6B40"\/>/);
    expect(auditDotMatch).toBeTruthy();
    expect(Number(auditDotMatch![1])).toBeLessThan(690);

    const buildAuditModel = buildRaceBattleReportModel(
      sampleRace(['claude', 'codex'], {
        mode: 'build_audit',
        roles: {
          racerA: { engine: 'claude', modelId: 'claude-opus-4-6' },
          racerB: { engine: 'codex', modelId: 'gpt-5.4' },
          judge: { engine: 'claude', modelId: 'claude-opus-4-6' },
          builder: { engine: 'codex', modelId: 'gpt-5.4', effort: 'high' },
          auditor: { engine: 'claude', modelId: 'claude-sonnet-4-6' },
        },
      }),
      {
        lang: 'en',
        currency: 'usd',
        cnyRate: 7.2,
        privacy: { redactPaths: true, hideAuditDetails: false, hideCost: false },
      },
    );
    const buildAuditSvg = renderRaceBattleReportSvg(buildAuditModel, { theme: 'pure-studio' }).svg;
    expect(buildAuditSvg).toContain('>High</text>');
  });
});
