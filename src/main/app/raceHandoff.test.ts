import { describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { RaceGroup } from '@shared/race';
import type { PromptDeliveryResult, RaceResultHandoffState, SessionMeta, UnifiedMessage } from '@shared/types';
import {
  handoffPlanOnlyRaceToHost,
  type RaceHandoffDeps,
  type RaceHandoffSessionPort,
} from './raceHandoff';

function makePlanOnlyDoneGroup(overrides: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'race-plan-1',
    mode: 'plan_only',
    prompt: '设计新模块',
    cwd: '/tmp/repo',
    parentSessionId: 'host-1',
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'codex', modelId: 'gpt-5' },
      auditor: { engine: 'codex', modelId: 'gpt-5' },
    },
    stage: 'done',
    outcome: 'delivered',
    delivered: true,
    sessions: {},
    finalPlan: '## 目标\n实施 A 方案',
    finalPlanVersion: 2,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

function makeHostMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'host-1',
    engine: 'codex',
    title: 'Host',
    cwd: '/tmp/repo',
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...overrides,
  };
}

function makeHarness(opts: {
  group?: RaceGroup | undefined;
  meta?: SessionMeta | undefined;
  messages?: UnifiedMessage[];
  leaseToken?: string | null;
  worktreeBlocking?: boolean;
  activeBg?: boolean;
  dispatching?: boolean;
  cancelling?: boolean;
  onCancel?: () => void;
  promptResult?: PromptDeliveryResult | Error;
} = {}) {
  const order: string[] = [];
  let meta = opts.meta === undefined && !('meta' in opts) ? makeHostMeta() : opts.meta;
  let activeBg = opts.activeBg ?? false;
  let worktreeBlocking = opts.worktreeBlocking ?? false;
  let cancelling = opts.cancelling ?? false;

  const acquireHandoffLease = vi.fn(() => {
    order.push('acquireLease');
    return 'leaseToken' in opts ? opts.leaseToken! : 'lease-tok-1';
  });
  const releaseHandoffLease = vi.fn(() => {
    order.push('releaseLease');
  });
  const cancel = vi.fn(async () => {
    order.push('cancel');
    if (opts.onCancel) {
      opts.onCancel();
    } else if (meta) {
      meta = { ...meta, status: 'idle' };
      activeBg = false;
      cancelling = false;
    }
    return {};
  });
  const clearHostPlanExitRequestId = vi.fn(async () => {
    order.push('clearPlanExit');
  });
  const waitTurnQuiescence = vi.fn(async () => {
    order.push('waitQuiescence');
  });
  const setPlanMode = vi.fn(async (_sid: string, enabled: boolean) => {
    order.push(`setPlanMode:${enabled}`);
    if (meta) meta = { ...meta, planMode: enabled };
    return true;
  });
  const deliverPassiveRaceResultCard = vi.fn(async () => {
    order.push('deliverPassiveCard');
    return true;
  });
  let patchedHandoff: RaceResultHandoffState | undefined;
  const patchRaceResultCardHandoff = vi.fn(
    async (_sid: string, _rid: string, updater: (prev: RaceResultHandoffState | undefined) => RaceResultHandoffState | undefined) => {
      order.push('patchHandoff');
      patchedHandoff = updater({
        handoffId: 'handoff:race-plan-1',
        status: 'pending',
        revision: 1,
        lastConsumedRevision: 0,
        deltaReason: 'initial',
      });
      return true;
    },
  );
  const prompt = vi.fn(async () => {
    order.push('dispatchPrompt');
    if (opts.promptResult instanceof Error) throw opts.promptResult;
    return opts.promptResult ?? { delivered: true };
  });

  const sessions: RaceHandoffSessionPort = {
    metaOf: () => meta,
    getMessages: () => opts.messages ?? [],
    isDispatching: () => opts.dispatching ?? false,
    isCancelling: () => cancelling,
    worktreeOpBlocking: () => worktreeBlocking,
    hasActiveBackgroundWork: () => activeBg,
    waitTurnQuiescence,
    cancel,
    setPlanMode,
    acquireHandoffLease,
    releaseHandoffLease,
    deliverPassiveRaceResultCard,
    patchRaceResultCardHandoff,
    clearHostPlanExitRequestId,
  };
  const group = 'group' in opts ? opts.group : makePlanOnlyDoneGroup();
  const deps: RaceHandoffDeps = {
    race: { get: () => group } as never,
    sessions,
    dispatch: { prompt },
  };
  return {
    deps,
    order,
    getPatchedHandoff: () => patchedHandoff,
    setWorktreeBlocking: (v: boolean) => {
      worktreeBlocking = v;
    },
    setActiveBg: (v: boolean) => {
      activeBg = v;
    },
    setMeta: (m: SessionMeta | undefined) => {
      meta = m;
    },
    mocks: {
      acquireHandoffLease,
      releaseHandoffLease,
      cancel,
      clearHostPlanExitRequestId,
      waitTurnQuiescence,
      setPlanMode,
      deliverPassiveRaceResultCard,
      patchRaceResultCardHandoff,
      prompt,
    },
  };
}

