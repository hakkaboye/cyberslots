import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { harnessRequest } from '../../../scripts/harness/profile.mjs';
import { Harness } from '../sdk/harness';

async function readRecentRendererLogs(logsDir: string): Promise<string> {
  const names = (await readdir(logsDir))
    .filter((name) => /^renderer-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
    .sort()
    .slice(-2);
  if (names.length === 0) throw new Error(`No renderer log files found in ${logsDir}`);
  const contents = await Promise.all(names.map((name) => readFile(join(logsDir, name), 'utf8')));
  return contents.join('\n');
}

describe('E2E 可观测性与游标', () => {
  it('日志 ACK 有真实分类计数，跨 boot 游标显式 reset', async () => {
    const harness = await Harness.attach();
    const marker = `e2e-log-${crypto.randomUUID()}`;
    await harness.eval((value) => {
      (window as unknown as { __CS_HARNESS__?: { probeLog: (msg: string) => void } }).__CS_HARNESS__?.probeLog(value);
    }, marker);
    const flushed = await harness.flush() as {
      renderer: {
        ack: {
          accepted: number;
          written: number;
          failedWrite: number;
          failedBuild: number;
          droppedOverLimit: number;
        };
      };
      mobile: { unavailable: boolean };
    };
    expect(flushed.renderer.ack.failedWrite).toBe(0);
    expect(flushed.renderer.ack.failedBuild).toBe(0);
    expect(flushed.renderer.ack.droppedOverLimit).toBe(0);
    expect(flushed.renderer.ack.accepted).toBeGreaterThan(0);
    expect(flushed.renderer.ack.written).toBeGreaterThan(0);
    expect(flushed.mobile.unavailable).toBe(true);
    await harness.flush();
    // 读最新 2 份按天切分的 renderer 日志，避免跨午夜/时区边界的日期文件名 flake。
    const rendererLog = await readRecentRendererLogs(join(harness.paths.userdata, 'logs'));
    expect(rendererLog).toContain(marker);
    expect(rendererLog).toContain('harness.e2e');
    const ring = await harnessRequest(harness.instance, 'GET', '/events/ring?since=old-boot:1');
    expect(ring).toMatchObject({ gap: true, reset: true });
  });
});
