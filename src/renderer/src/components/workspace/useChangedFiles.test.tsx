// @vitest-environment jsdom
/**
 * 桌面变更条刷新闭环：
 *  1) 主进程 `session.changesInvalidated` IPC 经 chatStore 唯一入口 `refreshSessionChanges` 驱动重取；
 *  2) useChangedFiles 不再依赖 useRaceStore，赛马/XAgent/后台子代理归并统一由服务端失效事件驱动。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionChangeEntry } from '@shared/ipc';
import { useChatStore } from '../../store/chatStore';
import { bumpFileToolTick } from '../../store/fileToolTick';
import { useChangedFiles } from './useChangedFiles';

type Bridge = Record<string, unknown>;

const SID = 'sess-changes-invalidated-test';
const ENTRY: SessionChangeEntry = {
  path: '/repo/src/main/a.ts',
  name: 'a.ts',
  adds: 1,
  dels: 0,
  status: 'modified',
  sessions: 1,
  confidence: 'confirmed',
};

describe('useChangedFiles · session.changesInvalidated 统一刷新', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(() => {
    useChatStore.setState({
      sessions: [
        {
          id: SID,
          engine: 'codex',
          title: 'changes test',
          cwd: '/repo',
          chatMode: 'work',
          modelId: 'gpt-5',
          permissionMode: 'default',
          planMode: false,
          status: 'idle',
          createdAt: 1,
          updatedAt: 1,
          pinned: false,
        } as never,
      ],
      activeSessionId: SID,
      ui: { [SID]: { hydrated: true, messages: [], models: { current: '', available: [] } } } as never,
      changesRefreshTick: {},
    } as never);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = undefined;
    }
    container?.remove();
    container = undefined;
    delete (window as unknown as { cyberslots?: Bridge }).cyberslots;
  });

  it('收到 session.changesInvalidated 后走 store 唯一入口 refreshSessionChanges 重拉并更新清单', async () => {
    const invalidatedSubs = new Set<(payload: { sessionId: string }) => void>();
    let listCalls = 0;
    const list = vi.fn(async (): Promise<SessionChangeEntry[]> => {
      listCalls += 1;
      return listCalls === 1 ? [] : [ENTRY];
    });
    const base: Bridge = {
      sessionList: async () => useChatStore.getState().sessions,
      settingsGet: async () => ({ language: 'zh', browserUse: { enabled: false }, computerUse: false }),
      outboxLoad: async () => ({}),
      sessionChangesList: list,
      onSessionChangesInvalidated: (cb: (payload: { sessionId: string }) => void) => {
        invalidatedSubs.add(cb);
        return () => {
          invalidatedSubs.delete(cb);
        };
      },
    };
    (window as unknown as { cyberslots?: Bridge }).cyberslots = new Proxy(base, {
      get(target, prop) {
        if (typeof prop !== 'string') return undefined;
        if (prop in target) return target[prop as keyof Bridge];
        return prop.startsWith('on') ? () => () => {} : async () => undefined;
      },
    });
    await act(async () => {
      await useChatStore.getState().init();
    });
    // 桌面端只有 chatStoreCatalogInit 这一处全局 IPC 订阅入口
    expect(invalidatedSubs.size).toBe(1);

    let latest: ReturnType<typeof useChangedFiles> | undefined;
    function Probe(): JSX.Element {
      latest = useChangedFiles(SID);
      return <div data-count={latest.entries.length}>{latest.entries.map((e) => e.name).join(',')}</div>;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<Probe />);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(list).toHaveBeenCalled();
    expect(latest?.entries).toEqual([]);
    // useChangedFiles 不再自行注册 IPC 监听（避免 Composer/RightDock 多实例重复回调）
    expect(invalidatedSubs.size).toBe(1);

    const callsBefore = list.mock.calls.length;
    await act(async () => {
      // 模拟主进程 IPC 推送到所有订阅者（真实场景只有 store 主订阅者一处）
      for (const cb of [...invalidatedSubs]) cb({ sessionId: SID });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(useChatStore.getState().changesRefreshTick[SID]).toBe(1);
    expect(list.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(latest?.entries.map((e) => e.name)).toEqual(['a.ts']);
  });

  it('进入早已 idle 的历史会话仅拉 1 次，不触发 900ms/1800ms 冗余补拉；busy->idle 仍触发扫尾补拉', async () => {
    vi.useFakeTimers();
    try {
      const idleSid = 'sess-idle-nav-no-burst';
      const list = vi.fn(async (): Promise<SessionChangeEntry[]> => []);
      (window as unknown as { cyberslots?: Bridge }).cyberslots = {
        sessionChangesList: list,
      };
      useChatStore.setState({
        sessions: [
          {
            id: idleSid,
            engine: 'codex',
            title: 'idle history',
            cwd: '/repo',
            chatMode: 'work',
            modelId: 'gpt-5',
            permissionMode: 'default',
            planMode: false,
            status: 'idle',
            createdAt: 1,
            updatedAt: 1,
            pinned: false,
          } as never,
        ],
        activeSessionId: idleSid,
        ui: { [idleSid]: { hydrated: true, messages: [], models: { current: '', available: [] } } } as never,
        changesRefreshTick: {},
      } as never);

      function Probe({ sid }: { sid: string }): JSX.Element {
        const res = useChangedFiles(sid);
        return <div data-count={res.entries.length} />;
      }
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root!.render(<Probe sid={idleSid} />);
        await Promise.resolve();
      });
      expect(list).toHaveBeenCalledTimes(1);

      // 推进超过 1800ms：进入早已 idle 的历史会话绝不补发 900ms/1800ms 两次冗余请求
      await act(async () => {
        vi.advanceTimersByTime(2500);
        await Promise.resolve();
      });
      expect(list).toHaveBeenCalledTimes(1);

      // 模拟同会话开始执行并转回 idle：busy->idle 必须保留扫尾补拉
      await act(async () => {
        useChatStore.setState((s) => ({
          sessions: s.sessions.map((m) => (m.id === idleSid ? { ...m, status: 'running' as const } : m)),
        }));
        await Promise.resolve();
      });
      await act(async () => {
        useChatStore.setState((s) => ({
          sessions: s.sessions.map((m) => (m.id === idleSid ? { ...m, status: 'idle' as const } : m)),
        }));
        await Promise.resolve();
      });
      const callsAtIdle = list.mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(2000);
        await Promise.resolve();
      });
      expect(list.mock.calls.length).toBeGreaterThan(callsAtIdle);

      // 首次挂载 status='starting' 的会话不应被误判为同会话 wasBusy 而排程冗余 settle 重试
      const startingSid = 'sess-starting-initial-no-burst';
      const callsBeforeSwitch = list.mock.calls.length;
      await act(async () => {
        useChatStore.setState((s) => ({
          sessions: [
            ...s.sessions,
            {
              id: startingSid,
              engine: 'codex',
              title: 'starting session',
              cwd: '/repo',
              chatMode: 'work',
              modelId: 'gpt-5',
              permissionMode: 'default',
              planMode: false,
              status: 'starting' as const,
              createdAt: 1,
              updatedAt: 1,
              pinned: false,
            } as never,
          ],
          ui: { ...s.ui, [startingSid]: { hydrated: true, messages: [], models: { current: '', available: [] } } } as never,
        }));
      });
      await act(async () => {
        root!.unmount();
        root = createRoot(container!);
        root.render(<Probe sid={startingSid} />);
        await Promise.resolve();
      });
      expect(list.mock.calls.length).toBe(callsBeforeSwitch + 1);
      await act(async () => {
        vi.advanceTimersByTime(2500);
        await Promise.resolve();
      });
      expect(list.mock.calls.length).toBe(callsBeforeSwitch + 1);

      // running 会话期间连续文件工具完成（fileToolTick 递增）：每次只直发 1 次，不额外挂 [900ms, 1800ms] 重试风暴。
      const runningSid = 'sess-running-no-settle-storm';
      await act(async () => {
        useChatStore.setState((s) => ({
          sessions: [
            ...s.sessions,
            {
              id: runningSid,
              engine: 'codex',
              title: 'running session',
              cwd: '/repo',
              chatMode: 'work',
              modelId: 'gpt-5',
              permissionMode: 'default',
              planMode: false,
              status: 'running' as const,
              createdAt: 1,
              updatedAt: 1,
              pinned: false,
            } as never,
          ],
          ui: { ...s.ui, [runningSid]: { hydrated: true, messages: [], models: { current: '', available: [] } } } as never,
        }));
      });
      const callsBeforeRunningMount = list.mock.calls.length;
      await act(async () => {
        root!.unmount();
        root = createRoot(container!);
        root.render(<Probe sid={runningSid} />);
        await Promise.resolve();
      });
      expect(list.mock.calls.length).toBe(callsBeforeRunningMount + 1);

      // 模拟 running 期间完成一个写文件工具（经 fileToolTick 递增驱动刷新）
      await act(async () => {
        bumpFileToolTick(runningSid);
        await Promise.resolve();
      });
      const callsAfterToolTick = list.mock.calls.length;
      expect(callsAfterToolTick).toBe(callsBeforeRunningMount + 2);
      // 推进 2500ms：running 期间不再叠加 900ms/1800ms settle 重试。
      await act(async () => {
        vi.advanceTimersByTime(2500);
        await Promise.resolve();
      });
      expect(list.mock.calls.length).toBe(callsAfterToolTick);

      // 回合由 running 转 idle 后，必须恢复 [900ms, 1800ms] 扫尾补拉。
      await act(async () => {
        useChatStore.setState((s) => ({
          sessions: s.sessions.map((m) => (m.id === runningSid ? { ...m, status: 'idle' as const } : m)),
        }));
        await Promise.resolve();
      });
      const callsAtRunningIdle = list.mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(2000);
        await Promise.resolve();
      });
      expect(list.mock.calls.length).toBeGreaterThan(callsAtRunningIdle);
    } finally {
      vi.useRealTimers();
    }
  });
});
