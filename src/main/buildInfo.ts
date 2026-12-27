/**
 * 主进程构建元数据 —— 构建期由 `electron.vite.config.ts` 的 `main.define` 注入。
 *
 * 用途：随 auth 成功响应下发给手机端（`RemoteHostInfo.buildAt` / `.channel`），
 * 让手机端设置页能显示桌面主机的构建时间与构建来源（本地构建 / Release）。
 *
 * 两个常量**就地声明在模块作用域**，不另开全局 `vite-env.d.ts`：主进程源码会被
 * 渲染层 / 手机端 / 测试的 tsconfig program 经 import 链间接纳入（`remoteService`
 * 被 test helper 与手机端单测引用），全局声明会要求每个 program 都补一遍。
 *
 * 读法必须带 `typeof` 守卫：vitest 不带 define，直接引用未声明标识符会 ReferenceError；
 * 注入缺失时降级为「无构建信息」，auth 响应就不下发这两个键（手机端按旧桌面处理）。
 */

import { normalizeBuildChannel, type BuildChannel } from '@shared/remote';

declare const __BUILD_AT__: string;
declare const __BUILD_CHANNEL__: string;
declare const __APP_VERSION__: string;

export const MAIN_BUILD_INFO: { version: string; buildAt: string; channel: BuildChannel | null } = {
  version: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '',
  buildAt: typeof __BUILD_AT__ === 'string' ? __BUILD_AT__ : '',
  channel: normalizeBuildChannel(typeof __BUILD_CHANNEL__ === 'string' ? __BUILD_CHANNEL__ : ''),
};
