/**
 * settingSwitchEffect — 双端共用「运行期设置切换生效时机」统一门面（单一真源）。
 *
 * 设计边界：
 *   - `model` / `effort` / `permission` 三轴静态默认均消费 `EngineManifest` 编译期穷举字段
 *     （`modelSwitchEffect` / `effortSwitchEffect` / `permissionSwitchEffect`），绝不建第二份真源；
 *   - 运行期回执由适配器 `setModel` / `EffortSyncable.setEffort` 返回，双端经
 *     `withActualModelSwitchEffect` / `withActualEffortSwitchEffect` 覆盖点击时刻冻结的默认值；
 *   - `busy` 统一收敛到 `@shared/sessionActivity.isSessionTurnActive`（仅 `running || awaiting`），
 *     Sidechat 由调用方显式传层内 `turnActive`（排除 `starting`）。
 */

import { effortSwitchEffect, type EffortSwitchEffect } from './effortSwitchEffect';
import { modelSwitchEffect, type ModelSwitchEffect } from './modelSwitchEffect';
import { permissionSwitchEffect, type PermissionSwitchEffect } from './permissionSwitchEffect';
import { isSessionTurnActive } from './sessionActivity';
import type { PermissionMode, SessionStatus } from './types';

export type { EffortSwitchEffect, ModelSwitchEffect, PermissionSwitchEffect };

export type StaticSettingAxis = 'model' | 'effort' | 'permission';

export type StaticSettingEffect =
  | { readonly axis: 'model'; readonly timing: ModelSwitchEffect }
  | { readonly axis: 'effort'; readonly timing: EffortSwitchEffect }
  | { readonly axis: 'permission'; readonly timing: PermissionSwitchEffect };

export type StaticSettingRequest =
  | { readonly axis: 'model'; readonly engine?: string }
  | { readonly axis: 'effort'; readonly engine?: string }
  | { readonly axis: 'permission'; readonly engine?: string; readonly to: PermissionMode };

export interface ResolveSettingEffectInput {
  readonly request: StaticSettingRequest;
  readonly changed: boolean;
  /** 主会话经 `isSessionTurnActive(status)` 判定；Sidechat 由调用方显式传 `turnActive`。 */
  readonly busy: boolean;
}

export interface SettingEffectDecision {
  readonly changed: boolean;
  readonly busy: boolean;
  readonly effect: StaticSettingEffect;
  /** 仅当 `changed && busy` 时为 true，表示应在写入被主进程接受后展示生效说明。 */
  readonly shouldNotifyEffect: boolean;
}

/** 按设置轴解析静态生效语义；未知引擎恒落最保守口径（`next-turn`）。 */
export function resolveStaticSettingEffect(request: StaticSettingRequest): StaticSettingEffect {
  if (request.axis === 'model') {
    return { axis: 'model', timing: modelSwitchEffect(request.engine) };
  }
  if (request.axis === 'effort') {
    return { axis: 'effort', timing: effortSwitchEffect(request.engine) };
  }
  return { axis: 'permission', timing: permissionSwitchEffect(request.engine, request.to) };
}

function overrideSwitchTiming<A extends 'model' | 'effort', T extends 'hot' | 'next-turn'>(
  effect: StaticSettingEffect,
  axis: A,
  actual: T | undefined,
): StaticSettingEffect {
  return effect.axis === axis && actual ? ({ axis, timing: actual } as StaticSettingEffect) : effect;
}

/** 写操作已返回实际生效时机时覆盖模型静态默认值；其余轴与缺失回执保持原判定。 */
export function withActualModelSwitchEffect(
  effect: Extract<StaticSettingEffect, { axis: 'model' }>,
  actual: ModelSwitchEffect | undefined,
): Extract<StaticSettingEffect, { axis: 'model' }>;
export function withActualModelSwitchEffect(
  effect: StaticSettingEffect,
  actual: ModelSwitchEffect | undefined,
): StaticSettingEffect;
export function withActualModelSwitchEffect(
  effect: StaticSettingEffect,
  actual: ModelSwitchEffect | undefined,
): StaticSettingEffect {
  return overrideSwitchTiming(effect, 'model', actual);
}

/** 写操作已返回实际生效时机时覆盖思考深度静态默认值；其余轴与缺失回执保持原判定。 */
export function withActualEffortSwitchEffect(
  effect: Extract<StaticSettingEffect, { axis: 'effort' }>,
  actual: EffortSwitchEffect | undefined,
): Extract<StaticSettingEffect, { axis: 'effort' }>;
export function withActualEffortSwitchEffect(
  effect: StaticSettingEffect,
  actual: EffortSwitchEffect | undefined,
): StaticSettingEffect;
export function withActualEffortSwitchEffect(
  effect: StaticSettingEffect,
  actual: EffortSwitchEffect | undefined,
): StaticSettingEffect {
  return overrideSwitchTiming(effect, 'effort', actual);
}

/** 计算单次静态设置变更的完整生效决策（是否发通知 + 冻结点击时刻的 `effect`）。 */
export function resolveSettingEffectDecision(input: ResolveSettingEffectInput): SettingEffectDecision {
  const effect = resolveStaticSettingEffect(input.request);
  return {
    changed: input.changed,
    busy: input.busy,
    effect,
    shouldNotifyEffect: input.changed && input.busy,
  };
}

/**
 * 统一的「运行中切换」忙碌判据：
 *   - 调用方显式提供 `explicitBusy`（如 Sidechat `turnActive`）时直接采信；
 *   - 否则按 `@shared/sessionActivity.isSessionTurnActive(status)`（仅 `running` / `awaiting`，
 *     排除 `starting` / `idle` / `closed` / `error` / `dispatching` / `sending`）。
 */
export function isSettingEffectBusy(status: SessionStatus | undefined, explicitBusy?: boolean): boolean {
  if (explicitBusy !== undefined) return explicitBusy;
  return status ? isSessionTurnActive(status) : false;
}
