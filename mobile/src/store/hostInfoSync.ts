/**
 * 桌面主机信息同步 —— 把 client 每次 auth 成功（含配对/迁移成功）拿到的 `RemoteHostInfo`
 * （主机名 / 版本 / 构建时间 / 构建来源）写进 remote store 的 `hostInfo`。
 *
 * 为什么独立成件：
 *  · `remoteStore.ts` 是超政策体量文件（arch-budget 棘轮只减不增），在它的接线函数里
 *    多一条订阅语句就会顶破基线；这条接线本身是单一职责，放这里不增长主文件。
 *  · 「每次重认证刷新主机信息」让设置页「设备与主机信息」读到的永远是最近一次认证的
 *    权威值 —— 桌面升级 / 换主机后不必重新配对。
 *
 * 时序安全（红队 P1）：`RpcClient.onHostInfo` 对迟到订阅者立即回放最近一次已认证主机信息
 * （`clearToken` 时清空）—— 因此本模块在 `App.tsx` 启动 effect 里显式接线也不会漏掉
 * 「冷启动局域网 auth 早于 React passive effect」的首帧主机信息。
 *
 * `hostInfo` 刻意不进 persist 白名单（契约 472：新增切换态字段一律纯内存）——
 * 每次连接都会重新认证，没有持久化的必要。
 */

import type { RemoteHostInfo } from '../rpc/protocol';
import { client, useRemoteStore } from './remoteStore';

let subscribed = false;

/** 显式接线：订阅 `client.onHostInfo` → `store.hostInfo`（幂等常驻，App 启动 effect 调用）。 */
export function initHostInfoSync(): void {
  if (subscribed) return;
  subscribed = true;
  client.onHostInfo((info: RemoteHostInfo) => useRemoteStore.setState({ hostInfo: info }));
}
