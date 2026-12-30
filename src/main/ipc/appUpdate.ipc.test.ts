/**
 * appUpdate.ipc 的 Electron 边界单测：`net.request` 302 回退。
 * 重点钉住「从 redirect 事件参数取地址」，而不是 Electron 已声明不可靠的
 * `net.fetch` Response.url；同时覆盖无正式版、网络错误与超时中止。
 */
import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { IPC } from '@shared/ipc';
import { APP_UPDATE_REQUEST_TIMEOUT_MS, AppUpdateService } from '../app/appUpdate';
import { StarPromptService } from '../app/starPrompt';
import {
  registerAppUpdateIpc,
  registerStarPromptIpc,
  resolveLatestTagWithNetRequest,
  type AppUpdateNetRequestFactory,
} from './appUpdate.ipc';

const captured = vi.hoisted(() => ({
  appEvents: new Map<string, (...args: unknown[]) => unknown>(),
  ipcHandlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  windows: [] as Array<{
    isDestroyed: () => boolean;
    isVisible: () => boolean;
    isMinimized: () => boolean;
    isFocused: () => boolean;
    webContents: { id: number; isLoading: () => boolean; isDestroyed: () => boolean; send: ReturnType<typeof vi.fn> };
  }>,
  isPackaged: true,
}));

