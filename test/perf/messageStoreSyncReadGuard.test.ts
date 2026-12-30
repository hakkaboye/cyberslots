/**
 * messageStoreSyncReadGuard — 热路径禁止同步 `MessageStore.get()` / `readFileSync` 回归门禁（契约 785）。
 *
 * 含反假绿正对照：显式验证直接调 `store.get(coldId)` 必然触发 `coldLoads > 0 && readFileSyncCalls > 0`
 * 且将其拉为常驻；再断言已异步化的冷读热路径全部满足 `syncColdReads === 0 && readFileSyncCalls === 0`，
 * 且非常驻读取后 `store.isResident(coldId) === false`。
 *
 * 分期说明：
 *  - Phase 0：锁定 `readMessagesColdAsync` / `getForDesktopAsync` / `getRecentTurnsForDesktopAsync` / `readStartupFactsAsync`；
 *  - Phase 1：完成 `sessionUsageCostAsync` 与 `sessionTurnUsageCostsAsync` 异步化后同 PR 迁入零同步读名单。
 */

import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fsTelemetry = vi.hoisted(() => ({ readFileSyncCalls: 0 }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: vi.fn((...args: Parameters<typeof actual.readFileSync>) => {
      fsTelemetry.readFileSyncCalls += 1;
      return actual.readFileSync(...args);
    }),
  };
});
vi.mock('../../src/main/log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { UnifiedMessage } from '@shared/types';
import { MessageStore } from '../../src/main/engine/messageStore';
import { makePerfTempDir } from './helpers';

const tempDirs: string[] = [];
const activeStores: MessageStore[] = [];

function buildColdMessages(turns: number): UnifiedMessage[] {
  const msgs: UnifiedMessage[] = [];
  for (let t = 1; t <= turns; t += 1) {
    msgs.push(
      { id: `u-${t}`, kind: 'user', turnId: t, createdAt: t * 1000, text: `Turn ${t} prompt` },
      { id: `txt-${t}`, kind: 'text', turnId: t, createdAt: t * 1000 + 1, text: `Turn ${t} reply `.repeat(30) },
      {
        id: `te-${t}`,
        kind: 'turn_end',
        turnId: t,
        createdAt: t * 1000 + 2,
        durationMs: 250,
        modelId: 'claude-sonnet-4-5',
        usage: { inputTokens: 1000, outputTokens: 200, cachedInputTokens: 300, apiCalls: 1 },
      },
    );
  }
  return msgs;
}

async function seedColdSession(sessionId: string, turns: number): Promise<string> {
  const dir = makePerfTempDir('cs-sync-read-guard-');
  tempDirs.push(dir);
  const writer = new MessageStore(() => dir);
  activeStores.push(writer);
  writer.replaceAll(sessionId, buildColdMessages(turns));
  await writer.snapshot(sessionId, { awaitFresh: true });
  await writer.flushAll();
  return dir;
}

afterEach(async () => {
  for (const s of activeStores.splice(0)) {
    await s.flushAll().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});

describe('messageStoreSyncReadGuard · 热路径零同步冷读门禁', () => {
  it('正对照（反假绿）：直接调 MessageStore.get(coldId) 必触发 sync readFileSync 并将其拉为常驻', async () => {
    const coldId = 'cold-control';
    const dir = await seedColdSession(coldId, 20);
    const reader = new MessageStore(() => dir);
    activeStores.push(reader);
    expect(reader.isResident(coldId)).toBe(false);

    const getSpy = vi.spyOn(reader, 'get');
    fsTelemetry.readFileSyncCalls = 0;
    const msgs = reader.get(coldId);
    expect(msgs.length).toBe(60);
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(fsTelemetry.readFileSyncCalls).toBeGreaterThan(0);
    expect(reader.isResident(coldId)).toBe(true);
  }, 60_000);

  it('已异步化热路径（readMessagesColdAsync / getRecentTurnsForDesktopAsync / readStartupFactsAsync / getForDesktopAsync）零同步 readFileSync 且非驻留读不污染常驻集', async () => {
    const coldId = 'cold-async-hot';
    const dir = await seedColdSession(coldId, 40);

    // 1) 非驻留冷读：零 sync readFileSync、零 MessageStore.get，调用后仍非驻留
    const readerNonResident = new MessageStore(() => dir);
    activeStores.push(readerNonResident);
    expect(readerNonResident.isResident(coldId)).toBe(false);
    const getSpy1 = vi.spyOn(readerNonResident, 'get');
    fsTelemetry.readFileSyncCalls = 0;

    const cold = await readerNonResident.readMessagesColdAsync(coldId);
    expect(cold.messages.length).toBe(120);
    expect(cold.resident).toBe(false);
    expect(readerNonResident.isResident(coldId)).toBe(false);

    const tail = await readerNonResident.getRecentTurnsForDesktopAsync(coldId, 2);
    expect(tail.messages.length).toBeGreaterThan(0);
    expect(tail.messages.length).toBeLessThan(120);
    expect(readerNonResident.isResident(coldId)).toBe(false);

    const startup = await readerNonResident.readStartupFactsAsync(coldId);
    expect(startup).not.toBeNull();
    expect(readerNonResident.isResident(coldId)).toBe(false);

    expect(getSpy1).not.toHaveBeenCalled();
    expect(fsTelemetry.readFileSyncCalls).toBe(0);

    // 2) 桌面异步水合：零 sync readFileSync、零 MessageStore.get
    const readerDesktop = new MessageStore(() => dir);
    activeStores.push(readerDesktop);
    expect(readerDesktop.isResident(coldId)).toBe(false);
    const getSpy2 = vi.spyOn(readerDesktop, 'get');
    fsTelemetry.readFileSyncCalls = 0;

    const desktopMsgs = await readerDesktop.getForDesktopAsync(coldId);
    expect(desktopMsgs.length).toBe(120);
    expect(getSpy2).not.toHaveBeenCalled();
    expect(fsTelemetry.readFileSyncCalls).toBe(0);
  }, 60_000);
});
