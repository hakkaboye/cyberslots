import { IPC } from '@shared/ipc';

type RequireOwnedSessionId = (channel: string, sessionId: string | undefined) => void;
type DenyChannel = (channel: string, detail: string) => never;

function trimmedSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function requireRequestObject(channel: string, value: unknown, deny: DenyChannel): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    deny(channel, 'invalid session-link request');
  }
  return value as Record<string, unknown>;
}

/**
 * SessionLink 只读查询受控放行（IPC）：
 * - `session-link:state` 无会话参数；
 * - `session-link:list-candidates` / `session-link:source-outline` 校验 `hostSessionId` 归属；
 * - `session-link:outline` 同时校验 `hostSessionId` 与 `targetSessionId` 归属；
 * - 写通道（`submit` / `cancel` / `dismiss-alerts`）返回 `false`，交由 `session-link:*` 硬拒。
 */
export function checkHarnessSessionLinkIpc(
  channel: string,
  args: unknown[],
  requireOwnedSessionId: RequireOwnedSessionId,
  deny: DenyChannel,
): boolean {
  if (channel === IPC.sessionLinkState) return true;
  if (channel === IPC.sessionLinkListCandidates || channel === IPC.sessionLinkSourceOutline) {
    const req = requireRequestObject(channel, args[0], deny);
    requireOwnedSessionId(channel, trimmedSessionId(req.hostSessionId));
    return true;
  }
  if (channel === IPC.sessionLinkOutline) {
    const req = requireRequestObject(channel, args[0], deny);
    requireOwnedSessionId(channel, trimmedSessionId(req.hostSessionId));
    requireOwnedSessionId(channel, trimmedSessionId(req.targetSessionId));
    return true;
  }
  return false;
}

/**
 * SessionLink 只读查询受控放行（RPC）：
 * 仅放行自有会话的 `listCandidates` / `sourceOutline` / `outline`（`state` 已在 `HARNESS_ALLOWED_RPC`）。
 * 写路由（`submit` / `cancel` / `dismissAlerts`）返回 `false`，保持不在 allowlist 内。
 */
export function checkHarnessSessionLinkRpc(
  method: string,
  params: Record<string, unknown>,
  requireOwnedSessionId: RequireOwnedSessionId,
): boolean {
  if (method === 'sessionLink.listCandidates' || method === 'sessionLink.sourceOutline') {
    requireOwnedSessionId(method, trimmedSessionId(params.hostSessionId ?? params.sessionId));
    return true;
  }
  if (method === 'sessionLink.outline') {
    requireOwnedSessionId(method, trimmedSessionId(params.hostSessionId ?? params.sessionId));
    requireOwnedSessionId(method, trimmedSessionId(params.targetSessionId));
    return true;
  }
  return false;
}
