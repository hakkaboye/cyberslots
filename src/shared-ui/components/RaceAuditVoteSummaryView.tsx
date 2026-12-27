import type { AuditorRole } from '@shared/raceAuditRoles';

export interface RaceAuditVoteSummaryItem {
  role: AuditorRole;
  label: string;
  passed: boolean;
  issueCount: number;
  faulted?: boolean;
  active?: boolean;
}

export interface RaceAuditVoteSummaryViewProps {
  items: readonly RaceAuditVoteSummaryItem[];
  labels: {
    pass: string;
    fail: (count: number) => string;
    fault: string;
  };
  onSelect?: (role: AuditorRole) => void;
  compact?: boolean;
  className?: string;
}

/**
 * RaceAuditVoteSummaryView — 多角色独立审计结论票型条（R7-P 纯净，零平台/i18n/DOM 依赖）。
 * 展示每个审计槽位的通过/未通过/异常状态与问题数；传入 `onSelect` 时可点击直达对应子报告 tab。
 */
export function RaceAuditVoteSummaryView({
  items,
  labels,
  onSelect,
  compact = false,
  className = '',
}: RaceAuditVoteSummaryViewProps): JSX.Element | null {
  if (items.length === 0) return null;
  return (
    <div className={`flex flex-wrap items-center gap-1.5 ${className}`.trim()}>
      {items.map((item) => {
        const statusText = item.faulted
          ? labels.fault
          : item.passed
            ? labels.pass
            : labels.fail(item.issueCount);
        const toneCls = item.faulted
          ? 'border-warn/40 bg-warn/10 text-warn'
          : item.passed
            ? 'border-accent/35 bg-accent-soft text-accent'
            : 'border-err/40 bg-err/10 text-err';
        const activeCls = item.active ? 'ring-1 ring-accent/60' : '';
        const sizeCls = compact ? 'px-1.5 py-0.5 text-[10.5px]' : 'px-2 py-0.5 text-[11px]';
        const content = (
          <>
            <span aria-hidden="true">{item.faulted ? '!' : item.passed ? '✓' : '✗'}</span>
            <span className="truncate font-medium">{item.label}</span>
            <span className="shrink-0 opacity-80">{statusText}</span>
          </>
        );
        if (onSelect) {
          return (
            <button
              key={item.role}
              type="button"
              data-audit-vote-role={item.role}
              onClick={() => onSelect(item.role)}
              className={`inline-flex max-w-full items-center gap-1 rounded-full border transition hover:opacity-90 active:scale-[0.98] ${toneCls} ${activeCls} ${sizeCls}`}
            >
              {content}
            </button>
          );
        }
        return (
          <span
            key={item.role}
            data-audit-vote-role={item.role}
            className={`inline-flex max-w-full items-center gap-1 rounded-full border ${toneCls} ${activeCls} ${sizeCls}`}
          >
            {content}
          </span>
        );
      })}
    </div>
  );
}
