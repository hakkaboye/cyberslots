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

import { join } from 'node:path';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { MessageStore } from '../../src/main/engine/messageStore';
import { SessionUsageLedgerCoordinator } from '../../src/main/engine/session/sessionUsageLedgerCoordinator';
import { SessionUsageRuntimeCoordinator } from '../../src/main/engine/session/sessionUsageRuntimeCoordinator';
import { SessionUsageAsyncCoordinator } from '../../src/main/engine/session/sessionUsageCostAsync';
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

  it('Phase 1B: sessionUsageCostAsync / sessionTurnUsageCostsAsync / usageStatsAsync 全程零同步 readFileSync 且不污染常驻集', async () => {
    const coldId = 'cold-usage-async';
    const dir = await seedColdSession(coldId, 40);
    const reader = new MessageStore(() => dir);
    activeStores.push(reader);
    expect(reader.isResident(coldId)).toBe(false);

    const meta: SessionMeta = {
      id: coldId,
      title: 'Cold Usage Session',
      engine: 'claude',
      modelId: 'claude-sonnet-4-5',
      cwd: dir,
      status: 'closed',
      permissionMode: 'default',
      createdAt: 100,
      updatedAt: 50_000,
    };
    const sessions = new Map([[coldId, { meta, adapter: undefined, adapterEpoch: 0, adapterLastUsedAt: 0, bgAlive: 0, bgPending: 0 }]]);
    const emptyLedger = { entries: () => [], append: () => undefined, removeTurns: () => undefined };
    const settings = { get: () => ({ cnyRate: 7.2, usageGrouping: { enabled: false }, notifications: { enabled: false, onTaskComplete: false, onApproval: false, onError: false } }) };

    const ledgerCoord = new SessionUsageLedgerCoordinator({
      sessions,
      messageStore: reader,
      settings,
      userDataDir: dir,
      usageLedger: emptyLedger,
      usageRollbackLedger: emptyLedger,
      usageCheckpointLedger: emptyLedger,
      directUsage: { entries: () => [] },
      messagesFile: (sid) => join(dir, `${sid}.json`),
      diskMtimeMs: () => 0,
      tagsUsageRepairedOnWrite: () => false,
      usageRows: (...args) => ledgerCoord.usageRows(...args),
    });

    const runtimeCoord = new SessionUsageRuntimeCoordinator({
      sessions,
      settings,
      usageRollbackLedger: emptyLedger,
      usageCheckpointLedger: emptyLedger,
      usageLedger: emptyLedger,
      resolveModelContextWindow: async () => undefined,
      turnOpen: new Set(),
      turnOutputDuration: new Map(),
      turnIdBase: new Map(),
      maxSessionTurnId: new Map(),
      bgFlushTs: new Map(),
      deferredCompletion: new Set(),
      deferredRealizeTimers: new Map(),
      lastUsageSnapshot: new Map(),
      usageSeedCache: new Map(),
      inFlightTurn: new Map(),
      policyOf: () => ({
        ephemeral: false,
        remoteVisible: true,
        usageRollupExcluded: false,
        suppressSidebar: false,
        suppressUnread: false,
      }),
      messageRevisionStamp: () => undefined,
      getMessages: (sid) => reader.get(sid),
      knownContextWindowFor: () => undefined,
      persistMetas: () => undefined,
      forward: () => undefined,
      raceRoleSessionsOf: () => [],
      usageRows: (...args) => ledgerCoord.usageRows(...args),
      repairLedgerRows: (_sid, _eng, rows) => rows as never,
      authoritativeRowsFor: () => [],
      notifyTaskComplete: () => undefined,
      flushBackgroundUsage: () => undefined,
      tagsUsageRepairedOnWrite: () => false,
      ownUsageCost: (sid) => runtimeCoord.ownUsageCost(sid),
    });

    const asyncCoord = new SessionUsageAsyncCoordinator({
      sessions,
      settings,
      messageStore: reader,
      usageLedgerCoordinator: ledgerCoord,
      usageLedger: emptyLedger,
      usageRollbackLedger: emptyLedger,
      usageCheckpointLedger: emptyLedger,
      directUsage: { entries: () => [] },
      messagesFile: (sid) => join(dir, `${sid}.json`),
      policyOf: () => ({
        ephemeral: false,
        remoteVisible: true,
        usageRollupExcluded: false,
        suppressSidebar: false,
        suppressUnread: false,
      }),
      raceRoleSessionsOf: () => [],
      tagsUsageRepairedOnWrite: () => false,
      turnUsageCosts: (sid, turns) => runtimeCoord.turnUsageCosts(sid, turns),
    });

    const getSpy = vi.spyOn(reader, 'get');
    fsTelemetry.readFileSyncCalls = 0;

    const cost = await asyncCoord.sessionUsageCostAsync(coldId);
    expect(cost.costUsd).toBeGreaterThan(0);
    expect(cost.byModel.length).toBeGreaterThan(0);
    expect(getSpy).not.toHaveBeenCalled();
    expect(fsTelemetry.readFileSyncCalls).toBe(0);
    expect(reader.isResident(coldId)).toBe(false);

    const turnCosts = await asyncCoord.sessionTurnUsageCostsAsync(coldId, new Set(['te-1', 'te-40']));
    expect(turnCosts).toHaveLength(2);
    expect(turnCosts.every((t) => t.cost > 0)).toBe(true);
    expect(getSpy).not.toHaveBeenCalled();
    expect(fsTelemetry.readFileSyncCalls).toBe(0);
    expect(reader.isResident(coldId)).toBe(false);

    const stats = await asyncCoord.usageStatsAsync({ startTs: 0, endTs: 100_000 });
    expect(stats.totals.requests).toBe(40);
    expect(stats.totals.inputTokens).toBe(40_000);
    expect(getSpy).not.toHaveBeenCalled();
    expect(fsTelemetry.readFileSyncCalls).toBe(0);
    expect(reader.isResident(coldId)).toBe(false);

    ledgerCoord.disposeTimers();
  }, 60_000);
});
