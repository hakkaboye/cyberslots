import { afterEach, describe, expect, it } from 'vitest';

import { Scope } from '../sdk/cleanup';
import { Harness } from '../sdk/harness';
import { SELECTORS } from '../sdk/selectors';
import { waitFor } from '../sdk/waits';

const CRON_INPUT = 'textarea[placeholder*="触发时发送给引擎的任务指令"],textarea[placeholder*="The instruction sent to the engine"]';
const SIDECHAT_INPUT = 'textarea[placeholder*="在分支里提问"],textarea[placeholder*="Ask in the branch"]';
const RACE_INPUT = 'textarea[placeholder*="描述要赛马的任务"],textarea[placeholder*="Describe the task to race"]';

let activeScope: Scope | undefined;

async function clickWhenPresent(harness: Harness, selector: string): Promise<void> {
  await waitFor(() => harness.eval((sel) => {
    const elements = [...document.querySelectorAll<HTMLElement>(sel)];
    const target = elements.at(-1);
    if (!target) return false;
    target.click();
    return true;
  }, selector), {
    timeoutMs: 15_000,
    intervalMs: 100,
    label: `clickWhenPresent(${selector})`,
  });
}

async function clickButtonText(harness: Harness, source: string): Promise<void> {
  await waitFor(() => harness.eval((patternSource) => {
    const re = new RegExp(patternSource);
    const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find((el) => re.test(el.innerText));
    if (!button) return false;
    button.click();
    return true;
  }, source), {
    timeoutMs: 15_000,
    intervalMs: 100,
    label: `clickButtonText(${source})`,
  });
}

async function insertPrompt(
  harness: Harness,
  scope: Scope,
  marker: string,
  content: string,
  targetSelector: string,
  triggerSelector: string = SELECTORS.promptPickerTrigger,
): Promise<void> {
  const saved = await harness.api('promptsSave', { title: marker, content, tags: ['e2e'] });
  scope.trackPrompt(harness, saved.id);
  // 先等目标表单输入框真实挂载，再点限定在目标容器内的触发器，避免误点主 Composer 的同名触发器。
  await waitFor(() => harness.eval((sel) => Boolean(document.querySelector(sel)), targetSelector), {
    timeoutMs: 15_000,
    intervalMs: 100,
    label: `target textarea mounted (${targetSelector})`,
  });
  await clickWhenPresent(harness, triggerSelector);
  await waitFor(() => harness.eval(({ rowSelector, expectedMarker }) => {
    const rows = [...document.querySelectorAll<HTMLElement>(rowSelector)];
    const row = rows.find((el) => el.innerText.includes(expectedMarker));
    if (!row) return false;
    row.click();
    return true;
  }, { rowSelector: SELECTORS.promptPickerRow, expectedMarker: marker }), {
    timeoutMs: 15_000,
    intervalMs: 100,
    label: `select prompt row "${marker}"`,
  });
  const inserted = await waitFor(() => harness.eval((sel) => {
    const el = document.querySelector<HTMLTextAreaElement>(sel);
    return el?.value ?? '';
  }, targetSelector).then((value) => value.includes(content)), {
    timeoutMs: 15_000,
    intervalMs: 100,
    label: `target textarea receives prompt content (${targetSelector})`,
  });
  expect(inserted).toBe(true);
}

async function settlePendingSidechat(harness: Harness): Promise<void> {
  await waitFor(async () => {
    const pending = await harness.eval(() =>
      [...document.querySelectorAll<HTMLButtonElement>('button.tab-in,button.tab-out')]
        .filter((button) => /^Sidechat(?:\s|$)/.test(button.textContent?.trim() ?? '') && !button.querySelector('svg.lucide-x'))
        .map((button) => button.outerHTML.slice(0, 600)),
    );
    return pending.length === 0;
  }, {
    timeoutMs: 15_000,
    intervalMs: 100,
    label: 'pending sidechat fork settles before cleanup',
  });
}

async function closeSidechatTabs(harness: Harness): Promise<void> {
  await settlePendingSidechat(harness);
  const branchIds = (await harness.api('sessionList')).filter((meta) => meta.sidechat).map((meta) => meta.id);
  const diagnostic = await harness.eval(() => {
    const closeButtons = [...document.querySelectorAll<HTMLButtonElement>('button')].flatMap((button) => {
      if (!/^Sidechat(?:\s|$)/.test(button.textContent?.trim() ?? '')) return [];
      return [...button.querySelectorAll('svg.lucide-x')].map((icon) => icon.parentElement as HTMLElement | null).filter((el): el is HTMLElement => Boolean(el));
    });
    for (const button of closeButtons) button.click();
    return {
      closeCount: closeButtons.length,
      tabs: [...document.querySelectorAll<HTMLButtonElement>('button')]
        .filter((button) => /^Sidechat(?:\s|$)/.test(button.textContent?.trim() ?? ''))
        .map((button) => button.outerHTML.slice(0, 1200)),
    };
  });
  const closeRequestedAt = diagnostic.closeCount > 0 ? Date.now() : 0;
  await waitFor(async () => {
    const panelRemaining = await harness.eval((sel) => Boolean(document.querySelector(sel)), SIDECHAT_INPUT);
    const closeState = await harness.eval(() => {
      const tabs = [...document.querySelectorAll<HTMLButtonElement>('button.tab-in,button.tab-out')]
        .filter((button) => /^Sidechat(?:\s|$)/.test(button.textContent?.trim() ?? '') && button.querySelector('svg.lucide-x'));
      return { closeCount: tabs.length, leavingCount: tabs.filter((button) => button.classList.contains('tab-out')).length };
    });
    const sessions = await harness.api('sessionList');
    const branchRemaining = sessions.some((meta) => branchIds.includes(meta.id));
    if (!panelRemaining && !branchRemaining) return true;
    const closeSettled = closeRequestedAt === 0 || (Date.now() - closeRequestedAt >= 2000 && closeState.leavingCount === 0);
    if (!panelRemaining && branchRemaining && closeState.closeCount === 0 && closeSettled) {
      for (const meta of sessions.filter((item) => branchIds.includes(item.id))) {
        await harness.api('sessionDelete', meta.id);
      }
    }
    return false;
  }, {
    timeoutMs: 15_000,
    intervalMs: 100,
    label: `close SideChat tabs and branch sessions ${JSON.stringify(branchIds)}`,
  });
}

