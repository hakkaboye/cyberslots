import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());
const logWarnMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: spawnMock };
});

vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: logWarnMock, error: vi.fn() },
}));

import {
  OMP_CATALOG_FAIL_TTL_MS,
  OMP_CATALOG_TTL_MS,
  fetchOmpCatalogCached,
  invalidateOmpCatalogFailureCache,
  resetOmpCatalogCacheForTest,
} from './resolveOmp';

const isPowerShellSpawn = (command: unknown): boolean =>
  typeof command === 'string' && /powershell(?:\.exe)?$/i.test(command);

const ompSpawnCalls = () => spawnMock.mock.calls.filter(([command]) => !isPowerShellSpawn(command)).length;

function makeFakeChild(result: { stdout?: string; stderr?: string; exitCode?: number }) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter & { setEncoding: () => void };
    stderr: EventEmitter & { setEncoding: () => void };
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  child.stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  child.kill = vi.fn();
  queueMicrotask(() => {
    if (result.stdout) child.stdout.emit('data', result.stdout);
    if (result.stderr) child.stderr.emit('data', result.stderr);
    child.emit('close', result.exitCode ?? 0);
  });
  return child;
}

describe('fetchOmpCatalogCached — 失败冷却与刷新绕过', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetOmpCatalogCacheForTest();
    spawnMock.mockReset();
    logWarnMock.mockReset();
  });

  afterEach(() => {
    resetOmpCatalogCacheForTest();
    vi.useRealTimers();
  });

  it('无凭据失败后在 60s 冷却期内复用失败结果且不重复 spawn/warn，到期自动重探', async () => {
    spawnMock.mockImplementation((command: unknown) =>
      isPowerShellSpawn(command)
        ? makeFakeChild({ stdout: '{}', exitCode: 0 })
        : makeFakeChild({ stderr: 'error: not logged in', exitCode: 1 }),
    );

    const first = await fetchOmpCatalogCached(false);
    expect(first.models).toEqual([]);
    expect(first.error).toContain('not logged in');
    expect(ompSpawnCalls()).toBe(1);
    expect(logWarnMock).toHaveBeenCalledTimes(1);

    // 冷却期内再次非 force 调用：直接返回缓存失败结果，不再 spawn / 不再 warn
    await vi.advanceTimersByTimeAsync(OMP_CATALOG_FAIL_TTL_MS - 1_000);
    const second = await fetchOmpCatalogCached(false);
    expect(second).toEqual(first);
    expect(ompSpawnCalls()).toBe(1);
    expect(logWarnMock).toHaveBeenCalledTimes(1);

    // 超过 60s 冷却窗后再次调用：重新探测
    await vi.advanceTimersByTimeAsync(1_500);
    await fetchOmpCatalogCached(false);
    expect(ompSpawnCalls()).toBe(2);
    expect(logWarnMock).toHaveBeenCalledTimes(2);
  });

  it('force=true 与 invalidateOmpCatalogFailureCache() 均绕过失败冷却，成功后清除失败态', async () => {
    const okPayload = JSON.stringify([{ selector: 'deepseek/deepseek-chat', provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek Chat' }]);
    const replies: Array<{ stdout?: string; stderr?: string; exitCode?: number }> = [
      { stderr: 'error: no credentials', exitCode: 1 },
      { stdout: okPayload, exitCode: 0 },
      { stderr: 'error: temp fail', exitCode: 1 },
      { stdout: okPayload, exitCode: 0 },
    ];
    spawnMock.mockImplementation((command: unknown) => {
      if (isPowerShellSpawn(command)) return makeFakeChild({ stdout: '{}', exitCode: 0 });
      const reply = replies.shift();
      if (!reply) throw new Error('unexpected extra omp spawn');
      return makeFakeChild(reply);
    });

    const failed = await fetchOmpCatalogCached(false);
    expect(failed.error).toContain('no credentials');
    expect(ompSpawnCalls()).toBe(1);

    // force=true 立即绕过冷却；这次返回有效目录并清掉失败缓存
    const forcedOk = await fetchOmpCatalogCached(true);
    expect(forcedOk.error).toBeUndefined();
    expect(forcedOk.models).toHaveLength(1);
    expect(ompSpawnCalls()).toBe(2);

    // 再次失败后，显式 invalidateOmpCatalogFailureCache 立即放行非 force 重探
    resetOmpCatalogCacheForTest();
    await fetchOmpCatalogCached(false);
    expect(ompSpawnCalls()).toBe(3);

    invalidateOmpCatalogFailureCache();
    const recovered = await fetchOmpCatalogCached(false);
    expect(recovered.models).toHaveLength(1);
    expect(ompSpawnCalls()).toBe(4);
  });

  it('60s SWR：缓存过期后立即返回陈旧目录并后台单飞刷新，后台失败/空目录绝不覆盖有效缓存（契约 173）', async () => {
    const v1Payload = JSON.stringify([{ selector: 'deepseek/v1', provider: 'deepseek', id: 'v1', name: 'V1' }]);
    const v2Payload = JSON.stringify([{ selector: 'deepseek/v2', provider: 'deepseek', id: 'v2', name: 'V2' }]);
    const v3Payload = JSON.stringify([{ selector: 'deepseek/v3', provider: 'deepseek', id: 'v3', name: 'V3' }]);

    let holdBgChild = false;
    let releaseBgChild: (() => void) | undefined;
    const replies: Array<{ stdout?: string; stderr?: string; exitCode?: number }> = [
      { stdout: v1Payload, exitCode: 0 },
      { stdout: v2Payload, exitCode: 0 },
      { stderr: 'error: transient timeout', exitCode: 1 },
      { stdout: '[]', exitCode: 0 },
      { stdout: v3Payload, exitCode: 0 },
    ];

    spawnMock.mockImplementation((command: unknown) => {
      if (isPowerShellSpawn(command)) return makeFakeChild({ stdout: '{}', exitCode: 0 });
      const reply = replies.shift();
      if (!reply) throw new Error('unexpected extra omp spawn');
      if (!holdBgChild) return makeFakeChild(reply);
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter & { setEncoding: () => void };
        stderr: EventEmitter & { setEncoding: () => void };
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
      child.stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
      child.kill = vi.fn();
      releaseBgChild = () => {
        if (reply.stdout) child.stdout.emit('data', reply.stdout);
        if (reply.stderr) child.stderr.emit('data', reply.stderr);
        child.emit('close', reply.exitCode ?? 0);
      };
      return child;
    });

    // 1) 冷拉成功写入缓存 v1
    const initial = await fetchOmpCatalogCached(false);
    expect(initial.models.map((m) => m.slug)).toEqual(['deepseek/v1']);
    expect(ompSpawnCalls()).toBe(1);

    // 2) 超过 60s 新鲜窗：两个并发过期读均立刻拿到 v1，且后台只单飞 spawn 一次 v2
    await vi.advanceTimersByTimeAsync(OMP_CATALOG_TTL_MS + 1_000);
    holdBgChild = true;
    const [staleA, staleB] = await Promise.all([fetchOmpCatalogCached(false), fetchOmpCatalogCached(false)]);
    expect(staleA.models.map((m) => m.slug)).toEqual(['deepseek/v1']);
    expect(staleB.models.map((m) => m.slug)).toEqual(['deepseek/v1']);
    expect(ompSpawnCalls()).toBe(2);

    // 后台 v2 落地后，下次读取直接拿到新目录 v2（零阻塞、零额外 spawn）
    releaseBgChild?.();
    await vi.advanceTimersByTimeAsync(0);
    const freshV2 = await fetchOmpCatalogCached(false);
    expect(freshV2.models.map((m) => m.slug)).toEqual(['deepseek/v2']);
    expect(ompSpawnCalls()).toBe(2);

    // 3) 再次过期且后台刷新失败：绝不把错误写进成功缓存，后续非 force 仍返 v2 且冷却期内不反复 spawn
    holdBgChild = false;
    await vi.advanceTimersByTimeAsync(OMP_CATALOG_TTL_MS + 1_000);
    const staleBeforeFail = await fetchOmpCatalogCached(false);
    expect(staleBeforeFail.models.map((m) => m.slug)).toEqual(['deepseek/v2']);
    await vi.advanceTimersByTimeAsync(0);
    expect(ompSpawnCalls()).toBe(3);

    const duringCooldown = await fetchOmpCatalogCached(false);
    expect(duringCooldown.error).toBeUndefined();
    expect(duringCooldown.models.map((m) => m.slug)).toEqual(['deepseek/v2']);
    expect(ompSpawnCalls()).toBe(3);

    // 4) 失败冷却到期后后台重探返回空数组 []：同样绝不覆盖 v2
    await vi.advanceTimersByTimeAsync(OMP_CATALOG_FAIL_TTL_MS + 1_000);
    const staleBeforeEmpty = await fetchOmpCatalogCached(false);
    expect(staleBeforeEmpty.models.map((m) => m.slug)).toEqual(['deepseek/v2']);
    await vi.advanceTimersByTimeAsync(0);
    expect(ompSpawnCalls()).toBe(4);
    expect((await fetchOmpCatalogCached(false)).models.map((m) => m.slug)).toEqual(['deepseek/v2']);

    // 5) 再次放行并刷新成功 v3：更新缓存并清除失败态
    invalidateOmpCatalogFailureCache();
    await fetchOmpCatalogCached(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(ompSpawnCalls()).toBe(5);
    expect((await fetchOmpCatalogCached(false)).models.map((m) => m.slug)).toEqual(['deepseek/v3']);
  });

  it('swr:false 过期同步等待刷新、并发 force=true 单飞合并、同步 spawn 异常安全兜底', async () => {
    const v1Payload = JSON.stringify([{ selector: 'deepseek/v1', provider: 'deepseek', id: 'v1', name: 'V1' }]);
    const v2Payload = JSON.stringify([{ selector: 'deepseek/v2', provider: 'deepseek', id: 'v2', name: 'V2' }]);
    const v3Payload = JSON.stringify([{ selector: 'deepseek/v3', provider: 'deepseek', id: 'v3', name: 'V3' }]);

    let holdChild = false;
    let releaseChild: (() => void) | undefined;
    let throwOnNextSpawn = false;
    const replies: Array<{ stdout?: string; stderr?: string; exitCode?: number }> = [
      { stdout: v1Payload, exitCode: 0 },
      { stdout: v2Payload, exitCode: 0 },
      { stdout: v3Payload, exitCode: 0 },
    ];
    spawnMock.mockImplementation((command: unknown) => {
      if (isPowerShellSpawn(command)) return makeFakeChild({ stdout: '{}', exitCode: 0 });
      if (throwOnNextSpawn) {
        throwOnNextSpawn = false;
        throw new Error('EACCES sync');
      }
      const reply = replies.shift();
      if (!reply) throw new Error('unexpected extra omp spawn');
      if (!holdChild) return makeFakeChild(reply);
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter & { setEncoding: () => void };
        stderr: EventEmitter & { setEncoding: () => void };
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
      child.stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
      child.kill = vi.fn();
      releaseChild = () => {
        if (reply.stdout) child.stdout.emit('data', reply.stdout);
        child.emit('close', reply.exitCode ?? 0);
      };
      return child;
    });

    // 1) 写入 v1 后过期，swr: false 必须同步等待刷新得到 v2（不返回陈旧 v1）
    expect((await fetchOmpCatalogCached(false)).models.map((m) => m.slug)).toEqual(['deepseek/v1']);
    await vi.advanceTimersByTimeAsync(OMP_CATALOG_TTL_MS + 1_000);
    const syncRefreshed = await fetchOmpCatalogCached(false, { swr: false });
    expect(syncRefreshed.models.map((m) => m.slug)).toEqual(['deepseek/v2']);
    expect(ompSpawnCalls()).toBe(2);

    // 2) 并发 force=true 合并单飞，只 spawn 一次 v3
    holdChild = true;
    const p1 = fetchOmpCatalogCached(true);
    const p2 = fetchOmpCatalogCached(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(ompSpawnCalls()).toBe(3);
    releaseChild?.();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.models.map((m) => m.slug)).toEqual(['deepseek/v3']);
    expect(r2.models.map((m) => m.slug)).toEqual(['deepseek/v3']);

    // 3) 同步 spawn 抛异常被捕获为错误结果而非未捕获异常
    holdChild = false;
    throwOnNextSpawn = true;
    const errRes = await fetchOmpCatalogCached(true);
    expect(errRes.models).toEqual([]);
    expect(errRes.error).toContain('EACCES sync');
  });
});
