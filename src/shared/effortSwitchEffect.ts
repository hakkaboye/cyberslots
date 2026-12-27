/**
 * effortSwitchEffect — 「会话内切思考深度怎么生效」的**单一真源**（双端共用）。
 *
 * 与 `@shared/modelSwitchEffect` 同构：
 *   - 静态默认值由 `EngineManifest.effortSwitchEffect` 编译期穷举（新引擎不填 = typecheck 红）；
 *   - 实际生效时机由适配器 `EffortSyncable.setEffort` 的当次回执覆盖（如 Claude 清回默认 /
 *     无子进程时回落 `next-turn`、Codex 仅在 `turn/settings/update` 返回 `applied` 时升为 `hot`）。
 *
 * ## 逐引擎判据（2026-12-25 源码 + 真机/mock 实测核定）
 *   - `omp`        — `hot`：RPC `set_thinking_level` 直接更新 agent 态，下次 LLM 调用重读 `getReasoning()`。
 *   - `pi`         — `hot`：RPC `set_thinking_level` 直接更新 `agent.state.thinkingLevel`，下步重读。
 *   - `opencode`   — `hot`：`POST /api/session/:id/model` 携 `variant` 写会话模型，每个 step 重读。
 *   - `dsh`        — `hot`：`session/selectModel` 携 `reasoningEffort` 追加 `model/selection`，下步重读。
 *   - `claude`     — `hot`：`control_request{ subtype: 'apply_flag_settings', settings: { effortLevel } }`
 *                    更新 `appState.effortValue`，同回合下一次迭代生效（2.1.357 实测）；
 *                    清回跟随默认或旧 CLI 拒绝时运行时回落 `next-turn`。
 *   - `codex`      — `next-turn`：默认走 `thread/settings/update` / `turn/start`；仅当
 *                    `turn/settings/update`（需 `step_model_switching` 开启）返回 `applied` 时升为 `hot`。
 *   - `kimi`       — `next-turn`：`TurnProcess` 在构造时快照 `requester`（2.11.0 源码 + 实测），
 *                    回合内 `POST /profile` 只影响下一回合。
 *   - `antigravity`— `next-turn`：闭源 CLI 未核验回合内 `thought_level` 行为，保守按 `next-turn` 登记。
 */

import { mapEngineManifests } from './engines';
import type { EngineMap } from './types';

/** 思考深度切换生效方式：`hot` = 同回合下一次模型调用生效；`next-turn` = 下一条消息/自动重试起生效。 */
export type EffortSwitchEffect = 'hot' | 'next-turn';

export const EFFORT_SWITCH_EFFECT_MAP: EngineMap<EffortSwitchEffect> = mapEngineManifests((m) => m.effortSwitchEffect);

/** 该引擎的切思考深度默认生效方式；未知引擎返回 `next-turn`（保守侧：绝不谎报「已热切」）。 */
export function effortSwitchEffect(engine: string | undefined): EffortSwitchEffect {
  if (!engine) return 'next-turn';
  return (EFFORT_SWITCH_EFFECT_MAP as Record<string, EffortSwitchEffect | undefined>)[engine] ?? 'next-turn';
}

/** 是否会话级热切换（桌面/手机端文案分派共用）。未知引擎 = false。 */
export function effortSwitchIsHot(engine: string | undefined): boolean {
  return effortSwitchEffect(engine) === 'hot';
}
