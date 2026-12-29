import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import {
  createTestLiveSession,
  makeFakeEngineAdapter,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { setUserPricing } from '../../usage/pricing';
import { log } from '../../log/logger';

vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
import { UsageLedger, type UsageLedgerEntry, type UsageRow } from '../../usage/usageLedger';
import { InFlightTurnTracker } from './inFlightTurnTracker';
import { SessionUsageRuntimeCoordinator, type UsageRuntimeHost } from './sessionUsageRuntimeCoordinator';

function makeMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'race-role-1',
    engine: 'claude',
    title: 'Race Role',
    cwd: '/tmp/ws',
    chatMode: 'work',
    modelId: 'claude-sonnet-4-5',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 2000,
    pinned: false,
    ...over,
  };
}

function makeHarness() {
  const meta = makeMeta();
  let stamp: string | undefined = 'd2000:4096';
  let cnyRate = 7.2;
  let usageGroupingEnabled = false;
  let liveRows: UsageRow[] = [
    {
      ts: 2000,
      turnId: 1,
      calls: 2,
      input: 10_000,
      output: 2_000,
      cached: 1_000,
      model: 'claude-sonnet-4-5',
      display: 'claude-sonnet-4-5',
      engine: 'claude',
    },
  ];
  let rollbackEntries: UsageLedgerEntry[] = [];
  let checkpointEntries: UsageLedgerEntry[] = [];
  const messages: UnifiedMessage[] = [
    {
      id: 'te-1',
      kind: 'turn_end',
      turnId: 1,
      createdAt: 2000,
      durationMs: 3200,
      usage: { inputTokens: 10_000, outputTokens: 2_000, cachedInputTokens: 1_000, apiCalls: 2 },
    } as UnifiedMessage,
  ];
  const getMessages = vi.fn(() => messages);
  const usageRows = vi.fn(() => liveRows);

  const host: UsageRuntimeHost = {
    sessions: new Map([[meta.id, createTestLiveSession(meta)]]),
    settings: {
      get: () => ({
        cnyRate,
        usageGrouping: { enabled: usageGroupingEnabled },
        notifications: { taskComplete: false, question: false, error: false },
      }),
    },
    usageRollbackLedger: { entries: () => rollbackEntries, append: vi.fn(async () => undefined) },
    usageCheckpointLedger: {
      entries: () => checkpointEntries,
      append: vi.fn(async () => undefined),
      removeTurns: vi.fn(async () => undefined),
    },
    usageLedger: { append: vi.fn(async () => undefined) },
    resolveModelContextWindow: vi.fn(async () => undefined),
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
    policyOf: (m) => ({ ...sessionPolicyFor(m), usageRollupExcluded: false }),
    messageRevisionStamp: () => stamp,
    getMessages,
    knownContextWindowFor: () => undefined,
    persistMetas: () => undefined,
    forward: () => undefined,
    raceRoleSessionsOf: () => [],
    usageRows,
    repairLedgerRows: (_sid, _eng, rows) => [...rows],
    authoritativeRowsFor: () => [],
    notifyTaskComplete: () => undefined,
    flushBackgroundUsage: () => undefined,
    tagsUsageRepairedOnWrite: () => false,
    ownUsageCost: (id) => coordinator.ownUsageCost(id),
  };

  const coordinator = new SessionUsageRuntimeCoordinator(host);
  return {
    coordinator,
    host,
    meta,
    getMessages,
    usageRows,
    setStamp: (next: string | undefined) => {
      stamp = next;
    },
    setCnyRate: (next: number) => {
      cnyRate = next;
    },
    setUsageGroupingEnabled: (next: boolean) => {
      usageGroupingEnabled = next;
    },
    setLiveRows: (next: UsageRow[]) => {
      liveRows = next;
    },
    setRollbackEntries: (next: UsageLedgerEntry[]) => {
      rollbackEntries = next;
    },
    setCheckpointEntries: (next: UsageLedgerEntry[]) => {
      checkpointEntries = next;
    },
  };
}

