/**
 * fileToolTick — 文件变更触发计数的纯计算与 O(touched) 增量维护器。
 *
 * 严格约束（v7.0 Final §C.4）：
 *   - 语义与 `useChangedFiles` 原 `(editTick, settledFileToolTick)` 100% 等价；
 *   - 仅在对称集合差 `wasEditish !== isEditish || wasSettledFile !== isSettledFile`
 *     或 `remove`/`truncate` 移除命中工具时递增；
 *   - 严禁因 `progress.transcript*` 更新而递增（避免子代理流式输出引发 `sessionChangesList` 风暴）。
 */

import { create } from 'zustand';
import { isEditTool } from '@shared/changesVisibility';
import { applyOpsTolerant, type MessageOp } from '@shared/messageOps';
import type { UnifiedMessage } from '@shared/types';

/** 独立细粒度 Store：记录各会话文件工具（编辑类/终态文件类）集合变更代次，避免向 `SessionUiState` 新增顶层字段。 */
export const useFileToolTickStore = create<{
  ticks: Record<string, number>;
  bump: (sessionId: string) => void;
  clear: (sessionIds: readonly string[]) => void;
}>((set) => ({
  ticks: {},
  bump: (sessionId) =>
    set((s) => ({
      ticks: { ...s.ticks, [sessionId]: (s.ticks[sessionId] ?? 0) + 1 },
    })),
  clear: (sessionIds) =>
    set((s) => {
      let changed = false;
      const next = { ...s.ticks };
      for (const id of sessionIds) {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? { ticks: next } : s;
    }),
}));

export function bumpFileToolTick(sessionId: string): void {
  useFileToolTickStore.getState().bump(sessionId);
}

export function clearFileToolTicks(sessionIds: readonly string[]): void {
  if (sessionIds.length === 0) return;
  useFileToolTickStore.getState().clear(sessionIds);
}

export function resetFileToolTicksForTest(): void {
  useFileToolTickStore.setState({ ticks: {} });
}

export function useFileToolTick(sessionId: string): number {
  return useFileToolTickStore((s) => s.ticks[sessionId] ?? 0);
}

export function isEditishTool(m: Pick<UnifiedMessage, 'kind'> & { toolKind?: string; title?: string }): boolean {
  if (m.kind !== 'tool_call') return false;
  return isEditTool({ kind: 'tool_call', turnId: 1, toolKind: m.toolKind ?? '', title: m.title ?? '' });
}

export function isFileCapableTool(
  toolKind: string,
  toolName: string | undefined,
  title: string,
): boolean {
  if (['edit', 'write', 'delete', 'move', 'execute', 'shell', 'bash', 'command', 'task'].includes(toolKind)) {
    return true;
  }
  const name = (toolName ?? '').toLowerCase();
  if (
    /(?:^|[^\w])(?:bash|shell|sh|cmd|command|terminal|powershell|pwsh|exec|execute|python|node)(?:$|[^\w])/i.test(
      name,
    )
  ) {
    return true;
  }
  if (
    /(?:^|[^\w])(?:edit_file|write_file|write|create_file|delete_file|move_file|remove_file|apply_patch|patch)(?:$|[^\w])/i.test(
      name,
    )
  ) {
    return true;
  }
  return isEditTool({ kind: 'tool_call', turnId: 1, toolKind, title });
}

export function isSettledFileTool(m: UnifiedMessage | undefined): boolean {
  if (!m || m.kind !== 'tool_call') return false;
  if (m.status !== 'completed' && m.status !== 'failed' && m.status !== 'canceled') return false;
  return isFileCapableTool(m.toolKind, m.toolName, m.title);
}

export function messageMatchesFileTool(m: UnifiedMessage | undefined): boolean {
  if (!m || m.kind !== 'tool_call') return false;
  return isEditishTool(m) || isSettledFileTool(m);
}

export function didFileToolMembershipChange(
  prev: UnifiedMessage | undefined,
  next: UnifiedMessage | undefined,
): boolean {
  const wasEdit = prev ? isEditishTool(prev) : false;
  const nowEdit = next ? isEditishTool(next) : false;
  if (wasEdit !== nowEdit) return true;
  const wasSettled = isSettledFileTool(prev);
  const nowSettled = isSettledFileTool(next);
  return wasSettled !== nowSettled;
}

export function applyOpsWithFileToolTick(
  messages: UnifiedMessage[],
  ops: readonly MessageOp[],
  onMissingAnchor?: (op: Extract<MessageOp, { op: 'put' }>) => void,
): { messages: UnifiedMessage[]; fileToolChanged: boolean } {
  let fileToolChanged = false;
  const candidateIds = new Set<string>();
  const truncateAfterIds: Array<string | null> = [];
  let sawRemove = false;
  for (const op of ops) {
    if (op.op === 'put' || op.op === 'patchTool') {
      candidateIds.add(op.id);
    } else if (op.op === 'remove') {
      sawRemove = true;
      candidateIds.add(op.id);
    } else if (op.op === 'truncate') {
      truncateAfterIds.push(op.afterId);
    }
  }

  let prevById: Map<string, UnifiedMessage> | undefined;
  if (candidateIds.size > 0 || truncateAfterIds.length > 0 || sawRemove) {
    prevById = new Map();
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i]!;
      if (candidateIds.has(m.id)) prevById.set(m.id, m);
    }
    for (const afterId of truncateAfterIds) {
      if (fileToolChanged) break;
      let cutIdx = -1;
      if (afterId === null || afterId === '') {
        cutIdx = -1;
      } else {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i]!.id === afterId) {
            cutIdx = i;
            break;
          }
        }
        if (cutIdx < 0) continue;
      }
      for (let i = cutIdx + 1; i < messages.length; i += 1) {
        if (messageMatchesFileTool(messages[i])) {
          fileToolChanged = true;
          break;
        }
      }
    }
  }

  const next = applyOpsTolerant(messages, ops as MessageOp[], onMissingAnchor);

  if (!fileToolChanged && prevById && candidateIds.size > 0) {
    const nextById = new Map<string, UnifiedMessage>();
    for (let i = 0; i < next.length; i += 1) {
      const m = next[i]!;
      if (candidateIds.has(m.id)) nextById.set(m.id, m);
    }
    for (const id of candidateIds) {
      if (didFileToolMembershipChange(prevById.get(id), nextById.get(id))) {
        fileToolChanged = true;
        break;
      }
    }
  }
  return { messages: next, fileToolChanged };
}
