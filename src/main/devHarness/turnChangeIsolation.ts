/**
 * turnChangeIsolation — Dev Harness 对本轮文件变更 IPC/RPC 的参数与沙盒路径校验。
 *
 * 从 `isolationPolicy.ts`（399/400 分支）剥离，保持 `isolationPolicy.ts` 零新增 `if` 分支。
 */

import { IPC } from '@shared/ipc';
import { isValidTurnChangesMessageId } from '@shared/turnChanges';

type DenyFn = (target: string, reason: string) => never;
type SandboxPathFn = (target: string, rawPath: string) => unknown;

export function assertTurnChangeIpcArgs(
  channel: string,
  args: readonly unknown[],
  deny: DenyFn,
  requireSandboxPath: SandboxPathFn,
): void {
  if (channel !== IPC.sessionTurnChanges && channel !== IPC.sessionTurnFileDiff) return;
  if (!isValidTurnChangesMessageId(args[1])) {
    deny(channel, 'invalid turn changes messageId');
  }
  if (channel === IPC.sessionTurnFileDiff) {
    const rawPath = args[2];
    if (typeof rawPath !== 'string' || !rawPath || rawPath.includes('\0')) {
      deny(channel, 'missing turn file diff path');
    }
    requireSandboxPath(channel, rawPath);
  }
}

export function assertTurnChangeRpcParams(
  method: string,
  params: Record<string, unknown>,
  deny: DenyFn,
  requireSandboxPath: SandboxPathFn,
): void {
  if (method !== 'session.turnChanges' && method !== 'session.turnFileDiff') return;
  if (!isValidTurnChangesMessageId(params.messageId)) {
    deny(method, 'invalid turn changes messageId');
  }
  if (method === 'session.turnFileDiff') {
    const rawPath = params.path;
    if (typeof rawPath !== 'string' || !rawPath || rawPath.includes('\0')) {
      deny(method, 'missing turn file diff path');
    }
    requireSandboxPath(method, rawPath);
  }
}
