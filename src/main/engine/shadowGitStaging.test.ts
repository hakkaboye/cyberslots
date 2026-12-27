import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const fsMockState = vi.hoisted(() => ({
  treatAsMissing: false,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      if (fsMockState.treatAsMissing) {
        const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        throw err;
      }
      return actual.lstat(...args);
    },
  };
});

vi.mock('../log/logger', () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { DEFAULT_PATHSPEC_MAX_CHARS, DEFAULT_PATHSPEC_MAX_PATHS } from '../util/gitPathspec';
import { SkippedPathsStore, stageShadowChanges, type ShadowStageHost } from './shadowGitStaging';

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

function createFakeHost(overrides: Partial<ShadowStageHost> = {}): ShadowStageHost {
  return {
    maxFileBytes: () => 10 * 1024 * 1024,
    normalizeRel: (raw) => raw.replace(/\\/g, '/').replace(/^\.\//, ''),
    isValidRel: (clean) => clean.length > 0 && !clean.startsWith('../'),
    isWinFlavor: () => false,
    hasSafeParentChain: () => true,
    git: async () => ({ code: 0, stdout: '', stderr: '', timedOut: false }),
    gitWithInput: async () => ({ code: 0, stdout: '', stderr: '', timedOut: false }),
    runAddWithLockRecovery: async () => ({
      code: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
      lockBlocked: false,
      failureRecorded: false,
    }),
    clearSnapshotFailure: vi.fn(),
    recordAddFailure: vi.fn(),
    skippedPaths: new SkippedPathsStore(),
    ...overrides,
  };
}

describe('shadowGitStaging', () => {
  it('legacy git add 回落严格遵守字符预算，超长单路径显式失败记录且绝不进入 argv', async () => {
    const root = makeTempDir('cs-shadow-chunk-');
    const gitdir = makeTempDir('cs-shadow-git-');
    const paths = Array.from({ length: 10 }, (_, i) => `${'a'.repeat(1800)}-${i}.txt`);

    const addCalls: string[][] = [];
    const host = createFakeHost({
      runAddWithLockRecovery: async (_g, _r, args) => {
        addCalls.push([...args]);
        if (args.includes('--pathspec-from-file=-')) {
          return {
            code: 129,
            stdout: '',
            stderr: 'error: unknown option `pathspec-from-file`',
            timedOut: false,
            lockBlocked: false,
            failureRecorded: false,
          };
        }
        return { code: 0, stdout: '', stderr: '', timedOut: false, lockBlocked: false, failureRecorded: false };
      },
    });

    const res = await (async () => {
      fsMockState.treatAsMissing = true;
      try {
        return await stageShadowChanges(host, gitdir, root, paths);
      } finally {
        fsMockState.treatAsMissing = false;
      }
    })();
    expect(res.code).toBe(0);
    // 主路径保持 --pathspec-from-file=- --pathspec-file-nul
    expect(addCalls[0]).toEqual(['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul']);
    // 10 * 1809 chars > 12000 budget，逐批断言数量闸与含前缀字符预算（+3 余量）。
    const fallbackCalls = addCalls.slice(1);
    expect(fallbackCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of fallbackCalls) {
      expect(call.slice(0, 3)).toEqual(['add', '-A', '--']);
      const chunk = call.slice(3);
      expect(chunk.length).toBeLessThanOrEqual(DEFAULT_PATHSPEC_MAX_PATHS);
      const totalChars = call.reduce((sum, arg) => sum + arg.length + 3, 0);
      expect(totalChars).toBeLessThanOrEqual(DEFAULT_PATHSPEC_MAX_CHARS);
    }
    expect(fallbackCalls.flatMap((c) => c.slice(3))).toEqual(paths);

    // 单路径超 4096 chars：正常路径分片照常暂存，超长路径显式失败记录且绝不进入 add/status argv。
    const longPath = `${'x'.repeat(4200)}.txt`;
    const longPaths = [longPath, 'short-a.txt', 'short-b.txt'];
    const longCalls: string[][] = [];
    const statusCalls: string[][] = [];
    const recordAddFailure = vi.fn();
    const longHost = createFakeHost({
      recordAddFailure,
      git: async (_g, _r, args) => {
        statusCalls.push([...args]);
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      },
      runAddWithLockRecovery: async (_g, _r, args) => {
        longCalls.push([...args]);
        if (args.includes('--pathspec-from-file=-')) {
          return {
            code: 129,
            stdout: '',
            stderr: 'usage: git add [<options>]',
            timedOut: false,
            lockBlocked: false,
            failureRecorded: false,
          };
        }
        return { code: 0, stdout: '', stderr: '', timedOut: false, lockBlocked: false, failureRecorded: false };
      },
    });
    fsMockState.treatAsMissing = true;
    const longRes = await stageShadowChanges(longHost, gitdir, root, longPaths).finally(() => {
      fsMockState.treatAsMissing = false;
    });
    expect(longRes.code).toBe(1);
    expect(longRes.stderr).toContain('pathspec exceeds argv limit');
    expect(longRes.stderr).toContain('1 oversized path(s)');
    expect(longCalls.slice(1)).toEqual([['add', '-A', '--', 'short-a.txt', 'short-b.txt']]);
    expect(longCalls.flat().includes(longPath)).toBe(false);
    expect(statusCalls).toHaveLength(0);
    expect(recordAddFailure).toHaveBeenCalledTimes(1);
    expect(recordAddFailure).toHaveBeenCalledWith(root, {
      scoped: true,
      lockBlocked: false,
      stderr: expect.stringContaining('pathspec exceeds argv limit'),
    });

    // 若正常分片本身失败，随后的 scoped status 重探也不得把超长路径传入 argv。
    const chunkFailStatusCalls: string[][] = [];
    const chunkFailHost = createFakeHost({
      git: async (_g, _r, args) => {
        chunkFailStatusCalls.push([...args]);
        return { code: 0, stdout: ' M short-a.txt\0', stderr: '', timedOut: false };
      },
      runAddWithLockRecovery: async (_g, _r, args) => {
        if (args.includes('--pathspec-from-file=-')) {
          return {
            code: 129,
            stdout: '',
            stderr: 'usage: git add [<options>]',
            timedOut: false,
            lockBlocked: false,
            failureRecorded: false,
          };
        }
        return {
          code: 128,
          stdout: '',
          stderr: 'add failed on valid chunk',
          timedOut: false,
          lockBlocked: false,
          failureRecorded: false,
        };
      },
    });
    fsMockState.treatAsMissing = true;
    const chunkFailRes = await stageShadowChanges(chunkFailHost, gitdir, root, [longPath, 'short-a.txt']).finally(() => {
      fsMockState.treatAsMissing = false;
    });
    expect(chunkFailRes.code).toBe(128);
    expect(chunkFailStatusCalls).toHaveLength(1);
    expect(chunkFailStatusCalls[0]![chunkFailStatusCalls[0]!.length - 1]).toBe('short-a.txt');
    expect(chunkFailStatusCalls.flat().includes(longPath)).toBe(false);
  });

  it('scoped 失败重探 status 批内畸形输出触发该分片逐路径降级，严格保留 !! ignored 语义（不误跳过 R/C 与畸形输出）', async () => {
    const root = makeTempDir('cs-shadow-status-');
    const gitdir = makeTempDir('cs-shadow-status-git-');
    writeFileSync(join(root, 'ign.log'), 'ignored');
    writeFileSync(join(root, 'renamed.txt'), 'renamed');
    writeFileSync(join(root, 'malformed.txt'), 'bad');
    writeFileSync(join(root, 'empty.txt'), 'gone');

    const statusCalls: string[][] = [];
    const addAttempts: string[][] = [];
    let firstAdd = true;
    const host = createFakeHost({
      runAddWithLockRecovery: async (_g, _r, _args, _scoped, stdinInput) => {
        const list = (stdinInput ?? '').split('\0').filter(Boolean);
        addAttempts.push(list);
        if (firstAdd) {
          firstAdd = false;
          return {
            code: 128,
            stdout: '',
            stderr: 'The following paths are ignored by one of your .gitignore files',
            timedOut: false,
            lockBlocked: false,
            failureRecorded: false,
          };
        }
        return { code: 0, stdout: '', stderr: '', timedOut: false, lockBlocked: false, failureRecorded: false };
      },
      git: async (_g, _r, args) => {
        statusCalls.push([...args]);
        const sepIdx = args.indexOf('--');
        const targets = sepIdx >= 0 ? args.slice(sepIdx + 1) : [];
        if (targets.length > 1) {
          // 批量输出混入畸形 token -> 必须降级回逐路径探针以隔离 malformed.txt
          return {
            code: 0,
            stdout: '!! ign.log\0R  renamed.txt\0old.txt\0bad\0',
            stderr: '',
            timedOut: false,
          };
        }
        const target = targets[0]!;
        if (target === 'ign.log') return { code: 0, stdout: '!! ign.log\0', stderr: '', timedOut: false };
        if (target === 'empty.txt') return { code: 0, stdout: '', stderr: '', timedOut: false };
        if (target === 'renamed.txt') return { code: 0, stdout: 'R  renamed.txt\0old.txt\0', stderr: '', timedOut: false };
        return { code: 0, stdout: 'bad\0', stderr: '', timedOut: false };
      },
    });

    const res = await stageShadowChanges(host, gitdir, root, ['ign.log', 'empty.txt', 'renamed.txt', 'malformed.txt']);
    expect(res.code).toBe(0);
    // 1 次整批探针发现畸形 token + 4 次逐路径降级探针
    expect(statusCalls).toHaveLength(5);
    expect(statusCalls[0]!.slice(statusCalls[0]!.indexOf('--') + 1)).toEqual([
      'ign.log',
      'empty.txt',
      'renamed.txt',
      'malformed.txt',
    ]);
    for (const args of statusCalls) {
      expect(args).toContain('--no-renames');
      expect(args).toContain('--porcelain=v1');
      expect(args).toContain('-z');
    }
    // 只有 ign.log（!!）与 empty.txt（空输出）被跳过；R 记录与畸形输出均保留进入重试。
    expect(addAttempts[1]).toEqual(['renamed.txt', 'malformed.txt']);
  });

  it('82 个有效路径 + 1 个被 .gitignore 忽略的 .dev/scope.json 仅执行 1 次批量 git status 并重试 82 个有效路径', async () => {
    const root = makeTempDir('cs-shadow-batch-83-');
    const gitdir = makeTempDir('cs-shadow-batch-83-git-');
    const validPaths = Array.from({ length: 82 }, (_, i) => `src/file-${String(i).padStart(2, '0')}.ts`);
    const allPaths = [...validPaths.slice(0, 40), '.dev/scope.json', ...validPaths.slice(40)];

    const statusCalls: string[][] = [];
    const addAttempts: string[][] = [];
    let firstAdd = true;
    const host = createFakeHost({
      runAddWithLockRecovery: async (_g, _r, _args, _scoped, stdinInput) => {
        const list = (stdinInput ?? '').split('\0').filter(Boolean);
        addAttempts.push(list);
        if (firstAdd) {
          firstAdd = false;
          return {
            code: 128,
            stdout: '',
            stderr: 'The following paths are ignored by one of your .gitignore files:\n.dev/scope.json',
            timedOut: false,
            lockBlocked: false,
            failureRecorded: false,
          };
        }
        return { code: 0, stdout: '', stderr: '', timedOut: false, lockBlocked: false, failureRecorded: false };
      },
      git: async (_g, _r, args) => {
        statusCalls.push([...args]);
        const out = `${validPaths.map((p) => ` M ${p}`).join('\0')}\0!! .dev/scope.json\0`;
        return { code: 0, stdout: out, stderr: '', timedOut: false };
      },
    });

    fsMockState.treatAsMissing = true;
    const res = await stageShadowChanges(host, gitdir, root, allPaths).finally(() => {
      fsMockState.treatAsMissing = false;
    });
    expect(res.code).toBe(0);
    // 83 条路径一次批量 status 完成（绝不退化为 83 次串行子进程）
    expect(statusCalls).toHaveLength(1);
    expect(statusCalls[0]!.slice(0, 7)).toEqual([
      'status',
      '--ignored',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--no-renames',
      '--',
    ]);
    expect(statusCalls[0]!.slice(7)).toEqual(allPaths);
    expect(addAttempts).toHaveLength(2);
    expect(addAttempts[1]).toEqual(validPaths);
  });

  it('批量 status 合法 R/C 与 !! 混合仅执行 1 次；截断 R/C、非法 XY 或非零退出仅对故障分片降级逐路径', async () => {
    const root = makeTempDir('cs-shadow-batch-strict-');
    const gitdir = makeTempDir('cs-shadow-batch-strict-git-');

    // 1. 合法混合批：!!、空记录、合法 R（带配对 origPath）、合法 M -> 仅 1 次批量 status
    const cleanStatusCalls: string[][] = [];
    const cleanAdds: string[][] = [];
    let firstCleanAdd = true;
    const cleanHost = createFakeHost({
      runAddWithLockRecovery: async (_g, _r, _args, _scoped, stdinInput) => {
        cleanAdds.push((stdinInput ?? '').split('\0').filter(Boolean));
        if (firstCleanAdd) {
          firstCleanAdd = false;
          return { code: 128, stdout: '', stderr: 'ignored', timedOut: false, lockBlocked: false, failureRecorded: false };
        }
        return { code: 0, stdout: '', stderr: '', timedOut: false, lockBlocked: false, failureRecorded: false };
      },
      git: async (_g, _r, args) => {
        cleanStatusCalls.push([...args]);
        return {
          code: 0,
          stdout: '!! ign.log\0R  renamed.txt\0old.txt\0 M ok.txt\0',
          stderr: '',
          timedOut: false,
        };
      },
    });
    fsMockState.treatAsMissing = true;
    const cleanRes = await stageShadowChanges(cleanHost, gitdir, root, [
      'ign.log',
      'clean.txt',
      'renamed.txt',
      'ok.txt',
    ]).finally(() => {
      fsMockState.treatAsMissing = false;
    });
    expect(cleanRes.code).toBe(0);
    expect(cleanStatusCalls).toHaveLength(1);
    expect(cleanAdds[1]).toEqual(['renamed.txt', 'ok.txt']);

    // 2. 跨分片故障隔离：102 条路径拆成 100 + 2；第 1 分片一次批量过关，第 2 分片返回截断 R 记录仅对第 2 分片逐路径降级
    const chunk1Paths = Array.from({ length: 100 }, (_, i) => `c1/f-${i}.ts`);
    const chunk2Paths = ['c2/ign.log', 'c2/trunc-rename.ts'];
    const splitStatusCalls: string[][] = [];
    const splitAdds: string[][] = [];
    let firstSplitAdd = true;
    const splitHost = createFakeHost({
      runAddWithLockRecovery: async (_g, _r, _args, _scoped, stdinInput) => {
        splitAdds.push((stdinInput ?? '').split('\0').filter(Boolean));
        if (firstSplitAdd) {
          firstSplitAdd = false;
          return { code: 128, stdout: '', stderr: 'ignored', timedOut: false, lockBlocked: false, failureRecorded: false };
        }
        return { code: 0, stdout: '', stderr: '', timedOut: false, lockBlocked: false, failureRecorded: false };
      },
      git: async (_g, _r, args) => {
        splitStatusCalls.push([...args]);
        const targets = args.slice(args.indexOf('--') + 1);
        if (targets.length === 100) {
          return {
            code: 0,
            stdout: `${targets.map((p) => ` M ${p}`).join('\0')}\0`,
            stderr: '',
            timedOut: false,
          };
        }
        if (targets.length === 2) {
          // 缺配对 origPath 的截断 R 记录 -> 触发第 2 分片逐路径降级
          return { code: 0, stdout: '!! c2/ign.log\0R  c2/trunc-rename.ts\0', stderr: '', timedOut: false };
        }
        if (targets[0] === 'c2/ign.log') return { code: 0, stdout: '!! c2/ign.log\0', stderr: '', timedOut: false };
        return { code: 0, stdout: 'R  c2/trunc-rename.ts\0', stderr: '', timedOut: false };
      },
    });
    fsMockState.treatAsMissing = true;
    const splitRes = await stageShadowChanges(splitHost, gitdir, root, [...chunk1Paths, ...chunk2Paths]).finally(() => {
      fsMockState.treatAsMissing = false;
    });
    expect(splitRes.code).toBe(0);
    // chunk1: 1 次批量；chunk2: 1 次批量 + 2 次逐路径 = 4 次（不是 102 次）
    expect(splitStatusCalls).toHaveLength(4);
    expect(splitAdds[1]).toEqual([...chunk1Paths, 'c2/trunc-rename.ts']);

    // 3. 非法 XY（如 'XX'）或 status 非零退出同样降级逐路径
    for (const badBatch of [
      { code: 0, stdout: 'XX ok.txt\0!! ign.log\0', stderr: '', timedOut: false },
      { code: 128, stdout: '', stderr: 'fatal: status error', timedOut: false },
    ]) {
      const calls: string[][] = [];
      const adds: string[][] = [];
      let first = true;
      const h = createFakeHost({
        runAddWithLockRecovery: async (_g, _r, _args, _scoped, stdinInput) => {
          adds.push((stdinInput ?? '').split('\0').filter(Boolean));
          if (first) {
            first = false;
            return { code: 128, stdout: '', stderr: 'ignored', timedOut: false, lockBlocked: false, failureRecorded: false };
          }
          return { code: 0, stdout: '', stderr: '', timedOut: false, lockBlocked: false, failureRecorded: false };
        },
        git: async (_g, _r, args) => {
          calls.push([...args]);
          const targets = args.slice(args.indexOf('--') + 1);
          if (targets.length > 1) return badBatch;
          return targets[0] === 'ign.log'
            ? { code: 0, stdout: '!! ign.log\0', stderr: '', timedOut: false }
            : { code: 0, stdout: ' M ok.txt\0', stderr: '', timedOut: false };
        },
      });
      fsMockState.treatAsMissing = true;
      const r = await stageShadowChanges(h, gitdir, root, ['ign.log', 'ok.txt']).finally(() => {
        fsMockState.treatAsMissing = false;
      });
      expect(r.code).toBe(0);
      expect(calls).toHaveLength(3);
      expect(adds[1]).toEqual(['ok.txt']);
    }

    // 4. 逐路径降级同样走严格解析（截断/非法 XY 单路径必须保留在 retryPaths）、单路径超时立即短路、可恢复首轮失败不提前 recordAddFailure
    const recFailures: Array<{ scoped: boolean; stderr: string }> = [];
    const timeoutCalls: string[][] = [];
    const timeoutAdds: string[][] = [];
    let firstTimeoutAdd = true;
    const timeoutHost = createFakeHost({
      recordAddFailure: (_r, info) => {
        recFailures.push({ scoped: info.scoped, stderr: info.stderr });
      },
      runAddWithLockRecovery: async (_g, _r, _args, _scoped, stdinInput) => {
        timeoutAdds.push((stdinInput ?? '').split('\0').filter(Boolean));
        if (firstTimeoutAdd) {
          firstTimeoutAdd = false;
          return { code: 128, stdout: '', stderr: 'ignored', timedOut: false, lockBlocked: false, failureRecorded: false };
        }
        return { code: 0, stdout: '', stderr: '', timedOut: false, lockBlocked: false, failureRecorded: false };
      },
      git: async (_g, _r, args) => {
        timeoutCalls.push([...args]);
        const targets = args.slice(args.indexOf('--') + 1);
        if (targets.length > 1) return { code: 128, stdout: '', stderr: 'bad batch', timedOut: false };
        if (targets[0] === 'ign.log') return { code: 0, stdout: '!! ign.log\0', stderr: '', timedOut: false };
        if (targets[0] === 'bad-single.ts') return { code: 0, stdout: 'XX bad-single.ts\0', stderr: '', timedOut: false };
        if (targets[0] === 'slow.ts') return { code: 1, stdout: '', stderr: 'timeout', timedOut: true };
        throw new Error('should short-circuit after single-path timeout');
      },
    });
    fsMockState.treatAsMissing = true;
    const timeoutRes = await stageShadowChanges(timeoutHost, gitdir, root, [
      'ign.log',
      'bad-single.ts',
      'slow.ts',
      'after-slow.ts',
    ]).finally(() => {
      fsMockState.treatAsMissing = false;
    });
    expect(timeoutRes.code).toBe(0);
    // 1 批量 + ign.log + bad-single.ts + slow.ts（超时短路，不查 after-slow.ts）= 4 次
    expect(timeoutCalls).toHaveLength(4);
    expect(timeoutAdds[1]).toEqual(['bad-single.ts', 'slow.ts', 'after-slow.ts']);
    expect(recFailures).toHaveLength(0);
  });
});
