import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockHarnessRequest, mockScreenshot } = vi.hoisted(() => ({
  mockHarnessRequest: vi.fn(),
  mockScreenshot: vi.fn(),
}));

vi.mock('./profile.mjs', () => ({ harnessRequest: mockHarnessRequest }));
vi.mock('./cdp.mjs', () => ({ screenshot: mockScreenshot }));

import { beginRun, finishRun, recordAction, recordArtifact, recordFailureArtifact } from './recorder.mjs';

let root = '';
let paths: Record<string, unknown>;
let instance: Record<string, unknown>;

beforeEach(async () => {
  root = join(tmpdir(), `cs-recorder-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  const runsDir = join(root, 'runs');
  paths = {
    profile: 'recorder-test',
    profileDir: join(root, 'profile'),
    currentRunFile: join(root, 'current-run.json'),
    runsDir,
  };
  instance = {
    bootId: 'boot-test',
    canonicalUserData: join(root, 'profile', 'userdata'),
    health: {
      hmr: false,
      headless: false,
      dpr: 1,
      zoomFactor: 1,
      visibilityState: 'visible',
      electron: 'test-electron',
      node: 'test-node',
    },
  };
  mockHarnessRequest.mockImplementation(async (_instance, _method, path) => {
    if (path === '/logs/flush') {
      return {
        ipc: [],
        renderer: { ack: { accepted: 1, written: 1 }, stats: { droppedEntries: 0, failedBatches: 0, buffered: 0 } },
        mobile: { unavailable: true },
      };
    }
    if (path === '/health') return instance.health;
    return { ok: true };
  });
  mockScreenshot.mockImplementation(async (_page, file: string) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    return file;
  });
});

afterEach(async () => {
  vi.clearAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('Harness recorder 结论与证据', () => {
  it('预期异常保留 expected JSONL 与真实环境元数据，但不判 run 失败', async () => {
    const run = await beginRun(paths, instance, 'negative');
    expect((await stat(join(run.dir, 'errors.ndjson'))).isFile()).toBe(true);
    const result = await recordAction(run, 'negative', async () => {
      throw new Error('Timeout 5000ms while locating intentional missing element');
    }, { expectError: 'Timeout' });
    expect(result).toMatchObject({ ok: true, expected: true });
    await finishRun(run, true);
    const manifest = JSON.parse(await readFile(run.manifestFile, 'utf8'));
    expect(manifest).toMatchObject({ ok: true, hmr: false, headless: false, errorCount: 0, failureReasons: [] });
    expect(manifest.expectedFailures).toHaveLength(1);
    const errors = (await readFile(join(run.dir, 'errors.ndjson'), 'utf8')).trim().split(/\r?\n/).map((line) => JSON.parse(line));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ expected: true, source: 'action' });
    expect(errors[0].signature).not.toContain('5000ms');
  });

  it('真实失败不会被后续成功 flush 覆盖，报告保留首次与最后失败', async () => {
    const run = await beginRun(paths, instance, 'broken');
    await expect(recordAction(run, 'broken', async () => {
      throw new Error('real action failure');
    })).rejects.toThrow('real action failure');
    await recordAction(run, 'logs:flush', async () => ({ ok: true }));
    await finishRun(run, true);
    const manifest = JSON.parse(await readFile(run.manifestFile, 'utf8'));
    expect(manifest.ok).toBe(false);
    expect(manifest.lastAction).toBe('logs:flush');
    expect(manifest.lastActionOk).toBe(true);
    expect(manifest.firstFailureAction).toBe('broken');
    expect(manifest.lastFailureAction).toBe('broken');
    expect(manifest.failureReasons.join('\n')).toContain('real action failure');
    const report = await readFile(join(run.dir, 'report.md'), 'utf8');
    expect(report).toContain('run status: FAIL');
    expect(report).toContain('first failure action: broken');
    expect(report).toContain('real action failure');
  });

  it('成功截图和预期失败截图进入 manifest（相对路径 + size + sha256 + 脱敏 pageUrl），均不制造假失败', async () => {
    const run = await beginRun(paths, instance, 'screenshot');
    const page = { url: () => 'http://127.0.0.1:7777/index.html?token=secret-query#frag' };
    const successful = await recordArtifact(run, page, 'visual', { action: 'screenshot' });
    const expected = await recordFailureArtifact(run, page, 'intentional-negative', { expected: true, action: 'negative' });
    await finishRun(run, true);
    const manifest = JSON.parse(await readFile(run.manifestFile, 'utf8'));
    expect(manifest.ok).toBe(true);
    expect(manifest.artifacts).toHaveLength(2);
    expect(manifest.artifacts.every((entry: string) => entry.startsWith('artifacts/') && !entry.includes(root))).toBe(true);
    expect(successful).toContain(join(run.dir, 'artifacts'));
    expect(expected).toContain(join(run.dir, 'artifacts'));
    expect(manifest.artifactRecords).toHaveLength(2);
    expect(manifest.artifactRecords[0]).toMatchObject({
      action: 'screenshot',
      pageUrl: 'http://127.0.0.1:7777/index.html',
      expectedFailure: false,
      size: 8,
    });
    expect(manifest.artifactRecords[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.artifactRecords[0].pageUrl).not.toContain('secret-query');
    expect(manifest.artifactRecords[1]).toMatchObject({ action: 'negative', expectedFailure: true, size: 8 });
    expect(manifest.failureReasons).toEqual([]);
  });

  it('/trace/run 租约失败也留下带上下文的失败证据', async () => {
    mockHarnessRequest.mockImplementation(async (_instance, _method, path) => {
      if (path === '/trace/run') throw new Error('POST /trace/run request failed: The operation was aborted due to timeout');
      return { ok: true };
    });
    await expect(beginRun(paths, instance, 'mobile:pair')).rejects.toThrow('/trace/run');
    const current = JSON.parse(await readFile(paths.currentRunFile as string, 'utf8'));
    const manifest = JSON.parse(await readFile(join(current.dir, 'manifest.json'), 'utf8'));
    expect(manifest.ok).toBe(false);
    expect(manifest.lastAction).toBe('mobile:pair');
    expect(manifest.failureReasons.join('\n')).toContain('/trace/run');
    const errors = await readFile(join(current.dir, 'errors.ndjson'), 'utf8');
    expect(errors).toContain('trace.run');
    expect(errors).toContain('aborted due to timeout');
  });

  it('声明预期异常但未发生或错误不匹配时必须失败', async () => {
    const run = await beginRun(paths, instance, 'expected-missing');
    const missing = await recordAction(run, 'expected-missing', async () => ({ ok: true }), { expectError: 'Timeout' });
    expect(missing.ok).toBe(false);
    expect(missing.reasons).toContain('expected-error-missing');
    await expect(recordAction(run, 'expected-mismatch', async () => {
      throw new Error('different failure');
    }, { expectError: 'Timeout' })).rejects.toThrow('different failure');
    const manifest = JSON.parse(await readFile(run.manifestFile, 'utf8'));
    expect(manifest.ok).toBe(false);
    expect(manifest.failureReasons.join('\n')).toContain('expected-error-missing');
    expect(manifest.failureReasons.join('\n')).toContain('expected-error-mismatch');
  });

  it('ACK 之后新入队的 buffered 日志不误判失败，但 flush 本身未清空或 dropped/failedBatches 必红', async () => {
    const run = await beginRun(paths, instance, 'buffered-ok', { scenario: 'test/e2e/scenarios/prompts.scenario.ts' });
    mockHarnessRequest.mockImplementationOnce(async () => ({
      ipc: [],
      main: { eventLoopMaxMs: 5 },
      renderer: {
        ack: { accepted: 1, written: 1 },
        stats: {
          droppedEntries: 0,
          failedBatches: 0,
          buffered: 2,
          lastFlush: { token: 't1', ok: true, bufferedAfterFlush: 0, droppedEntries: 0, failedBatches: 0 },
        },
      },
      mobile: { unavailable: true },
    }));
    const okResult = await recordAction(run, 'buffered-ok', async () => ({ ok: true }));
    expect(okResult.ok).toBe(true);

    mockHarnessRequest.mockImplementationOnce(async () => ({
      ipc: [],
      renderer: {
        ack: { accepted: 1, written: 1 },
        stats: {
          droppedEntries: 0,
          failedBatches: 0,
          buffered: 1,
          lastFlush: { token: 't2', ok: false, bufferedAfterFlush: 1, droppedEntries: 0, failedBatches: 0 },
        },
      },
      mobile: { unavailable: true },
    }));
    const badResult = await recordAction(run, 'buffered-fail', async () => ({ ok: true }));
    expect(badResult.ok).toBe(false);
    expect(badResult.reasons).toContain('logs:renderer.stats.buffered:1');
    await finishRun(run, true);
    const historyLines = (await readFile(join(paths.runsDir as string, 'history.jsonl'), 'utf8')).trim().split(/\r?\n/).map((l) => JSON.parse(l));
    expect(historyLines.at(-1)?.scenario).toBe('test/e2e/scenarios/prompts.scenario.ts');
  });

  it('同 action 先写 failure artifact 再抛错时，failedActions/failureReasons 不重复计入', async () => {
    const run = await beginRun(paths, instance, 'act:click-css');
    const page = { url: () => 'http://127.0.0.1:7777/' };
    await expect(recordAction(run, 'act:click-css', async () => {
      await recordFailureArtifact(run, page, 'act:click-css', { action: 'act:click-css' });
      throw new Error('click timeout');
    })).rejects.toThrow('click timeout');
    const manifest = JSON.parse(await readFile(run.manifestFile, 'utf8'));
    expect(manifest.failedActions).toEqual(['act:click-css']);
    expect(manifest.failureReasons.some((r: string) => r === 'artifact:act-click-css')).toBe(false);
    expect(manifest.firstFailureAction).toBe('act:click-css');
  });
});