describe('raceHandoff · Exit ① plan_only 交回主对话实施原子闭环', () => {
  it('前置门控严格校验模式、终态、方案非空、宿主可用性与单飞租约', async () => {
    expect(await handoffPlanOnlyRaceToHost(makeHarness({ group: makePlanOnlyDoneGroup({ mode: 'full' }) }).deps, { raceId: 'race-plan-1' })).toEqual({
      ok: false,
      reason: 'race_not_ready',
    });
    expect(await handoffPlanOnlyRaceToHost(makeHarness({ group: makePlanOnlyDoneGroup({ stage: 'judging' }) }).deps, { raceId: 'race-plan-1' })).toEqual({
      ok: false,
      reason: 'race_not_ready',
    });
    expect(await handoffPlanOnlyRaceToHost(makeHarness({ group: makePlanOnlyDoneGroup({ finalPlan: '   ' }) }).deps, { raceId: 'race-plan-1' })).toEqual({
      ok: false,
      reason: 'race_not_ready',
    });
    expect(await handoffPlanOnlyRaceToHost(makeHarness({ meta: undefined }).deps, { raceId: 'race-plan-1' })).toMatchObject({
      ok: false,
      reason: 'host_not_found',
    });
    expect(await handoffPlanOnlyRaceToHost(makeHarness({ meta: makeHostMeta({ archived: true }) }).deps, { raceId: 'race-plan-1' })).toMatchObject({
      ok: false,
      reason: 'host_archived',
    });
    expect(await handoffPlanOnlyRaceToHost(makeHarness({ meta: makeHostMeta({ locked: true }) }).deps, { raceId: 'race-plan-1' })).toMatchObject({
      ok: false,
      reason: 'host_readonly',
    });
    expect(await handoffPlanOnlyRaceToHost(makeHarness({ leaseToken: null }).deps, { raceId: 'race-plan-1' })).toMatchObject({
      ok: false,
      reason: 'lease_busy',
    });
    const wt = makeHarness({ worktreeBlocking: true });
    expect(await handoffPlanOnlyRaceToHost(wt.deps, { raceId: 'race-plan-1' })).toMatchObject({
      ok: false,
      reason: 'worktree_busy',
    });
    expect(wt.mocks.releaseHandoffLease).toHaveBeenCalledWith('host-1', 'lease-tok-1');
  });

  it('宿主忙且未确认接管时返回 host_busy_confirm_required，绝不静默取消或派发，且必释租约', async () => {
    const h = makeHarness({
      meta: makeHostMeta({ status: 'running' }),
      messages: [
        {
          kind: 'permission',
          id: 'p1',
          turnId: 1,
          requestId: 'req-1',
          title: 'Write file',
          options: [],
          createdAt: 1,
        } as unknown as UnifiedMessage,
      ],
    });
    const res = await handoffPlanOnlyRaceToHost(h.deps, { raceId: 'race-plan-1' });
    expect(res).toEqual({
      ok: false,
      reason: 'host_busy_confirm_required',
      hostSessionId: 'host-1',
      hostStatus: 'running',
      hasPendingApproval: true,
    });
    expect(h.mocks.cancel).not.toHaveBeenCalled();
    expect(h.mocks.prompt).not.toHaveBeenCalled();
    expect(h.mocks.releaseHandoffLease).toHaveBeenCalledWith('host-1', 'lease-tok-1');
  });

  it('confirmTakeover 完整执行取消→静默→退出 Plan Mode→先落被动卡→派发内联实施指令→原位标 consumedInline→释放租约', async () => {
    const h = makeHarness({
      meta: makeHostMeta({ status: 'running', planMode: true }),
    });
    const res = await handoffPlanOnlyRaceToHost(h.deps, {
      raceId: 'race-plan-1',
      confirmTakeover: true,
      note: '先跑单测再改代码',
    });
    expect(res).toMatchObject({
      ok: true,
      status: 'delivered',
      hostSessionId: 'host-1',
    });
    expect(h.order).toEqual([
      'acquireLease',
      'cancel',
      'clearPlanExit',
      'waitQuiescence',
      'setPlanMode:false',
      'deliverPassiveCard',
      'dispatchPrompt',
      'patchHandoff',
      'releaseLease',
    ]);
    expect(h.mocks.deliverPassiveRaceResultCard).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'host-1', raceId: 'race-plan-1', immediate: true }),
    );
    expect(h.mocks.prompt).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'host-1',
        origin: 'user',
        ack: 'dispatch',
        raceHandoffEligible: false,
        handoffLeaseToken: 'lease-tok-1',
      }),
    );
    const sentText = (h.mocks.prompt.mock.calls[0] as unknown as [{ text: string }])[0].text;
    expect(sentText).toContain('实施 A 方案');
    expect(sentText).toContain('先跑单测再改代码');
    expect(h.getPatchedHandoff()).toMatchObject({
      status: 'consumed',
      consumedInline: true,
      lastConsumedRevision: 1,
    });
  });

  it('静默复核未达标（仍在 running 或后台任务仍在跑）拒绝派发并必释租约', async () => {
    const stuckRunning = makeHarness({
      meta: makeHostMeta({ status: 'running' }),
      onCancel: () => {
        // 模拟取消后宿主仍未退出 running
      },
    });
    expect(
      await handoffPlanOnlyRaceToHost(stuckRunning.deps, { raceId: 'race-plan-1', confirmTakeover: true }),
    ).toMatchObject({ ok: false, reason: 'quiescence_timeout' });
    expect(stuckRunning.mocks.prompt).not.toHaveBeenCalled();
    expect(stuckRunning.mocks.releaseHandoffLease).toHaveBeenCalledTimes(1);

    const stuckBg = makeHarness({
      meta: makeHostMeta({ status: 'idle' }),
      activeBg: true,
      onCancel: () => {
        // 模拟取消后后台任务仍未结束
      },
    });
    expect(
      await handoffPlanOnlyRaceToHost(stuckBg.deps, { raceId: 'race-plan-1', confirmTakeover: true }),
    ).toMatchObject({ ok: false, reason: 'background_work_active' });
    expect(stuckBg.mocks.prompt).not.toHaveBeenCalled();
    expect(stuckBg.mocks.releaseHandoffLease).toHaveBeenCalledTimes(1);
  });

  it('Step ② 派发失败或抛错时被动卡保持 pending（绝不调用 patchHandoff），且租约必释', async () => {
    const rejected = makeHarness({ promptResult: { delivered: false, reason: 'aborted' } });
    expect(await handoffPlanOnlyRaceToHost(rejected.deps, { raceId: 'race-plan-1' })).toMatchObject({
      ok: false,
      reason: 'dispatch_failed',
    });
    expect(rejected.mocks.deliverPassiveRaceResultCard).toHaveBeenCalledTimes(1);
    expect(rejected.mocks.patchRaceResultCardHandoff).not.toHaveBeenCalled();
    expect(rejected.mocks.releaseHandoffLease).toHaveBeenCalledTimes(1);

    const threw = makeHarness({ promptResult: new Error('engine crashed') });
    expect(await handoffPlanOnlyRaceToHost(threw.deps, { raceId: 'race-plan-1' })).toMatchObject({
      ok: false,
      reason: 'dispatch_failed',
      error: 'engine crashed',
    });
    expect(threw.mocks.patchRaceResultCardHandoff).not.toHaveBeenCalled();
    expect(threw.mocks.releaseHandoffLease).toHaveBeenCalledTimes(1);
  });
});
