import { useEffect, useRef, type KeyboardEvent } from 'react';

export type NumberRollerPickerVariant = 'compact' | 'touch';

export interface NumberRollerPickerProps {
  readonly options: readonly number[];
  readonly value: number;
  readonly onChange: (value: number) => void;
  readonly ariaLabel: string;
  readonly formatValue?: (value: number) => string;
  readonly variant?: NumberRollerPickerVariant;
  /** 可选覆盖单项宽度（像素）；总宽度按 `itemWidth * 3` 推导，避免英文单位词在 40px 紧凑格内重叠。 */
  readonly itemWidth?: number;
  readonly disabled?: boolean;
  readonly className?: string;
}

const VARIANTS = {
  compact: { width: 120, height: 36, itemWidth: 40, textClass: 'text-sm' },
  touch: { width: 144, height: 44, itemWidth: 48, textClass: 'text-base' },
} as const;

const WHEEL_STEP_THRESHOLD = 40;
const VIEWPORT_MASK = 'linear-gradient(to right, transparent 0%, #000 34%, #000 66%, transparent 100%)';
const defaultFormatValue = (value: number): string => String(value);

export function NumberRollerPicker({
  options,
  value,
  onChange,
  ariaLabel,
  formatValue = defaultFormatValue,
  variant = 'compact',
  itemWidth: itemWidthOverride,
  disabled = false,
  className = '',
}: NumberRollerPickerProps): JSX.Element {
  const baseGeometry = VARIANTS[variant];
  const itemWidth = itemWidthOverride ?? baseGeometry.itemWidth;
  const geometry = {
    ...baseGeometry,
    itemWidth,
    width: itemWidth * 3,
  };
  const rootRef = useRef<HTMLDivElement>(null);
  const wheelDelta = useRef(0);
  const wheelHandler = useRef<(event: WheelEvent) => void>(() => undefined);
  const valueIndex = options.indexOf(value);
  const selectedIndex = valueIndex >= 0 ? valueIndex : 0;
  const hasOptions = options.length > 0;
  const selectedValue = hasOptions ? options[selectedIndex] : undefined;

  const selectIndex = (nextIndex: number): void => {
    if (disabled || !hasOptions || nextIndex < 0 || nextIndex >= options.length || nextIndex === selectedIndex) return;
    onChange(options[nextIndex]!);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowDown':
        nextIndex = selectedIndex - 1;
        break;
      case 'ArrowRight':
      case 'ArrowUp':
        nextIndex = selectedIndex + 1;
        break;
      case 'PageUp':
        nextIndex = selectedIndex + 3;
        break;
      case 'PageDown':
        nextIndex = selectedIndex - 3;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = options.length - 1;
        break;
      default:
        return;
    }
    if (disabled || !hasOptions) return;
    event.preventDefault();
    selectIndex(nextIndex);
  };

  wheelHandler.current = (event: WheelEvent): void => {
    if (disabled || !hasOptions) return;
    event.preventDefault();
    const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
    const rawDelta = horizontal ? event.deltaX : event.deltaY;
    if (rawDelta === 0) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? geometry.width : 1;
    const direction = horizontal ? Math.sign(rawDelta) : -Math.sign(rawDelta);
    wheelDelta.current += direction * Math.abs(rawDelta) * unit;
    let nextIndex = selectedIndex;
    while (Math.abs(wheelDelta.current) >= WHEEL_STEP_THRESHOLD) {
      const step = wheelDelta.current > 0 ? 1 : -1;
      const targetIndex = Math.max(0, Math.min(options.length - 1, nextIndex + step));
      if (targetIndex === nextIndex) {
        wheelDelta.current = 0;
        break;
      }
      nextIndex = targetIndex;
      onChange(options[nextIndex]!);
      wheelDelta.current -= step * WHEEL_STEP_THRESHOLD;
    }
  };

  useEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const listener = (event: WheelEvent): void => wheelHandler.current(event);
    element.addEventListener('wheel', listener, { passive: false });
    return () => element.removeEventListener('wheel', listener);
  }, []);

  const offset = hasOptions ? (1 - selectedIndex) * geometry.itemWidth : 0;

  return (
    <div
      ref={rootRef}
      role="spinbutton"
      aria-label={ariaLabel}
      aria-orientation="horizontal"
      aria-valuemin={hasOptions ? options[0] : undefined}
      aria-valuemax={hasOptions ? options[options.length - 1] : undefined}
      aria-valuenow={selectedValue}
      aria-valuetext={selectedValue === undefined ? undefined : formatValue(selectedValue)}
      aria-disabled={disabled || undefined}
      tabIndex={0}
      data-number-roller=""
      className={`relative inline-flex shrink-0 select-none overflow-hidden rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${
        disabled ? 'cursor-default opacity-45' : 'cursor-default'
      } ${className}`.trim()}
      style={{
        width: geometry.width,
        height: geometry.height,
        maskImage: VIEWPORT_MASK,
        WebkitMaskImage: VIEWPORT_MASK,
      }}
      onKeyDown={handleKeyDown}
    >
      {hasOptions ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-1 rounded-[10px] bg-bg-active/80"
          style={{ left: geometry.itemWidth, width: geometry.itemWidth }}
        />
      ) : null}
      <div
        data-number-roller-track=""
        className="relative z-10 flex h-full motion-reduce:![transition:none]"
        style={{
          transform: `translateX(${offset}px)`,
          transition: 'transform 200ms cubic-bezier(0.32, 0.72, 0, 1)',
        }}
      >
        {options.map((option, index) => {
          const selected = index === selectedIndex;
          return (
            <button
              key={`${option}-${index}`}
              type="button"
              tabIndex={-1}
              disabled={disabled}
              aria-label={formatValue(option)}
              className={`flex h-full min-w-0 shrink-0 items-center justify-center truncate whitespace-nowrap rounded-[10px] px-0.5 tabular-nums outline-none transition-colors duration-150 ${geometry.textClass} ${
                selected ? 'font-semibold text-ink' : 'font-normal text-ink-faint hover:text-ink'
              } ${disabled ? 'cursor-default' : 'cursor-pointer'}`}
              style={{ width: geometry.itemWidth }}
              onClick={() => selectIndex(index)}
            >
              {formatValue(option)}
            </button>
          );
        })}
      </div>
    </div>
  );
}
