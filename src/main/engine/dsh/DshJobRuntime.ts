/**
 * DshJobRuntime — DSH 通用后台作业（`job/registered` / `job/settled`）入账与结算。
 *
 * 协议事实（0.4.0-rc.1 实机录制，bash `run_in_background: true`）：
 * - `job/registered`：`{ jobId, owner, kind, label, startedAt, toolCall: { callId, rootCallId } }`，
 *   bash 作业的 `kind` 为 `'bash'`、`label` 为命令行；上游 workflow 工具已移除，
 *   `kind === 'workflow'` 的旧记录仍由 `tool-workflow/*` 事件权威驱动，
 *   `kind === 'subagent'` 的派发/结算由子代理运行时负责，两者都不在这里重复入账。
 * - 工具回执正文只是 `started background job <jobId>`（`isError: false`），不代表作业结束。
 * - `job/settled`：`{ jobId, kind, status, detail?, finishedAt }`，终态词表为
 *   `completed | killed | failed`（见上游 `dsh-jobs` 的 `JobOutcome`；非零退出仍报
 *   `completed` 并把 exit code 写进 `detail`，与前台渲染同口径）。
 * - 另有 `user/message`（`source.kind === 'tool-jobs'`）的结算通知
 *   `background job <jobId> (<label>) finished [status: <status>…]`，与 `job/settled`
 *   同义但可能独立到达/缺失，故两条路径都接、重复结算按账本幂等吸收。
 */
import type { BackgroundTaskStatus } from '@shared/backgroundTask';
import type { BackgroundLedger } from '../backgroundLedger';
import type { DshRailTasks } from './dshRailTasks';

export interface DshJobRegisterInput {
  jobId: string;
  jobKind: string;
  label: string;
  callId?: string;
}

export interface DshJobSettleInput {
  jobId: string;
  jobKind: string;
  status: string;
  detail?: string;
}

/** 上游 `JobOutcome.status`（completed/killed/failed）→ 跨端 `BackgroundTaskStatus`；未识别的未来词如实标 lost。 */
export function dshJobTerminalStatus(status: string | undefined): BackgroundTaskStatus {
  if (status === 'completed') return 'completed';
  if (status === 'killed' || status === 'cancelled' || status === 'canceled') return 'canceled';
  if (status === 'failed') return 'failed';
  return 'lost';
}

export class DshJobRuntime {
  constructor(
    private readonly bg: BackgroundLedger,
    private readonly rail: DshRailTasks,
  ) {}

  /** 归属护栏：workflow run 由 tool-workflow/* 驱动、子代理作业由子代理运行时驱动，通用通道不重复入账。 */
  private ownedElsewhere(jobKind: string): boolean {
    return jobKind === 'workflow' || jobKind === 'subagent';
  }

  register(evt: DshJobRegisterInput): void {
    if (!evt.jobId || this.ownedElsewhere(evt.jobKind)) return;
    // 已结算（tombstone）或已在册都不重复登记：follow 快照重放与迟到帧会同 id 再来一次。
    if (this.bg.isAlive(evt.jobId)) return;
    const title = evt.label.trim() || evt.jobId;
    this.bg.register(evt.jobId, { title, taskKind: 'job' });
    this.rail.jobStart(evt.jobId, evt.jobKind, title);
  }

  settle(evt: DshJobSettleInput): void {
    if (!evt.jobId || this.ownedElsewhere(evt.jobKind)) return;
    this.settleById(evt.jobId, dshJobTerminalStatus(evt.status));
  }

  /** `tool-jobs` 结算通知兜底：与 `job/settled` 同义，重复结算由账本/rail 幂等吸收。 */
  settleNotice(text: string | undefined): void {
    const jobId = /background job (\S+)\s*\(/i.exec(text ?? '')?.[1];
    if (!jobId) return;
    const status = /\[status:\s*([a-z_]+)/i.exec(text ?? '')?.[1];
    this.settleById(jobId, dshJobTerminalStatus(status));
  }

  private settleById(jobId: string, status: BackgroundTaskStatus): void {
    this.bg.settle({ key: jobId, taskKind: 'job', onUnderflow: 'ignore', expectContinuation: false });
    this.rail.jobEnd(jobId, status);
  }
}
