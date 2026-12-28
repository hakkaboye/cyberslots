// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import type { RaceViewModel } from '@shared/raceViewModel';
import {
  useRaceBattleReportController,
  type RaceBattleReportController,
} from './useRaceBattleReportController';

function stubRace(id: string, prompt: string): RaceViewModel {
  return {
    head: { producerEpoch: 1, seq: 1, revision: 1 },
    id,
    mode: 'plan_only',
    prompt,
    stage: 'done',
    circuitRank: 3,
    fillRank: 4,
    stageClock: { running: false, elapsedMs: 0, clockId: `${id}:done` },
    outcomeKind: 'delivered',
    delivered: true,
    running: false,
    needsAttention: false,
    canResumeDirectly: false,
    awaitingDecision: false,
    awaitingFinalize: false,
    preJudgeReviewing: false,
    annotationsCount: 0,
    artifacts: { planA: true, planB: true, rebuttalA: true },
    finalPlanVersion: 1,
    hasFinalPlan: true,
    repairRound: 0,
    maxRepairRounds: 3,
    roles: {
      racerA: { engine: 'claude', modelId: 'opus' },
      racerB: { engine: 'codex', modelId: 'gpt-5.4' },
      judge: { engine: 'claude', modelId: 'opus' },
      builder: { engine: 'codex', modelId: 'gpt-5.4' },
      auditor: { engine: 'claude', modelId: 'sonnet' },
    },
    sessions: {},
    eliminated: [],
    availableRoles: ['racerA', 'racerB', 'judge'],
    pitRoles: ['racerA', 'racerB'],
    roleViews: {},
    availableCommands: [],
    banner: { kind: 'none', haltedAvailable: false, canResumeDirectly: false, canRevokeAdopt: false, tuneableRoles: [] },
    pill: { kind: 'done', action: 'open', roleError: false },
    noticeSignature: `done:${id}`,
    bodies: {
      artifacts: {
        rebuttalA: '## ⚔ 反驳\n- 选手 B 缺少异常回滚逻辑。',
      },
    },
    createdAt: 1_735_344_000_000,
    updatedAt: 1_735_344_100_000,
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe('useRaceBattleReportController', () => {
  it('skips computation when disabled, hydrates late defaults, and resets per-race overrides on race switch', () => {
    let latest!: RaceBattleReportController;
    function Harness({
      race,
      enabled = true,
      defaultLang = 'zh',
      defaultCurrency = 'usd',
    }: {
      race: RaceViewModel;
      enabled?: boolean;
      defaultLang?: 'zh' | 'en';
      defaultCurrency?: 'usd' | 'cny';
    }): null {
      latest = useRaceBattleReportController({
        race,
        defaultLang,
        defaultCurrency,
        cnyRate: 7.2,
        enabled,
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const race1 = stubRace('r1', '设计架构方案一');
    // 关闭时门控零开销
    act(() => root!.render(<Harness race={race1} enabled={false} defaultCurrency="usd" />));
    expect(latest.model).toBeNull();
    expect(latest.markdown).toBe('');

    // 设置晚水合为 cny + en 后打开弹窗，应自动同步
    act(() =>
      root!.render(<Harness race={race1} enabled={true} defaultLang="en" defaultCurrency="cny" />),
    );
    expect(latest.theme).toBe('editorial-light');
    expect(latest.reportLang).toBe('en');
    expect(latest.currency).toBe('cny');
    expect(latest.model?.highlights).toHaveLength(1);

    const hlId = latest.model!.highlights[0]!.id;
    act(() => {
      latest.setTheme('pure-studio');
      latest.setFormat('markdown');
      latest.setCurrency('usd');
      latest.setShowQr(true);
      latest.setTitleInput('Custom Public Title');
      latest.toggleHighlight(hlId);
      latest.setPrivacyFlag('hideCost', true);
    });

    expect(latest.isTitleCustomized).toBe(true);
    expect(latest.hasHiddenHighlights).toBe(true);
    expect(latest.model?.visibleHighlights).toHaveLength(0);
    expect(latest.showQr).toBe(true);
    expect(latest.markdown).toContain('# Custom Public Title');

    // 恢复标题与勾选
    act(() => {
      latest.resetTitle();
      latest.resetHighlights();
    });
    expect(latest.isTitleCustomized).toBe(false);
    expect(latest.hasHiddenHighlights).toBe(false);
    expect(latest.model?.visibleHighlights).toHaveLength(1);

    // 切回自定义后切换 race.id：单场状态重置，偏好保留
    act(() => {
      latest.setTitleInput('Temporary');
      latest.toggleHighlight(hlId);
    });
    const race2 = stubRace('r2', '另一场赛马任务');
    act(() => root!.render(<Harness race={race2} enabled={true} defaultLang="en" defaultCurrency="cny" />));

    expect(latest.theme).toBe('pure-studio');
    expect(latest.currency).toBe('usd'); // 用户手动覆盖的币种不被默认冲掉
    expect(latest.privacy.hideCost).toBe(true);
    expect(latest.isTitleCustomized).toBe(false);
    expect(latest.model?.title).toBe('另一场赛马任务');
    expect(latest.model?.visibleHighlights).toHaveLength(1);
  });
});
