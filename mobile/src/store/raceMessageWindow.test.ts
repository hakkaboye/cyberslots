import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import type { RemoteMessage, RemoteRaceGroup } from '../rpc/protocol';
import {
  acquireLaneSub,
  bumpRaceWindowEpoch,
  getRaceLaneCwd,
  isLaneSubActive,
  isRaceTailInFlight,
  loadRaceMessagesAction,
  raceLaneCwdKey,
  releaseLaneSub,
  type RaceMessageSliceState,
} from './raceMessageWindow';

function makeState(): {
  state: RaceMessageSliceState;
  get: () => RaceMessageSliceState;
  set: (
    partial:
      | Partial<RaceMessageSliceState>
      | ((s: RaceMessageSliceState) => Partial<RaceMessageSliceState> | RaceMessageSliceState),
  ) => void;
} {
  let state: RaceMessageSliceState = {
    races: [
      {
        id: 'r1',
        parentSessionId: 'p1',
        prompt: 'task',
        stage: 'planning',
        roles: { racerA: { engine: 'kimi', modelId: 'k2' } },
        sessions: { racerA: 'sess-race-a' },
        createdAt: 1,
        updatedAt: 2,
      } as unknown as RaceMessageSliceState['races'][number],
    ],
    raceMessages: {},
    raceMessageWindows: {},
    streamBySession: {},
    thinkingBySession: {},
  };
  const get = () => state;
  const set = (
    partial:
      | Partial<RaceMessageSliceState>
      | ((s: RaceMessageSliceState) => Partial<RaceMessageSliceState> | RaceMessageSliceState),
  ) => {
    const patch = typeof partial === 'function' ? partial(state) : partial;
    state = { ...state, ...patch };
  };
  return { get state() { return state; }, get, set };
}

const textMsg = (id: string, text: string): RemoteMessage => ({
  kind: 'text',
  id,
  turnId: 1,
  text,
  streaming: true,
  createdAt: 1000,
});

