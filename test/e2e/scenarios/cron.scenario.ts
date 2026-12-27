import { afterEach, describe, expect, it } from 'vitest';

import { beginRun, finishRun } from '../../../scripts/harness/recorder.mjs';
import { Scope } from '../sdk/cleanup';
import { Harness } from '../sdk/harness';
import { SELECTORS } from '../sdk/selectors';
import { captureVisualEvidence } from '../sdk/visual';
import { waitFor } from '../sdk/waits';

let activeScope: Scope | undefined;

describe('E2E 定时任务隔离 CRUD 与表单视图', () => {
  afterEach(async () => {
    const scope = activeScope;
    activeScope = undefined;
    if (scope) await scope.dispose();
  });

  it('沙盒 + 自有会话允许 cronSave / cronDelete 闭环，越界与未拥有 id 一律拦截', async () => {
    const harness = await Harness.attach();
    const run = await beginRun(harness.paths, harness.instance, 'visual:scheduled-view');
    const scope = new Scope();
    activeScope = scope;

    const session = await harness.createSession('E2E cron host');
    scope.trackSession(harness, session.id);

    await expect(harness.api('cronSave', {
      id: 'cron-bad-path',
      name: 'bad',
      cron: '0 9 * * *',
      prompt: 'no',
      engine: 'kimi',
      cwd: '/tmp',
      enabled: false,
      createdAt: Date.now(),
    })).rejects.toThrow(/Harness blocked/);
    await expect(harness.api('cronSave', {
      id: '_unsafe',
      name: 'reserved',
      cron: '0 9 * * *',
      prompt: 'no',
      engine: 'kimi',
      cwd: harness.paths.demoRepo,
      enabled: false,
      createdAt: Date.now(),
    })).rejects.toThrow(/Harness blocked/);
    await expect(harness.api('cronSave', {
      id: 'cron-bad-multi',
      name: 'multi-foreign',
      cron: '0 9 * * *',
      prompt: 'no',
      engine: 'kimi',
      cwd: harness.paths.demoRepo,
      sessionIds: [session.id, 'foreign-session-id'],
      enabled: false,
      createdAt: Date.now(),
    })).rejects.toThrow(/Harness blocked/);
    await expect(harness.api('cronDelete', 'cron-unowned')).rejects.toThrow(/Harness blocked/);
    await expect(harness.api('cronRunNow', 'cron-unowned')).rejects.toThrow(/Harness blocked/);

    const taskId = `cron-e2e-${crypto.randomUUID().slice(0, 8)}`;
    const taskName = `E2E Scheduled ${taskId}`;
    const savedList = await harness.api('cronSave', {
      id: taskId,
      name: taskName,
      cron: '0 9 * * *',
      crons: ['0 9 * * *'],
      prompt: 'Run synthetic E2E check',
      engine: 'kimi',
      cwd: harness.paths.demoRepo,
      sessionId: session.id,
      enabled: false,
      createdAt: Date.now(),
    });
    scope.defer(`cronDelete:${taskId}`, async () => {
      const current = await harness.api('cronList');
      if (current.some((task) => task.id === taskId)) {
        await harness.api('cronDelete', taskId);
      }
    });
    expect(savedList.some((task) => task.id === taskId)).toBe(true);

    await harness.act('click-css', SELECTORS.sidebarCronBtn);
    await waitFor(
      () => harness.eval((sel) => Boolean(document.querySelector(sel)), SELECTORS.scheduledView),
      { timeoutMs: 10_000, intervalMs: 100, label: 'scheduled view opened' },
    );
    await waitFor(
      () => harness.eval(({ sel, name }) => (document.querySelector(sel)?.textContent || '').includes(name), {
        sel: SELECTORS.scheduledView,
        name: taskName,
      }),
      { timeoutMs: 15_000, intervalMs: 100, label: 'scheduled view displays saved cron task' },
    );

    await captureVisualEvidence(harness, run, 'scheduled-view-task', { action: 'visual:scheduled-view' });

    await harness.act('press', 'Escape');
    await waitFor(
      () => harness.eval((sel) => !document.querySelector(sel), SELECTORS.scheduledView),
      { timeoutMs: 10_000, intervalMs: 100, label: 'scheduled view closes on Escape' },
    );

    const afterDelete = await harness.api('cronDelete', taskId);
    expect(afterDelete.some((task) => task.id === taskId)).toBe(false);
    await finishRun(run, true);
  });
});
