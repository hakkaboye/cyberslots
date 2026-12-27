/**
 * @vitest-environment jsdom
 *
 * remoteRpc（只读分页 helper）定向回归：
 *  - 有锚点：单请求多取一条，且必须校验 items[count].id（去掉校验必红）；
 *  - 无锚点：total 严格相等（流式落盘 / undo 造成的不符一律放弃）；
 *  - loadTailWindow 的 -32601 双次回退链（旧桌面无 getMessagesTail）；
 *  - client 由首参注入、调用时动态取实例（模块级捕获/bind 会让这里静默失效）。
 *
 * 复用共享 RPC 替身（契约 204），不新造 RPC mock 类；注入的 fake client 只是
 * 「带 call 的对象」，用于验证参数与调用次数。
 */

import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { RpcError, type RpcClient } from '../rpc/client';
import type { RemoteMessage } from '../rpc/protocol';
import {
  OLDER_PAGE_MAX_WITH_ANCHOR,
  drainRemainingRefreshIds,
  fetchOlderPage,
  fetchOlderRange,
  loadRuntime,
  loadTailWindow,
} from './remoteRpc';

type CallMock = Mock<(method: string, params?: unknown, timeoutMs?: number) => Promise<unknown>>;

function fakeClient(
  impl: (method: string, params?: unknown, timeoutMs?: number) => unknown | Promise<unknown> = () => ({}),
): { client: RpcClient; call: CallMock } {
  const call = vi.fn(impl) as unknown as CallMock;
  return { client: { call } as unknown as RpcClient, call };
}

