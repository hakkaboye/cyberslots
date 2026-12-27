import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionChangeEntry } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';
import { gitEnv } from '../worktree/gitRunner';
import { GitShipAppService } from './gitShipApp';
import type { GitShipSessionsPort } from './gitShipPort';

const temps: string[] = [];

function makeTemp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: gitEnv({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }),
  }).trim();
}

function makeMeta(cwd: string, roots: string[]): SessionMeta {
  return {
    id: 's1',
    engine: 'codex',
    title: 'Ship App Test',
    cwd,
    workspaceRoots: roots,
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
  };
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('GitShipAppService', () => {
  it('commitPlan 按独占 / 共编或外部 / otherDirty / blocked / nonGit 分桶并按 A→M→D 排序', async () => {
    const repo = makeTemp('cs-gsapp-repo-');
    const nonGit = makeTemp('cs-gsapp-nongit-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    writeFileSync(join(repo, 'm.ts'), 'm1\n');
    writeFileSync(join(repo, 'd.ts'), 'd1\n');
    writeFileSync(join(repo, 'shared.ts'), 's1\n');
    writeFileSync(join(repo, 'rmc.ts'), 'r1\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init']);

    writeFileSync(join(repo, 'a.ts'), 'new\n');
    writeFileSync(join(repo, 'm.ts'), 'm2\n');
    rmSync(join(repo, 'd.ts'));
    writeFileSync(join(repo, 'shared.ts'), 's2\n');
    writeFileSync(join(repo, 'other.ts'), 'o1\n');
    git(repo, ['rm', '--cached', '-q', 'rmc.ts']);
    writeFileSync(join(repo, 'ad.ts'), 'ad\n');
    git(repo, ['add', 'ad.ts']);
    rmSync(join(repo, 'ad.ts'));
    mkdirSync(join(repo, 'nested'), { recursive: true });
    git(join(repo, 'nested'), ['init', '-b', 'main']);
    writeFileSync(join(nonGit, 'notes.md'), 'hi\n');

    const changes: SessionChangeEntry[] = [
      { path: join(repo, 'a.ts'), name: 'a.ts', status: 'added', adds: 1, dels: 0, sessions: 1 },
      { path: join(repo, 'm.ts'), name: 'm.ts', status: 'modified', adds: 1, dels: 1, sessions: 1 },
      { path: join(repo, 'd.ts'), name: 'd.ts', status: 'deleted', adds: 0, dels: 1, sessions: 1 },
      { path: join(repo, 'shared.ts'), name: 'shared.ts', status: 'modified', adds: 1, dels: 1, sessions: 2 },
      { path: join(nonGit, 'notes.md'), name: 'notes.md', status: 'added', adds: 1, dels: 0, sessions: 1 },
      { path: join(repo, 'ghost.ts'), name: 'ghost.ts', status: 'modified', adds: 1, dels: 0, sessions: 1 },
    ];

    const meta = makeMeta(repo, [repo, nonGit]);
    const port: GitShipSessionsPort = {
      metaOf: (id) => (id === 's1' ? meta : undefined),
      list: () => [meta],
      effectiveWorkspaceRoots: () => [repo, nonGit],
      changesForPlan: async () => changes,
      pathClaimants: async (_sid, _top, absPaths) => {
        const m = new Map();
        const sharedAbs = absPaths.find((p) => p.endsWith('shared.ts'));
        if (sharedAbs) m.set(sharedAbs, [{ sessionId: 's2', title: 'Other', reason: 'pending' as const }]);
        return m;
      },
      assertGitWritable: vi.fn(),
      runGitWrite: async (_sid, _a, fn) => fn(),
      invalidateChangesForTarget: vi.fn(async () => undefined),
    };

    const app = new GitShipAppService({ sessions: port });
    const plan = await app.commitPlan('s1');
    expect(plan.repos).toHaveLength(1);
    const r = plan.repos[0]!;
    expect(r.exclusive.map((e) => `${e.netAction}:${e.path}`)).toEqual(['A:a.ts', 'M:m.ts', 'D:d.ts']);
    expect(r.sharedOrExternal.map((e) => e.path)).toEqual(['shared.ts']);
    expect(r.otherDirty.map((e) => e.path)).toEqual(['other.ts']);
    expect(r.blocked).toEqual(
      expect.arrayContaining([
        { path: 'rmc.ts', reason: 'rm-cached' },
        { path: 'ad.ts', reason: 'staged-deleted' },
        { path: 'nested', reason: 'nested-repo' },
      ]),
    );
    expect(plan.nonGitFileCounts).toEqual({ [nonGit]: 1 });
    expect(plan.shadowUnseenCount).toBe(1);
  }, 60_000);

  it('commit 服务端白名单拒绝不属于会话工作区的 checkoutKey', async () => {
    const repo = makeTemp('cs-gsapp-wl-');
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    writeFileSync(join(repo, 'a.ts'), '1\n');
    git(repo, ['add', 'a.ts']);
    git(repo, ['commit', '-m', 'init']);

    const meta = makeMeta(repo, [repo]);
    const port: GitShipSessionsPort = {
      metaOf: () => meta,
      list: () => [meta],
      effectiveWorkspaceRoots: () => [repo],
      changesForPlan: async () => [],
      pathClaimants: async () => new Map(),
      assertGitWritable: vi.fn(),
      runGitWrite: async (_sid, _a, fn) => fn(),
      invalidateChangesForTarget: vi.fn(async () => undefined),
    };

    const app = new GitShipAppService({ sessions: port });
    const res = await app.commit({
      sessionId: 's1',
      repos: [
        {
          checkoutKey: '/evil/other-repo',
          expectedBranch: 'main',
          expectedHead: '',
          message: 'bad',
          entries: [],
        },
      ],
    });
    expect(res.results[0]?.status).toBe('error');
    expect(res.results[0]?.code).toBe('PROBE_FAILED');
  }, 60_000);
});
