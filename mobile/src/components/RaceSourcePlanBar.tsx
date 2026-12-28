import { memo } from 'react';
import { RaceSourcePlanBarView } from '@shared-ui/components/RaceSourcePlanBarView';
import { useT } from '../i18n';

export interface RaceSourcePlanBarProps {
  readonly label: string;
  readonly summary: string;
  readonly expanded: boolean;
  readonly body: string;
  readonly onToggleExpand: () => void;
  readonly onRemove?: () => void;
}

export const RaceSourcePlanBar = memo(function RaceSourcePlanBar(props: RaceSourcePlanBarProps) {
  const t = useT();
  return (
    <RaceSourcePlanBarView
      {...props}
      compact
      expandLabel={t('raceSourcePlanExpand')}
      collapseLabel={t('raceSourcePlanCollapse')}
      removeLabel={t('raceSourcePlanRemove')}
    />
  );
});

export default RaceSourcePlanBar;
