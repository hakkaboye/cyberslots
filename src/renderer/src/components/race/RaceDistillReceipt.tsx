import { memo } from 'react';
import { RaceDistillReceiptView, type RaceDistillReceiptViewProps } from '@shared-ui/components/RaceDistillReceiptView';
import { useT } from '../../i18n';

export type RaceDistillReceiptProps = Omit<RaceDistillReceiptViewProps, 'labels' | 'compact'>;

export const RaceDistillReceipt = memo(function RaceDistillReceipt(props: RaceDistillReceiptProps) {
  const t = useT();
  const labels = { trigger: t('raceDistillTrigger'), running: t('raceDistillRunning'), cancel: t('raceDistillCancel'), done: t('raceDistillDone'), redistill: t('raceDistillRedistill'), undo: t('raceDistillUndo'), retry: t('raceDistillRetry'), contaminated: t('raceDistillContaminated'), errorPrefix: t('raceDistillErrorPrefix'), offerHint: t('raceDistillOfferHint'), apply: t('raceDistillApply'), dismiss: t('raceDistillDismiss'), pendingConfirm: (n: number) => t('raceDistillPendingConfirm', { n }), confirmOverwriteHint: t('raceDistillConfirmOverwriteHint'), confirmOverwriteAction: t('raceDistillConfirmOverwriteAction') };
  return <RaceDistillReceiptView {...props} labels={labels} />;
});

export default RaceDistillReceipt;
