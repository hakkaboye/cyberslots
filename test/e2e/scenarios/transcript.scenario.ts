import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { beginRun, finishRun } from '../../../scripts/harness/recorder.mjs';
import { Scope } from '../sdk/cleanup';
import { Harness } from '../sdk/harness';
import { SELECTORS } from '../sdk/selectors';
import { captureVisualEvidence } from '../sdk/visual';
import { waitFor } from '../sdk/waits';

let activeScope: Scope | undefined;

describe('E2E 消息流卡片与布局视觉验收', () => {
  afterEach(async () => {
    const scope = activeScope;
    activeScope = undefined;
    if (scope) await scope.dispose();
  });

  it('REPLAY edit / shell-error / subagent 与 PLAN 文档真实渲染并满足布局神谕', async () => {
    const harness = await Harness.attach();
    const run = await beginRun(harness.paths, harness.instance, 'visual:transcript');
    const scope = new Scope();
    activeScope = scope;

    const session = await harness.createSession('E2E transcript rich cards');
    scope.trackSession(harness, session.id);
    await harness.act('click-css', SELECTORS.sessionRow(session.id));

    for (const fixtureName of ['edit', 'shell-error', 'subagent']) {
      const fixture = resolve(`test/snapshots/kimi/${fixtureName}/expected.json`);
      await harness.api('sessionPrompt', { sessionId: session.id, text: `REPLAY:${fixture}` });
      expect((await harness.settle(session.id, undefined, { timeoutMs: 30_000 })).settled, fixtureName).toBe(true);
    }

    await harness.api('sessionPrompt', {
      sessionId: session.id,
      text: 'PLAN:# E2E Implementation Plan\n\n- Step 1: verify transcript cards\n\n```ts\nexport const ok = true;\n```',
    });
    expect((await harness.settle(session.id, undefined, { timeoutMs: 30_000 })).settled, 'PLAN').toBe(true);

    // 已完成回合默认折叠进 [data-worked-group]，同回合存在多张工具卡时再折叠进 [data-tool-group]；
    // scriptedAdapter 已按回合+toolName 复用 toolCallId，因此 edit/shell-error 各收敛为 1 张卡，仅 subagent 回合含 [data-tool-group]；
    // 通过 dataset.e2eWorkedExpanded / dataset.e2eExpanded 保证每个折叠按钮只点一次（避免反复回折或误点组内子卡片）。
    await waitFor(
      () => harness.eval(() => document.querySelectorAll('[data-worked-group]').length >= 3),
      { timeoutMs: 15_000, intervalMs: 100, label: 'worked groups mounted for all 3 replay turns' },
    );

    let lastState: Record<string, unknown> | undefined;
    const rendered = await waitFor(async () => {
      const state = await harness.eval(() => {
        for (const group of document.querySelectorAll('[data-worked-group]')) {
          if (group instanceof HTMLElement && group.dataset.e2eWorkedExpanded === '1') continue;
          const toggle = group.querySelector(':scope > div > button[aria-expanded="false"]') ?? group.querySelector(':scope > button[aria-expanded="false"]');
          if (toggle instanceof HTMLButtonElement) {
            if (group instanceof HTMLElement) group.dataset.e2eWorkedExpanded = '1';
            toggle.click();
          }
        }
        for (const group of document.querySelectorAll('[data-tool-group]')) {
          if (group instanceof HTMLElement && group.dataset.e2eExpanded === '1') continue;
          const toggle = group.querySelector('button');
          if (toggle instanceof HTMLButtonElement) {
            if (group instanceof HTMLElement) group.dataset.e2eExpanded = '1';
            toggle.click();
          }
        }
        const workedGroups = [...document.querySelectorAll('[data-worked-group]')];
        const workedWithToolGroup = workedGroups.filter((g) => g.querySelector('[data-tool-group]')).length;
        const nodes = [...document.querySelectorAll('[data-msg-id]')].filter(
          (el) => !el.matches('[data-worked-group],[data-tool-group]'),
        );
        const texts = nodes.map((el) => el.textContent || '');
        const joined = texts.join('\n');
        const hasPlanHeading = [...document.querySelectorAll('h1,h2,h3')].some(
          (h) => (h.textContent || '').trim() === 'E2E Implementation Plan',
        );
        return {
          workedCount: workedGroups.length,
          workedWithToolGroup,
          msgCount: nodes.length,
          hasEditCard: /WIRE_EDIT\.txt/i.test(joined) || /\bWrite\b|Write(?:In|Com|Fai|Unk)/.test(joined),
          hasShellErrorCard: texts.some((txt) => /Bash/i.test(txt) && /fail|错误|失败/i.test(txt)),
          hasSubagentCard: /Subagent task|Delegated Agent/i.test(joined),
          hasOrphanHarnessCard: /harness-[0-9a-f-]{8,}/i.test(joined),
          hasPlanText: hasPlanHeading,
        };
      });
      lastState = state;
      return (
        state.workedCount >= 3 &&
        state.workedWithToolGroup >= 1 &&
        state.msgCount >= 4 &&
        state.hasEditCard &&
        state.hasShellErrorCard &&
        state.hasSubagentCard &&
        !state.hasOrphanHarnessCard &&
        state.hasPlanText
      )
        ? state
        : null;
    }, {
      timeoutMs: 15_000,
      intervalMs: 100,
      label: 'transcript renders edit, shell-error, subagent cards and plan document',
    }).catch((error: unknown) => {
      const detail = lastState ? ` lastState=${JSON.stringify(lastState)}` : '';
      throw new Error(`${error instanceof Error ? error.message : String(error)}${detail}`, { cause: error });
    });
    expect(rendered.msgCount).toBeGreaterThanOrEqual(4);
    expect(rendered.hasEditCard).toBe(true);
    expect(rendered.hasShellErrorCard).toBe(true);
    expect(rendered.hasSubagentCard).toBe(true);
    expect(rendered.hasOrphanHarnessCard).toBe(false);
    expect(rendered.hasPlanText).toBe(true);

    // 关闭首次会话切换后才挂载的 composer-onboarding-tip（Got it / 知道了），并在 layout() 前先留存真实删会话前的现场图。
    await harness.eval(() => {
      const tipBtn = document.querySelector('[data-testid="composer-onboarding-tip"] button');
      if (tipBtn instanceof HTMLButtonElement) tipBtn.click();
    });
    const shot = await captureVisualEvidence(harness, run, 'transcript-rich-cards', { action: 'visual:transcript' });
    expect((await stat(shot.file)).size).toBeGreaterThan(1_000);

    const layout = await harness.layout() as { ok: boolean; blind?: boolean; violations: unknown[] };
    expect(layout.blind).not.toBe(true);
    expect(layout.ok, JSON.stringify(layout.violations)).toBe(true);
    await finishRun(run, true);
  });
});
