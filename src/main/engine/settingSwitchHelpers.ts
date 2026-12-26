/**
 * settingSwitchHelpers — 适配器侧模型/思考深度切换共享小件。
 *
 * 集中收敛跨适配器重复的输入归一化、失败错误文案与生效时机回执映射，
 * 避免各适配器分叉出「切思考深度却报切换模型失败」等不一致行为。
 */

import type { EffortSwitchEffect } from '@shared/effortSwitchEffect';
import { L } from '../i18n';

export type SettingSwitchAxis = 'model' | 'effort';

export function normalizeEffortInput(effort: string | undefined): string | undefined {
  return effort?.trim() || undefined;
}

export function settingSwitchError(axis: SettingSwitchAxis, detail: string): Error {
  return new Error(
    axis === 'effort'
      ? L(`切换思考深度失败：${detail}`, `Thinking level switch failed: ${detail}`)
      : L(`切换模型失败：${detail}`, `Model switch failed: ${detail}`),
  );
}

export function effortEffectFromSent(sent: boolean): EffortSwitchEffect {
  return sent ? 'hot' : 'next-turn';
}
