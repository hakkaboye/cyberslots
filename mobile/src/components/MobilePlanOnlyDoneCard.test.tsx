// @vitest-environment jsdom
/**
 * MobilePlanOnlyDoneCard 渲染与交互回归（与桌面 PlanOnlyDoneSection 同构）：
 *  - Exit ① 宿主忙内联接管确认流（confirmTakeover: true）与跳回宿主路由；
 *  - Exit ② 引用缓存 finalPlan 回调；
 *  - Exit ③ 设置 build_audit 接续预填（continuation + continuationRequestId），活跃赛马互斥时禁用。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { raceArtifactCacheKey } from '@shared/raceArtifactCacheKey';
import type { RaceGroup } from '@shared/race';
import type { RaceViewModel } from '@shared/raceViewModel';
import { makeTestRaceViewModel } from '@test/raceViewModelFixture';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import MobilePlanOnlyDoneCard from './MobilePlanOnlyDoneCard';

function makePlanOnlyVm(over: Partial<RaceGroup> = {}): RaceViewModel<string> {
  return makeTestRaceViewModel(
    {
      id: 'm-plan-done',
      mode: 'plan_only',
      prompt: '移动端方案设计',
      cwd: '/repo',
      parentSessionId: 'host-m1',
      stage: 'done',
      outcome: 'delivered',
      delivered: true,
      finalPlan: '## 移动端最终方案\n1. 拆分交互层',
      finalPlanVersion: 1,
      adopt: { strategy: 'adoptA' },
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'codex', modelId: 'gpt-5' },
      },
      sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
      annotations: [],
      repairRound: 0,
      maxRepairRounds: 3,
      createdAt: 1,
      updatedAt: 2,
      ...over,
    },
    {},
    { includeBodies: false },
  );
}

describe('MobilePlanOnlyDoneCard · 手机端 plan_only 完赛三出口', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('Exit ① 忙态接管确认、Exit ② 缓存引用与 Exit ③ build_audit 预填全闭环', async () => {
    const vm = makePlanOnlyVm();
    const handoffRaceToHost = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        reason: 'host_busy_confirm_required',
        hostSessionId: 'host-m1',
        hostStatus: 'running',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 'delivered',
        hostSessionId: 'host-m1',
        userMessageId: 'u-m-1',
      });
    const setRaceFireClone = vi.fn();
    const setRaceFirePrefill = vi.fn();
    const showToast = vi.fn();
    const onQuoteFinalPlan = vi.fn();

    useRemoteStore.setState({
      races: [],
      raceViewModels: { [vm.id]: vm },
      raceArtifacts: { [raceArtifactCacheKey(vm.id, 'finalPlan')]: '## 移动端最终方案\n1. 拆分交互层' },
      handoffRaceToHost,
      setRaceFireClone,
      setRaceFirePrefill,
      showToast,
    } as never);

    await act(async () => {
      root.render(<MobilePlanOnlyDoneCard race={vm} hostAvailable={true} onQuoteFinalPlan={onQuoteFinalPlan} />);
    });

    // Exit ① → 忙态确认 → 二次确认
    const exit1 = container.querySelector('[data-testid="mobile-race-exit-handoff-host"]') as HTMLButtonElement;
    await act(async () => {
      exit1.click();
    });
    const confirmBox = container.querySelector('[data-testid="mobile-race-exit-takeover-confirm"]');
    expect(confirmBox).not.toBeNull();
    const confirmBtn = Array.from(confirmBox!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('中止当前回合'),
    ) as HTMLButtonElement;
    await act(async () => {
      confirmBtn.click();
    });
    expect(handoffRaceToHost).toHaveBeenNthCalledWith(2, { raceId: 'm-plan-done', confirmTakeover: true });
    expect(location.hash).toBe('#session/host-m1');

    // Exit ② → 直接从缓存回传最终方案
    const exit2 = container.querySelector('[data-testid="mobile-race-exit-quote-discuss"]') as HTMLButtonElement;
    await act(async () => {
      exit2.click();
    });
    expect(onQuoteFinalPlan).toHaveBeenCalledWith('## 移动端最终方案\n1. 拆分交互层', expect.any(String), 'finalPlan');

    // Exit ③ → 写入 build_audit 接续预填
    const exit3 = container.querySelector('[data-testid="mobile-race-exit-continue-build"]') as HTMLButtonElement;
    expect(exit3.disabled).toBe(false);
    await act(async () => {
      exit3.click();
    });
    expect(setRaceFirePrefill).toHaveBeenCalledWith(
      expect.objectContaining({
        parentSessionId: 'host-m1',
        mode: 'build_audit',
        sourcePlan: '## 移动端最终方案\n1. 拆分交互层',
        continuation: { fromRaceId: 'm-plan-done', fromPlanVersion: 1 },
        continuationRequestId: expect.any(String),
      }),
    );

    // 宿主已有另一场活跃赛马时禁用 Exit ③
    const activeOther = makePlanOnlyVm({ id: 'm-other-active', stage: 'building', outcome: undefined, delivered: false });
    await act(async () => {
      useRemoteStore.setState({ raceViewModels: { [vm.id]: vm, [activeOther.id]: activeOther } } as never);
    });
    expect((container.querySelector('[data-testid="mobile-race-exit-continue-build"]') as HTMLButtonElement).disabled).toBe(true);
  });
});
