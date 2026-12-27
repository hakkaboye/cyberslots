/**
 * @vitest-environment jsdom
 *
 * mobile remoteStore `session.taskProgress` 叠加层与单调合并回归：
 *  1) 增量合并按 seq 递增拼接（26 -> 27 -> 30），并能就地升级同 seq 状态（streaming -> settled）；
 *  2) 并发 getMessagesTail 返回更晚终态消息时，迟到或旧流式 overlay 绝不回退已完成步骤；
 *  3) runEpoch 递增与 transcriptReset 正确清空旧代叠加；
 *  4) `session.invalidate { reason: 'undo' }` 只清除对应会话叠加；超过上限时优先淘汰终态最旧条目。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { useRemoteStore } from './remoteStore';
import {
  applyTaskProgressEvent,
  applyToolActivityEvent,
  clearToolActivityLocalAt,
  collectOverlayActiveMessageIds,
  getToolActivityLocalAt,
  isBaseTranscriptAhead,
  pruneTaskProgressBefore,
  reconcileTaskProgressWithMessages,
  reconcileToolActivitiesSnapshot,
  resolveEffectiveTaskState,
  resolveEffectiveWorkflowState,
  taskProgressKey,
} from './taskProgressOverlay';
import { resetObservedProducerEpoch, resolveRefreshAllPatch } from './remoteStoreEvents';
import { remoteSyncGate } from './syncRequestGate';
import type { RemoteMessage, RemoteTaskCardView, RemoteWorkflowRunView } from '../rpc/protocol';

const handle = (method: string, params: Record<string, unknown>): void =>
  useRemoteStore.getState().handleEvent(method, params);

describe('remoteStore taskProgress 叠加层', () => {
  beforeEach(() => {
    clearToolActivityLocalAt();
    useRemoteStore.setState({
      sessions: [],
      taskProgressByKey: {},
      messagesInvalidated: {},
      toolActivity: {},
    });
  });

  it('增量合并按 seq 拼接，不整包丢弃也不让旧 streaming 覆盖已完成条目', () => {
    const step26Streaming = {
      seq: 26,
      kind: 'tool_call' as const,
      text: 'Grep',
      toolName: 'Grep',
      toolCallId: 'c26',
      streaming: true,
      ts: 26,
    };
    handle('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm1',
      status: 'in_progress',
      line: 'Running grep',
      transcript: [step26Streaming],
    });
    handle('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm1',
      status: 'in_progress',
      transcript: [
        { ...step26Streaming, streaming: undefined, ok: true, output: 'match-found' },
        { seq: 27, kind: 'tool_call', text: 'Read', toolName: 'Read', toolCallId: 'c27', ts: 27 },
      ],
    });

    const overlay = useRemoteStore.getState().taskProgressByKey[taskProgressKey('s1', 'm1')];
    expect(overlay?.transcript?.map((e) => e.seq)).toEqual([26, 27]);
    expect(overlay?.transcript?.[0]?.streaming).toBeUndefined();
    expect(overlay?.transcript?.[0]?.output).toBe('match-found');

    // 当 getMessagesTail 基线已有更晚的 settled 第 27 条，而旧 overlay 第 27 条仍为 streaming，绝不回退
    const baseTask: RemoteTaskCardView = {
      progress: {
        line: 'Step 28',
        transcript: [
          { seq: 25, kind: 'tool_call', text: 'List', toolCallId: 'c25', ok: true, ts: 25 },
          { seq: 26, kind: 'tool_call', text: 'Grep', toolCallId: 'c26', ok: true, output: 'match-found', ts: 26 },
          { seq: 27, kind: 'tool_call', text: 'Read', toolCallId: 'c27', ok: true, output: 'file-contents', ts: 27 },
        ],
      },
    };
    const eff = resolveEffectiveTaskState({
      msgStatus: 'in_progress',
      taskView: baseTask,
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm1',
        status: 'in_progress',
        updatedAt: 1,
        transcript: [
          { seq: 27, kind: 'tool_call', text: 'Read', toolCallId: 'c27', streaming: true, ts: 27 },
          { seq: 28, kind: 'tool_call', text: 'Edit', toolCallId: 'c28', streaming: true, ts: 28 },
        ],
      },
    });
    expect(eff.transcript.map((e) => e.seq)).toEqual([25, 26, 27, 28]);
    // 第 27 条保持 base 的已完成态，不会被旧 streaming overlay 退回
    expect(eff.transcript[2]?.streaming).toBeUndefined();
    expect(eff.transcript[2]?.output).toBe('file-contents');
  });

  it('runEpoch 升级忽略陈旧 overlay，保留 transcriptDeferred 触发按需取回信号', () => {
    const deferredTask: RemoteTaskCardView = {
      transcriptDeferred: true,
      subagent: { runEpoch: 2, transcriptIds: ['sub-1'] },
    };
    const eff = resolveEffectiveTaskState({
      msgStatus: 'completed',
      taskView: deferredTask,
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm1',
        status: 'in_progress',
        runEpoch: 1,
        updatedAt: 1,
        transcript: [{ seq: 1, kind: 'tool_call', text: 'Old run', ts: 1 }],
      },
    });
    expect(eff.status).toBe('completed');
    expect(eff.transcript).toEqual([]);
    expect(eff.rawTranscriptLen).toBe(0);

    // 同代 deferred 卡尚未加载 body 时，rawTranscriptLen 必须仍为 0（不拦 ensureBody）
    const sameEpochDeferred = resolveEffectiveTaskState({
      msgStatus: 'completed',
      taskView: { transcriptDeferred: true, subagent: { runEpoch: 2, transcriptIds: ['sub-1'] } },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm1',
        status: 'completed',
        runEpoch: 2,
        updatedAt: 2,
        transcript: [{ seq: 27, kind: 'tool_call', text: 'Late delta', ts: 27 }],
      },
    });
    expect(sameEpochDeferred.rawTranscriptLen).toBe(0);
  });

  it('undo invalidate 只清当前会话 overlay，LRU 上限优先淘汰终态旧条目', () => {
    handle('session.taskProgress', { sessionId: 's1', messageId: 'm1', status: 'in_progress', line: 'A' });
    handle('session.taskProgress', { sessionId: 's2', messageId: 'm2', status: 'in_progress', line: 'B' });

    handle('session.invalidate', { sessionId: 's1', reason: 'undo' });
    expect(useRemoteStore.getState().taskProgressByKey[taskProgressKey('s1', 'm1')]).toBeUndefined();
    expect(useRemoteStore.getState().taskProgressByKey[taskProgressKey('s2', 'm2')]).toBeDefined();

    // 超过 120 条上限时，活跃条目留存、最旧终态条目被淘汰
    let map = {};
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'active-old', status: 'in_progress', line: 'live' }, 1);
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'settled-oldest', status: 'completed', line: 'done' }, 2);
    for (let i = 0; i < 119; i++) {
      map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: `m-${i}`, status: 'completed' }, 10 + i);
    }
    expect(Object.keys(map)).toHaveLength(120);
    expect((map as Record<string, unknown>)[taskProgressKey('s1', 'active-old')]).toBeDefined();
    expect((map as Record<string, unknown>)[taskProgressKey('s1', 'settled-oldest')]).toBeUndefined();
  });

  it('resolveEffectiveWorkflowState 单调推进，终态不被活跃旧快照回退', () => {
    const baseWf: RemoteWorkflowRunView = {
      name: 'wf',
      status: 'in_progress',
      phases: [{ title: 'P1', agents: [{ id: 'a1', label: 'A1', state: 'running', toolCalls: 26 }] }],
      agentsTotal: 1,
      agentsDone: 0,
    };
    const newerWf: RemoteWorkflowRunView = {
      name: 'wf',
      status: 'in_progress',
      phases: [{ title: 'P1', agents: [{ id: 'a1', label: 'A1', state: 'running', toolCalls: 29 }] }],
      agentsTotal: 1,
      agentsDone: 0,
    };
    const eff1 = resolveEffectiveWorkflowState({
      msgStatus: 'in_progress',
      workflow: baseWf,
      overlay: { sessionId: 's1', messageId: 'wf1', status: 'in_progress', workflow: newerWf, updatedAt: 5 },
    });
    expect(eff1.workflow?.phases[0]?.agents[0]?.toolCalls).toBe(29);

    // 基线已终态时，活跃态旧 overlay 不得把卡回退为运行态
    const settledBase: RemoteWorkflowRunView = {
      name: 'wf',
      status: 'completed',
      phases: [{ title: 'P1', agents: [{ id: 'a1', label: 'A1', state: 'done', toolCalls: 30 }] }],
      agentsTotal: 1,
      agentsDone: 1,
    };
    const eff2 = resolveEffectiveWorkflowState({
      msgStatus: 'completed',
      workflow: settledBase,
      overlay: { sessionId: 's1', messageId: 'wf1', status: 'in_progress', workflow: baseWf, updatedAt: 6 },
    });
    expect(eff2.active).toBe(false);
    expect(eff2.workflow?.phases[0]?.agents[0]?.toolCalls).toBe(30);
  });

  it('原卡多波次续跑：overlay wave 领先于消息快照时保持 in_progress、保留 Wave 1 转录并屏蔽旧结果', () => {
    useRemoteStore.setState({ taskProgressByKey: {} });
    const handle = useRemoteStore.getState().handleEvent;

    handle('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm-wave',
      status: 'completed',
      line: 'wave1 done',
      transcript: [{ seq: 1, kind: 'text', text: 'Wave 1 完整报告', ts: 1 }],
    });
    // Wave 2 启动：msg 尚未刷新仍为 completed + wave 1
    handle('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm-wave',
      status: 'in_progress',
      wave: 2,
      transcript: [{ seq: 2, kind: 'user', text: 'Wave 2 继续核验', ts: 2 }],
    });
    // 迟到的 Wave 1 乱序推送不得把 wave=2 覆写或清空
    handle('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm-wave',
      status: 'completed',
      wave: 1,
      line: 'stale wave 1',
    });

    const overlay = useRemoteStore.getState().taskProgressByKey[taskProgressKey('s1', 'm-wave')];
    expect(overlay?.wave).toBe(2);
    expect(overlay?.status).toBe('in_progress');
    expect(overlay?.transcript?.map((e) => e.seq)).toEqual([1, 2]);

    const eff = resolveEffectiveTaskState({
      msgStatus: 'completed',
      taskView: {
        subagent: { transcriptIds: ['c1'] },
        progress: {
          line: 'stale wave 1 line on taskView',
          activity: { idleMs: 1200 },
          transcript: [{ seq: 1, kind: 'text', text: 'Wave 1 完整报告', ts: 1 }],
        },
      },
      bodyProgress: undefined,
      overlay,
    });
    expect(eff.active).toBe(true);
    expect(eff.status).toBe('in_progress');
    expect(eff.wave).toBe(2);
    expect(eff.overlayAhead).toBe(true);
    expect(eff.progressLine).toBeUndefined();
    expect(eff.activity).toBeUndefined();
    expect(eff.transcript.map((e) => e.kind)).toEqual(['text', 'user']);

    // 乱序迟到的旧 runEpoch 不得清空新 runEpoch 的转录与波次状态
    handle('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm-epoch',
      status: 'in_progress',
      runEpoch: 2,
      wave: 2,
      transcript: [{ seq: 10, kind: 'text', text: 'Epoch 2 Live', ts: 10 }],
    });
    handle('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm-epoch',
      status: 'completed',
      runEpoch: 1,
      wave: 1,
      transcript: [{ seq: 1, kind: 'text', text: 'Stale Epoch 1', ts: 1 }],
    });
    const epochOverlay = useRemoteStore.getState().taskProgressByKey[taskProgressKey('s1', 'm-epoch')];
    expect(epochOverlay?.runEpoch).toBe(2);
    expect(epochOverlay?.wave).toBe(2);
    expect(epochOverlay?.status).toBe('in_progress');
    expect(epochOverlay?.transcript?.map((e) => e.text)).toEqual(['Epoch 2 Live']);
  });

  it('同 seq 合并保护结构化编辑字段：旧 overlay 不抹除 base 的 diff/locations，新 overlay 可补齐 diff', () => {
    const staleOverlayDropped = resolveEffectiveTaskState({
      msgStatus: 'in_progress',
      taskView: {
        progress: {
          transcript: [
            {
              seq: 10,
              kind: 'tool_call',
              toolCallId: 'e1',
              toolName: 'edit_file',
              toolKind: 'edit',
              text: 'Edit src/a.ts',
              locations: ['src/a.ts'],
              diff: { path: 'src/a.ts', oldText: 'old\n', newText: 'new\n' },
              additions: 1,
              deletions: 1,
              ts: 10,
            },
          ],
        },
      },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-edit',
        status: 'in_progress',
        updatedAt: 1,
        transcript: [
          {
            seq: 10,
            kind: 'tool_call',
            toolCallId: 'e1',
            toolName: 'edit_file',
            toolKind: 'edit',
            text: 'Edit src/a.ts (same-length extra)',
            ts: 10,
          },
        ],
      },
    });
    expect(staleOverlayDropped.transcript[0]?.diff).toEqual({
      path: 'src/a.ts',
      oldText: 'old\n',
      newText: 'new\n',
    });
    expect(staleOverlayDropped.transcript[0]?.locations).toEqual(['src/a.ts']);

    const newerOverlayUpgraded = resolveEffectiveTaskState({
      msgStatus: 'in_progress',
      taskView: {
        progress: {
          transcript: [
            {
              seq: 10,
              kind: 'tool_call',
              toolCallId: 'e1',
              toolName: 'edit_file',
              toolKind: 'edit',
              text: 'Edit src/a.ts',
              ts: 10,
            },
          ],
        },
      },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-edit',
        status: 'in_progress',
        updatedAt: 2,
        transcript: [
          {
            seq: 10,
            kind: 'tool_call',
            toolCallId: 'e1',
            toolName: 'edit_file',
            toolKind: 'edit',
            text: 'Edit src/a.ts',
            locations: ['src/a.ts'],
            diff: { path: 'src/a.ts', oldText: 'a', newText: 'b' },
            additions: 1,
            deletions: 1,
            ts: 10,
          },
        ],
      },
    });
    expect(newerOverlayUpgraded.transcript[0]?.diff).toEqual({
      path: 'src/a.ts',
      oldText: 'a',
      newText: 'b',
    });
  });

  it('终态 taskProgress 在 refetch 到达前立即补齐 durationMs / stats / 权威模型与 name，且旧 overlay 不降级已终态消息', () => {
    useRemoteStore.setState({ taskProgressByKey: {} });
    const handle = useRemoteStore.getState().handleEvent;

    handle('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm-term',
      status: 'completed',
      durationMs: 438_000,
      bgFallbackSettled: false,
      subagent: {
        name: 'OS Auditor',
        model: 'deepseek-flash',
        modelSource: 'engine',
        stats: { totalTokens: 13_420_000, totalDurationMs: 438_000, totalToolUseCount: 80 },
      },
    });
    const overlay = useRemoteStore.getState().taskProgressByKey[taskProgressKey('s1', 'm-term')];

    // 消息快照仍滞留在 in_progress + inherited 模型时，overlay 终态与 stats 必须立即生效
    const effDuringWindow = resolveEffectiveTaskState({
      msgStatus: 'in_progress',
      msgDurationMs: undefined,
      msgBgFallbackSettled: true,
      taskView: {
        bgFallbackSettled: true,
        subagent: { name: 'OS Auditor', model: 'deepseek-flash', modelSource: 'inherited', ids: ['sub-1'] },
      },
      bodyProgress: undefined,
      overlay,
    });
    expect(effDuringWindow.status).toBe('completed');
    expect(effDuringWindow.active).toBe(false);
    expect(effDuringWindow.bgFallbackSettled).toBe(false);
    expect(effDuringWindow.durationMs).toBe(438_000);
    expect(effDuringWindow.subagent?.modelSource).toBe('engine');
    expect(effDuringWindow.subagent?.stats).toEqual({
      totalTokens: 13_420_000,
      totalDurationMs: 438_000,
      totalToolUseCount: 80,
    });

    // 若消息已由 refetch 推进到 completed + engine 模型，旧的 in_progress overlay 绝不回退或降级它
    const effMsgAhead = resolveEffectiveTaskState({
      msgStatus: 'completed',
      msgDurationMs: 12_000,
      taskView: {
        subagent: {
          name: 'OS Auditor',
          model: 'deepseek-flash',
          modelSource: 'engine',
          stats: { totalTokens: 500 },
        },
      },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-term',
        status: 'in_progress',
        subagent: { model: 'deepseek-flash', modelSource: 'inherited' },
        updatedAt: 1,
      },
    });
    expect(effMsgAhead.status).toBe('completed');
    expect(effMsgAhead.durationMs).toBe(12_000);
    expect(effMsgAhead.subagent?.modelSource).toBe('engine');
    expect(effMsgAhead.subagent?.stats).toEqual({ totalTokens: 500 });

    // wave 2 领先：先清空 wave 1 的旧 stats/durationMs，并在 wave 2 终态时采纳 wave 2 新值
    const wave2Running = resolveEffectiveTaskState({
      msgStatus: 'completed',
      msgDurationMs: 9_000,
      taskView: {
        subagent: { name: 'OS Auditor', model: 'm1', stats: { totalTokens: 100 } },
      },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-wave2',
        status: 'in_progress',
        wave: 2,
        updatedAt: 2,
      },
    });
    expect(wave2Running.durationMs).toBeUndefined();
    expect(wave2Running.subagent?.stats).toBeUndefined();

    const wave2Done = resolveEffectiveTaskState({
      msgStatus: 'completed',
      msgDurationMs: 9_000,
      taskView: {
        subagent: { name: 'OS Auditor', model: 'm1', stats: { totalTokens: 100 } },
      },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-wave2',
        status: 'completed',
        wave: 2,
        durationMs: 15_000,
        subagent: { stats: { totalTokens: 350 } },
        updatedAt: 3,
      },
    });
    expect(wave2Done.durationMs).toBe(15_000);
    expect(wave2Done.subagent?.stats).toEqual({ totalTokens: 350 });
  });

  it('reconcileToolActivitiesSnapshot 保留已收口的 acting=false 驻留记录，仅清理悬挂的 acting=true', () => {
    let map = applyToolActivityEvent({}, { sessionId: 's1', kind: 'computer', acting: true, running: 1, summary: '截取主屏', at: 10 }, 1000);
    map = applyToolActivityEvent(map, { sessionId: 's1', kind: 'computer', acting: false, running: 0, at: 12 }, 1050);
    expect(getToolActivityLocalAt('s1')).toBe(1050);

    // 30s 驻留期内 screencast.activity 返回空列表：已收口的 computer 必须保留，摘要与 localAt 不丢
    const afterReconcile = reconcileToolActivitiesSnapshot(map, 's1', []);
    expect(afterReconcile).toBe(map);
    expect(afterReconcile.s1?.computer).toMatchObject({ acting: false, running: 0, summary: '截取主屏' });
    expect(getToolActivityLocalAt('s1')).toBe(1050);

    // 若同时存在悬挂的 acting=true（断线漏掉结束边沿）：只清悬挂的 browser，仍保住已收口的 computer
    const mixed = applyToolActivityEvent(afterReconcile, { sessionId: 's1', kind: 'browser', acting: true, running: 1, at: 20 }, 2000);
    const cleaned = reconcileToolActivitiesSnapshot(mixed, 's1', []);
    expect(cleaned.s1?.browser).toBeUndefined();
    expect(cleaned.s1?.computer).toMatchObject({ acting: false, summary: '截取主屏' });

    // 仅剩悬挂的 acting=true 且快照为空时整条清理并清 localAt
    const onlyStale = applyToolActivityEvent({}, { sessionId: 's2', kind: 'computer', acting: true, running: 1, at: 30 }, 3000);
    const wiped = reconcileToolActivitiesSnapshot(onlyStale, 's2', []);
    expect(wiped.s2).toBeUndefined();
    expect(getToolActivityLocalAt('s2')).toBeUndefined();
  });

  it('acting=true 新轮次未带 summary 时清除上一轮 XAgent 驻留的陈旧摘要（M1 回归，经由 useRemoteStore.handleEvent 真链路）', () => {
    // 1. XAgent 子会话执行工具
    handle('session.toolActivity', {
      sessionId: 'p1',
      kind: 'computer',
      acting: true,
      running: 1,
      summary: '[Pi · Publisher] 点击 发布',
      at: 10,
    });
    expect(useRemoteStore.getState().toolActivity.p1?.computer?.summary).toBe('[Pi · Publisher] 点击 发布');

    // 2. 子会话结束（收口事件省略 summary，手机端保留上轮摘要供 30s 驻留展示）
    handle('session.toolActivity', { sessionId: 'p1', kind: 'computer', acting: false, running: 0, at: 20 });
    expect(useRemoteStore.getState().toolActivity.p1?.computer?.acting).toBe(false);
    expect(useRemoteStore.getState().toolActivity.p1?.computer?.summary).toBe('[Pi · Publisher] 点击 发布');

    // 3. 紧接着宿主机/触控接管开始新一轮无摘要 acting=true（如 remoteInput）：绝不能继承旧 [Pi · Publisher] 摘要
    handle('session.toolActivity', { sessionId: 'p1', kind: 'computer', acting: true, running: 1, at: 30 });
    expect(useRemoteStore.getState().toolActivity.p1?.computer?.acting).toBe(true);
    expect(useRemoteStore.getState().toolActivity.p1?.computer?.summary).toBeUndefined();

    // 4. 新轮次补发实时摘要后再收口，仍正确驻留当轮摘要
    handle('session.toolActivity', {
      sessionId: 'p1',
      kind: 'computer',
      acting: true,
      running: 1,
      summary: '点击 确定',
      at: 40,
    });
    handle('session.toolActivity', { sessionId: 'p1', kind: 'computer', acting: false, running: 0, at: 50 });
    expect(useRemoteStore.getState().toolActivity.p1?.computer?.summary).toBe('点击 确定');
  });

  it('progressLine 与 activity 严格单调：baseTranscript 领先于冻结 overlay 时不被旧命令/旧活动倒压，纯 line overlay 不受误伤', () => {
    // 复现 1169 同卡分裂：base 已推进到 seq 134，overlay 冻结在 5 分半前的 seq 31
    const effBaseAhead = resolveEffectiveTaskState({
      msgStatus: 'in_progress',
      taskView: {
        progress: {
          line: 'Ran git grep -n "raceResult:"',
          activity: { idleMs: 200 },
          transcript: [
            { seq: 31, kind: 'tool_call', text: 'old grep', ok: true, ts: 31 },
            { seq: 134, kind: 'tool_call', text: 'new grep', ok: true, ts: 134 },
          ],
        },
      },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-1169',
        status: 'in_progress',
        line: 'git grep -n -E "R8|race\\.mode|workflowMode"',
        activity: { idleMs: 300_000 },
        transcript: [{ seq: 31, kind: 'tool_call', text: 'old grep', ok: true, ts: 31 }],
        updatedAt: 1000,
      },
    });
    expect(effBaseAhead.progressLine).toBe('Ran git grep -n "raceResult:"');
    expect(effBaseAhead.activity).toEqual({ idleMs: 200 });

    // 纯 line 推送（overlay 无 transcript）：isBaseTranscriptAhead 为 false，不误伤新 line
    expect(isBaseTranscriptAhead([{ seq: 10, kind: 'text', text: 'hi', ts: 10 }], undefined)).toBe(false);
    const effLineOnly = resolveEffectiveTaskState({
      msgStatus: 'in_progress',
      taskView: {
        progress: {
          line: 'old base line',
          transcript: [{ seq: 10, kind: 'text', text: 'hi', ts: 10 }],
        },
      },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-line',
        status: 'in_progress',
        line: 'fresh line-only push',
        updatedAt: 2000,
      },
    });
    expect(effLineOnly.progressLine).toBe('fresh line-only push');
  });

  it('双非终态单调防护：in_progress 不被旧 pending 倒退，baseAhead 保护 bgFallbackSettled 与元信息', () => {
    const effNoRegress = resolveEffectiveTaskState({
      msgStatus: 'in_progress',
      msgDurationMs: 8_000,
      msgBgFallbackSettled: true,
      taskView: {
        bgFallbackSettled: true,
        progress: {
          transcript: [{ seq: 20, kind: 'tool_call', text: 'step 20', ok: true, ts: 20 }],
        },
        subagent: { name: 'FreshName', stats: { totalToolUseCount: 20 } },
      },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-fb',
        status: 'pending',
        durationMs: 1_000,
        bgFallbackSettled: false,
        transcript: [{ seq: 5, kind: 'tool_call', text: 'step 5', ok: true, ts: 5 }],
        subagent: { name: 'OldName', stats: { totalToolUseCount: 5 } },
        updatedAt: 1,
      },
    });
    expect(effNoRegress.status).toBe('in_progress');
    expect(effNoRegress.bgFallbackSettled).toBe(true);
    expect(effNoRegress.active).toBe(false);
    expect(effNoRegress.durationMs).toBe(8_000);
    expect(effNoRegress.subagent?.name).toBe('FreshName');
  });

  it('msgTerminal && !overlayTerminal 时屏蔽旧 in_progress overlay 转录，防已完成 transcriptDeferred 卡先闪旧步', () => {
    const eff = resolveEffectiveTaskState({
      msgStatus: 'completed',
      taskView: { transcriptDeferred: true, subagent: { runEpoch: 1, transcriptIds: ['sub-1'] } },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-done',
        status: 'in_progress',
        runEpoch: 1,
        transcript: [{ seq: 114, kind: 'tool_call', text: 'Stale 114', ts: 114 }],
        updatedAt: 1,
      },
    });
    expect(eff.status).toBe('completed');
    expect(eff.active).toBe(false);
    expect(eff.transcript).toEqual([]);
    expect(eff.rawTranscriptLen).toBe(0);
  });

  it('reconcileTaskProgressWithMessages / pruneTaskProgressBefore / hostEpoch 换代精准收敛且严守契约 210 不在 turnEnded/idle 盲清', () => {
    const mkMsg = (
      id: string,
      status: 'pending' | 'in_progress' | 'completed',
      task?: RemoteTaskCardView,
      workflow?: RemoteWorkflowRunView,
    ): RemoteMessage => ({
      kind: 'tool_call',
      id,
      turnId: 1,
      title: id,
      toolKind: 'other',
      status,
      ...(task ? { task } : {}),
      ...(workflow ? { workflow } : {}),
      createdAt: 1,
    });

    let map = {};
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'm-done-stale-ov', status: 'in_progress', line: 'old' }, 100);
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'm-done-inline', status: 'completed', line: 'done' }, 100);
    map = applyTaskProgressEvent(
      map,
      {
        sessionId: 's1',
        messageId: 'm-done-deferred',
        status: 'completed',
        line: 'done',
        transcript: [{ seq: 10, kind: 'tool_call', text: 'final step', ts: 10 }],
      },
      100,
    );
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'm-done-deferred-stripped', status: 'completed', line: 'done' }, 100);
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'm-wave2', status: 'in_progress', wave: 2, line: 'w2' }, 100);
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'm-term-ahead', status: 'completed', durationMs: 999 }, 100);
    map = applyTaskProgressEvent(
      map,
      {
        sessionId: 's1',
        messageId: 'm-frozen-live',
        status: 'in_progress',
        transcript: [{ seq: 31, kind: 'tool_call', text: 'old', ts: 31 }],
      },
      100,
    );
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'm-bg-untouched', status: 'in_progress', line: 'bg' }, 100);

    // collectOverlayActiveMessageIds 检出 Wave 2 续跑卡（即便消息快照仍为 completed）
    const activeIds = collectOverlayActiveMessageIds(map, 's1', [
      mkMsg('m-wave2', 'completed', { subagent: { wave: 1 } }),
      mkMsg('m-done-inline', 'completed'),
    ]);
    expect(activeIds.has('m-wave2')).toBe(true);
    expect(activeIds.has('m-done-inline')).toBe(false);

    const reconciled = reconcileTaskProgressWithMessages(map, 's1', [
      mkMsg('m-done-stale-ov', 'completed', { transcriptDeferred: true }),
      mkMsg('m-done-inline', 'completed', { progress: { line: 'done' } }),
      mkMsg('m-done-deferred', 'completed', { transcriptDeferred: true }),
      mkMsg('m-done-deferred-stripped', 'completed', { transcriptDeferred: true }),
      mkMsg('m-wave2', 'completed', { subagent: { wave: 1 } }),
      mkMsg('m-term-ahead', 'in_progress'),
      mkMsg('m-frozen-live', 'in_progress', {
        progress: { transcript: [{ seq: 134, kind: 'tool_call', text: 'newer', ts: 134 }] },
      }),
    ]);

    expect(reconciled[taskProgressKey('s1', 'm-done-stale-ov')]).toBeUndefined();
    expect(reconciled[taskProgressKey('s1', 'm-done-inline')]).toBeUndefined();
    expect(reconciled[taskProgressKey('s1', 'm-done-deferred-stripped')]).toBeUndefined();
    expect(reconciled[taskProgressKey('s1', 'm-frozen-live')]).toBeUndefined();
    // 保护项：同终态带内联转录的 deferred（防自动拉 body 期间闪白）、Wave 2 领先、终态 overlay 领先于旧 msg、以及未出现在 freshMessages 的后台卡
    expect(reconciled[taskProgressKey('s1', 'm-done-deferred')]).toBeDefined();
    expect(reconciled[taskProgressKey('s1', 'm-wave2')]).toBeDefined();
    expect(reconciled[taskProgressKey('s1', 'm-term-ahead')]).toBeDefined();
    expect(reconciled[taskProgressKey('s1', 'm-bg-untouched')]).toBeDefined();

    // pruneTaskProgressBefore 仅清早于 cutoffMs 的指定会话条目
    const withNew = applyTaskProgressEvent(reconciled, { sessionId: 's1', messageId: 'm-fresh', status: 'in_progress' }, 500);
    const withOther = applyTaskProgressEvent(withNew, { sessionId: 's2', messageId: 'm-other', status: 'in_progress' }, 50);
    const pruned = pruneTaskProgressBefore(withOther, 300, 's1');
    expect(pruned[taskProgressKey('s1', 'm-bg-untouched')]).toBeUndefined();
    expect(pruned[taskProgressKey('s1', 'm-fresh')]).toBeDefined();
    expect(pruned[taskProgressKey('s2', 'm-other')]).toBeDefined();

    // 契约 210：session.turnEnded 与 session.updated(idle) 严禁盲清后台子代理 overlay
    useRemoteStore.setState({ taskProgressByKey: pruned });
    handle('session.turnEnded', { sessionId: 's1', turnId: 1 });
    handle('session.updated', { id: 's1', status: 'idle', title: 'S', engine: 'antigravity', createdAt: 1, updatedAt: 2 });
    expect(useRemoteStore.getState().taskProgressByKey[taskProgressKey('s1', 'm-fresh')]).toBeDefined();

    // 宿主重启 producerEpoch 换代：按水位精准裁剪旧 overlay、绝不误杀重启后新到达的活 overlay，
    // 且支持 sessionSuperseded 场景与 resetAll（切主机/解绑）自动清零观察状态（契约 638）。
    resetObservedProducerEpoch();
    remoteSyncGate.resetAll();
    const tOld = Date.now() - 5_000;
    const tFresh = Date.now() + 5_000;
    let restartMap = applyTaskProgressEvent({}, { sessionId: 's1', messageId: 'm-old-host', status: 'in_progress' }, tOld);
    restartMap = applyTaskProgressEvent(restartMap, { sessionId: 's1', messageId: 'm-new-host', status: 'in_progress' }, tFresh);
    useRemoteStore.setState({ taskProgressByKey: restartMap });
    const curState = useRemoteStore.getState();
    const ok = <T>(v: T, producerEpoch?: string) => ({
      ok: true as const,
      v,
      ...(producerEpoch ? { sync: { lane: 'sessions' as const, producerEpoch, revision: 1, key: '*', authoritative: true } } : {}),
    });

    // auth 切到 ep-host-2 后，即便 session.list 被并发 refreshSessions 抢先（sessionEpoch !== currentSessionEpoch），
    // 仍能按 auth 换代时刻裁剪旧 overlay，同时完整保留重启后新到达的 m-new-host
    remoteSyncGate.setAuthoritativeEpoch('ep-host-1');
    remoteSyncGate.setAuthoritativeEpoch('ep-host-2');
    const supersededRes = resolveRefreshAllPatch(
      {
        epoch: 1,
        currentEpoch: 1,
        sessionEpoch: 1,
        currentSessionEpoch: 2,
        archivedEpoch: 1,
        results: [ok([], 'ep-host-2'), ok([]), ok([]), ok([]), ok([]), ok({ engineOrder: [] } as never)],
        isBuried: () => false,
      },
      curState,
    );
    expect(supersededRes.patch?.taskProgressByKey?.[taskProgressKey('s1', 'm-old-host')]).toBeUndefined();
    expect(supersededRes.patch?.taskProgressByKey?.[taskProgressKey('s1', 'm-new-host')]).toBeDefined();

    // 换主机 / 解绑触发 remoteSyncGate.resetAll()：自动清零观察代次，首次落 ep-host-B 不误判为重启
    remoteSyncGate.resetAll();
    const afterReset = resolveRefreshAllPatch(
      {
        epoch: 2,
        currentEpoch: 2,
        archivedEpoch: 2,
        results: [ok([], 'ep-host-B'), ok([]), ok([]), ok([]), ok([]), ok({ engineOrder: [] } as never)],
        isBuried: () => false,
      },
      curState,
    );
    expect(afterReset.patch?.taskProgressByKey).toBeUndefined();
    resetObservedProducerEpoch();
    remoteSyncGate.resetAll();
  });

  it('Epoch 2 领先但 overlay.transcript 被回放剥离/为空时绝不泄漏 Epoch 1 旧 base；覆盖同 seq 比较与全部分支收敛', () => {
    // Epoch 2 终态回放剥离了 transcript，msg 仍滞留 Epoch 1 + 2 条旧步骤
    const effEpoch2Stripped = resolveEffectiveTaskState({
      msgStatus: 'in_progress',
      taskView: {
        subagent: { runEpoch: 1, transcriptIds: ['e1'] },
        progress: {
          transcript: [
            { seq: 1, kind: 'tool_call', text: 'Epoch 1 step 1', ok: true, ts: 1 },
            { seq: 2, kind: 'tool_call', text: 'Epoch 1 step 2', ok: true, ts: 2 },
          ],
        },
      },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-ep2',
        status: 'completed',
        runEpoch: 2,
        updatedAt: 50,
      },
    });
    expect(effEpoch2Stripped.status).toBe('completed');
    expect(effEpoch2Stripped.transcript).toEqual([]);

    // isBaseTranscriptAhead 同 seq：settled > streaming；完全相等返 false
    expect(
      isBaseTranscriptAhead(
        [{ seq: 5, kind: 'tool_call', text: 'Read', ok: true, output: 'done', ts: 5 }],
        [{ seq: 5, kind: 'tool_call', text: 'Read', streaming: true, ts: 5 }],
      ),
    ).toBe(true);
    expect(
      isBaseTranscriptAhead(
        [{ seq: 5, kind: 'tool_call', text: 'Read', ok: true, ts: 5 }],
        [{ seq: 5, kind: 'tool_call', text: 'Read', ok: true, ts: 5 }],
      ),
    ).toBe(false);

    // reconcileTaskProgressWithMessages 补充分支：staleByEpoch / staleByWave / bgFallbackSettled 置位 vs 复活 / workflow 领先 / 空转录终态 deferred 释放
    let map = {};
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'm-old-ep', status: 'in_progress', runEpoch: 1 }, 10);
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'm-old-wv', status: 'in_progress', wave: 1 }, 10);
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'm-fb-stale', status: 'in_progress' }, 10);
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'm-fb-resume', status: 'in_progress', bgFallbackSettled: false }, 10);
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'm-term-empty-tx', status: 'completed' }, 10);
    map = applyTaskProgressEvent(
      map,
      {
        sessionId: 's1',
        messageId: 'm-wf',
        status: 'in_progress',
        workflow: { name: 'w', status: 'in_progress', phases: [], agentsTotal: 2, agentsDone: 0 },
      },
      10,
    );

    const out = reconcileTaskProgressWithMessages(map, 's1', [
      { kind: 'tool_call', id: 'm-old-ep', turnId: 1, title: 'a', toolKind: 'other', status: 'in_progress', task: { subagent: { runEpoch: 2 } }, createdAt: 1 },
      { kind: 'tool_call', id: 'm-old-wv', turnId: 1, title: 'b', toolKind: 'other', status: 'in_progress', task: { subagent: { wave: 2 } }, createdAt: 1 },
      { kind: 'tool_call', id: 'm-fb-stale', turnId: 1, title: 'c', toolKind: 'other', status: 'in_progress', bgFallbackSettled: true, createdAt: 1 },
      { kind: 'tool_call', id: 'm-fb-resume', turnId: 1, title: 'd', toolKind: 'other', status: 'in_progress', bgFallbackSettled: true, createdAt: 1 },
      { kind: 'tool_call', id: 'm-term-empty-tx', turnId: 1, title: 'e', toolKind: 'other', status: 'completed', task: { transcriptDeferred: true }, createdAt: 1 },
      {
        kind: 'tool_call',
        id: 'm-wf',
        turnId: 1,
        title: 'wf',
        toolKind: 'other',
        status: 'in_progress',
        workflow: { name: 'w', status: 'in_progress', phases: [], agentsTotal: 2, agentsDone: 1 },
        createdAt: 1,
      },
    ]);
    expect(out[taskProgressKey('s1', 'm-old-ep')]).toBeUndefined();
    expect(out[taskProgressKey('s1', 'm-old-wv')]).toBeUndefined();
    expect(out[taskProgressKey('s1', 'm-fb-stale')]).toBeUndefined();
    expect(out[taskProgressKey('s1', 'm-fb-resume')]).toBeDefined();
    expect(out[taskProgressKey('s1', 'm-term-empty-tx')]).toBeUndefined();
    expect(out[taskProgressKey('s1', 'm-wf')]).toBeUndefined();
  });

  it('runEpoch 缺省统一归一为 1：undefined overlay 遇 Epoch 2 活跃消息判过期；runEpoch=1 overlay 遇 undefined 消息不误判领先；epochChanged 清空旧 line', () => {
    // 链 A：Epoch 1 终态 overlay 缺省 runEpoch，消息已升至 Epoch 2 in_progress -> 必须判过期、不得用旧 completed 覆写运行态
    const effStaleUnset = resolveEffectiveTaskState({
      msgStatus: 'in_progress',
      taskView: {
        subagent: { runEpoch: 2, transcriptIds: ['e2'] },
        progress: { transcript: [{ seq: 1, kind: 'tool_call', text: 'Epoch 2 step', ts: 2 }] },
      },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-ep-norm',
        status: 'completed',
        transcript: [{ seq: 99, kind: 'tool_call', text: 'Epoch 1 old', ts: 1 }],
        updatedAt: 10,
      },
    });
    expect(effStaleUnset.status).toBe('in_progress');
    expect(effStaleUnset.active).toBe(true);
    expect(effStaleUnset.transcript.map((e) => e.text)).toEqual(['Epoch 2 step']);

    // 链 B：消息首帧缺省 runEpoch，overlay 带 runEpoch: 1 -> 视为同代，不得误判 epochAhead 清空基线转录
    const effSameEpoch = resolveEffectiveTaskState({
      msgStatus: 'in_progress',
      taskView: {
        progress: { transcript: [{ seq: 1, kind: 'tool_call', text: 'Base step 1', ts: 1 }] },
      },
      bodyProgress: undefined,
      overlay: {
        sessionId: 's1',
        messageId: 'm-ep-same',
        status: 'in_progress',
        runEpoch: 1,
        line: 'live line',
        updatedAt: 20,
      },
    });
    expect(effSameEpoch.overlayAhead).toBe(false);
    expect(effSameEpoch.transcript.map((e) => e.text)).toEqual(['Base step 1']);

    // epochChanged 时不继承上一代旧 line
    let map = applyTaskProgressEvent({}, { sessionId: 's1', messageId: 'm-line-ep', status: 'completed', runEpoch: 1, line: 'old ep1 line' }, 10);
    map = applyTaskProgressEvent(map, { sessionId: 's1', messageId: 'm-line-ep', status: 'in_progress', runEpoch: 2 }, 20);
    expect(map[taskProgressKey('s1', 'm-line-ep')]?.line).toBeUndefined();

    // P2-2：已处于 runEpoch=2 / wave=2 时，缺省 runEpoch/wave（等价于 1）的迟到事件必须被拦截，不得倒退状态
    let mapNorm = applyTaskProgressEvent(
      {},
      { sessionId: 's1', messageId: 'm-ep2-unset', status: 'in_progress', runEpoch: 2, wave: 2, line: 'ep2 live' },
      30,
    );
    mapNorm = applyTaskProgressEvent(
      mapNorm,
      { sessionId: 's1', messageId: 'm-ep2-unset', status: 'completed', line: 'stale ep1 omitted' },
      40,
    );
    expect(mapNorm[taskProgressKey('s1', 'm-ep2-unset')]).toMatchObject({
      runEpoch: 2,
      wave: 2,
      status: 'in_progress',
      line: 'ep2 live',
    });
    mapNorm = applyTaskProgressEvent(
      mapNorm,
      { sessionId: 's1', messageId: 'm-ep2-unset', status: 'completed', runEpoch: 2, line: 'stale wave1 omitted' },
      50,
    );
    expect(mapNorm[taskProgressKey('s1', 'm-ep2-unset')]).toMatchObject({
      runEpoch: 2,
      wave: 2,
      status: 'in_progress',
      line: 'ep2 live',
    });
  });

  it('宿主二次活连接换代（observedHostRestart）按 pullStartedAt 精准裁剪、单次消费 gateEpochChangedAt 且首轮 session.list 失败后不二次误剪', () => {
    resetObservedProducerEpoch();
    remoteSyncGate.resetAll();
    const ok = <T,>(v: T, producerEpoch?: string) => ({
      ok: true as const,
      v,
      ...(producerEpoch ? { sync: { lane: 'sessions' as const, producerEpoch, revision: 1, key: '*', authoritative: true } } : {}),
    });

    // 第 1 次重启：经 auth setAuthoritativeEpoch 推进 gateEpochChangedAt = T1
    const baseState = useRemoteStore.getState();
    remoteSyncGate.setAuthoritativeEpoch('ep-1');
    remoteSyncGate.setAuthoritativeEpoch('ep-2');
    const t1 = remoteSyncGate.getEpochChangedAt();
    expect(t1).toBeGreaterThan(0);

    // 首轮 refreshAll 若 session.list 瞬时失败（sR.ok=false），需同步 authoritativeEpoch='ep-2'，
    // 下一轮 session.list 成功带回 ep-2 时不得再按新时刻二次触发 observedHostRestart 误剪
    const rFailFirst = resolveRefreshAllPatch(
      {
        epoch: 1,
        currentEpoch: 1,
        archivedEpoch: 1,
        results: [{ ok: false as const, err: new Error('transient') }, ok([]), ok([]), ok([]), ok([]), ok({ engineOrder: [] } as never)],
        isBuried: () => false,
      },
      {
        ...baseState,
        taskProgressByKey: applyTaskProgressEvent({}, { sessionId: 's1', messageId: 'm-before-t1', status: 'in_progress' }, t1 - 5_000),
      },
    );
    expect(rFailFirst.patch?.taskProgressByKey?.[taskProgressKey('s1', 'm-before-t1')]).toBeUndefined();

    const postRestartOverlay = applyTaskProgressEvent({}, { sessionId: 's1', messageId: 'm-after-t1', status: 'in_progress' }, t1 + 50);
    const rRecoverSameEpoch = resolveRefreshAllPatch(
      {
        epoch: 2,
        currentEpoch: 2,
        archivedEpoch: 2,
        results: [ok([], 'ep-2'), ok([]), ok([]), ok([]), ok([]), ok({ engineOrder: [] } as never)],
        isBuried: () => false,
      },
      { ...baseState, taskProgressByKey: postRestartOverlay },
    );
    expect(rRecoverSameEpoch.patch?.taskProgressByKey).toBeUndefined();

    // T1 已被单次消费：即使随后设备时钟回拨使新 overlay 的 updatedAt < T1，常规 refreshAll 绝不再误剪
    const clockRollbackMap = applyTaskProgressEvent({}, { sessionId: 's1', messageId: 'm-rollback', status: 'in_progress' }, t1 - 100);
    const rNormal = resolveRefreshAllPatch(
      {
        epoch: 3,
        currentEpoch: 3,
        archivedEpoch: 3,
        results: [ok([], 'ep-2'), ok([]), ok([]), ok([]), ok([]), ok({ engineOrder: [] } as never)],
        isBuried: () => false,
      },
      { ...baseState, taskProgressByKey: clockRollbackMap },
    );
    expect(rNormal.patch?.taskProgressByKey).toBeUndefined();

    // 第 2 次活连接热换代（updateConfig resetEpoch，未重跑 setAuthoritativeEpoch，仅 sR.sync.producerEpoch 变为 ep-3）：
    // 不得被旧 T1 遮蔽，按 sessions pullToken.startedAt 精准裁剪旧代、保留重启后新 overlay
    const pullToken = remoteSyncGate.beginPull('sessions');
    const startedAt = remoteSyncGate.getPullStartedAt(pullToken)!;
    expect(startedAt).toBeGreaterThan(0);
    let secondRestartMap = applyTaskProgressEvent({}, { sessionId: 's1', messageId: 'm-ep2-old', status: 'in_progress' }, startedAt - 10);
    secondRestartMap = applyTaskProgressEvent(secondRestartMap, { sessionId: 's1', messageId: 'm-ep3-new', status: 'in_progress' }, startedAt + 10);
    const r2 = resolveRefreshAllPatch(
      {
        epoch: 4,
        currentEpoch: 4,
        archivedEpoch: 4,
        syncTokens: {
          sessions: pullToken,
          approvals: remoteSyncGate.beginPull('approvals'),
          notifications: remoteSyncGate.beginPull('notifications'),
          crons: remoteSyncGate.beginPull('crons'),
          settings: remoteSyncGate.beginPull('settings'),
        },
        results: [ok([], 'ep-3'), ok([]), ok([]), ok([]), ok([]), ok({ engineOrder: [] } as never)],
        isBuried: () => false,
      },
      { ...baseState, taskProgressByKey: secondRestartMap },
    );
    expect(r2.patch?.taskProgressByKey?.[taskProgressKey('s1', 'm-ep2-old')]).toBeUndefined();
    expect(r2.patch?.taskProgressByKey?.[taskProgressKey('s1', 'm-ep3-new')]).toBeDefined();

    resetObservedProducerEpoch();
    remoteSyncGate.resetAll();
  });
});
