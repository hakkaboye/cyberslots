import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tempDir = vi.hoisted(() => {
  process.env.CS_LOG_LEVEL = 'debug';
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  return `${raw}${sep}cs-logger-async-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => tempDir },
}));

import { flushLogsAsync, flushLogsSync, log, logDir, logMainWithCounts } from './logger';

function readMainLogLines(): Array<{ level: string; scope: string; msg: string }> {
  const dir = logDir();
  const files = readdirSync(dir).filter((f) => f.startsWith('main-') && f.endsWith('.jsonl'));
  const lines: Array<{ level: string; scope: string; msg: string }> = [];
  for (const f of files) {
    const raw = readFileSync(join(dir, f), 'utf8').trim();
    if (!raw) continue;
    for (const line of raw.split('\n')) {
      lines.push(JSON.parse(line) as { level: string; scope: string; msg: string });
    }
  }
  return lines;
}

beforeEach(() => {
  mkdirSync(logDir(), { recursive: true });
});

afterEach(async () => {
  await flushLogsAsync();
  rmSync(logDir(), { recursive: true, force: true });
  mkdirSync(logDir(), { recursive: true });
});

afterAll(async () => {
  await flushLogsAsync();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('logger 主进程选择性异步微批与顺序保障', () => {
  it('log.info / log.debug 真正进入异步缓冲（同步调用瞬间零落盘），经 setImmediate 自动排空后完整可读', async () => {
    log.info('perf.test', 'msg-1');
    log.debug('perf.test', 'msg-2-debug');
    // 反假绿：未到下轮事件循环前不得同步落盘（退化回同步 writeLine 此断言必红）
    expect(readMainLogLines()).toHaveLength(0);

    // 不显式调 flushLogsAsync，等待 setImmediate 自主排空
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    const lines = readMainLogLines();
    expect(lines.map((l) => `${l.level}:${l.msg}`)).toEqual(['info:msg-1', 'debug:msg-2-debug']);
  });

  it('log.warn / log.error 同步落盘前先刷空待写 info 缓冲，且在途 drainAsync 期间也严保磁盘 FIFO 时间序', async () => {
    log.info('app.test', 'before-warn-1');
    log.info('app.test', 'before-warn-2');
    log.warn('app.test', 'critical-warn');
    log.info('app.test', 'before-error-3');
    log.error('app.test', 'critical-error');
    const lines = readMainLogLines();
    expect(lines.map((l) => `${l.level}:${l.msg}`)).toEqual([
      'info:before-warn-1',
      'info:before-warn-2',
      'warn:critical-warn',
      'info:before-error-3',
      'error:critical-error',
    ]);

    // 触发异步 drainAsync 在途时追加 info + error：必须严格 FIFO 不乱序
    log.info('app.race', 'step-1');
    const drainingPromise = flushLogsAsync();
    log.info('app.race', 'step-2');
    log.error('app.race', 'step-3');
    await drainingPromise;
    await flushLogsAsync();
    const afterRace = readMainLogLines().filter((l) => l.scope === 'app.race');
    expect(afterRace.map((l) => `${l.level}:${l.msg}`)).toEqual([
      'info:step-1',
      'info:step-2',
      'error:step-3',
    ]);
  });

  it('高水位（≥256 行）自动同步泄洪防无界积压，flushLogsSync 退出路径零丢失', () => {
    for (let i = 0; i < 260; i += 1) {
      log.info('app.burst', `burst-${i}`);
    }
    // 256 行触发高水位立即同步刷盘，磁盘已可见前 256 条
    expect(readMainLogLines().length).toBeGreaterThanOrEqual(256);

    log.info('app.shutdown', 'closing-step-1');
    log.info('app.shutdown', 'closing-step-2');
    flushLogsSync();
    const all = readMainLogLines();
    expect(all.filter((l) => l.scope === 'app.burst')).toHaveLength(260);
    expect(all.filter((l) => l.scope === 'app.shutdown').map((l) => l.msg)).toEqual([
      'closing-step-1',
      'closing-step-2',
    ]);
  });

  it('logMainWithCounts 即使在异步 drainAsync 在途时也必须同步落盘后才返回 written=1，且目录被删后 ENOENT 可单条自愈不丢后续批', async () => {
    log.info('app.bg', 'bg-1');
    const draining = flushLogsAsync();
    const counts = logMainWithCounts('warn', 'remote.rpc', 'mobile boot verdict', { bootId: 'b-1' });
    expect(counts.written).toBe(1);
    // 返回 written=1 的瞬间，磁盘上必已落盘（崩溃前绝不假 ACK）
    expect(readMainLogLines().some((l) => l.msg === 'mobile boot verdict')).toBe(true);
    await draining;

    // 模拟日志目录在异步写前被外部清理：drainAsync 遇 ENOENT 自动 mkdir 重试，后续消息零丢失
    rmSync(logDir(), { recursive: true, force: true });
    log.info('app.enoent', 'after-dir-removed-1');
    log.info('app.enoent', 'after-dir-removed-2');
    await flushLogsAsync();
    expect(readMainLogLines().filter((l) => l.scope === 'app.enoent').map((l) => l.msg)).toEqual([
      'after-dir-removed-1',
      'after-dir-removed-2',
    ]);

    // emergencyExit 同步刷盘在退出路径不丢任何待写缓冲
    log.info('app.exit', 'last-gasp');
    flushLogsSync({ emergencyExit: true });
    expect(readMainLogLines().some((l) => l.msg === 'last-gasp')).toBe(true);
  });
});
