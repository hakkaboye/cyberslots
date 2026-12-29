/**
 * SessionManager 用量「按渠道自动合并」集成测试（不启动 Electron）。
 *
 * 只替换 `usageRows` / `getMessages` 两个读路径（其余走真实实现），验证：
 * - 关闭态：byModel 键集合与历史一致、不写 unpriced/costPartial；
 * - 开启态：同 channel+family 合并且合计不变、零 token 残差段不伪造下限；
 * - `sessionUsageCost` 同口径（会话面板与全局面板不撕裂）。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import type { UsageRow } from '../usage/usageLedger';
import { setUserPricing } from '../usage/pricing';
import { SessionManager } from './SessionManager';
import { SessionUsageLedgerCoordinator, extractUnreportedTurns } from './session/sessionUsageLedgerCoordinator';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../engine/claude/resolveClaude', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../engine/claude/resolveClaude')>();
  return {
    ...mod,
    resolveClaudeActualModelId: (alias: string) => alias === 'sonnet' ? 'wb/g:deepseek-flash[1M]' : mod.resolveClaudeActualModelId(alias),
  };
});

const dirs: string[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-usage-group-'));
  dirs.push(state.dir);
});

afterEach(() => {
  setUserPricing([]);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function makeSM(enabled: () => boolean): SessionManager {
  return createTestSessionManager(state.dir, () => ({ usageGrouping: { enabled: enabled() } })).sm;
}

const meta = (id: string): SessionMeta =>
  makeTestSessionMeta(id, 'dsh', {
    chatMode: 'chat',
    modelId: 'deepseek-chat',
    createdAt: 1,
    updatedAt: 1,
  });

/** 注入一个会话 + 把读路径换成固定行集（其余 SessionManager 实现保持真实）。 */
function harness(rows: UsageRow[]): { sm: SessionManager; setEnabled: (v: boolean) => void } {
  let enabled = false;
  const sm = makeSM(() => enabled);
  sessionManagerSeam(sm).sessions.set(
    's1',
    createTestLiveSession(meta('s1'), { adapterLastUsedAt: Date.now() }),
  );
  Reflect.set(sm, 'usageRows', () => rows);
  Reflect.set(sm, 'getMessages', () => []);
  return { sm, setEnabled: (v) => { enabled = v; } };
}

const row = (patch: Partial<UsageRow> & Pick<UsageRow, 'turnId' | 'model' | 'display'>): UsageRow => ({
  ts: Date.now(),
  calls: 1,
  input: 10,
  output: 1,
  cached: 0,
  ...patch,
});

function statsOf(sm: SessionManager) {
  return sm.usageStats({ startTs: 0, endTs: Date.now() + 60_000 });
}

