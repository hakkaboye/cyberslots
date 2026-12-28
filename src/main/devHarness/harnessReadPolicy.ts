import { IPC } from '@shared/ipc';

type RequireOwnedSessionId = (channel: string, sessionId: string | undefined) => void;
type RequireSandboxPath = (channel: string, value: unknown) => void;
type CheckChangePath = (channel: string, value: unknown) => void;
type RequireOwnedRaceId = (channel: string, raceId: unknown) => void;

const HARNESS_ALLOWED_PREFIXED_IPC = new Set<string>([
  IPC.worktreePendingSummary,
  IPC.xagentParentSignals,
  IPC.webSyncSessions,
  IPC.webThemeSync,
  IPC.webMainBridgeReady,
  IPC.webBookmarkSnapshot,
  IPC.webChromeHistory,
]);

/**
 * Harness 受控只读/界面同步通道校验（位于前缀硬拒之前）：
 * - `HARNESS_ALLOWED_PREFIXED_IPC`：无越界参数、仅访问隔离 profile/内存态的启动与同步通道；
 * - `usage:turn-costs`：仅放行自有会话；
 * - `fs:git-status`：仅放行沙盒内仓库根；
 * - `fs:git-base-content`：同时校验沙盒根与相对路径不越界（含 `..` 与外部绝对路径）；
 * - `fs:is-dir` / `fs:exists` / `attachment:data-url`：非空路径必须落在沙盒内；
 * - `race:artifact`：仅放行本 run 拥有的赛马（按请求对象 `raceId` 校验）。
 */
export function checkHarnessScopedReadIpc(
  channel: string,
  args: unknown[],
  requireOwnedSessionId: RequireOwnedSessionId,
  requireSandboxPath: RequireSandboxPath,
  checkChangePath: CheckChangePath,
  requireOwnedRaceId: RequireOwnedRaceId,
): boolean {
  if (HARNESS_ALLOWED_PREFIXED_IPC.has(channel)) return true;
  if (channel === IPC.raceArtifact) {
    const req = args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])
      ? (args[0] as { raceId?: unknown })
      : undefined;
    requireOwnedRaceId(channel, req?.raceId);
    return true;
  }
  if (channel === IPC.turnUsageCosts) {
    requireOwnedSessionId(channel, typeof args[0] === 'string' && args[0].trim() ? args[0] : undefined);
    return true;
  }
  if (channel === IPC.fsGitStatus) {
    requireSandboxPath(channel, args[0]);
    return true;
  }
  if (channel === IPC.gitBaseContent) {
    requireSandboxPath(channel, args[0]);
    checkChangePath(channel, args[1]);
    return true;
  }
  if (channel === IPC.fsIsDir || channel === IPC.fsExists) {
    if (args[0] !== undefined) requireSandboxPath(channel, args[0]);
    return true;
  }
  if (channel === IPC.attachmentDataUrl) {
    requireSandboxPath(channel, args[0]);
    return true;
  }
  return false;
}
