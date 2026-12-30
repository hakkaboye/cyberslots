/**
 * gitMultiSubscriberCeiling — 真实临时 Git 仓的多订阅 Git 子进程上限门禁（契约 785）。
 *
 * 严禁 mock `gitRunner` / `sessionGitState`：直接驱动真实 git 子进程 + `gitTelemetry` 计数，
 * 含三组反假绿对照（同仓 N=1 vs N=4 单飞 / 双独立仓库各自 spawn / 真实 commit 后失效与裸 git status 一致）。
 *
 * 分期阈值说明：
 *  - Phase 0：锁死同 key 单飞 = 1 及现态多订阅跨模块棘轮上限（防回归）；
 *  - Phase 1：`CheckoutGitSnapshotService` 落地同 PR 将跨订阅上限收紧至 O(1)/checkout。
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const shadowUserData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  return `${raw}${sep}cs-git-multi-ud-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => shadowUserData },
}));
vi.mock('../../src/main/log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { ShadowGit } from '../../src/main/engine/shadowGit';
import { gitStatusWithIgnored, resetGitStatusCacheForTest } from '../../src/main/fs/fsService';
import { drainGitTelemetryWindow, resetGitTelemetry } from '../../src/main/system/gitTelemetry';
import { probeCheckoutGitStatus } from '../../src/main/worktree/gitShipProbe';
import {
  classifySessionChangeGitStates,
  invalidateGitClassifyInflight,
  readBaselineGitHead,
} from '../../src/main/worktree/sessionGitState';
import { checkoutGitSnapshotService } from '../../src/main/worktree/checkoutGitSnapshotService';

const tempRepos: string[] = [];

function createTempGitRepo(prefix: string): { repo: string; baselineHead: string; fileA: string; fileB: string } {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  tempRepos.push(repo);
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'perf-test'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'perf-test@example.com'], { cwd: repo, stdio: 'ignore' });
  const fileA = join(repo, 'a.ts');
  const fileB = join(repo, 'b.ts');
  writeFileSync(join(repo, '.gitignore'), 'ignored.log\n');
  writeFileSync(fileA, 'export const a = 1;\n');
  writeFileSync(fileB, 'export const b = 1;\n');
  execFileSync('git', ['add', '.gitignore', 'a.ts', 'b.ts'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  const baselineHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  writeFileSync(fileA, 'export const a = 2;\n');
  writeFileSync(join(repo, 'ignored.log'), 'noise\n');
  return { repo, baselineHead, fileA, fileB };
}

afterEach(() => {
  invalidateGitClassifyInflight();
  resetGitStatusCacheForTest();
  resetGitTelemetry();
  while (tempRepos.length > 0) {
    rmSync(tempRepos.pop()!, { recursive: true, force: true });
  }
  rmSync(shadowUserData, { recursive: true, force: true });
});

describe('gitMultiSubscriberCeiling · 真实临时仓多订阅 Git 子进程门禁', () => {
  it('同仓 N=1 vs N=4 单飞去重 + 跨订阅 Phase 0 棘轮上限 + 双仓对照 + 真实 commit 失效真值一致', async () => {
    const repoA = createTempGitRepo('cs-git-multi-a-');
    const repoB = createTempGitRepo('cs-git-multi-b-');

    const entriesA = [{ path: repoA.fileA, status: 'modified' as const, tracked: true }];
    const entriesB = [{ path: repoB.fileA, status: 'modified' as const, tracked: true }];

    // 对照 1：同仓 N=1 vs N=4 并发 classifySessionChangeGitStates（单飞命中，N=4 不得线性膨胀）
    invalidateGitClassifyInflight();
    resetGitTelemetry();
    const res1 = await classifySessionChangeGitStates(entriesA, [repoA.repo], {
      baselineGitHead: repoA.baselineHead,
      baselineGitRoot: repoA.repo,
    });
    expect(res1.get(repoA.fileA)).toBe('uncommitted');
    const callsN1 = drainGitTelemetryWindow()?.calls ?? 0;
    expect(callsN1).toBeGreaterThan(0);

    invalidateGitClassifyInflight();
    resetGitTelemetry();
    const res4 = await Promise.all(
      Array.from({ length: 4 }, () =>
        classifySessionChangeGitStates(entriesA, [repoA.repo], {
          baselineGitHead: repoA.baselineHead,
          baselineGitRoot: repoA.repo,
        }),
      ),
    );
    for (const r of res4) expect(r.get(repoA.fileA)).toBe('uncommitted');
    const callsN4 = drainGitTelemetryWindow()?.calls ?? 0;
    expect(callsN4).toBe(callsN1);

    // 缓存热命中：二次读取 0 spawn
    resetGitTelemetry();
    const resCached = await classifySessionChangeGitStates(entriesA, [repoA.repo], {
      baselineGitHead: repoA.baselineHead,
      baselineGitRoot: repoA.repo,
    });
    expect(resCached.get(repoA.fileA)).toBe('uncommitted');
    expect(drainGitTelemetryWindow()?.calls ?? 0).toBe(0);

    // 跨订阅并发突发：classifySessionChangeGitStates + gitStatusWithIgnored + probeCheckoutGitStatus + ShadowGit.diffStat
    const sg = new ShadowGit();
    const shadowTree = await sg.snapshot(repoA.repo);
    expect(shadowTree).toBeTruthy();
    invalidateGitClassifyInflight();
    resetGitStatusCacheForTest();
    resetGitTelemetry();
    await Promise.all([
      classifySessionChangeGitStates(entriesA, [repoA.repo], {
        baselineGitHead: repoA.baselineHead,
        baselineGitRoot: repoA.repo,
      }),
      gitStatusWithIgnored(repoA.repo),
      probeCheckoutGitStatus(repoA.repo, repoA.repo),
      sg.diffStat(repoA.repo, shadowTree!, ['a.ts']),
    ]);
    const burst = drainGitTelemetryWindow();
    const burstCalls = burst?.calls ?? 0;
    const burstGitRunnerCalls = burst?.bySource?.gitRunner.calls ?? 0;
    expect(burstCalls).toBeGreaterThan(0);
    // Phase 1B 收紧：CheckoutGitSnapshotService 单源物化将三订阅共享热探压到 O(1)/checkout
    expect(burstCalls).toBeLessThanOrEqual(14);
    expect(burstGitRunnerCalls).toBeLessThanOrEqual(10);

    // Phase 1B 热重访：三订阅复用同一快照，二次并发全命中 0 spawn
    resetGitTelemetry();
    await Promise.all([
      classifySessionChangeGitStates(entriesA, [repoA.repo], {
        baselineGitHead: repoA.baselineHead,
        baselineGitRoot: repoA.repo,
      }),
      gitStatusWithIgnored(repoA.repo),
      probeCheckoutGitStatus(repoA.repo, repoA.repo),
    ]);
    expect(drainGitTelemetryWindow()?.calls ?? 0).toBe(0);

    // 对照 2（反假绿）：两个独立仓库并发必须各自真实 spawn，总量严格大于单仓 N=1
    invalidateGitClassifyInflight();
    resetGitTelemetry();
    const [dualA, dualB] = await Promise.all([
      classifySessionChangeGitStates(entriesA, [repoA.repo], {
        baselineGitHead: repoA.baselineHead,
        baselineGitRoot: repoA.repo,
      }),
      classifySessionChangeGitStates(entriesB, [repoB.repo], {
        baselineGitHead: repoB.baselineHead,
        baselineGitRoot: repoB.repo,
      }),
    ]);
    expect(dualA.get(repoA.fileA)).toBe('uncommitted');
    expect(dualB.get(repoB.fileA)).toBe('uncommitted');
    const dualCalls = drainGitTelemetryWindow()?.calls ?? 0;
    expect(dualCalls).toBeGreaterThan(callsN1);

    // 对照 3（反假绿）：真实 commit 后失效重探，结果从 uncommitted 翻转为 committed，且与裸 git status 一致
    execFileSync('git', ['add', 'a.ts'], { cwd: repoA.repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'commit a'], { cwd: repoA.repo, stdio: 'ignore' });
    const newHead = await readBaselineGitHead(repoA.repo);
    expect(newHead).toBeTruthy();
    expect(newHead).not.toBe(repoA.baselineHead);

    invalidateGitClassifyInflight(repoA.repo);
    resetGitStatusCacheForTest();
    const [afterCommit, fsAfter] = await Promise.all([
      classifySessionChangeGitStates(entriesA, [repoA.repo], {
        baselineGitHead: repoA.baselineHead,
        baselineGitRoot: repoA.repo,
      }),
      gitStatusWithIgnored(repoA.repo, { fresh: true }),
    ]);
    expect(afterCommit.get(repoA.fileA)).toBe('committed');
    const rawPorcelain = execFileSync('git', ['status', '--porcelain'], { cwd: repoA.repo, encoding: 'utf8' }).trim();
    expect(rawPorcelain).toBe('');
    expect(Object.keys(fsAfter.status)).toHaveLength(0);
  }, 60_000);

  it('linked worktree 按 checkoutKey 隔离状态与分支，scope=checkout 局部失效，scope=repo 扇出双向失效', async () => {
    const repoA = createTempGitRepo('cs-git-wt-main-');
    const wtDir = mkdtempSync(join(tmpdir(), 'cs-git-wt-linked-'));
    rmSync(wtDir, { recursive: true, force: true });
    tempRepos.push(wtDir);
    execFileSync('git', ['worktree', 'add', '-b', 'wt-isolated', wtDir, 'HEAD'], { cwd: repoA.repo, stdio: 'ignore' });

    const mainEntries = [{ path: repoA.fileA, status: 'modified' as const, tracked: true }];
    const wtFileA = join(wtDir, 'a.ts');
    const wtEntries = [{ path: wtFileA, status: 'modified' as const, tracked: true }];

    checkoutGitSnapshotService.invalidate();
    resetGitStatusCacheForTest();
    resetGitTelemetry();

    const [mainCls, wtCls, mainProbe, wtProbe] = await Promise.all([
      classifySessionChangeGitStates(mainEntries, [repoA.repo], {
        baselineGitHead: repoA.baselineHead,
        baselineGitRoot: repoA.repo,
      }),
      classifySessionChangeGitStates(wtEntries, [wtDir], {
        baselineGitHead: repoA.baselineHead,
        baselineGitRoot: wtDir,
      }),
      probeCheckoutGitStatus(repoA.repo, repoA.repo),
      probeCheckoutGitStatus(wtDir, wtDir),
    ]);
    // main worktree 有改动且在 main 分支；linked worktree 干净且在 wt-isolated 分支，绝不串态
    expect(mainCls.get(repoA.fileA)).toBe('uncommitted');
    expect(wtCls.get(wtFileA)).not.toBe('uncommitted');
    expect(mainProbe.status.branch).toBe('main');
    expect(wtProbe.status.branch).toBe('wt-isolated');

    // scope='checkout' 仅作废 repoA：重探 wtDir 仍命中热缓存（0 spawn）
    checkoutGitSnapshotService.invalidate(repoA.repo, 'checkout');
    resetGitTelemetry();
    const wtWarmProbe = await probeCheckoutGitStatus(wtDir, wtDir);
    expect(wtWarmProbe.status.branch).toBe('wt-isolated');
    expect(drainGitTelemetryWindow()?.calls ?? 0).toBe(0);

    // scope='repo' 扇出到同仓全部 worktree：重探 wtDir 必须真实重新 spawn
    checkoutGitSnapshotService.invalidate(repoA.repo, 'repo');
    resetGitTelemetry();
    const wtColdProbe = await probeCheckoutGitStatus(wtDir, wtDir);
    expect(wtColdProbe.status.branch).toBe('wt-isolated');
    expect(drainGitTelemetryWindow()?.calls ?? 0).toBeGreaterThan(0);
  }, 60_000);
});
