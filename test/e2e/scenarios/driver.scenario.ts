import { afterEach, describe, expect, it } from 'vitest';

import { Scope } from '../sdk/cleanup';
import { Harness } from '../sdk/harness';
import { waitFor } from '../sdk/waits';

let activeScope: Scope | undefined;

describe('E2E AX uid 驱动', () => {
  afterEach(async () => {
    const scope = activeScope;
    activeScope = undefined;
    if (scope) await scope.dispose();
  });

  it('uid click/fill 使用真实 backendNodeId，并支持文本输入', async () => {
    const harness = await Harness.attach();
    const scope = new Scope();
    activeScope = scope;

    const session = await harness.createSession('E2E uid driver');
    scope.trackSession(harness, session.id);

    const sessionLine = await waitFor(async () => {
      const snapshot = await harness.snap({ maxChars: 60_000 }) as { text: string };
      return snapshot.text.split('\n').find((line) => line.includes('E2E uid driver') && line.includes('uid='));
    }, {
      timeoutMs: 15_000,
      intervalMs: 100,
      label: 'AX snapshot exposes created session row',
    });
    const sessionUid = Number(/uid=(\d+)/.exec(sessionLine)?.[1]);
    expect(Number.isSafeInteger(sessionUid)).toBe(true);
    await harness.act('click', sessionUid);

    const composerLine = await waitFor(async () => {
      const snapshot = await harness.snap() as { text: string };
      return snapshot.text.split('\n').find((line) => line.includes('textbox') && line.includes('uid='));
    }, {
      timeoutMs: 15_000,
      intervalMs: 100,
      label: 'AX snapshot exposes composer textbox',
    });
    const composerUid = Number(/uid=(\d+)/.exec(composerLine)?.[1]);
    expect(Number.isSafeInteger(composerUid)).toBe(true);
    const marker = 'uid-driven-text';
    await harness.act('fill', composerUid, marker);
    const value = await harness.eval(() => {
      const el = document.activeElement as HTMLInputElement | HTMLTextAreaElement | HTMLElement | null;
      if (!el) return '';
      if ('value' in el && typeof el.value === 'string') return el.value;
      return el.textContent ?? '';
    });
    expect(value).toContain(marker);
  });
});
