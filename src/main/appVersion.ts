/**
 * 运行期「桌面应用版本号」单一真源 —— 桌面「关于」页（appInfoGet）与远程 auth 下发的
 * `appVersion` 共用，避免 dev 下把 Electron 运行时版本号伪装成 CyberSlots 版本。
 *
 * 为什么不能直接信 `app.getVersion()`：
 *  · 打包态：`app.getVersion()` 读 `app.asar/package.json`，正确（契约 671 口径不变）。
 *  · 本地 dev（`npm run dev`）：`scripts/dev.mjs` 经 electron-vite `--entry` 把单个 `.js`
 *    文件交给 Electron default_app；Electron 对单文件入口不读 `package.json.version`，
 *    `app.getVersion()` 会退化为 Electron 自身版本（实测 44.5.1），手机端「桌面版本」会
 *    显示 `v44.5.1`、桌面「关于」也错。
 *  · 取值口径：打包态信 `app.getVersion()`；dev 态用 `electron.vite.config.ts` 在构建期
 *    从根 `package.json` 注入的 `__APP_VERSION__`（`MAIN_BUILD_INFO.version`），无热路径
 *    同步读盘；注入缺失（单测）回落 `app.getVersion()`。
 */

import { app } from 'electron';

import { MAIN_BUILD_INFO } from './buildInfo';

export interface DesktopVersionFacts {
  isPackaged: boolean;
  runtimeVersion: string;
  bundledVersion?: string;
}

/** 纯决策：给定运行事实返回应展示/下发的桌面应用版本号（单测覆盖各分支）。 */
export function resolveDesktopAppVersion(facts: DesktopVersionFacts): string {
  if (facts.isPackaged) return facts.runtimeVersion;
  const bundled = typeof facts.bundledVersion === 'string' ? facts.bundledVersion.trim() : '';
  return bundled || facts.runtimeVersion;
}

/** 运行期入口：打包态直接 `app.getVersion()`；dev 态用构建期注入版本号修正 Electron 默认值。 */
export function getDesktopAppVersion(): string {
  return resolveDesktopAppVersion({
    isPackaged: app.isPackaged,
    runtimeVersion: app.getVersion(),
    bundledVersion: MAIN_BUILD_INFO.version,
  });
}
