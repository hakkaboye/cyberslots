// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GitCommitPlanRepo, SessionGitStatus } from '@shared/gitShip';
import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { resetSessionGitStatusCacheForTest } from '../../hooks/useSessionGitStatus';
import ChangesBar from '../ChangesBar';
import { ChangesShipFooter } from './ChangesShipFooter';
import GitBranchChip from './GitBranchChip';
import GitCommitDialog from './GitCommitDialog';
import { GitCommitRepoCard } from './GitRepoCard';

const makeSession = (over: Partial<SessionMeta> = {}): SessionMeta => ({
  id: 's-ui',
  engine: 'codex',
  title: 'UI Test',
  cwd: '/repo/a',
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...over,
});

const pushReadyStatus: SessionGitStatus = {
  repos: [
    {
      checkoutKey: 'ck-a',
      repoLockKey: 'lk-a',
      checkoutTop: '/repo/a',
      repoRoot: '/repo/a',
      isLinkedWorktree: false,
      branch: 'feat/ui',
      detached: false,
      unborn: false,
      hasLocalCommit: true,
      headSha: 'abc1234',
      hasUpstream: true,
      upstreamRemote: 'origin',
      upstreamBranch: 'feat/ui',
      pushRemote: 'origin',
      pushBranch: 'feat/ui',
      pushAhead: 2,
      pushBehind: 0,
      remotes: ['origin'],
      dirtyCount: 0,
    },
  ],
  nonGitRoots: [],
  probeFailures: [],
  activeCheckoutKey: 'ck-a',
  isWorktree: false,
};

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

async function renderEl(el: JSX.Element): Promise<HTMLDivElement> {
  const c = document.createElement('div');
  document.body.appendChild(c);
  containers.push(c);
  const r = createRoot(c);
  roots.push(r);
  await act(async () => {
    r.render(el);
  });
  await act(async () => {});
  return c;
}

beforeEach(() => {
  resetSessionGitStatusCacheForTest();
  useChatStore.setState({
    sessions: [makeSession()],
    activeSessionId: 's-ui',
    gitCommitDialog: null,
    gitCommitBusy: false,
    gitPushError: {},
    changesRefreshTick: {},
    worktreeDirtyNonce: 0,
  });
});

afterEach(async () => {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  for (const c of containers.splice(0)) c.remove();
});

