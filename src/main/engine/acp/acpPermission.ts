/**
 * acpPermission — ACP 审批请求的**决策骨架**（基座共享，零状态）。
 *
 * 两家的判定顺序与守卫完全同形（回合外取消 → 自动放行 → 无选项取消 → 弹卡），
 * 差异只在「自动放行的取值口径」与「应答如何编码」。这里只做纯决策，不做
 * emit / audit / 挂起 / 编码 —— 这些仍由适配器持有（antigravity 用 Promise 回执、
 * qoder 用 JSON-RPC respond，requestId 口径也不同）。
 */

import type { PermissionOptionView } from '@shared/types';

export type AcpPermissionDecision =
  /** 没有承载它的回合、没有可选项、或自动放行找不到可用选项。 */
  | { action: 'cancel'; reason: 'outside-turn' | 'no-options' | 'auto-no-allow' }
  /** 无人值守 / yolo：直接选一个选项（allow* 优先）。 */
  | { action: 'auto'; optionId: string; picked: 'allow' | 'first' }
  /** 挂起等用户作答。 */
  | {
      action: 'ask';
      requestId: string;
      options: PermissionOptionView[];
      title: string;
      body?: string;
      planText?: string;
      toolCallId?: string;
    };

export interface AcpPermissionOptionLike extends PermissionOptionView {
  /** 未经默认填充的原始 wire `kind`（严格模式下仅 `rawKind === 'allow_once'` 允许自动放行）。 */
  rawKind?: string;
}

export interface AcpPermissionInput {
  /** 调用方决定：antigravity 优先 toolCallId，qoder 用 JSON-RPC id。 */
  requestId: string;
  options: AcpPermissionOptionLike[];
  title: string;
  body?: string;
  /** 计划文本（只在 ask 分支回传，供调用方决定 planReview）。 */
  planText?: string;
  /** 工具卡 id（qoder 的 requestId 是 JSON-RPC id，需要单独带 toolCallId）。 */
  toolCallId?: string;
  turnActive: boolean;
  /** 是否进入自动放行（antigravity: unattended||yolo；qoder: unattended）。 */
  autoApprove: boolean;
  /** 严格 `allow_once` 模式（自定义 ACP）：仅当存在唯一 `rawKind === 'allow_once'` 时才自动放行，否则回落人工确认或取消。 */
  strictAllowOnceOnly?: boolean;
  /** 无人值守模式：严格模式下无唯一 `allow_once` 时取消而非挂起等用户（避免永久死等）。 */
  unattended?: boolean;
}

/** 纯判定：顺序与两家既有实现逐条对齐，不做任何副作用。 */
export function planAcpPermission(input: AcpPermissionInput): AcpPermissionDecision {
  if (!input.turnActive) return { action: 'cancel', reason: 'outside-turn' };

  if (input.autoApprove) {
    if (input.strictAllowOnceOnly) {
      const allowOnce = input.options.filter((option) => option.rawKind === 'allow_once');
      if (allowOnce.length === 1) {
        return { action: 'auto', optionId: allowOnce[0]!.optionId, picked: 'allow' };
      }
      // 严格模式下无唯一 allow_once（0 个或多个同为 allow_once）：
      // 空列表 → no-options；无人值守 → auto-no-allow 取消防挂起；交互 yolo → 转交人工确认。
      if (input.options.length === 0) return { action: 'cancel', reason: 'no-options' };
      if (input.unattended) return { action: 'cancel', reason: 'auto-no-allow' };
      return {
        action: 'ask',
        requestId: input.requestId,
        options: input.options.map(({ rawKind: _rk, ...rest }) => rest),
        title: input.title,
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.planText !== undefined ? { planText: input.planText } : {}),
        ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
      };
    }
    // 两家既有口径一致：优先 allow*，没有则退到第一个选项；空列表才取消。
    const picked = input.options.find((option) => option.kind.startsWith('allow')) ?? input.options[0];
    if (picked) return { action: 'auto', optionId: picked.optionId, picked: picked.kind.startsWith('allow') ? 'allow' : 'first' };
    return { action: 'cancel', reason: 'auto-no-allow' };
  }

  if (input.options.length === 0) return { action: 'cancel', reason: 'no-options' };

  return {
    action: 'ask',
    requestId: input.requestId,
    options: input.options.map(({ rawKind: _rk, ...rest }) => rest),
    title: input.title,
    ...(input.body !== undefined ? { body: input.body } : {}),
    ...(input.planText !== undefined ? { planText: input.planText } : {}),
    ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
  };
}
