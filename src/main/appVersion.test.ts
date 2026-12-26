/**
 * 桌面应用版本号解析回归：
 *  - 打包态始终用 app.getVersion()（契约 671）；
 *  - dev 态（`--entry <abs>.js` 使 Electron 返回自身版本，如 44.5.1）用构建期注入的
 *    `__APP_VERSION__`（MAIN_BUILD_INFO.version）修正，避免手机端「桌面版本」显示成 Electron 版本号；
 *  - 构建期版本缺失（单测 / 无 define）时安全回落 app.getVersion()。
 *
 * 既有纯函数分支用例，也有调用真实 `getDesktopAppVersion()` 的接线用例（改坏接线必红）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const electronApp = vi.hoisted(() => ({ getVersion: vi.fn(() => '44.5.1'), isPackaged: false }));

vi.mock('electron', () => ({ app: electronApp }));

import { resolveDesktopAppVersion } from './appVersion';

const G = globalThis as Record<string, unknown>;

function clearInjected() {
  delete G.__APP_VERSION__;
  delete G.__BUILD_AT__;
  delete G.__BUILD_CHANNEL__;
}

afterEach(() => {
  clearInjected();
  electronApp.isPackaged = false;
  electronApp.getVersion.mockReturnValue('44.5.1');
});

describe('resolveDesktopAppVersion（纯决策）', () => {
  it('打包态：始终返回 app.getVersion()，忽略构建期注入版本', () => {
    expect(resolveDesktopAppVersion({ isPackaged: true, runtimeVersion: '1.3.3', bundledVersion: '9.9.9' })).toBe('1.3.3');
  });

  it('dev 态（--entry 单文件导致 getVersion() 退回 Electron 44.5.1）：用构建期注入版本修正为应用版本', () => {
    expect(resolveDesktopAppVersion({ isPackaged: false, runtimeVersion: '44.5.1', bundledVersion: '1.3.3' })).toBe('1.3.3');
    expect(resolveDesktopAppVersion({ isPackaged: false, runtimeVersion: '44.5.1', bundledVersion: ' 1.3.3 ' })).toBe('1.3.3');
  });

  it('dev 态但无构建期注入版本：回落 app.getVersion() 不崩溃', () => {
    expect(resolveDesktopAppVersion({ isPackaged: false, runtimeVersion: '44.5.1' })).toBe('44.5.1');
    expect(resolveDesktopAppVersion({ isPackaged: false, runtimeVersion: '44.5.1', bundledVersion: '' })).toBe('44.5.1');
    expect(resolveDesktopAppVersion({ isPackaged: false, runtimeVersion: '44.5.1', bundledVersion: '   ' })).toBe('44.5.1');
  });
});

describe('getDesktopAppVersion（真实接线：读 MAIN_BUILD_INFO.version / app.isPackaged / app.getVersion）', () => {
  it('dev 态：真实使用构建期注入的 __APP_VERSION__，而非 Electron 44.5.1', async () => {
    G.__APP_VERSION__ = '1.3.3';
    vi.resetModules();
    const { getDesktopAppVersion } = await import('./appVersion');
    expect(getDesktopAppVersion()).toBe('1.3.3');
  });

  it('dev 态：注入版本变化时跟随（防写死 1.3.3）', async () => {
    G.__APP_VERSION__ = '2.4.6';
    vi.resetModules();
    const { getDesktopAppVersion } = await import('./appVersion');
    expect(getDesktopAppVersion()).toBe('2.4.6');
  });

  it('打包态：用 app.getVersion()，不采用构建期注入的旧值', async () => {
    G.__APP_VERSION__ = '1.3.3';
    electronApp.isPackaged = true;
    electronApp.getVersion.mockReturnValue('9.9.9');
    vi.resetModules();
    const { getDesktopAppVersion } = await import('./appVersion');
    expect(getDesktopAppVersion()).toBe('9.9.9');
  });

  it('dev 态但注入缺失（单测/无 define）：回落 app.getVersion()', async () => {
    electronApp.isPackaged = false;
    electronApp.getVersion.mockReturnValue('44.5.1');
    vi.resetModules();
    const { getDesktopAppVersion } = await import('./appVersion');
    expect(getDesktopAppVersion()).toBe('44.5.1');
  });
});
