import { describe, expect, it } from 'vitest';
import type { UnifiedMessage } from '@shared/types';
import { MAX_TAIL_REFRESH_BYTES } from '@shared/remoteMessageRefresh';
import { resolveTailRefreshedSlice, sliceRemoteMessages, tailRemoteMessages } from './sessionMessageReads';

function makeMessages(count: number, startIdx = 0): UnifiedMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    kind: i % 2 === 0 ? 'user' : 'text',
    id: `msg-${startIdx + i}`,
    turnId: Math.floor((startIdx + i) / 2) + 1,
    text: `content-${startIdx + i}`,
    streaming: false,
    createdAt: 1_000 + startIdx + i,
  })) as UnifiedMessage[];
}

function makeSubagentCard(
  id: string,
  status: 'pending' | 'in_progress' | 'completed' | 'failed',
  transcriptChars: number,
  extra?: { bgFallbackSettled?: boolean },
): UnifiedMessage {
  return {
    kind: 'tool_call',
    id,
    turnId: 10,
    toolCallId: `tc-${id}`,
    title: `Subagent ${id}`,
    toolKind: 'other',
    toolName: 'invoke_subagent',
    status,
    durationMs: status === 'completed' ? 42_000 : undefined,
    createdAt: 5_000,
    content: {
      taskPrompt: `prompt-${id}`,
      ...(extra?.bgFallbackSettled ? { bgFallbackSettled: true } : {}),
      subagent: { name: `Agent-${id}`, transcriptIds: [id] },
      progress: {
        line: status === 'completed' ? 'done' : 'running',
        transcript: [
          {
            seq: 1,
            kind: 'tool_call',
            text: `step-${id}`,
            output: 'x'.repeat(transcriptChars),
            ts: 5_001,
          },
        ],
      },
    },
  } as UnifiedMessage;
}

describe('sliceRemoteMessages — beforeId 锚点定位与下标漂移自愈', () => {
  it('按 beforeId 直接定位紧邻前页并回传真实 start（无视陈旧 offset 漂移）', () => {
    // 模拟活跃回合插删导致客户端以为 msg-10 在下标 8，而服务端真实在下标 10
    const all = makeMessages(20);
    const res = sliceRemoteMessages(all, { offset: 3, limit: 6, beforeId: 'msg-10' }, 'zh');
    expect(res.anchorMissing).toBeUndefined();
    expect(res.total).toBe(20);
    expect(res.start).toBe(5);
    // limit=6 表示前插 5 条 + 末尾 1 条锚点
    expect(res.items.map((m) => m.id)).toEqual(['msg-5', 'msg-6', 'msg-7', 'msg-8', 'msg-9', 'msg-10']);
  });

  it('锚点前不足一页或已在队首（下标 0）时如实回传短页与 start=0', () => {
    const all = makeMessages(10, 100);
    const nearHead = sliceRemoteMessages(all, { offset: 50, limit: 10, beforeId: 'msg-102' }, 'zh');
    expect(nearHead.start).toBe(0);
    expect(nearHead.items.map((m) => m.id)).toEqual(['msg-100', 'msg-101', 'msg-102']);

    const atHead = sliceRemoteMessages(all, { offset: 20, limit: 10, beforeId: 'msg-100' }, 'zh');
    expect(atHead.start).toBe(0);
    expect(atHead.items.map((m) => m.id)).toEqual(['msg-100']);
  });

  it('锚点已被压缩或回退移除时返回 anchorMissing: true 供客户端重拉尾窗', () => {
    const all = makeMessages(5, 200);
    const res = sliceRemoteMessages(all, { offset: 0, limit: 5, beforeId: 'msg-deleted' }, 'zh');
    expect(res).toEqual({ total: 5, anchorMissing: true, items: [] });
  });
});

