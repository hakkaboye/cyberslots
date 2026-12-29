/**
 * RaceDistillReceiptView — 跨端通道 A 需求提炼回执与触发条共享视图（R7-P 纯净，零 store / useT）。
 *
 * 视觉纪律：D1/D2 无套娃实线框（柔和底衬）、全部操作按钮为同级兄弟（零嵌套）、A7 窄宽弹性退避。
 */

import React from 'react';
import { Sparkles } from 'lucide-react';
import type { RaceDistillStatus } from '@shared/raceDistill';

export interface RaceDistillReceiptLabels {
  readonly trigger: string;
  readonly running: string;
  readonly cancel: string;
  readonly done: string;
  readonly redistill: string;
  readonly undo: string;
  readonly retry: string;
  readonly contaminated: string;
  readonly errorPrefix: string;
  readonly offerHint: string;
  readonly apply: string;
  readonly dismiss: string;
  readonly pendingConfirm: (count: number) => string;
  readonly confirmOverwriteHint: string;
  readonly confirmOverwriteAction: string;
}

export interface RaceDistillReceiptViewProps {
  readonly status: 'idle' | RaceDistillStatus;
  readonly showTrigger: boolean;
  readonly hasPendingOffer: boolean;
  readonly canUndo: boolean;
  readonly confirmRedistillPending?: boolean;
  readonly pendingConfirmCount: number;
  readonly error?: string | null;
  readonly compact?: boolean;
  readonly disabled?: boolean;
  readonly labels: RaceDistillReceiptLabels;
  readonly onStart: () => void;
  readonly onConfirmRedistill?: () => void;
  readonly onDismissConfirmRedistill?: () => void;
  readonly onCancel: () => void;
  readonly onUndo: () => void;
  readonly onApplyOffer: () => void;
  readonly onDismissOffer: () => void;
  readonly onJumpPendingConfirm?: () => void;
}

export function RaceDistillReceiptView({
  status,
  showTrigger,
  hasPendingOffer,
  canUndo,
  confirmRedistillPending = false,
  pendingConfirmCount,
  error,
  compact = false,
  disabled = false,
  labels,
  onStart,
  onConfirmRedistill,
  onDismissConfirmRedistill,
  onCancel,
  onUndo,
  onApplyOffer,
  onDismissOffer,
  onJumpPendingConfirm,
}: RaceDistillReceiptViewProps): React.ReactElement | null {
  const btnCls = `inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-full px-2.5 text-[11px] font-medium transition-colors hover:bg-bg-hover hover:text-ink disabled:opacity-50 ${compact ? 'h-7' : 'h-6'}`;

  if (hasPendingOffer) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex flex-wrap items-center gap-1.5 rounded-lg bg-bg-panel/70 px-2.5 py-1.5 text-[11.5px] text-ink-soft"
        data-testid="race-distill-offer"
      >
        <span className="min-w-0 flex-1 truncate">{labels.offerHint}</span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <button type="button" disabled={disabled} onClick={onApplyOffer} className={`${btnCls} text-ink`}>
            {labels.apply}
          </button>
          <button type="button" onClick={onDismissOffer} className={`${btnCls} text-ink-faint`}>
            {labels.dismiss}
          </button>
        </div>
      </div>
    );
  }

  if (status === 'running') {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex items-center gap-2 rounded-lg bg-bg-panel/70 px-2.5 py-1.5 text-[11.5px] text-ink-soft"
        data-testid="race-distill-running"
      >
        <span className="min-w-0 flex-1 truncate">{labels.running}</span>
        <button type="button" onClick={onCancel} className={`${btnCls} text-ink-faint`}>
          {labels.cancel}
        </button>
      </div>
    );
  }

  if (status === 'done') {
    if (confirmRedistillPending && onConfirmRedistill) {
      return (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center gap-1.5 rounded-lg bg-warn/10 px-2.5 py-1.5 text-[11.5px] text-warn"
          data-testid="race-distill-confirm-overwrite"
        >
          <span className="min-w-0 flex-1 break-words">{labels.confirmOverwriteHint}</span>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <button type="button" disabled={disabled} onClick={onConfirmRedistill} className={`${btnCls} text-warn`}>
              {labels.confirmOverwriteAction}
            </button>
            {onDismissConfirmRedistill && (
              <button type="button" onClick={onDismissConfirmRedistill} className={`${btnCls} text-ink-faint`}>
                {labels.cancel}
              </button>
            )}
          </div>
        </div>
      );
    }

    return (
      <div
        role="status"
        aria-live="polite"
        className="flex flex-wrap items-center gap-1.5 rounded-lg bg-bg-panel/70 px-2.5 py-1.5 text-[11.5px] text-ink-soft"
        data-testid="race-distill-done"
      >
        <span className="shrink-0 whitespace-nowrap font-medium text-ink">{labels.done}</span>
        {pendingConfirmCount > 0 && onJumpPendingConfirm && (
          <button
            type="button"
            onClick={onJumpPendingConfirm}
            className={`${btnCls} bg-warn/10 text-warn`}
          >
            {labels.pendingConfirm(pendingConfirmCount)}
          </button>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {canUndo && (
            <button type="button" onClick={onUndo} className={`${btnCls} text-ink-faint`}>
              {labels.undo}
            </button>
          )}
          <button type="button" disabled={disabled} onClick={onStart} className={`${btnCls} text-ink-soft`}>
            {labels.redistill}
          </button>
        </div>
      </div>
    );
  }

  if (status === 'contaminated') {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center gap-1.5 rounded-lg bg-warn/10 px-2.5 py-1.5 text-[11.5px] text-warn"
        data-testid="race-distill-contaminated"
      >
        <span className="min-w-0 flex-1 break-words">{labels.contaminated}</span>
        <button type="button" disabled={disabled} onClick={onStart} className={`${btnCls} text-warn`}>
          {labels.retry}
        </button>
      </div>
    );
  }

  if (status === 'error') {
    const fullError = error ? `${labels.errorPrefix}${error}` : labels.errorPrefix;
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center gap-1.5 rounded-lg bg-err/10 px-2.5 py-1.5 text-[11.5px] text-err"
        data-testid="race-distill-error"
      >
        <span className="min-w-0 flex-1 break-words">{fullError}</span>
        <button type="button" disabled={disabled} onClick={onStart} className={`${btnCls} text-err`}>
          {labels.retry}
        </button>
      </div>
    );
  }

  if (!showTrigger) return null;

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onStart}
      data-testid="race-distill-trigger"
      className="inline-flex h-[26px] shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full bg-bg-hover/85 px-2.5 text-[11px] font-medium text-ink transition-colors hover:bg-bg-hover active:scale-[0.98] disabled:opacity-50"
    >
      <Sparkles size={11} className="shrink-0 opacity-80" />
      <span>{labels.trigger}</span>
    </button>
  );
}

export default RaceDistillReceiptView;
