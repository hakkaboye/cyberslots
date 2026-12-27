/**
 * gitShipPort — 应用层（gitShipApp.ts）依赖的窄会话端口。
 *
 * 纪律：遵守 sessionPort.ts 规则，严禁反向依赖 SessionManager / ChangeTracker / coordinator。
 */

import type { GitShipClaimant } from '@shared/gitShip';
import type { SessionChangeEntry } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';

export interface GitShipSessionsPort {
  metaOf(sessionId: string): SessionMeta | undefined;
  list(): SessionMeta[];
  effectiveWorkspaceRoots(meta: SessionMeta): readonly string[];
  changesForPlan(sessionId: string): Promise<SessionChangeEntry[]>;
  /** 复用 isClaimedByOther 完整缓冲口径（touched ∪ accepted ∪ pending/closed/scanning/inFlight），
   *  排除已归档与同家族会话，按规范绝对路径 + checkoutTop 匹配。 */
  pathClaimants(
    sessionId: string,
    checkoutTop: string,
    absPaths: readonly string[],
  ): Promise<ReadonlyMap<string, ReadonlyArray<GitShipClaimant>>>;
  assertGitWritable(
    sessionId: string,
    action: 'gitCommit' | 'gitPush',
    opts?: { enforceRemoteVisible?: boolean },
  ): void;
  runGitWrite<T>(sessionId: string, action: 'commit', fn: () => Promise<T>): Promise<T>;
  invalidateChangesForTarget(targetKey: string, scope: 'checkout' | 'repo'): Promise<void>;
}
