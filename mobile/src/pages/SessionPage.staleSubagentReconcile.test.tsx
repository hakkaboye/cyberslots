/**
 * @vitest-environment jsdom
 *
 * 端到端事故回归（f21d5a89 锁屏唤醒后 3 张已完成子代理卡永久停在运行态与陈旧进度行）：
 *  1. 3 张在途重子代理卡把 pageLimitBySession 压低到 3；
 *  2. 手机切后台（hidden）期间收到 session.invalidate，不得后台空跑 refetch 压塌页长；
 *  3. 桌面将 3 张卡置为 completed + transcriptDeferred 并追加 7 条新消息（3 卡落入 prefix、
 *     limit=3 尾窗只覆盖最新 3 条）；
 *  4. 手机回前台触发 visibilitychange -> syncForeground：首拍 getMessagesTail 携带 refreshIds
 *     立即将 prefix 中的 3 张卡原地更新为 completed，清理陈旧 taskProgressByKey，并保住 gap 几何；
 *  5. 前台遇 stale 重连（client.onRefresh）自动触发 snapFloor 全量对账收敛活跃卡与旧 overlay。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const refreshListeners = new Set<() => void>();
const testDirtyCutoffs = new Map<string, number>();

vi.mock('../rpc/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../rpc/client')>();
  const base = (await import('@test/rpcClientMock')).mockRpcClientModule(actual, {
    methods: {
      onRefresh: (cb: () => void) => {
        refreshListeners.add(cb);
        return () => {
          refreshListeners.delete(cb);
        };
      },
    },
  });
  return {
    ...base,
    readClientSessionDirtyCutoff: (c: Parameters<typeof actual.readClientSessionDirtyCutoff>[0], sid: string | undefined) =>
      (sid ? testDirtyCutoffs.get(sid) : undefined) ?? actual.readClientSessionDirtyCutoff(c, sid),
    consumeClientSessionDirtyCutoff: (
      c: Parameters<typeof actual.consumeClientSessionDirtyCutoff>[0],
      sid: string | undefined,
      cutoff: number | undefined,
    ) => {
      if (sid && cutoff !== undefined && testDirtyCutoffs.get(sid) === cutoff) {
        testDirtyCutoffs.delete(sid);
      }
      actual.consumeClientSessionDirtyCutoff(c, sid, cutoff);
    },
  };
});

import SessionPage from './SessionPage';
import { client, learnPageBytes, useRemoteStore } from '../store/remoteStore';
import { applyTaskProgressEvent, taskProgressKey } from '../store/taskProgressOverlay';
import type { RemoteMessage } from '../rpc/protocol';
import { useI18nStore } from '../i18n';

const callMock = vi.spyOn(client, 'call');
const now = 1_700_000_000_000;
const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
}

function makeSubagentMsg(
  id: string,
  status: 'in_progress' | 'completed',
  line: string,
  transcriptDeferred?: true,
): RemoteMessage {
  return {
    kind: 'tool_call',
    id,
    turnId: 5,
    title: `Audit ${id}`,
    toolKind: 'other',
    toolName: 'invoke_subagent',
    status,
    durationMs: status === 'completed' ? 500_000 : undefined,
    createdAt: now,
    task: {
      ...(transcriptDeferred ? { transcriptDeferred: true } : {}),
      subagent: { name: `Agent-${id}`, transcriptIds: [id] },
      progress: {
        line,
        ...(!transcriptDeferred
          ? { transcript: [{ seq: 31, kind: 'tool_call', text: line, ok: true, ts: now }] }
          : {}),
      },
    },
  };
}

function makeTextMsg(id: string, text: string, turnId = 5): RemoteMessage {
  return { kind: 'text', id, turnId, text, streaming: false, createdAt: now };
}

type TailCallParams = {
  sessionId: string;
  limit?: number;
  refreshIds?: string[];
  refreshSettledOnly?: boolean;
};

describe('SessionPage 锁屏唤醒与 stale 重连后窗外子代理卡收敛回归', () => {
  beforeEach(() => {
    refreshListeners.clear();
    testDirtyCutoffs.clear();
    setVisibility('visible');
    useI18nStore.getState().setLocale('zh');
  });

  afterEach(() => {
    refreshListeners.clear();
    testDirtyCutoffs.clear();
    if (origVis) Object.defineProperty(document, 'visibilityState', origVis);
    else setVisibility('visible');
    document.body.innerHTML = '';
  });

  it('pageLimit 缩至 3 + 锁屏隐藏不空跑 + 唤醒首拍经 refreshIds 原地收敛 3 张已完成子代理卡并清旧 overlay', async () => {
    const SID = 's-incident-f21d';
    let serverMessages: RemoteMessage[] = [
      { kind: 'user', id: 'u-1', turnId: 5, text: '审核方案', createdAt: now },
      makeSubagentMsg('c-1167', 'in_progress', 'old cmd 1167'),
      makeSubagentMsg('c-1168', 'in_progress', 'old cmd 1168'),
      makeSubagentMsg('c-1169', 'in_progress', 'old cmd 1169'),
      makeTextMsg('m-1170', '等待中'),
      makeTextMsg('m-1171', '继续中'),
    ];

    useRemoteStore.setState({
      connState: 'ready',
      deviceToken: 'token',
      sessionsLoaded: true,
      sessions: [
        { id: SID, title: '事故会话', engine: 'antigravity', status: 'running', cwd: '/repo', updatedAt: now, createdAt: now } as never,
      ],
      digests: {},
      approvals: [],
      notifications: [],
      races: [],
      settings: undefined,
      toast: null,
      queues: {},
      messagesInvalidated: {},
      streamBySession: {},
      thinkingBySession: {},
      dispatching: {},
      runtimeBySession: {},
      taskProgressByKey: {},
      archivedLoaded: true,
      archivedSessions: [],
    });

    const tailCalls: TailCallParams[] = [];
    callMock.mockClear();
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'session.getMessagesTail') {
        const p = (params ?? {}) as TailCallParams;
        tailCalls.push(p);
        const limit = Math.max(1, p.limit ?? 80);
        const tail = serverMessages.slice(-limit);
        const tailIds = new Set(tail.map((m) => m.id));
        const refreshed = Array.isArray(p.refreshIds)
          ? p.refreshIds
              .filter((id) => !tailIds.has(id))
              .map((id) => serverMessages.find((m) => m.id === id))
              .filter((m): m is RemoteMessage => Boolean(m))
              .filter((m) => !p.refreshSettledOnly || !(m.kind === 'tool_call' && m.status === 'in_progress'))
          : undefined;
        return Promise.resolve({
          total: serverMessages.length,
          items: tail,
          ...(refreshed !== undefined ? { refreshed } : {}),
        });
      }
      if (method === 'session.getMessages') {
        const p = (params ?? {}) as { offset?: number; limit?: number };
        const offset = p.offset ?? 0;
        const limit = p.limit ?? 50;
        return Promise.resolve({ total: serverMessages.length, items: serverMessages.slice(offset, offset + limit) });
      }
      return Promise.resolve({});
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<SessionPage sessionId={SID} />);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 80));
      });

      // 写入 3 条锁屏前冻结的陈旧 in_progress overlay，并把页长账本压到 3
      let overlays = {};
      overlays = applyTaskProgressEvent(overlays, { sessionId: SID, messageId: 'c-1167', status: 'in_progress', line: 'stale 1167' }, now - 300_000);
      overlays = applyTaskProgressEvent(overlays, { sessionId: SID, messageId: 'c-1168', status: 'in_progress', line: 'stale 1168' }, now - 200_000);
      overlays = applyTaskProgressEvent(overlays, { sessionId: SID, messageId: 'c-1169', status: 'in_progress', line: 'stale 1169' }, now - 300_000);
      await act(async () => {
        useRemoteStore.setState({ taskProgressByKey: overlays });
      });
      learnPageBytes(SID, 6, [{ text: 'x'.repeat(4_000_000) }]); // 8MB 估算 / 6 条 -> 下一页压成 3

      // 锁屏前确认 3 张卡都处于进行态（无终态徽标）且卡面被陈旧 overlay 压成 stale 1167..1169
      expect(host.textContent).toContain('stale 1167');
      expect(host.textContent).toContain('stale 1168');
      expect(host.textContent).toContain('stale 1169');
      expect(host.querySelectorAll('[data-badge="subagent-name"]').length).toBe(3);
      expect(host.querySelectorAll('[data-badge="subagent-terminal"]').length).toBe(0);

      // 切后台（锁屏）：即使收到 session.invalidate，也绝不后台空跑 refetch
      const tailCountBeforeHide = tailCalls.length;
      setVisibility('hidden');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        useRemoteStore.getState().invalidateMessages(SID);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 250));
      });
      expect(tailCalls.length).toBe(tailCountBeforeHide);

      // 锁屏期间桌面完成 3 张卡并在尾部追加 7 条新消息（使 limit=3 尾窗完全不含 1167..1169）
      serverMessages = [
        { kind: 'user', id: 'u-1', turnId: 5, text: '审核方案', createdAt: now },
        makeSubagentMsg('c-1167', 'completed', 'done 1167', true),
        makeSubagentMsg('c-1168', 'completed', 'done 1168', true),
        makeSubagentMsg('c-1169', 'completed', 'done 1169', true),
        makeTextMsg('m-1170', '等待中'),
        makeTextMsg('m-1171', '继续中'),
        makeTextMsg('m-1172', '新消息 1'),
        makeTextMsg('m-1173', '新消息 2'),
        makeTextMsg('m-1174', '新消息 3'),
        makeTextMsg('m-1175', '新消息 4'),
        makeTextMsg('m-1176', '汇总结果 1'),
        makeTextMsg('m-1177', '汇总结果 2'),
        { kind: 'turn_end', id: 'm-1178', turnId: 5, stopReason: 'end_turn', durationMs: 600_000, createdAt: now + 10 },
      ];

      // 亮屏回前台 -> syncForeground -> 首拍 getMessagesTail(limit=3, refreshIds=[...])
      setVisibility('visible');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 120));
      });

      const wakeCall = tailCalls[tailCountBeforeHide];
      expect(wakeCall).toBeDefined();
      expect(wakeCall!.limit).toBe(3);
      // prefix 优先于 tailHint=3（c-1169 在旧末尾 3 条内），且 3 张活跃卡全部覆盖
      expect(wakeCall!.refreshIds).toEqual(['c-1168', 'c-1167', 'c-1169']);
      // 3 条陈旧 in_progress overlay 已被权威收敛清除
      const remaining = useRemoteStore.getState().taskProgressByKey;
      expect(remaining[taskProgressKey(SID, 'c-1167')]).toBeUndefined();
      expect(remaining[taskProgressKey(SID, 'c-1168')]).toBeUndefined();
      expect(remaining[taskProgressKey(SID, 'c-1169')]).toBeUndefined();
      // 契约 203 可失败断言：若撤回 mergeTailWithRefreshed，DOM 仍会残留 'old cmd 1167..1169' 且必红
      expect(host.textContent).not.toContain('stale 1169');
      expect(host.textContent).not.toContain('old cmd 1167');
      expect(host.textContent).not.toContain('old cmd 1168');
      expect(host.textContent).not.toContain('old cmd 1169');
      expect(host.textContent).toContain('汇总结果 2');
      // 3 张卡均已转为 completed 随 turn_end 折进 WorkedForRow；展开后 3 张卡全部呈现 done 终态徽标
      const workedBtn = Array.from(host.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Worked'),
      );
      expect(workedBtn).toBeDefined();
      await act(async () => {
        workedBtn!.click();
      });
      const subagentBadges = Array.from(host.querySelectorAll('[data-badge="subagent-name"]')).map((n) => n.textContent);
      expect(subagentBadges).toEqual(['Agent-c-1167', 'Agent-c-1168', 'Agent-c-1169']);
      const doneBadges = host.querySelectorAll('[data-badge="subagent-terminal"][data-badge-kind="done"]');
      expect(doneBadges.length).toBe(3);
      // 缺口几何保持：m-1171（prefix 尾）与 m-1176（tail 头）同时保留
      expect(host.querySelector('[data-msg-id="m-1171"]')).not.toBeNull();
      expect(host.querySelector('[data-msg-id="m-1176"]')).not.toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it('前台遭遇 stale 断线重连（client.onRefresh）自动触发权威全量对账收敛窗外卡', async () => {
    const SID = 's-stale-refresh';
    let serverMessages: RemoteMessage[] = [
      { kind: 'user', id: 'u-1', turnId: 1, text: 'go', createdAt: now },
      makeSubagentMsg('c-1', 'in_progress', 'running 1'),
      makeTextMsg('m-2', 'a'),
      makeTextMsg('m-3', 'b'),
    ];

    useRemoteStore.setState({
      connState: 'ready',
      deviceToken: 'token',
      sessionsLoaded: true,
      sessions: [
        { id: SID, title: '重连会话', engine: 'antigravity', status: 'running', cwd: '/repo', updatedAt: now, createdAt: now } as never,
      ],
      digests: {},
      approvals: [],
      notifications: [],
      races: [],
      settings: undefined,
      toast: null,
      queues: {},
      messagesInvalidated: {},
      streamBySession: {},
      thinkingBySession: {},
      dispatching: {},
      runtimeBySession: {},
      taskProgressByKey: applyTaskProgressEvent(
        {},
        { sessionId: SID, messageId: 'c-1', status: 'in_progress', line: 'stale-before-reconnect' },
        now - 10_000,
      ),
      archivedLoaded: true,
      archivedSessions: [],
    });

    const tailCalls: TailCallParams[] = [];
    callMock.mockClear();
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'session.getMessagesTail') {
        const p = (params ?? {}) as TailCallParams;
        tailCalls.push(p);
        const limit = Math.max(1, p.limit ?? 80);
        const tail = serverMessages.slice(-limit);
        const tailIds = new Set(tail.map((m) => m.id));
        const refreshed = Array.isArray(p.refreshIds)
          ? p.refreshIds
              .filter((id) => !tailIds.has(id))
              .map((id) => serverMessages.find((m) => m.id === id))
              .filter((m): m is RemoteMessage => Boolean(m))
          : undefined;
        return Promise.resolve({
          total: serverMessages.length,
          items: tail,
          ...(refreshed !== undefined ? { refreshed } : {}),
        });
      }
      return Promise.resolve({});
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<SessionPage sessionId={SID} />);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 80));
      });

      learnPageBytes(SID, 4, [{ text: 'x'.repeat(4_000_000) }]);
      serverMessages = [
        { kind: 'user', id: 'u-1', turnId: 1, text: 'go', createdAt: now },
        makeSubagentMsg('c-1', 'completed', 'settled 1', true),
        makeTextMsg('m-2', 'a'),
        makeTextMsg('m-3', 'b'),
        makeTextMsg('m-4', 'c'),
        makeTextMsg('m-5', 'd'),
      ];

      const before = tailCalls.length;
      await act(async () => {
        for (const cb of refreshListeners) cb();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 80));
      });

      expect(tailCalls.length).toBeGreaterThan(before);
      expect(tailCalls[before]!.refreshIds).toEqual(['c-1']);
      expect(tailCalls[before]!.refreshSettledOnly).toBeUndefined();
      expect(useRemoteStore.getState().taskProgressByKey[taskProgressKey(SID, 'c-1')]).toBeUndefined();
      // 可失败断言：DOM 中 c-1 不得残留旧 'running 1'，且尾部新消息已落地
      expect(host.textContent).not.toContain('running 1');
      expect(host.querySelector('[data-msg-id="c-1"]')).not.toBeNull();
      expect(host.textContent).toContain('d');
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it('2 MiB 拆批续拉在途期间收到 150ms dirtySessionIds invalidate 绝不被掐断，全部批次顺利收敛', async () => {
    const SID = 's-drain-concurrent-inv';
    let serverMessages: RemoteMessage[] = [
      { kind: 'user', id: 'u-1', turnId: 1, text: 'start', createdAt: now },
      makeSubagentMsg('c-1', 'in_progress', 'old-step-1'),
      makeSubagentMsg('c-2', 'in_progress', 'old-step-2'),
      makeTextMsg('m-3', 't3'),
      makeTextMsg('m-4', 't4'),
    ];
    useRemoteStore.setState({
      connState: 'ready',
      deviceToken: 'token',
      sessionsLoaded: true,
      sessions: [
        { id: SID, title: '拆批会话', engine: 'antigravity', status: 'running', cwd: '/repo', updatedAt: now, createdAt: now } as never,
      ],
      digests: {},
      approvals: [],
      notifications: [],
      races: [],
      settings: undefined,
      toast: null,
      queues: {},
      messagesInvalidated: {},
      streamBySession: {},
      thinkingBySession: {},
      dispatching: {},
      runtimeBySession: {},
      taskProgressByKey: {},
      archivedLoaded: true,
      archivedSessions: [],
    });

    const batch2Defer = Promise.withResolvers<unknown>();
    let splitStep = 0;
    callMock.mockClear();
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'session.getMessagesTail') {
        const p = (params ?? {}) as TailCallParams;
        const limit = Math.max(1, p.limit ?? 80);
        const tail = serverMessages.slice(-limit);
        if (Array.isArray(p.refreshIds) && p.refreshIds.length > 0 && !p.refreshSettledOnly) {
          splitStep += 1;
          if (splitStep === 1) {
            return Promise.resolve({
              total: serverMessages.length,
              items: tail,
              refreshed: [serverMessages.find((m) => m.id === 'c-2')!],
              remainingRefreshIds: ['c-1'],
            });
          }
          if (splitStep === 2) {
            return batch2Defer.promise;
          }
        }
        return Promise.resolve({ total: serverMessages.length, items: tail, refreshed: [] });
      }
      return Promise.resolve({});
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<SessionPage sessionId={SID} />);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 80));
      });
      learnPageBytes(SID, 4, [{ text: 'x'.repeat(4_000_000) }]);

      serverMessages = [
        { kind: 'user', id: 'u-1', turnId: 1, text: 'start', createdAt: now },
        makeSubagentMsg('c-1', 'completed', 'new-done-1', true),
        makeSubagentMsg('c-2', 'completed', 'new-done-2', true),
        makeTextMsg('m-3', 't3'),
        makeTextMsg('m-4', 't4'),
        makeTextMsg('m-5', 't5'),
        makeTextMsg('m-6', 't6'),
        makeTextMsg('m-7', 't7'),
      ];

      // 唤醒触发 syncForeground（首包返回 c-2，进入 batch2 挂起拉 c-1），紧接着 150ms 后发 dirtySessionIds invalidate
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => {
        useRemoteStore.getState().invalidateMessages(SID);
        await new Promise((r) => setTimeout(r, 220));
      });
      // 放行 batch2：即便期间触发了常规 invalidate refetch，c-1 续拉仍必须成功落地
      await act(async () => {
        batch2Defer.resolve({
          total: serverMessages.length,
          items: serverMessages.slice(-1),
          refreshed: [serverMessages.find((m) => m.id === 'c-1')!],
        });
        await new Promise((r) => setTimeout(r, 60));
      });

      expect(splitStep).toBe(2);
      expect(host.textContent).not.toContain('old-step-1');
      expect(host.textContent).not.toContain('old-step-2');
      expect(host.textContent).toContain('t7');
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it('Undo 后经共享 refetchRef 对账幸存前缀活跃子代理卡：携 refreshIds 合入终态并清旧 overlay', async () => {
    const SID = 's-undo-prefix-reconcile';
    const survivingOld = makeSubagentMsg('c-survive', 'in_progress', 'old survive line');
    const survivingDone = makeSubagentMsg('c-survive', 'completed', 'done survive line', true);
    let serverMessages: RemoteMessage[] = [
      { kind: 'user', id: 'u-1', turnId: 1, text: '第一问', createdAt: now },
      survivingOld,
      makeTextMsg('m-t1', '第一答', 1),
      makeTextMsg('m-t2', '补充一', 1),
      { kind: 'user', id: 'u-2', turnId: 2, text: '要撤回的第二问', createdAt: now + 5 },
      makeTextMsg('m-t3', '第二答', 2),
    ];

    useRemoteStore.setState({
      connState: 'ready',
      deviceToken: 'token',
      sessionsLoaded: true,
      sessions: [
        { id: SID, title: 'Undo对账', engine: 'antigravity', status: 'idle', cwd: '/repo', updatedAt: now, createdAt: now } as never,
      ],
      digests: {},
      approvals: [],
      notifications: [],
      races: [],
      settings: undefined,
      toast: null,
      queues: {},
      messagesInvalidated: {},
      streamBySession: {},
      thinkingBySession: {},
      dispatching: {},
      runtimeBySession: {},
      taskProgressByKey: applyTaskProgressEvent(
        {},
        { sessionId: SID, messageId: 'c-survive', status: 'in_progress', line: 'stale survive overlay' },
        now - 10_000,
      ),
      archivedLoaded: true,
      archivedSessions: [],
    });

    const tailCalls: TailCallParams[] = [];
    callMock.mockClear();
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'session.getMessagesTail') {
        const p = (params ?? {}) as TailCallParams;
        tailCalls.push(p);
        const limit = Math.max(1, p.limit ?? 80);
        const tail = serverMessages.slice(-limit);
        const tailIds = new Set(tail.map((m) => m.id));
        const refreshed = Array.isArray(p.refreshIds)
          ? p.refreshIds
              .filter((id) => !tailIds.has(id))
              .map((id) => serverMessages.find((m) => m.id === id))
              .filter((m): m is RemoteMessage => Boolean(m))
              .filter((m) => !p.refreshSettledOnly || !(m.kind === 'tool_call' && m.status === 'in_progress'))
          : undefined;
        return Promise.resolve({
          total: serverMessages.length,
          items: tail,
          ...(refreshed !== undefined ? { refreshed } : {}),
        });
      }
      if (method === 'session.undoPreview') return Promise.resolve({ files: [], unattributed: 0 });
      if (method === 'session.undo') {
        // 桌面端撤回 u-2 并将幸存的前缀子代理 c-survive 结算为 completed
        serverMessages = [
          { kind: 'user', id: 'u-1', turnId: 1, text: '第一问', createdAt: now },
          survivingDone,
          makeTextMsg('m-t1', '第一答', 1),
          makeTextMsg('m-t2', '补充一', 1),
        ];
        return Promise.resolve({ text: '要撤回的第二问' });
      }
      return Promise.resolve({});
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<SessionPage sessionId={SID} />);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 80));
      });
      // 将页长压到 2，使撤回后尾窗只含 [m-t1, m-t2]，c-survive 落入 prefix
      learnPageBytes(SID, 4, [{ text: 'x'.repeat(4_000_000) }]);
      expect(host.textContent).toContain('stale survive overlay');

      const beforeUndoCalls = tailCalls.length;
      // 触发 u-2 的长按菜单（useLongPress）-> 回退到此处 -> 确认回退
      const u2Bubble = host.querySelector<HTMLElement>('[data-msg-id="u-2"]');
      expect(u2Bubble).not.toBeNull();
      const u2Divs = Array.from(u2Bubble!.querySelectorAll<HTMLElement>('div')).filter(
        (d) => d.textContent === '要撤回的第二问',
      );
      const u2TextEl = u2Divs[u2Divs.length - 1] ?? u2Bubble!;
      await act(async () => {
        u2TextEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        await new Promise((r) => setTimeout(r, 420));
        u2TextEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });
      const undoMenuBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('回退到此处'),
      );
      expect(undoMenuBtn).toBeDefined();
      await act(async () => {
        undoMenuBtn!.click();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 40));
      });
      const confirmUndoBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('确认回退'),
      );
      expect(confirmUndoBtn).toBeDefined();
      await act(async () => {
        confirmUndoBtn!.click();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 120));
      });

      const undoRefetch = tailCalls.slice(beforeUndoCalls).find((c) => c.refreshIds?.includes('c-survive'));
      expect(undoRefetch).toBeDefined();
      expect(undoRefetch!.limit).toBe(2);
      expect(useRemoteStore.getState().taskProgressByKey[taskProgressKey(SID, 'c-survive')]).toBeUndefined();
      expect(host.textContent).not.toContain('stale survive overlay');
      expect(host.textContent).not.toContain('old survive line');
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it('startInitialLoad 在途发生后台唤醒写入新 dirtyCutoff 时，不误剪在途到达的终态 overlay 也不误消费新水位', async () => {
    const SID = 'sess-init-cutoff';
    const liveCard = makeSubagentMsg('c-init-live', 'in_progress', 'still running at T=1010');
    const tailDefer = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();

    useRemoteStore.setState({
      connState: 'ready',
      sessions: [
        { id: SID, title: '初拉在途唤醒', engine: 'antigravity', status: 'running', cwd: '/repo', updatedAt: now, createdAt: now } as never,
      ],
      digests: {},
      approvals: [],
      notifications: [],
      races: [],
      settings: undefined,
      toast: null,
      queues: {},
      messagesInvalidated: {},
      streamBySession: {},
      thinkingBySession: {},
      dispatching: {},
      runtimeBySession: {},
      taskProgressByKey: {},
      archivedLoaded: true,
      archivedSessions: [],
    });

    callMock.mockClear();
    callMock.mockImplementation((method: string) => {
      if (method === 'session.getMessagesTail') return tailDefer.promise;
      return Promise.resolve({});
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<SessionPage sessionId={SID} />);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      // startInitialLoad 已发出但尚未返回：期间切后台再回前台，收到 T=1400 终态 overlay 并写入 T=1600 脏水位
      const tOverlay = now + 1400;
      const tWake = now + 1600;
      act(() => {
        useRemoteStore.setState({
          taskProgressByKey: applyTaskProgressEvent(
            {},
            { sessionId: SID, messageId: 'c-init-live', status: 'completed', line: 'finished in flight' },
            tOverlay,
          ),
        });
      });
      testDirtyCutoffs.set(SID, tWake);

      // 此时较早发出的首屏尾窗返回 T=1010 旧快照（c-init-live 仍为 in_progress）
      await act(async () => {
        tailDefer.resolve({
          total: 2,
          items: [
            { kind: 'user', id: 'u-init', turnId: 1, text: '首问', createdAt: now },
            liveCard,
          ],
        });
        await new Promise((r) => setTimeout(r, 60));
      });

      // 首屏初拉不得用 T=1600 剪掉 T=1400 已到达的终态 overlay，也不得消费 T=1600 脏水位
      const ov = useRemoteStore.getState().taskProgressByKey[taskProgressKey(SID, 'c-init-live')];
      expect(ov).toMatchObject({ status: 'completed', updatedAt: tOverlay });
      expect(testDirtyCutoffs.get(SID)).toBe(tWake);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
