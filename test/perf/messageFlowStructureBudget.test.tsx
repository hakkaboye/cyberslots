// @vitest-environment jsdom
/**
 * messageFlowStructureBudget — Phase 0 确定性结构计数与 N→2N 复杂度硬门禁（契约 785）。
 *
 * 严禁依赖共享 runner 的单帧墙钟 P95：全部断言绑定硬件无关的结构工作量计数、
 * DOM 挂载上限、IPC 请求数、引用稳定性与 10k vs 20k 的 N→2N 不变量，并自带可失败性反例。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyOpsTolerant } from '@shared/messageOps';
import * as planVisibilityShared from '@shared/planVisibility';
import {
  buildRenderItemsIncremental,
  createStreamItemsIncrementalCache,
} from '@shared/streamItemsIncremental';
import {
  collectTurnOutline,
  extractTurnPreviewSummary,
  findActiveTurnIndex,
  type MeasuredTurnOffset,
} from '@shared/turnOutline';
import type { SessionMeta, TurnUsageCost, TurnUsageCostRequest, UnifiedMessage } from '@shared/types';

vi.mock('../../src/renderer/src/log/logger', () => ({
  rlog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), flush: vi.fn() },
}));

const heavyRailHookSpies = vi.hoisted(() => ({
  changes: vi.fn(() => ({ visible: null, dismissKey: '' })),
  merge: vi.fn(() => null),
  cron: vi.fn(() => null),
  race: vi.fn(() => null),
  workflow: vi.fn(() => null),
  background: vi.fn(() => null),
  tower: vi.fn(() => null),
  swarm: vi.fn(() => null),
  sessionLink: vi.fn(() => false),
  ctxOverflow: vi.fn(() => null),
}));

vi.mock('../../src/renderer/src/components/useChangesRailState', () => ({
  useChangesRailState: heavyRailHookSpies.changes,
}));
vi.mock('../../src/renderer/src/components/WorktreeMergeBar', () => ({
  default: () => null,
  useWorktreeMergeBarState: heavyRailHookSpies.merge,
}));
vi.mock('../../src/renderer/src/components/CronRail', () => ({
  default: () => null,
  useCronRailState: heavyRailHookSpies.cron,
}));
vi.mock('../../src/renderer/src/components/race/RaceStatusPill', () => ({
  default: () => null,
  racesForComposer: () => [],
  useComposerRaceRail: heavyRailHookSpies.race,
}));
vi.mock('../../src/renderer/src/components/WorkflowRail', () => ({
  WorkflowRail: () => null,
  useWorkflowRailState: heavyRailHookSpies.workflow,
}));
vi.mock('../../src/renderer/src/components/BackgroundRail', () => ({
  BackgroundRail: () => null,
  useBackgroundRailData: heavyRailHookSpies.background,
}));
vi.mock('../../src/renderer/src/components/TowerRail', () => ({
  default: () => null,
  useTowerRailState: heavyRailHookSpies.tower,
}));
vi.mock('../../src/renderer/src/components/SwarmRail', () => ({
  default: () => null,
  SwarmBoardModalHost: () => null,
  useSwarmRailState: heavyRailHookSpies.swarm,
}));
vi.mock('../../src/renderer/src/components/sessionLink/SessionLinkLoopRail', () => ({
  SessionLinkLoopRail: () => null,
  useSessionLinkLoopRailVisible: heavyRailHookSpies.sessionLink,
}));
vi.mock('../../src/renderer/src/components/ContextOverflowRail', () => ({
  default: () => null,
  useContextOverflowRailState: heavyRailHookSpies.ctxOverflow,
}));

const streamBodyRenderSpy = vi.hoisted(() => vi.fn());
vi.mock('../../src/renderer/src/components/stream/StreamViewport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/renderer/src/components/stream/StreamViewport')>();
  return {
    ...actual,
    StreamViewport: (props: Parameters<typeof actual.StreamViewport>[0]) => {
      streamBodyRenderSpy(props.sessionId, props.messages.length);
      return actual.StreamViewport(props);
    },
  };
});

import { TopRails } from '../../src/renderer/src/components/Composer';
import TurnRail from '../../src/renderer/src/components/TurnRail';
import MessageList from '../../src/renderer/src/components/MessageList';
import {
  createEmptyMessageListDerivedCache,
  deriveMessageListClosedTurnState,
  diffTurnCostRequests,
} from '../../src/renderer/src/components/messageListDerivedCache';
import { PROGRESSIVE_INITIAL_TAIL } from '../../src/renderer/src/components/messageListMountWindow';
import { LiveSessionCard } from '../../src/renderer/src/components/mission/LiveSessionCard';
import { applyEnvelopeBatch, useChatStore } from '../../src/renderer/src/store/chatStore';
import { applyLocalUndoUi } from '../../src/renderer/src/store/chatStoreHelpers';
import { selectHasVisiblePlan, selectVisiblePlan } from '../../src/renderer/src/store/chatStorePlanVisibility';
import { cleanupSessionRuntime, historyTouchedAt } from '../../src/renderer/src/store/chatStoreRuntime';
import { buildStorePatchForRemovedSessions } from '../../src/renderer/src/store/sessionMemoryLifecycle';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<{ root: Root; host: HTMLElement }> = [];

function mountJsx(node: JSX.Element): { root: Root; host: HTMLElement } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(node);
  });
  const handle = { root, host };
  roots.push(handle);
  return handle;
}

function makeMeta(id: string, status: SessionMeta['status'] = 'idle'): SessionMeta {
  return {
    id,
    engine: 'omp',
    title: id,
    cwd: '/tmp/ws',
    chatMode: 'work',
    modelId: 'claude-sonnet-4-5',
    permissionMode: 'default',
    planMode: false,
    status,
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  };
}

/**
 * 构造贴近事故形态的多回合大历史夹具：
 *  - 含完整 WorkedFor 多工具链（含 OMP `patch` 大字段）
 *  - 含巨型 Markdown 回复（标题 + 代码块 + 列表）
 *  - 含 `turn_end` 计价用量与 `byModel` 分段
 */
