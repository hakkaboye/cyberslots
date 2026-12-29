import type { SessionChangeEntry } from '@shared/ipc';
import { describe, expect, it, vi } from 'vitest';

import { createChangesListFlightGate } from './changesListFlightGate';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function entry(name: string, status: SessionChangeEntry['status'] = 'modified'): SessionChangeEntry {
  return { path: `/repo/${name}`, name, adds: 1, dels: 0, status, sessions: 1 };
}

describe('changesListFlightGate', () => {
  it('同键在飞且代次未变时合并复用，结算与失败后均释放重算', async () => {
    const gate = createChangesListFlightGate();
    const d1 = deferred<SessionChangeEntry[]>();
    const fn1 = vi.fn(() => d1.promise);
    const fn2 = vi.fn(async () => [entry('second.ts')]);

    const p1 = gate.run('s1\0/repo', fn1);
    const p2 = gate.run('s1\0/repo', fn2);
    expect(p1).toBe(p2);
    expect(fn1).toHaveBeenCalledTimes(1);
    expect(fn2).toHaveBeenCalledTimes(0);

    d1.resolve([entry('first.ts')]);
    expect(await p1).toEqual([entry('first.ts')]);
    expect(await p2).toEqual([entry('first.ts')]);

    // 结算后重新读取不再复用旧 Promise
    expect(await gate.run('s1\0/repo', fn2)).toEqual([entry('second.ts')]);
    expect(fn2).toHaveBeenCalledTimes(1);

    // 失败后同样清理槽位
    await expect(gate.run('s1\0/repo', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    const fn3 = vi.fn(async () => [entry('recovered.ts')]);
    expect(await gate.run('s1\0/repo', fn3)).toEqual([entry('recovered.ts')]);
    expect(fn3).toHaveBeenCalledTimes(1);
  });

  it('invalidate(key) 仅失效目标键且不阻断其他键；旧飞行迟到结算不得误删新飞行', async () => {
    const gate = createChangesListFlightGate();
    const oldA = deferred<SessionChangeEntry[]>();
    const newA = deferred<SessionChangeEntry[]>();
    const b1 = deferred<SessionChangeEntry[]>();

    const pa1 = gate.run('sA\0/repo', () => oldA.promise);
    const pb1 = gate.run('sB\0/repo', () => b1.promise);

    gate.invalidate('sA\0/repo');

    // sB 未受影响，仍继续合并复用
    const pb2 = gate.run('sB\0/repo', async () => [entry('should-not-run.ts')]);
    expect(pb2).toBe(pb1);

    // sA 启动新飞行，绝不复用 oldA
    const pa2 = gate.run('sA\0/repo', () => newA.promise);
    expect(pa2).not.toBe(pa1);

    // oldA 先于 newA 迟到结算：按 Promise 身份保护，严禁删掉 newA 的在飞槽位
    oldA.resolve([entry('stale.ts')]);
    expect(await pa1).toEqual([entry('stale.ts')]);

    // pa3 仍应命中 newA
    const pa3 = gate.run('sA\0/repo', async () => [entry('should-not-run-either.ts')]);
    expect(pa3).toBe(pa2);

    newA.resolve([entry('fresh.ts')]);
    b1.resolve([entry('b.ts')]);
    expect(await pa2).toEqual([entry('fresh.ts')]);
    expect(await pa3).toEqual([entry('fresh.ts')]);
    expect(await pb1).toEqual([entry('b.ts')]);
  });

  it('invalidateSession 按 sessionId\\0 前缀精准失效该会话全部 cwd，不误伤前缀近似会话与无参全量失效', async () => {
    const gate = createChangesListFlightGate();
    const s1a = deferred<SessionChangeEntry[]>();
    const s1b = deferred<SessionChangeEntry[]>();
    const s10 = deferred<SessionChangeEntry[]>();

    const p1a = gate.run('s1\0/repo-a', () => s1a.promise);
    const p1b = gate.run('s1\0/repo-b', () => s1b.promise);
    const p10 = gate.run('s10\0/repo-a', () => s10.promise);

    gate.invalidateSession('s1');

    // s10 前缀近似（无 \0 边界）不受影响
    expect(gate.run('s10\0/repo-a', async () => [])).toBe(p10);

    // s1 的两个 cwd 键均已失效
    const next1a = deferred<SessionChangeEntry[]>();
    const next1b = deferred<SessionChangeEntry[]>();
    const p1a2 = gate.run('s1\0/repo-a', () => next1a.promise);
    const p1b2 = gate.run('s1\0/repo-b', () => next1b.promise);
    expect(p1a2).not.toBe(p1a);
    expect(p1b2).not.toBe(p1b);

    // 无参 invalidate() 失效全量键
    gate.invalidate();
    const next10 = deferred<SessionChangeEntry[]>();
    expect(gate.run('s10\0/repo-a', () => next10.promise)).not.toBe(p10);

    s1a.resolve([]);
    s1b.resolve([]);
    s10.resolve([]);
    next1a.resolve([entry('a2.ts')]);
    next1b.resolve([entry('b2.ts')]);
    next10.resolve([entry('10-2.ts')]);
    expect(await p1a2).toEqual([entry('a2.ts')]);
    expect(await p1b2).toEqual([entry('b2.ts')]);
  });

  it('外部 diffCacheEpoch 变化自动阻断合并，且同步启动期触发失效或外部代次漂移时不登记陈旧槽位', async () => {
    let externalEpoch = 1;
    const gate = createChangesListFlightGate(() => externalEpoch);

    const d1 = deferred<SessionChangeEntry[]>();
    const p1 = gate.run('s1\0/repo', () => d1.promise);
    expect(gate.run('s1\0/repo', async () => [])).toBe(p1);

    // 模拟 ChangeTracker.clearDiffCaches() 递增外部代次
    externalEpoch = 2;
    const d2 = deferred<SessionChangeEntry[]>();
    const p2 = gate.run('s1\0/repo', () => d2.promise);
    expect(p2).not.toBe(p1);

    // d1 迟到完成不得清掉 d2
    d1.resolve([entry('old-epoch.ts')]);
    expect(await p1).toEqual([entry('old-epoch.ts')]);
    expect(gate.run('s1\0/repo', async () => [])).toBe(p2);

    d2.resolve([entry('new-epoch.ts')]);
    expect(await p2).toEqual([entry('new-epoch.ts')]);

    // 同步启动阶段触发外部代次漂移：不得把已过时的飞行登记进 flights
    const d3 = deferred<SessionChangeEntry[]>();
    const p3 = gate.run('s1\0/repo', () => {
      externalEpoch = 3;
      return d3.promise;
    });
    const d4 = deferred<SessionChangeEntry[]>();
    const p4 = gate.run('s1\0/repo', () => d4.promise);
    expect(p4).not.toBe(p3);
    d3.resolve([entry('drifted.ts')]);
    d4.resolve([entry('fresh-after-drift.ts')]);
    expect(await p4).toEqual([entry('fresh-after-drift.ts')]);
  });

  it('三态单飞：fresh 取代 normal、并发 fresh 合并防踩踏、trailing normal 复用 fresh，且 prepareFresh 先清缓存再登记', async () => {
    let externalEpoch = 1;
    const gate = createChangesListFlightGate(() => externalEpoch);

    const normalD = deferred<SessionChangeEntry[]>();
    const freshD = deferred<SessionChangeEntry[]>();
    const normalFn = vi.fn(() => normalD.promise);
    const freshFn = vi.fn(() => freshD.promise);
    const fresh2Fn = vi.fn(async () => [entry('should-coalesce.ts')]);
    const normal2Fn = vi.fn(async () => [entry('should-coalesce-normal.ts')]);
    const prepareFresh = vi.fn(() => {
      externalEpoch += 1;
    });

    const pNormal = gate.run('s1\0/repo', normalFn);
    const pFresh1 = gate.run('s1\0/repo', freshFn, { fresh: true, prepareFresh });
    const pFresh2 = gate.run('s1\0/repo', fresh2Fn, { fresh: true, prepareFresh });
    const pNormal2 = gate.run('s1\0/repo', normal2Fn);

    expect(pFresh1).not.toBe(pNormal);
    expect(pFresh2).toBe(pFresh1);
    expect(pNormal2).toBe(pFresh1);
    expect(prepareFresh).toHaveBeenCalledTimes(1);
    expect(normalFn).toHaveBeenCalledTimes(1);
    expect(freshFn).toHaveBeenCalledTimes(1);
    expect(fresh2Fn).toHaveBeenCalledTimes(0);
    expect(normal2Fn).toHaveBeenCalledTimes(0);

    // 旧 normal 迟到结算不得清掉新 fresh 槽位
    normalD.resolve([entry('stale.ts')]);
    expect(await pNormal).toEqual([entry('stale.ts')]);
    expect(gate.run('s1\0/repo', async () => [])).toBe(pFresh1);

    freshD.resolve([entry('fresh.ts')]);
    expect(await pFresh1).toEqual([entry('fresh.ts')]);
    expect(await pFresh2).toEqual([entry('fresh.ts')]);
    expect(await pNormal2).toEqual([entry('fresh.ts')]);
  });
});
