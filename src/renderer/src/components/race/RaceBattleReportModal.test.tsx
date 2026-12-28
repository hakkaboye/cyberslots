// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RaceViewModel } from '@shared/raceViewModel';
import * as clipboard from '../../lib/clipboard';
import * as svgExport from '../../lib/svgExport';
import * as toastStore from '../../store/toastStore';
import RaceBattleReportModal from './RaceBattleReportModal';
import RaceStatsCard from './RaceStatsCard';

function makeDoneRace(): RaceViewModel {
  return {
    head: { producerEpoch: 1, seq: 3, revision: 2 },
    id: 'modal-race-1',
    mode: 'full',
    prompt: '重构多模型状态同步 /home/user/repo/src/sync.ts',
    stage: 'done',
    circuitRank: 5,
    fillRank: 6,
    stageClock: { running: false, elapsedMs: 0, clockId: 'modal-race-1:done' },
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
      strategy: 'preferA',
      summary: 'A 方案结构简洁且边界清晰。',
      hasDetail: true,
    },
    adoptStrategy: 'preferA',
    annotationsCount: 0,
    artifacts: { planA: true, planB: true, rebuttalA: true, rebuttalB: true },
    finalPlanVersion: 1,
    hasFinalPlan: true,
    audit: { passed: true, issues: [], hasBody: true },
    repairRound: 1,
    maxRepairRounds: 5,
    repairHistory: [
      {
        round: 1,
        trigger: { passed: false, issues: ['缺少并发锁保护', '错误未回收临时文件'] },
        decision: 'accept_all',
        outcome: { passed: true, issues: [] },
        startedAt: 1000,
        endedAt: 2000,
      },
    ],
    roles: {
      racerA: { engine: 'claude', modelId: 'opus', effort: 'high' },
      racerB: { engine: 'codex', modelId: 'gpt-5.4', effort: 'high' },
      judge: { engine: 'claude', modelId: 'opus' },
      builder: { engine: 'codex', modelId: 'gpt-5.4' },
      auditor: { engine: 'claude', modelId: 'sonnet' },
    },
    sessions: {},
    eliminated: [],
    availableRoles: ['racerA', 'racerB', 'judge', 'builder', 'auditor'],
    pitRoles: ['racerA', 'racerB'],
    roleViews: {},
    availableCommands: [],
    banner: { kind: 'none', haltedAvailable: false, canResumeDirectly: false, canRevokeAdopt: false, tuneableRoles: [] },
    pill: { kind: 'done', action: 'open', roleError: false },
    noticeSignature: 'done:modal-race-1',
    stats: {
      planning: { durationMs: 65_000, inputTokens: 32_000, outputTokens: 4_500, costUsd: 0.25 },
      building: { durationMs: 90_000, inputTokens: 54_000, outputTokens: 6_000, costUsd: 0.31 },
    },
    bodies: {
      artifacts: {
        rebuttalA: '## ⚔ 反驳\n- 选手 B 缺少失败回退逻辑。\n- 选手 B 忽略了取消信号清理。',
        rebuttalB: '## ⚔ 反驳\n- 选手 A 未覆盖断连重发场景。',
      },
      finalPlan:
        '## 二、设计溯源\n| 设计点 | 来源 | 说明 |\n| --- | --- | --- |\n| 状态同步 | 选手 A | 主体 |\n| 错误兜底 | 选手 B | 补充 |\n',
    },
    createdAt: 1_735_344_000_000,
    updatedAt: 1_735_344_300_000,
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
  vi.restoreAllMocks();
});