function buildRealisticHistoryFixture(targetMessages: number, opts?: { includeGiantMarkdown?: boolean }): UnifiedMessage[] {
  const out: UnifiedMessage[] = [];
  const giantMd =
    opts?.includeGiantMarkdown === false
      ? 'Short answer.'
      : `# Architecture Summary\n\n${'```ts\nexport const row = "line-payload-0123456789";\n```\n'.repeat(160)}Final paragraph.`;
  let turnId = 1;
  let seq = 1;
  while (out.length < targetMessages) {
    const t = turnId++;
    out.push({
      id: `u-${t}`,
      kind: 'user',
      turnId: t,
      createdAt: seq * 1000,
      text: `Question for turn ${t}`,
    });
    seq += 1;
    out.push({
      id: `th-${t}`,
      kind: 'thinking',
      turnId: t,
      createdAt: seq * 1000,
      text: `Reasoning trace for turn ${t}`,
    });
    seq += 1;
    // 每轮 6 个工具卡（其中含 OMP patch），构成真实 WorkedFor 组。
    for (let k = 0; k < 6 && out.length < targetMessages - 2; k += 1) {
      out.push({
        id: `tc-${t}-${k}`,
        kind: 'tool_call',
        turnId: t,
        createdAt: seq * 1000,
        toolCallId: `call-${t}-${k}`,
        title: k === 0 ? 'src/app.ts' : `read file-${k}.ts`,
        toolKind: k === 0 ? 'edit' : 'read',
        status: 'completed',
        content:
          k === 0
            ? {
                patch: `--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,2 @@\n-old-${t}\n+new-${t}\n`,
                additions: 1,
                deletions: 1,
              }
            : { text: `content-${t}-${k}` },
      });
      seq += 1;
    }
    if (out.length >= targetMessages - 1) break;
    out.push({
      id: `txt-${t}`,
      kind: 'text',
      turnId: t,
      createdAt: seq * 1000,
      text: t === 1 ? giantMd : `## Turn ${t} Heading\n\nConcise response body for turn ${t}.`,
    });
    seq += 1;
    out.push({
      id: `te-${t}`,
      kind: 'turn_end',
      turnId: t,
      createdAt: seq * 1000,
      durationMs: 1200,
      modelId: 'claude-sonnet-4-5',
      usage: {
        inputTokens: 1000 + t,
        outputTokens: 200,
        cachedInputTokens: 500,
        apiCalls: 2,
        byModel: [{ model: 'claude-sonnet-4-5', inputTokens: 1000 + t, outputTokens: 200, cachedInputTokens: 500, calls: 2 }],
      },
    });
    seq += 1;
  }
  return out;
}

