/**
 * rpcSessionControlHandlers.sessionSetEffort — 远端切换思考深度回包与 runtime 推送回归。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import type { SessionManager } from '../engine/SessionManager';
import { sessionSetEffort, type RpcSessionControlHost } from './rpcSessionControlHandlers';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const dirs: string[] = [];
const managers: SessionManager[] = [];

async function quiesce(sm: SessionManager): Promise<void> {
  const seam = sessionManagerSeam(sm);
  seam.clearPersistTimers();
  await seam.metaWriteChain.catch(() => undefined);
  await seam.persistUsageCacheChain.catch(() => undefined);
}

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'rpc-set-effort-'));
  dirs.push(state.dir);
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map(quiesce));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('rpcSessionControlHandlers.sessionSetEffort', () => {
  it('返回 runtime 视图并透传实际 effect（含 pushRuntime）', async () => {
    const { sm } = createTestSessionManager(state.dir);
    managers.push(sm);
    const sid = 's-rpc-effort';
    const adapter = Object.assign(makeFakeEngineAdapter(), { setEffort: async () => 'hot' as const });
    const live = createTestLiveSession(
      makeTestSessionMeta(sid, 'omp', { cwd: state.dir, status: 'running', modelId: 'm1', effort: 'low' }),
      { adapter, adapterLastUsedAt: Date.now() },
    );
    sessionManagerSeam(sm).sessions.set(sid, live);

    const pushRuntime = vi.fn();
    const host = {
      deps: {
        sessions: sm,
        service: {
          buildRuntimeView: () => ({
            models: { current: 'm1', available: ['m1'] },
            modes: { current: 'default', available: ['default'], planMode: false },
            thinking: { current: live.meta.effort ?? '', available: ['low', 'high'] },
          }),
        },
      },
      pushRuntime,
      hydrateEngineCatalog: async () => undefined,
    } as unknown as RpcSessionControlHost;

    const res = await sessionSetEffort(host, { sessionId: sid, effort: 'high' });
    expect(pushRuntime).toHaveBeenCalledWith(sid);
    expect(res).toMatchObject({ effect: 'hot', thinking: { current: 'high' } });
  });
});
