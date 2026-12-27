import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { readSnapshotPairReadOnly, type ReadOnlySnapshotDeps } from './shadowGitReadOnly';
import { SHADOW_SKIPPED_PATHS_NAME } from './shadowGitStaging';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setupRepo(): { root: string; gitdir: string; beforeTree: string; afterTree: string } {
  const root = makeTempDir('sg-ro-root-');
  const gitdir = makeTempDir('sg-ro-git-');
  const git = (args: string[]) =>
    execFileSync('git', [`--git-dir=${gitdir}`, `--work-tree=${root}`, ...args], {
      encoding: 'utf8',
    }).trim();

  git(['init']);
  writeFileSync(join(root, 'a.txt'), 'line1\nline2\n', 'utf8');
  git(['add', 'a.txt']);
  const beforeTree = git(['write-tree']);

  writeFileSync(join(root, 'a.txt'), 'line1\nline2-edited\n', 'utf8');
  writeFileSync(join(root, 'big.txt'), 'x'.repeat(200), 'utf8');
  git(['add', 'a.txt', 'big.txt']);
  const afterTree = git(['write-tree']);

  return { root, gitdir, beforeTree, afterTree };
}

function makeDeps(gitdir: string, overrides: Partial<ReadOnlySnapshotDeps> = {}): ReadOnlySnapshotDeps {
  return {
    gitdirFor: () => gitdir,
    lockRepo: (_key, fn) => fn(),
    normalizeRel: (raw) => raw.replace(/\\/g, '/').replace(/^\.\//, ''),
    isValidRel: (clean) => Boolean(clean) && !clean.startsWith('..') && !clean.includes('\0'),
    isWinFlavor: () => false,
    isBinarySkippedRel: () => false,
    isTimeoutKill: (err) => {
      const e = err as { code?: unknown; killed?: unknown; signal?: unknown } | null;
      return Boolean(e && e.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && e.killed === true && e.signal === 'SIGTERM');
    },
    validTreeHashRe: /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i,
    ...overrides,
  };
}

describe('shadowGitReadOnly', () => {
  it('reads before/after snapshot text inside a single lockRepo call and marks absent side as missing', async () => {
    const { root, gitdir, beforeTree, afterTree } = setupRepo();
    let locks = 0;
    const deps = makeDeps(gitdir, {
      lockRepo: (_key, fn) => {
        locks += 1;
        return fn();
      },
    });
    const res = await readSnapshotPairReadOnly(deps, root, beforeTree, afterTree, join(root, 'a.txt'), {
      maxBytes: 1024,
    });
    expect(locks).toBe(1);
    expect(res).toEqual({
      status: 'ok',
      before: { status: 'ok', content: 'line1\nline2\n' },
      after: { status: 'ok', content: 'line1\nline2-edited\n' },
    });

    const added = await readSnapshotPairReadOnly(deps, root, beforeTree, afterTree, join(root, 'big.txt'), {
      maxBytes: 1024,
    });
    expect(added).toEqual({
      status: 'ok',
      before: { status: 'missing' },
      after: { status: 'ok', content: 'x'.repeat(200) },
    });
  });

  it('rejects oversized blobs via ls-tree size check and respects skipped-paths JSON without lstat', async () => {
    const { root, gitdir, beforeTree, afterTree } = setupRepo();
    const deps = makeDeps(gitdir);

    const oversized = await readSnapshotPairReadOnly(deps, root, beforeTree, afterTree, join(root, 'big.txt'), {
      maxBytes: 100,
    });
    expect(oversized).toEqual({ status: 'binary-or-oversized' });

    const infoDir = join(gitdir, 'info');
    mkdirSync(infoDir, { recursive: true });
    writeFileSync(
      join(infoDir, SHADOW_SKIPPED_PATHS_NAME),
      `\uFEFF${JSON.stringify({ paths: ['a.txt'], truncated: false })}`,
      'utf8',
    );
    const skipped = await readSnapshotPairReadOnly(deps, root, beforeTree, afterTree, join(root, 'a.txt'), {
      maxBytes: 1024,
    });
    expect(skipped).toEqual({ status: 'binary-or-oversized' });

    writeFileSync(
      join(infoDir, SHADOW_SKIPPED_PATHS_NAME),
      JSON.stringify({ paths: [], truncated: true }),
      'utf8',
    );
    const truncated = await readSnapshotPairReadOnly(deps, root, beforeTree, afterTree, join(root, 'a.txt'), {
      maxBytes: 1024,
    });
    expect(truncated).toEqual({ status: 'unavailable' });
  });

  it('maps aborted lock wait to unavailable', async () => {
    const { root, gitdir, beforeTree, afterTree } = setupRepo();
    const deps = makeDeps(gitdir, {
      lockRepo: (_key, _fn, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })));
        }),
    });
    const res = await readSnapshotPairReadOnly(deps, root, beforeTree, afterTree, join(root, 'a.txt'), {
      maxBytes: 1024,
      totalDeadlineMs: 30,
    });
    expect(res).toEqual({ status: 'unavailable' });
  });

  it('returns no-repo without creating empty-excludes, object-missing on absent tree, and rejects binary/corrupt skipped-paths', async () => {
    const missingGitdir = makeTempDir('sg-ro-empty-');
    const missingRoot = makeTempDir('sg-ro-empty-root-');
    const noRepoRes = await readSnapshotPairReadOnly(
      makeDeps(missingGitdir),
      missingRoot,
      'a'.repeat(40),
      'b'.repeat(40),
      join(missingRoot, 'a.txt'),
      { maxBytes: 1024 },
    );
    expect(noRepoRes).toEqual({ status: 'no-repo' });
    expect(existsSync(join(missingGitdir, 'info', 'empty-excludes'))).toBe(false);

    const { root, gitdir, beforeTree, afterTree } = setupRepo();
    const objMiss = await readSnapshotPairReadOnly(
      makeDeps(gitdir),
      root,
      'd'.repeat(40),
      afterTree,
      join(root, 'a.txt'),
      { maxBytes: 1024 },
    );
    expect(objMiss).toEqual({ status: 'object-missing' });

    const infoDir = join(gitdir, 'info');
    mkdirSync(infoDir, { recursive: true });
    writeFileSync(join(infoDir, SHADOW_SKIPPED_PATHS_NAME), '{not-json', 'utf8');
    const corruptRes = await readSnapshotPairReadOnly(
      makeDeps(gitdir),
      root,
      beforeTree,
      afterTree,
      join(root, 'a.txt'),
      { maxBytes: 1024 },
    );
    expect(corruptRes).toEqual({ status: 'unavailable' });

    rmSync(join(infoDir, SHADOW_SKIPPED_PATHS_NAME), { force: true });
    // leading dash filename stays safe via --literal-pathspecs + --
    const dashRes = await readSnapshotPairReadOnly(
      makeDeps(gitdir),
      root,
      beforeTree,
      afterTree,
      join(root, '--help'),
      { maxBytes: 1024 },
    );
    expect(dashRes).toEqual({
      status: 'ok',
      before: { status: 'missing' },
      after: { status: 'missing' },
    });
  });
});
