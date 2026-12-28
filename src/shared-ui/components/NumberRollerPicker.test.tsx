// @vitest-environment jsdom
import postcss from 'postcss';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import tailwindcss from 'tailwindcss';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  NumberRollerPicker,
  type NumberRollerPickerProps,
} from './NumberRollerPicker';

const OPTIONS = [2, 3, 4, 5, 6, 7, 8, 9, 10] as const;

interface ControlledRollerProps extends Omit<NumberRollerPickerProps, 'value' | 'onChange'> {
  readonly initialValue: number;
  readonly onChange: (value: number) => void;
}

function ControlledRoller({ initialValue, onChange, ...props }: ControlledRollerProps): JSX.Element {
  const [value, setValue] = useState(initialValue);
  return (
    <NumberRollerPicker
      {...props}
      value={value}
      onChange={(next) => {
        onChange(next);
        setValue(next);
      }}
    />
  );
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function render(overrides: Partial<NumberRollerPickerProps> = {}): Promise<void> {
  const { value: initialValue = 5, onChange = vi.fn(), ...props } = overrides;
  await act(async () => {
    root.render(
      <ControlledRoller
        key={initialValue}
        {...props}
        initialValue={initialValue}
        onChange={onChange}
        options={props.options ?? OPTIONS}
        ariaLabel={props.ariaLabel ?? 'Repair rounds'}
      />,
    );
  });
}

function roller(): HTMLElement {
  const element = host.querySelector<HTMLElement>('[data-number-roller]');
  if (!element) throw new Error('number roller root is missing');
  return element;
}

function track(): HTMLElement {
  const element = host.querySelector<HTMLElement>('[data-number-roller-track]');
  if (!element) throw new Error('number roller track is missing');
  return element;
}

function buttons(): HTMLButtonElement[] {
  return Array.from(host.querySelectorAll<HTMLButtonElement>('button'));
}

async function press(key: string): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  await act(async () => {
    roller().dispatchEvent(event);
  });
  return event;
}

async function wheel(deltaY: number, deltaX = 0): Promise<WheelEvent> {
  const event = new WheelEvent('wheel', { deltaY, deltaX, bubbles: true, cancelable: true });
  await act(async () => {
    roller().dispatchEvent(event);
  });
  return event;
}

