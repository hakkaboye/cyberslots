// @vitest-environment jsdom
/**
 * App.tsx `web:sync-sessions` 拓扑签名去重回归测试：
 * - 冷启动空 `sessions: []` 不下发空对账（避免误删待恢复浏览器标签组）；
 * - 任意会话的 status / updatedAt / title / unread / pinned / 数组重排不触发重复 IPC；
 * - 新增 / 删除（含删空至 []）/ 归档切换 / cwd 变更必触发对账；
 * - IPC 瞬态失败仅在签名未前进时回滚，下次 sessions 变更可干净重试，且过期失败不覆盖更新后的成功签名。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, EngineMap, SessionMeta } from '@shared/types';
import App from './App';
import { useChatStore } from './store/chatStore';
import { useRaceStore } from './store/raceStore';
import { useSidebarLayoutStore } from './store/sidebarLayoutStore';

const roots: Root[] = [];

function baseSettings(): AppSettings {
  return {
    ...(useChatStore.getState().settings as AppSettings),
    language: 'zh',
    themeMode: 'dark',
    workspaces: [],
    engineOrder: ['codex', 'claude'],
    folderPickerMode: 'builtin',
    onboardingCompleted: true,
    errorRetry: { enabled: true, maxAttempts: 3, initialDelayMs: 1000, maxDelayMs: 60_000, jitterRatio: 0.2 },
  } as AppSettings;
}

function makeSession(overrides: Partial<SessionMeta> & Pick<SessionMeta, 'id'>): SessionMeta {
  return {
    engine: 'codex',
    title: '测试会话',
    createdAt: 1000,
    updatedAt: 1000,
    status: 'idle',
    cwd: '/repo/a',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    archived: false,
    ...overrides,
  };
}

function installWindowMocks(webSyncSessions: ReturnType<typeof vi.fn>): void {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });

  const noopUnsub = (): (() => void) => () => {};
  const bridge = new Proxy<Record<string, unknown>>(
    {
      platform: 'linux',
      webSyncSessions,
      systemThemeGet: vi.fn().mockResolvedValue(true),
      windowChromeState: vi.fn().mockResolvedValue({ focused: true, maximized: false }),
      notificationList: vi.fn().mockResolvedValue([]),
      raceList: vi.fn().mockResolvedValue([]),
      sessionList: vi.fn().mockResolvedValue([]),
      appUpdateGetState: vi.fn().mockResolvedValue({ status: 'idle', version: '1.1.0' }),
      providerQuota: vi.fn().mockResolvedValue([]),
      usageStats: vi.fn().mockResolvedValue({
        totals: { requests: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costPartial: false },
        byEngine: [],
        byModel: [],
        trend: [],
      }),
      engineConfigsSnapshot: vi.fn().mockResolvedValue({ engines: {} }),
      loginItemGet: vi.fn().mockResolvedValue({ openAtLogin: false }),
      contextMenuStatus: vi.fn().mockResolvedValue({ installed: false, supported: false }),
      deviceMetricsGet: vi.fn().mockResolvedValue(null),
      browserStatus: vi.fn().mockResolvedValue({ running: false }),
      computerStatus: vi.fn().mockResolvedValue({ running: false }),
      worktreeInspect: vi.fn().mockResolvedValue({ available: false, nonGitFolders: [] }),
      sessionChangesList: vi.fn().mockResolvedValue([]),
      sessionMessagesGet: vi.fn().mockResolvedValue([]),
    },
    {
      get(target, prop) {
        if (typeof prop !== 'string') return undefined;
        if (prop in target) return target[prop];
        if (prop.startsWith('on')) return () => noopUnsub;
        return vi.fn().mockResolvedValue(undefined);
      },
    },
  );
  (window as unknown as { cyberslots: unknown }).cyberslots = bridge;
}

async function mountApp(): Promise<void> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<App />);
  });
}

describe('App webSyncSessions topology dedupe', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useSidebarLayoutStore.setState({ sidebarWidth: 256, collapsedBranches: new Set(), groupVisibleLimits: {} });
    useRaceStore.setState({ activeRaceId: null, races: {}, setupOpen: false, tuneOpen: false });
    useChatStore.setState({
      init: vi.fn().mockResolvedValue(undefined),
      refreshEngineConfigs: vi.fn().mockResolvedValue(undefined),
      sessions: [],
      activeSessionId: null,
      homeView: 'new-session',
      sidebarCollapsed: true,
      sidebarSearchOpen: false,
      shellView: null,
      settings: baseSettings(),
      engineAvailability: { codex: true, claude: true } as EngineMap<boolean>,
    });
  });

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('skips cold-start empty sessions, ignores non-topology updates and reordering, and syncs on add/archive/cwd/remove', async () => {
    const webSyncSessions = vi.fn().mockResolvedValue(undefined);
    installWindowMocks(webSyncSessions);

    await mountApp();
    // Cold-start empty list must NOT push [].
    expect(webSyncSessions).not.toHaveBeenCalled();

    const s1 = makeSession({ id: 's-1', cwd: '/repo/a', archived: false });
    const s2 = makeSession({ id: 's-2', cwd: '/repo/b', archived: false });

    await act(async () => {
      useChatStore.setState({ sessions: [s1, s2] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(1);
    expect(webSyncSessions).toHaveBeenLastCalledWith([
      { id: 's-1', root: '/repo/a', archived: false },
      { id: 's-2', root: '/repo/b', archived: false },
    ]);

    // Non-topology changes: status, updatedAt, title, unread, pinned, modelId, and array reordering (e.g. family timestamp sort).
    await act(async () => {
      useChatStore.setState({
        sessions: [
          { ...s2, status: 'running', updatedAt: 5000, title: '新标题', unread: true, pinned: true, modelId: 'gpt-5' },
          { ...s1, status: 'awaiting', updatedAt: 4000, title: '变更标题' },
        ],
      });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(1);

    // Adding a session triggers sync.
    const s3 = makeSession({ id: 's-3', cwd: '', archived: false });
    await act(async () => {
      useChatStore.setState({ sessions: [s1, s2, s3] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(2);
    expect(webSyncSessions).toHaveBeenLastCalledWith([
      { id: 's-1', root: '/repo/a', archived: false },
      { id: 's-2', root: '/repo/b', archived: false },
      { id: 's-3', root: '', archived: false },
    ]);

    // Archiving a session triggers sync.
    await act(async () => {
      useChatStore.setState({ sessions: [{ ...s1, archived: true }, s2, s3] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(3);
    expect(webSyncSessions).toHaveBeenLastCalledWith([
      { id: 's-1', root: '/repo/a', archived: true },
      { id: 's-2', root: '/repo/b', archived: false },
      { id: 's-3', root: '', archived: false },
    ]);

    // Changing cwd triggers sync.
    await act(async () => {
      useChatStore.setState({ sessions: [{ ...s1, archived: true }, { ...s2, cwd: '/repo/b-moved' }, s3] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(4);
    expect(webSyncSessions).toHaveBeenLastCalledWith([
      { id: 's-1', root: '/repo/a', archived: true },
      { id: 's-2', root: '/repo/b-moved', archived: false },
      { id: 's-3', root: '', archived: false },
    ]);

    // Removing sessions triggers sync (including removing down to empty list after initial sync).
    await act(async () => {
      useChatStore.setState({ sessions: [s3] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(5);
    expect(webSyncSessions).toHaveBeenLastCalledWith([{ id: 's-3', root: '', archived: false }]);

    await act(async () => {
      useChatStore.setState({ sessions: [] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(6);
    expect(webSyncSessions).toHaveBeenLastCalledWith([]);
  });

  it('retries after transient IPC failure only when signature has not advanced', async () => {
    let rejectFirst!: (err: Error) => void;
    const webSyncSessions = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_res, rej) => {
            rejectFirst = rej;
          }),
      )
      .mockResolvedValue(undefined);
    installWindowMocks(webSyncSessions);

    await mountApp();
    const s1 = makeSession({ id: 's-1', cwd: '/repo/a' });

    await act(async () => {
      useChatStore.setState({ sessions: [s1] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(1);

    // Reject first call; signature rolls back so next sessions update retries even without topology change.
    await act(async () => {
      rejectFirst(new Error('transient startup ipc error'));
      await Promise.resolve();
    });

    await act(async () => {
      useChatStore.setState({ sessions: [{ ...s1, updatedAt: 2000 }] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(2);

    // After success, further non-topology updates are deduped again.
    await act(async () => {
      useChatStore.setState({ sessions: [{ ...s1, updatedAt: 3000, status: 'running' }] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(2);

    // Stale failure from an older topology must NOT clobber a newer successful sync.
    let rejectStale!: (err: Error) => void;
    webSyncSessions
      .mockImplementationOnce(
        () =>
          new Promise<void>((_res, rej) => {
            rejectStale = rej;
          }),
      )
      .mockResolvedValue(undefined);

    const s2 = makeSession({ id: 's-2', cwd: '/repo/b' });
    const s3 = makeSession({ id: 's-3', cwd: '/repo/c' });

    await act(async () => {
      useChatStore.setState({ sessions: [s1, s2] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(3);

    await act(async () => {
      useChatStore.setState({ sessions: [s1, s2, s3] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(4);

    await act(async () => {
      rejectStale(new Error('stale rejection'));
      await Promise.resolve();
    });

    // Non-topology change on [s1, s2, s3] must still stay deduped (newer sig preserved).
    await act(async () => {
      useChatStore.setState({ sessions: [s1, s2, { ...s3, title: 'renamed' }] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(4);
  });

  it('distinguishes delimiter-bearing cwd/id topologies and rolls back failed empty-list sync cleanly', async () => {
    let rejectEmpty!: (err: Error) => void;
    const webSyncSessions = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(
        () =>
          new Promise<void>((_res, rej) => {
            rejectEmpty = rej;
          }),
      )
      .mockResolvedValue(undefined);
    installWindowMocks(webSyncSessions);

    await mountApp();

    // Delimiter collision resistance: NUL / newline in id or cwd cannot alias another topology.
    await act(async () => {
      useChatStore.setState({ sessions: [makeSession({ id: 'a\0b', cwd: 'c' })] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(1);

    await act(async () => {
      useChatStore.setState({ sessions: [makeSession({ id: 'a', cwd: 'b\0c' })] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(2);

    await act(async () => {
      useChatStore.setState({ sessions: [makeSession({ id: 'a', cwd: 'b\nc' })] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(3);

    // Deleting last session down to [] fails -> rolls back to previous non-null signature and retries [].
    await act(async () => {
      useChatStore.setState({ sessions: [] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(4);
    expect(webSyncSessions).toHaveBeenLastCalledWith([]);

    await act(async () => {
      rejectEmpty(new Error('empty sync failed'));
      await Promise.resolve();
    });

    await act(async () => {
      useChatStore.setState({ sessions: [] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(5);
    expect(webSyncSessions).toHaveBeenLastCalledWith([]);

    // Once [] sync succeeds (sig=''), subsequent empty sessions updates remain deduped.
    await act(async () => {
      useChatStore.setState({ sessions: [] });
    });
    expect(webSyncSessions).toHaveBeenCalledTimes(5);
  });
});
