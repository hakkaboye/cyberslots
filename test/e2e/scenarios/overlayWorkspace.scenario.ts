import { rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { beginRun, finishRun } from '../../../scripts/harness/recorder.mjs';
import { Scope } from '../sdk/cleanup';
import { Harness } from '../sdk/harness';
import { SELECTORS } from '../sdk/selectors';
import { captureVisualEvidence } from '../sdk/visual';
import { waitFor } from '../sdk/waits';

let activeScope: Scope | undefined;

describe('E2E 全局搜索浮层与沙盒文件读写', () => {
  afterEach(async () => {
    const scope = activeScope;
    activeScope = undefined;
    if (scope) await scope.dispose();
  });

  it('WRITE 沙盒变更可读可查，GlobalSearch 命中并由 Escape 干净关闭', async () => {
    const harness = await Harness.attach();
    const run = await beginRun(harness.paths, harness.instance, 'visual:global-search');
    const scope = new Scope();
    activeScope = scope;

    const uniqueToken = `SearchToken-${crypto.randomUUID().slice(0, 8)}`;
    const session = await harness.createSession(`E2E workspace ${uniqueToken}`);
    scope.trackSession(harness, session.id);
    scope.defer('rm-e2e-note', async () => {
      await rm(join(harness.paths.demoRepo, 'notes', 'e2e-check.txt'), { force: true });
      await rmdir(join(harness.paths.demoRepo, 'notes')).catch(() => undefined);
    });

    await harness.api('sessionPrompt', { sessionId: session.id, text: `WRITE:notes/e2e-check.txt:${uniqueToken}` });
    expect((await harness.settle(session.id, undefined, { timeoutMs: 30_000 })).settled).toBe(true);

    const fileContent = await harness.api('fsRead', `${harness.paths.demoRepo}/notes/e2e-check.txt`);
    expect(fileContent.text).toContain(uniqueToken);
    const tree = await harness.api('fsTree', harness.paths.demoRepo);
    expect(JSON.stringify(tree)).toContain('notes');

    await harness.act('click-css', SELECTORS.sidebarSearchBtn);
    await waitFor(
      () => harness.eval((sel) => Boolean(document.querySelector(sel)), SELECTORS.globalSearchInput),
      { timeoutMs: 10_000, intervalMs: 100, label: 'global search input visible' },
    );
    await harness.act('fill-css', SELECTORS.globalSearchInput, uniqueToken);
    // 严格限定在弹窗命中列表 [role="dialog"] [data-hit-index] 内校验，避免被弹窗背后侧栏标题恒真满足。
    await waitFor(
      () => harness.eval((tok) => {
        const dialog = document.querySelector('[role="dialog"]');
        if (!dialog) return false;
        const hits = [...dialog.querySelectorAll('[data-hit-index]')];
        return hits.some((el) => (el.textContent || '').includes(`E2E workspace ${tok}`));
      }, uniqueToken),
      { timeoutMs: 15_000, intervalMs: 100, label: 'global search dialog lists matching hit' },
    );

    await captureVisualEvidence(harness, run, 'global-search-dialog', { action: 'visual:global-search' });

    await harness.act('press', 'Escape');
    await waitFor(
      () => harness.eval((sel) => !document.querySelector(sel), SELECTORS.globalSearchInput),
      { timeoutMs: 10_000, intervalMs: 100, label: 'global search closes on Escape' },
    );
    await finishRun(run, true);
  });
});