describe('raceMessageWindow · 乱序防护与活跃流基线种子化', () => {
  beforeEach(() => {
    bumpRaceWindowEpoch();
    testDirtyCutoffs.clear();
    testStaleResumeAt = undefined;
  });

  afterEach(() => {
    testDirtyCutoffs.clear();
    testStaleResumeAt = undefined;
  });

  it('迟到的旧 race.messages 响应不得覆盖更新请求已落地的快照', async () => {
    const slow = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();
    const fast = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();
    let n = 0;
    const fakeClient = {
      call: vi.fn(() => {
        n += 1;
        return n === 1 ? slow.promise : fast.promise;
      }),
    } as unknown as RpcClient;

    const store = makeState();
    const p1 = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    expect(isRaceTailInFlight('r1', 'racerA')).toBe(true);

    const p2 = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    fast.resolve({ total: 2, items: [textMsg('m1', '旧'), textMsg('m2', '最新段落')] });
    await p2;
    expect(store.get().raceMessages['r1:racerA']?.map((m) => m.id)).toEqual(['m1', 'm2']);

    // 旧慢响应晚到：必须被丢弃，不能把 ['m1', 'm2'] 回滚成 ['m1']
    slow.resolve({ total: 1, items: [textMsg('m1', '旧')] });
    await p1;
    expect(store.get().raceMessages['r1:racerA']?.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(isRaceTailInFlight('r1', 'racerA')).toBe(false);
  });

  it('race.messages 返回的活跃 stream / thinking 快照自动种子化到 store', async () => {
    const fakeClient = {
      call: vi.fn(async () => ({
        total: 1,
        items: [textMsg('m1', '已写')],
        stream: { turnId: 1, text: '已写更多' },
        thinking: { turnId: 1, text: '推理中' },
      })),
    } as unknown as RpcClient;

    const store = makeState();
    const ok = await loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    expect(ok).toBe(true);
    expect(store.get().streamBySession?.['sess-race-a']).toEqual({ turnId: 1, text: '已写更多', floor: 4 });
    expect(store.get().thinkingBySession?.['sess-race-a']).toEqual({ turnId: 1, text: '推理中', floor: 3 });
  });

  it('并发失败按已提交序号分流：在途新请求未落定前不谎报 ready；已提交后迟到失败返回 true；跨 epoch 不破坏新代次在途计数', async () => {
    const p1Res = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();
    const p2Res = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();
    let n = 0;
    const fakeClient = {
      call: vi.fn(() => {
        n += 1;
        return n === 1 ? p1Res.promise : p2Res.promise;
      }),
    } as unknown as RpcClient;

    const store = makeState();
    const p1 = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    const p2 = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    // p2 尚未提交时 p1 失败：返回 false 且 isRaceTailInFlight 仍为 true（UI 保持 loading，双败才报 failed）
    p1Res.reject(new Error('timeout'));
    expect(await p1).toBe(false);
    expect(isRaceTailInFlight('r1', 'racerA')).toBe(true);

    p2Res.resolve({ total: 1, items: [textMsg('m2', 'ok')] });
    expect(await p2).toBe(true);
    expect(isRaceTailInFlight('r1', 'racerA')).toBe(false);

    // p4 已提交后更早的 p3 迟到失败：确已被已提交新包取代，折算为 true 不闪错
    const p3Res = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();
    const p4Res = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();
    n = 0;
    const fakeClientCommitted = {
      call: vi.fn(() => {
        n += 1;
        return n === 1 ? p3Res.promise : p4Res.promise;
      }),
    } as unknown as RpcClient;
    const p3 = loadRaceMessagesAction(fakeClientCommitted, store.set, store.get, 'r1', 'racerA');
    const p4 = loadRaceMessagesAction(fakeClientCommitted, store.set, store.get, 'r1', 'racerA');
    p4Res.resolve({ total: 2, items: [textMsg('m2', 'ok'), textMsg('m3', 'newer')] });
    expect(await p4).toBe(true);
    p3Res.reject(new Error('late timeout'));
    expect(await p3).toBe(true);

    // 跨 epoch 保护：断连重置后发起新请求，旧代次延迟结束不得把新代次的 inFlight 减掉
    const oldRes = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();
    const newRes = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();
    n = 0;
    const fakeClient2 = {
      call: vi.fn(() => {
        n += 1;
        return n === 1 ? oldRes.promise : newRes.promise;
      }),
    } as unknown as RpcClient;

    const oldReq = loadRaceMessagesAction(fakeClient2, store.set, store.get, 'r1', 'racerA');
    bumpRaceWindowEpoch();
    const newReq = loadRaceMessagesAction(fakeClient2, store.set, store.get, 'r1', 'racerA');
    expect(isRaceTailInFlight('r1', 'racerA')).toBe(true);

    oldRes.reject(new Error('stale'));
    expect(await oldReq).toBe(false);
    expect(isRaceTailInFlight('r1', 'racerA')).toBe(true);

    newRes.resolve({ total: 1, items: [textMsg('m3', 'fresh')] });
    expect(await newReq).toBe(true);
    expect(isRaceTailInFlight('r1', 'racerA')).toBe(false);
  });

  it('race.messages 不再带 thinking 快照且消息已进入工具/正文时，自动收口陈旧 thinkingBySession', async () => {
    const toolMsg: RemoteMessage = {
      kind: 'tool_call',
      id: 'k1',
      turnId: 1,
      title: 'Bash',
      toolKind: 'execute',
      status: 'in_progress',
      createdAt: 1001,
    };
    const fakeClient = {
      call: vi.fn(async () => ({
        total: 1,
        items: [toolMsg],
      })),
    } as unknown as RpcClient;

    const store = makeState();
    store.set({ thinkingBySession: { 'sess-race-a': { turnId: 1, text: '先前思考' } } });
    await loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    expect(store.get().thinkingBySession?.['sess-race-a']).toEqual({ turnId: 1, text: '先前思考', ended: true });
  });

  it('activeLaneSubs 引用计数正确维护快关快开与 epoch 清理', () => {
    expect(isLaneSubActive('s1')).toBe(false);
    expect(acquireLaneSub('s1')).toBe(1);
    expect(acquireLaneSub('s1')).toBe(2);
    expect(isLaneSubActive('s1')).toBe(true);
    expect(releaseLaneSub('s1')).toBe(false);
    expect(isLaneSubActive('s1')).toBe(true);
    expect(releaseLaneSub('s1')).toBe(true);
    expect(isLaneSubActive('s1')).toBe(false);

    acquireLaneSub('s2');
    bumpRaceWindowEpoch();
    expect(isLaneSubActive('s2')).toBe(false);
  });

  it('泳道前缀中的在途子代理卡经 refreshIds 原地收敛，且 snapFloor 模式自动续拉 remainingRefreshIds 并清旧 overlay', async () => {
    const oldCardA: RemoteMessage = {
      kind: 'tool_call',
      id: 'rc-1',
      turnId: 1,
      title: 'Sub A',
      toolKind: 'other',
      status: 'in_progress',
      createdAt: 1,
    };
    const oldCardB: RemoteMessage = { ...oldCardA, id: 'rc-2', title: 'Sub B', createdAt: 2 };
    const doneCardA: RemoteMessage = { ...oldCardA, status: 'completed' };
    const doneCardB: RemoteMessage = { ...oldCardB, status: 'completed' };

    const store = makeState();
    store.set({
      raceMessageWindows: {
        'r1:racerA': {
          sessionId: 'r1:racerA:sess-race-a',
          total: 2,
          start: 0,
          items: [oldCardA, oldCardB],
        },
      },
      raceMessages: { 'r1:racerA': [oldCardA, oldCardB] },
      taskProgressByKey: {
        'sess-race-a\0rc-1': { sessionId: 'sess-race-a', messageId: 'rc-1', status: 'in_progress', updatedAt: 10 },
        'sess-race-a\0rc-2': { sessionId: 'sess-race-a', messageId: 'rc-2', status: 'in_progress', updatedAt: 10 },
      },
    });

    const calls: unknown[] = [];
    const fakeClient = {
      call: vi.fn(async (_method: string, params: Record<string, unknown>) => {
        calls.push(params);
        if (calls.length === 1) {
          return {
            total: 4,
            items: [textMsg('tail-1', 't1'), textMsg('tail-2', 't2')],
            refreshed: [doneCardA],
            remainingRefreshIds: ['rc-2'],
          };
        }
        return { total: 4, items: [textMsg('tail-2', 't2')], refreshed: [doneCardB] };
      }),
    } as unknown as RpcClient;

    const ok = await loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA', { snapFloor: true });
    expect(ok).toBe(true);
    expect(calls[0]).toMatchObject({
      raceId: 'r1',
      role: 'racerA',
      tail: true,
      refreshIds: ['rc-2', 'rc-1'],
    });
    expect(calls[1]).toMatchObject({
      raceId: 'r1',
      role: 'racerA',
      tail: true,
      limit: 1,
      refreshIds: ['rc-2'],
    });
    const finalItems = store.get().raceMessages['r1:racerA']!;
    expect(finalItems.find((m) => m.id === 'rc-1')).toMatchObject({ status: 'completed' });
    expect(finalItems.find((m) => m.id === 'rc-2')).toMatchObject({ status: 'completed' });
    expect(store.get().taskProgressByKey).toEqual({});
  });

  it('常规泳道刷新不作废在途 fullRefresh 首包也不掐断拆批续拉；常规刷新携 refreshSettledOnly=true 且 epoch 复位中止续拉', async () => {
    const oldA: RemoteMessage = { kind: 'tool_call', id: 'rc-a', turnId: 1, title: 'A', toolKind: 'other', status: 'in_progress', createdAt: 1 };
    const oldB: RemoteMessage = { ...oldA, id: 'rc-b', title: 'B', createdAt: 2 };
    const store = makeState();
    store.set({
      raceMessageWindows: {
        'r1:racerA': { sessionId: 'r1:racerA:sess-race-a', total: 2, start: 0, items: [oldA, oldB] },
      },
      raceMessages: { 'r1:racerA': [oldA, oldB] },
    });

    const headDefer = Promise.withResolvers<{ total: number; items: RemoteMessage[]; refreshed?: RemoteMessage[]; remainingRefreshIds?: string[] }>();
    const drainDefer = Promise.withResolvers<{ total: number; items: RemoteMessage[]; refreshed?: RemoteMessage[] }>();
    const paramsLog: Array<Record<string, unknown>> = [];
    const fakeClient = {
      call: vi.fn((_m: string, params: Record<string, unknown>) => {
        paramsLog.push(params);
        if (paramsLog.length === 1) return headDefer.promise;
        if (paramsLog.length === 2) return drainDefer.promise;
        return Promise.resolve({ total: 4, items: [textMsg('tail-3', 't3')], refreshed: [] });
      }),
    } as unknown as RpcClient;

    // 1. fullRefresh 首包在途，并发常规刷新直接复用，不推进 laneTailSeq 丢弃 fullRefresh
    const pFull = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA', { snapFloor: true });
    const pCoalesced = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    expect(paramsLog).toHaveLength(1);

    headDefer.resolve({
      total: 3,
      items: [textMsg('tail-1', 't1')],
      refreshed: [{ ...oldA, status: 'completed' }],
      remainingRefreshIds: ['rc-b'],
    });
    expect(await pCoalesced).toBe(true);
    await Promise.resolve();

    // 2. drain 在途时常规刷新带 refreshSettledOnly=true 照常刷尾，但绝不打断 drain
    const pRoutine = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    expect(await pRoutine).toBe(true);
    expect(paramsLog[2]).toMatchObject({ refreshSettledOnly: true });

    drainDefer.resolve({ total: 4, items: [textMsg('tail-3', 't3')], refreshed: [{ ...oldB, status: 'completed' }] });
    expect(await pFull).toBe(true);
    expect(store.get().raceMessages['r1:racerA']?.find((m) => m.id === 'rc-a')).toMatchObject({ status: 'completed' });
    expect(store.get().raceMessages['r1:racerA']?.find((m) => m.id === 'rc-b')).toMatchObject({ status: 'completed' });

    // 3. bumpRaceWindowEpoch 中止在途 drain
    store.set({
      raceMessageWindows: {
        'r1:racerA': { sessionId: 'r1:racerA:sess-race-a', total: 2, start: 0, items: [oldA, oldB] },
      },
      raceMessages: { 'r1:racerA': [oldA, oldB] },
    });
    const d2 = Promise.withResolvers<{ total: number; items: RemoteMessage[]; refreshed?: RemoteMessage[] }>();
    let n = 0;
    const client2 = {
      call: vi.fn(() => {
        n += 1;
        if (n === 1) return Promise.resolve({ total: 3, items: [textMsg('t', 'x')], refreshed: [], remainingRefreshIds: ['rc-b'] });
        return d2.promise;
      }),
    } as unknown as RpcClient;
    const pEpoch = loadRaceMessagesAction(client2, store.set, store.get, 'r1', 'racerA', { snapFloor: true });
    await Promise.resolve();
    await Promise.resolve();
    bumpRaceWindowEpoch();
    d2.resolve({ total: 3, items: [textMsg('t', 'x')], refreshed: [{ ...oldB, status: 'completed' }] });
    await pEpoch;
    // epoch 已递增，rc-b 不得被旧 drain 覆写
    expect(store.get().raceMessages['r1:racerA']?.find((m) => m.id === 'rc-b')).toMatchObject({ status: 'in_progress' });
  });

  it('慢 drain 批次不倒覆并发常规刷新已结算的终态卡，且重跑切会话后旧 drain 批次被拦截', async () => {
    const oldA: RemoteMessage = { kind: 'tool_call', id: 'rc-a', turnId: 1, title: 'A', toolKind: 'other', status: 'in_progress', createdAt: 1 };
    const oldB: RemoteMessage = { ...oldA, id: 'rc-b', title: 'B', createdAt: 2 };
    const store = makeState();
    store.set({
      raceMessageWindows: {
        'r1:racerA': { sessionId: 'r1:racerA:sess-race-a', total: 2, start: 0, items: [oldA, oldB] },
      },
      raceMessages: { 'r1:racerA': [oldA, oldB] },
    });

    const drainDefer = Promise.withResolvers<{ total: number; items: RemoteMessage[]; refreshed?: RemoteMessage[]; remainingRefreshIds?: string[] }>();
    const drain2Defer = Promise.withResolvers<{ total: number; items: RemoteMessage[]; refreshed?: RemoteMessage[] }>();
    let n = 0;
    const fakeClient = {
      call: vi.fn(() => {
        n += 1;
        if (n === 1) {
          return Promise.resolve({
            total: 3,
            items: [textMsg('t1', 't1')],
            refreshed: [],
            remainingRefreshIds: ['rc-a', 'rc-b'],
          });
        }
        if (n === 2) return drainDefer.promise;
        if (n === 3) {
          return Promise.resolve({
            total: 3,
            items: [textMsg('t1', 't1')],
            refreshed: [{ ...oldA, status: 'completed' }],
          });
        }
        return drain2Defer.promise;
      }),
    } as unknown as RpcClient;

    const pFull = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA', { snapFloor: true });
    await Promise.resolve();
    await Promise.resolve();

    expect(await loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA')).toBe(true);
    expect(store.get().raceMessages['r1:racerA']?.find((m) => m.id === 'rc-a')).toMatchObject({ status: 'completed' });

    drainDefer.resolve({
      total: 3,
      items: [textMsg('t1', 't1')],
      refreshed: [{ ...oldA, status: 'in_progress' }, { ...oldB, status: 'completed' }],
      remainingRefreshIds: ['rc-extra'],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.get().raceMessages['r1:racerA']?.find((m) => m.id === 'rc-a')).toMatchObject({ status: 'completed' });
    expect(store.get().raceMessages['r1:racerA']?.find((m) => m.id === 'rc-b')).toMatchObject({ status: 'completed' });

    // 模拟重跑换角色会话：旧会话续拉 batch2 迟到不得改写新会话的同名消息
    store.set({
      races: [
        {
          id: 'r1',
          stage: 'racing',
          sessions: { racerA: 'sess-race-a-rerun' },
        } as unknown as RemoteRaceGroup,
      ],
      raceMessageWindows: {
        'r1:racerA': {
          sessionId: 'r1:racerA:sess-race-a-rerun',
          total: 1,
          start: 0,
          items: [{ ...oldA, id: 'rc-extra', status: 'in_progress' }],
        },
      },
      raceMessages: { 'r1:racerA': [{ ...oldA, id: 'rc-extra', status: 'in_progress' }] },
    });
    drain2Defer.resolve({
      total: 1,
      items: [textMsg('old', 'old')],
      refreshed: [{ ...oldA, id: 'rc-extra', status: 'completed' }],
    });
    await pFull;
    expect(store.get().raceMessages['r1:racerA']?.find((m) => m.id === 'rc-extra')).toMatchObject({ status: 'in_progress' });
  });

  it('先成后败不丢数据：p1 先于并发 p2 成功提交，随后 p2 失败不得令泳道留空', async () => {
    const p1Defer = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();
    const p2Defer = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();
    let n = 0;
    const fakeClient = {
      call: vi.fn(() => {
        n += 1;
        return n === 1 ? p1Defer.promise : p2Defer.promise;
      }),
    } as unknown as RpcClient;

    const store = makeState();
    const p1 = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    const p2 = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');

    p1Defer.resolve({ total: 1, items: [textMsg('m1', 'first-ok')] });
    expect(await p1).toBe(true);
    expect(store.get().raceMessages['r1:racerA']?.map((m) => m.id)).toEqual(['m1']);

    p2Defer.reject(new Error('transient'));
    expect(await p2).toBe(false);
    expect(store.get().raceMessages['r1:racerA']?.map((m) => m.id)).toEqual(['m1']);
  });

  it('真实 dirtyCutoff/staleResumeAt 唤醒下同水位轮询不自升级掐断 drain；慢常规回包不倒覆更快 drain 终态；在途新 stale 不被掩盖', async () => {
    const oldCard: RemoteMessage = {
      kind: 'tool_call',
      id: 'rc-6',
      turnId: 1,
      title: 'Sub 6',
      toolKind: 'other',
      status: 'in_progress',
      createdAt: 1,
    };
    const tailMsg = textMsg('t-1', 'tail');
    const store = makeState();
    store.set({
      raceMessageWindows: {
        'r1:racerA': {
          sessionId: 'r1:racerA:sess-race-a',
          total: 2,
          start: 0,
          items: [oldCard, tailMsg],
        },
      },
      raceMessages: { 'r1:racerA': [oldCard, tailMsg] },
      taskProgressByKey: {},
    });

    const headDefer = Promise.withResolvers<unknown>();
    const b1Defer = Promise.withResolvers<unknown>();
    const slowRoutineDefer = Promise.withResolvers<unknown>();
    const b2Defer = Promise.withResolvers<unknown>();
    const paramsLog: Array<Record<string, unknown>> = [];
    const fakeClient = {
      call: vi.fn((_m: string, params: Record<string, unknown>) => {
        paramsLog.push(params);
        if (paramsLog.length === 1) return headDefer.promise;
        if (paramsLog.length === 2) return b1Defer.promise; // Batch 1
        if (paramsLog.length === 3) return slowRoutineDefer.promise; // Slow routine during drain
        if (paramsLog.length === 4) return b2Defer.promise; // Batch 2 (finishes faster than slow routine!)
        return Promise.resolve({ total: 2, items: [tailMsg], refreshed: [] });
      }),
    } as unknown as RpcClient;

    // 真实 dirtyCutoff + staleResumeAt 均已置位
    testDirtyCutoffs.set('sess-race-a', 1000);
    testStaleResumeAt = 1000;
    const pFull = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA', { snapFloor: true });
    // 首包在途期间常规刷新：已覆盖同水位，必须复用 headPromise 不重发全量
    const pCoalesced = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    expect(paramsLog).toHaveLength(1);

    // 在途发生更高的新 staleResumeAt（远大于 syncStartedAt）
    const futureStaleAt = Date.now() + 50_000;
    headDefer.resolve({
      total: 2,
      items: [tailMsg],
      refreshed: [],
      remainingRefreshIds: ['rc-dummy', 'rc-6'],
    });
    expect(await pCoalesced).toBe(true);
    await Promise.resolve();
    expect(paramsLog).toHaveLength(2); // 进入 Batch 1

    // 拆批在途期间发常规轮询（同水位 1000）：必须保持 refreshSettledOnly: true，不掐断 drain
    const pSlowRoutine = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    expect(paramsLog).toHaveLength(3);
    expect(paramsLog[2]).toMatchObject({ refreshSettledOnly: true });

    // Batch 1 -> Batch 2：Batch 2 更快落地 rc-6=completed 并结束整个 drain（此时 pSlowRoutine 仍在途）
    b1Defer.resolve({ total: 2, items: [tailMsg], refreshed: [], remainingRefreshIds: ['rc-6'] });
    await Promise.resolve();
    await Promise.resolve();
    testStaleResumeAt = futureStaleAt;
    b2Defer.resolve({ total: 2, items: [tailMsg], refreshed: [{ ...oldCard, status: 'completed' }] });
    expect(await pFull).toBe(true);
    expect(store.get().raceMessages['r1:racerA']?.find((m) => m.id === 'rc-6')).toMatchObject({ status: 'completed' });
    expect(testDirtyCutoffs.get('sess-race-a')).toBeUndefined();

    // 慢常规回包晚归携旧 rc-6=in_progress：不得倒覆 Batch 2 刚落地的 completed
    slowRoutineDefer.resolve({ total: 2, items: [oldCard, tailMsg], refreshed: [oldCard] });
    expect(await pSlowRoutine).toBe(true);
    expect(store.get().raceMessages['r1:racerA']?.find((m) => m.id === 'rc-6')).toMatchObject({ status: 'completed' });

    // 因在途出现 futureStaleAt > syncStartedAt，laneLastAuthSyncAt 不得掩盖它：下一拍仍会升级为全量对账
    store.set({
      raceMessageWindows: {
        'r1:racerA': {
          sessionId: 'r1:racerA:sess-race-a',
          total: 2,
          start: 0,
          items: [{ ...oldCard, status: 'in_progress' }, tailMsg],
        },
      },
      raceMessages: { 'r1:racerA': [{ ...oldCard, status: 'in_progress' }, tailMsg] },
    });
    expect(await loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA')).toBe(true);
    expect(paramsLog).toHaveLength(5);
    expect(paramsLog[4]).not.toHaveProperty('refreshSettledOnly');
  });

  it('laneCwd 按 sessionId 隔离且忽略过期乱序回包的 cwd 覆写', async () => {
    const store = makeState();
    let resolveOld!: (v: unknown) => void;
    let resolveNew!: (v: unknown) => void;
    let call = 0;
    const fakeClient = {
      call: () =>
        new Promise((res) => {
          call += 1;
          if (call === 1) resolveOld = res;
          else resolveNew = res;
        }),
    } as unknown as RpcClient;

    // 请求 1 针对旧会话 sess-race-a
    const pOld = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    // 重跑切到新会话 sess-race-b
    store.set({
      races: [{ ...store.get().races[0]!, sessions: { racerA: 'sess-race-b' } }],
    });
    const pNew = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');

    resolveNew({ total: 0, items: [], cwd: '/wt-new' });
    await pNew;
    expect(getRaceLaneCwd(raceLaneCwdKey('r1', 'racerA', 'sess-race-b'))).toBe('/wt-new');

    // 旧会话回包迟到：不得污染新会话 cwd，也不得覆盖旧键（已被 newer session 取代）
    resolveOld({ total: 0, items: [], cwd: '/wt-old' });
    await pOld;
    expect(getRaceLaneCwd(raceLaneCwdKey('r1', 'racerA', 'sess-race-b'))).toBe('/wt-new');
    expect(getRaceLaneCwd(raceLaneCwdKey('r1', 'racerA', 'sess-race-a'))).toBeUndefined();

    // 换到新 sessionId 且新回包不含 cwd 时不得泄漏旧 cwd
    expect(getRaceLaneCwd(raceLaneCwdKey('r1', 'racerA', 'sess-race-c'))).toBeUndefined();

    // 移动端尚无 sessionId 时回包不得写入无会话键 `${raceId}:${role}`
    store.set({ races: [{ ...store.get().races[0]!, sessions: {} }] });
    const pNoSid = loadRaceMessagesAction(
      { call: async () => ({ total: 0, items: [], cwd: '/wt-nosid' }) } as unknown as RpcClient,
      store.set,
      store.get,
      'r1',
      'racerA',
    );
    await pNoSid;
    expect(getRaceLaneCwd(raceLaneCwdKey('r1', 'racerA', undefined))).toBeUndefined();

    // 服务端已切到新 sessionId 返回 cwd 但客户端仍在旧 sessionId 时，不得污染旧 sessionId 键
    store.set({ races: [{ ...store.get().races[0]!, sessions: { racerA: 'sess-race-s1' } }] });
    const pMismatch = loadRaceMessagesAction(
      { call: async () => ({ total: 0, items: [], sessionId: 'sess-race-s2', cwd: '/wt-s2' }) } as unknown as RpcClient,
      store.set,
      store.get,
      'r1',
      'racerA',
    );
    await pMismatch;
    expect(getRaceLaneCwd(raceLaneCwdKey('r1', 'racerA', 'sess-race-s1'))).toBeUndefined();
    expect(getRaceLaneCwd(raceLaneCwdKey('r1', 'racerA', 'sess-race-s2'))).toBeUndefined();

    bumpRaceWindowEpoch();
    expect(getRaceLaneCwd(raceLaneCwdKey('r1', 'racerA', 'sess-race-b'))).toBeUndefined();
  });
});
