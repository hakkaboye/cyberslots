/**
 * RaceCircuit — 赛程电路 HUD（4 模式参数化 N 节点）：
 *  - 节点集与修复回环支线均由 `@shared/raceFlow#RACE_FLOW_SPECS[mode]` 单一真源派生；
 *  - 双值进度秩 `{ activeIdx, reachedIdx }` 由 `@shared/raceRoleState#resolveRaceCircuitProgress` 统一裁决；
 *  - 几何：前 N-1 格为 `flex-1`、末位为 `flex-none w-16`（64px），第 i 格圆心位于
 *    `(100% - 64px) * (i / (N - 1)) + 32px`，回环支线按 `loopEdge` 参数化计算，零硬编码。
 */

import { Check, CircleHelp } from 'lucide-react';

import { Tip } from '../Tip';
import { resolveRaceWorkflowMode, type RaceStage, type RaceWorkflowMode } from '@shared/race';
import { RACE_FLOW_SPECS } from '@shared/raceFlow';
import { resolveRaceCircuitProgress } from '@shared/raceRoleState';
import {
  resolveRaceCircuitNodeAction,
  resolveRaceCircuitNodeStatus,
  type RaceCircuitAwaitingKind,
  type RaceSteerBadgeSummary,
} from '@shared/raceViewModel';
import { useT, type MsgKey } from '../../i18n';

const STAGE_NODE_META: Record<
  Exclude<RaceStage, 'config'>,
  { labelKey: MsgKey; labelKeyThree?: MsgKey; icon: string }
> = {
  planning: { labelKey: 'raceStagePlanning', labelKeyThree: 'raceStagePlanningThree', icon: '⚑' },
  rebuttal: { labelKey: 'raceStageRebuttal', icon: '⚔' },
  judging: { labelKey: 'raceRoleJudge', icon: '⚖' },
  building: { labelKey: 'raceStageBuilding', icon: '🔨' },
  auditing: { labelKey: 'raceRoleAuditor', icon: '🛡' },
  repairing: { labelKey: 'raceStageRepairing', icon: '⟲' },
  done: { labelKey: 'raceStageStats', icon: '📊' },
};

const AWAITING_TIP_KEY: Record<RaceCircuitAwaitingKind, MsgKey> = {
  decision: 'raceCircuitAwaitingDecisionTip',
  finalize: 'raceCircuitAwaitingFinalizeTip',
  undelivered: 'raceCircuitAwaitingUndeliveredTip',
};

