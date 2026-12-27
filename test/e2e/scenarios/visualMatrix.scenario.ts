import { afterEach, describe, expect, it } from 'vitest';

import { beginRun, finishRun } from '../../../scripts/harness/recorder.mjs';
import { Scope } from '../sdk/cleanup';
import { Harness } from '../sdk/harness';
import { SELECTORS } from '../sdk/selectors';
import { captureVisualEvidence } from '../sdk/visual';
import { waitFor } from '../sdk/waits';

let activeScope: Scope | undefined;

describe('E2E 浅深双色 × 中英文视觉矩阵', () => {
  afterEach(async () => {
    const scope = activeScope;
    activeScope = undefined;
    if (scope) await scope.dispose();
  });

  it('4 格矩阵（light/dark × zh/en）逐格验证 DOM 属性、几何神谕并落盘截图', async () => {
    const harness = await Harness.attach();
    const run = await beginRun(harness.paths, harness.instance, 'visual:matrix');
    const scope = new Scope();
    activeScope = scope;

    const initial = await harness.api('settingsGet');
    scope.defer('restore-matrix-settings', async () => {
      await harness.api('settingsSet', {
        themeMode: initial.themeMode,
        language: initial.language,
      });
    });

    const session = await harness.createSession('E2E visual matrix');
    scope.trackSession(harness, session.id);
    await harness.act('click-css', SELECTORS.sessionRow(session.id));

    const bgByMode: Record<'light' | 'dark', string> = { light: '', dark: '' };
    const labelByLang: Record<'zh' | 'en', string> = { zh: '', en: '' };
    for (const themeMode of ['light', 'dark'] as const) {
      for (const language of ['zh', 'en'] as const) {
        await harness.api('settingsSet', { themeMode, language });
        const expectedLang = language === 'en' ? 'en' : 'zh-CN';
        await waitFor(
          () => harness.eval(({ mode, lang }) =>
            document.documentElement.dataset.mode === mode && document.documentElement.lang === lang,
          { mode: themeMode, lang: expectedLang }),
          { timeoutMs: 10_000, intervalMs: 100, label: `matrix applied ${themeMode}/${language}` },
        );
        const probe = await harness.eval((sel) => {
          const btn = document.querySelector(sel);
          return {
            bodyBg: getComputedStyle(document.body).backgroundColor,
            newSessionLabel: btn?.textContent?.trim() || '',
          };
        }, SELECTORS.sidebarNewSession);
        bgByMode[themeMode] = probe.bodyBg;
        labelByLang[language] = probe.newSessionLabel;
        const layout = await harness.layout() as { ok: boolean; blind?: boolean; violations: unknown[] };
        expect(layout.blind).not.toBe(true);
        expect(layout.ok, `${themeMode}/${language}: ${JSON.stringify(layout.violations)}`).toBe(true);
        await captureVisualEvidence(harness, run, `matrix-${themeMode}-${language}`, {
          action: `visual:matrix:${themeMode}-${language}`,
        });
      }
    }
    expect(bgByMode.light, `body bg light=${bgByMode.light} dark=${bgByMode.dark}`).not.toBe(bgByMode.dark);
    expect(labelByLang.zh, `search label zh=${labelByLang.zh} en=${labelByLang.en}`).toBeTruthy();
    expect(labelByLang.en, `search label zh=${labelByLang.zh} en=${labelByLang.en}`).toBeTruthy();
    expect(labelByLang.zh).not.toBe(labelByLang.en);
    await finishRun(run, true);
  });
});