function msg(id: string): RemoteMessage {
  return { kind: 'text', id, turnId: 1, text: `body-${id}`, streaming: false, createdAt: 1 };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('remoteRpc.fetchOlderPage —— 锚点校验', () => {
  it('有锚点：一次请求多取一条，校验 items[count].id 后只返回本页', async () => {
    const anchor = msg('anchor');
    const { client, call } = fakeClient(() => ({
      total: 10,
      items: [msg('a'), msg('b'), anchor],
    }));

    const page = await fetchOlderPage(client, 's1', 2, 2, anchor.id, 10);

    expect(page).toEqual({ items: [msg('a'), msg('b')], total: 10 });
    expect(call).toHaveBeenCalledTimes(1);
    // 有锚点时必须带 beforeId（契约：锚点分页靠 beforeId + items[count].id 双向校验 ——
    // 只靠 offset 会在活跃回合前插时错位）。
    expect(call).toHaveBeenCalledWith(
      'session.getMessages',
      { sessionId: 's1', offset: 2, limit: 3, beforeId: 'anchor' },
      30_000,
    );
  });

  it('锚点对不上（被前插顶偏）→ null', async () => {
    const { client } = fakeClient(() => ({
      total: 10,
      items: [msg('a'), msg('b'), msg('wrong-anchor')],
    }));

    await expect(fetchOlderPage(client, 's1', 2, 2, 'anchor', 10)).resolves.toBeNull();
  });

  it('短页（少一条锚点）→ null', async () => {
    const { client } = fakeClient(() => ({ total: 10, items: [msg('a'), msg('b')] }));

    await expect(fetchOlderPage(client, 's1', 2, 2, 'anchor', 10)).resolves.toBeNull();
  });

  it('count 超过带锚点上限 → 直接 null，且不发请求', async () => {
    const { client, call } = fakeClient(() => ({ total: 10, items: [] }));

    await expect(
      fetchOlderPage(client, 's1', 0, OLDER_PAGE_MAX_WITH_ANCHOR + 1, 'anchor', 10),
    ).resolves.toBeNull();
    expect(call).not.toHaveBeenCalled();
  });
});

describe('remoteRpc.fetchOlderPage —— 无锚点严格 total', () => {
  it('total 严格相等才认这批', async () => {
    const { client } = fakeClient(() => ({ total: 10, items: [msg('a'), msg('b')] }));

    await expect(fetchOlderPage(client, 's1', 0, 2, undefined, 10)).resolves.toEqual({
      items: [msg('a'), msg('b')],
      total: 10,
    });
  });

  it('total 变大（活跃回合落盘）→ null', async () => {
    const { client } = fakeClient(() => ({ total: 11, items: [msg('a'), msg('b')] }));

    await expect(fetchOlderPage(client, 's1', 0, 2, undefined, 10)).resolves.toBeNull();
  });

  it('total 变小（undo 截断）→ null', async () => {
    const { client } = fakeClient(() => ({ total: 9, items: [msg('a'), msg('b')] }));

    await expect(fetchOlderPage(client, 's1', 0, 2, undefined, 10)).resolves.toBeNull();
  });
});

describe('remoteRpc.loadTailWindow —— -32601 回退链', () => {
  it('旧桌面无 getMessagesTail：回退两次 getMessages 拼装尾部', async () => {
    const { client, call } = fakeClient((method, params) => {
      if (method === 'session.getMessagesTail') throw new RpcError(-32601, 'method not found');
      const p = params as { offset: number; limit: number };
      if (p.limit === 1) return { total: 5, items: [msg('head')] };
      return { total: 5, items: [msg('m3'), msg('m4')] };
    });

    const r = await loadTailWindow(client, 's1', 3);

    expect(r.total).toBe(5);
    expect(r.items.map((m) => m.id)).toEqual(['m3', 'm4']);
    expect(call.mock.calls.map((c) => c[0])).toEqual([
      'session.getMessagesTail',
      'session.getMessages',
      'session.getMessages',
    ]);
  });

  it('回退后 total 为 0 → 空结果，不再发尾页请求', async () => {
    const { client, call } = fakeClient((method) => {
      if (method === 'session.getMessagesTail') throw new RpcError(-32601, 'method not found');
      return { total: 0, items: [] };
    });

    await expect(loadTailWindow(client, 's1', 3)).resolves.toEqual({ total: 0, items: [] });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('非 -32601 错误原样抛出（不得吞错）', async () => {
    const boom = new Error('network down');
    const { client } = fakeClient(() => {
      throw boom;
    });

    await expect(loadTailWindow(client, 's1', 3)).rejects.toBe(boom);
  });
});

describe('remoteRpc —— client 由调用时注入', () => {
  it('换一个注入实例后，新调用走新实例（无模块级捕获/bind）', async () => {
    const a = fakeClient(() => ({ total: 1, items: [] }));
    const b = fakeClient(() => ({ total: 2, items: [] }));

    await loadRuntime(a.client, 's1');
    await loadRuntime(b.client, 's1');

    expect(a.call).toHaveBeenCalledTimes(1);
    expect(b.call).toHaveBeenCalledTimes(1);
    expect(b.call).toHaveBeenCalledWith('session.getRuntime', { sessionId: 's1' }, 60_000);
  });

  it('fetchOlderRange 透传 beforeId 回包的 start=0 与最新 total', async () => {
    const all = [msg('0'), msg('1'), msg('2'), msg('3'), msg('4')];
    const { client } = fakeClient((_method, params) => {
      const p = params as { beforeId?: string; limit: number };
      const idx = all.findIndex((m) => m.id === p.beforeId);
      const start = Math.max(0, idx - (p.limit - 1));
      return { total: 6, start, items: all.slice(start, idx + 1) };
    });

    const res = await fetchOlderRange(client, 's-range', 3, 5, 50, undefined, '3');
    expect(res).toEqual({
      items: all.slice(0, 3),
      requests: 1,
      total: 6,
      start: 0,
    });
  });

  it('drainRemainingRefreshIds 串行续拉全部溢出批次，并守住严格收敛、中断、异常、轮次上限与旧桌面回退', async () => {
    const batches: string[][] = [];
    const handledLog: string[][] = [];
    let calls = 0;
    const drainDone = await drainRemainingRefreshIds({
      initialRemaining: ['a', 'b', 'c'],
      fetchBatch: async (ids) => {
        calls += 1;
        if (calls === 1) return { refreshed: [msg(ids[0]!)], remainingRefreshIds: ids.slice(1) };
        if (calls === 2) return { refreshed: [], remainingRefreshIds: ids.slice(1) }; // b 已被服务端删除，但 handledIds 仍含 b
        return { refreshed: [msg(ids[0]!)] };
      },
      onBatch: (items, handledIds) => {
        batches.push(items.map((m) => m.id));
        handledLog.push([...handledIds]);
      },
      shouldAbort: () => false,
    });
    expect(drainDone).toBe(true);
    expect(batches).toEqual([['a'], [], ['c']]);
    expect(handledLog).toEqual([['a'], ['b'], ['c']]);

    // 非收敛保护：服务端返回未缩短的 remainingRefreshIds 时立刻停手，绝不死循环
    let stallCalls = 0;
    const stallDone = await drainRemainingRefreshIds({
      initialRemaining: ['x', 'y'],
      fetchBatch: async () => {
        stallCalls += 1;
        return { refreshed: [], remainingRefreshIds: ['x', 'y'] };
      },
      onBatch: () => undefined,
      shouldAbort: () => false,
    });
    expect(stallDone).toBe(false);
    expect(stallCalls).toBe(1);

    // shouldAbort 在 fetchBatch 返回后命中：绝不得调用 onBatch 写入过期批次
    let abortCalls = 0;
    const abortOnBatch = vi.fn();
    const abortDone = await drainRemainingRefreshIds({
      initialRemaining: ['a', 'b'],
      fetchBatch: async () => {
        abortCalls += 1;
        return { refreshed: [msg('a')], remainingRefreshIds: ['b'] };
      },
      onBatch: abortOnBatch,
      shouldAbort: () => abortCalls >= 1,
    });
    expect(abortDone).toBe(false);
    expect(abortCalls).toBe(1);
    expect(abortOnBatch).not.toHaveBeenCalled();

    // fetchBatch 抛错时静默收手并返回 false，不外抛
    const errOnBatch = vi.fn();
    await expect(
      drainRemainingRefreshIds({
        initialRemaining: ['a'],
        fetchBatch: async () => {
          throw new Error('transient');
        },
        onBatch: errOnBatch,
        shouldAbort: () => false,
      }),
    ).resolves.toBe(false);
    expect(errOnBatch).not.toHaveBeenCalled();

    // maxRounds 上限封顶
    let maxRoundCalls = 0;
    const cappedDone = await drainRemainingRefreshIds({
      initialRemaining: ['1', '2', '3', '4'],
      fetchBatch: async (ids) => {
        maxRoundCalls += 1;
        return { refreshed: [msg(ids[0]!)], remainingRefreshIds: ids.slice(1) };
      },
      onBatch: () => undefined,
      shouldAbort: () => false,
      maxRounds: 2,
    });
    expect(cappedDone).toBe(false);
    expect(maxRoundCalls).toBe(2);

    // 旧桌面（-32601）带 refreshIds 仍优雅回退两次 getMessages 且不带 refreshed
    const legacy = fakeClient((method, params) => {
      if (method === 'session.getMessagesTail') throw new RpcError(-32601, 'method not found');
      const p = params as { limit: number };
      return p.limit === 1 ? { total: 2, items: [msg('0')] } : { total: 2, items: [msg('0'), msg('1')] };
    });
    const fallback = await loadTailWindow(legacy.client, 's-legacy', 5, { refreshIds: ['old-1'] });
    expect(fallback.total).toBe(2);
    expect(fallback.refreshed).toBeUndefined();
  });
});
