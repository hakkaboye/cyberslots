/**
 * usageRowCache 新鲜度（跨进程代际）集成测试 —— 不启动 Electron，直接实例化
 * SessionManager（tmp userData），用「弃置实例 + 同目录新实例」模拟应用重启，
 * 覆盖两条会把**旧行当新行**返回（或让整会话被跳过）的判据漏洞：
 *
 *  1. 驻留分支的 `r<rev>` 是**进程内**计数器：重启后 rev 从 0 起算，上一进程写下的
 *     `r0` 条目会与新进程刚加载时的 `r0` 撞上 → 旧实现直接命中重启前的行，全局
 *     「当天」因此缺掉重启后新落的回合（实测持久化文件 842 条里 576 条是 `r0`）。
 *  2. `usageStats` 的时间短路信任缓存条目的 mtimeMs：陈旧条目的 mtimeMs 是它**上一次
 *     计算时刻**，内容可能在那之后又变过 → 旧实现把有当天回合的会话整会话跳过，而且
 *     跳过就不会重算，条目永远陈旧（实测 fae979da：条目 mtimeMs=10-08 20:31，盘上
 *     10-09 有 5 个回合 / 18.6M input，全局「当天」少算这一整个会话）。
 *
 * 两条都用**真实** SessionManager + 真实消息文件（不 mock 行抽取与聚合）驱动
 * `usageStats`，断言落在用户可见的「当天总量」上（契约 203：用例必须能红）。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineId, UsageStatsResult } from '@shared/types';
import { usageStats as rpcUsageStats, type RpcUsageStatsHost } from '../remote/rpcDeviceHandlers';

import {
  createTestLiveSession,
  createTestSessionManager,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import type { SessionManager } from './SessionManager';

// vi.mock 工厂被提升到变量声明之前 —— 用 hoisted 容器让每个用例切换 tmp 目录。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-usage-cache-'));
  dirs.push(state.dir);
});

const HOUR = 3_600_000;

/** 构造被测对象：7 个构造依赖在本功能路径上零调用，空桩即可。 */
function makeSM(): SessionManager {
  return createTestSessionManager(state.dir, { workspaces: [] }).sm;
}

function injectSession(sm: SessionManager, id: string, engine: EngineId, modelId = 'deepseek-chat'): void {
  const meta = makeTestSessionMeta(id, engine, { modelId });
  sessionManagerSeam(sm).sessions.set(id, createTestLiveSession(meta));
}

/** 写会话消息文件（模拟引擎回合落盘）：usageRows 只认 turn_end 行。 */
function writeMessages(
  id: string,
  rows: Array<{ turnId: number; ts: number; input: number; output: number; cached?: number; calls?: number }>,
): void {
  const dir = join(state.dir, 'messages');
  mkdirSync(dir, { recursive: true });
  const messages = rows.map((r) => ({
    kind: 'turn_end',
    id: `t${r.turnId}`,
    turnId: r.turnId,
    stopReason: 'ok',
    createdAt: r.ts,
    usage: { inputTokens: r.input, outputTokens: r.output, cachedInputTokens: r.cached ?? 0, apiCalls: r.calls ?? 1 },
    modelId: 'deepseek-chat',
  }));
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(messages), 'utf8');
}

const persistCache = (sm: SessionManager): Promise<void> => sessionManagerSeam(sm).persistUsageRowCacheNow();

interface UsageCacheFile {
  version: number;
  entries: Record<
    string,
    { mtimeMs: number; gen?: string; stamp?: string; diskStamp?: string; resident?: boolean; rows: unknown[] }
  >;
}

function readCache(): UsageCacheFile {
  return JSON.parse(readFileSync(join(state.dir, 'usage-row-cache.json'), 'utf8')) as UsageCacheFile;
}

const isResident = (sm: SessionManager, id: string): boolean => sessionManagerSeam(sm).messageStore.isResident(id);