describe('SessionManager 用量自动合并', () => {
  it('关闭：保持历史键（display 大小写折叠）且不写新字段', () => {
    const { sm } = harness([
      row({ turnId: 1, model: 'cantus 400k', display: 'qoder/Cantus 400K', input: 100 }),
      row({ turnId: 2, model: 'cantus 1m', display: 'cantus 1m', input: 50 }),
    ]);
    const stats = statsOf(sm);
    expect(stats.byModel.map((m) => m.model).sort()).toEqual(['cantus 1m', 'qoder/Cantus 400K']);
    expect(stats.byModel.every((m) => !('unpriced' in m) && !('costPartial' in m))).toBe(true);
  });

  it('开启：同组求和、合计不变、单费率', () => {
    setUserPricing([
      { model: 'cantus 400k', input: 1, output: 2, cacheRead: 0.1 },
      { model: 'cantus 1m', input: 1, output: 2, cacheRead: 0.1 },
    ]);
    const rows = [
      row({ turnId: 1, model: 'cantus 400k', display: 'qoder/Cantus 400K', input: 100 }),
      row({ turnId: 2, model: 'cantus 1m', display: 'cantus 1m', input: 50 }),
    ];
    const { sm, setEnabled } = harness(rows);

    const before = statsOf(sm);
    setEnabled(true);
    const after = statsOf(sm);

    expect(before.byModel).toHaveLength(2);
    expect(after.byModel).toHaveLength(1);
    expect(after.byModel[0]).toMatchObject({
      model: 'qoder/cantus',
      requests: 2,
      inputTokens: 150,
      outputTokens: 2,
      unpriced: false,
      costPartial: false,
    });
    expect(after.byModel[0]!.pricing?.model).toBe('cantus 400k');
    // 合计口径完全不变（只改行数/行名）。
    expect(after.totals).toEqual(before.totals);
    expect(after.byModel[0]!.costUsd).toBeCloseTo(before.byModel.reduce((a, m) => a + m.costUsd, 0), 12);
  });

  it('开启：零 token 残差段不伪造「≥」（与既有 token 守卫同口径）', () => {
    setUserPricing([{ model: 'cantus 400k', input: 1, output: 2, cacheRead: 0.1 }]);
    const { sm, setEnabled } = harness([
      row({
        turnId: 9,
        model: 'cantus 400k',
        display: 'qoder/Cantus 400K',
        calls: 5,
        input: 100,
        output: 10,
        byModel: [{ model: 'cantus 400k', inputTokens: 100, outputTokens: 10, calls: 2 }],
      }),
    ]);
    setEnabled(true);
    const stats = statsOf(sm);
    expect(stats.byModel).toHaveLength(1);
    expect(stats.byModel[0]).toMatchObject({ requests: 5, costPartial: false, unpriced: false });
  });

  it('开启：整组无价 → unpriced（渲染「—」而不是 ¥0）', () => {
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'no-such-model-xyz', display: 'no-such-model-xyz', input: 10 }),
    ]);
    setEnabled(true);
    const stats = statsOf(sm);
    expect(stats.byModel[0]).toMatchObject({ model: 'no-such-model-xyz', unpriced: true, costPartial: false });
  });

  it('裸 wb 与 wb/g: 分属国内/国际两行（各有一价，不再混桶）', () => {
    // 2026-10-30 实测的两种 relay 形态。2026-11-11 起口径改为「裸 wb = 国内站」
    // （该网关模型名协议：无 realm 前缀默认 cn），故两行不再合并；仍须各自查到费率
    // （旧实现裸名计费键 `wb/deepseek-flash` 查不到价 → 该行显示「—」）。
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'wb/deepseek-flash', display: 'deepseek-official/wb/deepseek-flash', input: 100 }),
      row({ turnId: 2, model: 'deepseek-flash', display: 'deepseek-official/wb/g:deepseek-flash', input: 50 }),
    ]);
    setEnabled(true);
    const stats = statsOf(sm);
    expect(stats.byModel).toHaveLength(2);
    const byModel = Object.fromEntries(stats.byModel.map((m) => [m.model, m]));
    expect(byModel['wb/cn:deepseek-flash']).toMatchObject({
      requests: 1,
      inputTokens: 100,
      unpriced: false,
      costPartial: false,
    });
    expect(byModel['wb/g:deepseek-flash']).toMatchObject({
      requests: 1,
      inputTokens: 50,
      unpriced: false,
      costPartial: false,
    });
    expect(stats.byModel.every((m) => m.costUsd > 0)).toBe(true);
  });

  it('所有台账来源都保留原始渠道名，WB 与 DeepSeek 官方不混桶', async () => {
    const { sm, setEnabled } = harness([]);
    const t0 = Date.now() - 10_000;
    const wbRows = [1, 2, 3, 4].map((turnId) => row({
      turnId,
      ts: t0 + turnId,
      model: turnId <= 2 ? 'deepseek-flash' : 'deepseek-official/wb/g:deepseek-flash',
      display: turnId <= 2 ? 'deepseek-official/wb/g:deepseek-flash' : undefined,
      input: 100 + turnId,
      output: turnId,
      cached: 10 + turnId,
    }));
    const official = row({ turnId: 5, ts: t0 + 5, model: 'deepseek-official/deepseek-flash', display: undefined, input: 50, output: 5, cached: 15 });
    const seam = sessionManagerSeam(sm);
    await Promise.all([
      seam.usageRollbackLedger.append('s1', 'dsh', [wbRows[0]!]),
      seam.usageLedger.append('gone', 'dsh', [wbRows[1]!]),
      seam.usageCheckpointLedger.append('s1', 'dsh', [wbRows[3]!, official]),
    ]);
    seam.directUsage.entries = () => [{ sessionId: '__titlegen__', engine: 'titlegen', rows: [wbRows[2]!] }];
    await Promise.all([
      seam.usageRollbackLedger.flush(),
      seam.usageLedger.flush(),
      seam.usageCheckpointLedger.flush(),
    ]);
    setEnabled(true);
    const stats = statsOf(sm);
    const byModel = Object.fromEntries(stats.byModel.map((m) => [m.model, m]));
    expect(Object.keys(byModel).sort()).toEqual(['deepseek-flash', 'wb/g:deepseek-flash']);
    expect(byModel['wb/g:deepseek-flash']).toMatchObject({
      requests: 4,
      inputTokens: 410,
      outputTokens: 10,
      cachedTokens: 50,
      unpriced: false,
      costPartial: false,
    });
    expect(byModel['wb/g:deepseek-flash']!.costUsd).toBeGreaterThan(0);
    expect(byModel['deepseek-flash']).toMatchObject({ requests: 1, inputTokens: 50 });
    expect(stats.byModel.reduce((sum, m) => sum + m.requests, 0)).toBe(stats.totals.requests);
    expect(stats.byModel.reduce((sum, m) => sum + m.inputTokens, 0)).toBe(stats.totals.inputTokens);
    expect(stats.byModel.reduce((sum, m) => sum + m.outputTokens, 0)).toBe(stats.totals.outputTokens);
    expect(stats.byModel.reduce((sum, m) => sum + m.cachedTokens, 0)).toBe(stats.totals.cachedTokens);
    expect(stats.byModel.reduce((sum, m) => sum + m.costUsd, 0)).toBeCloseTo(stats.totals.costUsd, 12);
  });

  it('生产计费出口优先使用 WB 分段自定义费率（全局 / 会话 / 单回合）', () => {
    setUserPricing([{ model: 'wb/g:deepseek-flash', input: 100, output: 200, cacheRead: 10, currency: 'cny' }]);
    const usage = { inputTokens: 1_000_000, outputTokens: 10_000, cachedInputTokens: 0, apiCalls: 1 };
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'deepseek-flash', display: 'deepseek-official/wb/g:deepseek-flash', input: 1_000_000, output: 10_000 }),
    ]);
    setEnabled(true);
    expect(statsOf(sm).byModel[0]?.costUsd).toBeCloseTo(102 / 7.2, 12);
    expect(sm.sessionUsageCost('s1').costUsd).toBeCloseTo(102 / 7.2, 12);
    expect(sm.turnUsageCosts('s1', [{
      messageId: 'm1',
      createdAt: Date.now(),
      resolvedModel: 'deepseek-official/wb/g:deepseek-flash',
      usage,
    }])).toEqual([{ messageId: 'm1', cost: 102, currency: 'cny' }]);
  });

  it('claude 别名在途与完成回合保持同桶同名，且总量不变', async () => {
    const { sm, setEnabled } = harness([]);
    const seam = sessionManagerSeam(sm);
    const live = seam.sessions.get('s1')!;
    live.meta = { ...live.meta, engine: 'claude', modelId: 'sonnet' };
    live.adapter = makeFakeEngineAdapter({
      snapshotInFlightUsage: () => ({ inputTokens: 100, outputTokens: 10, cachedInputTokens: 20, apiCalls: 1 }),
    });
    seam.trackUsageCheckpoint('s1', { type: 'turn.started', turnId: 1 });
    seam.sweepUsageCheckpoints();
    await seam.usageCheckpointLedger.flush();
    setEnabled(true);
    const before = statsOf(sm);
    expect(before.byModel).toHaveLength(1);
    expect(before.byModel[0]).toMatchObject({ model: 'wb/g:deepseek-flash', requests: 1, inputTokens: 100 });

    Reflect.set(sm, 'usageRows', () => [row({
      turnId: 1,
      model: 'deepseek-flash',
      display: 'wb/g:deepseek-flash[1M]',
      input: 100,
      output: 10,
      cached: 20,
    })]);
    seam.trackUsageCheckpoint('s1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await seam.usageCheckpointLedger.flush();
    const after = statsOf(sm);
    const { questions: beforeQuestions, ...beforeUsage } = before.totals;
    const { questions: afterQuestions, ...afterUsage } = after.totals;
    expect(afterUsage).toEqual(beforeUsage);
    expect(afterQuestions).toBe(beforeQuestions + 1);
    expect(after.byModel).toHaveLength(1);
    expect(after.byModel[0]).toMatchObject({ model: 'wb/g:deepseek-flash', requests: 1, inputTokens: 100 });
  });

  it('同桶有价 + 无价 → costPartial 在全局与会话面板一致', () => {
    setUserPricing([{ model: 'cantus 400k', input: 1, output: 2, cacheRead: 0.1 }]);
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'cantus 400k', display: 'qoder/Cantus 400K', input: 100 }),
      row({ turnId: 2, model: 'cantus 1m', display: 'qoder/Cantus 1M', input: 50 }),
    ]);
    setEnabled(true);
    expect(statsOf(sm).byModel[0]).toMatchObject({ model: 'qoder/cantus', costPartial: true, unpriced: false });
    const cost = sm.sessionUsageCost('s1');
    expect(cost.costPartial).toBe(true);
    expect(cost.byModel[0]).toMatchObject({ model: 'qoder/cantus', costPartial: true });
  });

  it('同桶不同费率 → 保留合计但不挂单一条目', () => {
    setUserPricing([
      { model: 'cantus 400k', input: 1, output: 2, cacheRead: 0.1 },
      { model: 'cantus 1m', input: 9, output: 18, cacheRead: 0.9 },
    ]);
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'cantus 400k', display: 'qoder/Cantus 400K', input: 100 }),
      row({ turnId: 2, model: 'cantus 1m', display: 'qoder/Cantus 1M', input: 50 }),
    ]);
    setEnabled(true);
    const stats = statsOf(sm);
    expect(stats.byModel[0]).toMatchObject({ model: 'qoder/cantus', unpriced: false, costPartial: false });
    expect(stats.byModel[0]!.pricing).toBeUndefined();
    expect(stats.byModel[0]!.costUsd).toBeCloseTo(stats.totals.costUsd, 12);
  });

  it('free/max/窗口变体不得命中后缀同名费率，档位按分组身份剥离', () => {
    setUserPricing([{ model: 'free', input: 9, output: 9, cacheRead: 0 }]);
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'openrouter/qwen:free', display: 'openrouter/qwen:free', input: 100 }),
    ]);
    setEnabled(true);
    expect(statsOf(sm).byModel[0]).toMatchObject({ model: 'openrouter/qwen', unpriced: true, costUsd: 0 });
  });

  it('已归一且无 display 的历史行与显式官方名同桶（渠道判据由单测钉住）', () => {
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'deepseek-flash', display: undefined, input: 100 }),
      row({ turnId: 2, model: 'deepseek-flash', display: 'deepseek-official/deepseek-flash', input: 50 }),
    ]);
    setEnabled(true);
    const stats = statsOf(sm);
    expect(stats.byModel).toHaveLength(1);
    expect(stats.byModel[0]).toMatchObject({ model: 'deepseek-flash', inputTokens: 150, requests: 2 });
  });

  it('byModel 分段里的 claude 别名也解析到实际渠道', () => {
    const { sm, setEnabled } = harness([
      row({
        turnId: 1,
        model: 'sonnet',
        display: undefined,
        input: 100,
        output: 10,
        cached: 20,
        byModel: [{ model: 'sonnet', inputTokens: 100, outputTokens: 10, cachedInputTokens: 20, calls: 1 }],
      }),
    ]);
    setEnabled(true);
    const stats = statsOf(sm);
    expect(stats.byModel).toHaveLength(1);
    expect(stats.byModel[0]).toMatchObject({ model: 'wb/g:deepseek-flash', inputTokens: 100 });
    expect(stats.byModel[0]!.pricing?.model).toBe('deepseek-flash');
  });

  it('sessionUsageCost 同口径：会话面板也合并且保留 unpriced', () => {
    setUserPricing([{ model: 'cantus 400k', input: 1, output: 2, cacheRead: 0.1 }]);
    const { sm, setEnabled } = harness([
      row({ turnId: 1, model: 'cantus 400k', display: 'qoder/Cantus 400K', input: 100 }),
      row({ turnId: 2, model: 'cantus 1m', display: 'cantus 1m', input: 50 }),
      row({ turnId: 3, model: 'no-such-model-xyz', display: 'no-such-model-xyz', input: 10 }),
    ]);
    setEnabled(true);
    const cost = sm.sessionUsageCost('s1');
    const models = cost.byModel.map((m) => m.model);
    expect(models).toContain('qoder/cantus');
    expect(models).toContain('no-such-model-xyz');
    const unknown = cost.byModel.find((m) => m.model === 'no-such-model-xyz');
    expect(unknown?.unpriced).toBe(true);
    const cantus = cost.byModel.find((m) => m.model === 'qoder/cantus');
    expect(cantus?.input).toBe(150);
  });

  it('赛马归并：宿主无价 + 角色有价 → 不残留 unpriced（旧 spread 实现会显示「—」）', () => {
    const { sm } = harness([]);
    const base = {
      costUsd: 0,
      costPartial: false,
      byModel: [],
      ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    };
    const host = {
      cost: { ...base, byModel: [{ model: 'shared-model', costUsd: 0, input: 10, output: 0, cached: 0, unpriced: true }] },
      rows: { calls: 1, input: 10, output: 0, cached: 0 },
      genMs: 0,
      rateMs: 0,
      rateOutput: 0,
    };
    const role = {
      cost: {
        ...base,
        costUsd: 1,
        byModel: [{ model: 'shared-model', costUsd: 1, input: 5, output: 0, cached: 0 }],
      },
      rows: { calls: 1, input: 5, output: 0, cached: 0 },
      genMs: 0,
      rateMs: 0,
      rateOutput: 0,
    };
    Reflect.set(sm, 'ownUsageCost', (id: string) => (id === 's1' ? host : role));
    Reflect.set(sm, 'raceRoleSessionsOf', () => ['role-1']);
    const out = sm.sessionUsageCost('s1');
    const merged = out.byModel.find((m) => m.model === 'shared-model');
    expect(merged?.unpriced).toBeUndefined();
    expect(merged?.costUsd).toBe(1);
  });

  it('赛马归并：宿主有价 + 角色无价 → costPartial（金额为下限）', () => {
    const { sm } = harness([]);
    const base = {
      costUsd: 0,
      costPartial: false,
      byModel: [],
      ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    };
    const host = {
      cost: { ...base, costUsd: 1, byModel: [{ model: 'shared-model', costUsd: 1, input: 5, output: 0, cached: 0 }] },
      rows: { calls: 1, input: 5, output: 0, cached: 0 },
      genMs: 0,
      rateMs: 0,
      rateOutput: 0,
    };
    const role = {
      cost: { ...base, byModel: [{ model: 'shared-model', costUsd: 0, input: 10, output: 0, cached: 0, unpriced: true }] },
      rows: { calls: 1, input: 10, output: 0, cached: 0 },
      genMs: 0,
      rateMs: 0,
      rateOutput: 0,
    };
    Reflect.set(sm, 'ownUsageCost', (id: string) => (id === 's1' ? host : role));
    Reflect.set(sm, 'raceRoleSessionsOf', () => ['role-1']);
    const out = sm.sessionUsageCost('s1');
    const merged = out.byModel.find((m) => m.model === 'shared-model');
    expect(merged?.unpriced).toBeUndefined();
    expect(merged?.costPartial).toBe(true);
  });

  it('自定义 ACP：按 customAcpEngineId 细分过滤并精确统计正常完成但未上报 token 的回合', () => {
    const now = Date.now();
    const { sm } = harness([]);
    const sessions = sessionManagerSeam(sm).sessions;
    sessions.clear();
    const makeAcp = (id: string, profileId: string) =>
      createTestLiveSession(
        makeTestSessionMeta(id, 'acp', {
          chatMode: 'chat',
          modelId: 'shared-custom-model',
          customAcpEngineId: profileId,
          createdAt: 1,
          updatedAt: 1,
        }),
        { adapterLastUsedAt: now },
      );
    sessions.set('acp-a', makeAcp('acp-a', 'qoder-cli'));
    sessions.set('acp-b', makeAcp('acp-b', 'codebuddy'));
    Reflect.set(sm, 'usageRows', (sid: string) => {
      if (sid === 'acp-a') {
        return [row({ turnId: 1, model: 'shared-custom-model', display: 'shared-custom-model', engine: 'acp', input: 120, output: 30, ts: now })];
      }
      if (sid === 'acp-b') {
        return [row({ turnId: 1, model: 'shared-custom-model', display: 'shared-custom-model', engine: 'acp', input: 400, output: 80, ts: now })];
      }
      return [];
    });
    const ledger = sessionManagerSeam(sm).usageLedger;
    vi.spyOn(ledger, 'entries').mockReturnValue([
      {
        sessionId: 'acp-deleted-a',
        engine: 'acp',
        rows: [
          row({
            turnId: 2,
            model: 'shared-custom-model',
            display: 'shared-custom-model',
            engine: 'acp',
            customAcpEngineId: 'qoder-cli',
            input: 80,
            output: 20,
            ts: now,
          }),
        ],
      },
    ]);

    // 全部口径包含两个 profile 及已删除历史
    const allStats = sm.usageStats({ startTs: 0, endTs: now + 60_000 });
    expect(allStats.totals.inputTokens).toBe(600);
    expect(allStats.byEngine.find((e) => e.engine === 'acp')?.inputTokens).toBe(600);

    // 按 qoder-cli 细分只含 acp-a + acp-deleted-a
    const aStats = sm.usageStats({ startTs: 0, endTs: now + 60_000, engine: 'acp', customAcpEngineId: 'qoder-cli' });
    expect(aStats.totals.inputTokens).toBe(200);
    expect(aStats.totals.outputTokens).toBe(50);

    // 正常完成但无 usage 的 turn_end 记入 unreportedTurns；error/cancelled/已有 usage 不记
    const markers = extractUnreportedTurns(
      [
        { kind: 'turn_end', id: 't1', turnId: 1, stopReason: 'end_turn', engine: 'acp', createdAt: now },
        { kind: 'turn_end', id: 't2', turnId: 2, stopReason: 'cancelled', engine: 'acp', createdAt: now },
        { kind: 'turn_end', id: 't3', turnId: 3, stopReason: 'error', engine: 'acp', createdAt: now },
        {
          kind: 'turn_end',
          id: 't4',
          turnId: 4,
          stopReason: 'end_turn',
          engine: 'acp',
          usage: { inputTokens: 10, outputTokens: 5 },
          createdAt: now,
        },
        {
          kind: 'turn_end',
          id: 't5',
          turnId: 5,
          stopReason: 'end_turn',
          engine: 'acp',
          usage: { inputTokens: 0, outputTokens: 0 },
          createdAt: now,
        },
        { kind: 'turn_end', id: 't6', turnId: 6, stopReason: 'interrupted', engine: 'acp', createdAt: now },
        { kind: 'turn_end', id: 't7', turnId: 7, stopReason: 'end_turn', userStopped: true, engine: 'acp', createdAt: now },
        { kind: 'turn_end', id: 't8', turnId: 1, stopReason: 'end_turn', engine: 'acp', createdAt: now },
      ],
      'acp',
      now - 10_000,
    );
    expect(markers).toEqual([
      { id: 't1', ts: now, turnId: 1, engine: 'acp' },
      { id: 't5', ts: now, turnId: 5, engine: 'acp' },
      { id: 't8', ts: now, turnId: 1, engine: 'acp' },
    ]);
  });

  it('用量同步冷读失败不写健康空缓存，恢复后可自愈', () => {
    const dir = mkdtempSync(join(tmpdir(), 'usage-cold-recovery-'));
    dirs.push(dir);
    const turn = { kind: 'turn_end', id: 'ok-1', turnId: 1, stopReason: 'end_turn', engine: 'acp', modelId: 'm1', usage: { inputTokens: 10, outputTokens: 5 }, createdAt: Date.now() } as const;
    let calls = 0;
    const coordinator = new SessionUsageLedgerCoordinator({
      sessions: new Map(),
      messageStore: {
        get: () => {
          calls += 1;
          if (calls === 1) throw new Error('transient read failure');
          return [turn];
        },
        degradedOf: () => false,
        evictIfIdle: () => undefined,
        isResident: () => true,
        stamp: () => 'r1',
        diskStamp: () => undefined,
        mutatedAtOfIfResident: () => 1,
      },
      settings: { get: () => ({ cnyRate: 7.2, usageGrouping: { enabled: false } }) },
      userDataDir: dir,
      usageLedger: { entries: () => [] },
      usageRollbackLedger: { entries: () => [] },
      usageCheckpointLedger: { entries: () => [] },
      directUsage: { entries: () => [] },
      messagesFile: () => join(dir, 'messages.json'),
      diskMtimeMs: () => 1,
      tagsUsageRepairedOnWrite: () => false,
      usageRows: () => [],
    });
    expect(coordinator.usageRows('sid', 'm1', 'acp')).toEqual([]);
    expect(coordinator.getUsageRowCache().has('sid')).toBe(false);
    expect(coordinator.usageRows('sid', 'm1', 'acp')).toHaveLength(1);
    expect(coordinator.getUsageRowCache().get('sid')?.rows[0]?.input).toBe(10);
  });

  it('degraded 恢复结果不覆盖良好缓存，也不生成新的中毒空条目', () => {
    const dir = mkdtempSync(join(tmpdir(), 'usage-degraded-recovery-'));
    dirs.push(dir);
    const turn = { kind: 'turn_end', id: 'ok-2', turnId: 1, stopReason: 'end_turn', engine: 'acp', modelId: 'm1', usage: { inputTokens: 8, outputTokens: 2 }, createdAt: Date.now() } as const;
    let degraded = true;
    const coordinator = new SessionUsageLedgerCoordinator({
      sessions: new Map(),
      messageStore: {
        get: () => degraded ? [] : [turn],
        degradedOf: () => degraded,
        evictIfIdle: () => undefined,
        isResident: () => true,
        stamp: () => 'r1',
        diskStamp: () => undefined,
        mutatedAtOfIfResident: () => 1,
      },
      settings: { get: () => ({ cnyRate: 7.2, usageGrouping: { enabled: false } }) },
      userDataDir: dir,
      usageLedger: { entries: () => [] },
      usageRollbackLedger: { entries: () => [] },
      usageCheckpointLedger: { entries: () => [] },
      directUsage: { entries: () => [] },
      messagesFile: () => join(dir, 'messages.json'),
      diskMtimeMs: () => 1,
      tagsUsageRepairedOnWrite: () => false,
      usageRows: () => [],
    });
    expect(coordinator.usageRows('sid', 'm1', 'acp')).toEqual([]);
    expect(coordinator.getUsageRowCache().has('sid')).toBe(false);
    degraded = false;
    expect(coordinator.usageRows('sid', 'm1', 'acp')).toHaveLength(1);
    expect(coordinator.getUsageRowCache().get('sid')?.rows[0]?.input).toBe(8);
  });

  it('未上报标记在回退与删除台账中保留，并按消息 id 去重', () => {
    const now = Date.now();
    const { sm } = harness([]);
    const sessions = sessionManagerSeam(sm).sessions;
    sessions.clear();
    sessions.set('acp-live', createTestLiveSession(makeTestSessionMeta('acp-live', 'acp', {
      chatMode: 'chat', modelId: 'm1', customAcpEngineId: 'qoder-cli', createdAt: 1, updatedAt: 1,
    }), { adapterLastUsedAt: now }));
    Reflect.set(sm, 'usageRows', () => []);
    const rollback = sessionManagerSeam(sm).usageRollbackLedger;
    vi.spyOn(rollback, 'entries').mockReturnValue([{
      sessionId: 'acp-live', engine: 'acp',
      rows: [row({ turnId: 10, model: 'm1', display: 'm1', engine: 'acp', customAcpEngineId: 'qoder-cli', input: 0, output: 0, cached: 0, unreported: true, unreportedMessageId: 'undo-1', ts: now })],
    }]);
    const deleted = sessionManagerSeam(sm).usageLedger;
    vi.spyOn(deleted, 'entries').mockReturnValue([{
      sessionId: 'acp-deleted', engine: 'acp',
      rows: [row({ turnId: 11, model: 'm1', display: 'm1', engine: 'acp', customAcpEngineId: 'qoder-cli', input: 0, output: 0, cached: 0, unreported: true, unreportedMessageId: 'delete-1', ts: now + 1 })],
    }]);
    const stats = sm.usageStats({ startTs: 0, endTs: now + 60_000, engine: 'acp', customAcpEngineId: 'qoder-cli' });
    expect(stats.totals.unreportedTurns).toBe(2);
  });

  it('旧 v8 中毒空缓存被版本隔离并从健康消息重算', () => {
    const dir = mkdtempSync(join(tmpdir(), 'usage-v8-cache-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'usage-row-cache.json'), JSON.stringify({
      version: 8,
      entries: { sid: { rows: [], resident: false, diskStamp: 'same', mtimeMs: 1 } },
    }));
    const turn = { kind: 'turn_end', id: 'fresh', turnId: 1, stopReason: 'end_turn', engine: 'acp', modelId: 'm1', usage: { inputTokens: 12, outputTokens: 3 }, createdAt: Date.now() } as const;
    const coordinator = new SessionUsageLedgerCoordinator({
      sessions: new Map(),
      messageStore: {
        get: () => [turn], degradedOf: () => false, evictIfIdle: () => undefined,
        isResident: () => false, stamp: () => 'same', diskStamp: () => 'same', diskFullStamp: () => 'same', mutatedAtOfIfResident: () => undefined,
      },
      settings: { get: () => ({ cnyRate: 7.2, usageGrouping: { enabled: false } }) },
      userDataDir: dir,
      usageLedger: { entries: () => [] }, usageRollbackLedger: { entries: () => [] }, usageCheckpointLedger: { entries: () => [] }, directUsage: { entries: () => [] },
      messagesFile: () => join(dir, 'messages.json'), diskMtimeMs: () => 1, tagsUsageRepairedOnWrite: () => false, usageRows: () => [],
    });
    coordinator.loadUsageRowCache();
    expect(coordinator.getUsageRowCache().has('sid')).toBe(false);
    expect(coordinator.usageRows('sid', 'm1', 'acp')).toHaveLength(1);
    expect(coordinator.getUsageRowCache().get('sid')?.rows[0]?.input).toBe(12);
  });

  it('degraded 后 onMessagesReplaced 不写缓存，健康替换后才恢复', () => {
    const dir = mkdtempSync(join(tmpdir(), 'usage-replaced-recovery-'));
    dirs.push(dir);
    const turn = { kind: 'turn_end', id: 'replace', turnId: 1, stopReason: 'end_turn', engine: 'acp', modelId: 'm1', usage: { inputTokens: 9, outputTokens: 4 }, createdAt: Date.now() } as const;
    let degraded = true;
    const coordinator = new SessionUsageLedgerCoordinator({
      sessions: new Map(),
      messageStore: {
        get: () => [turn], degradedOf: () => degraded, evictIfIdle: () => undefined,
        isResident: () => true, stamp: () => 'r1', diskStamp: () => undefined, mutatedAtOfIfResident: () => 1,
      },
      settings: { get: () => ({ cnyRate: 7.2, usageGrouping: { enabled: false } }) },
      userDataDir: dir,
      usageLedger: { entries: () => [] }, usageRollbackLedger: { entries: () => [] }, usageCheckpointLedger: { entries: () => [] }, directUsage: { entries: () => [] },
      messagesFile: () => join(dir, 'messages.json'), diskMtimeMs: () => 1, tagsUsageRepairedOnWrite: () => false, usageRows: () => [],
    });
    coordinator.onMessagesReplaced('sid', [turn]);
    expect(coordinator.getUsageRowCache().has('sid')).toBe(false);
    degraded = false;
    coordinator.onMessagesReplaced('sid', [turn]);
    expect(coordinator.getUsageRowCache().get('sid')?.rows[0]?.input).toBe(9);
  });

  it('旧无 Profile 回退行不会压掉有 Profile 的删除副本，过滤后恰好计一次', () => {
    const now = Date.now();
    const { sm } = harness([]);
    sessionManagerSeam(sm).sessions.clear();
    const physical = row({ turnId: 7, model: 'm1', display: 'm1', engine: 'acp', input: 100, output: 20, ts: now });
    const rollback = sessionManagerSeam(sm).usageRollbackLedger;
    vi.spyOn(rollback, 'entries').mockReturnValue([{ sessionId: 'deleted-same', engine: 'acp', rows: [physical] }]);
    const deleted = sessionManagerSeam(sm).usageLedger;
    vi.spyOn(deleted, 'entries').mockReturnValue([{
      sessionId: 'deleted-same', engine: 'acp',
      rows: [{ ...physical, customAcpEngineId: 'qoder-cli' }],
    }]);
    const stats = sm.usageStats({ startTs: 0, endTs: now + 60_000, engine: 'acp', customAcpEngineId: 'qoder-cli' });
    expect(stats.totals.inputTokens).toBe(100);
    expect(stats.totals.outputTokens).toBe(20);
  });

  it('非目标 Profile 的活会话指纹不会压掉目标 Profile 的历史副本', () => {
    const now = Date.now();
    const { sm } = harness([]);
    const sessions = sessionManagerSeam(sm).sessions;
    sessions.clear();
    sessions.set('live-other', createTestLiveSession(makeTestSessionMeta('live-other', 'acp', {
      chatMode: 'chat', modelId: 'm1', customAcpEngineId: 'other-profile', createdAt: 1, updatedAt: 1,
    }), { adapterLastUsedAt: now }));
    const physical = row({ turnId: 1, model: 'm1', display: 'm1', engine: 'acp', input: 100, output: 20, ts: now });
    Reflect.set(sm, 'usageRows', (sid: string) => sid === 'live-other' ? [physical] : []);
    const deleted = sessionManagerSeam(sm).usageLedger;
    vi.spyOn(deleted, 'entries').mockReturnValue([{
      sessionId: 'deleted-target', engine: 'acp', rows: [{ ...physical, customAcpEngineId: 'qoder-cli' }],
    }]);
    const target = sm.usageStats({ startTs: 0, endTs: now + 60_000, engine: 'acp', customAcpEngineId: 'qoder-cli' });
    expect(target.totals.inputTokens).toBe(100);
    expect(target.totals.outputTokens).toBe(20);
    const all = sm.usageStats({ startTs: 0, endTs: now + 60_000 });
    expect(all.totals.inputTokens).toBe(100);
    expect(all.totals.outputTokens).toBe(20);
  });

  it('删除经真实 assembly 复用同一 usageLedger，并在消息删除前结算 deletedMeta 对应行', async () => {
    const sm = makeSM(() => false);
    const seam = sessionManagerSeam(sm);
    const deletedMeta = makeTestSessionMeta('deleted-acp', 'acp', {
      chatMode: 'chat',
      modelId: 'm1',
      customAcpEngineId: 'qoder-cli',
      createdAt: 123,
      updatedAt: 456,
    });
    seam.sessions.set(deletedMeta.id, createTestLiveSession(deletedMeta));
    const deletedRows = [row({ turnId: 7, model: 'm1', display: 'm1', engine: 'acp', input: 100, output: 20 })];
    const readUsageRows = vi.fn(() => deletedRows);
    Reflect.set(sm, 'usageRows', readUsageRows);

    const writes: string[] = [];
    const usageAppend = vi.spyOn(seam.usageLedger, 'append').mockImplementation(async () => {
      writes.push('usage.append');
    });
    const removeTurns = vi.spyOn(seam.usageCheckpointLedger, 'removeTurns').mockImplementation(async () => {
      writes.push('checkpoint.removeTurns');
    });
    const messageDelete = vi.spyOn(seam.messageStore, 'delete').mockImplementation(async () => {
      writes.push('messages.delete');
    });

    await sm.delete(deletedMeta.id);

    expect(readUsageRows).toHaveBeenCalledWith(
      deletedMeta.id,
      deletedMeta.modelId,
      deletedMeta.engine,
      deletedMeta.createdAt,
      deletedMeta.derivedKind,
    );
    expect(usageAppend).toHaveBeenCalledWith(
      deletedMeta.id,
      'acp',
      [{ ...deletedRows[0]!, customAcpEngineId: 'qoder-cli' }],
    );
    expect(removeTurns).toHaveBeenCalledWith(deletedMeta.id, [7]);
    expect(messageDelete).toHaveBeenCalledWith(deletedMeta.id);
    expect(writes).toEqual(['usage.append', 'checkpoint.removeTurns', 'messages.delete']);
  });
});
