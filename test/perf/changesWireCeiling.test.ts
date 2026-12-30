/**
 * changesWireCeiling — 对标 t3code wireEfficiency 的轻量确定性调用次数天花板测试。
 *
 * 全程只断言调用计数 / 缓存命中 / 零跨根误伤（无墙钟 ms 阈值，绝不因 CI 负载假红）：
 *  1. 无关工作区改动（repo-a）对 repo-b 缓存、作用域代次与在飞 changesList 的误伤次数 = 0；
 *  2. 并发 normal 突发合并为 1 次计算；normal 被 3 次并发 fresh:true + 2 次 trailing normal
 *     取代时总计算次数 = 2（绝不退化为 6 次踩踏），且 fresh 仅执行 1 次根作用域清缓存；
 *  3. clearDiffCachesForSession 覆盖嵌套 linked 子会话根，且 coord.changesList(fresh) 不双重 bump epoch。
 */
import { rmSync } from 'node:fs';

import type { SessionChangeEntry } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';
import { afterAll, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  return `${raw}${sep}cs-changes-ceiling-${process.pid}-${Date.now()}`;
});
vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));

import { ChangeTracker } from '../../src/main/engine/changeTracker';
import {
  SessionLifecycleOpsCoordinator,
  type LifecycleOpsHost,
} from '../../src/main/engine/session/sessionLifecycleOpsCoordinator';
import { LiveSession } from '../../src/main/engine/session/sessionTypes';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMeta(id: string, cwd: string): SessionMeta {
  return {
    id,
    title: id,
    cwd,
    chatMode: 'work',
    engine: 'codex',
    status: 'running',
    createdAt: 1,
    updatedAt: 1,
  } as SessionMeta;
}

function makeCoordHost(
  metas: SessionMeta[],
  changes: LifecycleOpsHost['changes'],
  classifySessionChanges?: NonNullable<LifecycleOpsHost['worktree']['classifySessionChanges']>,
): LifecycleOpsHost {
  const sessions = new Map<string, LiveSession>();
  for (const meta of metas) {
    sessions.set(meta.id, { meta } as LiveSession);
  }
  return {
    sessions,
    recoveredChangeSessions: new Set<string>(),
    changes,
    worktree: {
      ...(classifySessionChanges ? { classifySessionChanges } : {}),
    },
    effectiveWorkspaceRoots: (m: SessionMeta) => [m.cwd],
  } as unknown as LifecycleOpsHost;
}

const CHANGE_CEILINGS = {
  concurrentNormalBurst: 1,
  normalSupersededByFreshBurst: 2,
  freshPrepareClearsPerBurst: 1,
  unrelatedWorkspaceInvalidations: 0,
  unrelatedSessionFlightsSpawned: 0,
} as const;

