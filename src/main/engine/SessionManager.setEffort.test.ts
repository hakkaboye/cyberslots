/**
 * SessionManager.setEffort — 运行期思考深度切换串行化、实际回执透传、回滚基线与销毁期护栏回归。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import type { EffortSwitchEffect } from '@shared/effortSwitchEffect';
import type { EngineEventEnvelope } from '@shared/types';
import type { EffortSyncResult } from './EngineAdapter';
import { SessionManager } from './SessionManager';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const dirs: string[] = [];
const managers: SessionManager[] = [];

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function quiesce(sm: SessionManager): Promise<void> {
  const seam = sessionManagerSeam(sm);
  seam.clearPersistTimers();
  await seam.metaWriteChain.catch(() => undefined);
  await seam.persistUsageCacheChain.catch(() => undefined);
}

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-set-effort-'));
  dirs.push(state.dir);
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map(quiesce));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function setupSession(opts: {
  engine?: 'omp' | 'codex' | 'kimi';
  effort?: string;
  withAdapter?: boolean;
  setEffort?: (effort: string | undefined) => Promise<EffortSyncResult | EffortSwitchEffect | void>;
  setModel?: (modelId: string) => Promise<void>;
}) {
  const { sm } = createTestSessionManager(state.dir);
  managers.push(sm);
  const seam = sessionManagerSeam(sm);
  const events: EngineEventEnvelope[] = [];
  sm.domainEvents.onEnvelopeBatch((batch) => events.push(...batch));
  const sid = 's-effort';
  const meta = makeTestSessionMeta(sid, opts.engine ?? 'omp', {
    cwd: state.dir,
    chatMode: 'chat',
    modelId: 'm1',
    effort: opts.effort ?? 'low',
    status: 'running',
  });
  const baseAdapter = opts.withAdapter === false ? undefined : makeFakeEngineAdapter();
  const adapter =
    baseAdapter && (opts.setEffort || opts.setModel)
      ? Object.assign(baseAdapter, {
          ...(opts.setEffort ? { setEffort: opts.setEffort } : {}),
          ...(opts.setModel ? { setModel: opts.setModel } : {}),
        })
      : baseAdapter;
  const live = createTestLiveSession(meta, { adapter, adapterLastUsedAt: Date.now() });
  seam.sessions.set(sid, live);
  return { sm, seam, sid, live, events };
}

describe('SessionManager.setEffort — 串行化、回执与回滚真值', () => {
  it('冷会话（无 adapter）与非 EffortSyncable 引擎均落 meta.effort 并诚实返回 next-turn', async () => {
    const cold = setupSession({ engine: 'omp', withAdapter: false });
    await expect(cold.sm.setEffort(cold.sid, 'high')).resolves.toBe('next-turn');
    expect(cold.live.meta.effort).toBe('high');

    const kimi = setupSession({ engine: 'kimi' });
    await expect(kimi.sm.setEffort(kimi.sid, 'high')).resolves.toBe('next-turn');
    expect(kimi.live.meta.effort).toBe('high');
  });

  it('热切回执透传；适配器拒绝时回滚 meta.effort、广播 session.meta 并原样上抛', async () => {
    const sent: Array<string | undefined> = [];
    const { sm, seam, sid, live, events } = setupSession({
      engine: 'omp',
      effort: 'low',
      setEffort: async (effort) => {
        sent.push(effort);
        if (effort === 'max') throw new Error('rejected');
        return 'hot';
      },
    });

    await expect(sm.setEffort(sid, 'high')).resolves.toBe('hot');
    expect(live.meta.effort).toBe('high');

    await expect(sm.setEffort(sid, 'max')).rejects.toThrow('rejected');
    expect(live.meta.effort).toBe('high');
    seam.flushBatchNow();
    expect(
      events.filter((e) => e.sessionId === sid && e.event.type === 'session.meta').map((e) => e.event.type === 'session.meta' ? e.event.patch.effort : undefined).at(-1),
    ).toBe('high');
    expect(sent).toEqual(['high', 'max']);
  });

  it('A→B→C 并发串行：B 成功被 C 取代后 C 失败，最终回滚到 B 而非爆发前 A', async () => {
    const dB = deferred<EffortSwitchEffect>();
    const dC = deferred<EffortSwitchEffect>();
    const sent: Array<string | undefined> = [];
    const { sm, sid, live } = setupSession({
      engine: 'omp',
      effort: 'low',
      setEffort: (effort) => {
        sent.push(effort);
        if (effort === 'medium') return dB.promise;
        if (effort === 'high') return dC.promise;
        return Promise.resolve('hot');
      },
    });

    const pB = sm.setEffort(sid, 'medium');
    const pC = sm.setEffort(sid, 'high');
    await vi.waitFor(() => expect(sent).toEqual(['medium']));

    dB.resolve('hot');
    await expect(pB).resolves.toBe('hot');
    await vi.waitFor(() => expect(sent).toEqual(['medium', 'high']));

    dC.reject(new Error('high unsupported'));
    await expect(pC).rejects.toThrow('high unsupported');
    expect(live.meta.effort).toBe('medium');
  });

  it('A→B→A 在 B 在途期间不因 meta.effort 仍为 A 而短路，最终把 A 发往引擎', async () => {
    const dB = deferred<EffortSwitchEffect>();
    const sent: Array<string | undefined> = [];
    const { sm, sid, live } = setupSession({
      engine: 'omp',
      effort: 'low',
      setEffort: (effort) => {
        sent.push(effort);
        if (effort === 'high') return dB.promise;
        return Promise.resolve('hot');
      },
    });

    const pB = sm.setEffort(sid, 'high');
    const pA = sm.setEffort(sid, 'low');
    await vi.waitFor(() => expect(sent).toEqual(['high']));

    dB.resolve('hot');
    await pB;
    await expect(pA).resolves.toBe('hot');
    expect(sent).toEqual(['high', 'low']);
    expect(live.meta.effort).toBe('low');
  });

  it('在途切换期间会话被删除：不抛错、不复活 meta、不广播 session.meta', async () => {
    const d = deferred<EffortSwitchEffect>();
    const { sm, seam, sid, events } = setupSession({
      engine: 'omp',
      effort: 'low',
      setEffort: () => d.promise,
    });
    const p = sm.setEffort(sid, 'high');
    seam.sessions.delete(sid);
    d.resolve('hot');
    await expect(p).resolves.toBe('next-turn');
    seam.flushBatchNow();
    expect(events.filter((e) => e.event.type === 'session.meta')).toEqual([]);
  });

  it('setModel 与 setEffort 共用同一串行写链，且 EffortSyncResult.effective 覆盖 meta.effort', async () => {
    const order: string[] = [];
    const dModel = deferred<void>();
    const { sm, sid, live } = setupSession({
      engine: 'omp',
      effort: 'low',
      setModel: async (m) => {
        order.push(`model:start:${m}`);
        await dModel.promise;
        order.push(`model:end:${m}`);
      },
      setEffort: async (effort) => {
        order.push(`effort:${effort}`);
        return { effect: 'hot', effective: 'medium' };
      },
    });
    const pM = sm.setModel(sid, 'm2');
    const pE = sm.setEffort(sid, 'high');
    await vi.waitFor(() => expect(order).toEqual(['model:start:m2']));
    expect(order).not.toContain('effort:high');
    dModel.resolve();
    await pM;
    await expect(pE).resolves.toBe('hot');
    expect(order).toEqual(['model:start:m2', 'model:end:m2', 'effort:high']);
    expect(live.meta.effort).toBe('medium');
  });

  it('被超越的中间态 setEffort 提交回滚基线但不广播中间 session.meta 闪烁', async () => {
    const dB = deferred<EffortSwitchEffect>();
    const dC = deferred<EffortSwitchEffect>();
    const { sm, seam, sid, live, events } = setupSession({
      engine: 'omp',
      effort: 'low',
      setEffort: (effort) => (effort === 'medium' ? dB.promise : dC.promise),
    });
    const pB = sm.setEffort(sid, 'medium');
    const pC = sm.setEffort(sid, 'high');
    dB.resolve('hot');
    await pB;
    seam.flushBatchNow();
    expect(live.meta.effort).toBe('medium');
    expect(events.filter((e) => e.event.type === 'session.meta')).toEqual([]);
    dC.resolve('hot');
    await pC;
    seam.flushBatchNow();
    expect(
      events
        .filter((e) => e.event.type === 'session.meta')
        .map((e) => (e.event.type === 'session.meta' ? e.event.patch.effort : undefined)),
    ).toEqual(['high']);
  });
});