export default function RaceCircuit({
  mode = 'full',
  stage,
  repairRound,
  repairEnd,
  viewing,
  viewingRepair,
  hasRacerC,
  hasError,
  interrupted,
  awaitingKind,
  steerBadges,
  onPick,
  onPickRepair,
  onFocusAwaiting,
}: {
  mode?: RaceWorkflowMode;
  stage: RaceStage;
  repairRound: number;
  /** 回环已收场时的结局（回看标注用）：通过 / 未通过；live 或未发生过 = 缺省。 */
  repairEnd?: 'passed' | 'failed';
  /** 当前正在查看的阶段（回看时高亮对应节点）；缺省=跟随实际 stage。 */
  viewing?: RaceStage;
  /** 回看目标是否为回环支线（高亮弧线而非节点）。 */
  viewingRepair?: boolean;
  /** 是否有三个选手（首节点展示「三规划」）。 */
  hasRacerC?: boolean;
  /** 赛马是否处于阶段错误态（停止进行中脉冲，静态高亮告警）。 */
  hasError?: boolean;
  /** 赛马是否处于打断态（停止进行中脉冲，静态高亮警示）。 */
  interrupted?: boolean;
  /** 当前等待用户交互确认的关口类型（停脉冲 + 呼吸问号 + 可点定位）。 */
  awaitingKind?: RaceCircuitAwaitingKind;
  /** 待读取 / 已退回 steer 指令角标（R8 统一口径）。 */
  steerBadges?: RaceSteerBadgeSummary;
  /** 提供则节点可点击回看（仅已到达、且不是当前进行中的节点）。 */
  onPick?: (stage: RaceStage) => void;
  /** 提供则回环弧可点击回看（仅当有已收笔轮次可看时由父层传入）。 */
  onPickRepair?: () => void;
  /** 点击「等待用户确认」节点时回到现场并聚焦定位到对应待交互卡片。 */
  onFocusAwaiting?: (kind: RaceCircuitAwaitingKind) => void;
}): JSX.Element {
  const t = useT();
  const resolvedMode = resolveRaceWorkflowMode(mode);
  const spec = RACE_FLOW_SPECS[resolvedMode];
  const nodes = spec.circuitStages.map((s) => ({
    stage: s,
    ...STAGE_NODE_META[s as Exclude<RaceStage, 'config'>],
  }));
  const N = nodes.length;
  const { activeIdx, reachedIdx } = resolveRaceCircuitProgress(resolvedMode, stage, repairRound);
  const live = stage === 'repairing';
  const loopEdge = spec.loopEdge;
  const loopMinIdx = loopEdge ? Math.min(loopEdge.from, loopEdge.to) : -1;
  const loopMaxIdx = loopEdge ? Math.max(loopEdge.from, loopEdge.to) : -1;
  const hasLoopGeometry = Boolean(loopEdge && loopMinIdx >= 0 && loopMaxIdx > loopMinIdx && N > 1);
  // 回环是否已发生过（有轮次）或正在发生：仅支持修复回环的模式才渲染。
  const loopShown = hasLoopGeometry && (repairRound > 0 || live);
  const loopClickable = !!onPickRepair;
  const loopLeft = hasLoopGeometry
    ? `calc((100% - 64px) * ${loopMinIdx / (N - 1)} + 31.5px)`
    : undefined;
  const loopWidth = hasLoopGeometry
    ? `calc((100% - 64px) * ${(loopMaxIdx - loopMinIdx) / (N - 1)} + 1px)`
    : undefined;
  // 回看态：正在看的节点与实际进行节点不同时，给它一道环高亮。
  const viewIdx = nodes.findIndex((n) => n.stage === viewing);
  const isReviewing = Boolean(viewingRepair || (viewing !== undefined && viewing !== stage));
  const viewingNode = !!onPick && !viewingRepair && viewIdx >= 0 && viewIdx !== activeIdx;
  const loopLabel = live
    ? t('raceRepairRound', { n: repairRound })
    : `${t('raceRepairRoundHistory', { n: repairRound })}${
        repairEnd ? t(repairEnd === 'passed' ? 'raceRepairOutcomePassed' : 'raceRepairOutcomeFailed') : ''
      }`;
  return (
    <div className="mx-auto w-full max-w-3xl px-6 py-4">
      <div className="flex w-full items-start">
        {nodes.map((n, i) => {
          const label = t(n.labelKeyThree && hasRacerC ? n.labelKeyThree : n.labelKey);
          const finished = stage === 'done';
          const isActive = !finished && activeIdx === i;
          const nodeStatus = resolveRaceCircuitNodeStatus({
            mode: resolvedMode,
            stage,
            repairRound,
            nodeStage: n.stage,
            awaitingKind,
            hasError,
            interrupted,
          });
          const done = nodeStatus === 'done';
          const looping = nodeStatus === 'looping';
          const isAwaiting = nodeStatus === 'awaiting';
          const isRunning = nodeStatus === 'running';
          const isErrored = nodeStatus === 'error';
          const isInterrupted = nodeStatus === 'interrupted';
          const nodeAction = resolveRaceCircuitNodeAction({
            mode: resolvedMode,
            stage,
            repairRound,
            nodeStage: n.stage,
            nodeStatus,
            awaitingKind,
            reviewing: isReviewing,
            isViewingNode: viewingNode && viewIdx === i,
            allowTerminalDonePick: Boolean(onPick),
          });
          const canHandleClick =
            nodeAction.clickable &&
            (nodeAction.kind === 'focus-awaiting' ? Boolean(onFocusAwaiting || onPick) : Boolean(onPick));
          const handleClick = (): void => {
            if (!nodeAction.clickable) return;
            if (nodeAction.kind === 'focus-awaiting') {
              if (onFocusAwaiting) {
                onFocusAwaiting(nodeAction.awaitingKind);
                return;
              }
              onPick?.(n.stage);
              return;
            }
            onPick?.(nodeAction.nextView?.stage ?? stage);
          };
          const tipContent = !canHandleClick
            ? ''
            : nodeAction.kind === 'focus-awaiting'
              ? t(AWAITING_TIP_KEY[nodeAction.awaitingKind])
              : nodeAction.kind === 'back-to-live'
                ? t('raceBackToCurrent', { stage: label })
                : t('raceCircuitViewTitle', { label });
          const steerBadge =
            n.stage === 'building' || n.stage === 'repairing'
              ? steerBadges?.building
              : n.stage === 'auditing'
                ? steerBadges?.auditing
                : undefined;
          const circleClass = done
            ? 'border-accent bg-accent-soft text-accent'
            : looping || isErrored
              ? 'border-err bg-err/10 text-err'
              : isAwaiting
                ? 'border-warn bg-warn/10 text-warn'
                : isInterrupted
                  ? 'border-warn bg-warn/10 text-warn'
                  : isRunning
                    ? 'animate-pulse border-accent bg-accent-soft text-accent'
                    : 'border-line bg-bg-input text-ink-faint';
          const labelClass =
            looping || isErrored
              ? 'font-semibold text-err'
              : isAwaiting
                ? 'font-semibold text-warn'
                : isInterrupted
                  ? 'font-medium text-warn'
                  : isRunning
                    ? 'font-semibold text-accent'
                    : done
                      ? 'text-ink-soft'
                      : 'text-ink-faint';
          return (
            <div key={n.stage} className="flex flex-1 items-start last:flex-none">
              <Tip content={tipContent} disabled={!tipContent} side="bottom">
                <div
                  data-race-circuit-node={n.stage}
                  data-race-circuit-status={nodeStatus}
                  role={canHandleClick ? 'button' : undefined}
                  tabIndex={canHandleClick ? 0 : undefined}
                  aria-label={tipContent || undefined}
                  className={`group flex w-16 shrink-0 flex-col items-center gap-1.5 ${canHandleClick ? 'cursor-pointer' : ''}`}
                  onClick={canHandleClick ? handleClick : undefined}
                  onKeyDown={
                    canHandleClick
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            handleClick();
                          }
                        }
                      : undefined
                  }
                >
                  <div
                    className={`relative flex h-9 w-9 items-center justify-center rounded-full border text-[15px] transition ${circleClass}${
                      viewingNode && viewIdx === i ? ' ring-2 ring-accent' : ''
                    }${canHandleClick && !isActive && !isAwaiting ? ' group-hover:border-ink-soft group-hover:text-ink-soft' : ''}${
                      canHandleClick && isAwaiting ? ' group-hover:bg-warn/15' : ''
                    }`}
                  >
                    {done ? (
                      <Check size={15} />
                    ) : isAwaiting ? (
                      <CircleHelp size={15} className="animate-pulse" />
                    ) : (
                      n.icon
                    )}
                    {steerBadge && steerBadge.count > 0 && (
                      <Tip
                        content={t(
                          steerBadge.returned ? 'raceCircuitSteerReturnedTip' : 'raceCircuitSteerWaitingTip',
                          { n: steerBadge.count },
                        )}
                      >
                        <span
                          data-race-circuit-steer-badge={n.stage}
                          className={`absolute -right-1.5 -top-1.5 flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 text-[9.5px] font-bold leading-none text-white shadow-sm ${
                            steerBadge.returned ? 'bg-warn' : 'bg-accent'
                          }`}
                        >
                          {steerBadge.count}
                        </span>
                      </Tip>
                    )}
                  </div>
                  <span className={`whitespace-nowrap text-[11px] ${labelClass}`}>
                    {label}
                  </span>
                </div>
              </Tip>
              {i < N - 1 && (
                <div className={`mt-[17px] h-px flex-1 ${reachedIdx > i ? 'bg-accent' : 'bg-line'}`} />
              )}
            </div>
          );
        })}
      </div>
      {/* 修复回环支线：按 `spec.loopEdge` 与节点数 N 参数化落位两节点圆心，纯 CSS 无 ResizeObserver。 */}
      {loopShown && loopLeft && loopWidth && (
        <div className="relative mt-0.5 h-9 w-full">
          <Tip content={loopClickable ? t('raceRepairLoopTitle') : ''}>
            <div
              role={loopClickable ? 'button' : undefined}
              tabIndex={loopClickable ? 0 : undefined}
              onClick={loopClickable ? onPickRepair : undefined}
              onKeyDown={
                loopClickable
                  ? (e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onPickRepair!();
                      }
                    }
                  : undefined
              }
              className={`absolute flex flex-col items-center ${loopClickable ? 'cursor-pointer' : ''}`}
              style={{ left: loopLeft, width: loopWidth }}
            >
              <div
                className={`h-3 w-full rounded-b-[10px] border-x border-b border-dashed transition ${
                  live ? 'race-repair-loop--live border-err' : viewingRepair ? 'border-accent' : 'border-line'
                }${viewingRepair ? ' ring-2 ring-accent' : ''}`}
              />
              <span
                className={`mt-0.5 whitespace-nowrap text-[10px] transition ${
                  live ? 'text-err' : viewingRepair ? 'font-semibold text-accent' : 'text-ink-faint'
                }`}
              >
                {loopLabel}
              </span>
            </div>
          </Tip>
        </div>
      )}
    </div>
  );
}
