/**
 * RaceRepairRoundStepper — 跨端「最大修复轮次」轻量步进器（R7-P 纯净，零 store / useT）。
 *
 * 视觉纪律：
 * - 替代旅行箱密码锁式 `NumberRollerPicker`（不再截获弹窗滚轮、不再有 36px 渐变遮罩）；
 * - 透明轻底衬 + 极弱 `−` / `+` 细线按钮（hover / active 才微亮），静止态视觉重心落在 `5 轮`；
 * - 保留完整 `spinbutton` ARIA 语义与键盘 `ArrowLeft/Right/Up/Down/Home/End` 操控。
 */

import React, { type KeyboardEvent } from 'react';
import { Minus, Plus } from 'lucide-react';

export type RaceRepairRoundStepperVariant = 'compact' | 'touch';

export interface RaceRepairRoundStepperProps {
  readonly options: readonly number[];
  readonly value: number;
  readonly onChange: (value: number) => void;
  readonly ariaLabel: string;
  readonly formatValue?: (value: number) => string;
  readonly variant?: RaceRepairRoundStepperVariant;
  readonly disabled?: boolean;
  readonly className?: string;
}

const defaultFormatValue = (value: number): string => String(value);

export function RaceRepairRoundStepper({
  options,
  value,
  onChange,
  ariaLabel,
  formatValue = defaultFormatValue,
  variant = 'compact',
  disabled = false,
  className = '',
}: RaceRepairRoundStepperProps): React.ReactElement {
  const hasOptions = options.length > 0;
  const rawIdx = options.indexOf(value);
  const selectedIndex = rawIdx >= 0 ? rawIdx : 0;
  const selectedValue = hasOptions ? options[selectedIndex] : undefined;
  const canDec = !disabled && hasOptions && selectedIndex > 0;
  const canInc = !disabled && hasOptions && selectedIndex < options.length - 1;
  const touch = variant === 'touch';

  const selectIndex = (nextIndex: number): void => {
    if (disabled || !hasOptions) return;
    const clamped = Math.max(0, Math.min(options.length - 1, nextIndex));
    if (clamped === selectedIndex) return;
    onChange(options[clamped]!);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (disabled || !hasOptions) return;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowDown':
        event.preventDefault();
        selectIndex(selectedIndex - 1);
        return;
      case 'ArrowRight':
      case 'ArrowUp':
        event.preventDefault();
        selectIndex(selectedIndex + 1);
        return;
      case 'Home':
        event.preventDefault();
        selectIndex(0);
        return;
      case 'End':
        event.preventDefault();
        selectIndex(options.length - 1);
        return;
      default:
        return;
    }
  };

  const btnCls = `inline-flex shrink-0 items-center justify-center rounded-lg text-ink-faint/55 transition-colors hover:bg-bg-hover hover:text-ink active:bg-bg-hover active:text-ink disabled:cursor-not-allowed disabled:opacity-25 disabled:hover:bg-transparent disabled:hover:text-ink-faint/55 ${
    touch ? 'h-8 w-8' : 'h-6 w-6'
  }`;

  return (
    <div
      role="spinbutton"
      tabIndex={0}
      aria-label={ariaLabel}
      aria-valuemin={hasOptions ? options[0] : undefined}
      aria-valuemax={hasOptions ? options[options.length - 1] : undefined}
      aria-valuenow={selectedValue}
      aria-valuetext={selectedValue === undefined ? undefined : formatValue(selectedValue)}
      aria-disabled={disabled || undefined}
      data-race-repair-stepper=""
      onKeyDown={handleKeyDown}
      className={`inline-flex shrink-0 select-none items-center gap-0.5 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${className}`.trim()}
    >
      <button
        type="button"
        tabIndex={-1}
        disabled={!canDec}
        aria-label={`${ariaLabel} -`}
        data-stepper-dec=""
        onClick={() => selectIndex(selectedIndex - 1)}
        className={btnCls}
      >
        <Minus size={touch ? 13 : 12} strokeWidth={1.6} />
      </button>
      <span
        data-stepper-value=""
        className={`text-center font-normal tabular-nums text-ink ${
          touch ? 'min-w-[42px] text-[13px]' : 'min-w-[38px] text-[12px]'
        }`}
      >
        {selectedValue === undefined ? '—' : formatValue(selectedValue)}
      </span>
      <button
        type="button"
        tabIndex={-1}
        disabled={!canInc}
        aria-label={`${ariaLabel} +`}
        data-stepper-inc=""
        onClick={() => selectIndex(selectedIndex + 1)}
        className={btnCls}
      >
        <Plus size={touch ? 13 : 12} strokeWidth={1.6} />
      </button>
    </div>
  );
}

export default RaceRepairRoundStepper;
