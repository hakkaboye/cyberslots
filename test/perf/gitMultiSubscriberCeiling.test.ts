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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { probeCheckoutGitStatus, probeSessionGitStatusWithPorcelain } from '../../src/main/worktree/gitShipProbe';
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
  it('同仓 N=1 vs N=4 单飞去重 + Phase 1B 跨订阅收紧上限 + 双仓对照 + 真实 commit 失效真值一致', async () => {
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
    const [burstCls, burstFs, burstProbe, burstShadow] = await Promise.all([
      classifySessionChangeGitStates(entriesA, [repoA.repo], {
        baselineGitHead: repoA.baselineHead,
        baselineGitRoot: repoA.repo,
      }),
      gitStatusWithIgnored(repoA.repo),
      probeCheckoutGitStatus(repoA.repo, repoA.repo),
      sg.diffStat(repoA.repo, shadowTree!, ['a.ts']),
    ]);
    expect(burstCls.get(repoA.fileA)).toBe('uncommitted');
    expect(burstFs.status[repoA.fileA]).toBe('M');
    expect(burstFs.ignored.includes(join(repoA.repo, 'ignored.log'))).toBe(true);
    expect(burstProbe.status.branch).toBe('main');
    expect(burstProbe.status.dirtyCount).toBeGreaterThan(0);
    expect(burstShadow).toBeDefined();
    const burst = drainGitTelemetryWindow();
    const burstCalls = burst?.calls ?? 0;
    const burstGitRunnerCalls = burst?.bySource?.gitRunner.calls ?? 0;
    expect(burstCalls).toBeGreaterThan(0);
    // Phase 1B 收紧：CheckoutGitSnapshotService 单源物化将三订阅共享热探压到 O(1)/checkout
    expect(burstCalls).toBeLessThanOrEqual(14);
    expect(burstGitRunnerCalls).toBeLessThanOrEqual(10);

    // Phase 1B 热重访：紧贴热快照复查三订阅，避免高负载 CI 上前序 ShadowGit 耗时跨过 2s TTL
    await checkoutGitSnapshotService.getCheckoutSnapshot(repoA.repo);
    resetGitTelemetry();
    const [warmCls, warmFs, warmProbe] = await Promise.all([
      classifySessionChangeGitStates(entriesA, [repoA.repo], {
        baselineGitHead: repoA.baselineHead,
        baselineGitRoot: repoA.repo,
      }),
      gitStatusWithIgnored(repoA.repo),
      probeCheckoutGitStatus(repoA.repo, repoA.repo),
    ]);
    expect(warmCls.get(repoA.fileA)).toBe('uncommitted');
    expect(warmFs.status[repoA.fileA]).toBe('M');
    expect(warmProbe.status.branch).toBe('main');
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

    // scope='checkout' 仅作废 repoA：重探 wtDir 仍命中热缓存（先确保 wtDir 处于新鲜热态，防慢 CI 跨 2s TTL）
    await probeCheckoutGitStatus(wtDir, wtDir);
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

  it('fresh:true 击穿热缓存 + 2s 内落盘手改立即可见 + 外部 commit 自动失效 + 子目录工作区不双拼路径 + 特殊仓态', async () => {
    const repoA = createTempGitRepo('cs-git-edge-');
    const subDir = join(repoA.repo, 'packages', 'app');
    mkdirSync(subDir, { recursive: true });
    const subFile = join(subDir, 'index.ts');
    const subIgnored = join(subDir, 'ignored.log');
    const subUntracked = join(subDir, 'new.ts');
    writeFileSync(subFile, 'export const v = 1;\n');
    execFileSync('git', ['add', 'a.ts', 'packages/app/index.ts'], { cwd: repoA.repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add subdir file'], { cwd: repoA.repo, stdio: 'ignore' });

    const entriesSub = [{ path: subFile, status: 'modified' as const, tracked: true }];
    checkoutGitSnapshotService.invalidate();
    resetGitStatusCacheForTest();

    // 1) 刚 commit 后分类为 committed；紧接着（<2s，不调 invalidate）手改磁盘，classify 与 fresh:true 都必须立即看到 dirty/uncommitted
    const committedCls = await classifySessionChangeGitStates(entriesSub, [repoA.repo], {
      baselineGitHead: repoA.baselineHead,
      baselineGitRoot: repoA.repo,
    });
    expect(committedCls.get(subFile)).toBe('committed');

    writeFileSync(subFile, 'export const v = 2;\nexport const extra = true;\n');
    const dirtyCls = await classifySessionChangeGitStates(entriesSub, [repoA.repo], {
      baselineGitHead: repoA.baselineHead,
      baselineGitRoot: repoA.repo,
    });
    // 基线后先提交又继续手改工作树：立即从 committed 翻转为 partial（严禁沿用陈旧 committed 缓存）
    expect(dirtyCls.get(subFile)).toBe('partial');

    // P0 回归：冷 classifyResultCache + 预热干净 snapshotCache（由 fsService/probe 先行写入）后 200ms 内手改文件，
    // classifySessionChangeGitStates 首次未命中缓存时绝不可复用调用前的干净快照把脏文件误标 committed！
    const fileC = join(repoA.repo, 'c.ts');
    writeFileSync(fileC, 'export const c = 1;\n');
    execFileSync('git', ['add', 'c.ts'], { cwd: repoA.repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add c.ts'], { cwd: repoA.repo, stdio: 'ignore' });
    await gitStatusWithIgnored(repoA.repo, { fresh: true }); // 预热干净 snapshotCache
    writeFileSync(fileC, 'export const c = 2;\n'); // 2s 内直接编辑工作树（.git/* 不变）
    const coldClassifyAfterWarmClean = await classifySessionChangeGitStates(
      [{ path: fileC, status: 'modified' as const, tracked: true }],
      [repoA.repo],
      { baselineGitHead: repoA.baselineHead, baselineGitRoot: repoA.repo },
    );
    expect(coldClassifyAfterWarmClean.get(fileC)).toBe('partial');
    // 提交 c.ts 恢复干净基线，避免污染后续外部提交测试的 dirtyCount 断言
    execFileSync('git', ['add', 'c.ts'], { cwd: repoA.repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'commit c.ts edit'], { cwd: repoA.repo, stdio: 'ignore' });

    // Round-2 P0 回归：先于编辑启动的 getCheckoutSnapshot 若晚于编辑完成回写 snapshotCache，
    // 严格单调序列号 minSnapshotSeq 必须阻止冷 classify 复用该陈旧干净快照
    const fileD = join(repoA.repo, 'd.ts');
    writeFileSync(fileD, 'export const d = 1;\n');
    execFileSync('git', ['add', 'd.ts'], { cwd: repoA.repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add d.ts'], { cwd: repoA.repo, stdio: 'ignore' });
    const preEditSeq = checkoutGitSnapshotService.nextSnapshotSeq();
    const cleanSnap = await checkoutGitSnapshotService.getCheckoutSnapshot(repoA.repo, { bypassSnapshotCache: true });
    expect(cleanSnap.kind).toBe('ok');
    const postWarmSeq = checkoutGitSnapshotService.nextSnapshotSeq();
    expect(postWarmSeq).toBeGreaterThan(preEditSeq);
    // 同毫秒内立刻改盘 + 冷分类：minSnapshotSeq > cleanSnap.startedSeq，必须穿透采样看到脏状态
    writeFileSync(fileD, 'export const d = 2;\n');
    const coldAfterSameTickEdit = await classifySessionChangeGitStates(
      [{ path: fileD, status: 'modified' as const, tracked: true }],
      [repoA.repo],
      { baselineGitHead: repoA.baselineHead, baselineGitRoot: repoA.repo },
    );
    expect(coldAfterSameTickEdit.get(fileD)).toBe('partial');
    execFileSync('git', ['add', 'd.ts'], { cwd: repoA.repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'commit d.ts edit'], { cwd: repoA.repo, stdio: 'ignore' });

    // fresh:true 在不调用 invalidate() 的情况下必须击穿热缓存实时探测工作树
    await probeCheckoutGitStatus(repoA.repo, repoA.repo);
    resetGitTelemetry();
    const freshProbe = await probeSessionGitStatusWithPorcelain([repoA.repo], repoA.repo, undefined, { fresh: true });
    expect(freshProbe.status.repos[0]?.dirtyCount).toBeGreaterThan(0);
    expect(drainGitTelemetryWindow()?.calls ?? 0).toBeGreaterThan(0);

    // 2) 子目录工作区 gitStatusWithIgnored 不得双拼 packages/app/packages/app，且 epochOf(subDir) 跟随 checkout 失效
    writeFileSync(subIgnored, 'ignored\n');
    writeFileSync(subUntracked, 'export const n = 1;\n');
    const subStatus = await gitStatusWithIgnored(subDir, { fresh: true });
    expect(subStatus.status[subFile]).toBe('M');
    expect(subStatus.status[subUntracked]).toBe('U');
    expect(subStatus.ignored.includes(subIgnored)).toBe(true);
    const epochBefore = checkoutGitSnapshotService.epochOf(subDir);
    checkoutGitSnapshotService.invalidate(repoA.repo, 'checkout');
    expect(checkoutGitSnapshotService.epochOf(subDir)).not.toBe(epochBefore);

    // 3) 外部直接 git commit（不调用 invalidate）：.git 元数据指纹自动失效并识别新提交
    await probeCheckoutGitStatus(repoA.repo, repoA.repo);
    execFileSync('git', ['add', 'packages/app/index.ts', 'packages/app/new.ts'], { cwd: repoA.repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'external commit'], { cwd: repoA.repo, stdio: 'ignore' });
    resetGitTelemetry();
    const afterExternalCommit = await probeCheckoutGitStatus(repoA.repo, repoA.repo);
    expect(afterExternalCommit.status.dirtyCount).toBe(0);
    expect(drainGitTelemetryWindow()?.calls ?? 0).toBeGreaterThan(0);

    // 4) 特殊仓态：unborn repo / detached HEAD / 非 git 目录
    const unbornDir = mkdtempSync(join(tmpdir(), 'cs-git-unborn-'));
    tempRepos.push(unbornDir);
    execFileSync('git', ['init', '-b', 'main'], { cwd: unbornDir, stdio: 'ignore' });
    const unbornRes = await checkoutGitSnapshotService.getCheckoutSnapshot(unbornDir);
    expect(unbornRes.kind).toBe('ok');
    if (unbornRes.kind === 'ok') {
      expect(unbornRes.snapshot.unborn).toBe(true);
      expect(unbornRes.snapshot.head.kind).toBe('unborn');
      expect(unbornRes.snapshot.branch).toBe('main');
    }

    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoA.repo, encoding: 'utf8' }).trim();
    execFileSync('git', ['checkout', '--detach', headSha], { cwd: repoA.repo, stdio: 'ignore' });
    const detachedRes = await checkoutGitSnapshotService.getCheckoutSnapshot(repoA.repo, { fresh: true });
    expect(detachedRes.kind).toBe('ok');
    if (detachedRes.kind === 'ok') {
      expect(detachedRes.snapshot.detached).toBe(true);
      expect(detachedRes.snapshot.head).toEqual({ kind: 'sha', sha: headSha });
    }

    const plainDir = mkdtempSync(join(tmpdir(), 'cs-non-git-'));
    tempRepos.push(plainDir);
    expect(await checkoutGitSnapshotService.getCheckoutSnapshot(plainDir)).toEqual({ kind: 'non-git' });
  }, 60_000);

  it('Round-3 P0/P1 回归：snapshotCache 单调 startedSeq + peekCanonicalTop 零 spawn + 嵌套 .gitignore/外部 git reset 不得污染 classifyResultCache', async () => {
    const repoR3 = createTempGitRepo('cs-git-r3-');
    const nestedDir = join(repoR3.repo, 'nested', 'deep');
    mkdirSync(nestedDir, { recursive: true });
    const nestedFile = join(nestedDir, 'target.txt');
    const nestedIgnore = join(repoR3.repo, 'nested', '.gitignore');
    writeFileSync(nestedFile, 'v1\n');
    execFileSync('git', ['add', 'a.ts', 'nested/deep/target.txt'], { cwd: repoR3.repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add nested target'], { cwd: repoR3.repo, stdio: 'ignore' });

    checkoutGitSnapshotService.invalidate();
    resetGitStatusCacheForTest();

    // 1) startedSeq 严格单调递增，且热态 peekCanonicalTop 零 spawn 返回真实 canonicalTop
    const snap1 = await checkoutGitSnapshotService.getCheckoutSnapshot(nestedDir);
    expect(snap1.kind).toBe('ok');
    resetGitTelemetry();
    const peekedTop = checkoutGitSnapshotService.peekCanonicalTop(nestedDir);
    expect(peekedTop).toBe(snap1.kind === 'ok' ? snap1.snapshot.identity.canonicalTop : '');
    expect(drainGitTelemetryWindow()?.calls ?? 0).toBe(0);

    const snap2 = await checkoutGitSnapshotService.getCheckoutSnapshot(repoR3.repo, { bypassSnapshotCache: true });
    expect(snap2.kind).toBe('ok');
    if (snap1.kind === 'ok' && snap2.kind === 'ok') {
      expect(snap2.startedSeq).toBeGreaterThan(snap1.startedSeq);
    }

    // 2) 先将 nested/deep/target.txt 分类为 committed 并预热 classifyResultCache，
    // 紧接着（不调 invalidate）在中间祖先目录写嵌套 .gitignore + 移除跟踪，下一次分类必须立即穿透缓存反映 ignored
    const entries = [{ path: nestedFile, status: 'modified' as const, tracked: true }];
    const clsCommitted = await classifySessionChangeGitStates(entries, [repoR3.repo], {
      baselineGitHead: repoR3.baselineHead,
      baselineGitRoot: repoR3.repo,
    });
    expect(clsCommitted.get(nestedFile)).toBe('committed');

    // 未经 invalidate 的外部 git reset --hard HEAD~1（恢复文件为未跟踪），分类绝不可继续命中陈旧 committed
    execFileSync('git', ['reset', '--soft', 'HEAD~1'], { cwd: repoR3.repo, stdio: 'ignore' });
    const clsAfterReset = await classifySessionChangeGitStates(entries, [repoR3.repo], {
      baselineGitHead: repoR3.baselineHead,
      baselineGitRoot: repoR3.repo,
    });
    expect(clsAfterReset.get(nestedFile)).toBe('staged');

    // 再切回未跟踪并写嵌套 .gitignore → 分类必须立即翻转为 ignored（祖先 .gitignore 指纹生效）
    execFileSync('git', ['reset', 'HEAD', 'nested/deep/target.txt'], { cwd: repoR3.repo, stdio: 'ignore' });
    writeFileSync(nestedIgnore, 'target.txt\n');
    const clsIgnored = await classifySessionChangeGitStates(entries, [repoR3.repo], {
      baselineGitHead: repoR3.baselineHead,
      baselineGitRoot: repoR3.repo,
    });
    expect(clsIgnored.get(nestedFile)).toBe('ignored');

    // Round-4 P1 回归：pathIgnoreCache 仅缓存纯 `!!` 忽略结果，绝不把瞬态工作树脏码缓存进 ignoreSig
    rmSync(nestedIgnore, { force: true });
    execFileSync('git', ['add', 'nested/deep/target.txt'], { cwd: repoR3.repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'recommit nested target'], { cwd: repoR3.repo, stdio: 'ignore' });
    const clsCleanAgain = await classifySessionChangeGitStates(entries, [repoR3.repo], {
      baselineGitHead: repoR3.baselineHead,
      baselineGitRoot: repoR3.repo,
    });
    expect(clsCleanAgain.get(nestedFile)).toBe('committed');
  }, 60_000);
});
