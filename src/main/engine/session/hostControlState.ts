import type { SessionStatus } from '@shared/types';
import { L } from '../../i18n';
import {
  evaluateHostControlCommand,
  type HostControlCommand,
  type HostControlRejectReason,
  type HostControlState,
} from '../ir';

export interface HostControlStateInput {
  readonly status: SessionStatus;
  readonly closing?: boolean;
  readonly undoing?: boolean;
  readonly compacting?: boolean;
  readonly dispatching?: boolean;
  readonly worktreeBusy?: boolean;
  readonly archived?: boolean;
  readonly locked?: boolean;
  readonly cancelling?: boolean;
  readonly raceWriteLocked?: boolean;
  readonly handoffTakingOver?: boolean;
}

/**
 * 校验指定会话是否存在在途的 `cancelSteer` 请求。
 * 真实键为复合键 `${sessionId}\u0000${messageId}`（同时兼容裸 `sessionId`），
 * 供 `sessionCoordinatorAssembly` 与 `SessionManager.isCancelling` 共用，杜绝复合键漏判。
 */
export function hasInFlightSteerCancel(
  steerCancelInFlight: ReadonlyMap<string, { refs: number }>,
  sessionId: string,
): boolean {
  const prefix = `${sessionId}\u0000`;
  for (const [key, entry] of steerCancelInFlight) {
    if ((key === sessionId || key.startsWith(prefix)) && entry.refs > 0) {
      return true;
    }
  }
  return false;
}

/** 根据实时权威赛马写锁键与调用方单次放行键判定本次调用是否受写锁阻断（零多余分支）。 */
export function resolveRaceWriteLockedForCall(
  liveLockKey: string | undefined,
  bypassLockKey?: string,
): boolean {
  return Boolean(liveLockKey && bypassLockKey !== liveLockKey);
}

/** 根据实时 Exit ① 接管租约与调用方内存令牌判定本次调用是否被接管租约阻断（仅非租约持有者生效）。 */
export function resolveHandoffTakingOverForCall(
  activeLeaseToken: string | undefined,
  callLeaseToken?: string,
): boolean {
  return Boolean(activeLeaseToken && callLeaseToken !== activeLeaseToken);
}

/**
 * 构造 `HostControlState` 的唯一共享入口（覆盖全部 6 处 coordinator 构造点）。
 */
export function buildHostControlState(input: HostControlStateInput): HostControlState {
  return {
    status: input.status,
    closing: Boolean(input.closing),
    undoing: Boolean(input.undoing),
    compacting: Boolean(input.compacting),
    dispatching: Boolean(input.dispatching),
    worktreeBusy: Boolean(input.worktreeBusy),
    archived: Boolean(input.archived),
    locked: Boolean(input.locked),
    cancelling: Boolean(input.cancelling),
    ...(input.raceWriteLocked !== undefined ? { raceWriteLocked: input.raceWriteLocked } : {}),
    ...(input.handoffTakingOver !== undefined ? { handoffTakingOver: input.handoffTakingOver } : {}),
  };
}

export function formatHostControlPromptRejection(reason: HostControlRejectReason): string {
  switch (reason) {
    case 'closing':
      return L('会话正在关闭，请稍候再发送', 'Session is closing — please wait');
    case 'undoing':
      return L('会话正在回退，请稍候再发送', 'Session is being rolled back — please wait');
    case 'compacting':
      return L('会话正在压缩上下文，请稍候再发送', 'Session is compacting context — please wait');
    case 'worktree-busy':
      return L(
        '会话正在合流/迁移隔离区，完成后再发送',
        'Session is merging/migrating its isolated checkout — send again once finished',
      );
    case 'race-write-locked':
      return L(
        '关联赛马正在执行写盘阶段，当前宿主对话已锁定写入（可在输入框旁选择本阶段放行）',
        'Linked race is writing to the workspace — host input is locked (unlock for this stage to continue)',
      );
    case 'handoff-taking-over':
      return L(
        '正在将赛马定稿方案交回主对话实施，请稍候',
        'Handing off finalized race plan to host session — please wait',
      );
    case 'archived':
    default:
      return L('已归档不能继续输入，若需要输入请还原归档', 'This chat is archived — restore it before sending messages');
  }
}

export function formatHostControlUndoRejection(reason: HostControlRejectReason): string {
  switch (reason) {
    case 'archived':
      return L('已归档会话不能回退提问', 'Archived sessions cannot undo a prompt');
    case 'status-busy':
      return L('会话进行中，无法回退', 'Session is busy — cannot undo');
    case 'dispatching':
      return L('会话正在投递消息，请稍候再回退', 'Session is dispatching a message — try again shortly');
    case 'undoing':
      return L('会话正在回退，请勿重复操作', 'Session is already being rolled back');
    case 'compacting':
      return L('压缩进行中，结束后才能回退', 'Compaction is in progress — finish it before undoing');
    case 'closing':
      return L('会话正在关闭，请稍候再回退', 'Session is closing — cannot undo');
    case 'cancelling':
      return L('会话正在中止，请稍候再回退', 'Session is cancelling — try again shortly');
    case 'race-write-locked':
      return L(
        '关联赛马正在执行写盘阶段，不能回退宿主对话',
        'Linked race is writing to the workspace — cannot undo host session',
      );
    case 'handoff-taking-over':
      return L(
        '正在交接赛马定稿方案，请稍候再回退',
        'Race handoff is in progress — try again shortly',
      );
    case 'worktree-busy':
    default:
      return L('工作区操作进行中，请稍候再回退', 'Workspace operation is busy — try again shortly');
  }
}

export function formatHostControlStartRejection(reason: HostControlRejectReason): string {
  return reason === 'closing'
    ? L('会话正在关闭，请稍后重试', 'Session is closing — try again shortly')
    : L('会话正在回退，请稍后重试', 'Session is rolling back — try again shortly');
}

export function assertHostControlPromptAllowed(input: HostControlStateInput, cmd: HostControlCommand = 'prompt'): void {
  const decision = evaluateHostControlCommand(buildHostControlState(input), cmd);
  if (!decision.allowed) {
    throw new Error(formatHostControlPromptRejection(decision.reason));
  }
}
