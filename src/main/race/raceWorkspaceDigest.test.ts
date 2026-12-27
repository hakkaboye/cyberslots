import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { computeWorkspaceContentDigest, RACE_AUDIT_BOOT_NONCE } from './raceWorkspaceDigest';

function runGit(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

describe('raceWorkspaceDigest · 真实 git 工作区内容指纹', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  function mkDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it('非 git 目录与空路径安全返回 undefined；进程级 RACE_AUDIT_BOOT_NONCE 非空', async () => {
    expect(RACE_AUDIT_BOOT_NONCE.length).toBeGreaterThan(8);
    expect(await computeWorkspaceContentDigest('')).toBeUndefined();
    const plain = mkDir('cs-digest-plain-');
    writeFileSync(join(plain, 'a.txt'), 'hello', 'utf8');
    expect(await computeWorkspaceContentDigest(plain)).toBeUndefined();
  });

  it('0-commit 空仓（unborn HEAD）与已提交仓均输出确定性 sha256，并在内容/删除/提交变化时稳定变键', async () => {
    const repo = mkDir('cs-digest-git-');
    runGit(repo, ['init']);
    writeFileSync(join(repo, 'a.ts'), 'export const v = 1;\n', 'utf8');

    // unborn HEAD + untracked 文件
    const dUnborn1 = await computeWorkspaceContentDigest(repo);
    const dUnborn2 = await computeWorkspaceContentDigest(repo);
    expect(dUnborn1).toMatch(/^[0-9a-f]{64}$/);
    expect(dUnborn1).toBe(dUnborn2);

    // 首次提交后 HEAD 变化 → 指纹变化
    runGit(repo, ['add', 'a.ts']);
    runGit(repo, ['commit', '-m', 'init']);
    const dClean = await computeWorkspaceContentDigest(repo);
    expect(dClean).toMatch(/^[0-9a-f]{64}$/);
    expect(dClean).not.toBe(dUnborn1);

    // 修改文件长度变化 → 指纹变化
    writeFileSync(join(repo, 'a.ts'), 'export const v = 12345;\n', 'utf8');
    const dDirty = await computeWorkspaceContentDigest(repo);
    expect(dDirty).toMatch(/^[0-9a-f]{64}$/);
    expect(dDirty).not.toBe(dClean);

    // 删除已跟踪文件（工作树无实体）→ 仍确定性产出且与脏态不同
    unlinkSync(join(repo, 'a.ts'));
    const dDeleted = await computeWorkspaceContentDigest(repo);
    expect(dDeleted).toMatch(/^[0-9a-f]{64}$/);
    expect(dDeleted).not.toBe(dDirty);
    expect(dDeleted).not.toBe(dClean);
  }, 60_000);
});
