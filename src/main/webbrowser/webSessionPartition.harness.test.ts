import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { openExternalMock } = vi.hoisted(() => ({ openExternalMock: vi.fn().mockResolvedValue(undefined) }));
vi.mock('electron', () => ({
  BrowserWindow: class {},
  dialog: {},
  screen: {},
  session: {},
  shell: { openExternal: openExternalMock },
}));

import { configureHarnessIsolation } from '../devHarness/isolationPolicy';
import type { WebGroup, WebTab } from './webBrowserTypes';
import { blockWebNavigation, executeWindowOpen, trackGuestPopup } from './webSessionPartition';

let root = '';
let sandbox = '';
let defaultAppDescriptor: PropertyDescriptor | undefined;

function makeGroup(): WebGroup {
  return {
    sessionId: 's-harness',
    root: sandbox,
    partition: 'persist:test',
    epoch: 1,
    tabs: [],
    activeTabId: 't1',
    tabSeq: 1,
    dockRect: null,
    dockCssRect: null,
    visible: false,
    narrowViewport: false,
    viewportPreset: 'adaptive',
    debugWatchWanted: false,
    popped: false,
    popup: null,
    popupOverlayOpen: false,
    popupGuests: new Set(),
    permDecisions: new Map(),
    annotations: [],
  };
}

function makeTab(): WebTab {
  return {
    id: 't1',
    owner: 'user',
    sessionId: 's-harness',
    view: null,
    frozen: false,
    keepAlive: true,
    zeroMounted: false,
    status: 'ready',
    url: 'http://127.0.0.1:41234/',
    title: 'fixture',
    ownership: 'local',
    annotating: false,
    recording: false,
    recordPaused: false,
    recordSteps: [],
    recordStartedAt: 0,
    recordPausedAt: 0,
    recordPausedMs: 0,
    recordDrainUntil: 0,
    recordSignals: [],
    recordCropDirs: new Set(),
    recordStopSeq: 0,
    agentInputUntil: 0,
  } as unknown as WebTab;
}

class FakeWebContents extends EventEmitter {
  setWindowOpenHandler = vi.fn();
  getURL = () => 'http://127.0.0.1:41234/';
}

class FakeGuestWin extends EventEmitter {
  webContents = new FakeWebContents();
  isDestroyed = () => false;
  isVisible = () => true;
  showInactive = vi.fn();
}

beforeEach(() => {
  openExternalMock.mockClear();
  defaultAppDescriptor = Object.getOwnPropertyDescriptor(process, 'defaultApp');
  Object.defineProperty(process, 'defaultApp', { value: true, configurable: true, writable: true });
  vi.stubEnv('CS_TEST_HARNESS', '1');
  root = mkdtempSync(join(tmpdir(), 'cs-web-harness-'));
  sandbox = join(root, 'sandboxes');
  configureHarnessIsolation({ bootId: 'boot-web-test', profileDir: root, sandboxDir: sandbox });
});

afterEach(() => {
  if (defaultAppDescriptor) Object.defineProperty(process, 'defaultApp', defaultAppDescriptor);
  else Reflect.deleteProperty(process, 'defaultApp');
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('webSessionPartition Harness 离线导航守卫', () => {
  it('离线 Harness 下拒绝 open-external；非 Harness 保持调用 shell.openExternal', () => {
    const g = makeGroup();
    const args = {
      g,
      d: { kind: 'open-external' as const, url: 'mailto:test@example.com' },
      loadTabUrl: vi.fn(),
      newTab: vi.fn(),
      sessionFor: vi.fn(),
    };
    expect(executeWindowOpen(args)).toEqual({ action: 'deny' });
    expect(openExternalMock).not.toHaveBeenCalled();

    vi.stubEnv('CS_TEST_HARNESS', '0');
    expect(executeWindowOpen(args)).toEqual({ action: 'deny' });
    expect(openExternalMock).toHaveBeenCalledWith('mailto:test@example.com');
  });

  it('trackGuestPopup 在 Harness 下同时拦截 will-navigate / will-redirect / will-frame-navigate 越界跳转', () => {
    const g = makeGroup();
    const tab = makeTab();
    const win = new FakeGuestWin();
    const blockSpy = vi.fn((_grp: WebGroup, url: string) => url.includes('evil.example'));

    trackGuestPopup({
      g,
      win: win as unknown as Electron.BrowserWindow,
      activeTab: () => tab,
      cfg: () => ({ ownershipRules: [] }) as never,
      tabLimit: () => 20,
      blockFileNavigation: blockSpy,
      executeWindowOpen: () => ({ action: 'deny' }),
    });

    const preventNav = vi.fn();
    win.webContents.emit('will-navigate', { url: 'https://evil.example/', preventDefault: preventNav });
    expect(preventNav).toHaveBeenCalledTimes(1);

    const preventRedir = vi.fn();
    win.webContents.emit('will-redirect', { url: 'https://evil.example/bounce', preventDefault: preventRedir });
    expect(preventRedir).toHaveBeenCalledTimes(1);

    const preventFrameBlocked = vi.fn();
    win.webContents.emit('will-frame-navigate', { url: 'https://evil.example/embed', preventDefault: preventFrameBlocked });
    expect(preventFrameBlocked).toHaveBeenCalledTimes(1);

    const preventFrameAllowed = vi.fn();
    win.webContents.emit('will-frame-navigate', { url: 'http://127.0.0.1:41234/frame', preventDefault: preventFrameAllowed });
    expect(preventFrameAllowed).not.toHaveBeenCalled();
  });

  it('blockWebNavigation 在离线 Harness 下拦外链、放回环、仍拦非文档本地文件', () => {
    const g = makeGroup();
    const tab = makeTab();
    const pushState = vi.fn();

    expect(blockWebNavigation(g, 'https://example.com/', pushState, tab)).toBe(true);
    expect(tab.status).toBe('error');
    expect(tab.errorText).toBe('Blocked by Harness isolation policy');
    expect(pushState).toHaveBeenCalledTimes(1);

    tab.status = 'ready';
    expect(blockWebNavigation(g, 'http://127.0.0.1:41234/ok.html', pushState, tab)).toBe(false);
    expect(tab.status).toBe('ready');

    const mdUrl = `file://${join(sandbox, 'note.md').replace(/\\/g, '/')}`;
    expect(blockWebNavigation(g, mdUrl, pushState, tab)).toBe(true);
    expect(tab.status).toBe('error');
    expect(tab.errorText).not.toBe('Blocked by Harness isolation policy');
  });
});
