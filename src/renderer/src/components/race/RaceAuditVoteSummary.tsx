import { memo, useMemo } from 'react';
import {
  RaceAuditVoteSummaryView,
  type RaceAuditVoteSummaryItem,
} from '@shared-ui/components/RaceAuditVoteSummaryView';
import type { AuditorRole } from '@shared/raceAuditRoles';
import { useT } from '../../i18n';

export const RaceAuditVoteSummary = memo(function RaceAuditVoteSummary({
  items,
  onSelect,
  compact,
  className,
}: {
  items: readonly RaceAuditVoteSummaryItem[];
  onSelect?: (role: AuditorRole) => void;
  compact?: boolean;
  className?: string;
}): JSX.Element | null {
  const t = useT();
  const labels = useMemo(
    () => ({
      pass: t('raceAuditVotePass'),
      fail: (n: number) => t('raceAuditVoteFail', { n }),
      fault: t('raceAuditVoteFault'),
    }),
    [t],
  );
  return (
    <RaceAuditVoteSummaryView
      items={items}
      labels={labels}
      onSelect={onSelect}
      compact={compact}
      className={className}
    />
  );
});
