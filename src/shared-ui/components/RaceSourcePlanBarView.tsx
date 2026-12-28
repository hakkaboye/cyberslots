/**
 * RaceSourcePlanBarView — 跨端「源方案 / 冻结方案」折叠条共享视图（R7-P 纯净，零 store / useT）。
 *
 * 视觉纪律：D1/D2 无套娃实线框（轻底衬）、展开/移除为同级兄弟按钮（零嵌套）、A7 窄宽弹性退避。
 */

import React from 'react';

export interface RaceSourcePlanBarViewProps {
  readonly label: string;
  readonly summary: string;
  readonly expanded: boolean;
  readonly expandLabel: string;
  readonly collapseLabel: string;
  readonly removeLabel: string;
  readonly body: string;
  readonly compact?: boolean;
  readonly onToggleExpand: () => void;
  readonly onRemove?: () => void;
}

export function RaceSourcePlanBarView({
  label,
  summary,
  expanded,
  expandLabel,
  collapseLabel,
  removeLabel,
  body,
  compact = false,
  onToggleExpand,
  onRemove,
}: RaceSourcePlanBarViewProps): React.ReactElement {
  return (
    <div
      className="rounded-lg bg-surface-soft/70 text-ink"
      data-testid="race-source-plan-bar"
    >
      <div className={`flex items-center gap-2 ${compact ? 'min-h-[44px] px-3 py-1.5' : 'px-3 py-2'}`}>
        <button
          type="button"
          onClick={onToggleExpand}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-2 text-left text-[12px] leading-normal transition-colors hover:text-ink"
        >
          <span className="shrink-0 whitespace-nowrap font-medium text-ink">{label}</span>
          <span className="min-w-0 flex-1 truncate text-ink-soft">{summary}</span>
          <span className="shrink-0 whitespace-nowrap text-[11px] text-ink-faint">
            {expanded ? collapseLabel : expandLabel}
          </span>
        </button>
        {onRemove && (
          <button
            type="button"
            onClick={onRemove}
            aria-label={removeLabel}
            className={`shrink-0 whitespace-nowrap rounded px-1.5 text-[11px] text-ink-faint transition-colors hover:bg-hover hover:text-ink ${compact ? 'min-h-[36px] min-w-[36px]' : 'h-6'}`}
          >
            {removeLabel}
          </button>
        )}
      </div>
      {expanded && (
        <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words px-3 pb-2.5 text-[11.5px] leading-normal text-ink-soft">
          {body}
        </pre>
      )}
    </div>
  );
}

export default RaceSourcePlanBarView;
