/**
 * 浏览器会话/页面公共元数据结构（契约 448 叶子）：
 * Step 2.1 已将原平铺 `PageRef`（49 字段）+ `MockRouteBucket`（14 字段）彻底拆分为
 * `SessionBucket`（跨页持久态）与 `PageRuntimeSession`（逐页易失态），禁止保留平铺兼容壳。
 *
 * 边界：仅 type import playwright-core，零运行时依赖。
 */

import type { Browser } from "playwright-core";

/** builtin 多页桶里的单页元数据（来自 WebBrowserService.agentListTargets）。 */
export interface BuiltinPageMeta {
  targetId: string;
  tabId: string;
  /** 组代次（`WebGroup.epoch`）：与 tabId 组成账本稳定身份键 `(epoch, tabId)`。 */
  epoch: number;
  owner: "user" | "agent";
  active: boolean;
  visible?: boolean;
  url: string;
  title: string;
  /** 页面健康与错误页恢复来源（由宿主目标快照带入，不在工具层另记一份）。 */
  lastValidUrl?: string;
  pendingUrl?: string;
  /** Wave 4.1 预留：隔离上下文污点身份。 */
  secretContextId?: string;
  partitionOverride?: string;
}

/** 裁剪/元素/整页截图的像素→页面 CSS 视口坐标反映射（供 click_at/hover 默认 space='shot' 使用，不污染整页 shotScale）。 */
export interface ShotClipMap {
  originX: number;
  originY: number;
  shotW: number;
  shotH: number;
  cssW: number;
  cssH: number;
  beyondViewport?: boolean;
  scrollX?: number;
  scrollY?: number;
}

/** CDP 接管的桌面应用连接（port 归一桶）。 */
export interface CdpAppRef {
  browser: Browser;
  sessionId: string;
  port: number;
  label: string;
  pid: number | undefined;
  connId: number;
  offPage: () => void;
}

export interface AttachCdpRequest {
  port: number;
  label: string;
  pid?: number;
  sessionId: string;
}

export type AttachCdpResult = { ok: true } | { ok: false; error: string };
