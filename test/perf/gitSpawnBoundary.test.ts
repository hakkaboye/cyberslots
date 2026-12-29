import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const shadowUserData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  return `${raw}${sep}cs-git-boundary-ud-${process.pid}-${Date.now()}`;
});
vi.mock('electron', () => ({
  app: { getPath: () => shadowUserData },
}));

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

  it('ShadowGit 辅助路径（merge3 / checkIgnored / showBytes）全部纳入 shadowGit 遥测统计', async () => {
    const { ShadowGit } = await import('../../src/main/engine/shadowGit');
    const ws = mkdtempSync(join(tmpdir(), 'cs-shadow-tel-'));
    try {
      writeFileSync(join(ws, '.gitignore'), 'ignored.log\n');
      writeFileSync(join(ws, 'keep.txt'), 'hello\n');
      writeFileSync(join(ws, 'ignored.log'), 'skip\n');

      const sg = new ShadowGit();
      const tree = await sg.snapshot(ws);
      expect(tree).toBeTruthy();

      resetGitTelemetry();
      const merged = await sg.merge3('a\nb\n', 'a\n', 'a\nc\n');
      expect(merged.conflicts).toBe(1);
      const mergeSnap = drainGitTelemetryWindow();
      expect(mergeSnap?.bySource.shadowGit.calls).toBe(1);
      expect(mergeSnap?.bySource.shadowGit.errors).toBe(0);
      expect(mergeSnap?.topOps).toEqual([{ op: 'sg:merge-file', count: 1 }]);

      resetGitTelemetry();
      const bytes = await sg.showBytes(ws, tree!, join(ws, 'keep.txt'));
      expect(bytes?.toString('utf8')).toBe('hello\n');
      const showSnap = drainGitTelemetryWindow();
      expect(showSnap?.bySource.shadowGit.calls).toBe(1);
      expect(showSnap?.topOps).toEqual([{ op: 'sg:cat-file', count: 1 }]);

      resetGitTelemetry();
      const ign = await sg.checkIgnored(ws, ['ignored.log', 'keep.txt']);
      expect(ign.ok).toBe(true);
      expect(ign.ignored.has('ignored.log')).toBe(true);
      const ignSnap = drainGitTelemetryWindow();
      expect(ignSnap?.bySource.shadowGit.calls).toBe(1);
      expect(ignSnap?.topOps).toEqual([{ op: 'sg:check-ignore', count: 1 }]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(shadowUserData, { recursive: true, force: true });
    }
  }, 60_000);
});
