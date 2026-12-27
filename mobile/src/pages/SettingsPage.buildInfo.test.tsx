/**
 * @vitest-environment jsdom
 *
 * 手机端设置页「设备与主机信息」回归（用户诉求：分不清自己跑的是本地构建还是 Release、版本号是多少）：
 * - 手机端版本号 / 构建时间 / 构建来源（本地构建 vs Release）可见；
 * - 桌面主机的版本号 / 构建时间 / 构建来源来自 hostInfo；旧桌面缺省时整行不渲染、也不伪造来源；
 * - 构建时间按手机本地时区格式化（契约 52），不是原始 ISO 串。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 构建期 define 注入的常量（vitest 不带 define）：必须早于模块加载 —— buildInfo 在模块级读取。
vi.hoisted(() => {
  Object.assign(globalThis, {
    __BUILD_AT__: '2026-12-25T07:24:22.000Z',
    __APP_VERSION__: '1.3.3',
    __BUILD_CHANNEL__: 'local',
  });
});

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);
vi.mock('../hooks/useAutoUpdate', () => ({ useAutoUpdate: () => ({ checking: false, checkNow: vi.fn() }) }));
vi.mock('../components/PushSettings', () => ({ PushSettings: () => null }));
vi.mock('../components/PushDeviceManager', () => ({ PushDeviceManager: () => null }));

import SettingsPage, { resetSettingsBrowseStateForTest } from './SettingsPage';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import { MOBILE_BUILD_INFO } from '../buildInfo';

function baseSettings(): never {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['codex'],
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: false, mode: 'auto' },
    computerUse: false,
    computerUseMode: 'foreground',
    engineTurnTimeoutMin: 0,
    engineDefaults: {},
    displayCurrency: 'usd',
    cnyRate: 7.2,
    mobileTheme: 'dark',
    mobileLanguage: 'zh',
    codeCollapseThreshold: 20,
    htmlPreviewEnabled: true,
    htmlPreviewExternalResources: false,
    fullLoadRttMs: 200,
    errorRetry: { enabled: false, maxAttempts: 3 },
    workspaceAutoTrust: false,
    screencast: { browserEnabled: false, computerEnabled: false, inputEnabled: true, pinSet: false },
  } as never;
}

/** 独立于被测实现的本地时区格式化期望值（契约 52：`YYYY-MM-DD HH:mm:ss`）。 */
function localTime(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

describe('SettingsPage 设备与主机信息', () => {
  let host: HTMLDivElement;
  let root: Root;

  const flush = async (): Promise<void> => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  const buttonsIn = (text: string): HTMLButtonElement[] =>
    Array.from(host.querySelectorAll('button')).filter((b) => (b.textContent ?? '').trim() === text);
  const openInfo = async (tabLabel: string): Promise<void> => {
    await act(async () => {
      root.render(<SettingsPage />);
    });
    await flush();
    await act(async () => {
      buttonsIn(tabLabel)[0]?.click();
    });
    await flush();
  };
  const labels = (): string[] =>
    Array.from(host.querySelectorAll('span')).map((s) => (s.textContent ?? '').trim());
  const hasRow = (label: string): boolean => labels().includes(label);
  const rowFor = (label: string): HTMLElement => {
    const labelEl = Array.from(host.querySelectorAll('span')).find((s) => (s.textContent ?? '').trim() === label);
    expect(labelEl, `缺少「${label}」行`).toBeTruthy();
    return labelEl!.parentElement as HTMLElement;
  };
  const rowValue = (label: string): string =>
    (rowFor(label).querySelector('span.font-mono')?.textContent ?? '').trim();
  const rowBadges = (label: string): string[] =>
    Array.from(rowFor(label).querySelectorAll('span.rounded-full')).map((s) => (s.textContent ?? '').trim());

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    resetSettingsBrowseStateForTest();
    localStorage.clear();
    const callSpy = client.call as unknown as ReturnType<typeof vi.fn>;
    callSpy.mockReset();
    callSpy.mockResolvedValue({});
    useRemoteStore.setState({
      connState: 'ready',
      settings: baseSettings(),
      updateSettings: vi.fn() as never,
      deviceName: 'Mi14Ultra',
      deviceId: 'dev-1',
      relayUrl: 'wss://relay.example',
      relayCandidates: [],
      switchRelay: vi.fn(),
      hostId: 'host-1',
      hostInfo: { hostName: 'PC', appVersion: '1.3.2', buildAt: '2026-12-24T10:00:00.000Z', channel: 'release' },
      showToast: vi.fn(),
      unpair: vi.fn(),
      refreshAll: vi.fn(),
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('手机端与桌面端各自的版本号 / 构建时间 / 构建来源都可见', async () => {
    await openInfo('设备');

    expect(rowValue('手机端版本')).toBe('v1.3.3');
    expect(rowBadges('手机端版本')).toEqual(['本地构建']);
    expect(rowValue('手机端构建时间')).toBe(localTime('2026-12-25T07:24:22.000Z'));

    expect(rowValue('主机名称')).toBe('PC');
    expect(rowValue('桌面版本')).toBe('v1.3.2');
    expect(rowBadges('桌面版本')).toEqual(['Release']);
    expect(rowValue('桌面构建时间')).toBe(localTime('2026-12-24T10:00:00.000Z'));
  });

  it('旧桌面（不下发构建时间/来源）：只显示版本号，不渲染桌面构建时间行、不伪造来源', async () => {
    useRemoteStore.setState({ hostInfo: { hostName: 'PC', appVersion: '1.3.2' } });
    await openInfo('设备');

    expect(rowValue('桌面版本')).toBe('v1.3.2');
    expect(rowBadges('桌面版本')).toEqual([]);
    expect(hasRow('桌面构建时间')).toBe(false);
    // 手机端自身的构建信息不受桌面版本影响。
    expect(rowBadges('手机端版本')).toEqual(['本地构建']);
  });

  it('无法识别的构建来源一律不显示徽标（宁可少一个，绝不猜）', async () => {
    useRemoteStore.setState({
      hostInfo: { hostName: 'PC', appVersion: '1.3.2', buildAt: '2026-12-24T10:00:00.000Z', channel: 'beta' } as never,
    });
    await openInfo('设备');

    expect(rowBadges('桌面版本')).toEqual([]);
    expect(rowValue('桌面构建时间')).toBe(localTime('2026-12-24T10:00:00.000Z'));
  });

  it('桌面 appVersion 已带 v 前缀时不重复拼成 vv（v1.3.2 → v1.3.2）', async () => {
    useRemoteStore.setState({ hostInfo: { hostName: 'PC', appVersion: 'v1.3.2' } });
    await openInfo('设备');
    expect(rowValue('桌面版本')).toBe('v1.3.2');
  });

  it('手机端自身构建来源为 release 时徽标显示 Release；非法/缺失时不显示徽标', async () => {
    const orig = MOBILE_BUILD_INFO.channel;
    try {
      MOBILE_BUILD_INFO.channel = 'release';
      await openInfo('设备');
      expect(rowBadges('手机端版本')).toEqual(['Release']);

      MOBILE_BUILD_INFO.channel = null;
      await openInfo('设备');
      expect(rowBadges('手机端版本')).toEqual([]);
      expect(rowValue('手机端版本')).toBe('v1.3.3');
    } finally {
      MOBILE_BUILD_INFO.channel = orig;
    }
  });

  it('尚未认证（hostInfo 为空）：桌面行留空但不崩，手机端行照常显示', async () => {
    useRemoteStore.setState({ hostInfo: null });
    await openInfo('设备');

    expect(rowValue('手机端版本')).toBe('v1.3.3');
    expect(rowValue('桌面版本')).toBe('');
    expect(rowBadges('桌面版本')).toEqual([]);
    expect(hasRow('桌面构建时间')).toBe(false);
  });

  it('英文界面：标签与来源徽标全部走 en 词典（零中文）', async () => {
    useI18nStore.setState({ locale: 'en' });
    await openInfo('Device');

    expect(rowValue('Mobile Version')).toBe('v1.3.3');
    expect(rowBadges('Mobile Version')).toEqual(['Local build']);
    expect(rowValue('Mobile Build Time')).toBe(localTime('2026-12-25T07:24:22.000Z'));
    expect(rowValue('Desktop Version')).toBe('v1.3.2');
    expect(rowBadges('Desktop Version')).toEqual(['Release']);
    expect(rowValue('Desktop Build Time')).toBe(localTime('2026-12-24T10:00:00.000Z'));
    const infoCard = rowFor('Mobile Version').parentElement as HTMLElement;
    expect(infoCard.textContent ?? '').not.toMatch(/[\u4e00-\u9fff]/u);
  });
});
