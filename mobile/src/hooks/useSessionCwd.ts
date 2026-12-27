/**
 * useSessionCwd — 移动端会话工作目录查询 hook（独立薄模块，避免触碰已达预算上限的 `remoteStore.ts`）。
 *
 * 读取优先级：
 *  - 显式传入非空 `sessionId`（如 `LiveTicker`）：`metaBySession[id]?.cwd || sessions.find(...)?.cwd`
 *    （与当前 context sessionId 相同时允许回退 `SessionCwdContext`）；
 *  - 缺省或空串（如 `ToolRow` / `ShellCard`）：`SessionCwdContext`（覆盖赛马泳道）→
 *    `metaBySession[contextSessionId]?.cwd`（覆盖 Sidechat，Sidechat 永不进 `sessions`）→
 *    `sessions.find(...)?.cwd`。
 */

import { useContextCwd, useSessionId } from '../components/sessionScope';
import { useRemoteStore } from '../store/remoteStore';

export function selectSessionCwd(
  sessions: ReadonlyArray<{ id: string; cwd?: string }>,
  sessionId: string | undefined,
): string | undefined {
  if (!sessionId) return undefined;
  return sessions.find((it) => it.id === sessionId)?.cwd;
}

export function useSessionCwd(explicitSessionId?: string): string | undefined {
  const contextSessionId = useSessionId();
  const contextCwd = useContextCwd();
  const hasExplicit = typeof explicitSessionId === 'string' && explicitSessionId.length > 0;
  const id = hasExplicit ? explicitSessionId : contextSessionId;
  const storeCwd = useRemoteStore((s) =>
    id ? (s.metaBySession[id]?.cwd || selectSessionCwd(s.sessions, id)) : undefined,
  );
  if (hasExplicit) {
    return storeCwd || (explicitSessionId === contextSessionId ? contextCwd : undefined);
  }
  return contextCwd || storeCwd;
}