describe('tailRemoteMessages — 窗外可变消息定向刷新与 2 MiB 字节预算', () => {
  it('不传 refreshIds 时响应保持纯 { total, items } 形态（零字段漂移）', () => {
    const all = makeMessages(10);
    const res = tailRemoteMessages(all, { limit: 3 }, 'zh');
    expect(Object.keys(res).sort()).toEqual(['items', 'total']);
    expect(res.items.map((m) => m.id)).toEqual(['msg-7', 'msg-8', 'msg-9']);
  });

  it('复现事故形态：limit=3 时从窗外精确带回 3 张已 completed 子代理卡（自动 transcriptDeferred），且不重复回传已在尾窗的 ID', () => {
    const all: UnifiedMessage[] = [
      ...makeMessages(5, 0),
      makeSubagentCard('c-1167', 'completed', 50_000),
      makeSubagentCard('c-1168', 'completed', 50_000),
      makeSubagentCard('c-1169', 'completed', 50_000),
      ...makeMessages(7, 1172),
    ];
    const res = tailRemoteMessages(
      all,
      { limit: 3, refreshIds: ['c-1167', 'c-1168', 'c-1169', 'msg-1178'], refreshSettledOnly: true },
      'zh',
    );
    expect(res.total).toBe(all.length);
    expect(res.items.map((m) => m.id)).toEqual(['msg-1176', 'msg-1177', 'msg-1178']);
    expect(res.refreshed?.map((m) => m.id)).toEqual(['c-1167', 'c-1168', 'c-1169']);
    for (const card of res.refreshed ?? []) {
      expect(card.kind === 'tool_call' && card.status).toBe('completed');
      expect(card.kind === 'tool_call' && card.task?.transcriptDeferred).toBe(true);
    }
    expect(res.remainingRefreshIds).toBeUndefined();
  });

  it('refreshSettledOnly=true 跳过仍在途大卡与未定态卡片，一旦转终态或落定即刻回传', () => {
    const liveCard = makeSubagentCard('c-live', 'in_progress', 60_000);
    const fallbackCard = makeSubagentCard('c-fb', 'in_progress', 60_000, { bgFallbackSettled: true });
    const doneCard = makeSubagentCard('c-done', 'completed', 60_000);
    const openAsk: UnifiedMessage = {
      kind: 'ask_user',
      id: 'ask-open',
      turnId: 2,
      requestId: 'req-1',
      question: 'Pick one',
      options: [],
      createdAt: 2000,
    };
    const answeredAsk: UnifiedMessage = {
      kind: 'ask_user',
      id: 'ask-done',
      turnId: 2,
      requestId: 'req-2',
      question: 'Picked',
      options: [],
      answeredOptionId: 'yes',
      createdAt: 2001,
    };
    const openPlan: UnifiedMessage = {
      kind: 'text',
      id: 'plan-open',
      turnId: 3,
      text: 'Plan',
      streaming: false,
      planDoc: true,
      createdAt: 2002,
    };
    const donePlan: UnifiedMessage = {
      kind: 'text',
      id: 'plan-done',
      turnId: 3,
      text: 'Plan',
      streaming: false,
      planDoc: true,
      planImplemented: true,
      createdAt: 2003,
    };
    const all: UnifiedMessage[] = [
      liveCard,
      fallbackCard,
      doneCard,
      openAsk,
      answeredAsk,
      openPlan,
      donePlan,
      ...makeMessages(5, 100),
    ];

    const settledOnly = tailRemoteMessages(
      all,
      {
        limit: 3,
        refreshIds: ['c-live', 'c-fb', 'c-done', 'ask-open', 'ask-done', 'plan-open', 'plan-done'],
        refreshSettledOnly: true,
      },
      'zh',
    );
    expect(settledOnly.refreshed?.map((m) => m.id)).toEqual(['c-done', 'ask-done', 'plan-done']);

    // refreshSettledOnly=false（前台恢复/手动刷新）：在途卡与兜底收尾卡同样带回
    const full = tailRemoteMessages(
      all,
      { limit: 3, refreshIds: ['c-fb', 'c-done'], refreshSettledOnly: false },
      'zh',
    );
    expect(full.refreshed?.map((m) => m.id)).toEqual(['c-fb', 'c-done']);

    // 覆盖活跃 workflow（content.workflow.status）、proposed 预备态与 raceResult reopened/overridden 判定
    const wfActive: UnifiedMessage = {
      kind: 'tool_call',
      id: 'wf-live',
      toolCallId: 'tc-wf-live',
      turnId: 4,
      title: 'WF',
      toolKind: 'other',
      status: 'completed',
      content: { workflow: { name: 'w', status: 'in_progress', phases: [], agentsTotal: 1, agentsDone: 0 } },
      createdAt: 2010,
    };
    const tcProposed: UnifiedMessage = {
      kind: 'tool_call',
      id: 'tc-proposed',
      toolCallId: 'tc-prop-1',
      turnId: 4,
      title: 'Proposed',
      toolKind: 'other',
      status: 'proposed',
      createdAt: 2011,
    };
    const raceReopened: UnifiedMessage = {
      kind: 'user',
      id: 'race-reopened',
      turnId: 4,
      text: 'R',
      raceResult: {
        raceId: 'r1',
        prompt: 'P',
        finalPlan: 'Plan',
        version: 1,
        delivered: true,
        reopened: true,
        auditPassed: true,
        repairRound: 0,
      },
      createdAt: 2012,
    };
    const raceOverridden: UnifiedMessage = {
      kind: 'user',
      id: 'race-overridden',
      turnId: 4,
      text: 'R2',
      raceResult: {
        raceId: 'r2',
        prompt: 'P2',
        finalPlan: 'Plan2',
        version: 1,
        delivered: false,
        overridden: true,
        auditPassed: true,
        repairRound: 0,
      },
      createdAt: 2013,
    };
    const extraSettled = tailRemoteMessages(
      [wfActive, tcProposed, raceReopened, raceOverridden, ...makeMessages(4, 300)],
      { limit: 2, refreshIds: ['wf-live', 'tc-proposed', 'race-reopened', 'race-overridden'], refreshSettledOnly: true },
      'zh',
    );
    expect(extraSettled.refreshed?.map((m) => m.id)).toEqual(['race-overridden']);
  });

  it('3 张各 ~1.5 MiB 在途大卡触发 2 MiB 字节预算拆批，保证至少推进 1 张并回传 remainingRefreshIds', () => {
    // 每张卡 750_000 字符 -> 估算 1_500_000 字节 (~1.43 MiB)，两张合计 ~2.86 MiB > 2 MiB
    const c1 = makeSubagentCard('big-1', 'in_progress', 750_000);
    const c2 = makeSubagentCard('big-2', 'in_progress', 750_000);
    const c3 = makeSubagentCard('big-3', 'in_progress', 750_000);
    const all: UnifiedMessage[] = [c1, c2, c3, ...makeMessages(5, 10)];

    const first = tailRemoteMessages(all, { limit: 2, refreshIds: ['big-1', 'big-2', 'big-3'] }, 'zh');
    expect(first.refreshed?.map((m) => m.id)).toEqual(['big-1']);
    expect(first.remainingRefreshIds).toEqual(['big-2', 'big-3']);

    const second = tailRemoteMessages(all, { limit: 1, refreshIds: first.remainingRefreshIds }, 'zh');
    expect(second.refreshed?.map((m) => m.id)).toEqual(['big-2']);
    expect(second.remainingRefreshIds).toEqual(['big-3']);

    const third = tailRemoteMessages(all, { limit: 1, refreshIds: second.remainingRefreshIds }, 'zh');
    expect(third.refreshed?.map((m) => m.id)).toEqual(['big-3']);
    expect(third.remainingRefreshIds).toBeUndefined();

    // 单张超 2 MiB 仍必须返回首条保证前进（防死循环）
    const giant = makeSubagentCard('giant', 'in_progress', MAX_TAIL_REFRESH_BYTES);
    const singleSlice = resolveTailRefreshedSlice([giant, ...makeMessages(2, 1)], makeMessages(2, 1), {
      refreshIds: ['giant'],
    }, 'zh');
    expect(singleSlice?.refreshed.map((m) => m.id)).toEqual(['giant']);
    expect(singleSlice?.remainingRefreshIds).toBeUndefined();
  });

  it('非法 refreshIds / refreshSettledOnly 参数严格抛 RemoteError(-32602)，并验证 32 条上限去重、空数组、缺失 ID 与 plan 卡收敛', () => {
    const all: UnifiedMessage[] = [
      {
        kind: 'plan',
        id: 'plan-live',
        turnId: 1,
        entries: [{ content: 'step 1', status: 'in_progress', priority: 'high' }],
        createdAt: 1,
      },
      {
        kind: 'plan',
        id: 'plan-settled',
        turnId: 1,
        entries: [{ content: 'step 1', status: 'completed', priority: 'high' }],
        createdAt: 2,
      },
      ...makeMessages(40, 10),
    ];
    expect(() => tailRemoteMessages(all, { limit: 3, refreshIds: 'not-array' }, 'zh')).toThrowError(
      /invalid_params: refreshIds/,
    );
    expect(() => tailRemoteMessages(all, { limit: 3, refreshIds: [''] }, 'zh')).toThrowError(
      /invalid_params: refreshIds/,
    );
    expect(() => tailRemoteMessages(all, { limit: 3, refreshIds: ['x'.repeat(129)] }, 'zh')).toThrowError(
      /invalid_params: refreshIds/,
    );
    expect(() =>
      tailRemoteMessages(all, { limit: 3, refreshIds: Array.from({ length: 257 }, (_, i) => `id-${i}`) }, 'zh'),
    ).toThrowError(/invalid_params: refreshIds/);
    expect(() => tailRemoteMessages(all, { limit: 3, refreshIds: ['m1'], refreshSettledOnly: 'yes' }, 'zh')).toThrowError(
      /invalid_params: refreshSettledOnly/,
    );

    // refreshIds: [] 显式返回 refreshed: []
    expect(tailRemoteMessages(all, { limit: 2, refreshIds: [] }, 'zh').refreshed).toEqual([]);

    // plan 卡：未完成在 refreshSettledOnly 下跳过，已完成立刻返回；不存在 ID 静默跳过
    const planRes = tailRemoteMessages(
      all,
      { limit: 2, refreshIds: ['plan-live', 'plan-settled', 'no-such-id'], refreshSettledOnly: true },
      'zh',
    );
    expect(planRes.refreshed?.map((m) => m.id)).toEqual(['plan-settled']);

    // >32 条去重后按序封顶为 32 条
    const manyIds = ['msg-10', 'msg-10', ...Array.from({ length: 35 }, (_, i) => `msg-${10 + i}`)];
    const capped = tailRemoteMessages(all, { limit: 2, refreshIds: manyIds }, 'zh');
    expect(capped.refreshed).toHaveLength(32);
    expect(capped.refreshed?.[0]?.id).toBe('msg-10');
    expect(capped.refreshed?.[31]?.id).toBe('msg-41');
  });
});
