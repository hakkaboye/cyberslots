import { canCompactSession, isSessionArchiveBlocked } from '@shared/sessionActivity';
import type { SessionStatus } from '@shared/types';

export interface HostControlState {
  readonly status: SessionStatus;
  readonly closing: boolean;
  readonly undoing: boolean;
  readonly compacting: boolean;
  readonly dispatching: boolean;
  readonly worktreeBusy: boolean;
  readonly archived: boolean;
  readonly locked: boolean;
  readonly cancelling: boolean;
  /** 宿主挂接的赛马正处于写盘阶段且未放行（由 `raceHoldsWriteLock` 唯一真源派生）。 */
  readonly raceWriteLocked?: boolean;
  /** Exit ① 赛马接管租约活跃中（仅对非本租约持有者生效，杜绝静默窗并发插入）。 */
  readonly handoffTakingOver?: boolean;
}

export type HostControlCommand =
  | 'startRuntime'
  | 'prompt'
  | 'steer'
  | 'setGoal'
  | 'continueTurn'
  | 'undo'
  | 'compact'
  | 'archive'
  | 'worktreeOp'
  | 'worktreePlanBranch'
  | 'close';

export type HostControlRejectReason =
  | 'closing'
  | 'undoing'
  | 'cancelling'
  | 'compacting'
  | 'archived'
  | 'locked'
  | 'worktree-busy'
  | 'dispatching'
  | 'status-busy'
  | 'race-write-locked'
  | 'handoff-taking-over';

export type HostControlDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: HostControlRejectReason };

/** 纯宿主控制面状态机：裁决 startRuntime / prompt / undo / compact / archive / worktreeOp / close 互斥边界。 */
export function evaluateHostControlCommand(
  state: HostControlState,
  command: HostControlCommand,
): HostControlDecision {
  if (command === 'close') return { allowed: true };

  if (state.closing) return { allowed: false, reason: 'closing' };

  if (command === 'startRuntime') {
    if (state.undoing) return { allowed: false, reason: 'undoing' };
    return { allowed: true };
  }

  if (state.undoing) return { allowed: false, reason: 'undoing' };
  if (state.cancelling) return { allowed: false, reason: 'cancelling' };

  if (command === 'archive') {
    if (state.locked) return { allowed: false, reason: 'locked' };
    if (state.compacting) return { allowed: false, reason: 'compacting' };
    if (state.worktreeBusy) return { allowed: false, reason: 'worktree-busy' };
    if (
      isSessionArchiveBlocked({
        locked: state.locked,
        status: state.status,
        dispatching: state.dispatching,
        undoing: state.undoing,
        compacting: state.compacting,
      })
    ) {
      return { allowed: false, reason: state.dispatching ? 'dispatching' : 'status-busy' };
    }
    return { allowed: true };
  }

  if (command === 'prompt' || command === 'steer' || command === 'setGoal') {
    if (state.compacting) return { allowed: false, reason: 'compacting' };
    if (state.archived) return { allowed: false, reason: 'archived' };
    if (state.worktreeBusy) return { allowed: false, reason: 'worktree-busy' };
    if (state.handoffTakingOver) return { allowed: false, reason: 'handoff-taking-over' };
    if (state.raceWriteLocked) return { allowed: false, reason: 'race-write-locked' };
    return { allowed: true };
  }

  if (command === 'continueTurn') {
    if (state.compacting) return { allowed: false, reason: 'compacting' };
    if (state.archived) return { allowed: false, reason: 'archived' };
    if (state.worktreeBusy) return { allowed: false, reason: 'worktree-busy' };
    if (state.handoffTakingOver) return { allowed: false, reason: 'handoff-taking-over' };
    if (state.raceWriteLocked) return { allowed: false, reason: 'race-write-locked' };
    if (state.dispatching) return { allowed: false, reason: 'dispatching' };
    if (state.status === 'running' || state.status === 'awaiting' || state.status === 'starting') {
      return { allowed: false, reason: 'status-busy' };
    }
    return { allowed: true };
  }

  if (command === 'compact') {
    if (state.compacting) return { allowed: false, reason: 'compacting' };
    if (state.archived) return { allowed: false, reason: 'archived' };
    if (state.worktreeBusy) return { allowed: false, reason: 'worktree-busy' };
    if (state.handoffTakingOver) return { allowed: false, reason: 'handoff-taking-over' };
    if (
      !canCompactSession({
        archived: state.archived,
        status: state.status,
        dispatching: state.dispatching,
        undoing: state.undoing,
        compacting: state.compacting,
      })
    ) {
      return { allowed: false, reason: state.dispatching ? 'dispatching' : 'status-busy' };
    }
    return { allowed: true };
  }

  if (command === 'undo') {
    if (state.archived) return { allowed: false, reason: 'archived' };
    if (state.compacting) return { allowed: false, reason: 'compacting' };
    if (state.worktreeBusy) return { allowed: false, reason: 'worktree-busy' };
    if (state.handoffTakingOver) return { allowed: false, reason: 'handoff-taking-over' };
    if (state.raceWriteLocked) return { allowed: false, reason: 'race-write-locked' };
    if (state.dispatching) return { allowed: false, reason: 'dispatching' };
    if (state.status === 'running' || state.status === 'awaiting') {
      return { allowed: false, reason: 'status-busy' };
    }
    return { allowed: true };
  }

  // command === 'worktreeOp' | 'worktreePlanBranch'
  if (state.compacting) return { allowed: false, reason: 'compacting' };
  if (state.worktreeBusy) return { allowed: false, reason: 'worktree-busy' };
  if (state.handoffTakingOver) return { allowed: false, reason: 'handoff-taking-over' };
  if (state.raceWriteLocked) return { allowed: false, reason: 'race-write-locked' };
  if (state.dispatching) return { allowed: false, reason: 'dispatching' };
  if (
    state.status === 'running' ||
    state.status === 'starting' ||
    (command === 'worktreeOp' && state.status === 'awaiting')
  ) {
    return { allowed: false, reason: 'status-busy' };
  }
  return { allowed: true };
}

/** 异步启动/重连/热切换落地窗口是否必须中止写回。 */
export function shouldAbortRuntimeStart(
  state: Pick<HostControlState, 'closing' | 'undoing'>,
  startGen: number,
  currentGen: number,
  startEpoch: number,
  currentEpoch: number,
): boolean {
  return state.closing || state.undoing || startGen !== currentGen || startEpoch !== currentEpoch;
}
