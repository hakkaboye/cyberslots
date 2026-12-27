/**
 * useAppAirspaceViewReasons — App 级视图类 airspace 登记（契约 445 / 877）。
 *
 * `view.race` 仅为 airspace 引用计数审计语义（确保「赛马视图 + 其他浮层」叠加时
 * `useAirspaceHidden()` 引用计数一致）；路由级停靠原生视图的 t=0ms 即隐由
 * `shellRoute.resolveActiveChatSessionId` 白名单承担，严禁再将 `shellView` 枚举回灌此处。
 *
 * 在 App.tsx 顶层无条件调用一次。view 类 reason 不渲染「网页已隐藏」提示。
 */

import { useRaceStore } from '../store/raceStore';
import { useAirspaceLayer } from '../store/airspaceStore';

export function useAppAirspaceViewReasons(): void {
  const activeRaceId = useRaceStore((s) => s.activeRaceId);
  useAirspaceLayer(!!activeRaceId, 'view', 'view.race');
}
