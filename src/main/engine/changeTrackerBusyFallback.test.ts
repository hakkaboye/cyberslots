import { describe, expect, it, vi } from 'vitest';
import { LastGoodDiffCache } from './changeTrackerBusyFallback';
import type { DetailedDiffEntry, DiffEntry } from './changeTrackerTypes';

function makeShadowStub(initiallyLocked: boolean) {
  let locked = initiallyLocked;
  let releaseUnlock!: () => void;
  let unlockPromise = new Promise<void>((resolve) => {
    releaseUnlock = resolve;
  });
  const stub = {
    isRepoLocked: vi.fn(() => locked),
    whenRepoUnlocked: vi.fn(() => (locked ? unlockPromise : Promise.resolve())),
    setLocked(next: boolean) {
      locked = next;
      if (!next) {
        releaseUnlock();
        unlockPromise = new Promise<void>((resolve) => {
          releaseUnlock = resolve;
        });
      }
    },
  };
  return stub;
}

describe('LastGoodDiffCache', () => {
  it('仅在影子仓持锁忙态下命中最近好值；空闲态返回 undefined 以走正常刷新', () => {
    const cache = new LastGoodDiffCache();
    const shadow = makeShadowStub(false);
    const root = '/tmp/repo-busy';
    const hash = 'a'.repeat(40);
    const plain = new Map<string, DiffEntry>([['a.ts', { status: 'modified', adds: 3, dels: 1 }]]);
    const detailed = new Map<string, DetailedDiffEntry>([
      ['a.ts', { status: 'modified', adds: 3, dels: 1, oldHash: '1'.repeat(40), newHash: '2'.repeat(40) }],
    ]);

    cache.recordPlain(root, hash, ['a.ts'], plain);
    cache.recordDetailed(root, hash, ['a.ts'], detailed);

    // 未持锁：不得返回陈旧缓存
    expect(cache.getPlainIfBusy(shadow, root, hash, ['a.ts'])).toBeUndefined();
    expect(cache.getDetailedIfBusy(shadow, root, hash, ['a.ts'])).toBeUndefined();

    // 持锁忙态：立即命中最近好值
    shadow.setLocked(true);
    expect(cache.getPlainIfBusy(shadow, root, hash, ['a.ts'])?.get('a.ts')?.adds).toBe(3);
    expect(cache.getDetailedIfBusy(shadow, root, hash, ['a.ts'])?.get('a.ts')?.newHash).toBe(
      '2'.repeat(40),
    );

    // 局部清理仅作废指定根
    cache.clearForRoots(['/tmp/other-repo']);
    expect(cache.getPlainIfBusy(shadow, root, hash, ['a.ts'])).toBeDefined();
    cache.clearForRoots([root]);
    expect(cache.getPlainIfBusy(shadow, root, hash, ['a.ts'])).toBeUndefined();
  });

  it('scheduleUnlockConvergence 按 (repo, session) 单飞挂接并在解锁后触发一次收敛推送', async () => {
    const cache = new LastGoodDiffCache();
    const shadow = makeShadowStub(true);
    const notify = vi.fn();

    cache.scheduleUnlockConvergence(shadow, '/tmp/repo-conv', 's1', notify);
    cache.scheduleUnlockConvergence(shadow, '/tmp/repo-conv', 's1', notify);
    expect(shadow.whenRepoUnlocked).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();

    shadow.setLocked(false);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('s1');
  });

  it('Round-7/8 P2：whenRepoUnlocked 挂死时 30s 超时触发一次重探但不释放 notifyKey（防 idleWaiters 泄漏）', async () => {
    vi.useFakeTimers();
    try {
      const cache = new LastGoodDiffCache();
      let release!: () => void;
      const shadow = {
        isRepoLocked: vi.fn(() => true),
        whenRepoUnlocked: vi.fn(() => new Promise<void>((r) => { release = r; })),
      };
      const notify = vi.fn();

      cache.scheduleUnlockConvergence(shadow, '/tmp/repo-hung', 's2', notify);
      expect(notify).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(30_000);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith('s2');

      // 挂死锁尚未真实 settle：notifyKey 保持锁定避免重复挂接泄漏 idleWaiters
      cache.scheduleUnlockConvergence(shadow, '/tmp/repo-hung', 's2', notify);
      expect(shadow.whenRepoUnlocked).toHaveBeenCalledTimes(1);

      // 锁真实释放后清理 notifyKey 并补推一次新态收敛（Round-9 P2）
      release();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(notify).toHaveBeenCalledTimes(2);

      cache.scheduleUnlockConvergence(shadow, '/tmp/repo-hung', 's2', notify);
      expect(shadow.whenRepoUnlocked).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Round-10 P0：依赖 this.locks 的原型方法必须保持绑定，不得抛 TypeError 导致即刻通知', async () => {
    vi.useFakeTimers();
    try {
      class BoundShadowStub {
        private readonly locks = new Map<string, Promise<void>>();
        private readonly resolvers = new Map<string, () => void>();
        calls = 0;

        isRepoLocked(): boolean {
          return true;
        }

        lock(repoKey: string): void {
          this.locks.set(
            repoKey,
            new Promise<void>((resolve) => {
              this.resolvers.set(repoKey, resolve);
            }),
          );
        }

        unlock(repoKey: string): void {
          this.resolvers.get(repoKey)?.();
          this.locks.delete(repoKey);
        }

        whenRepoUnlocked(repoKey: string): Promise<void> {
          this.calls += 1;
          return this.locks.get(repoKey) ?? Promise.resolve();
        }
      }

      const cache = new LastGoodDiffCache();
      const shadow = new BoundShadowStub();
      const { ShadowGit } = await import('./shadowGit');
      const repoKey = ShadowGit.repoNameFor('/tmp/repo-bound');
      shadow.lock(repoKey);
      const notify = vi.fn();

      cache.scheduleUnlockConvergence(shadow, '/tmp/repo-bound', 's3', notify);
      await Promise.resolve();
      await Promise.resolve();
      // 若丢失 this 绑定，catch 会立刻 resolve 并在微任务内误触发 notify
      expect(shadow.calls).toBe(1);
      expect(notify).not.toHaveBeenCalled();

      shadow.unlock(repoKey);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith('s3');
    } finally {
      vi.useRealTimers();
    }
  });
});
