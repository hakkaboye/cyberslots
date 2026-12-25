/**
 * @vitest-environment jsdom
 *
 * tailWindowSync 共享编排层单测：
 *  - buildTailRefreshRequest 区分常规节流刷新与全量刷新，支持 minStart 跳过种子与 Wave 2 overlay；
 *  - computeProtectedPrefixIds 在拆批未完 / 旧桌面不支持 refreshIds / 超配额时精准保护 prefix overlay；
 *  - canRunInvalidatedRefetch 在页面 hidden 时直接阻断后台空跑；
 *  - runSessionTailRefreshSync 覆盖：常规刷新合并到在途 fullRefresh 首包、常规刷新不打断在途拆批续拉、
 *    reqSeq 乱序旧回包丢弃、以及逐批 onlyMessageIds 水位收敛。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const testDirtyCutoffs = new Map<string, number>();
let testStaleResumeAt: number | undefined;

vi.mock('../rpc/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../rpc/client')>();
  return {
    ...actual,
    readClientSessionDirtyCutoff: (c: Parameters<typeof actual.readClientSessionDirtyCutoff>[0], sid: string | undefined) =>
      (sid ? testDirtyCutoffs.get(sid) : undefined) ?? actual.readClientSessionDirtyCutoff(c, sid),
    consumeClientSessionDirtyCutoff: (
      c: Parameters<typeof actual.consumeClientSessionDirtyCutoff>[0],
      sid: string | undefined,
      cutoff: number | undefined,
    ) => {
      if (sid && cutoff !== undefined && testDirtyCutoffs.get(sid) === cutoff) {
        testDirtyCutoffs.delete(sid);
      }
      actual.consumeClientSessionDirtyCutoff(c, sid, cutoff);
    },
    readClientStaleResumeAt: (c: Parameters<typeof actual.readClientStaleResumeAt>[0]) =>
      testStaleResumeAt ?? actual.readClientStaleResumeAt(c),
  };
});

import type { RpcClient } from '../rpc/client';
import type { RemoteMessage } from '../rpc/protocol';
import { windowFromTail, type MessageWindow } from '../pages/messageWindow';
import { applyTaskProgressEvent, taskProgressKey, type TaskProgressMap } from './taskProgressOverlay';
import {
  applyStoreTaskProgressReconcile,
  buildTailRefreshRequest,
  canRunInvalidatedRefetch,
  computeProtectedPrefixIds,
  createTailSyncControlState,
  drainTailRefreshBatches,
  runSessionTailRefreshSync,
  staleCutoffForAuthoritativeFetch,
} from './tailWindowSync';

const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
function setVis(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
}

afterEach(() => {
  testDirtyCutoffs.clear();
  testStaleResumeAt = undefined;
  if (origVis) Object.defineProperty(document, 'visibilityState', origVis);
  else Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});

describe('tailWindowSync 共享尾窗对账编排', () => {
  it('buildTailRefreshRequest：空/全定态返回 {}；活跃卡与 Wave 2 overlay 按 fullRefresh 分流，minStart 跳过种子', () => {
    const seedLive: RemoteMessage = {
      kind: 'tool_call',
      id: 'm-seed',
      turnId: 0,
      title: 'Seed',
      toolKind: 'other',
      status: 'in_progress',
      createdAt: 0,
    };
    const settledWave1: RemoteMessage = {
      kind: 'tool_call',
      id: 'm-w2',
      turnId: 1,
      title: 'Wave2',
      toolKind: 'other',
      status: 'completed',
      task: { subagent: { wave: 1 } },
      createdAt: 1,
    };
    const live: RemoteMessage = {
      kind: 'tool_call',
      id: 'm-live',
      turnId: 1,
      title: 'Subagent',
      toolKind: 'other',
      status: 'in_progress',
      createdAt: 2,
    };

    expect(buildTailRefreshRequest(undefined, {}, 's1', false)).toEqual({});
    expect(buildTailRefreshRequest(windowFromTail('s1', 1, [settledWave1]), {}, 's1', false)).toEqual({});

    const overlays = applyTaskProgressEvent({}, { sessionId: 's1', messageId: 'm-w2', status: 'in_progress', wave: 2 }, 10);
    const win = windowFromTail('s1', 3, [seedLive, settledWave1, live]);
    expect(buildTailRefreshRequest(win, overlays, 's1', false, { minStart: 1 })).toEqual({
      refreshIds: ['m-live', 'm-w2'],
      refreshSettledOnly: true,
    });
    expect(buildTailRefreshRequest(win, overlays, 's1', true, { minStart: 1 })).toEqual({
      refreshIds: ['m-live', 'm-w2'],
    });
  });

  it('computeProtectedPrefixIds 精准保护旧桌面、拆批未拉回项与超配额项，放行已刷新与服务端确认删除项', () => {
    const items: RemoteMessage[] = [
      { kind: 'tool_call', id: 'c1', turnId: 1, title: 'c1', toolKind: 'other', status: 'in_progress', createdAt: 1 },
      { kind: 'tool_call', id: 'c2', turnId: 1, title: 'c2', toolKind: 'other', status: 'in_progress', createdAt: 2 },
      { kind: 'tool_call', id: 'c-deleted', turnId: 1, title: 'cd', toolKind: 'other', status: 'in_progress', createdAt: 3 },
      { kind: 'tool_call', id: 'c-over32', turnId: 1, title: 'co', toolKind: 'other', status: 'in_progress', createdAt: 4 },
      { kind: 'text', id: 'tail-1', turnId: 2, text: 't', streaming: false, createdAt: 5 },
    ];
    const win = windowFromTail('s1', items.length, items);

    // 新桌面拆批：c1 已刷新，c-deleted 已请求且不在 remaining -> 均放行；c2 在 remaining、c-over32 未请求 -> 保护
    const protSplit = computeProtectedPrefixIds({
      window: win,
      items: [items[4]!],
      refreshed: [items[0]!],
      remainingRefreshIds: ['c2'],
      requestedRefreshIds: ['c1', 'c2', 'c-deleted'],
    });
    expect([...(protSplit ?? [])].sort()).toEqual(['c-over32', 'c2']);

    // 旧桌面忽略 refreshIds（refreshed === undefined）：除 tail-1 外全部前缀均受保护
    const protLegacy = computeProtectedPrefixIds({
      window: win,
      items: [items[4]!],
      refreshed: undefined,
      remainingRefreshIds: undefined,
      requestedRefreshIds: ['c1', 'c2'],
    });
    expect([...(protLegacy ?? [])].sort()).toEqual(['c-deleted', 'c-over32', 'c1', 'c2']);
  });

  it('canRunInvalidatedRefetch 与 staleCutoffForAuthoritativeFetch 边界正确', () => {
    setVis('visible');
    expect(canRunInvalidatedRefetch(0)).toBe(false);
    expect(canRunInvalidatedRefetch(1, true)).toBe(false);
    expect(canRunInvalidatedRefetch(1, false)).toBe(true);

    setVis('hidden');
    expect(canRunInvalidatedRefetch(1, false)).toBe(false);

    const fakeClient = {} as RpcClient;
    expect(staleCutoffForAuthoritativeFetch(fakeClient, false)).toBeUndefined();
    expect(staleCutoffForAuthoritativeFetch(fakeClient, true)).toBeUndefined();
  });

  it('applyStoreTaskProgressReconcile 无变更原引用返回，支持 staleBeforeMs + excludeMessageIds 精准保护', () => {
    let map = applyTaskProgressEvent({}, { sessionId: 's1', messageId: 'm1', status: 'in_progress', line: 'old1' }, 100);
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'm2', status: 'in_progress', line: 'old2' }, 100);
    let state: { taskProgressByKey: TaskProgressMap } = { taskProgressByKey: map };
    const setState = vi.fn((updater: (s: typeof state) => typeof state | { taskProgressByKey: TaskProgressMap }) => {
      const res = updater(state);
      state = res === state ? state : { ...state, ...res };
    });

    const before = state.taskProgressByKey;
    applyStoreTaskProgressReconcile(setState, 's1', [
      { kind: 'text', id: 't1', turnId: 1, text: 'hi', streaming: false, createdAt: 1 },
    ]);
    expect(state.taskProgressByKey).toBe(before);

    // 传入 staleBeforeMs=200 且排除 m2：仅清 m1，保留尚未续拉的 m2
    applyStoreTaskProgressReconcile(setState, 's1', [], [], {
      staleBeforeMs: 200,
      excludeMessageIds: new Set(['m2']),
    });
    expect(state.taskProgressByKey[taskProgressKey('s1', 'm1')]).toBeUndefined();
    expect(state.taskProgressByKey[taskProgressKey('s1', 'm2')]).toBeDefined();
  });

  it('runSessionTailRefreshSync：常规刷新复用在途 fullRefresh 首包且不掐断拆批续拉；乱序旧回包被丢弃', async () => {
    setVis('visible');
    const c1: RemoteMessage = { kind: 'tool_call', id: 'c1', turnId: 1, title: 'C1', toolKind: 'other', status: 'in_progress', createdAt: 1 };
    const c2: RemoteMessage = { kind: 'tool_call', id: 'c2', turnId: 1, title: 'C2', toolKind: 'other', status: 'in_progress', createdAt: 2 };
    const t1: RemoteMessage = { kind: 'text', id: 't1', turnId: 2, text: 'tail1', streaming: false, createdAt: 3 };
    const t2: RemoteMessage = { kind: 'text', id: 't2', turnId: 2, text: 'tail2', streaming: false, createdAt: 4 };
    let win: MessageWindow = windowFromTail('s1', 3, [c1, c2, t1]);
    let state: { taskProgressByKey: TaskProgressMap } = {
      taskProgressByKey: applyTaskProgressEvent(
        applyTaskProgressEvent({}, { sessionId: 's1', messageId: 'c1', status: 'in_progress' }, 10),
        { sessionId: 's1', messageId: 'c2', status: 'in_progress' },
        10,
      ),
    };
    const control = createTailSyncControlState();
    const headDefer = Promise.withResolvers<unknown>();
    const batch2Defer = Promise.withResolvers<unknown>();
    const calls: Array<Record<string, unknown>> = [];
    const fakeClient = {
      call: vi.fn((_m: string, params: Record<string, unknown>) => {
        calls.push(params);
        if (calls.length === 1) return headDefer.promise; // fullRefresh head
        if (calls.length === 2) return batch2Defer.promise; // drain batch 2 (c2)
        return Promise.resolve({ total: 4, items: [t2], refreshed: [] }); // routine tail refresh during drain
      }),
    } as unknown as RpcClient;

    const runSync = (fullRefresh: boolean) =>
      runSessionTailRefreshSync({
        client: fakeClient,
        sessionId: 's1',
        limit: 1,
        fullRefresh,
        coalesceWithFullHead: true,
        control,
        getWindow: () => win,
        getState: () => state,
        setState: (updater) => {
          const next = updater(state);
          state = next === state ? state : { ...state, ...next };
        },
        isAlive: () => true,
        enqueueWindowUpdate: async (mutate) => {
          const next = mutate(win);
          if (!next) return false;
          win = next;
          return true;
        },
        onPrimaryResult: () => true,
      });

    // 1. fullRefresh 首包在途时，150ms dirtySessionIds 常规刷新直接复用首包（不发重复 RPC）
    const pFull = runSync(true);
    const pCoalesced = runSync(false);
    expect(calls).toHaveLength(1);

    headDefer.resolve({
      total: 3,
      items: [t1],
      refreshed: [{ ...c1, status: 'completed' }],
      remainingRefreshIds: ['c2'],
    });
    expect(await pCoalesced).toBe(true);
    // 此时 fullRefresh 已进入 drain batch 2；再触发一次常规刷新，绝不得打断 batch 2！
    await Promise.resolve();
    const pRoutineDuringDrain = runSync(false);
    expect(await pRoutineDuringDrain).toBe(true);
    expect(win.items.at(-1)?.id).toBe('t2');

    // 完成 batch 2：c2 照常原地更新且清旧 overlay
    batch2Defer.resolve({
      total: 4,
      items: [t2],
      refreshed: [{ ...c2, status: 'completed' }],
    });
    expect(await pFull).toBe(true);
    expect(win.items.find((m) => m.id === 'c1')).toMatchObject({ status: 'completed' });
    expect(win.items.find((m) => m.id === 'c2')).toMatchObject({ status: 'completed' });
    expect(state.taskProgressByKey).toEqual({});
  });

  it('drainTailRefreshBatches 在 enabled=false 时零请求，enabled=true 时串行交付全部剩余批次', async () => {
    const fetchBatch = vi.fn(async (ids: readonly string[]) => ({
      refreshed: [{ kind: 'text', id: ids[0]!, turnId: 1, text: 'ok', streaming: false, createdAt: 1 } as RemoteMessage],
      remainingRefreshIds: ids.slice(1),
    }));
    const delivered: string[] = [];

    await drainTailRefreshBatches({
      enabled: false,
      remainingRefreshIds: ['a', 'b'],
      fetchBatch,
      onBatch: (b) => {
        delivered.push(...b.map((m) => m.id));
      },
      shouldAbort: () => false,
    });
    expect(fetchBatch).not.toHaveBeenCalled();

    await drainTailRefreshBatches({
      enabled: true,
      remainingRefreshIds: ['a', 'b'],
      fetchBatch,
      onBatch: (b) => {
        delivered.push(...b.map((m) => m.id));
      },
      shouldAbort: () => false,
    });
    expect(fetchBatch).toHaveBeenCalledTimes(2);
    expect(delivered).toEqual(['a', 'b']);
  });

  it('真乱序回包与 fullRefresh 首包失败：旧 req1 晚归不覆写 req2 新窗；首包 reject 释放 fullHeadPromise 且后续刷新可恢复', async () => {
    setVis('visible');
    const m1: RemoteMessage = { kind: 'text', id: 'm1', turnId: 1, text: 'old-tail', streaming: false, createdAt: 1 };
    const m2: RemoteMessage = { kind: 'text', id: 'm2', turnId: 2, text: 'new-tail', streaming: false, createdAt: 2 };
    let win: MessageWindow = windowFromTail('s1', 1, [m1]);
    let state: { taskProgressByKey: TaskProgressMap } = { taskProgressByKey: {} };
    const control = createTailSyncControlState();

    const req1Defer = Promise.withResolvers<unknown>();
    const req2Defer = Promise.withResolvers<unknown>();
    const failHeadDefer = Promise.withResolvers<unknown>();
    let callIdx = 0;
    const fakeClient = {
      call: vi.fn(() => {
        callIdx += 1;
        if (callIdx === 1) return req1Defer.promise;
        if (callIdx === 2) return req2Defer.promise;
        if (callIdx === 3) return failHeadDefer.promise;
        return Promise.resolve({ total: 3, items: [{ ...m2, id: 'm3', text: 'recovered' }] });
      }),
    } as unknown as RpcClient;

    const runSync = (opts: { fullRefresh: boolean; coalesceWithFullHead?: boolean; allowDrain?: boolean }) =>
      runSessionTailRefreshSync({
        client: fakeClient,
        sessionId: 's1',
        limit: 1,
        fullRefresh: opts.fullRefresh,
        coalesceWithFullHead: opts.coalesceWithFullHead ?? true,
        allowDrain: opts.allowDrain,
        control,
        getWindow: () => win,
        getState: () => state,
        setState: (updater) => {
          const next = updater(state);
          state = next === state ? state : { ...state, ...next };
        },
        isAlive: () => true,
        enqueueWindowUpdate: async (mutate) => {
          const next = mutate(win);
          if (!next) return false;
          win = next;
          return true;
        },
        onPrimaryResult: () => true,
      });

    // ① 两个非合并请求并发：req2 先落 m2，较慢的 req1 晚归绝不倒覆回 m1
    const p1 = runSync({ fullRefresh: false, coalesceWithFullHead: false, allowDrain: false });
    const p2 = runSync({ fullRefresh: false, coalesceWithFullHead: false, allowDrain: false });
    req2Defer.resolve({ total: 2, items: [m2] });
    expect(await p2).toBe(true);
    req1Defer.resolve({ total: 1, items: [m1] });
    expect(await p1).toBe(false); // 乱序旧包且 allowDrain=false 返回 false
    expect(win.items.map((x) => x.id)).toEqual(['m1', 'm2']);
    expect(win.total).toBe(2);

    // ② fullRefresh 首包 reject：合并等待的常规刷新 resolve(false)，fullHeadPromise 清空，下一次刷新正常落地
    const pFailFull = runSync({ fullRefresh: true });
    const pWaiter = runSync({ fullRefresh: false, coalesceWithFullHead: true });
    expect(control.fullHeadPromise).not.toBeNull();
    failHeadDefer.reject(new Error('network down'));
    expect(await pFailFull).toBe(false);
    expect(await pWaiter).toBe(false);
    expect(control.fullHeadPromise).toBeNull();

    expect(await runSync({ fullRefresh: false })).toBe(true);
    expect(win.items.at(-1)?.id).toBe('m3');
  });

  it('并发 expectId 常规刷新抢跑不吞 fullRefresh 前缀刷新与续拉；慢 drain 批次不倒覆新终态卡且空 handledIds 不误剪 overlay', async () => {
    setVis('visible');
    const c1: RemoteMessage = { kind: 'tool_call', id: 'c1', turnId: 1, title: 'C1', toolKind: 'other', status: 'in_progress', createdAt: 1 };
    const c2: RemoteMessage = { kind: 'tool_call', id: 'c2', turnId: 1, title: 'C2', toolKind: 'other', status: 'in_progress', createdAt: 2 };
    const c3: RemoteMessage = { kind: 'tool_call', id: 'c3', turnId: 1, title: 'C3', toolKind: 'other', status: 'in_progress', createdAt: 3 };
    const tOld: RemoteMessage = { kind: 'text', id: 't-old', turnId: 2, text: 'old', streaming: false, createdAt: 4 };
    const tSent: RemoteMessage = { kind: 'text', id: 't-sent', turnId: 3, text: 'sent', streaming: false, createdAt: 5 };
    let win: MessageWindow = windowFromTail('s1', 4, [c1, c2, c3, tOld]);
    let state: { taskProgressByKey: TaskProgressMap } = {
      taskProgressByKey: applyTaskProgressEvent(
        applyTaskProgressEvent(
          applyTaskProgressEvent({}, { sessionId: 's1', messageId: 'c1', status: 'in_progress' }, 10),
          { sessionId: 's1', messageId: 'c2', status: 'in_progress' },
          10,
        ),
        { sessionId: 's1', messageId: 'c3', status: 'in_progress' },
        10,
      ),
    };
    const control = createTailSyncControlState();
    const f1Defer = Promise.withResolvers<unknown>();
    const r2Defer = Promise.withResolvers<unknown>();
    const drainDefer = Promise.withResolvers<unknown>();
    const r3DuringDrainDefer = Promise.withResolvers<unknown>();
    let step = 0;
    const fakeClient = {
      call: vi.fn(() => {
        step += 1;
        if (step === 1) return f1Defer.promise; // F1 (fullRefresh)
        if (step === 2) return r2Defer.promise; // R2 (expectId, faster)
        if (step === 3) return drainDefer.promise; // F1 drain batch (c2, c3)
        return r3DuringDrainDefer.promise; // R3 settles c2 during slow drain
      }),
    } as unknown as RpcClient;

    const runSync = (opts: { fullRefresh: boolean; coalesceWithFullHead?: boolean; allowDrain?: boolean }) =>
      runSessionTailRefreshSync({
        client: fakeClient,
        sessionId: 's1',
        limit: 1,
        fullRefresh: opts.fullRefresh,
        coalesceWithFullHead: opts.coalesceWithFullHead ?? true,
        allowDrain: opts.allowDrain,
        control,
        getWindow: () => win,
        getState: () => state,
        setState: (updater) => {
          const next = updater(state);
          state = next === state ? state : { ...state, ...next };
        },
        isAlive: () => true,
        enqueueWindowUpdate: async (mutate) => {
          const next = mutate(win);
          if (!next) return false;
          win = next;
          return true;
        },
        onPrimaryResult: () => true,
      });

    // F1(reqSeq=1) 与 R2(reqSeq=2, expectId) 并发；R2 抢先落 t-sent 与 c1=completed
    const pF1 = runSync({ fullRefresh: true });
    const pR2 = runSync({ fullRefresh: false, coalesceWithFullHead: false, allowDrain: false });
    r2Defer.resolve({ total: 5, items: [tSent], refreshed: [{ ...c1, status: 'completed' }] });
    await pR2;
    expect(win.items.at(-1)?.id).toBe('t-sent');
    expect(win.items.find((m) => m.id === 'c1')).toMatchObject({ status: 'completed' });

    // F1 晚归（携旧 c1=in_progress、新 c2/c3 放 remainingRefreshIds）：
    // 绝不覆写 t-sent 或倒退 c1，仍启动 drain 拉 c2/c3
    f1Defer.resolve({
      total: 4,
      items: [tOld],
      refreshed: [{ ...c1, status: 'in_progress' }],
      remainingRefreshIds: ['c2', 'c3'],
    });
    for (let i = 0; i < 10 && step < 3; i += 1) await Promise.resolve();
    expect(step).toBe(3);
    expect(win.items.at(-1)?.id).toBe('t-sent');
    expect(win.items.find((m) => m.id === 'c1')).toMatchObject({ status: 'completed' });

    // 慢 drain(batchSeq=3) 在途期间，R3(reqSeq=4) 抢先将 c2 结算为 completed
    const pR3 = runSync({ fullRefresh: false });
    r3DuringDrainDefer.resolve({ total: 5, items: [tSent], refreshed: [{ ...c2, status: 'completed' }] });
    await pR3;
    expect(win.items.find((m) => m.id === 'c2')).toMatchObject({ status: 'completed' });

    // 慢 drain 到达携旧 c2=in_progress 与最新 c3=completed：c2 必须保持 completed 不倒退，c3 原地更新
    drainDefer.resolve({
      total: 5,
      items: [tSent],
      refreshed: [{ ...c2, status: 'in_progress' }, { ...c3, status: 'completed' }],
    });
    expect(await pF1).toBe(true);
    expect(win.items.find((m) => m.id === 'c2')).toMatchObject({ status: 'completed' });
    expect(win.items.find((m) => m.id === 'c3')).toMatchObject({ status: 'completed' });
    expect(control.activeDrains).toBe(0);
    expect(control.itemUpdatedSeq.size).toBe(0);

    // 防御性检验：当 drain 批次返回的 batch 非空但 handledIds 为空时，不得退化为无保护整会话 staleBeforeMs 误剪
    const protectedState: { taskProgressByKey: TaskProgressMap } = {
      taskProgressByKey: applyTaskProgressEvent({}, { sessionId: 's1', messageId: 'c-protected', status: 'in_progress' }, 5),
    };
    const oddControl = createTailSyncControlState();
    let oddCalls = 0;
    const oddClient = {
      call: vi.fn(() => {
        oddCalls += 1;
        if (oddCalls === 1) {
          return Promise.resolve({
            total: 4,
            items: [tSent],
            refreshed: [],
            remainingRefreshIds: ['c-odd'],
          });
        }
        // 模拟异常响应：返回了 refreshed，但 remainingRefreshIds 仍保留 'c-odd' 导致 handledIds 为空
        return Promise.resolve({
          total: 4,
          items: [tSent],
          refreshed: [{ ...c1, status: 'in_progress' }],
          remainingRefreshIds: ['c-odd'],
        });
      }),
    } as unknown as RpcClient;
    let oddWin = windowFromTail('s1', 4, [c1, { ...c2, id: 'c-protected' }, { ...c3, id: 'c-odd' }, tSent]);
    await runSessionTailRefreshSync({
      client: oddClient,
      sessionId: 's1',
      limit: 1,
      fullRefresh: true,
      control: oddControl,
      getWindow: () => oddWin,
      getState: () => protectedState,
      setState: (updater) => {
        const next = updater(protectedState);
        if (next !== protectedState) protectedState.taskProgressByKey = next.taskProgressByKey;
      },
      isAlive: () => true,
      enqueueWindowUpdate: async (mutate) => {
        const next = mutate(oddWin);
        if (!next) return false;
        oddWin = next;
        return true;
      },
      onPrimaryResult: () => true,
    });
    expect(protectedState.taskProgressByKey[taskProgressKey('s1', 'c-protected')]).toBeDefined();
  });

  it('带真实 dirtyCutoff 唤醒时：在途首包与拆批期同水位常规刷新不自升级不掐断续拉；更高新水位则正常升级取代', async () => {
    setVis('visible');
    const c1: RemoteMessage = { kind: 'tool_call', id: 'c1', turnId: 1, title: 'C1', toolKind: 'other', status: 'in_progress', createdAt: 1 };
    const c2: RemoteMessage = { kind: 'tool_call', id: 'c2', turnId: 1, title: 'C2', toolKind: 'other', status: 'in_progress', createdAt: 2 };
    const t1: RemoteMessage = { kind: 'text', id: 't1', turnId: 2, text: 't1', streaming: false, createdAt: 3 };
    const t2: RemoteMessage = { kind: 'text', id: 't2', turnId: 2, text: 't2', streaming: false, createdAt: 4 };
    let win: MessageWindow = windowFromTail('s1', 3, [c1, c2, t1]);
    let state: { taskProgressByKey: TaskProgressMap } = {
      taskProgressByKey: applyTaskProgressEvent({}, { sessionId: 's1', messageId: 'c2', status: 'in_progress' }, 500),
    };
    const control = createTailSyncControlState();
    const headDefer = Promise.withResolvers<unknown>();
    const drainDefer = Promise.withResolvers<unknown>();
    const newFullDefer = Promise.withResolvers<unknown>();
    const paramsLog: Array<Record<string, unknown>> = [];
    const fakeClient = {
      call: vi.fn((_method: string, params: Record<string, unknown>) => {
        paramsLog.push(params);
        if (paramsLog.length === 1) return headDefer.promise;
        if (paramsLog.length === 2) return drainDefer.promise;
        if (paramsLog.length === 3) {
          return Promise.resolve({ total: 4, items: [t2], refreshed: [] });
        }
        return newFullDefer.promise;
      }),
    } as unknown as RpcClient;

    const runSync = (fullRefresh: boolean) =>
      runSessionTailRefreshSync({
        client: fakeClient,
        sessionId: 's1',
        limit: 1,
        fullRefresh,
        coalesceWithFullHead: true,
        allowDrain: true,
        control,
        getWindow: () => win,
        getState: () => state,
        setState: (updater) => {
          const next = updater(state);
          state = next === state ? state : { ...state, ...next };
        },
        isAlive: () => true,
        enqueueWindowUpdate: async (mutate) => {
          const next = mutate(win);
          if (!next) return false;
          win = next;
          return true;
        },
        onPrimaryResult: () => true,
      });

    // 模拟锁屏唤醒写入 dirtyCutoff=1000，随后 useForeground 启动 F1，150ms 后 invalidate 触发常规 R2
    testDirtyCutoffs.set('s1', 1000);
    const pF1 = runSync(true);
    const pR2 = runSync(false);
    // R2 读到同水位 1000，已被 F1 覆盖：必须合并到 fullHeadPromise，不打重复全量 RPC
    expect(paramsLog).toHaveLength(1);
    expect(paramsLog[0]).not.toHaveProperty('refreshSettledOnly');

    headDefer.resolve({
      total: 3,
      items: [t1],
      refreshed: [{ ...c1, status: 'completed' }],
      remainingRefreshIds: ['c2'],
    });
    expect(await pR2).toBe(true);
    await Promise.resolve();
    expect(paramsLog).toHaveLength(2); // F1 已进入 drain batch(c2)

    // 拆批续拉在途期间 dirtyCutoff=1000 仍未消费：再触发常规 R3，必须保持 refreshSettledOnly: true 且不递增 drainSeq
    const drainSeqBefore = control.drainSeq;
    const pR3 = runSync(false);
    expect(await pR3).toBe(true);
    expect(control.drainSeq).toBe(drainSeqBefore);
    expect(paramsLog[2]).toMatchObject({ refreshSettledOnly: true });

    // 完成 F1 拆批：c2 原地收敛，dirtyCutoff=1000 被消费
    drainDefer.resolve({ total: 4, items: [t2], refreshed: [{ ...c2, status: 'completed' }] });
    expect(await pF1).toBe(true);
    expect(win.items.find((m) => m.id === 'c2')).toMatchObject({ status: 'completed' });
    expect(testDirtyCutoffs.get('s1')).toBeUndefined();

    // 若随后出现更高的新水位 2000，且此时无覆盖或在途只覆盖了更低水位，常规刷新会升级全量对账
    testDirtyCutoffs.set('s1', 2000);
    const pUpgrade = runSync(false);
    expect(paramsLog).toHaveLength(4);
    expect(paramsLog[3]).not.toHaveProperty('refreshSettledOnly');
    newFullDefer.resolve({ total: 4, items: [t2], refreshed: [] });
    expect(await pUpgrade).toBe(true);
    expect(testDirtyCutoffs.get('s1')).toBeUndefined();
  });

  it('supersededByNewerReq 保住 F1 safeItems 中未被抢先包更新的 prefix 卡，慢常规刷新不倒覆更快 drain 终态卡', async () => {
    setVis('visible');
    const m50Old: RemoteMessage = { kind: 'tool_call', id: 'm50', turnId: 1, title: 'M50', toolKind: 'other', status: 'in_progress', createdAt: 1 };
    const m51Old: RemoteMessage = { kind: 'text', id: 'm51', turnId: 1, text: 'm51-old', streaming: false, createdAt: 2 };
    const m52Old: RemoteMessage = { kind: 'text', id: 'm52', turnId: 1, text: 'm52-old', streaming: false, createdAt: 3 };
    const m51New: RemoteMessage = { ...m51Old, text: 'm51-new' };
    const m52New: RemoteMessage = { ...m52Old, text: 'm52-new' };
    const m53: RemoteMessage = { kind: 'text', id: 'm53', turnId: 2, text: 'm53', streaming: false, createdAt: 4 };
    let win: MessageWindow = windowFromTail('s1', 3, [m50Old, m51Old, m52Old]);
    let state: { taskProgressByKey: TaskProgressMap } = {
      taskProgressByKey: applyTaskProgressEvent({}, { sessionId: 's1', messageId: 'm50', status: 'in_progress', line: 'stale' }, 50),
    };
    const control = createTailSyncControlState();
    const f1Defer = Promise.withResolvers<unknown>();
    const r2Defer = Promise.withResolvers<unknown>();
    let n = 0;
    const fakeClient = {
      call: vi.fn(() => {
        n += 1;
        return n === 1 ? f1Defer.promise : r2Defer.promise;
      }),
    } as unknown as RpcClient;

    const runSync = (opts: { fullRefresh: boolean; coalesceWithFullHead?: boolean; allowDrain?: boolean }) =>
      runSessionTailRefreshSync({
        client: fakeClient,
        sessionId: 's1',
        limit: 3,
        fullRefresh: opts.fullRefresh,
        coalesceWithFullHead: opts.coalesceWithFullHead ?? true,
        allowDrain: opts.allowDrain,
        control,
        getWindow: () => win,
        getState: () => state,
        setState: (updater) => {
          const next = updater(state);
          state = next === state ? state : { ...state, ...next };
        },
        isAlive: () => true,
        enqueueWindowUpdate: async (mutate) => {
          const next = mutate(win);
          if (!next) return false;
          win = next;
          return true;
        },
        onPrimaryResult: () => true,
      });

    // ① P1-2：F1(reqSeq=1) 与 expectId R2(reqSeq=2) 并发；R2 抢先提交 [m51New, m52New, m53]，m50 滑入 prefix
    testDirtyCutoffs.set('s1', 100);
    const pF1 = runSync({ fullRefresh: true });
    const pR2 = runSync({ fullRefresh: false, coalesceWithFullHead: false, allowDrain: false });
    r2Defer.resolve({ total: 4, items: [m51New, m52New, m53], refreshed: [] });
    await pR2;
    expect(win.items.find((m) => m.id === 'm50')).toMatchObject({ status: 'in_progress' });

    // F1 晚归：m50 已在 F1.items 中更新为 completed（因此服务端 F1.refreshed 为空）
    f1Defer.resolve({
      total: 3,
      items: [{ ...m50Old, status: 'completed' }, m51Old, m52Old],
      refreshed: [],
    });
    expect(await pF1).toBe(true);
    expect(win.items.find((m) => m.id === 'm50')).toMatchObject({ status: 'completed' });
    expect(win.items.find((m) => m.id === 'm51')).toMatchObject({ text: 'm51-new' });
    expect(win.items.find((m) => m.id === 'm53')).toMatchObject({ text: 'm53' });
    expect(state.taskProgressByKey[taskProgressKey('s1', 'm50')]).toBeUndefined();
    expect(testDirtyCutoffs.get('s1')).toBeUndefined();

    // ② P1-3：慢常规刷新 R(reqSeq=3) 在 drain 期间发出，更快 Batch2(seq=4) 落 c6=completed 并结束 drain；
    //    随后慢 R 晚归携旧 c6=in_progress（无论在 items 还是 refreshed 中），均不得倒覆 c6
    const c6Old: RemoteMessage = { kind: 'tool_call', id: 'c6', turnId: 3, title: 'C6', toolKind: 'other', status: 'in_progress', createdAt: 5 };
    const tTail: RemoteMessage = { kind: 'text', id: 't-tail', turnId: 3, text: 'tail', streaming: false, createdAt: 6 };
    let win2 = windowFromTail('s1', 2, [c6Old, tTail]);
    let state2: { taskProgressByKey: TaskProgressMap } = { taskProgressByKey: {} };
    const ctrl2 = createTailSyncControlState();
    const b1Defer = Promise.withResolvers<unknown>();
    const slowRDefer = Promise.withResolvers<unknown>();
    const b2Defer = Promise.withResolvers<unknown>();
    let step = 0;
    const client2 = {
      call: vi.fn(() => {
        step += 1;
        if (step === 1) {
          return Promise.resolve({ total: 2, items: [tTail], refreshed: [], remainingRefreshIds: ['c-x', 'c6'] });
        }
        if (step === 2) return b1Defer.promise; // Batch 1 (seq=2)
        if (step === 3) return slowRDefer.promise; // Slow routine R (seq=3)
        return b2Defer.promise; // Batch 2 (seq=4)
      }),
    } as unknown as RpcClient;

    const runSync2 = (fullRefresh: boolean) =>
      runSessionTailRefreshSync({
        client: client2,
        sessionId: 's1',
        limit: 2,
        fullRefresh,
        control: ctrl2,
        getWindow: () => win2,
        getState: () => state2,
        setState: (updater) => {
          const next = updater(state2);
          state2 = next === state2 ? state2 : { ...state2, ...next };
        },
        isAlive: () => true,
        enqueueWindowUpdate: async (mutate) => {
          const next = mutate(win2);
          if (!next) return false;
          win2 = next;
          return true;
        },
        onPrimaryResult: () => true,
      });

    const pDrainFull = runSync2(true);
    for (let i = 0; i < 10 && step < 2; i += 1) await Promise.resolve();
    expect(step).toBe(2);
    // Batch 1(seq=2) 在途时发起慢常规 R(seq=3)
    const pSlowR = runSync2(false);
    expect(step).toBe(3);
    // Batch 1 结束并进入 Batch 2(seq=4)
    b1Defer.resolve({ total: 2, items: [tTail], refreshed: [], remainingRefreshIds: ['c6'] });
    for (let i = 0; i < 10 && step < 4; i += 1) await Promise.resolve();
    expect(step).toBe(4);
    // 更快 Batch 2(seq=4) 抢先将 c6 置为 completed 并完成整个 drain（此时 slowR 仍在途）
    b2Defer.resolve({ total: 2, items: [tTail], refreshed: [{ ...c6Old, status: 'completed' }] });
    expect(await pDrainFull).toBe(true);
    expect(win2.items.find((m) => m.id === 'c6')).toMatchObject({ status: 'completed' });
    expect(ctrl2.activeDrains).toBe(0);
    expect(ctrl2.activeRequests).toBe(1);
    expect(ctrl2.itemUpdatedSeq.get('c6')).toBeGreaterThan(0);

    // 慢 R(seq=3) 晚归携旧 c6=in_progress：不得把 c6 倒覆回 in_progress，结束后 itemUpdatedSeq 归零
    slowRDefer.resolve({ total: 2, items: [c6Old, tTail], refreshed: [c6Old] });
    expect(await pSlowR).toBe(true);
    expect(win2.items.find((m) => m.id === 'c6')).toMatchObject({ status: 'completed' });
    expect(ctrl2.activeRequests).toBe(0);
    expect(ctrl2.itemUpdatedSeq.size).toBe(0);
  });

  it('发起 RPC 前快照 staleBeforeMs 防误剪在途终态 overlay，且 drain 瞬时网络错返回 false 触发重试', async () => {
    setVis('visible');
    const c1: RemoteMessage = { kind: 'tool_call', id: 'c1', turnId: 1, title: 'C1', toolKind: 'other', status: 'in_progress', createdAt: 1 };
    const t1: RemoteMessage = { kind: 'text', id: 't1', turnId: 1, text: 't1', streaming: false, createdAt: 2 };
    let win = windowFromTail('s1', 2, [c1, t1]);
    let state: { taskProgressByKey: TaskProgressMap } = {
      taskProgressByKey: applyTaskProgressEvent({}, { sessionId: 's1', messageId: 'c-old', status: 'in_progress' }, 50),
    };
    const control = createTailSyncControlState();
    const headDefer = Promise.withResolvers<unknown>();
    let n = 0;
    const fakeClient = {
      call: vi.fn(() => {
        n += 1;
        if (n === 1) return headDefer.promise;
        return Promise.reject(new Error('transient drain failure'));
      }),
    } as unknown as RpcClient;

    // 发起前 dirtyCutoff = 100；在途收到 T=250 终态 overlay 与更高 dirtyCutoff = 300
    testDirtyCutoffs.set('s1', 100);
    const pFull = runSessionTailRefreshSync({
      client: fakeClient,
      sessionId: 's1',
      limit: 1,
      fullRefresh: true,
      control,
      getWindow: () => win,
      getState: () => state,
      setState: (updater) => {
        const next = updater(state);
        state = next === state ? state : { ...state, ...next };
      },
      isAlive: () => true,
      enqueueWindowUpdate: async (mutate) => {
        const next = mutate(win);
        if (!next) return false;
        win = next;
        return true;
      },
      onPrimaryResult: () => true,
    });

    state = {
      taskProgressByKey: applyTaskProgressEvent(
        state.taskProgressByKey,
        { sessionId: 's1', messageId: 'c1', status: 'completed', line: 'arrived in flight' },
        250,
      ),
    };
    testDirtyCutoffs.set('s1', 300);

    // 首包返回旧 c1=in_progress 与 remainingRefreshIds=['c2']，随后 drain batch 瞬时网络失败
    headDefer.resolve({ total: 2, items: [t1], refreshed: [c1], remainingRefreshIds: ['c2'] });
    // P2-1：drain 瞬时报错返回 false（便于 syncForeground 重试），不误删新水位 300
    expect(await pFull).toBe(false);
    // P1-5：只剪了 <100 的 c-old，保留了在途 T=250 到达的 c1 终态 overlay 与新水位 300
    expect(state.taskProgressByKey[taskProgressKey('s1', 'c-old')]).toBeUndefined();
    expect(state.taskProgressByKey[taskProgressKey('s1', 'c1')]).toMatchObject({ status: 'completed', updatedAt: 250 });
    expect(testDirtyCutoffs.get('s1')).toBe(300);
  });
});
