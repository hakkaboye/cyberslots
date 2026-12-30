// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RaceRepairRoundStepper } from './RaceRepairRoundStepper';

const OPTIONS = [2, 3, 4, 5, 6, 7, 8, 9, 10] as const;
const roots: Root[] = [];

afterEach(() => {
  for (const r of roots.splice(0)) act(() => r.unmount());
  document.body.innerHTML = '';
});

function renderStepper(value: number, onChange: (v: number) => void, variant: 'compact' | 'touch' = 'compact'): HTMLElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => {
    root.render(
      <RaceRepairRoundStepper
        options={OPTIONS}
        value={value}
        onChange={onChange}
        ariaLabel="最大修复轮次"
        formatValue={(n) => `${n} 轮`}
        variant={variant}
      />,
    );
  });
  return host.querySelector('[role="spinbutton"]') as HTMLElement;
}

describe('RaceRepairRoundStepper', () => {
  it('渲染步进 1 数值与 spinbutton ARIA 属性，点击 −/+ 按步长 1 变更', () => {
    const onChange = vi.fn();
    const el = renderStepper(5, onChange);
    expect(el.getAttribute('aria-valuemin')).toBe('2');
    expect(el.getAttribute('aria-valuemax')).toBe('10');
    expect(el.getAttribute('aria-valuenow')).toBe('5');
    expect(el.getAttribute('aria-valuetext')).toBe('5 轮');
    expect(el.querySelector('[data-stepper-value]')?.textContent).toBe('5 轮');

    act(() => {
      (el.querySelector('[data-stepper-inc]') as HTMLButtonElement).click();
    });
    expect(onChange).toHaveBeenLastCalledWith(6);

    act(() => {
      (el.querySelector('[data-stepper-dec]') as HTMLButtonElement).click();
    });
    expect(onChange).toHaveBeenLastCalledWith(4);
  });

  it('边界值自动禁用对应端按钮并支持方向键 / Home / End', () => {
    const onChange = vi.fn();
    const minEl = renderStepper(2, onChange);
    expect((minEl.querySelector('[data-stepper-dec]') as HTMLButtonElement).disabled).toBe(true);
    expect((minEl.querySelector('[data-stepper-inc]') as HTMLButtonElement).disabled).toBe(false);

    act(() => {
      minEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
    });
    expect(onChange).toHaveBeenLastCalledWith(10);

    const maxEl = renderStepper(10, onChange, 'touch');
    expect((maxEl.querySelector('[data-stepper-inc]') as HTMLButtonElement).disabled).toBe(true);
    act(() => {
      maxEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    });
    expect(onChange).toHaveBeenLastCalledWith(2);
  });
});
