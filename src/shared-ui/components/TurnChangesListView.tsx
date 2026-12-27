/**
 * TurnChangesListView — 本轮文件变更列表（跨端唯一共享视图，契约 455）。
 *
 * 约束：
 * - 相对路径导入 `./DiffStat` 与 `./RowIconSlot`，零 `@shared-ui/*` 自别名；
 * - 零 `useT()`、零原生 `title=`、零 DOM 全局、零 `fixed inset-0`、零 Box-in-Box 嵌套边框（D1/D2/D4）。
 */

import type { ReactNode } from 'react';

import { changeStatCh } from '@shared/changeStats';
import type { TurnChangeFile, TurnChangesResult } from '@shared/turnChanges';

import { DiffStat } from './DiffStat';
import { RowIconSlot } from './RowIconSlot';

export interface TurnChangesListLabels {
  loading: string;
  error: string;
  retry: string;
  noRecord: string;
  noSnapshot: string;
  expired: string;
  shadowDisabled: string;
  unsettled: string;
  sharedTurn: string;
  linkedExcluded: string;
  unattributedSubTurns: string;
  unverifiedTurn: string;
  degradedNoTurnSeq: string;
  degradedTransient: string;
  degradedLegacyNoStats: string;
  degradedMultiGap: string;
  netNoop: string;
  notDiffable: string;
}

export interface TurnChangesListViewProps {
  variant?: 'desktop' | 'compact' | 'mobile';
  loading?: boolean;
  error?: string | null;
  result?: TurnChangesResult | null;
  labels: TurnChangesListLabels;
  spinner?: ReactNode;
  onRetry?: () => void;
  onOpenFile?: (file: TurnChangeFile) => void;
  className?: string;
}

const STATUS_TO_CHANGE_KIND = {
  added: 'add',
  modified: 'modify',
  deleted: 'delete',
} as const;

function statusHintOf(result: TurnChangesResult, labels: TurnChangesListLabels): string {
  switch (result.status) {
    case 'no-record':
      return labels.noRecord;
    case 'no-snapshot':
      return labels.noSnapshot;
    case 'expired':
      return labels.expired;
    case 'shadow-disabled':
      return labels.shadowDisabled;
    case 'unsettled':
      return labels.unsettled;
    default:
      return labels.noRecord;
  }
}

function collectNotes(result: TurnChangesResult, labels: TurnChangesListLabels): string[] {
  const notes: string[] = [];
  if (result.sharedTurn) notes.push(labels.sharedTurn);
  if (result.hasLinkedExcluded) notes.push(labels.linkedExcluded);
  if (result.hasUnattributedSubTurns) notes.push(labels.unattributedSubTurns);
  if (result.unverifiedTurn) notes.push(labels.unverifiedTurn);
  switch (result.degradedReason) {
    case 'no-turn-seq':
      notes.push(labels.degradedNoTurnSeq);
      break;
    case 'transient-shadow-error':
      notes.push(labels.degradedTransient);
      break;
    case 'legacy-no-stats':
      notes.push(labels.degradedLegacyNoStats);
      break;
    case 'multi-record-gap':
      notes.push(labels.degradedMultiGap);
      break;
    default:
      break;
  }
  return notes;
}

export function TurnChangesListView({
  variant = 'compact',
  loading = false,
  error = null,
  result = null,
  labels,
  spinner,
  onRetry,
  onOpenFile,
  className = '',
}: TurnChangesListViewProps): JSX.Element {
  const isMobile = variant === 'mobile';
  const rowClass = isMobile
    ? 'flex min-h-9 w-full items-center gap-2 rounded-md px-2 text-left text-[12.5px] transition-colors active:bg-bg-hover'
    : 'flex h-6 w-full items-center gap-2 rounded-sm px-1.5 text-left text-[11.5px] transition-colors hover:bg-bg-hover';

  if (loading) {
    return (
      <div className={`flex items-center gap-2 px-1.5 py-2 text-[11.5px] text-ink-faint whitespace-normal ${className}`}>
        {spinner ? <RowIconSlot>{spinner}</RowIconSlot> : null}
        <span>{labels.loading}</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className={`flex items-center justify-between gap-2 px-1.5 py-2 text-[11.5px] text-err whitespace-normal ${className}`}>
        <span className="min-w-0 flex-1">{labels.error}</span>
        {onRetry ? (
          <button
            type="button"
            onClick={onRetry}
            className={
              isMobile
                ? 'shrink-0 rounded-md min-h-9 px-2.5 text-[11.5px] text-ink-soft active:bg-bg-hover'
                : 'shrink-0 rounded-sm px-1.5 py-0.5 text-[11px] text-ink-soft hover:bg-bg-hover hover:text-ink'
            }
          >
            {labels.retry}
          </button>
        ) : null}
      </div>
    );
  }

  if (!result) {
    return (
      <div className={`px-1.5 py-2 text-[11.5px] text-ink-faint whitespace-normal ${className}`}>
        {labels.noSnapshot}
      </div>
    );
  }

  const notes = collectNotes(result, labels);
  if (result.status !== 'ok' || result.files.length === 0) {
    return (
      <div className={`flex flex-col gap-1 px-1.5 py-2 text-[11.5px] text-ink-faint whitespace-normal ${className}`}>
        <span>{statusHintOf(result, labels)}</span>
        {notes.length > 0 ? (
          <span className="text-[10.5px] text-ink-faint/80">{notes.join(' · ')}</span>
        ) : null}
      </div>
    );
  }

  const colCh = changeStatCh(result.files, 2);

  return (
    <div className={`flex flex-col gap-1 whitespace-normal ${className}`}>
      <div className="flex flex-col">
        {result.files.map((file) => {
          const disabled = !file.diffable || !onOpenFile;
          const badge = file.netNoop ? labels.netNoop : !file.diffable ? labels.notDiffable : null;
          return (
            <button
              key={`${file.root ?? ''}\0${file.path}`}
              type="button"
              disabled={disabled}
              onClick={disabled ? undefined : () => onOpenFile(file)}
              className={`${rowClass} ${
                disabled
                  ? 'cursor-default text-ink-faint'
                  : isMobile
                    ? 'cursor-pointer text-ink-soft active:text-ink'
                    : 'cursor-pointer text-ink-soft hover:text-ink'
              }`}
            >
              <span className="min-w-0 flex-1 truncate">{file.name}</span>
              {badge ? (
                <span className="shrink-0 whitespace-nowrap text-[10px] text-ink-faint/80">{badge}</span>
              ) : null}
              <DiffStat
                adds={file.adds}
                dels={file.dels}
                ch={colCh}
                changeKind={STATUS_TO_CHANGE_KIND[file.status]}
                letterSlot
                className="shrink-0"
              />
            </button>
          );
        })}
      </div>
      {notes.length > 0 ? (
        <div className="px-1.5 pb-1 text-[10.5px] text-ink-faint/80">{notes.join(' · ')}</div>
      ) : null}
    </div>
  );
}
