/**
 * gitShip IPC registration — 4 coarse-grained session-scoped Git ship endpoints.
 */

import type { GitCommitRequest, GitPushRequest } from '@shared/gitShip';
import { IPC } from '@shared/ipc';
import { handleIpc as handle } from '../util/ipcHandle';
import type { IpcRegisterContext } from './types';

export function registerGitShipIpc({ apps }: IpcRegisterContext): void {
  handle(IPC.gitSessionStatus, (_e, sessionId: string, opts?: { fresh?: boolean }) =>
    apps.gitShip.sessionStatus(sessionId, opts),
  );
  handle(IPC.gitCommitPlan, (_e, sessionId: string) =>
    apps.gitShip.commitPlan(sessionId),
  );
  handle(IPC.gitCommit, (_e, req: GitCommitRequest) =>
    apps.gitShip.commit(req),
  );
  handle(IPC.gitPush, (_e, req: GitPushRequest) =>
    apps.gitShip.push(req),
  );
}