async function isTransientPromptFormOpen(harness: Harness): Promise<boolean> {
  return harness.eval(({ cronSel, raceSel, popoverSel }) => Boolean(
    document.querySelector(cronSel) ||
    document.querySelector(raceSel) ||
    document.querySelector(popoverSel),
  ), {
    cronSel: CRON_INPUT,
    raceSel: RACE_INPUT,
    popoverSel: SELECTORS.promptPickerPopover,
  });
}

describe('E2E 三类桌面表单提示词插入', () => {
  afterEach(async () => {
    const harness = await Harness.attach().catch(() => undefined);
    const errors: unknown[] = [];
    try {
      if (harness) {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (!(await isTransientPromptFormOpen(harness))) break;
          // 避免赛马设置弹窗退出动画触发 act() 内 600ms DOM 静默硬上限假红；改为发送 Esc 后等待真实表单卸载。
          await harness.withPage((page) => page.keyboard.press('Escape'));
          await waitFor(
            async () => !(await isTransientPromptFormOpen(harness)),
            { timeoutMs: 3_000, intervalMs: 100, label: `escape attempt ${attempt + 1} closes transient form` },
          ).catch(() => undefined);
        }
        await closeSidechatTabs(harness);
        expect(await isTransientPromptFormOpen(harness)).toBe(false);
      }
    } catch (error) {
      errors.push(error);
    } finally {
      const scope = activeScope;
      activeScope = undefined;
      if (scope) {
        await scope.dispose().catch((error) => errors.push(error));
      }
    }
    if (errors.length > 0) {
      throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Prompt form teardown failed');
    }
  });

  it('定时任务表单插入', async () => {
    const harness = await Harness.attach();
    const scope = new Scope();
    activeScope = scope;
    const content = `Cron prompt ${crypto.randomUUID()}`;
    await clickButtonText(harness, 'Automations|自动任务');
    await clickButtonText(harness, '新建定时任务|新建自动任务|New automation|New Task');
    await insertPrompt(harness, scope, `Cron form prompt ${crypto.randomUUID()}`, content, CRON_INPUT);
  });

  it('SideChat 表单插入', async () => {
    const harness = await Harness.attach();
    const scope = new Scope();
    activeScope = scope;
    const session = await harness.createSession('E2E sidechat prompt');
    scope.trackSession(harness, session.id);
    await clickWhenPresent(harness, SELECTORS.sessionRow(session.id));
    await clickWhenPresent(harness, 'button[aria-label*="Sidechat" i],button[aria-label*="分支"]');
    await insertPrompt(
      harness,
      scope,
      `Sidechat prompt ${crypto.randomUUID()}`,
      `Sidechat body ${crypto.randomUUID()}`,
      SIDECHAT_INPUT,
      `aside ${SELECTORS.promptPickerTrigger}`,
    );
    await clickWhenPresent(harness, 'button.flex.h-6.w-6.items-center.justify-center.rounded-md:has(svg.lucide-plus)');
    await clickButtonText(harness, 'New sidechat branch|新 Sidechat 分支');
    const established = await waitFor(async () => {
      const branchCount = (await harness.api('sessionList')).filter((meta) => meta.sidechat).length;
      const labels = await harness.eval(() =>
        [...document.querySelectorAll<HTMLButtonElement>('button.tab-in')]
          .map((button) => button.textContent?.trim() ?? '')
          .filter((text) => /^Sidechat \d+$/.test(text)),
      );
      return branchCount === 2 && labels.includes('Sidechat 1') && labels.includes('Sidechat 2');
    }, {
      timeoutMs: 15_000,
      intervalMs: 100,
      label: 'Sidechat 1 & 2 tabs established',
    });
    expect(established).toBe(true);
  });

  it('赛马发令表单插入', async () => {
    const harness = await Harness.attach();
    const scope = new Scope();
    activeScope = scope;
    const session = await harness.createSession('E2E race prompt');
    scope.trackSession(harness, session.id);
    await clickWhenPresent(harness, SELECTORS.sessionRow(session.id));
    await clickWhenPresent(harness, SELECTORS.raceSetupTrigger);
    await insertPrompt(
      harness,
      scope,
      `Race form prompt ${crypto.randomUUID()}`,
      `Race body ${crypto.randomUUID()}`,
      RACE_INPUT,
      `[data-race-prompt-card] ${SELECTORS.promptPickerTrigger}`,
    );
  });
});
