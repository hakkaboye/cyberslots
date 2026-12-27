import { memo } from 'react';
import type { TurnChangeFile, TurnChangesResult } from '@shared/turnChanges';
import { TurnChangesListView as SharedTurnChangesListView } from '@shared-ui/components/TurnChangesListView';
import { BrandSpinner } from './BrandSpinner';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';

interface TurnChangesListProps {
  loading?: boolean;
  error?: string | null;
  result?: TurnChangesResult | null;
  onRetry?: () => void;
  onOpenFile?: (file: TurnChangeFile) => void;
  className?: string;
}

const TurnChangesListView = memo(function TurnChangesList({
  loading,
  error,
  result,
  onRetry,
  onOpenFile,
  className,
}: TurnChangesListProps): JSX.Element {
  const t = useT();
  return (
    <SharedTurnChangesListView
      variant="mobile"
      loading={loading}
      error={error}
      result={result}
      onRetry={onRetry}
      onOpenFile={onOpenFile ? (f) => { haptics.impact('light'); onOpenFile(f); } : undefined}
      className={className}
      spinner={<BrandSpinner size={12} color="var(--accent)" />}
      labels={{
        loading: t('turnChangesLoading'), error: t('turnChangesError'), retry: t('turnChangesRetry'),
        noRecord: t('turnChangesNoRecord'), noSnapshot: t('turnChangesNoSnapshot'), expired: t('turnChangesExpired'),
        shadowDisabled: t('turnChangesShadowDisabled'), unsettled: t('turnChangesUnsettled'),
        sharedTurn: t('turnChangesSharedTurn'), linkedExcluded: t('turnChangesLinkedExcluded'),
        unattributedSubTurns: t('turnChangesUnattributedSubTurns'), unverifiedTurn: t('turnChangesUnverifiedTurn'),
        degradedNoTurnSeq: t('turnChangesDegradedNoTurnSeq'), degradedTransient: t('turnChangesDegradedTransient'),
        degradedLegacyNoStats: t('turnChangesDegradedLegacyNoStats'), degradedMultiGap: t('turnChangesDegradedMultiGap'),
        netNoop: t('turnChangesNetNoop'), notDiffable: t('turnChangesNotDiffable'),
      }}
    />
  );
});

export { TurnChangesListView as TurnChangesList };
