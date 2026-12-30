/**
 * RaceSourcePlanBarView — 跨端「源方案 / 冻结方案」文档条共享视图（R7-P 纯净，零 store / useT）。
 *
 * 视觉纪律：
 * - 修复此前不存在的 `bg-surface-soft/70` / `hover:bg-hover` 失效 token，统一使用 `bg-bg-panel/75` / `hover:bg-bg-hover`；
 * - 无左侧黄条、无套娃实线框：柔和中性 28×28 文档微标 + 标题/摘要 + 兄弟按钮（展开/移除，零嵌套）；
 * - A7 窄宽弹性退避。
 */

import React from 'react';
import { ChevronDown, FileText, X } from 'lucide-react';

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
      className="overflow-hidden rounded-xl bg-bg-panel/75 text-ink"
      data-testid="race-source-plan-bar"
    >
      <div className={`flex items-center gap-2.5 ${compact ? 'min-h-[44px] px-2.5 py-2' : 'px-3 py-2'}`}>
        <span
          aria-hidden="true"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-bg-hover/80 text-ink-soft"
        >
          <FileText size={13} strokeWidth={1.7} />
        </span>
        <button
          type="button"
          onClick={onToggleExpand}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:text-ink"
        >
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="shrink-0 whitespace-nowrap text-[12px] font-medium text-ink">{label}</span>
              <span className="shrink-0 whitespace-nowrap font-mono text-[10.5px] tabular-nums text-ink-faint">
                {body.trim().length.toLocaleString()}
              </span>
            </span>
            <span className="mt-0.5 block truncate text-[11px] leading-snug text-ink-faint">
              {summary}
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap text-[11px] text-ink-soft">
            <span>{expanded ? collapseLabel : expandLabel}</span>
            <ChevronDown
              size={11}
              className={`transition-transform duration-150 ${expanded ? 'rotate-180' : ''}`}
            />
          </span>
        </button>
        {onRemove && (
          <button
            type="button"
            onClick={onRemove}
            aria-label={removeLabel}
            className={`inline-flex shrink-0 items-center justify-center rounded-full text-ink-faint transition-colors hover:bg-bg-hover hover:text-ink active:bg-bg-hover ${
              compact ? 'h-8 w-8' : 'h-6 w-6'
            }`}
          >
            <X size={13} />
          </button>
        )}
      </div>
      {expanded && (
        <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words border-t border-line/50 px-3 py-2.5 text-[11.5px] leading-relaxed text-ink-soft">
          {body}
        </pre>
      )}
    </div>
  );
}

export default RaceSourcePlanBarView;