vi.mock('electron', () => ({
  app: {
    on: (event: string, listener: (...args: unknown[]) => unknown) => captured.appEvents.set(event, listener),
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp',
    getVersion: () => '1.0.2',
    get isPackaged() {
      return captured.isPackaged;
    },
    runningUnderARM64Translation: false,
  },
  BrowserWindow: { getAllWindows: () => captured.windows },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => captured.ipcHandlers.set(channel, fn),
    on: vi.fn(),
  },
  net: {},
  shell: { openExternal: vi.fn() },
}));
vi.mock('../log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const REPO = 'seeyaSisyphus/cyberslots';

function makeRequest(): EventEmitter & {
  abort: ReturnType<typeof vi.fn>;
  followRedirect: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
} {
  return Object.assign(new EventEmitter(), {
    abort: vi.fn(),
    followRedirect: vi.fn(),
    end: vi.fn(),
  });
}

function factoryFor(req: ReturnType<typeof makeRequest>): AppUpdateNetRequestFactory {
  return vi.fn(() => req) as unknown as AppUpdateNetRequestFactory;
}

afterEach(() => {
  captured.appEvents.get('will-quit')?.({});
  captured.appEvents.clear();
  captured.ipcHandlers.clear();
  captured.windows = [];
  captured.isPackaged = true;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('resolveLatestTagWithNetRequest', () => {
  it('从 redirect 事件的 redirectUrl 取 tag，并中止后续下载', async () => {
    const req = makeRequest();
    const factory = factoryFor(req);
    const pending = resolveLatestTagWithNetRequest(REPO, factory);
    expect(factory).toHaveBeenCalledWith({
      method: 'HEAD',
      url: `https://github.com/${REPO}/releases/latest`,
      redirect: 'manual',
      cache: 'no-store',
    });
    expect(req.end).toHaveBeenCalledTimes(1);

    req.emit('redirect', 302, 'HEAD', `https://github.com/${REPO}/releases/tag/v1.0.3`, {});
    await expect(pending).resolves.toBe('v1.0.3');
    expect(req.abort).toHaveBeenCalledTimes(1);
    expect(req.followRedirect).not.toHaveBeenCalled();
  });

  it('非 tag 跳转同步 follow；最终没有正式版返回 null', async () => {
    const req = makeRequest();
    const pending = resolveLatestTagWithNetRequest(REPO, factoryFor(req));
    req.emit('redirect', 302, 'HEAD', `https://github.com/${REPO}/releases`, {});
    expect(req.followRedirect).toHaveBeenCalledTimes(1);
    req.emit('response', { statusCode: 200 });
    await expect(pending).resolves.toBeNull();
    expect(req.abort).toHaveBeenCalledTimes(1);
  });

  it('网络错误原样拒绝（由 service 统一归类与静默）', async () => {
    const req = makeRequest();
    const pending = resolveLatestTagWithNetRequest(REPO, factoryFor(req));
    req.emit('error', new Error('socket closed'));
    await expect(pending).rejects.toThrow('socket closed');
  });

  it('只有 close、没有 response/error 时立即拒绝，不等满超时', async () => {
    const req = makeRequest();
    const pending = resolveLatestTagWithNetRequest(REPO, factoryFor(req));
    req.emit('close');
    await expect(pending).rejects.toThrow('closed before latest release tag resolved');
  });

  it('超时拒绝并 abort，防止挂起请求泄漏', async () => {
    vi.useFakeTimers();
    const req = makeRequest();
    const pending = resolveLatestTagWithNetRequest(REPO, factoryFor(req));
    const assertion = expect(pending).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(APP_UPDATE_REQUEST_TIMEOUT_MS);
    await assertion;
    expect(req.abort).toHaveBeenCalledTimes(1);
  });
});

describe('registerAppUpdateIpc 生命周期与主窗聚焦', () => {
  it('只在 will-quit dispose（before-quit 可被取消），聚焦/失焦只跟踪主渲染端', async () => {
    vi.useFakeTimers();
    const dispose = vi.spyOn(AppUpdateService.prototype, 'dispose');
    const noteFocus = vi.spyOn(AppUpdateService.prototype, 'noteFocus');
    const noteBlur = vi.spyOn(AppUpdateService.prototype, 'noteBlur');
    registerAppUpdateIpc({} as never);

    expect(captured.appEvents.has('before-quit')).toBe(false);
    expect(captured.appEvents.has('will-quit')).toBe(true);
    const getState = captured.ipcHandlers.get(IPC.appUpdateGet);
    expect(getState).toBeDefined();
    await getState!({ sender: { id: 42 } });

    const focus = captured.appEvents.get('browser-window-focus')!;
    const blur = captured.appEvents.get('browser-window-blur')!;
    focus({}, { webContents: { id: 99 }, isDestroyed: () => false });
    blur({}, { webContents: { id: 99 }, isDestroyed: () => false });
    focus({}, { webContents: { id: 42 }, isDestroyed: () => true });
    blur({}, { webContents: { id: 42 }, isDestroyed: () => true });
    expect(noteFocus).not.toHaveBeenCalled();
    expect(noteBlur).not.toHaveBeenCalled();

    focus({}, { webContents: { id: 42 }, isDestroyed: () => false });
    blur({}, { webContents: { id: 42 }, isDestroyed: () => false });
    expect(noteFocus).toHaveBeenCalledTimes(1);
    expect(noteBlur).toHaveBeenCalledTimes(1);

    captured.appEvents.get('will-quit')!({});
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

describe('registerStarPromptIpc 接线与生命周期', () => {
  it('注册全部 starPrompt IPC 通道（含 claimReveal/confirmReveal 与 quitFlush），并在 will-quit 释放', async () => {
    const dispose = vi.spyOn(StarPromptService.prototype, 'dispose');
    const flush = vi.spyOn(StarPromptService.prototype, 'flush');
    const quitFlushers: Array<() => Promise<void>> = [];

    registerStarPromptIpc({
      sessions: { list: () => [], metaOf: () => undefined, hasPendingWork: () => false },
      race: { list: () => [] },
      cron: { runningCount: () => 0 },
      registerQuitFlush: (fn: () => Promise<void>) => quitFlushers.push(fn),
    } as never);

    expect(captured.ipcHandlers.has(IPC.starPromptGet)).toBe(true);
    expect(captured.ipcHandlers.has(IPC.starPromptClaimReveal)).toBe(true);
    expect(captured.ipcHandlers.has(IPC.starPromptConfirmReveal)).toBe(true);
    expect(captured.ipcHandlers.has(IPC.starPromptOpen)).toBe(true);
    expect(captured.ipcHandlers.has(IPC.starPromptSnooze)).toBe(true);
    expect(captured.ipcHandlers.has(IPC.starPromptDismiss)).toBe(true);
    expect(captured.ipcHandlers.has(IPC.starPromptHideCard)).toBe(true);

    const state = (await captured.ipcHandlers.get(IPC.starPromptGet)!({ sender: { id: 7 } })) as {
      candidateReady: boolean;
      cardVisible: boolean;
      status: string;
      repoUrl: string;
    };
    expect(state.candidateReady).toBe(false);
    expect(state.cardVisible).toBe(false);
    expect(state.repoUrl).toBe('https://github.com/seeyaSisyphus/cyberslots');

    expect(quitFlushers).toHaveLength(1);
    await quitFlushers[0]!();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('isQuiet 覆盖主窗锁定/可见聚焦、sessions.hasPendingWork、xagent（含待确认回传）、race 与 cron；非打包态不落盘', async () => {
    let busySession = false;
    let xagentBusy = false;
    let askReturns = 0;
    let activeRace = false;
    let runningCron = 0;
    let focused = true;
    let minimized = false;
    let visible = true;
    let capturedOptions: { isQuiet: () => boolean; canPrompt: () => boolean; canPersist?: () => boolean } | undefined;

    const protoSpy = vi.spyOn(StarPromptService.prototype, 'getState').mockImplementation(async function (this: unknown) {
      capturedOptions = (this as { ports: typeof capturedOptions }).ports;
      return { candidateReady: false, cardVisible: false, status: 'pending', repoUrl: `https://github.com/${REPO}` };
    });

    captured.windows = [
      {
        isDestroyed: () => false,
        isVisible: () => visible,
        isMinimized: () => minimized,
        isFocused: () => focused,
        webContents: { id: 42, isLoading: () => false, isDestroyed: () => false, send: vi.fn() },
      },
      {
        isDestroyed: () => false,
        isVisible: () => true,
        isMinimized: () => false,
        isFocused: () => true,
        webContents: { id: 99, isLoading: () => false, isDestroyed: () => false, send: vi.fn() },
      },
    ];
    captured.isPackaged = false;

    registerStarPromptIpc({
      sessions: {
        list: () => [{ id: 's1', status: 'idle' }],
        metaOf: () => undefined,
        hasPendingWork: () => busySession,
      },
      xagent: {
        hasActiveTasksForParent: () => xagentBusy,
        hasPendingAutoReturn: () => false,
        countPendingAskReturns: () => askReturns,
      },
      race: { list: () => (activeRace ? [{ stage: 'planning' }] : []) },
      cron: { runningCount: () => runningCron },
    } as never);

    await captured.ipcHandlers.get(IPC.starPromptGet)!({ sender: { id: 42 } });
    // 存活期间辅助弹窗（id=99）不得抢占主窗 primarySenderId
    await captured.ipcHandlers.get(IPC.starPromptGet)!({ sender: { id: 99 } });

    expect(capturedOptions).toBeDefined();
    expect(capturedOptions!.canPrompt()).toBe(false);
    expect(capturedOptions!.canPersist?.()).toBe(false);
    expect(capturedOptions!.isQuiet()).toBe(true);

    // 若辅助窗抢占成功，主窗失焦时这里会误返回 true
    focused = false;
    expect(capturedOptions!.isQuiet()).toBe(false);
    focused = true;

    minimized = true;
    expect(capturedOptions!.isQuiet()).toBe(false);
    minimized = false;

    visible = false;
    expect(capturedOptions!.isQuiet()).toBe(false);
    visible = true;

    busySession = true;
    expect(capturedOptions!.isQuiet()).toBe(false);
    busySession = false;

    xagentBusy = true;
    expect(capturedOptions!.isQuiet()).toBe(false);
    xagentBusy = false;

    askReturns = 1;
    expect(capturedOptions!.isQuiet()).toBe(false);
    askReturns = 0;

    activeRace = true;
    expect(capturedOptions!.isQuiet()).toBe(false);
    activeRace = false;

    runningCron = 1;
    expect(capturedOptions!.isQuiet()).toBe(false);

    protoSpy.mockRestore();
  });
});
