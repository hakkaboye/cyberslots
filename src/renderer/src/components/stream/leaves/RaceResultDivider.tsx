/**
 * RaceResultDivider — 赛马结果里程碑卡片（赛马完成后回流到宿主对话的时间线节点）。
 * 采用克制轻柔的提问同系底衬（bg-bg-hover/65 + 极淡描边），避免在长文流里混入正文。
 * 从 MessageItem.tsx 抽出至 stream/leaves/（设计 §3.5 宿主叶子）。
 *
 * 徽标两轴正交（v12）：
 *  - 模式轴（`deliveryKind === 'plan'`）唯一决定 `plan_only` 语义；
 *  - 审计轴（`auditStatus === 'not_run'`）仅抑制审计徽标并阻断人工放行推断；
 *  - 所有徽标裁决统一委托 `@shared/raceResultReport#resolveRaceResultCardBadges`。
 */

import { ArrowUpRight } from 'lucide-react';

import { deriveRaceResultHandoffDisplayState } from '@shared/domain/session';
import { resolveRaceResultCardBadges } from '@shared/raceResultReport';
import type { UnifiedMessage } from '@shared/types';
import { useT } from '../../../i18n';
import { useRaceStore } from '../../../store/raceStore';

export function RaceResultDivider({
  msg,
}: {
  msg: Extract<UnifiedMessage, { kind: 'user' | 'race_result' }>;
}): JSX.Element {
  const t = useT();
  const r = msg.raceResult!;
  const openRace = useRaceStore((s) => s.openRace);
  const badges = resolveRaceResultCardBadges(r);
  const handoffDisplay = msg.kind === 'race_result' ? deriveRaceResultHandoffDisplayState(msg.handoff) : undefined;

  const titleText =
    badges.titleKind === 'plan_only'
      ? t('raceResultPlanOnly')
      : badges.titleKind === 'audit'
        ? t('raceResultAuditSummaryTitle')
        : t('raceResultTitle');

  const auditBadge =
    badges.auditBadgeKind === 'passed' ? (
      <span className="rounded-md bg-ok/10 px-1.5 py-0.5 text-[10.5px] font-medium text-ok">
        {t('raceResultAuditPassed')}
      </span>
    ) : badges.auditBadgeKind === 'failed' ? (
      <span className="rounded-md bg-warn/10 px-1.5 py-0.5 text-[10.5px] font-medium text-warn">
        {t('raceResultAuditFailed')}
      </span>
    ) : null;

  const deliveryBadge = (() => {
    switch (badges.deliveryBadgeKind) {
      case 'plan_finalized':
        return (
          <span className="rounded-md bg-ok/10 px-1.5 py-0.5 text-[10.5px] font-medium text-ok">
            {t('raceResultPlanFinalized')}
          </span>
        );
      case 'plan_not_finalized':
        return (
          <span className="rounded-md bg-err/10 px-1.5 py-0.5 text-[10.5px] font-medium text-err">
            {t('raceResultPlanNotFinalized')}
          </span>
        );
      case 'overridden':
        return (
          <span className="rounded-md bg-warn/10 px-1.5 py-0.5 text-[10.5px] font-medium text-warn">
            {t('raceResultDeliveredOverride')}
          </span>
        );
      case 'delivered':
        return (
          <span className="rounded-md bg-ok/10 px-1.5 py-0.5 text-[10.5px] font-medium text-ok">
            {t('raceResultDelivered')}
          </span>
        );
      case 'reopened':
        return (
          <span className="rounded-md bg-warn/10 px-1.5 py-0.5 text-[10.5px] font-medium text-warn">
            {t('raceResultReopened')}
          </span>
        );
      case 'not_delivered':
      default:
        return (
          <span className="rounded-md bg-err/10 px-1.5 py-0.5 text-[10.5px] font-medium text-err">
            {t('raceResultNotDelivered')}
          </span>
        );
    }
  })();

  const handoffLabel =
    handoffDisplay === 'pending'
      ? t('raceResultHandoffPending')
      : handoffDisplay === 'inline-consumed'
        ? t('raceResultHandoffInline')
        : handoffDisplay === 'consumed'
          ? t('raceResultHandoffConsumed')
          : null;

  return (
    <div
      data-race-result-card=""
      data-race-handoff-state={handoffDisplay}
      className="my-2 flex w-full flex-wrap items-center justify-center gap-x-1.5 gap-y-1 rounded-2xl border border-line/40 bg-bg-hover/65 px-3.5 py-2 text-[11.5px] text-ink-faint select-none"
    >
      <span className="text-[13px] leading-none select-none">🏇</span>
      <span className="font-medium text-ink">{titleText}</span>
      {badges.showVersion && (
        <span className="rounded-md border border-line/70 px-1.5 py-0.5 font-mono text-[10px] text-ink-faint">
          v{r.version}
        </span>
      )}
      {auditBadge}
      {deliveryBadge}
      {r.repairRound > 0 && (
        <span className="rounded-md bg-bg-input px-1.5 py-0.5 text-[10px] text-ink-faint">
          {t('raceResultRepairRound', { n: r.repairRound })}
        </span>
      )}
      {handoffLabel && (
        <span className="rounded-md bg-bg-input px-1.5 py-0.5 text-[10px] text-ink-faint">
          {handoffLabel}
        </span>
      )}
      <button
        type="button"
        onClick={() => openRace(r.raceId)}
        className="ml-1 inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-active/50 hover:text-accent"
      >
        <span>{t('raceResultViewFull')}</span>
        <ArrowUpRight size={11} />
      </button>
    </div>
  );
}
