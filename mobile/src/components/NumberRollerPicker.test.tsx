// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/haptics', () => ({ haptics: { selection: vi.fn() } }));

import { NumberRollerPicker } from './NumberRollerPicker';
import { haptics } from '../services/haptics';

function ControlledMobileRoller({ onChange }: { onChange: (value: number) => void }): JSX.Element {
  const [value, setValue] = useState(5);
  return (
    <NumberRollerPicker
      options={[2, 3, 4, 5, 6, 7, 8, 9, 10]}
      value={value}
      onChange={(next) => {
        onChange(next);
        setValue(next);
      }}
      ariaLabel="Repair rounds"
    />
  );
}

describe('mobile NumberRollerPicker', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('keeps touch geometry and emits haptics only for actual controlled value changes', async () => {
    const onChange = vi.fn();
    await act(async () => {
      root.render(<ControlledMobileRoller onChange={onChange} />);
    });
    const roller = host.querySelector<HTMLElement>('[role="spinbutton"]')!;
    const track = host.querySelector<HTMLElement>('[data-number-roller-track]')!;
    const options = Array.from(host.querySelectorAll<HTMLButtonElement>('button'));
    expect(roller.style.width).toBe('144px');
    expect(roller.style.height).toBe('44px');

    await act(async () => options[3]?.click());
    expect(onChange).not.toHaveBeenCalled();
    expect(haptics.selection).not.toHaveBeenCalled();

    await act(async () => options[2]?.click());
    expect(roller.getAttribute('aria-valuenow')).toBe('4');
    expect(track.style.transform).toBe('translateX(-48px)');

    await act(async () => {
      roller.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });
    expect(roller.getAttribute('aria-valuenow')).toBe('5');
    expect(track.style.transform).toBe('translateX(-96px)');

    await act(async () => {
      roller.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }));
    });
    expect(roller.getAttribute('aria-valuenow')).toBe('7');
    expect(track.style.transform).toBe('translateX(-192px)');
    expect(onChange.mock.calls.map((call) => call[0])).toEqual([4, 5, 6, 7]);
    expect(haptics.selection).toHaveBeenCalledTimes(4);
  });
});
