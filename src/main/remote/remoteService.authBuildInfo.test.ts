/**
 * auth 成功响应携带桌面构建元数据（构建时间 / 构建来源）的回归。
 *
 * 手机端设置页靠这两个字段区分「连着的桌面是本机构建还是 Release 产物」并显示桌面构建
 * 时间；版本号本身分不清（同版本号既有本机构建也有 Release 产物）。注入缺失（单测 /
 * 未打包）时必须**不下发**这两个键，手机端按旧桌面处理。
 */
import { describe, expect, it, vi } from 'vitest';

// 主进程构建期 define 注入的常量（vitest 不带 define）：必须早于模块加载 —— buildInfo 在模块级读取。
const BUILD_GLOBALS = {
  __APP_VERSION__: '1.3.3',
  __BUILD_AT__: '2026-12-25T07:24:22.000Z',
  __BUILD_CHANNEL__: 'release',
};
vi.hoisted(() => {
  Object.assign(globalThis, {
    __APP_VERSION__: '1.3.3',
    __BUILD_AT__: '2026-12-25T07:24:22.000Z',
    __BUILD_CHANNEL__: 'release',
  });
});

vi.mock('electron', () => ({
  // dev（--entry 单文件）下 Electron 的 app.getVersion() 会返回 Electron 自身版本；
  // 断言 auth 响应的 appVersion 必须来自 getDesktopAppVersion()（构建期注入的 1.3.3）。
  app: { getName: () => 'CyberSlots', getVersion: () => '44.5.1', isPackaged: false, getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { REMOTE_PROTOCOL_VERSION } from '@shared/remote';
import type { RemoteSettings } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

interface ConnStateLike {
  connId: string;
  authed: boolean;
  deviceId?: string;
  deviceName?: string;
  authFailures: number;
  lastSeenAt: number;
  unauthTimer?: NodeJS.Timeout;
  rate: { tokens: number; lastAt: number; overLimitStreak: number };
  leg?: { sendRaw: (frame: unknown) => void };
  rawConnId?: number;
}

interface AuthResponseFrame {
  rpc?: { id?: number; result?: Record<string, unknown> };
}

function settingsStore(remote: RemoteSettings): SettingsStore {
  let cur: { remote: RemoteSettings } = { remote };
  return {
    get: () => cur,
    set: (patch: Partial<{ remote: RemoteSettings }>) => {
      cur = { ...cur, ...patch };
      return cur;
    },
  } as unknown as SettingsStore;
}

/** 造一个最小可用的 RemoteService；`Ctor` 供「重新加载模块」的用例换一份全新实例。 */
function makeServiceWith(Ctor: typeof RemoteService = RemoteService): RemoteService {
  const remote: RemoteSettings = {
    enabled: true,
    relayUrl: 'wss://example.com/ws',
    hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
    hostSecretEncrypted: '',
    devices: [],
    deviceTrustHours: 168,
  };
  const deps: RemoteServiceDeps = {
    settings: settingsStore(remote),
    sessions: {} as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  return new Ctor(deps, () => undefined);
}

/** 认证一次并返回 auth 响应帧（走 device 令牌，不碰 invite / transfer 状态机）。 */
function authAndCapture(svc: RemoteService): AuthResponseFrame {
  const issued = svc.registry.issueDeviceToken('Phone');
  const sent: unknown[] = [];
  const conn: ConnStateLike = {
    connId: 'conn-auth',
    authed: false,
    authFailures: 0,
    lastSeenAt: 0,
    rate: { tokens: 90, lastAt: Date.now(), overLimitStreak: 0 },
    leg: { sendRaw: (frame) => sent.push(frame) },
    rawConnId: 1,
  };
  (svc as unknown as { conns: Map<string, ConnStateLike> }).conns.set(conn.connId, conn);
  (svc as unknown as { handleAuth: (c: ConnStateLike, id: number, p: Record<string, unknown>) => void }).handleAuth(conn, 7, {
    token: issued.token,
    type: 'device',
    deviceName: 'Phone',
    protocolVersion: REMOTE_PROTOCOL_VERSION,
  });
  expect(conn.authed).toBe(true);
  expect(sent).toHaveLength(1);
  return sent[0] as AuthResponseFrame;
}

describe('RemoteService auth · 桌面构建元数据', () => {
  it('注入存在时随 auth 响应下发 buildAt / channel', () => {
    const result = authAndCapture(makeServiceWith()).rpc?.result;
    expect(result).toMatchObject({
      ok: true,
      appVersion: '1.3.3',
      buildAt: '2026-12-25T07:24:22.000Z',
      channel: 'release',
    });
    expect(typeof result?.hostName).toBe('string');
  });

  it('注入缺失时不下发这两个键（手机端按旧桌面处理，绝不发空值）', async () => {
    vi.resetModules();
    for (const key of Object.keys(BUILD_GLOBALS)) delete (globalThis as Record<string, unknown>)[key];
    try {
      const { RemoteService: BareRemoteService } = await import('./remoteService');
      const result = authAndCapture(makeServiceWith(BareRemoteService)).rpc?.result;
      // 注入全缺失时 appVersion 回落 app.getVersion()，仍不崩。
      expect(result).toMatchObject({ ok: true, appVersion: '44.5.1' });
      expect(result).not.toHaveProperty('buildAt');
      expect(result).not.toHaveProperty('channel');
    } finally {
      Object.assign(globalThis, BUILD_GLOBALS);
    }
  });
});
