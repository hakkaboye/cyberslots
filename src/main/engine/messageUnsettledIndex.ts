/**
 * messageUnsettledIndex — 同构 `Set<string>` 未结算工具/交互索引（从 messageStore.ts 外拆）。
 *
 * 契约（v7.0 Final §C.3）：
 *   - 抽出唯一纯谓词 `isUnsettledToolCall(m)` 并复用 `isOpenInteraction(m)`；
 *   - 在 `MessageStore` 全写入口（`fold`、`append`、`patch`、`remove`、`truncateAfter`、`replaceAll`、
 *     `buildLoadedState`、`evict`）双向 `add`/`delete` 同步维护；
 *   - 绝不在 `close` / `suspendAdapter` 手动清零。
 */

import { isOpenInteraction } from '@shared/interactionPolicy';
import type { UnifiedMessage } from '@shared/types';
import { isTerminalToolStatus } from '@shared/workflowSettle';

export function isUnsettledToolCall(m: UnifiedMessage | undefined): boolean {
  if (!m) return false;
  if (m.kind === 'permission' || m.kind === 'ask_user') {
    return isOpenInteraction(m);
  }
  if (m.kind === 'tool_call') {
    return !isTerminalToolStatus(m.status) && !m.content?.bgFallbackSettled;
  }
  return false;
}

export function buildUnsettledIndex(messages: readonly UnifiedMessage[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (isUnsettledToolCall(m)) out.add(m.id);
  }
  return out;
}

export function syncUnsettledMessage(index: Set<string>, msg: UnifiedMessage): void {
  if (isUnsettledToolCall(msg)) index.add(msg.id);
  else index.delete(msg.id);
}

export function removeUnsettledIds(index: Set<string>, removed: readonly UnifiedMessage[]): void {
  for (let i = 0; i < removed.length; i += 1) {
    index.delete(removed[i]!.id);
  }
}

export function syncUnsettledByIds(
  index: Set<string>,
  messages: readonly UnifiedMessage[],
  ids: Iterable<string>,
): void {
  const targetIds = new Set(ids);
  if (targetIds.size === 0) return;
  const seen = new Set<string>();
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (!targetIds.has(m.id)) continue;
    seen.add(m.id);
    syncUnsettledMessage(index, m);
  }
  for (const id of targetIds) {
    if (!seen.has(id)) index.delete(id);
  }
}