describe('NumberRollerPicker', () => {
  it('renders both size variants, custom item width and complete spinbutton aria', async () => {
    await render({
      className: 'custom-roller',
      formatValue: (value) => `${value} rounds`,
    });

    expect(roller().getAttribute('role')).toBe('spinbutton');
    expect(roller().getAttribute('aria-orientation')).toBe('horizontal');
    expect(roller().getAttribute('aria-label')).toBe('Repair rounds');
    expect(roller().getAttribute('aria-valuemin')).toBe('2');
    expect(roller().getAttribute('aria-valuemax')).toBe('10');
    expect(roller().getAttribute('aria-valuenow')).toBe('5');
    expect(roller().getAttribute('aria-valuetext')).toBe('5 rounds');
    expect(roller().tabIndex).toBe(0);
    expect(roller().className).toContain('custom-roller');
    expect(roller().style.width).toBe('120px');
    expect(roller().style.height).toBe('36px');
    expect(track().style.transform).toBe('translateX(-80px)');
    expect(track().style.transition).toContain('transform');
    expect(buttons()).toHaveLength(OPTIONS.length);
    expect(buttons().every((button) => button.tabIndex === -1)).toBe(true);

    await render({ variant: 'touch' });
    expect(roller().style.width).toBe('144px');
    expect(roller().style.height).toBe('44px');
    expect(buttons()[0]?.style.width).toBe('48px');
    expect(track().style.transform).toBe('translateX(-96px)');

    await render({ itemWidth: 76, formatValue: (value) => `${value} rounds` });
    expect(roller().style.width).toBe('228px');
    expect(buttons()[8]?.style.width).toBe('76px');
    expect(buttons()[8]?.textContent).toBe('10 rounds');
  });

  it('keeps the mask fixed on the viewport while first, middle and last values stay centered', async () => {
    const masks: string[] = [];
    for (const [value, index, offset] of [[2, 0, 40], [5, 3, -80], [10, 8, -280]] as const) {
      await render({ value });
      masks.push(roller().style.maskImage);
      expect(roller().style.maskImage).toContain('linear-gradient(to right');
      expect(roller().style.webkitMaskImage).toContain('linear-gradient(to right');
      expect(track().style.maskImage).toBe('');
      expect(track().style.webkitMaskImage).toBe('');
      expect(track().style.transform).toBe(`translateX(${offset}px)`);
      expect(index * 40 + offset).toBe(40);
      const highlight = roller().firstElementChild as HTMLElement;
      expect(highlight.style.left).toBe('40px');
      expect(highlight.style.width).toBe('40px');
    }
    expect(new Set(masks).size).toBe(1);
  });

  it('generates a reduced-motion rule with enough priority to override inline transition', async () => {
    await render();
    const result = await postcss([
      tailwindcss({
        content: [{ raw: track().outerHTML, extension: 'html' }],
        corePlugins: { preflight: false },
      }),
    ]).process('@tailwind utilities;', { from: undefined });

    expect(result.css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(result.css).toMatch(/transition:\s*none\s*!important/);
    expect(track().className).toContain('motion-reduce:![transition:none]');
  });

  it('updates from adjacent clicks in a controlled host without callback for the current option', async () => {
    const onChange = vi.fn();
    await render({ onChange });

    await act(async () => buttons()[2]?.click());
    expect(roller().getAttribute('aria-valuenow')).toBe('4');
    await act(async () => buttons()[3]?.click());
    await act(async () => buttons()[3]?.click());

    expect(onChange.mock.calls.map((call) => call[0])).toEqual([4, 5]);
    expect(roller().getAttribute('aria-valuenow')).toBe('5');
    expect(track().style.transform).toBe('translateX(-80px)');
  });

  it('retains wheel remainder across 30+30+30 and updates the controlled value twice', async () => {
    const onChange = vi.fn();
    await render({ onChange });

    expect((await wheel(-30)).defaultPrevented).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
    await wheel(-30);
    expect(roller().getAttribute('aria-valuenow')).toBe('6');
    await wheel(-30);

    expect(onChange.mock.calls.map((call) => call[0])).toEqual([6, 7]);
    expect(roller().getAttribute('aria-valuenow')).toBe('7');
    expect(track().style.transform).toBe('translateX(-160px)');
  });

  it('consumes a single large delta as multiple steps with residual preserved', async () => {
    const onChange = vi.fn();
    await render({ onChange });

    await wheel(-130);
    expect(onChange.mock.calls.map((call) => call[0])).toEqual([6, 7, 8]);
    expect(roller().getAttribute('aria-valuenow')).toBe('8');
    expect(track().style.transform).toBe('translateX(-200px)');

    await wheel(-30);
    expect(onChange.mock.calls.map((call) => call[0])).toEqual([6, 7, 8, 9]);
    expect(roller().getAttribute('aria-valuenow')).toBe('9');
    expect(track().style.transform).toBe('translateX(-240px)');
  });

  it('cancels reverse wheel deltas before emitting another step', async () => {
    const onChange = vi.fn();
    await render({ onChange });

    await wheel(-30);
    await wheel(20);
    await wheel(20);
    expect(onChange).not.toHaveBeenCalled();
    await wheel(-30);
    expect(onChange).not.toHaveBeenCalled();
    await wheel(-30);

    expect(onChange.mock.calls.map((call) => call[0])).toEqual([6]);
    expect(roller().getAttribute('aria-valuenow')).toBe('6');
  });

  it('maps both wheel axes through the controlled host', async () => {
    const onChange = vi.fn();
    await render({ onChange });

    await wheel(0, 100);
    await wheel(0, -100);
    await wheel(100);
    await wheel(-100);

    expect(onChange.mock.calls.map((call) => call[0])).toEqual([6, 7, 6, 5, 4, 3, 4, 5]);
    expect(roller().getAttribute('aria-valuenow')).toBe('5');
    expect(track().style.transform).toBe('translateX(-80px)');
  });

  it('hits the nearest wheel boundary without dropping the step or leaking residual across reversal', async () => {
    const onChange = vi.fn();
    await render({ value: 9, onChange });

    await wheel(-100);
    expect(onChange.mock.calls.map((call) => call[0])).toEqual([10]);
    expect(roller().getAttribute('aria-valuenow')).toBe('10');
    expect(track().style.transform).toBe('translateX(-280px)');

    await wheel(20);
    expect(onChange).toHaveBeenCalledTimes(1);
    await wheel(50);
    expect(onChange.mock.calls.map((call) => call[0])).toEqual([10, 9]);
    expect(roller().getAttribute('aria-valuenow')).toBe('9');
    expect(track().style.transform).toBe('translateX(-240px)');
  });

  it('supports directional, page and boundary keyboard keys in a controlled host', async () => {
    const onChange = vi.fn();
    await render({ onChange });

    const handledKeys = ['ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowUp', 'PageUp', 'PageDown', 'Home', 'End'];
    for (const key of handledKeys) {
      expect((await press(key)).defaultPrevented).toBe(true);
    }
    expect((await press('a')).defaultPrevented).toBe(false);
    expect(onChange.mock.calls.map((call) => call[0])).toEqual([4, 3, 4, 5, 8, 5, 2, 10]);
    expect(roller().getAttribute('aria-valuenow')).toBe('10');
    expect(track().style.transform).toBe('translateX(-280px)');
  });

  it('does not callback past either boundary', async () => {
    const onChange = vi.fn();
    await render({ value: 2, onChange });
    await act(async () => buttons()[0]?.click());
    await press('ArrowLeft');
    await press('PageDown');
    await press('Home');
    await wheel(100);

    await render({ value: 10, onChange });
    await act(async () => buttons()[8]?.click());
    await press('ArrowRight');
    await press('PageUp');
    await press('End');
    await wheel(-100);

    expect(onChange).not.toHaveBeenCalled();
  });

  it('disables every interaction and exposes disabled state', async () => {
    const onChange = vi.fn();
    await render({ disabled: true, onChange });

    expect(roller().getAttribute('aria-disabled')).toBe('true');
    expect(buttons().every((button) => button.disabled)).toBe(true);
    await act(async () => {
      for (const button of buttons()) button.click();
    });
    await press('ArrowRight');
    await press('End');
    await wheel(-100);

    expect(onChange).not.toHaveBeenCalled();
  });

  it('degrades safely with no options', async () => {
    const onChange = vi.fn();
    await render({ options: [], onChange });

    expect(roller().getAttribute('aria-valuemin')).toBeNull();
    expect(roller().getAttribute('aria-valuemax')).toBeNull();
    expect(roller().getAttribute('aria-valuenow')).toBeNull();
    expect(roller().getAttribute('aria-valuetext')).toBeNull();
    expect(buttons()).toHaveLength(0);
    expect(track().style.transform).toBe('translateX(0px)');

    await press('ArrowRight');
    await wheel(-100);
    expect(onChange).not.toHaveBeenCalled();
  });
});
