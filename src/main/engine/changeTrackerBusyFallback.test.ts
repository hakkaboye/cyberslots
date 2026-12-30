import { describe, expect, it, vi } from 'vitest';
import { LastGoodDiffCache } from './changeTrackerBusyFallback';
import type { DetailedDiffEntry, DiffEntry } from './changeTrackerTypes';
import { ShadowGit } from './shadowGit';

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
    expect(cache.getPlainIfBusy(shadow as unknown as ShadowGit, root, hash, ['a.ts'])).toBeUndefined();
    expect(cache.getDetailedIfBusy(shadow as unknown as ShadowGit, root, hash, ['a.ts'])).toBeUndefined();

    // 持锁忙态：立即命中最近好值
    shadow.setLocked(true);
    expect(cache.getPlainIfBusy(shadow as unknown as ShadowGit, root, hash, ['a.ts'])?.get('a.ts')?.adds).toBe(3);
    expect(cache.getDetailedIfBusy(shadow as unknown as ShadowGit, root, hash, ['a.ts'])?.get('a.ts')?.newHash).toBe(
      '2'.repeat(40),
    );

    // 局部清理仅作废指定根
    cache.clearForRoots(['/tmp/other-repo']);
    expect(cache.getPlainIfBusy(shadow as unknown as ShadowGit, root, hash, ['a.ts'])).toBeDefined();
    cache.clearForRoots([root]);
    expect(cache.getPlainIfBusy(shadow as unknown as ShadowGit, root, hash, ['a.ts'])).toBeUndefined();
  });

  it('scheduleUnlockConvergence 按 (repo, session) 单飞挂接并在解锁后触发一次收敛推送', async () => {
    const cache = new LastGoodDiffCache();
    const shadow = makeShadowStub(true);
    const notify = vi.fn();

    cache.scheduleUnlockConvergence(shadow as unknown as ShadowGit, '/tmp/repo-conv', 's1', notify);
    cache.scheduleUnlockConvergence(shadow as unknown as ShadowGit, '/tmp/repo-conv', 's1', notify);
    expect(shadow.whenRepoUnlocked).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();

    shadow.setLocked(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('s1');
  });
});