function assertWorkWithinBudget(label: string, actual: number, maxAllowed: number): void {
  if (actual > maxAllowed) {
    throw new Error(`Structure budget exceeded for ${label}: actual=${actual} > max=${maxAllowed}`);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;
  }
  if (typeof globalThis.IntersectionObserver === 'undefined') {
    globalThis.IntersectionObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    } as unknown as typeof IntersectionObserver;
  }
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    sessionMessagesGet: vi.fn(async () => []),
    sessionMarkRead: vi.fn(async () => undefined),
    sessionMarkPlanImplemented: vi.fn(async () => undefined),
    turnUsageCosts: vi.fn(async (_sid: string, reqs: TurnUsageCostRequest[]) =>
      reqs.map(
        (r): TurnUsageCost => ({
          messageId: r.messageId,
          costUsd: 0.01,
          costPartial: false,
        }),
      ),
    ),
  };
});

afterEach(() => {
  while (roots.length > 0) {
    const item = roots.pop()!;
    act(() => {
      item.root.unmount();
    });
    item.host.remove();
  }
  for (const id of Object.keys(useChatStore.getState().ui)) cleanupSessionRuntime(id);
  historyTouchedAt.clear();
  vi.restoreAllMocks();
});

describe('Phase 0 · 确定性结构计数与 N→2N 硬门禁', () => {
  it('TopRails(card-compact) 零调用 changes/merge/cron/race/workflow/background/tower/swarm/sessionLink/ctxOverflow 重 hooks', () => {
    const sid = 'compact-rail-s';
    useChatStore.setState({
      sessions: [makeMeta(sid, 'running')],
      ui: {
        [sid]: {
          hydrated: true,
          messages: [],
          models: { current: 'm', available: ['m'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      },
      queues: { [sid]: [] },
      goals: { [sid]: undefined },
      planVisibilityBySession: {},
    } as never);

    mountJsx(
      <TopRails
        sessionId={sid}
        filter="card-compact"
        onEditGoal={() => undefined}
        onEditItem={() => undefined}
        onViewSelection={() => undefined}
      />,
    );

    for (const [name, spy] of Object.entries(heavyRailHookSpies)) {
      expect(spy, `compact TopRails must not call ${name} hook`).not.toHaveBeenCalled();
    }

    // 正对照（反假绿）：filter="all" 必须真实绑定并触发全部 10 个重 rail hook
    mountJsx(
      <TopRails
        sessionId={sid}
        filter="all"
        onEditGoal={() => undefined}
        onEditItem={() => undefined}
        onViewSelection={() => undefined}
      />,
    );
    for (const [name, spy] of Object.entries(heavyRailHookSpies)) {
      expect(spy.mock.calls.length, `all TopRails positive control must invoke ${name} hook`).toBeGreaterThanOrEqual(1);
    }
  });

  it('PlanVisibilityProjection：10k vs 20k 无 plan 会话 100 帧 delta 零全扫、markPlanImplemented 引用稳定、undo 恢复旧 plan 且删会话即清', () => {
    const runDeltaCheck = (count: number): number => {
      const sid = `plan-proj-${count}`;
      const history = buildRealisticHistoryFixture(count, { includeGiantMarkdown: false });
      const activeTail: UnifiedMessage = {
        id: `live-tail-${count}`,
        kind: 'text',
        turnId: 999_999,
        createdAt: Date.now(),
        text: '',
        streaming: true,
      };
      const initialMsgs = [...history, activeTail];
      useChatStore.setState({
        sessions: [makeMeta(sid, 'running')],
        ui: {
          [sid]: {
            hydrated: true,
            messages: initialMsgs,
            models: { current: 'm', available: ['m'] },
            modes: { current: 'default', available: ['default'], planMode: false },
            commands: [],
          },
        },
        planDismissed: {},
        planVisibilityBySession: {},
      } as never);

      // 正对照（反假绿）：首读前挂 spy，验证冷基线确实走过 1 次全扫，随后清零再测 100 帧 delta 零全扫
      const scanSpy = vi.spyOn(planVisibilityShared, 'computePlanVisibilitySnapshot');
      expect(selectHasVisiblePlan(useChatStore.getState(), sid)).toBe(false);
      expect(scanSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
      scanSpy.mockClear();

      for (let f = 0; f < 100; f += 1) {
        applyEnvelopeBatch(useChatStore.setState, useChatStore.getState, [
          {
            sessionId: sid,
            ts: f,
            event: { type: 'text.delta', turnId: 999_999, text: 'x', messageId: activeTail.id },
            ops: [{ op: 'appendText', id: activeTail.id, text: 'x' }],
          },
        ]);
        expect(selectHasVisiblePlan(useChatStore.getState(), sid)).toBe(false);
      }
      const scans = scanSpy.mock.calls.length;
      scanSpy.mockRestore();
      return scans;
    };

    const scans10k = runDeltaCheck(10_000);
    const scans20k = runDeltaCheck(20_000);
    assertWorkWithinBudget('planVisibility scans @10k (100 deltas)', scans10k, 0);
    assertWorkWithinBudget('planVisibility scans @20k (100 deltas)', scans20k, 0);
    expect(scans20k).toBe(scans10k);

    // undo 恢复旧 plan A + markPlanImplemented 保持引用稳定 + I4 删除清理
    const sid = 'plan-undo-s';
    const planA: UnifiedMessage = {
      id: 'p-a',
      kind: 'plan',
      turnId: 1,
      createdAt: 10,
      entries: [{ content: 'Step A', status: 'in_progress' }],
    };
    const planDoc: UnifiedMessage = {
      id: 'doc-1',
      kind: 'text',
      turnId: 1,
      createdAt: 11,
      text: '# Plan Doc',
      planDoc: true,
    };
    const user2: UnifiedMessage = { id: 'u-2', kind: 'user', turnId: 2, createdAt: 20, text: 'turn 2' };
    const planB: UnifiedMessage = {
      id: 'p-b',
      kind: 'plan',
      turnId: 2,
      createdAt: 21,
      entries: [{ content: 'Step B', status: 'pending' }],
    };
    useChatStore.setState({
      sessions: [makeMeta(sid, 'running')],
      ui: {
        [sid]: {
          hydrated: true,
          messages: [{ id: 'u-1', kind: 'user', turnId: 1, createdAt: 1, text: 'turn 1' }, planA, planDoc],
          models: { current: 'm', available: ['m'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      },
      planDismissed: {},
      planVisibilityBySession: {},
    } as never);

    // 经事件追加 user2 + planB
    applyEnvelopeBatch(useChatStore.setState, useChatStore.getState, [
      {
        sessionId: sid,
        ts: 20,
        event: { type: 'plan.update', turnId: 2, entries: planB.entries },
        ops: [
          { op: 'put', id: user2.id, afterId: planDoc.id, msg: user2 },
          { op: 'put', id: planB.id, afterId: user2.id, msg: planB },
        ],
      },
    ]);
    const projBeforeMark = useChatStore.getState().planVisibilityBySession[sid];
    expect(projBeforeMark?.latestPlan?.id).toBe('p-b');
    expect(selectVisiblePlan(useChatStore.getState(), sid)?.id).toBe('p-b');

    // markPlanImplemented 只改 text.planImplemented：投影对象引用必须恒等
    useChatStore.getState().markPlanImplemented(sid, docIdOr('doc-1'));
    expect(useChatStore.getState().planVisibilityBySession[sid]).toBe(projBeforeMark);

    // undo 删掉 turn 2（含 plan B）→ 触发重扫并立即恢复 plan A
    const undoScanSpy = vi.spyOn(planVisibilityShared, 'computePlanVisibilitySnapshot');
    applyLocalUndoUi(useChatStore.setState, sid, user2.id);
    expect(undoScanSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    undoScanSpy.mockRestore();
    expect(useChatStore.getState().planVisibilityBySession[sid]?.latestPlan?.id).toBe('p-a');
    expect(selectVisiblePlan(useChatStore.getState(), sid)?.id).toBe('p-a');

    // 删会话清理（I4）
    const removedPatch = buildStorePatchForRemovedSessions(useChatStore.getState(), [sid], [], {
      clearDismissMaps: true,
    });
    expect(removedPatch.planVisibilityBySession?.[sid]).toBeUndefined();
  });

  it('TurnRail 三点刀：单次 querySelectorAll first-write-wins + 二分逐点对齐线性 + 非悬停零摘要正则', () => {
    // 1) 二分 vs 线性逐点对齐（含缺 offset、off === line 边界、首前、尾后）
    const turnsOffsets: Array<number | undefined> = Array.from({ length: 200 }, (_, i) =>
      i % 7 === 0 ? undefined : (i + 1) * 120,
    );
    const measured: MeasuredTurnOffset[] = [];
    for (let i = 0; i < turnsOffsets.length; i += 1) {
      const off = turnsOffsets[i];
      if (off != null) measured.push({ turnIndex: i, offset: off });
    }
    const linearTruth = (line: number): number => {
      let turnIdx = 0;
      for (let i = 0; i < turnsOffsets.length; i += 1) {
        const off = turnsOffsets[i];
        if (off == null) continue;
        if (off <= line) turnIdx = i;
        else break;
      }
      return turnIdx;
    };
    const probeLines = [0, 119, 120, 240, 241, 840, 841, 12_000, 24_000, 999_999];
    for (const line of probeLines) {
      expect(findActiveTurnIndex(measured, line), `line=${line}`).toBe(linearTruth(line));
    }

    // 2) 非悬停跳过摘要正则 + 悬停单轮提取与全量 collectTurnOutline 逐字一致
    const msgs = buildRealisticHistoryFixture(120, { includeGiantMarkdown: true });
    const structural = collectTurnOutline(msgs, { includeSummary: false });
    const full = collectTurnOutline(msgs);
    expect(structural.length).toBe(full.length);
    expect(structural.length).toBeGreaterThanOrEqual(10);
    for (let i = 0; i < structural.length; i += 1) {
      expect(structural[i]!.heading).toBeUndefined();
      expect(structural[i]!.snippet).toBeUndefined();
      const lazy = extractTurnPreviewSummary(msgs, structural, i);
      expect(lazy.heading).toBe(full[i]!.heading);
      expect(lazy.snippet).toBe(full[i]!.snippet);
    }

    // 3) measure 仅调用 1 次 querySelectorAll('[data-msg-id]')、0 次 querySelector，且对重复 data-msg-id 走 first-write-wins
    const scroller = document.createElement('div');
    const content = document.createElement('div');
    Object.defineProperty(scroller, 'clientHeight', { value: 0, configurable: true });
    scroller.scrollTop = 500;
    scroller.appendChild(content);
    document.body.appendChild(scroller);
    try {
      const turnMsgs: UnifiedMessage[] = [];
      for (let t = 1; t <= 12; t += 1) {
        turnMsgs.push({ id: `tr-u-${t}`, kind: 'user', turnId: t, createdAt: t, text: `Q ${t}` });
        const outer = document.createElement('div');
        outer.setAttribute('data-msg-id', `tr-u-${t}`);
        Object.defineProperty(outer, 'offsetTop', { value: t * 100, configurable: true });
        if (t === 5) {
          // 模拟 Worked 组与子节点共享 data-msg-id：后写 offset=9999 不得覆盖首次命中 500
          const inner = document.createElement('div');
          inner.setAttribute('data-msg-id', `tr-u-${t}`);
          Object.defineProperty(inner, 'offsetTop', { value: 9999, configurable: true });
          outer.appendChild(inner);
        }
        content.appendChild(outer);
      }
      const qsaSpy = vi.spyOn(scroller, 'querySelectorAll');
      const qsSpy = vi.spyOn(scroller, 'querySelector');
      const rafCallbacks: FrameRequestCallback[] = [];
      const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });
      const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

      const { host: railHost } = mountJsx(<TurnRail sessionId="tr-s" scrollRef={{ current: scroller }} messages={turnMsgs} />);
      act(() => {
        for (const cb of rafCallbacks.splice(0)) cb(16);
      });
      // 触发 scroll 事件验证 scrollTop=500 精确激活第 5 轮（index 4，offset 500），而非被 9999 覆盖后落到第 4 轮
      act(() => {
        scroller.dispatchEvent(new Event('scroll'));
        for (const cb of rafCallbacks.splice(0)) cb(32);
      });

      expect(qsSpy).toHaveBeenCalledTimes(0);
      expect(qsaSpy).toHaveBeenCalledTimes(1);
      const tickBars = railHost.querySelectorAll('[data-turn-rail] button > span');
      expect(tickBars).toHaveLength(12);
      expect((tickBars[4] as HTMLElement).style.width).toBe('14px');
      expect((tickBars[3] as HTMLElement).style.width).toBe('12px');
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    } finally {
      scroller.remove();
    }
  });

  it('MessageList：10k vs 20k 闭合派生零重算、首屏渐进挂载有界、turnCosts 增量请求 + cnyRate 代次刷新', async () => {
    // 1) N vs 2N 闭合回合派生：100 次尾更新零全扫
    const runClosedDerivedCheck = (count: number): number => {
      const base = buildRealisticHistoryFixture(count, { includeGiantMarkdown: false });
      const tail: UnifiedMessage = { id: `tail-${count}`, kind: 'text', turnId: 999_999, createdAt: 9_999_999, text: '' };
      let msgs = [...base, tail];
      let cache = deriveMessageListClosedTurnState(msgs, true, createEmptyMessageListDerivedCache());
      const refConclusions = cache.turnConclusions;
      const refMetrics = cache.turnMetrics;
      const refCosts = cache.turnCostState;
      let recomputes = 0;
      for (let f = 0; f < 100; f += 1) {
        const nextTail = { ...tail, text: tail.text + 'a' };
        msgs = [...msgs.slice(0, -1), nextTail];
        cache = deriveMessageListClosedTurnState(msgs, true, cache);
        if (cache.turnConclusions !== refConclusions || cache.turnMetrics !== refMetrics || cache.turnCostState !== refCosts) {
          recomputes += 1;
        }
      }
      return recomputes;
    };
    expect(runClosedDerivedCheck(10_000)).toBe(0);
    expect(runClosedDerivedCheck(20_000)).toBe(0);

    // 2) diffTurnCostRequests 增量纯函数校验
    const reqs10: TurnUsageCostRequest[] = Array.from({ length: 10 }, (_, i) => ({
      messageId: `te-${i + 1}`,
      createdAt: (i + 1) * 1000,
      modelId: 'claude-sonnet-4-5',
      usage: { inputTokens: 100 + i, outputTokens: 20, cachedInputTokens: 0, apiCalls: 1 },
    }));
    const sigMap = new Map<string, string>();
    const firstDiff = diffTurnCostRequests(reqs10, sigMap);
    expect(firstDiff.pending).toHaveLength(10);
    for (const [id, sig] of firstDiff.pendingSigs) sigMap.set(id, sig);

    const req11: TurnUsageCostRequest = {
      messageId: 'te-11',
      createdAt: 11_000,
      modelId: 'claude-sonnet-4-5',
      usage: { inputTokens: 111, outputTokens: 20, cachedInputTokens: 0, apiCalls: 1 },
    };
    const secondDiff = diffTurnCostRequests([...reqs10, req11], sigMap);
    expect(secondDiff.pending.map((r) => r.messageId)).toEqual(['te-11']);
    expect(secondDiff.removedIds).toEqual([]);

    // 3) MessageList 真实挂载：初始 DOM 项数有界（非全挂）+ 新增 1 条 turn_end 仅发 1 条 IPC + cnyRate 变更触发整批刷新
    const sid = 'ml-budget-s';
    const turnUsageCostsSpy = vi.fn(async (_s: string, reqs: TurnUsageCostRequest[]) =>
      reqs.map((r): TurnUsageCost => ({ messageId: r.messageId, costUsd: 0.02, costPartial: false })),
    );
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots.turnUsageCosts = turnUsageCostsSpy;

    const initialMsgs = buildRealisticHistoryFixture(400, { includeGiantMarkdown: false });
    useChatStore.setState({
      sessions: [makeMeta(sid, 'idle')],
      settings: { language: 'zh', cnyRate: 7.2 } as never,
      ui: {
        [sid]: {
          hydrated: true,
          messages: initialMsgs,
          models: { current: 'claude-sonnet-4-5', available: ['claude-sonnet-4-5'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      },
      goals: {},
      turnRetry: {},
      sending: {},
      dispatching: {},
      undoing: {},
      foldProfileOverride: {},
      searchHighlight: null,
    } as never);

    const { root, host } = mountJsx(
      <MessageList
        sessionId={sid}
        messages={initialMsgs}
        hydrated={true}
        progressiveMount={true}
        fetchTurnCosts={true}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const mountedDirectMsgNodes = host.querySelectorAll('[data-msg-id]').length;
    assertWorkWithinBudget('initial progressive mount nodes', mountedDirectMsgNodes, PROGRESSIVE_INITIAL_TAIL + 24);
    expect(turnUsageCostsSpy).toHaveBeenCalledTimes(1);
    const initialReqCount = turnUsageCostsSpy.mock.calls[0]![1].length;
    expect(initialReqCount).toBeGreaterThan(20);

    // 新增 1 轮闭合 turn_end → 增量 IPC 只传 1 条！
    const nextTurnMsg: UnifiedMessage[] = [
      ...initialMsgs,
      { id: 'u-extra', kind: 'user', turnId: 9001, createdAt: 9_000_000, text: 'extra' },
      { id: 'txt-extra', kind: 'text', turnId: 9001, createdAt: 9_000_001, text: 'ok' },
      {
        id: 'te-extra',
        kind: 'turn_end',
        turnId: 9001,
        createdAt: 9_000_002,
        durationMs: 100,
        modelId: 'claude-sonnet-4-5',
        usage: { inputTokens: 50, outputTokens: 10, cachedInputTokens: 0, apiCalls: 1 },
      },
    ];
    act(() => {
      root.render(
        <MessageList
          sessionId={sid}
          messages={nextTurnMsg}
          hydrated={true}
          progressiveMount={true}
          fetchTurnCosts={true}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(turnUsageCostsSpy).toHaveBeenCalledTimes(2);
    expect(turnUsageCostsSpy.mock.calls[1]![1].map((r) => r.messageId)).toEqual(['te-extra']);

    // cnyRate 变更 → 整批重算
    act(() => {
      useChatStore.setState({ settings: { language: 'zh', cnyRate: 7.5 } as never });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(turnUsageCostsSpy).toHaveBeenCalledTimes(3);
    expect(turnUsageCostsSpy.mock.calls[2]![1].length).toBe(initialReqCount + 1);
  });

  it('Quick Zoom 打开期间冻结底层 LiveSessionCard 流区：50 帧 delta 下零重渲染，关闭立即恢复最新尾', () => {
    const sid = 'zoom-freeze-s';
    const meta = makeMeta(sid, 'running');
    const tail: UnifiedMessage = { id: 'z-txt-1', kind: 'text', turnId: 1, createdAt: 2, text: 'hello' };
    useChatStore.setState({
      sessions: [meta],
      settings: { language: 'zh', workspaces: [] } as never,
      ui: {
        [sid]: {
          hydrated: true,
          messages: [{ id: 'z-u-1', kind: 'user', turnId: 1, createdAt: 1, text: 'hi' }, tail],
          models: { current: 'm', available: ['m'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      },
      pendingMessages: {},
      goals: {},
      queues: {},
      cancelling: {},
      sending: {},
      dispatching: {},
      drafts: {},
      draftAttachments: {},
      composerDrafts: {},
      draftXAgent: {},
      selections: {},
      planVisibilityBySession: {},
    } as never);

    const commonProps = {
      meta,
      column: 'running' as const,
      selected: false,
      composerActive: false,
      onActivateComposer: () => undefined,
      onCollapseComposer: () => undefined,
      onOpenQuickZoom: () => undefined,
      onNavigateToSession: () => undefined,
    };

    const { root } = mountJsx(<LiveSessionCard {...commonProps} quickZoomActive={false} />);
    // 打开 Quick Zoom：允许进入冻结边界渲染 1 次（切换 suppressPermissionSheet）
    act(() => {
      root.render(<LiveSessionCard {...commonProps} quickZoomActive={true} />);
    });
    streamBodyRenderSpy.mockClear();

    // 50 帧流式 delta + meta.updatedAt 推进：底层卡片流区必须 0 次重渲染
    for (let f = 0; f < 50; f += 1) {
      act(() => {
        applyEnvelopeBatch(useChatStore.setState, useChatStore.getState, [
          {
            sessionId: sid,
            ts: 100 + f,
            event: { type: 'text.delta', turnId: 1, text: '!', messageId: tail.id },
            ops: [{ op: 'appendText', id: tail.id, text: '!' }],
          },
        ]);
        root.render(
          <LiveSessionCard
            {...commonProps}
            meta={{ ...meta, updatedAt: 100 + f }}
            quickZoomActive={true}
          />,
        );
      });
    }
    expect(streamBodyRenderSpy).toHaveBeenCalledTimes(0);

    // 关闭 Quick Zoom：立即恢复实时流
    act(() => {
      root.render(<LiveSessionCard {...commonProps} quickZoomActive={false} />);
    });
    expect(streamBodyRenderSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    const liveMsgs = useChatStore.getState().ui[sid]!.messages;
    expect(liveMsgs[1]!.kind === 'text' ? liveMsgs[1]!.text : '').toBe(`hello${'!'.repeat(50)}`);
  });

  it('Phase 1A：10k vs 20k 增量构树恒只处理末段切片（O(tailSegment) 与 N 无关），ensureMounted(targetId) 走有界锚点窗口绝不退化全挂', () => {
    const measureIncrementalSlice = (count: number): number => {
      const base = buildRealisticHistoryFixture(count, { includeGiantMarkdown: false });
      const liveUser: UnifiedMessage = { id: `u-tail-${count}`, kind: 'user', turnId: 999_999, createdAt: 9_000_000, text: 'tail q' };
      const liveText: UnifiedMessage = { id: `txt-tail-${count}`, kind: 'text', turnId: 999_999, createdAt: 9_000_001, text: '', streaming: true };
      let msgs = [...base, liveUser, liveText];
      let res = buildRenderItemsIncremental(msgs, { turnActive: true }, createStreamItemsIncrementalCache<UnifiedMessage>());
      let maxSlice = 0;
      for (let f = 0; f < 100; f += 1) {
        msgs = applyOpsTolerant(msgs, [{ op: 'appendText', id: liveText.id, text: 'x' }]);
        res = buildRenderItemsIncremental(msgs, { turnActive: true }, res.nextCache);
        expect(res.nextCache.lastBuildMode).toBe('suffix');
        if (res.nextCache.lastBuiltSliceLength > maxSlice) maxSlice = res.nextCache.lastBuiltSliceLength;
      }
      return maxSlice;
    };
    const slice10k = measureIncrementalSlice(10_000);
    const slice20k = measureIncrementalSlice(20_000);
    assertWorkWithinBudget('buildRenderItemsIncremental slice @10k', slice10k, 4);
    assertWorkWithinBudget('buildRenderItemsIncremental slice @20k', slice20k, 4);
    expect(slice20k).toBe(slice10k);

    // ensureMounted(targetMessageId) 跳转到早期轮次仍严格保持有界锚点窗，绝不退化为全挂
    const sid = 'ml-anchor-jump-s';
    const bigMsgs = buildRealisticHistoryFixture(600, { includeGiantMarkdown: false });
    const earlyTargetId = bigMsgs[0]!.id;
    useChatStore.setState({
      sessions: [makeMeta(sid, 'idle')],
      settings: { language: 'zh', cnyRate: 7.2 } as never,
      ui: {
        [sid]: {
          hydrated: true,
          messages: bigMsgs,
          models: { current: 'claude-sonnet-4-5', available: ['claude-sonnet-4-5'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      },
      goals: {},
      turnRetry: {},
      sending: {},
      dispatching: {},
      undoing: {},
      foldProfileOverride: {},
      searchHighlight: null,
    } as never);
    const ensureRef: { current: ((targetMessageId?: string) => void) | null } = { current: null };
    const { host } = mountJsx(
      <MessageList
        sessionId={sid}
        messages={bigMsgs}
        progressiveMount={true}
        fetchTurnCosts={false}
        ensureMountedRef={ensureRef}
      />,
    );
    expect(ensureRef.current).toBeTypeOf('function');
    act(() => {
      ensureRef.current?.(earlyTargetId);
    });
    expect(host.querySelector(`[data-msg-id="${earlyTargetId}"]`)).not.toBeNull();
    const mountedAfterJump = host.querySelectorAll('[data-msg-id]').length;
    assertWorkWithinBudget('ensureMounted(targetId) bounded DOM nodes', mountedAfterJump, PROGRESSIVE_INITIAL_TAIL + 24);
  });

  it('反例自检（契约 203）：真实探针在头部退化全量重建时必然越界判红', () => {
    const base = buildRealisticHistoryFixture(200, { includeGiantMarkdown: false });
    const init = buildRenderItemsIncremental(base, { turnActive: false }, createStreamItemsIncrementalCache<UnifiedMessage>());
    // 故意替换头部首条消息，强制退化为 full rebuild
    const mutatedHead: UnifiedMessage[] = [
      { ...base[0]!, id: 'u-head-replaced' } as UnifiedMessage,
      ...base.slice(1),
    ];
    const regressed = buildRenderItemsIncremental(mutatedHead, { turnActive: false }, init.nextCache);
    expect(regressed.nextCache.lastBuildMode).toBe('full');
    expect(() =>
      assertWorkWithinBudget('real-probe-head-regression', regressed.nextCache.lastBuiltSliceLength, 4),
    ).toThrow(/Structure budget exceeded/);
  });
});

function docIdOr(id: string): string {
  return id;
}
