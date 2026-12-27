import { afterEach, describe, expect, it } from 'vitest';

import { beginRun, finishRun } from '../../../scripts/harness/recorder.mjs';
import { Scope } from '../sdk/cleanup';
import { Harness } from '../sdk/harness';
import { SELECTORS } from '../sdk/selectors';
import { captureVisualEvidence } from '../sdk/visual';
import { waitFor } from '../sdk/waits';

let activeScope: Scope | undefined;

describe('E2E 内嵌终端与浅深主题热切', () => {
  afterEach(async () => {
    const scope = activeScope;
    activeScope = undefined;
    if (scope) await scope.dispose();
  });

  it('开启右栏终端并验证深/浅色热切渲染与布局神谕', async () => {
    const harness = await Harness.attach();
    const run = await beginRun(harness.paths, harness.instance, 'visual:terminal-theme');
    const scope = new Scope();
    activeScope = scope;

    const initial = await harness.api('settingsGet');
    scope.defer('restore-theme', async () => {
      await harness.api('settingsSet', { themeMode: initial.themeMode });
    });

    const session = await harness.createSession('E2E terminal theme');
    scope.trackSession(harness, session.id);
    await harness.act('click-css', SELECTORS.sessionRow(session.id));

    await waitFor(
      () => harness.eval((sel) => Boolean(document.querySelector(sel)), SELECTORS.railTerminalBtn),
      { timeoutMs: 15_000, intervalMs: 100, label: 'rail terminal button mounted' },
    );
    await harness.act('click-css', SELECTORS.railTerminalBtn);
    await waitFor(
      () => harness.eval((sel) => {
        const panel = document.querySelector(sel);
        return Boolean(panel && panel.querySelector('.xterm'));
      }, SELECTORS.terminalPanel),
      { timeoutMs: 15_000, intervalMs: 100, label: 'terminal panel mounts xterm' },
    );

    const backgrounds: Record<'dark' | 'light', string> = { dark: '', light: '' };
    for (const mode of ['dark', 'light'] as const) {
      await harness.api('settingsSet', { themeMode: mode });
      await waitFor(
        () => harness.eval((m: string) => document.documentElement.dataset.mode === m, mode),
        { timeoutMs: 10_000, intervalMs: 100, label: `theme switched to ${mode}` },
      );
      backgrounds[mode] = await waitFor(
        () => harness.eval((sel) => {
          const vp = document.querySelector(`${sel} .xterm-viewport`) ?? document.querySelector(`${sel} .xterm`);
          return vp ? getComputedStyle(vp).backgroundColor : '';
        }, SELECTORS.terminalPanel),
        { timeoutMs: 10_000, intervalMs: 100, label: `xterm background measured in ${mode}` },
      );
      const layout = await harness.layout() as { ok: boolean; blind?: boolean; violations: unknown[] };
      expect(layout.blind).not.toBe(true);
      expect(layout.ok, `${mode}: ${JSON.stringify(layout.violations)}`).toBe(true);
      await captureVisualEvidence(harness, run, `terminal-${mode}`, { action: `visual:terminal-${mode}` });
    }
    expect(backgrounds.light, `xterm bg dark=${backgrounds.dark} light=${backgrounds.light}`).not.toBe(backgrounds.dark);
    await finishRun(run, true);
  });
});