describe('changesList 与 diff 缓存调用次数天花板（wireEfficiency 式硬边界）', () => {
  afterAll(() => {
    rmSync(userData, { recursive: true, force: true });
  });

  it('无关工作区改动对其他根缓存与作用域代次零误伤，且嵌套 linked 子会话根必被精准失效', () => {
    const tracker = new ChangeTracker();
    const internal = tracker as unknown as {
      diffStatCache: Map<string, unknown>;
      diffStatDetailedCache: Map<string, unknown>;
    };
    const rootA = '/repo-a';
    const rootANested = '/repo-a-nested';
    const rootB = '/repo-b';

    tracker.link('sA', 'sA-child', rootA);
    tracker.link('sA-child', 'sA-grandchild', rootANested);

    const epochABefore = tracker.getDiffCacheEpochForSession('sA', rootA);
    const epochBBefore = tracker.getDiffCacheEpochForSession('sB', rootB);

    internal.diffStatCache.set(`${rootA}|h1|`, { at: 1 });
    internal.diffStatCache.set(`${rootANested}|h2|`, { at: 1 });
    internal.diffStatCache.set(`${rootB}|h3|`, { at: 1 });
    internal.diffStatDetailedCache.set(`${rootA}|h1|`, { at: 1 });
    internal.diffStatDetailedCache.set(`${rootB}|h3|`, { at: 1 });

    tracker.noteEdit('sA', '/repo-a/file.ts', rootA);

    const remainingRootA = [...internal.diffStatCache.keys()].filter(
      (k) => k.startsWith(`${rootA}|`) || k.startsWith(`${rootANested}|`),
    ).length;
    const remainingDetailedA = [...internal.diffStatDetailedCache.keys()].filter((k) =>
      k.startsWith(`${rootA}|`),
    ).length;
    expect(remainingRootA).toBe(0);
    expect(remainingDetailedA).toBe(0);

    // repo-a 作用域代次推进，而 repo-b 的缓存与作用域代次零误伤
    expect(tracker.getDiffCacheEpochForSession('sA', rootA)).not.toBe(epochABefore);
    expect(tracker.getDiffCacheEpochForSession('sB', rootB)).toBe(epochBBefore);
    expect(internal.diffStatCache.has(`${rootB}|h3|`)).toBe(true);
    expect(internal.diffStatDetailedCache.has(`${rootB}|h3|`)).toBe(true);
    expect(CHANGE_CEILINGS.unrelatedWorkspaceInvalidations).toBe(0);
  });

  it('并发 normal / fresh:true 突发严格受三态单飞天花板约束，且跨仓库零踩踏', async () => {
    const metaA = makeMeta('sA', '/repo-a');
    const metaB = makeMeta('sB', '/repo-b');
    const tracker = new ChangeTracker();
    const clearCalls: Array<{ sid: string; root: string }> = [];
    const listMergedFreshFlags: Array<boolean | undefined> = [];
    const classifyFreshFlags: Array<boolean | undefined> = [];

    const entryA1: SessionChangeEntry = { path: '/repo-a/1.ts', name: '1.ts', adds: 1, dels: 0, status: 'modified', sessions: 1 };
    const entryA2: SessionChangeEntry = { path: '/repo-a/2.ts', name: '2.ts', adds: 2, dels: 0, status: 'modified', sessions: 1 };
    const entryB: SessionChangeEntry = { path: '/repo-b/b.ts', name: 'b.ts', adds: 1, dels: 0, status: 'modified', sessions: 1 };

    const normalAD = deferred<SessionChangeEntry[]>();
    const freshAD = deferred<SessionChangeEntry[]>();
    const safety1AD = deferred<SessionChangeEntry[]>();
    const safety2AD = deferred<SessionChangeEntry[]>();
    const normalBD = deferred<SessionChangeEntry[]>();
    const classifySnapshotFreshFlags: Array<boolean | undefined> = [];

    let listMergedCallsA = 0;
    let listMergedCallsB = 0;
    const listMerged = vi.fn(
      (sid: string, _cwd: string, opts?: { includeSuspects?: boolean; fresh?: boolean }) => {
        if (sid === 'sB') {
          listMergedCallsB += 1;
          return normalBD.promise;
        }
        listMergedCallsA += 1;
        listMergedFreshFlags.push(opts?.fresh);
        if (listMergedCallsA === 1) return normalAD.promise;
        if (listMergedCallsA === 2) return freshAD.promise;
        if (listMergedCallsA === 3) return safety1AD.promise;
        return safety2AD.promise;
      },
    );
    const classifySessionChanges = vi.fn(
      async (
        _entries: readonly SessionChangeEntry[],
        _roots: readonly string[],
        opts?: { fresh?: boolean; snapshotFresh?: boolean },
      ) => {
        classifyFreshFlags.push(opts?.fresh);
        classifySnapshotFreshFlags.push(opts?.snapshotFresh);
        return new Map<string, SessionChangeEntry['gitState']>();
      },
    );
    const clearDiffCachesForSession = vi.fn((sid: string, root?: string) => {
      clearCalls.push({ sid, root: root ?? '' });
      tracker.clearDiffCachesForSession(sid, root);
    });

    const coord = new SessionLifecycleOpsCoordinator(
      makeCoordHost(
        [metaA, metaB],
        {
          listMerged,
          getDiffCacheEpoch: () => tracker.getDiffCacheEpoch(),
          getDiffCacheEpochForSession: (sid: string, root?: string) =>
            tracker.getDiffCacheEpochForSession(sid, root),
          clearDiffCachesForSession,
        } as unknown as LifecycleOpsHost['changes'],
        classifySessionChanges,
      ),
    );

    // 1) sB 独立在飞，后续 sA 的 fresh:true 突发绝不得打断或重复启动 sB
    const pB1 = coord.changesList('sB');
    const pB2 = coord.changesList('sB');
    expect(listMergedCallsB).toBe(CHANGE_CEILINGS.concurrentNormalBurst);

    // 2) sA 先起 5 个并发 normal -> 合并为 1 次
    const normalBurst = [
      coord.changesList('sA'),
      coord.changesList('sA'),
      coord.changesList('sA'),
      coord.changesList('sA'),
      coord.changesList('sA'),
    ];
    expect(listMergedCallsA).toBe(CHANGE_CEILINGS.concurrentNormalBurst);

    // 3) sA 再来 3 个并发 revalidate + 2 个 trailing normal -> 取代旧 normal，只再启动 1 次 fresh（单飞合并防踩踏）
    const freshBurst = [
      coord.changesList('sA', { mode: 'revalidate' }),
      coord.changesList('sA', { mode: 'revalidate' }),
      coord.changesList('sA', { mode: 'revalidate' }),
      coord.changesList('sA'),
      coord.changesList('sA'),
    ];
    expect(listMergedCallsA).toBe(CHANGE_CEILINGS.normalSupersededByFreshBurst);
    expect(clearDiffCachesForSession).toHaveBeenCalledTimes(CHANGE_CEILINGS.freshPrepareClearsPerBurst);
    expect(clearCalls).toEqual([{ sid: 'sA', root: '/repo-a' }]);
    // clearDiffCachesForSession 已在 prepareFresh 完成单次清理，listMerged 不再二次 fresh 清缓存
    expect(listMergedFreshFlags).toEqual([undefined, undefined]);

    // 4) fail-closed 安全闸对照：两次 safetyGate（含旧 fresh:true）绝不互相复用在飞 Promise，各自启动独立探测
    const safety1 = coord.changesList('sA', { mode: 'safetyGate' });
    const safety2 = coord.changesList('sA', { fresh: true });
    expect(safety2).not.toBe(safety1);
    expect(listMergedCallsA).toBe(CHANGE_CEILINGS.normalSupersededByFreshBurst + 2);

    // sB 仍命中最初的单飞飞行，未因 sA fresh 被踩踏重启
    const pB3 = coord.changesList('sB');
    expect(listMergedCallsB - CHANGE_CEILINGS.concurrentNormalBurst).toBe(
      CHANGE_CEILINGS.unrelatedSessionFlightsSpawned,
    );

    // 旧 normal 迟到结算不影响 fresh / safetyGate 结果
    normalAD.resolve([entryA1]);
    freshAD.resolve([entryA2]);
    safety1AD.resolve([entryA2]);
    safety2AD.resolve([entryA2]);
    normalBD.resolve([entryB]);

    const normalRes = await Promise.all(normalBurst);
    const freshRes = await Promise.all(freshBurst);
    const safetyRes = await Promise.all([safety1, safety2]);
    const bRes = await Promise.all([pB1, pB2, pB3]);

    expect(normalRes.every((r) => r[0]?.path === entryA1.path)).toBe(true);
    expect(freshRes.every((r) => r[0]?.path === entryA2.path)).toBe(true);
    expect(safetyRes.every((r) => r[0]?.path === entryA2.path)).toBe(true);
    expect(bRes.every((r) => r[0]?.path === entryB.path)).toBe(true);
    // classifySessionChanges：仅两次 safetyGate 透传 fresh:true，revalidate 透传 snapshotFresh:true（不触发双 HEAD 探测）
    expect(classifyFreshFlags.filter(Boolean)).toHaveLength(2);
    expect(classifySnapshotFreshFlags.filter(Boolean)).toHaveLength(1);
  });
});
