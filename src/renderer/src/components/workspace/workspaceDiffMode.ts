/**
 * workspaceDiffMode — 区分「会话累计 diff」与「单轮快照 diff」的纯判别辅助函数。
 *
 * 从 `WorkspacePanel.tsx`（362/400 分支）剥离，避免累计清单裁决误关历史快照或把快照切回现盘文件。
 */

import type { WorkspaceDiffView } from '../../store/chatStoreTypes';

export function isTurnDiffView(diff: WorkspaceDiffView | null | undefined): boolean {
  return Boolean(diff?.turn?.messageId);
}

export function diffViewSourceKey(diff: WorkspaceDiffView | null | undefined): string {
  return diff?.turn?.messageId ? `turn:${diff.turn.messageId}` : 'session';
}