describe('gitShip UI 组件', () => {
  it('ChangesShipFooter 在 changes.length === 0 且存在待推送提交时仍挂载并可打开推送弹窗', async () => {
    window.cyberslots = {
      ...window.cyberslots,
      gitSessionStatus: vi.fn(async () => pushReadyStatus),
    };
    const c = await renderEl(<ChangesShipFooter sessionId="s-ui" changes={[]} archived={false} />);
    const footer = c.querySelector('[data-testid="changes-ship-footer"]');
    expect(footer).not.toBeNull();
    expect(footer?.textContent).toContain('2');
    const btn = footer?.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      btn.click();
    });
    expect(useChatStore.getState().gitCommitDialog).toEqual({ sessionId: 's-ui', mode: 'push' });
  });

  it('ChangesShipFooter 在 dirty 且存在待推送提交时按 Commit → Push 顺序渲染', async () => {
    window.cyberslots = {
      ...window.cyberslots,
      gitSessionStatus: vi.fn(async () => ({
        ...pushReadyStatus,
        repos: [{ ...pushReadyStatus.repos[0]!, dirtyCount: 1, pushAhead: 1 }],
      })),
    };
    const c = await renderEl(
      <ChangesShipFooter
        sessionId="s-ui"
        changes={[{ path: '/repo/a/x.ts', name: 'x.ts', status: 'modified', adds: 1, dels: 0, sessions: 1 }]}
        archived={false}
      />,
    );
    const buttons = [...c.querySelectorAll('[data-testid="changes-ship-footer"] button')];
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.textContent).toMatch(/Commit|提交/);
    expect(buttons[1]?.textContent?.trim()).toBe('1');
  });

  it('ChangesBar 展开底行使用 div（非 li）且收起态带 inert', async () => {
    window.cyberslots = {
      ...window.cyberslots,
      gitSessionStatus: vi.fn(async () => ({
        ...pushReadyStatus,
        repos: [{ ...pushReadyStatus.repos[0]!, dirtyCount: 1, pushAhead: 0 }],
      })),
    };
    const c = await renderEl(
      <ChangesBar
        sessionId="s-ui"
        dismissKey="k1"
        entries={[{ path: '/repo/a/x.ts', name: 'x.ts', status: 'modified', adds: 1, dels: 0, sessions: 1 }]}
      />,
    );
    const row = c.querySelector('[data-testid="changes-rail-ship-row"]');
    expect(row).not.toBeNull();
    expect(row?.closest('li')).toBeNull();
    expect(row?.querySelector('li')).toBeNull();
    expect(row?.hasAttribute('inert')).toBe(true);
  });

  it('GitBranchChip 窄宽 hideText 时仅显示图标，普通 Git 仓点击打开只读浮层', async () => {
    window.cyberslots = {
      ...window.cyberslots,
      gitSessionStatus: vi.fn(async () => pushReadyStatus),
    };
    const c = await renderEl(<GitBranchChip sessionId="s-ui" hideText />);
    const btn = c.querySelector('button[aria-label="feat/ui"]') as HTMLButtonElement;
    expect(btn).not.toBeNull();
    expect(btn.textContent?.trim()).toBe('');

    await act(async () => {
      btn.click();
    });
    expect(document.body.textContent).toContain('feat/ui');
  });

  it('GitCommitDialog mode=push 仅调 gitSessionStatus 不调 gitCommitPlan', async () => {
    const gitSessionStatus = vi.fn(async () => pushReadyStatus);
    const gitCommitPlan = vi.fn(async () => {
      throw new Error('must not call gitCommitPlan');
    });
    window.cyberslots = {
      ...window.cyberslots,
      gitSessionStatus,
      gitCommitPlan,
    };
    useChatStore.setState({ gitCommitDialog: { sessionId: 's-ui', mode: 'push' } });
    await renderEl(<GitCommitDialog />);
    expect(gitSessionStatus).toHaveBeenCalledWith('s-ui', { fresh: true });
    expect(gitCommitPlan).not.toHaveBeenCalled();
  });

  it('GitCommitRepoCard 文件行采用 items-baseline + 12/18 行高，非文本项 self-center 且 DiffStat 直挂行容器', async () => {
    const repo: GitCommitPlanRepo = {
      status: pushReadyStatus.repos[0]!,
      exclusive: [],
      sharedOrExternal: [],
      worktreeFiles: [],
      otherDirty: [
        {
          path: '.codebuddy/plans/sample.md',
          absPath: '/repo/a/.codebuddy/plans/sample.md',
          netAction: 'A',
          signature: 'file:abc',
          gitState: 'staged',
          adds: 12,
          dels: 0,
          claimants: [{ sessionId: 'other-1', title: 'Other', reason: 'ledger' }],
        },
      ],
      otherDirtyTotal: 1,
      otherDirtyTruncated: false,
      blocked: [],
    };
    const c = await renderEl(
      <GitCommitRepoCard
        repo={repo}
        isWorktree={false}
        selectedPaths={new Set()}
        disabled={false}
        messageMode="unified"
        repoMessage=""
        onToggleFile={() => {}}
        onSetRepoSelection={() => {}}
        onChangeRepoMessage={() => {}}
      />,
    );
    const row = c.querySelector('button[role="checkbox"]') as HTMLButtonElement;
    expect(row).not.toBeNull();
    expect(row.classList.contains('items-baseline')).toBe(true);
    expect(row.classList.contains('text-[12px]')).toBe(true);
    expect(row.classList.contains('leading-[18px]')).toBe(true);

    const children = [...row.children] as HTMLElement[];
    expect(children[0]?.classList.contains('self-center')).toBe(true);
    expect(children[1]?.textContent).toBe('A');
    expect(children[1]?.classList.contains('text-center')).toBe(true);
    expect(children[1]?.classList.contains('leading-[18px]')).toBe(true);
    expect(children[2]?.classList.contains('items-baseline')).toBe(true);
    const warnIcon = children[2]?.querySelector('svg.lucide-triangle-alert')?.parentElement;
    expect(warnIcon?.classList.contains('self-center')).toBe(true);
    const diffStat = children[3];
    expect(diffStat?.classList.contains('inline-grid')).toBe(true);
    expect(diffStat?.classList.contains('self-center')).toBe(true);
  });
});