describe('RaceBattleReportModal & entry points', () => {
  it('renders nothing when closed, previews editorial-light SVG when open, handles overflow count, and exports PNG/MD', async () => {
    const fakePng = new Blob(['png'], { type: 'image/png' });
    const svgToPngSpy = vi.spyOn(svgExport, 'svgToPngBlob').mockResolvedValue(fakePng);
    const copyImgSpy = vi.spyOn(clipboard, 'copyImageBlob').mockResolvedValue(true);
    const copyTextSpy = vi.spyOn(clipboard, 'copyText').mockResolvedValue(true);
    const dlSpy = vi.spyOn(svgExport, 'downloadBlob').mockImplementation(() => undefined);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const race = makeDoneRace();
    act(() => {
      root!.render(<RaceBattleReportModal open={false} onClose={() => undefined} race={race} />);
    });
    expect(document.querySelector('[data-testid="battle-report-svg-preview"]')).toBeNull();

    act(() => {
      root!.render(<RaceBattleReportModal open onClose={() => undefined} race={race} />);
    });

    // 默认选中浅色晨雾宣纸主题 + 精简战绩卡（最多显示 3 条看点，其余标 overflow）
    expect(document.querySelector('[data-testid="battle-theme-editorial-light"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('[data-testid="battle-report-highlights-count"]')?.textContent).toBe('3/6');
    expect(document.querySelectorAll('[data-highlight-state="overflow"]').length).toBe(3);

    const img = document.querySelector<HTMLImageElement>('[data-testid="battle-report-svg-preview"]');
    expect(img).not.toBeNull();
    expect(decodeURIComponent(img!.src)).not.toContain('/home/user/repo');

    // 复制图片 + 保存 PNG
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-report-copy-btn"]')?.click();
      await Promise.resolve();
    });
    expect(svgToPngSpy).toHaveBeenCalledTimes(1);
    expect(copyImgSpy).toHaveBeenCalledWith(fakePng);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-report-save-btn"]')?.click();
      await Promise.resolve();
    });
    expect(dlSpy).toHaveBeenCalledTimes(1);

    // 切换至 Markdown：计数应展示全部 6/6，支持复制与保存 .md
    const mdTab = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('Markdown'));
    act(() => mdTab!.click());
    expect(document.querySelector('[data-testid="battle-report-highlights-count"]')?.textContent).toBe('6/6');
    expect(document.querySelector('[data-testid="battle-report-markdown-pre"]')?.textContent).toContain(
      'Generated by [CyberSlots]',
    );

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-report-copy-btn"]')?.click();
      await Promise.resolve();
    });
    expect(copyTextSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-report-save-btn"]')?.click();
      await Promise.resolve();
    });
    expect(dlSpy).toHaveBeenCalledTimes(2);
  });

  it('drops stale in-flight PNG export if modal closes before rasterization completes and surfaces export errors cleanly', async () => {
    let resolvePending!: (b: Blob) => void;
    const pending = new Promise<Blob>((r) => {
      resolvePending = r;
    });
    vi.spyOn(svgExport, 'svgToPngBlob').mockReturnValueOnce(pending).mockRejectedValueOnce(new Error('boom'));
    const dlSpy = vi.spyOn(svgExport, 'downloadBlob').mockImplementation(() => undefined);
    const toastSpy = vi.spyOn(toastStore, 'showToast').mockImplementation(() => '');

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const race = makeDoneRace();

    act(() => {
      root!.render(<RaceBattleReportModal open onClose={() => undefined} race={race} />);
    });
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-report-save-btn"]')?.click();
    });
    // 导出尚未完成就关闭弹窗
    act(() => {
      root!.render(<RaceBattleReportModal open={false} onClose={() => undefined} race={race} />);
    });
    await act(async () => {
      resolvePending(new Blob(['late'], { type: 'image/png' }));
      await Promise.resolve();
    });
    // 过期结果绝不触发下载或 Toast
    expect(dlSpy).not.toHaveBeenCalled();
    expect(toastSpy).not.toHaveBeenCalled();

    // 重新打开触发一次失败出口，确认弹 error Toast 且按钮恢复可点
    act(() => {
      root!.render(<RaceBattleReportModal open onClose={() => undefined} race={race} />);
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="battle-report-save-btn"]')?.click();
      await Promise.resolve();
    });
    expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: 'error' }));
    expect(document.querySelector<HTMLButtonElement>('[data-testid="battle-report-save-btn"]')?.disabled).toBe(false);
  });

  it('exposes the battle report trigger inside RaceStatsCard when exportable and invokes callback', () => {
    const onOpen = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(<RaceStatsCard race={makeDoneRace()} onOpenBattleReport={onOpen} />);
    });
    const btn = document.querySelector<HTMLButtonElement>('[data-testid="race-stats-battle-report-btn"]');
    expect(btn).not.toBeNull();
    act(() => btn!.click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