describe('SessionUsageRuntimeCoordinator ownUsageCost caching', () => {
  afterEach(() => {
    setUserPricing([]);
    vi.mocked(log.warn).mockReset();
  });

  it('reports slow pricing with cache-hit state and no message payload', () => {
    const h = makeHarness();
    const clock = vi.spyOn(globalThis.performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(120);
    try {
      h.coordinator.ownUsageCost('race-role-1');
      expect(log.warn).toHaveBeenCalledWith('perf.store', 'usage pricing slow', {
        sessionId: 'race-role-1',
        ms: 120,
        cacheHit: false,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('reuses cached cost without re-reading messages on repeated calls and shields against caller mutation', () => {
    const h = makeHarness();
    const first = h.coordinator.ownUsageCost('race-role-1');
    expect(first).not.toBeNull();
    expect(h.getMessages).toHaveBeenCalledTimes(1);
    const initialCost = first!.cost.costUsd;
    expect(initialCost).toBeGreaterThan(0);

    // Simulate rollupDerivedUsageCost mutating returned object in-place.
    first!.cost.costUsd += 999;
    first!.cost.byModel.push({ model: 'injected', costUsd: 1, input: 1, output: 1, cached: 0 });
    first!.cost.race.sessions += 5;

    const second = h.coordinator.ownUsageCost('race-role-1');
    expect(h.getMessages).toHaveBeenCalledTimes(1);
    expect(second!.cost.costUsd).toBeCloseTo(initialCost, 12);
    expect(second!.cost.byModel.some((m) => m.model === 'injected')).toBe(false);
    expect(second!.cost.race.sessions).toBe(0);
  });

  it('invalidates cache when messageRevisionStamp, pricing table, cnyRate, or rollback ledger changes', () => {
    const h = makeHarness();
    const base = h.coordinator.ownUsageCost('race-role-1')!;
    expect(h.getMessages).toHaveBeenCalledTimes(1);

    // Pricing change invalidates cost cache while message timing summary stays cached on same stamp.
    setUserPricing([{ model: 'claude-sonnet-4.5', input: 100, output: 200, cacheRead: 10 }]);
    const repriced = h.coordinator.ownUsageCost('race-role-1')!;
    expect(repriced.cost.costUsd).not.toBeCloseTo(base.cost.costUsd, 6);
    expect(h.getMessages).toHaveBeenCalledTimes(1);

    // Stamp bump invalidates both cost and message timing summary cache.
    h.setStamp('d3000:8192');
    h.coordinator.ownUsageCost('race-role-1');
    expect(h.getMessages).toHaveBeenCalledTimes(2);

    // Rollback ledger change invalidates cost cache immediately.
    h.setRollbackEntries([
      {
        sessionId: 'race-role-1',
        engine: 'claude',
        rows: [
          {
            ts: 1500,
            turnId: 99,
            calls: 1,
            input: 5_000,
            output: 1_000,
            cached: 0,
            model: 'claude-sonnet-4-5',
            display: 'claude-sonnet-4-5',
            engine: 'claude',
          },
        ],
      },
    ]);
    const withRollback = h.coordinator.ownUsageCost('race-role-1')!;
    expect(withRollback.rows.calls).toBe(3);
  });

  it('bypasses cache safely when messageRevisionStamp returns undefined (minimal test stub)', () => {
    const h = makeHarness();
    h.setStamp(undefined);
    h.coordinator.ownUsageCost('race-role-1');
    h.coordinator.ownUsageCost('race-role-1');
    expect(h.getMessages).toHaveBeenCalledTimes(2);
  });

  it('dual-stamp cache hits across cold-disk <-> resident transitions, resists unrelated ledger writes, ignores transient getMessages errors, and invalidates on Claude alias changes', () => {
    const h = makeHarness();
    // 1) Simulate cold disk stamp before getMessages() -> resident 'r0' after getMessages().
    let resident = false;
    let throwOnce = true;
    h.getMessages.mockImplementation(() => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error('EBUSY');
      }
      resident = true;
      return [
        {
          id: 'te-1',
          kind: 'turn_end',
          turnId: 1,
          createdAt: 2000,
          durationMs: 3200,
          usage: { inputTokens: 10_000, outputTokens: 2_000, cachedInputTokens: 1_000, apiCalls: 2 },
        } as UnifiedMessage,
      ];
    });
    h.host.messageRevisionStamp = () => (resident ? 'r0' : '1700000000:4096');

    // Transient EBUSY must NOT poison cache with genMs=0.
    const errored = h.coordinator.ownUsageCost('race-role-1')!;
    expect(errored.genMs).toBe(0);
    const loaded = h.coordinator.ownUsageCost('race-role-1')!;
    expect(loaded.genMs).toBeGreaterThan(0);
    expect(h.getMessages).toHaveBeenCalledTimes(2);

    // Resident stamp ('r0') hits cache without re-reading messages.
    h.coordinator.ownUsageCost('race-role-1');
    expect(h.getMessages).toHaveBeenCalledTimes(2);

    // Evicted back to cold disk stamp ('1700000000:4096') STILL hits stampA without re-reading disk!
    resident = false;
    h.coordinator.ownUsageCost('race-role-1');
    expect(h.getMessages).toHaveBeenCalledTimes(2);

    // Unrelated session writing rollback & checkpoint ledgers must NOT bust race-role-1's cache.
    h.setRollbackEntries([{ sessionId: 'other-session', engine: 'claude', rows: [] }]);
    h.setCheckpointEntries([{ sessionId: 'other-session', engine: 'claude', rows: [] }]);
    h.coordinator.ownUsageCost('race-role-1');
    expect(h.getMessages).toHaveBeenCalledTimes(2);

    // Claude alias env change must invalidate cache for alias-backed rows.
    // 失效信号是**别名解析结果**（`claudeAliasFingerprint()` = `readClaudeAliasModelMap()`），
    // 而该表的权威来源是 `settings.json` 的 env 段（覆盖进程 env，与 CLI 自身生效顺序一致）。
    // 真机上 `~/.claude/settings.json` 往往已经把 sonnet 重定向到自定义模型，此时只改
    // `process.env` 不改变解析结果 —— 故这里把 `CLAUDE_CONFIG_DIR` 指到空目录，
    // 让进程 env 成为唯一权威来源，再按别名解析结果触发失效。
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
    const prevEnv = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
    const aliasConfigDir = mkdtempSync(join(tmpdir(), 'cs-usage-alias-'));
    try {
      process.env.CLAUDE_CONFIG_DIR = aliasConfigDir;
      // 两个别名目标费率必须不同：缓存若未失效，cost 会停在上一次的别名口径。
      // cacheRead 显式给 0 —— 缺省会让 `cached * undefined` 变 NaN，断言就变成恒真。
      setUserPricing([
        { model: 'alias-target-haiku', input: 1, output: 2, cacheRead: 0 },
        { model: 'alias-target-sonnet', input: 1000, output: 2000, cacheRead: 0 },
      ]);
      h.setLiveRows([
        {
          ts: 2000,
          turnId: 1,
          calls: 1,
          input: 10_000,
          output: 2_000,
          cached: 0,
          model: 'sonnet',
          display: 'sonnet',
          engine: 'claude',
        },
      ]);
      process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'alias-target-haiku';
      const haikuCost = h.coordinator.ownUsageCost('race-role-1')!.cost.costUsd;
      // 前置锚点：费率必须真的命中（NaN 会让 `not.toBeCloseTo` 恒真，断言白测）。
      expect(Number.isFinite(haikuCost) && haikuCost > 0).toBe(true);
      process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'alias-target-sonnet';
      const sonnet = h.coordinator.ownUsageCost('race-role-1')!;
      expect(sonnet.cost.costUsd).not.toBeCloseTo(haikuCost, 6);
      // 缓存未失效时 byModel 还会停在上一次的别名解析结果上（比 cost 更直接的失效证据）。
      expect(sonnet.cost.byModel.map((m) => m.model)).toEqual(['alias-target-sonnet']);
      // 回程锚点：改回 haiku 必须重新解析回 haiku 口径（不是单向漂移）。
      process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'alias-target-haiku';
      expect(h.coordinator.ownUsageCost('race-role-1')!.cost.costUsd).toBeCloseTo(haikuCost, 6);
    } finally {
      if (prevEnv === undefined) delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
      else process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = prevEnv;
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
      rmSync(aliasConfigDir, { recursive: true, force: true });
    }
  });

  it('uses O(1) indexed ledger lookups when UsageLedger is wired and preserves duplicate-id parity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-usage-idx-'));
    try {
      const rbFile = join(dir, 'rollback.json');
      const ckFile = join(dir, 'checkpoint.json');
      const rollbackLedger = new UsageLedger(rbFile);
      const checkpointLedger = new UsageLedger(ckFile);
      await rollbackLedger.append('other', 'claude', [
        { ts: 1_000, turnId: 1, calls: 1, input: 100, output: 10, cached: 0, model: 'claude-sonnet-4-5' },
      ]);
      const rbEntriesSpy = vi.spyOn(rollbackLedger, 'entries');
      const rbAllSpy = vi.spyOn(rollbackLedger, 'getAllBySessionId');
      const ckEntriesSpy = vi.spyOn(checkpointLedger, 'entries');
      const ckAllSpy = vi.spyOn(checkpointLedger, 'getAllBySessionId');

      const h = makeHarness();
      (h.host as { usageRollbackLedger: UsageRuntimeHost['usageRollbackLedger'] }).usageRollbackLedger = rollbackLedger;
      (h.host as { usageCheckpointLedger: UsageRuntimeHost['usageCheckpointLedger'] }).usageCheckpointLedger = checkpointLedger;

      const res = h.coordinator.ownUsageCost('race-role-1');
      expect(res).not.toBeNull();
      expect(rbAllSpy).toHaveBeenCalledWith('race-role-1');
      expect(ckAllSpy).toHaveBeenCalledWith('race-role-1');
      expect(rbEntriesSpy).not.toHaveBeenCalled();
      expect(ckEntriesSpy).not.toHaveBeenCalled();

      // sessionMaxTurnId also uses O(1) indexed lookups
      await checkpointLedger.append('race-role-1', 'claude', [
        { ts: 2_000, turnId: 42, calls: 1, input: 10, output: 5, cached: 0, model: 'claude-sonnet-4-5' },
      ]);
      expect(h.coordinator.sessionMaxTurnId('race-role-1', { hasHistory: true, maxTurnId: 1 })).toBe(42);
      expect(rbEntriesSpy).not.toHaveBeenCalled();
      expect(ckEntriesSpy).not.toHaveBeenCalled();

      // Duplicate-id rollback file: both entries are accounted for and cache invalidates when second entry changes
      await checkpointLedger.removeTurns('race-role-1', [42]);
      writeFileSync(
        rbFile,
        JSON.stringify([
          {
            sessionId: 'race-role-1',
            engine: 'claude',
            rows: [{ ts: 1_100, turnId: 2, calls: 1, input: 1_000, output: 100, cached: 0, model: 'claude-sonnet-4-5' }],
          },
          {
            sessionId: 'race-role-1',
            engine: 'claude',
            rows: [{ ts: 1_200, turnId: 3, calls: 1, input: 2_000, output: 200, cached: 0, model: 'claude-sonnet-4-5' }],
          },
        ]),
        'utf8',
      );
      rollbackLedger.resetForTest();
      const dup1 = h.coordinator.ownUsageCost('race-role-1')!;
      expect(dup1.rows.calls).toBe(4); // live(2) + dupA(1) + dupB(1)

      writeFileSync(
        rbFile,
        JSON.stringify([
          {
            sessionId: 'race-role-1',
            engine: 'claude',
            rows: [{ ts: 1_100, turnId: 2, calls: 1, input: 1_000, output: 100, cached: 0, model: 'claude-sonnet-4-5' }],
          },
          {
            sessionId: 'race-role-1',
            engine: 'claude',
            rows: [{ ts: 1_200, turnId: 3, calls: 2, input: 5_000, output: 500, cached: 0, model: 'claude-sonnet-4-5' }],
          },
        ]),
        'utf8',
      );
      rollbackLedger.resetForTest();
      const dup2 = h.coordinator.ownUsageCost('race-role-1')!;
      expect(dup2.rows.calls).toBe(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('batches multi-session checkpoints via appendBatch while keeping single-session append and phantom_suspect detection', () => {
    const h = makeHarness();
    const appendSpy = vi.fn(async () => undefined);
    const appendBatchSpy = vi.fn(async () => undefined);
    (h.host as { usageCheckpointLedger: UsageRuntimeHost['usageCheckpointLedger'] }).usageCheckpointLedger = {
      entries: () => [],
      append: appendSpy,
      appendBatch: appendBatchSpy,
      removeTurns: vi.fn(async () => undefined),
    };

    const s1 = createTestLiveSession(makeMeta({ id: 's1', engine: 'dsh' }), {
      adapter: makeFakeEngineAdapter({
        snapshotInFlightUsage: () => ({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 5, apiCalls: 1 }),
      }),
    });
    const s2 = createTestLiveSession(makeMeta({ id: 's2', engine: 'omp' }), {
      adapter: makeFakeEngineAdapter({
        snapshotInFlightUsage: () => ({ inputTokens: 200, outputTokens: 40, cachedInputTokens: 0, apiCalls: 2 }),
      }),
    });
    h.host.sessions.set('s1', s1);
    h.host.sessions.set('s2', s2);

    // Single in-flight session -> calls append(), not appendBatch()
    h.host.inFlightTurn.set('s1', { turnId: 1, rawTurnId: 1, adapterEpoch: 0, engine: 'dsh', model: 'deepseek-chat' });
    h.coordinator.sweepUsageCheckpoints();
    expect(appendSpy).toHaveBeenCalledTimes(1);
    expect(appendBatchSpy).not.toHaveBeenCalled();

    // Two in-flight sessions -> calls appendBatch() once and still detects phantom_suspect on matching quintuple
    appendSpy.mockClear();
    vi.mocked(log.warn).mockClear();
    h.host.inFlightTurn.set('s1', { turnId: 2, rawTurnId: 2, adapterEpoch: 0, engine: 'dsh', model: 'deepseek-chat' });
    h.host.inFlightTurn.set('s2', { turnId: 1, rawTurnId: 1, adapterEpoch: 0, engine: 'omp', model: 'deepseek-chat' });
    h.coordinator.sweepUsageCheckpoints();
    expect(appendSpy).not.toHaveBeenCalled();
    expect(appendBatchSpy).toHaveBeenCalledTimes(1);
    expect(appendBatchSpy).toHaveBeenCalledWith(
      [
        expect.objectContaining({ sessionId: 's1', engine: 'dsh', rows: [expect.objectContaining({ turnId: 2, input: 100 })] }),
        expect.objectContaining({ sessionId: 's2', engine: 'omp', rows: [expect.objectContaining({ turnId: 1, input: 200 })] }),
      ],
      expect.objectContaining({ merge: true, onError: expect.any(Function) }),
    );
    expect(log.warn).toHaveBeenCalledWith(
      'usage',
      'checkpoint.phantom_suspect',
      expect.objectContaining({ sessionId: 's1', turnId: 2, matchedTurnId: 1, input: 100 }),
    );

    // checkpointAllInFlight with 2 sessions also batches via appendBatch() and clears inFlightTurn
    appendBatchSpy.mockClear();
    h.coordinator.checkpointAllInFlight();
    expect(appendBatchSpy).toHaveBeenCalledTimes(1);
    expect(h.host.inFlightTurn.size).toBe(0);

    // Fallback when ledger omits optional appendBatch
    appendSpy.mockClear();
    (h.host as { usageCheckpointLedger: UsageRuntimeHost['usageCheckpointLedger'] }).usageCheckpointLedger = {
      entries: () => [],
      append: appendSpy,
      removeTurns: vi.fn(async () => undefined),
    };
    h.host.inFlightTurn.set('s1', { turnId: 3, rawTurnId: 3, adapterEpoch: 0, engine: 'dsh', model: 'deepseek-chat' });
    h.host.inFlightTurn.set('s2', { turnId: 2, rawTurnId: 2, adapterEpoch: 0, engine: 'omp', model: 'deepseek-chat' });
    h.coordinator.checkpointAllInFlight();
    expect(appendSpy).toHaveBeenCalledTimes(2);
  });

  it('rolls back lastWritten on appendBatch failure, isolates throwing adapters, and batches multi-slot checkpointInFlightUsage', async () => {
    const h = makeHarness();
    let failNextWrite = true;
    const appendSpy = vi.fn(async () => undefined);
    const appendBatchSpy = vi.fn(
      async (_items: unknown, opts?: { merge?: boolean; onError?: (err: unknown) => void }) => {
        if (failNextWrite) {
          failNextWrite = false;
          opts?.onError?.(new Error('disk full'));
        }
      },
    );
    (h.host as { usageCheckpointLedger: UsageRuntimeHost['usageCheckpointLedger'] }).usageCheckpointLedger = {
      entries: () => [],
      append: appendSpy,
      appendBatch: appendBatchSpy,
      removeTurns: vi.fn(async () => undefined),
    };

    const s1 = createTestLiveSession(makeMeta({ id: 's1', engine: 'dsh' }), {
      adapter: makeFakeEngineAdapter({
        snapshotInFlightUsage: () => ({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, apiCalls: 1 }),
      }),
    });
    const s2 = createTestLiveSession(makeMeta({ id: 's2', engine: 'omp' }), {
      adapter: makeFakeEngineAdapter({
        snapshotInFlightUsage: () => {
          throw new Error('adapter crashed');
        },
      }),
    });
    const s3 = createTestLiveSession(makeMeta({ id: 's3', engine: 'claude' }), {
      adapter: makeFakeEngineAdapter({
        snapshotInFlightUsage: () => ({ inputTokens: 50, outputTokens: 10, cachedInputTokens: 0, apiCalls: 1 }),
      }),
    });
    h.host.sessions.set('s1', s1);
    h.host.sessions.set('s2', s2);
    h.host.sessions.set('s3', s3);

    h.host.inFlightTurn.set('s1', { turnId: 1, rawTurnId: 1, adapterEpoch: 0, engine: 'dsh', model: 'deepseek-chat' });
    h.host.inFlightTurn.set('s2', { turnId: 1, rawTurnId: 1, adapterEpoch: 0, engine: 'omp', model: 'deepseek-chat' });
    h.host.inFlightTurn.set('s3', { turnId: 1, rawTurnId: 1, adapterEpoch: 0, engine: 'claude', model: 'claude-sonnet' });

    // s2 throws -> isolated; s1 + s3 batch written, write fails -> onError rolls back lastWritten so next sweep retries
    h.coordinator.sweepUsageCheckpoints();
    await Promise.resolve();
    expect(appendBatchSpy).toHaveBeenCalledTimes(1);
    expect(h.host.inFlightTurn.get('s1')?.lastWritten).toBeUndefined();
    expect(h.host.inFlightTurn.get('s3')?.lastWritten).toBeUndefined();

    // Next sweep retries identical snapshots and succeeds -> lastWritten persists, third sweep dedupes
    h.coordinator.sweepUsageCheckpoints();
    await Promise.resolve();
    expect(appendBatchSpy).toHaveBeenCalledTimes(2);
    expect(h.host.inFlightTurn.get('s1')?.lastWritten).toBeDefined();
    expect(h.host.inFlightTurn.get('s3')?.lastWritten).toBeDefined();

    h.coordinator.sweepUsageCheckpoints();
    expect(appendBatchSpy).toHaveBeenCalledTimes(2);

    // checkpointInFlightUsage with 2 slots on same session batches via appendBatch
    appendBatchSpy.mockClear();
    appendSpy.mockClear();
    const tracker = new InFlightTurnTracker();
    (h.host as { inFlightTurn: UsageRuntimeHost['inFlightTurn'] }).inFlightTurn = tracker;
    const multiSlotAdapter = makeFakeEngineAdapter({
      snapshotInFlightUsage: (rawTurnId) => ({
        inputTokens: rawTurnId === 10 ? 111 : 222,
        outputTokens: 10,
        cachedInputTokens: 0,
        apiCalls: 1,
      }),
    });
    tracker.upsertSlot('s1', {
      turnId: 10,
      rawTurnId: 10,
      adapterEpoch: 0,
      engine: 'dsh',
      model: 'deepseek-chat',
    });
    tracker.upsertSlot('s1', {
      turnId: 11,
      rawTurnId: 11,
      adapterEpoch: 0,
      engine: 'dsh',
      model: 'deepseek-chat',
    });
    h.coordinator.checkpointInFlightUsage('s1', multiSlotAdapter);
    expect(appendBatchSpy).toHaveBeenCalledTimes(1);
    expect(appendSpy).not.toHaveBeenCalled();
  });
});

describe('SessionUsageRuntimeCoordinator.finalizeDeletedSessionUsage', () => {
  it('uses deletedMeta attribution, merges only target ledger entries, and appends before checkpoint removal', async () => {
    const h = makeHarness();
    const deletedMeta = makeMeta({ engine: 'acp', modelId: 'm1', customAcpEngineId: 'qoder-cli' });
    h.host.sessions.clear();
    expect(h.host.sessions.has(deletedMeta.id)).toBe(false);

    const sourceRow: UsageRow = {
      ts: 100,
      turnId: 7,
      calls: 1,
      input: 10,
      output: 2,
      cached: 0,
      model: 'm1',
      display: 'm1',
      engine: 'acp',
    };
    const targetRollback: UsageLedgerEntry = {
      sessionId: deletedMeta.id,
      engine: 'acp',
      rows: [{ ...sourceRow, turnId: 6 }],
    };
    const unrelatedRollback: UsageLedgerEntry = {
      sessionId: 'other-session',
      engine: 'acp',
      rows: [{ ...sourceRow, turnId: 8 }],
    };
    const targetCheckpoint: UsageLedgerEntry = {
      sessionId: deletedMeta.id,
      engine: 'acp',
      rows: [{ ...sourceRow, turnId: 5 }],
    };
    const unrelatedCheckpoint: UsageLedgerEntry = {
      sessionId: 'other-session',
      engine: 'acp',
      rows: [{ ...sourceRow, turnId: 9 }],
    };
    h.setRollbackEntries([targetRollback, unrelatedRollback]);
    h.setCheckpointEntries([targetCheckpoint, unrelatedCheckpoint]);

    const writes: string[] = [];
    const rollbackAppend = vi.mocked(h.host.usageRollbackLedger.append).mockImplementation(async () => {
      writes.push('rollback.append');
    });
    const checkpointAppend = vi.mocked(h.host.usageCheckpointLedger.append).mockImplementation(async () => {
      writes.push('checkpoint.append');
    });
    const usageAppend = vi.mocked(h.host.usageLedger.append).mockImplementation(async () => {
      writes.push('usage.append');
    });
    const removeTurns = vi.mocked(h.host.usageCheckpointLedger.removeTurns).mockImplementation(async () => {
      writes.push('checkpoint.removeTurns');
    });

    await h.coordinator.finalizeDeletedSessionUsage(deletedMeta.id, deletedMeta, [sourceRow]);

    expect(rollbackAppend).toHaveBeenCalledTimes(1);
    expect(rollbackAppend).toHaveBeenCalledWith(
      deletedMeta.id,
      'acp',
      [{ ...sourceRow, turnId: 6, customAcpEngineId: 'qoder-cli' }],
      { merge: true },
    );
    expect(checkpointAppend).toHaveBeenCalledTimes(1);
    expect(checkpointAppend).toHaveBeenCalledWith(
      deletedMeta.id,
      'acp',
      [{ ...sourceRow, turnId: 5, customAcpEngineId: 'qoder-cli' }],
      { merge: true },
    );
    expect(unrelatedRollback.rows).toEqual([{ ...sourceRow, turnId: 8 }]);
    expect(unrelatedCheckpoint.rows).toEqual([{ ...sourceRow, turnId: 9 }]);
    expect(usageAppend).toHaveBeenCalledWith(
      deletedMeta.id,
      'acp',
      [{ ...sourceRow, customAcpEngineId: 'qoder-cli' }],
    );
    expect(removeTurns).toHaveBeenCalledWith(deletedMeta.id, [7]);
    expect(writes).toEqual(['rollback.append', 'checkpoint.append', 'usage.append', 'checkpoint.removeTurns']);
  });

  it('skips all ledger writes for empty rows and empty existing entries', async () => {
    const h = makeHarness();
    const deletedMeta = makeMeta({ engine: 'acp', customAcpEngineId: 'qoder-cli' });
    h.host.sessions.clear();

    await h.coordinator.finalizeDeletedSessionUsage(deletedMeta.id, deletedMeta, []);

    expect(h.host.usageRollbackLedger.append).not.toHaveBeenCalled();
    expect(h.host.usageCheckpointLedger.append).not.toHaveBeenCalled();
    expect(h.host.usageLedger.append).not.toHaveBeenCalled();
    expect(h.host.usageCheckpointLedger.removeTurns).not.toHaveBeenCalled();
  });
});