const dayStart = (ts: number): number => {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

describe('usageRowCache 新鲜度（跨进程代际）', () => {
  it('★ 重启后驻留分支不得命中上一进程的 r0 条目：当天回合必须计入', async () => {
    const now = Date.now();
    const yesterday = now - 26 * HOUR;
    const today = dayStart(now) + 1_000;
    // 进程 A：只有昨天的回合 —— 算出并持久化条目（会话此刻零变更 ⇒ rev=0）。
    writeMessages('s1', [{ turnId: 1, ts: yesterday, input: 1_000, output: 10 }]);
    const sm1 = makeSM();
    injectSession(sm1, 's1', 'codex');
    expect(sm1.usageStats({ startTs: now - 48 * HOUR, endTs: now }).totals.inputTokens).toBe(1_000);
    await persistCache(sm1);
    const entry = readCache().entries['s1']!;
    expect(entry).toMatchObject({ stamp: 'r0', resident: true }); // 复现前提：重启后必然撞 r0

    // 重启前该会话又落了**当天**的新回合（消息文件内容随之变化）。
    writeMessages('s1', [
      { turnId: 1, ts: yesterday, input: 1_000, output: 10 },
      { turnId: 2, ts: today, input: 5_000, output: 20, calls: 3 },
    ]);

    // 进程 B：新实例读同一份持久化缓存；会话被打开（驻留、rev 归零）后查「当天」。
    const sm2 = makeSM();
    injectSession(sm2, 's1', 'codex');
    sm2.getMessages('s1');
    const stats = sm2.usageStats({ startTs: dayStart(now), endTs: now + HOUR });
    // 旧实现：命中 r0 旧行（只有昨天那条，被当天窗口滤掉）→ 0，当天数据整段缺失。
    expect(stats.totals.inputTokens).toBe(5_000);
    expect(stats.totals.requests).toBe(3);
  });

  it('★ 陈旧条目的 mtimeMs 不得让「当天」查询跳过该会话（时间短路必须取当下真值）', async () => {
    const realNow = Date.now();
    const yesterday = realNow - 26 * HOUR;
    const todayTs = Math.max(dayStart(realNow) + 1_000, realNow - HOUR);
    vi.useFakeTimers();
    vi.setSystemTime(yesterday); // 进程 A 活在「昨天」
    writeMessages('s1', [{ turnId: 1, ts: yesterday, input: 1_000, output: 10 }]);
    const sm1 = makeSM();
    injectSession(sm1, 's1', 'codex');
    expect(sm1.usageStats({ startTs: yesterday - HOUR, endTs: yesterday + HOUR }).totals.inputTokens).toBe(1_000);
    await persistCache(sm1);
    const entry = readCache().entries['s1']!;
    expect(entry.mtimeMs).toBeLessThan(dayStart(realNow)); // 复现前提：条目 mtime 停在昨天

    // 今天：该会话又落了新回合（消息文件内容变 → 条目的磁盘戳失效）。
    vi.setSystemTime(realNow);
    writeMessages('s1', [
      { turnId: 1, ts: yesterday, input: 1_000, output: 10 },
      { turnId: 2, ts: todayTs, input: 5_000, output: 20, calls: 3 },
    ]);

    // 进程 B（今天）：新实例读同一份缓存，查「当天」。
    const sm2 = makeSM();
    injectSession(sm2, 's1', 'codex');
    const stats = sm2.usageStats({ startTs: dayStart(realNow), endTs: realNow + HOUR });
    // 旧实现：信陈旧条目的 mtimeMs（昨天）→ 整会话 continue → 当天 0，且永不重算。
    expect(stats.totals.inputTokens).toBe(5_000);
    expect(stats.totals.requests).toBe(3);
  });

  it('冷态条目内容未变时仍直接命中（重启后不重算、不把会话拉进内存）', async () => {
    const now = Date.now();
    writeMessages('s1', [{ turnId: 1, ts: now - HOUR, input: 1_000, output: 10 }]);
    const sm1 = makeSM();
    injectSession(sm1, 's1', 'codex');
    sm1.usageStats({ startTs: now - 2 * HOUR, endTs: now });
    await persistCache(sm1);

    const sm2 = makeSM();
    injectSession(sm2, 's1', 'codex');
    expect(sm2.usageStats({ startTs: now - 2 * HOUR, endTs: now }).totals.inputTokens).toBe(1_000);
    // 命中 = 没有走加载路径（磁盘戳是内容戳，跨进程仍然有效）。
    expect(isResident(sm2, 's1')).toBe(false);
  });

  it('★ 快照未变但盘上新增当天 journal 时，旧 diskStamp 缓存必须失效且不得按旧 mtime 跳过', async () => {
    const realNow = Date.now();
    const yesterday = realNow - 26 * HOUR;
    const todayTs = Math.max(dayStart(realNow) + 1_000, realNow - HOUR);
    vi.useFakeTimers();
    vi.setSystemTime(yesterday);
    writeMessages('s-jrn', [{ turnId: 1, ts: yesterday, input: 1_000, output: 10 }]);
    const sm1 = makeSM();
    injectSession(sm1, 's-jrn', 'codex');
    expect(sm1.usageStats({ startTs: yesterday - HOUR, endTs: yesterday + HOUR }).totals.inputTokens).toBe(1_000);
    await persistCache(sm1);
    expect(readCache().entries['s-jrn']!.mtimeMs).toBeLessThan(dayStart(realNow));

    // 今天：快照文件原封不动，仅新增 journal 记录当天新回合。
    vi.setSystemTime(realNow);
    const todayTurn = {
      kind: 'turn_end',
      id: 't2',
      turnId: 2,
      stopReason: 'ok',
      createdAt: todayTs,
      usage: { inputTokens: 6_000, outputTokens: 30, cachedInputTokens: 0, apiCalls: 2 },
      modelId: 'deepseek-chat',
    };
    writeFileSync(
      join(state.dir, 'messages', 's-jrn.journal.jsonl'),
      JSON.stringify({ op: 'put', id: 't2', afterId: 't1', msg: todayTurn }) + '\n',
      'utf8',
    );

    const sm2 = makeSM();
    injectSession(sm2, 's-jrn', 'codex');
    const stats = sm2.usageStats({ startTs: dayStart(realNow), endTs: realNow + HOUR });
    expect(stats.totals.inputTokens).toBe(6_000);
    expect(stats.totals.requests).toBe(2);
  });

  it('★ warmupUsageRowCache 传入 createdAt/derivedKind 后，usageStatsAsync 与 usageStats 均 100% 命中且零常驻污染', async () => {
    const now = Date.now();
    const writeWithUser = (id: string, input: number, output: number, calls: number): void => {
      const dir = join(state.dir, 'messages');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, `${id}.json`),
        JSON.stringify([
          { kind: 'user', id: 'u1', turnId: 1, text: 'q', createdAt: now - HOUR },
          {
            kind: 'turn_end',
            id: 't1',
            turnId: 1,
            stopReason: 'ok',
            createdAt: now - HOUR,
            usage: { inputTokens: input, outputTokens: output, cachedInputTokens: 0, apiCalls: calls },
            modelId: 'deepseek-chat',
          },
        ]),
        'utf8',
      );
    };
    writeWithUser('s-warm', 4_200, 80, 2);
    writeWithUser('s-xagent', 1_500, 40, 1);
    const sm = makeSM();
    injectSession(sm, 's-warm', 'codex');
    const xMeta = makeTestSessionMeta('s-xagent', 'codex', { modelId: 'deepseek-chat', derivedKind: 'xagent' });
    sessionManagerSeam(sm).sessions.set('s-xagent', createTestLiveSession(xMeta));

    const coord = Reflect.get(sm, 'usageLedgerCoordinator') as {
      warmupUsageRowCache: () => Promise<void>;
      usageRowCache: Map<string, { sessionCreatedAt?: number; suppressQuestions?: boolean }>;
    };
    await coord.warmupUsageRowCache();

    // 预热条目必须携带完整 sessionCreatedAt 与 suppressQuestions，且不得把冷会话拉进 MessageStore.states。
    expect(coord.usageRowCache.get('s-warm')?.sessionCreatedAt).toBe(
      sessionManagerSeam(sm).sessions.get('s-warm')?.meta.createdAt,
    );
    expect(coord.usageRowCache.get('s-xagent')?.suppressQuestions).toBe(true);
    expect(isResident(sm, 's-warm')).toBe(false);
    expect(isResident(sm, 's-xagent')).toBe(false);

    const readColdSpy = vi.spyOn(sessionManagerSeam(sm).messageStore, 'readMessagesColdAsync');
    const syncGetSpy = vi.spyOn(sessionManagerSeam(sm).messageStore, 'get');
    const asyncStats = await sm.usageStatsAsync({ startTs: now - 2 * HOUR, endTs: now + HOUR });
    expect(asyncStats.totals.inputTokens).toBe(5_700);
    expect(asyncStats.totals.requests).toBe(3);
    // xagent 子会话抑制 questions，仅主会话计 1 问。
    expect(asyncStats.totals.questions).toBe(1);
    expect(readColdSpy).not.toHaveBeenCalled();
    expect(syncGetSpy).not.toHaveBeenCalled();
    expect(isResident(sm, 's-warm')).toBe(false);
    expect(isResident(sm, 's-xagent')).toBe(false);

    // 同步 usageStats 同样 100% 命中预热缓存，不触发 messageStore.get 与驻留加载。
    const syncStats = sm.usageStats({ startTs: now - 2 * HOUR, endTs: now + HOUR });
    expect(syncStats.totals).toEqual(asyncStats.totals);
    expect(syncGetSpy).not.toHaveBeenCalled();
    expect(isResident(sm, 's-warm')).toBe(false);
    expect(isResident(sm, 's-xagent')).toBe(false);
  });

  it('★ 驻留态 degraded 会话走 usageStatsAsync 绝不得覆写健康 usageRowCache（P0 防中毒）', async () => {
    const now = Date.now();
    writeMessages('s-deg', [{ turnId: 1, ts: now - HOUR, input: 4_200, output: 80, calls: 2 }]);
    const sm1 = makeSM();
    injectSession(sm1, 's-deg', 'codex');
    const healthy = await sm1.usageStatsAsync({ startTs: now - 2 * HOUR, endTs: now + HOUR });
    expect(healthy.totals.inputTokens).toBe(4_200);
    await persistCache(sm1);

    // 模拟重启后磁盘快照损坏：打开会话以 degraded:true + messages:[] 驻留 MessageStore.states
    writeFileSync(join(state.dir, 'messages', 's-deg.json'), '[{"kind":"broken', 'utf8');
    const sm2 = makeSM();
    injectSession(sm2, 's-deg', 'codex');
    const seam2 = sessionManagerSeam(sm2);
    expect(seam2.messageStore.get('s-deg')).toEqual([]);
    expect(seam2.messageStore.degradedOf('s-deg')).toBe(true);
    // readMessagesColdAsync 驻留快路径必须透传 degraded: true
    const coldRes = await seam2.messageStore.readMessagesColdAsync('s-deg');
    expect(coldRes.resident).toBe(true);
    expect(coldRes.degraded).toBe(true);

    // usageStatsAsync 必须保留旧健康缓存，绝不写空数组落盘
    const after = await sm2.usageStatsAsync({ startTs: now - 2 * HOUR, endTs: now + HOUR });
    expect(after.totals.inputTokens).toBe(4_200);
    await persistCache(sm2);
    expect(readCache().entries['s-deg']?.rows).toHaveLength(1);
  });

  it('★ 并发删除不复活僵尸缓存、已删检查点不写空条目，且 diskLatestMtimeMsAsync / pendingEvict 边界正确', async () => {
    const now = Date.now();
    writeMessages('s-drop', [{ turnId: 1, ts: now - HOUR, input: 2_000, output: 20, calls: 1 }]);
    const sm = makeSM();
    injectSession(sm, 's-drop', 'codex');
    const seam = sessionManagerSeam(sm);
    const coord = Reflect.get(sm, 'usageLedgerCoordinator') as {
      usageRowCache: Map<string, unknown>;
      usageRowsAsync: (id: string) => Promise<unknown[]>;
      dropCacheEntry: (id: string) => void;
    };

    // 1) 在途 usageRowsAsync 期间触发 dropCacheEntry：完成后不得复活被删缓存条目
    const origReadCold = seam.messageStore.readMessagesColdAsync.bind(seam.messageStore);
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const readSpy = vi.spyOn(seam.messageStore, 'readMessagesColdAsync').mockImplementationOnce(async (id) => {
      await gate;
      return origReadCold(id);
    });
    const inflight = coord.usageRowsAsync('s-drop');
    coord.dropCacheEntry('s-drop');
    releaseRead();
    await inflight;
    expect(coord.usageRowCache.has('s-drop')).toBe(false);
    readSpy.mockRestore();

    // 2) 已删除会话停留在 usageCheckpointLedger 时，usageStatsAsync 不得写入空僵尸缓存条目
    await seam.usageCheckpointLedger.append('s-deleted-cp', 'codex', [
      {
        ts: now - 30 * 60_000,
        turnId: 1,
        calls: 1,
        input: 1_200,
        output: 20,
        cached: 0,
        model: 'deepseek-chat',
        engine: 'codex',
      },
    ]);
    const cpStats = await sm.usageStatsAsync({ startTs: now - 2 * HOUR, endTs: now + HOUR });
    expect(cpStats.totals.inputTokens).toBeGreaterThanOrEqual(1_200);
    expect(coord.usageRowCache.has('s-deleted-cp')).toBe(false);

    // 3) diskLatestMtimeMsAsync：忽略 0 字节 journal、取非空较新 journal mtime、缺文件返回 undefined
    expect(await seam.messageStore.diskLatestMtimeMsAsync('non-existent-id')).toBeUndefined();
    const snapPath = join(state.dir, 'messages', 's-drop.json');
    const jrnPath = join(state.dir, 'messages', 's-drop.journal.jsonl');
    const tOld = new Date(now - 3 * HOUR);
    const tNew = new Date(now - 5 * 60_000);
    utimesSync(snapPath, tOld, tOld);
    writeFileSync(jrnPath, '', 'utf8');
    utimesSync(jrnPath, tNew, tNew);
    const mtimeWithEmptyJrn = await seam.messageStore.diskLatestMtimeMsAsync('s-drop');
    expect(mtimeWithEmptyJrn).toBeDefined();
    expect(Math.abs(mtimeWithEmptyJrn! - tOld.getTime())).toBeLessThan(2_000);

    writeFileSync(jrnPath, '{"op":"put","id":"t2"}\n', 'utf8');
    utimesSync(jrnPath, tNew, tNew);
    const mtimeWithJrn = await seam.messageStore.diskLatestMtimeMsAsync('s-drop');
    expect(mtimeWithJrn).toBeDefined();
    expect(Math.abs(mtimeWithJrn! - tNew.getTime())).toBeLessThan(2_000);

    // 4) pendingEvict 窗口内 mutatedAtOfIfResident 必须命中 lastMutatedAt，避免窄窗误跳过会话
    const pendingMap = Reflect.get(seam.messageStore, 'pendingEvict') as Map<string, { lastMutatedAt: number }>;
    pendingMap.set('s-evicting', { lastMutatedAt: now - 1_000 });
    expect(seam.messageStore.mutatedAtOfIfResident('s-evicting')).toBe(now - 1_000);
    pendingMap.delete('s-evicting');
  });

  it('★ 窄时间窗短路不冷读历史台账、多台账同会话 coldMemo 去重冷读、Claude 累计差分与同步 usageStats 全口径等价', async () => {
    const now = Date.now();
    const oldTs = now - 72 * HOUR;
    const recentTs = now - 30 * 60_000;

    // 构造一个带 Claude turn 1 基线的消息文件 + 同会话未修复累计行进入 rollback & checkpoint
    const dir = join(state.dir, 'messages');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 's-claude-rep.json'),
      JSON.stringify([
        {
          kind: 'turn_end',
          id: 't1',
          turnId: 1,
          stopReason: 'ok',
          engine: 'claude',
          createdAt: recentTs - 10_000,
          usage: {
            inputTokens: 1_000,
            outputTokens: 100,
            cachedInputTokens: 0,
            apiCalls: 1,
            byModel: [{ model: 'claude-sonnet-4-5', inputTokens: 1_000, outputTokens: 100, cachedInputTokens: 0, calls: 1 }],
          },
          modelId: 'claude-sonnet-4-5',
        },
      ]),
      'utf8',
    );
    writeMessages('s-old-hist', [{ turnId: 1, ts: oldTs, input: 9_999, output: 99, calls: 1 }]);

    const setupLedgers = async (sm: SessionManager): Promise<void> => {
      injectSession(sm, 's-claude-rep', 'claude', 'claude-sonnet-4-5');
      const seam = sessionManagerSeam(sm);
      // 历史旧检查点（窗口外）
      await seam.usageCheckpointLedger.append('s-old-hist', 'claude', [
        {
          ts: oldTs,
          turnId: 1,
          calls: 1,
          input: 9_999,
          output: 99,
          cached: 0,
          model: 'claude-sonnet-4-5',
          engine: 'claude',
          byModel: [{ model: 'claude-sonnet-4-5', inputTokens: 9_999, outputTokens: 99, cachedInputTokens: 0, calls: 1 }],
        },
      ]);
      // 当天未修复的 Claude 累计行（turn 2 累计 1600/150 → 差分应为 +600/+50）同时落在 rollback 与 checkpoint
      const cumRow = {
        ts: recentTs,
        turnId: 2,
        calls: 1,
        input: 1_600,
        output: 150,
        cached: 0,
        model: 'claude-sonnet-4-5',
        engine: 'claude' as const,
        byModel: [{ model: 'claude-sonnet-4-5', inputTokens: 1_600, outputTokens: 150, cachedInputTokens: 0, calls: 1 }],
      };
      await seam.usageRollbackLedger.append('s-claude-rep', 'claude', [cumRow]);
      await seam.usageCheckpointLedger.append('s-claude-rep', 'claude', [cumRow]);
    };

    const smAsync = makeSM();
    await setupLedgers(smAsync);
    const readColdSpy = vi.spyOn(sessionManagerSeam(smAsync).messageStore, 'readMessagesColdAsync');
    const query = { startTs: now - 2 * HOUR, endTs: now + HOUR };
    // 并发两次相同查询应单飞复用
    const [asyncRes1, asyncRes2] = await Promise.all([smAsync.usageStatsAsync(query), smAsync.usageStatsAsync(query)]);
    expect(asyncRes1).toEqual(asyncRes2);

    // 窗口外历史检查点不得触发任何冷读
    const oldReads = readColdSpy.mock.calls.filter(([id]) => id === 's-old-hist');
    expect(oldReads).toHaveLength(0);
    // s-claude-rep 经 live + rollback + checkpoint + authoritativeRowsForAsync：除 live 首次 usageRowsAsync 外，
    // 台账侧 coldMemo 最多冷读 1 次，绝不出现 2–6 倍读盘放大。
    const repReads = readColdSpy.mock.calls.filter(([id]) => id === 's-claude-rep');
    expect(repReads.length).toBeLessThanOrEqual(2);

    const smSync = makeSM();
    await setupLedgers(smSync);
    const syncRes = smSync.usageStats(query);
    expect(asyncRes1.totals).toEqual(syncRes.totals);
    expect(asyncRes1.byEngine).toEqual(syncRes.byEngine);
    expect(asyncRes1.byModel).toEqual(syncRes.byModel);
    // 差分正确：turn1(1000) + diff(turn2: 1600-1000=600) = 1600，绝不翻倍成 2600
    expect(asyncRes1.totals.inputTokens).toBe(1_600);

    // 部分恢复的 degraded 冷读仍须走基线差分（不得直接原样返回累计行造成翻倍）
    const coordAsync = Reflect.get(smAsync, 'usageAsyncCoordinator') as {
      repairLedgerRowsAsync: (sid: string, engine: 'claude', rows: unknown[]) => Promise<Array<{ input: number }>>;
    };
    const origCold = sessionManagerSeam(smAsync).messageStore.readMessagesColdAsync.bind(
      sessionManagerSeam(smAsync).messageStore,
    );
    const degSpy = vi
      .spyOn(sessionManagerSeam(smAsync).messageStore, 'readMessagesColdAsync')
      .mockImplementationOnce(async (id) => ({ ...(await origCold(id)), degraded: true }));
    const repairedOnDeg = await coordAsync.repairLedgerRowsAsync('s-claude-rep', 'claude', [
      {
        ts: recentTs,
        turnId: 2,
        calls: 1,
        input: 1_600,
        output: 150,
        cached: 0,
        model: 'claude-sonnet-4-5',
        engine: 'claude',
        byModel: [{ model: 'claude-sonnet-4-5', inputTokens: 1_600, outputTokens: 150, cachedInputTokens: 0, calls: 1 }],
      },
    ]);
    expect(repairedOnDeg[0]?.input).toBe(600);
    degSpy.mockRestore();
  });

  it('★ rpcDeviceHandlers.usageStats 异步优先走 usageStatsAsync、缺省回退 usageStats，且非法参数异步 reject', async () => {
    const fakeResult: UsageStatsResult = {
      bucketMs: HOUR,
      buckets: [],
      totals: { questions: 0, requests: 1, inputTokens: 100, outputTokens: 20, cachedTokens: 0, totalTokens: 120, costUsd: 0, costPartial: false },
      byModel: [],
      byEngine: [],
    };
    const usageStatsAsync = vi.fn(async () => fakeResult);
    const usageStatsSync = vi.fn(() => fakeResult);
    const hostAsync: RpcUsageStatsHost = { deps: { sessions: { usageStatsAsync, usageStats: usageStatsSync } } };

    expect(await rpcUsageStats(hostAsync, { startTs: 1000, endTs: 2000 })).toBe(fakeResult);
    expect(usageStatsAsync).toHaveBeenCalledTimes(1);
    expect(usageStatsSync).not.toHaveBeenCalled();

    const hostFallback: RpcUsageStatsHost = { deps: { sessions: { usageStats: usageStatsSync } } };
    expect(await rpcUsageStats(hostFallback, { startTs: 1000, endTs: 2000 })).toBe(fakeResult);
    expect(usageStatsSync).toHaveBeenCalledTimes(1);

    // 异步函数：参数校验失败必须返回 rejected Promise，绝不同步抛错
    let syncThrew = false;
    let p: Promise<UsageStatsResult> | undefined;
    try {
      p = rpcUsageStats(hostAsync, { startTs: 3000, endTs: 1000 });
    } catch {
      syncThrew = true;
    }
    expect(syncThrew).toBe(false);
    await expect(p).rejects.toThrow('invalid_params');
  });

  it('★ usageStatsAsync 首次冷查走非驻留冷读：与 sync usageStats 同口径、零同步 get、绝不把会话加载进驻留表', async () => {
    const now = Date.now();
    writeMessages('s-cold-1', [{ turnId: 1, ts: now - HOUR, input: 3_000, output: 50, calls: 1 }]);
    writeMessages('s-cold-2', [{ turnId: 1, ts: now - 30 * 60_000, input: 7_000, output: 90, calls: 2 }]);
    const smAsync = makeSM();
    injectSession(smAsync, 's-cold-1', 'codex');
    injectSession(smAsync, 's-cold-2', 'claude');

    const syncGetSpy = vi.spyOn(sessionManagerSeam(smAsync).messageStore, 'get');
    const asyncRes = await smAsync.usageStatsAsync({ startTs: now - 2 * HOUR, endTs: now + HOUR });
    expect(syncGetSpy).not.toHaveBeenCalled();
    expect(isResident(smAsync, 's-cold-1')).toBe(false);
    expect(isResident(smAsync, 's-cold-2')).toBe(false);

    const smSync = makeSM();
    injectSession(smSync, 's-cold-1', 'codex');
    injectSession(smSync, 's-cold-2', 'claude');
    const syncRes = smSync.usageStats({ startTs: now - 2 * HOUR, endTs: now + HOUR });
    expect(asyncRes.totals).toEqual(syncRes.totals);
    expect(asyncRes.byEngine).toEqual(syncRes.byEngine);
    expect(asyncRes.byModel).toEqual(syncRes.byModel);
  });

  it('★ usageStatsAsync 零 await 路径不滞留单飞条目、设置变更不串台、warmup 并发删不复活、coldMemo 瞬态异常自动摘除', async () => {
    const now = Date.now();
    const fixedQuery = { startTs: now - 2 * HOUR, endTs: now + HOUR };

    // 1) 零 await 快路径（sessions 为空且三张台账为空）：结束后 usageStatsInFlight 必须清空，
    //    随后新增会话再用同一固定 [startTs, endTs] 查询必须拿到最新用量（绝不滞留陈旧 Promise）。
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    const coord = Reflect.get(sm, 'usageLedgerCoordinator') as {
      usageRowCache: Map<string, unknown>;
      warmupUsageRowCache: () => Promise<void>;
    };
    const asyncCoord = Reflect.get(sm, 'usageAsyncCoordinator') as {
      usageStatsInFlight: Map<string, unknown>;
      repairLedgerRowsAsync: (
        sid: string,
        engine: 'claude',
        rows: unknown[],
        coldMemo?: Map<string, Promise<unknown>>,
      ) => Promise<Array<{ input: number }>>;
    };
    const emptyRes = await sm.usageStatsAsync(fixedQuery);
    expect(emptyRes.totals.inputTokens).toBe(0);
    expect(asyncCoord.usageStatsInFlight.size).toBe(0);

    writeMessages('s-after-empty', [{ turnId: 1, ts: now - 30 * 60_000, input: 3_300, output: 30, calls: 1 }]);
    injectSession(sm, 's-after-empty', 'codex');
    const afterRes = await sm.usageStatsAsync(fixedQuery);
    expect(afterRes.totals.inputTokens).toBe(3_300);
    expect(asyncCoord.usageStatsInFlight.size).toBe(0);

    // 2) warmupUsageRowCache 在 await readMessagesStampAsync 期间发生删除：不得复活已删会话缓存
    writeMessages('s-warm-del', [{ turnId: 1, ts: now - 20 * 60_000, input: 1_100, output: 10, calls: 1 }]);
    injectSession(sm, 's-warm-del', 'codex');
    const origReadStamp = seam.messageStore.readMessagesStampAsync.bind(seam.messageStore);
    const stampSpy = vi.spyOn(seam.messageStore, 'readMessagesStampAsync').mockImplementation(async (id) => {
      const stamp = await origReadStamp(id);
      if (id === 's-warm-del') {
        seam.sessions.delete('s-warm-del');
        coord.usageRowCache.delete('s-warm-del');
      }
      return stamp;
    });
    await coord.warmupUsageRowCache();
    expect(coord.usageRowCache.has('s-warm-del')).toBe(false);
    stampSpy.mockRestore();

    // 3) coldMemo 遇瞬态 reject 必须摘除，后续同会话台账修复可重试成功
    const dir = join(state.dir, 'messages');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 's-memo-retry.json'),
      JSON.stringify([
        {
          kind: 'turn_end',
          id: 't1',
          turnId: 1,
          stopReason: 'ok',
          engine: 'claude',
          createdAt: now - 20 * 60_000,
          usage: {
            inputTokens: 1_000,
            outputTokens: 50,
            cachedInputTokens: 0,
            apiCalls: 1,
            byModel: [{ model: 'claude-sonnet-4-5', inputTokens: 1_000, outputTokens: 50, cachedInputTokens: 0, calls: 1 }],
          },
          modelId: 'claude-sonnet-4-5',
        },
      ]),
      'utf8',
    );
    const cumRows = [
      {
        ts: now - 10 * 60_000,
        turnId: 2,
        calls: 1,
        input: 1_400,
        output: 70,
        cached: 0,
        model: 'claude-sonnet-4-5',
        engine: 'claude',
        byModel: [{ model: 'claude-sonnet-4-5', inputTokens: 1_400, outputTokens: 70, cachedInputTokens: 0, calls: 1 }],
      },
    ];
    const memo = new Map<string, Promise<unknown>>();
    const origCold = seam.messageStore.readMessagesColdAsync.bind(seam.messageStore);
    const coldSpy = vi
      .spyOn(seam.messageStore, 'readMessagesColdAsync')
      .mockRejectedValueOnce(new Error('transient_io_err'))
      .mockImplementationOnce((id) => origCold(id));
    await asyncCoord.repairLedgerRowsAsync('s-memo-retry', 'claude', cumRows, memo);
    expect(memo.has('s-memo-retry')).toBe(false);
    const repairedSecond = await asyncCoord.repairLedgerRowsAsync('s-memo-retry', 'claude', cumRows, memo);
    expect(repairedSecond[0]?.input).toBe(400);
    expect(coldSpy).toHaveBeenCalledTimes(2);
    coldSpy.mockRestore();

    // 4) usageStatsInFlight 键区分 cnyRate / usageGrouping 变更：并发调用不会串用旧设置结果
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const slowColdSpy = vi.spyOn(seam.messageStore, 'readMessagesColdAsync').mockImplementation(async (id) => {
      await slowGate;
      return origCold(id);
    });
    coord.usageRowCache.clear();
    const p1 = sm.usageStatsAsync(fixedQuery);
    const settingsSvc = Reflect.get(sm, 'settings') as { get: () => { cnyRate: number; usageGrouping?: { enabled: boolean } } };
    const origSnap = settingsSvc.get();
    const getSpy = vi.spyOn(settingsSvc, 'get').mockReturnValue({ ...origSnap, cnyRate: origSnap.cnyRate + 1 });
    const p2 = sm.usageStatsAsync(fixedQuery);
    expect(p2).not.toBe(p1);
    releaseSlow();
    await Promise.all([p1, p2]);
    expect(asyncCoord.usageStatsInFlight.size).toBe(0);
    getSpy.mockRestore();
    slowColdSpy.mockRestore();
  });
});
