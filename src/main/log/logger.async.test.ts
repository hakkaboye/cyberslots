import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tempDir = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  return `${raw}${sep}cs-logger-async-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => tempDir },
}));

import { flushLogsAsync, flushLogsSync, log, logDir } from './logger';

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

describe('logger 主进程选择性异步微批与顺序保障', () => {
  it('log.info 异步微批落盘并在 flushLogsAsync 后完整可读', async () => {
    log.info('perf.test', 'msg-1');
    log.info('perf.test', 'msg-2');
    await flushLogsAsync();
    const lines = readMainLogLines();
    expect(lines.map((l) => l.msg)).toEqual(['msg-1', 'msg-2']);
  });

  it('log.warn 同步落盘前先刷空待写 info 缓冲，严保磁盘时间序且不丢日志', () => {
    log.info('app.test', 'before-warn-1');
    log.info('app.test', 'before-warn-2');
    log.warn('app.test', 'critical-warn');
    const lines = readMainLogLines();
    expect(lines.map((l) => `${l.level}:${l.msg}`)).toEqual([
      'info:before-warn-1',
      'info:before-warn-2',
      'warn:critical-warn',
    ]);
  });

  it('flushLogsSync 同步排空待写 info 缓冲（退出路径零丢失）', () => {
    log.info('app.shutdown', 'closing-step-1');
    log.info('app.shutdown', 'closing-step-2');
    flushLogsSync();
    const lines = readMainLogLines();
    expect(lines.map((l) => l.msg)).toEqual(['closing-step-1', 'closing-step-2']);
  });
});
