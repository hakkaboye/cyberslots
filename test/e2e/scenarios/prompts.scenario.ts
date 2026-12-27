import { afterEach, describe, expect, it } from 'vitest';

import { Scope } from '../sdk/cleanup';
import { Harness } from '../sdk/harness';
import { SELECTORS } from '../sdk/selectors';
import { waitFor } from '../sdk/waits';

let activeScope: Scope | undefined;

describe('E2E 提示词库真实 UI', () => {
  afterEach(async () => {
    const scope = activeScope;
    activeScope = undefined;
    if (scope) await scope.dispose();
  });

  it('保存提示词后经浮层插入 composer，并校验真实使用计数', async () => {
    const harness = await Harness.attach();
    const scope = new Scope();
    activeScope = scope;

    const marker = `E2E prompt ${crypto.randomUUID()}`;
    const content = `E2E prompt body ${crypto.randomUUID()}`;
    const saved = await harness.api('promptsSave', {
      title: marker,
      content,
      tags: ['e2e'],
    });
    expect(saved.id).toBeTruthy();
    scope.trackPrompt(harness, saved.id);

    const session = await harness.createSession('E2E prompt picker');
    scope.trackSession(harness, session.id);

    await harness.act('click-css', SELECTORS.sessionRow(session.id));
    await harness.eval((selector) => {
      const btn = document.querySelector<HTMLElement>(selector);
      if (!btn) throw new Error(`Prompt picker trigger missing: ${selector}`);
      btn.click();
    }, SELECTORS.promptPickerTrigger);

    await waitFor(async () => (await harness.find(marker)).matches > 0, {
      timeoutMs: 15_000,
      intervalMs: 100,
      label: `prompt picker lists "${marker}"`,
    });

    await harness.eval(({ rowSelector, expectedMarker }) => {
      const rows = [...document.querySelectorAll<HTMLElement>(rowSelector)];
      const row = rows.find((el) => el.innerText.includes(expectedMarker));
      if (!row) throw new Error(`Prompt row not found: ${expectedMarker}`);
      row.click();
      return true;
    }, { rowSelector: SELECTORS.promptPickerRow, expectedMarker: marker });

    await waitFor(async () => {
      const value = await harness.eval((composerSel) =>
        (document.querySelector(composerSel) ?? document.querySelector('[role="textbox"]'))?.textContent ?? '',
      SELECTORS.composerInput);
      return value.includes(content);
    }, {
      timeoutMs: 15_000,
      intervalMs: 100,
      label: 'composer receives inserted prompt content',
    });

    const usageCount = await waitFor(async () => {
      const items = await harness.api('promptsList');
      const count = items.find((item) => item.id === saved.id)?.usageCount ?? 0;
      return count >= 1 ? count : 0;
    }, {
      timeoutMs: 15_000,
      intervalMs: 100,
      label: `prompts.recordUse persisted for ${saved.id}`,
    });
    expect(usageCount).toBeGreaterThanOrEqual(1);
  });
});
