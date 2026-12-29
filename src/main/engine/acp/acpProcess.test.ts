import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  isolate: vi.fn(async () => ({ status: 'skipped' as const, reason: 'test-env' as const })),
}));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('../killTree', () => ({ killEngineTree: vi.fn(), awaitEngineTreeExit: vi.fn(async () => undefined) }));
vi.mock('../../platform/linuxChildIsolation', () => ({
  isolateLinuxChildProcess: mocks.isolate,
}));

import { spawnAcpProcess } from './acpProcess';

function fakeChild(pid: number) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    killed: boolean;
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
  };
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

describe('spawnAcpProcess', () => {
  beforeEach(() => {
    mocks.spawn.mockReset();
    mocks.isolate.mockClear();
  });

  it('derives isolation tag from logScope and falls back to acp', async () => {
    mocks.spawn.mockReturnValueOnce(fakeChild(7101));
    const p1 = spawnAcpProcess({ command: 'agy', args: ['--acp'], cwd: '.', logScope: 'engine.antigravity' });
    expect(mocks.isolate).toHaveBeenCalledWith({ pid: 7101, kind: 'engine-session', tag: 'antigravity' });
    await p1.dispose();

    mocks.isolate.mockClear();
    mocks.spawn.mockReturnValueOnce(fakeChild(7102));
    const p2 = spawnAcpProcess({ command: 'acp', args: [], cwd: '.' });
    expect(mocks.isolate).toHaveBeenCalledWith({ pid: 7102, kind: 'engine-session', tag: 'acp' });
    await p2.dispose();
  });

  it('waitForExitAndDrain 等待 close 排空 exit 之后到达的 stderr 尾并返回权威退出码', async () => {
    const child = fakeChild(7103);
    mocks.spawn.mockReturnValueOnce(child);
    const proc = spawnAcpProcess({ command: 'mcode', args: ['acp'], cwd: '.', rawStdioOnly: true });

    const waiting = proc.waitForExitAndDrain!(1_000);
    // 模拟真实竞态：exit 先到，stderr 尾块稍后排空，最后 close 触发
    child.emit('exit', 1, null);
    child.stderr.write('NODE_MODULE_VERSION 127\n');
    child.stderr.end('requires NODE_MODULE_VERSION 149');
    await new Promise((r) => setTimeout(r, 15));
    child.emit('close', 1, null);

    const settled = await waiting;
    expect(settled).toBeDefined();
    expect(settled!.code).toBe(1);
    expect(settled!.signal).toBeNull();
    expect(settled!.stderrTail).toEqual(['NODE_MODULE_VERSION 127', 'requires NODE_MODULE_VERSION 149']);
    await proc.dispose();
  });

  it('waitForExitAndDrain 在进程未退出时按超时返回 undefined', async () => {
    const child = fakeChild(7104);
    mocks.spawn.mockReturnValueOnce(child);
    const proc = spawnAcpProcess({ command: 'hang', args: [], cwd: '.', rawStdioOnly: true });

    const settled = await proc.waitForExitAndDrain!(30);
    expect(settled).toBeUndefined();
    await proc.dispose();
  });

  it('H10 destroyPipesAfterExitGraceMs：exit 后 close 迟迟不来时先冲刷 stderrCarry 再强毁管道并结算 drain', async () => {
    const child = fakeChild(7105);
    mocks.spawn.mockReturnValueOnce(child);
    const proc = spawnAcpProcess({
      command: 'lingering-child',
      args: ['acp'],
      cwd: '.',
      rawStdioOnly: true,
      destroyPipesAfterExitGraceMs: 40,
    });

    const waiting = proc.waitForExitAndDrain!(1_000);
    child.stderr.write('trailing diagnostic without newline');
    child.emit('exit', 0, null);
    // 故意不发 close（模拟遗留子孙进程继续占住 stdio 管道）
    const settled = await waiting;
    expect(settled).toBeDefined();
    expect(settled!.code).toBe(0);
    expect(settled!.stderrTail).toEqual(['trailing diagnostic without newline']);
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stderr.destroyed).toBe(true);
    await proc.dispose();
  });
});
