/**
 * 手机端自身构建元数据 —— 构建期由 `mobile/vite.config.ts` 的 `define` 注入。
 *
 * 用途：设置页「设备与主机信息」显示手机端版本号 / 构建时间 / 构建来源
 * （本地构建 / Release），让用户一眼分清自己跑的是哪一版、哪来的。
 *
 * 读法必须带 `typeof` 守卫：vitest 不带 define，直接引用未声明标识符会
 * ReferenceError（设置页单测只桩了 `__BUILD_AT__`）；生产产物里 define 会把
 * 标识符替换成字面量，守卫恒真。
 */

import { normalizeBuildChannel, type BuildChannel } from '@shared/remote';

export interface MobileBuildInfo {
  /** 版本号（不含 `v` 前缀；注入缺失时为空串）。 */
  version: string;
  /** 构建时间（ISO 8601；展示一律经 `@shared/dates.formatBuildTime` 转本地时区，契约 52）。 */
  buildAt: string;
  /** 构建来源；无法识别（含注入缺失）时为 null，界面不显示来源徽标。 */
  channel: BuildChannel | null;
}

export const MOBILE_BUILD_INFO: MobileBuildInfo = {
  version: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '',
  buildAt: typeof __BUILD_AT__ === 'string' ? __BUILD_AT__ : '',
  channel: normalizeBuildChannel(typeof __BUILD_CHANNEL__ === 'string' ? __BUILD_CHANNEL__ : ''),
};
