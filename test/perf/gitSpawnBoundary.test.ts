import { describe, expect, it } from 'vitest';

import {
  drainGitTelemetryWindow,
  recordGitCall,
  resetGitTelemetry,
} from '../../src/main/system/gitTelemetry';

describe('gitTelemetry 窗口聚合与体积包络', () => {
  it('聚合多子命令时严格有界（≤8 topOps、<4KiB、零路径/参数泄漏）且 drain 后归零', () => {
    resetGitTelemetry();
    const secretPath = '/home/secret/repo-token-xyz';
    for (let i = 0; i < 40; i += 1) {
      recordGitCall('gitRunner', ['-C', secretPath, `op-${i}`, '--secret=abc'], i * 10, { ok: i % 5 !== 0, timedOut: i === 39 }, 1000 + i);
      recordGitCall('shadowGit', ['--git-dir', secretPath, 'diff', '--numstat'], 12, { ok: true }, 1000 + i);
    }
    const snap = drainGitTelemetryWindow(2000);
    expect(snap).not.toBeNull();
    expect(snap!.calls).toBe(80);
    expect(snap!.errors).toBe(8);
    expect(snap!.timeouts).toBe(1);
    expect(snap!.topOps.length).toBeLessThanOrEqual(8);
    expect(snap!.otherOps).toBeGreaterThan(0);

    const json = JSON.stringify(snap);
    expect(Buffer.byteLength(json, 'utf8')).toBeLessThan(4096);
    expect(json).not.toContain(secretPath);
    expect(json).not.toContain('secret=abc');

    expect(drainGitTelemetryWindow(3000)).toBeNull();
  });

  it('单轮空变更集探测子进程预算 ≤ 13（含 2× 回归反例守卫）', async () => {
    // 使用 gitRunner.ts 统计口径核验 detectRepoOpInProgress 压缩为 1 次 rev-parse + resolvePushTarget 为 2 次。
    const { detectRepoOpInProgress, resolvePushTarget } = await import('../../src/main/worktree/gitShipProbe');
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { execFileSync } = await import('node:child_process');

    const repo = mkdtempSync(join(tmpdir(), 'cs-git-budget-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 't'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 't@t'], { cwd: repo, stdio: 'ignore' });
      writeFileSync(join(repo, 'a.txt'), '1\n');
      execFileSync('git', ['add', 'a.txt'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

      resetGitTelemetry();
      await detectRepoOpInProgress(repo);
      const opSnap = drainGitTelemetryWindow();
      expect(opSnap?.calls).toBe(1);

      resetGitTelemetry();
      await resolvePushTarget(repo, 'main', []);
      const pushSnap = drainGitTelemetryWindow();
      expect(pushSnap?.calls).toBeLessThanOrEqual(3);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);
});
