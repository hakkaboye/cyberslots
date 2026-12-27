// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { GitRepoStatus, SessionGitCommitPlan, SessionGitStatus } from '@shared/gitShip';
import { useGitShipController, type GitShipClient } from './useGitShipController';

const makeRepoStatus = (over: Partial<GitRepoStatus> = {}): GitRepoStatus => ({
  checkoutKey: 'r1',
  repoLockKey: 'l1',
  checkoutTop: '/repo/one',
  repoRoot: '/repo/one',
  isLinkedWorktree: false,
  branch: 'feat/a',
  detached: false,
  unborn: false,
  hasLocalCommit: true,
  headSha: 'aaa',
  hasUpstream: true,
  upstreamRemote: 'origin',
  upstreamBranch: 'feat/a',
  pushRemote: 'origin',
  pushBranch: 'feat/a',
  pushAhead: 1,
  pushBehind: 0,
  remotes: ['origin'],
  dirtyCount: 1,
  ...over,
});

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  for (const c of containers.splice(0)) c.remove();
});

function mountHook(props: Parameters<typeof useGitShipController>[0]) {
  let latest!: ReturnType<typeof useGitShipController>;
  function Harness(p: Parameters<typeof useGitShipController>[0]): null {
    latest = useGitShipController(p);
    return null;
  }
  const el = document.createElement('div');
  document.body.appendChild(el);
  containers.push(el);
  const root = createRoot(el);
  roots.push(root);
  return {
    get: () => latest,
    render: async (next: Parameters<typeof useGitShipController>[0] = props) => {
      await act(async () => {
        root.render(<Harness {...next} />);
      });
      await act(async () => {});
    },
  };
}

describe('useGitShipController', () => {
  it('mode=push 仅调用 fetchStatus({ fresh: true })，绝不调用 fetchPlan', async () => {
    const status: SessionGitStatus = {
      repos: [makeRepoStatus()],
      nonGitRoots: [],
      probeFailures: [],
      isWorktree: false,
    };
    const client: GitShipClient = {
      fetchStatus: vi.fn(async () => status),
      fetchPlan: vi.fn(async () => { throw new Error('must not call fetchPlan'); }),
      commit: vi.fn(),
      push: vi.fn(),
    };
    const h = mountHook({ open: true, sessionId: 's1', mode: 'push', client });
    await h.render();
    expect(client.fetchStatus).toHaveBeenCalledWith('s1', { fresh: true });
    expect(client.fetchPlan).not.toHaveBeenCalled();
    expect(h.get().pushTargetRepos).toHaveLength(1);
  });

  it('多检出部分成功：重试不会重复提交已成功检出，且 unified/perCheckout 消息相互独立', async () => {
    const plan: SessionGitCommitPlan = {
      repos: [
        {
          status: makeRepoStatus({ checkoutKey: 'r1', checkoutTop: '/repo/one' }),
          exclusive: [{ path: 'a.ts', absPath: '/repo/one/a.ts', netAction: 'A', signature: 'sig1' }],
          sharedOrExternal: [],
          worktreeFiles: [],
          otherDirty: [],
          otherDirtyTotal: 0,
          otherDirtyTruncated: false,
          blocked: [],
        },
        {
          status: makeRepoStatus({ checkoutKey: 'r2', checkoutTop: '/repo/two' }),
          exclusive: [{ path: 'b.ts', absPath: '/repo/two/b.ts', netAction: 'M', signature: 'sig2' }],
          sharedOrExternal: [],
          worktreeFiles: [],
          otherDirty: [],
          otherDirtyTotal: 0,
          otherDirtyTruncated: false,
          blocked: [],
        },
      ],
      nonGitFileCounts: {},
      shadowUnseenCount: 0,
      probeFailures: [],
      isWorktree: false,
    };
    const commit = vi
      .fn()
      .mockResolvedValueOnce({
        results: [
          { checkoutKey: 'r1', repoLockKey: 'l1', branch: 'feat/a', status: 'done', hash: 'h1' },
          { checkoutKey: 'r2', repoLockKey: 'l2', branch: 'feat/a', status: 'error', code: 'HOOK_FAILED', stderrTail: 'fail' },
        ],
      })
      .mockResolvedValueOnce({
        results: [
          { checkoutKey: 'r2', repoLockKey: 'l2', branch: 'feat/a', status: 'done', hash: 'h2' },
        ],
      });
    const client: GitShipClient = {
      fetchStatus: vi.fn(),
      fetchPlan: vi.fn(async () => plan),
      commit,
      push: vi.fn(),
    };
    const h = mountHook({ open: true, sessionId: 's1', mode: 'commit', client });
    await h.render();

    await act(async () => {
      h.get().setUnifiedMessage('shared msg');
      h.get().setMessageMode('per-repo');
      h.get().setRepoMessage('r1', 'msg-1');
      h.get().setRepoMessage('r2', 'msg-2');
    });
    expect(h.get().unifiedMessage).toBe('shared msg');
    expect(h.get().perCheckoutMessage.r1).toBe('msg-1');

    await act(async () => {
      await h.get().runCommit(false);
    });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0]![0].repos.map((r: { checkoutKey: string }) => r.checkoutKey)).toEqual(['r1', 'r2']);

    await act(async () => {
      await h.get().runCommit(false);
    });
    expect(commit).toHaveBeenCalledTimes(2);
    expect(commit.mock.calls[1]![0].repos.map((r: { checkoutKey: string }) => r.checkoutKey)).toEqual(['r2']);
  });

  it('600ms 自动收场定时器在关窗后立即取消', async () => {
    vi.useFakeTimers();
    const onAutoClose = vi.fn();
    const plan: SessionGitCommitPlan = {
      repos: [
        {
          status: makeRepoStatus(),
          exclusive: [{ path: 'a.ts', absPath: '/repo/one/a.ts', netAction: 'A', signature: 'sig1' }],
          sharedOrExternal: [],
          worktreeFiles: [],
          otherDirty: [],
          otherDirtyTotal: 0,
          otherDirtyTruncated: false,
          blocked: [],
        },
      ],
      nonGitFileCounts: {},
      shadowUnseenCount: 0,
      probeFailures: [],
      isWorktree: false,
    };
    const client: GitShipClient = {
      fetchStatus: vi.fn(),
      fetchPlan: vi.fn(async () => plan),
      commit: vi.fn(async () => ({
        results: [{ checkoutKey: 'r1', repoLockKey: 'l1', branch: 'feat/a', status: 'done' as const, hash: 'abc' }],
      })),
      push: vi.fn(),
    };
    const props = { open: true, sessionId: 's1', mode: 'commit' as const, client, onAutoClose };
    const h = mountHook(props);
    await h.render();

    await act(async () => {
      h.get().setUnifiedMessage('feat: done');
    });
    await act(async () => {
      await h.get().runCommit(false);
    });
    await h.render({ ...props, open: false });
    await act(async () => {
      vi.advanceTimersByTime(700);
    });
    expect(onAutoClose).not.toHaveBeenCalled();
  });
});
