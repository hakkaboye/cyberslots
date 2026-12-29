import { projectBackgroundActivity } from '@shared/backgroundTask';
import type { GoalInfo } from '@shared/types';
import { goalHasPendingWork } from '../../quitGuard';
import type { LiveSession } from './sessionTypes';

export interface PromptActivityHost {
  readonly sessions: ReadonlyMap<
    string,
    Pick<LiveSession, 'meta' | 'adapter' | 'starting' | 'bgAlive' | 'bgPending' | 'bgTasks'>
  >;
  readonly dispatchingCount: ReadonlyMap<string, number>;
  readonly pendingDispatchAborts: ReadonlyMap<string, Set<AbortController>>;
  readonly steerEcho: { hasPending(sessionId: string): boolean };
  readonly turnOrdering: { hasPendingSteer(sessionId: string): boolean };
  readonly undoingSessions: ReadonlySet<string>;
  readonly compactingSessions?: ReadonlySet<string>;
  readonly turnOpen: ReadonlySet<string>;
  readonly worktreeOpsBusy: ReadonlySet<string>;
  readonly seedInflight: ReadonlyMap<string, Promise<unknown>>;
  readonly goalStatus: ReadonlyMap<string, GoalInfo['status']>;
  turnRetryOf(sessionId: string): unknown;
}

export function hasActiveEngineBackgroundWork(s: LiveSession): boolean {
  const tasks = s.bgTasks?.snapshot().tasks.filter((t) => t.source === 'engine');
  const bg = projectBackgroundActivity({
    bgAlive: s.bgAlive,
    bgPending: s.bgPending,
    tasks,
  });
  return bg.engineActive > 0 || bg.continuationPending > 0;
}

export function hasPendingWork(
  host: PromptActivityHost,
  sessionId: string,
  ignoreIdleAdapter = false,
  ignoreStarting = false,
): boolean {
  const s = host.sessions.get(sessionId);
  if (!s) return false;
  if ((s.adapter && !ignoreIdleAdapter) || (s.starting && !ignoreStarting)) return true;
  return (
    s.meta.status === 'running' ||
    s.meta.status === 'awaiting' ||
    (s.meta.status === 'starting' && !ignoreStarting) ||
    host.dispatchingCount.has(sessionId) ||
    host.pendingDispatchAborts.has(sessionId) ||
    host.steerEcho.hasPending(sessionId) ||
    host.turnOrdering.hasPendingSteer(sessionId) ||
    host.undoingSessions.has(sessionId) ||
    host.compactingSessions?.has(sessionId) === true ||
    host.turnOpen.has(sessionId) ||
    host.worktreeOpsBusy.has(sessionId) ||
    host.seedInflight.has(sessionId) ||
    host.turnRetryOf(sessionId) !== undefined ||
    goalHasPendingWork(host.goalStatus.get(sessionId), ignoreIdleAdapter) ||
    projectBackgroundActivity({
      bgAlive: s.bgAlive,
      bgPending: s.bgPending,
      tasks: s.bgTasks?.snapshot().tasks,
    }).anyActive
  );
}

export function isSessionBusy(host: PromptActivityHost, sessionId: string): boolean {
  const s = host.sessions.get(sessionId);
  if (!s) return false;
  return (
    s.meta.status === 'running' ||
    s.meta.status === 'awaiting' ||
    s.meta.status === 'starting' ||
    host.worktreeOpsBusy.has(sessionId) ||
    host.undoingSessions.has(sessionId) ||
    host.compactingSessions?.has(sessionId) === true
  );
}
