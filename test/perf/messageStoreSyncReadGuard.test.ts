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

import { rmSync, utimesSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fsTelemetry = vi.hoisted(() => ({
  guardedDirs: new Set<string>(),
  readFileSyncCalls: 0,
  statSyncCalls: 0,
  existsSyncCalls: 0,
  lstatSyncCalls: 0,
  readdirSyncCalls: 0,
}));

function isGuardedPath(raw: unknown): boolean {
  if (fsTelemetry.guardedDirs.size === 0) return true;
  const p = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
  for (const dir of fsTelemetry.guardedDirs) {
    if (p.startsWith(dir)) return true;
  }
  return false;
}

function resetFsTelemetry(): void {
  fsTelemetry.readFileSyncCalls = 0;
  fsTelemetry.statSyncCalls = 0;
  fsTelemetry.existsSyncCalls = 0;
  fsTelemetry.lstatSyncCalls = 0;
  fsTelemetry.readdirSyncCalls = 0;
}

function expectZeroSyncFs(): void {
  expect({
    readFileSyncCalls: fsTelemetry.readFileSyncCalls,
    statSyncCalls: fsTelemetry.statSyncCalls,
    existsSyncCalls: fsTelemetry.existsSyncCalls,
    lstatSyncCalls: fsTelemetry.lstatSyncCalls,
    readdirSyncCalls: fsTelemetry.readdirSyncCalls,
  }).toEqual({
    readFileSyncCalls: 0,
    statSyncCalls: 0,
    existsSyncCalls: 0,
    lstatSyncCalls: 0,
    readdirSyncCalls: 0,
  });
}

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: vi.fn((...args: Parameters<typeof actual.readFileSync>) => {
      if (isGuardedPath(args[0])) fsTelemetry.readFileSyncCalls += 1;
      return actual.readFileSync(...args);
    }),
    statSync: vi.fn((...args: Parameters<typeof actual.statSync>) => {
      if (isGuardedPath(args[0])) fsTelemetry.statSyncCalls += 1;
      return actual.statSync(...args);
    }),
    existsSync: vi.fn((...args: Parameters<typeof actual.existsSync>) => {
      if (isGuardedPath(args[0])) fsTelemetry.existsSyncCalls += 1;
      return actual.existsSync(...args);
    }),
    lstatSync: vi.fn((...args: Parameters<typeof actual.lstatSync>) => {
      if (isGuardedPath(args[0])) fsTelemetry.lstatSyncCalls += 1;
      return actual.lstatSync(...args);
    }),
    readdirSync: vi.fn((...args: Parameters<typeof actual.readdirSync>) => {
      if (isGuardedPath(args[0])) fsTelemetry.readdirSyncCalls += 1;
      return actual.readdirSync(...args);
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
import { mayUseClaudeAlias } from '../../src/main/engine/session/sessionUsageShared';
import type { UsageLedgerEntry } from '../../src/main/usage/usageLedger';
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

async function seedColdSession(sessionId: string, turns: number, existingDir?: string): Promise<string> {
  const dir = existingDir ?? makePerfTempDir('cs-sync-read-guard-');
  if (!existingDir) {
    tempDirs.push(dir);
    fsTelemetry.guardedDirs.add(dir);
  }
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
  fsTelemetry.guardedDirs.clear();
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

    // 1) 非驻留冷读：零 sync FS（readFileSync/statSync/existsSync/lstatSync/readdirSync）、零 MessageStore.get，调用后仍非驻留
    const readerNonResident = new MessageStore(() => dir);
    activeStores.push(readerNonResident);
    expect(readerNonResident.isResident(coldId)).toBe(false);
    const getSpy1 = vi.spyOn(readerNonResident, 'get');
    resetFsTelemetry();

    const cold = await readerNonResident.readMessagesColdAsync(coldId);
    expect(cold.messages.length).toBe(120);
    expect(cold.resident).toBe(false);
    expect(readerNonResident.isResident(coldId)).toBe(false);

    const tail = await readerNonResident.getRecentTurnsForDesktopAsync(coldId, 2);
    expect(tail.messages.length).toBeGreaterThan(0);
    expect(tail.messages.length).toBeLessThan(120);
    expect(readerNonResident.isResident(coldId)).toBe(false);

    const startup = await readerNonResident.readStartupFactsAsync(coldId, (m) => m.kind === 'user');
    expect(startup).not.toBeNull();
    expect(startup?.message?.id).toBe('u-40');
    expect(readerNonResident.isResident(coldId)).toBe(false);

    expect(getSpy1).not.toHaveBeenCalled();
    expectZeroSyncFs();

    // 2) 桌面异步水合：零 sync FS、零 MessageStore.get
    const readerDesktop = new MessageStore(() => dir);
    activeStores.push(readerDesktop);
    expect(readerDesktop.isResident(coldId)).toBe(false);
    const getSpy2 = vi.spyOn(readerDesktop, 'get');
    resetFsTelemetry();

    const desktopMsgs = await readerDesktop.getForDesktopAsync(coldId);
    expect(desktopMsgs.length).toBe(120);
    expect(getSpy2).not.toHaveBeenCalled();
    expectZeroSyncFs();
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
    resetFsTelemetry();

    const cost = await asyncCoord.sessionUsageCostAsync(coldId);
    expect(cost.costUsd).toBeGreaterThan(0);
    expect(cost.byModel.length).toBeGreaterThan(0);
    expect(getSpy).not.toHaveBeenCalled();
    expectZeroSyncFs();
    expect(reader.isResident(coldId)).toBe(false);

    const turnCosts = await asyncCoord.sessionTurnUsageCostsAsync(coldId, new Set(['te-1', 'te-40']));
    expect(turnCosts).toHaveLength(2);
    expect(turnCosts.every((t) => t.cost > 0)).toBe(true);
    // 安全纵深：未知 sessionId 必须直接返回 [] 且零读盘
    expect(await asyncCoord.sessionTurnUsageCostsAsync('../escape', new Set(['te-1']))).toEqual([]);
    expect(getSpy).not.toHaveBeenCalled();
    expectZeroSyncFs();
    expect(reader.isResident(coldId)).toBe(false);

    // 覆盖 startTs === 0 与 startTs > 0 两条路径（均零 sync FS）
    const statsAll = await asyncCoord.usageStatsAsync({ startTs: 0, endTs: 100_000 });
    expect(statsAll.totals.requests).toBe(40);
    expect(statsAll.totals.inputTokens).toBe(40_000);
    expect(getSpy).not.toHaveBeenCalled();
    expectZeroSyncFs();
    expect(reader.isResident(coldId)).toBe(false);

    ledgerCoord.disposeTimers();
  }, 60_000);

  it('Phase 1B 数值一致性与边界：startTs>0 异步 mtime 过滤 + 回退/检查点/Claude累计修复/赛马汇总/分组/缓存失效与同步完全一致', async () => {
    const dir = makePerfTempDir('cs-usage-parity-');
    tempDirs.push(dir);
    fsTelemetry.guardedDirs.add(dir);

    const mainId = 'parity-main';
    const raceRoleId = 'parity-race-role';
    const staleId = 'parity-stale-old';
    const tBase = Date.now() - 60_000;

    // 写入 3 个真实冷会话：主会话（含 Claude 累计修复基线）、赛马子会话、以及 mtime 很旧的过期会话
    const writer = new MessageStore(() => dir);
    activeStores.push(writer);
    writer.replaceAll(mainId, [
      { id: 'u-1', kind: 'user', turnId: 1, createdAt: tBase + 100, text: 'q1' },
      { id: 'txt-1', kind: 'text', turnId: 1, createdAt: tBase + 200, text: 'a1' },
      {
        id: 'te-1',
        kind: 'turn_end',
        turnId: 1,
        createdAt: tBase + 300,
        durationMs: 1200,
        modelId: 'claude-sonnet-4-5',
        usage: {
          inputTokens: 1200,
          outputTokens: 300,
          cachedInputTokens: 400,
          apiCalls: 1,
          byModel: [{ model: 'claude-sonnet-4-5', inputTokens: 1200, outputTokens: 300, cachedInputTokens: 400, calls: 1 }],
        },
      },
      // 未报用量的正常结束回合（覆盖 unreportedTurns）
      { id: 'u-2', kind: 'user', turnId: 2, createdAt: tBase + 500, text: 'q2' },
      { id: 'te-2-unreported', kind: 'turn_end', turnId: 2, createdAt: tBase + 550, stopReason: 'end_turn' },
    ]);
    writer.replaceAll(raceRoleId, [
      { id: 'ru-1', kind: 'user', turnId: 1, createdAt: tBase + 400, text: 'race prompt' },
      {
        id: 'rte-1',
        kind: 'turn_end',
        turnId: 1,
        createdAt: tBase + 450,
        durationMs: 800,
        modelId: 'claude-sonnet-4-5',
        usage: { inputTokens: 500, outputTokens: 150, cachedInputTokens: 100, apiCalls: 1 },
      },
    ]);
    writer.replaceAll(staleId, [
      { id: 'su-1', kind: 'user', turnId: 1, createdAt: 10_000, text: 'ancient q' },
      {
        id: 'ste-1',
        kind: 'turn_end',
        turnId: 1,
        createdAt: 10_500,
        durationMs: 100,
        modelId: 'claude-sonnet-4-5',
        usage: { inputTokens: 9999, outputTokens: 999, cachedInputTokens: 0, apiCalls: 1 },
      },
    ]);
    await Promise.all([
      writer.snapshot(mainId, { awaitFresh: true }),
      writer.snapshot(raceRoleId, { awaitFresh: true }),
      writer.snapshot(staleId, { awaitFresh: true }),
    ]);
    await writer.flushAll();
    // 将 staleId 的快照文件 mtime 拨回 2020 年，验证 startTs > 0 时异步直接跳过该文件
    const oldDate = new Date('2020-01-01T00:00:00.000Z');
    utimesSync(join(dir, `${staleId}.json`), oldDate, oldDate);

    // 含一条未标 usageRepaired 的 Claude 累计回退行 + 一条重复检查点行 + 一条独立检查点行
    const rollbackEntries: UsageLedgerEntry[] = [
      {
        sessionId: mainId,
        engine: 'claude',
        rows: [
          {
            ts: tBase + 600,
            turnId: 3,
            calls: 1,
            input: 1800,
            output: 450,
            cached: 500,
            model: 'claude-sonnet-4-5',
            engine: 'claude',
            genMs: 600,
            byModel: [{ model: 'claude-sonnet-4-5', inputTokens: 1800, outputTokens: 450, cachedInputTokens: 500, calls: 1 }],
          },
        ],
      },
    ];
    const checkpointEntries: UsageLedgerEntry[] = [
      {
        sessionId: mainId,
        engine: 'claude',
        rows: [
          // 与 live turn 1 重复 → 应被 dropPhantomCheckpointRows 剔除
          {
            ts: tBase + 300,
            turnId: 1,
            calls: 1,
            input: 1200,
            output: 300,
            cached: 400,
            model: 'claude-sonnet-4-5',
            engine: 'claude',
          },
          // turn 4 真实未落盘检查点 → 应保留计入
          {
            ts: tBase + 700,
            turnId: 4,
            calls: 1,
            input: 250,
            output: 80,
            cached: 50,
            model: 'claude-sonnet-4-5',
            engine: 'claude',
            genMs: 300,
          },
        ],
      },
    ];

    const buildRig = (cnyRate: number, usageGroupingEnabled: boolean) => {
      const store = new MessageStore(() => dir);
      activeStores.push(store);
      const metas: SessionMeta[] = [
        {
          id: mainId,
          title: 'Main',
          engine: 'claude',
          modelId: 'claude-sonnet-4-5',
          cwd: dir,
          status: 'closed',
          permissionMode: 'default',
          createdAt: tBase,
          updatedAt: tBase + 1000,
        },
        {
          id: raceRoleId,
          title: 'Race Role',
          engine: 'claude',
          modelId: 'claude-sonnet-4-5',
          cwd: dir,
          status: 'closed',
          permissionMode: 'default',
          createdAt: tBase,
          updatedAt: tBase + 1000,
        },
        {
          id: staleId,
          title: 'Stale Old',
          engine: 'claude',
          modelId: 'claude-sonnet-4-5',
          cwd: dir,
          status: 'closed',
          permissionMode: 'default',
          createdAt: 10_000,
          updatedAt: 10_500,
        },
      ];
      const sessions = new Map(
        metas.map((meta) => [
          meta.id,
          { meta, adapter: undefined, adapterEpoch: 0, adapterLastUsedAt: 0, bgAlive: 0, bgPending: 0 },
        ]),
      );
      const settingsObj = {
        cnyRate,
        usageGrouping: { enabled: usageGroupingEnabled },
        notifications: { enabled: false, onTaskComplete: false, onApproval: false, onError: false },
      };
      const settings = { get: () => settingsObj };
      const mkLedger = (list: UsageLedgerEntry[]) => ({
        entries: () => list,
        entriesForSession: (sid: string) => list.filter((e) => e.sessionId === sid),
        append: () => undefined,
        removeTurns: () => undefined,
      });
      const usageLedger = mkLedger([]);
      const usageRollbackLedger = mkLedger(rollbackEntries);
      const usageCheckpointLedger = mkLedger(checkpointEntries);
      const policyOf = (m: SessionMeta) => ({
        ephemeral: false,
        remoteVisible: true,
        usageRollupExcluded: m.id === raceRoleId,
        suppressSidebar: false,
        suppressUnread: false,
      });
      const raceRoleSessionsOf = (sid: string) => (sid === mainId ? [raceRoleId] : []);
      const tagsUsageRepairedOnWrite = (eng?: string) => eng === 'claude';

      const ledgerCoord = new SessionUsageLedgerCoordinator({
        sessions,
        messageStore: store,
        settings,
        userDataDir: dir,
        usageLedger,
        usageRollbackLedger,
        usageCheckpointLedger,
        directUsage: { entries: () => [] },
        messagesFile: (sid) => join(dir, `${sid}.json`),
        diskMtimeMs: () => 0,
        tagsUsageRepairedOnWrite,
        usageRows: (...args) => ledgerCoord.usageRows(...args),
      });

      const runtimeCoord = new SessionUsageRuntimeCoordinator({
        sessions,
        settings,
        usageRollbackLedger,
        usageCheckpointLedger,
        usageLedger,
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
        policyOf,
        messageRevisionStamp: () => undefined,
        getMessages: (sid) => store.get(sid),
        knownContextWindowFor: () => undefined,
        persistMetas: () => undefined,
        forward: () => undefined,
        raceRoleSessionsOf,
        usageRows: (...args) => ledgerCoord.usageRows(...args),
        repairLedgerRows: (sid, eng, rows) => ledgerCoord.repairLedgerRows(sid, eng, rows),
        authoritativeRowsFor: (sid) => ledgerCoord.authoritativeRowsFor(sid),
        notifyTaskComplete: () => undefined,
        flushBackgroundUsage: () => undefined,
        tagsUsageRepairedOnWrite,
        ownUsageCost: (sid) => runtimeCoord.ownUsageCost(sid),
      });

      const asyncCoord = new SessionUsageAsyncCoordinator({
        sessions,
        settings,
        messageStore: store,
        usageLedgerCoordinator: ledgerCoord,
        usageLedger,
        usageRollbackLedger,
        usageCheckpointLedger,
        directUsage: { entries: () => [] },
        messagesFile: (sid) => join(dir, `${sid}.json`),
        policyOf,
        raceRoleSessionsOf,
        tagsUsageRepairedOnWrite,
        turnUsageCosts: (sid, turns) => runtimeCoord.turnUsageCosts(sid, turns),
      });

      return { store, settingsObj, ledgerCoord, runtimeCoord, asyncCoord };
    };

    for (const usageGroupingEnabled of [false, true]) {
      const asyncRig = buildRig(7.2, usageGroupingEnabled);
      const syncRig = buildRig(7.2, usageGroupingEnabled);
      try {
        // 异步路径：全程零 sync FS、零常驻污染
        const readColdSpy = vi.spyOn(asyncRig.store, 'readMessagesColdAsync');
        resetFsTelemetry();
        const asyncOwn = await asyncRig.asyncCoord.ownUsageCostAsync(mainId);
        const asyncSession = await asyncRig.asyncCoord.sessionUsageCostAsync(mainId);
        const asyncStats = await asyncRig.asyncCoord.usageStatsAsync({
          startTs: tBase - 10_000,
          endTs: Date.now() + 60_000,
        });
        expectZeroSyncFs();
        expect(asyncRig.store.isResident(mainId)).toBe(false);
        expect(asyncRig.store.isResident(raceRoleId)).toBe(false);
        expect(asyncRig.store.isResident(staleId)).toBe(false);
        // staleId 因 mtime < startTs 绝不被冷读
        expect(readColdSpy.mock.calls.some(([sid]) => sid === staleId)).toBe(false);

        // 同步路径对照：数值与结构必须 100% 精确一致
        const syncOwn = syncRig.runtimeCoord.ownUsageCost(mainId);
        const syncSession = syncRig.runtimeCoord.sessionUsageCost(mainId);
        const syncStats = syncRig.ledgerCoord.usageStats({
          startTs: tBase - 10_000,
          endTs: Date.now() + 60_000,
        });

        expect(asyncOwn).toEqual(syncOwn);
        expect(asyncSession).toEqual(syncSession);
        expect(asyncSession.race.sessions).toBe(1);
        expect(asyncSession.race.input).toBe(500);
        expect(asyncStats).toEqual(syncStats);
        // 仅纳入 mainId + raceRoleId（不含 staleId 的 9999）
        expect(asyncStats.totals.inputTokens).toBeLessThan(9000);
        expect(asyncStats.totals.unreportedTurns).toBe(1);

        // ownCostCache 命中与 cnyRate 变更失效（改用无 checkpoint 的 raceRoleId 验证 ownCostCache 命中 + 失效）
        const roleCost1 = await asyncRig.asyncCoord.ownUsageCostAsync(raceRoleId);
        const coldCallsAfterWarm = readColdSpy.mock.calls.filter(([sid]) => sid === raceRoleId).length;
        const roleCostCached = await asyncRig.asyncCoord.ownUsageCostAsync(raceRoleId);
        expect(roleCostCached).toEqual(roleCost1);
        expect(readColdSpy.mock.calls.filter(([sid]) => sid === raceRoleId).length).toBe(coldCallsAfterWarm);
        // 变更 cnyRate 使缓存失效重算且无异常
        asyncRig.settingsObj.cnyRate = 8.0;
        const roleCostRepriced = await asyncRig.asyncCoord.ownUsageCostAsync(raceRoleId);
        expect(roleCostRepriced).toEqual(syncRig.runtimeCoord.ownUsageCost(raceRoleId));
      } finally {
        asyncRig.ledgerCoord.disposeTimers();
        syncRig.ledgerCoord.disposeTimers();
      }
    }

    // 回归验证 mayUseClaudeAlias：即使模型名是带变体后缀的 `sonnet[1m]`，只要 engine 为 claude 即返回 true
    expect(
      mayUseClaudeAlias(
        'claude',
        [{ ts: 1, calls: 1, input: 10, output: 5, cached: 0, model: 'sonnet[1m]' }],
        [],
      ),
    ).toBe(true);
    expect(
      mayUseClaudeAlias(
        'codex',
        [{ ts: 1, calls: 1, input: 10, output: 5, cached: 0, model: 'gpt-5' }],
        [],
      ),
    ).toBe(false);
  }, 60_000);
});
