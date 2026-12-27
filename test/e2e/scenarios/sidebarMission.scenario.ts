import { afterEach, describe, expect, it } from 'vitest';

import { beginRun, finishRun } from '../../../scripts/harness/recorder.mjs';
import { Scope } from '../sdk/cleanup';
import { Harness } from '../sdk/harness';
import { SELECTORS } from '../sdk/selectors';
import { captureVisualEvidence } from '../sdk/visual';
import { waitFor } from '../sdk/waits';

let activeScope: Scope | undefined;

describe('E2E 侧栏、总控台与归档闭环', () => {
  afterEach(async () => {
    const scope = activeScope;
    activeScope = undefined;
    if (scope) await scope.dispose();
  });

  it('重命名/置顶/锁定/已读 → 总控台卡片渲染 → 归档与还原闭环', async () => {
    const harness = await Harness.attach();
    const run = await beginRun(harness.paths, harness.instance, 'visual:mission-control');
    const scope = new Scope();
    activeScope = scope;

    const s1 = await harness.createSession('E2E sidebar alpha');
    const s2 = await harness.createSession('E2E sidebar beta');
    scope.trackSession(harness, s1.id);
    scope.trackSession(harness, s2.id);

    const renamed = `E2E pinned ${crypto.randomUUID().slice(0, 6)}`;
    await harness.api('sessionRename', s1.id, renamed);
    scope.defer(`unarchive:${s1.id}`, async () => {
      await harness.api('sessionSetArchived', s1.id, false);
    });
    scope.defer(`unlock:${s2.id}`, async () => {
      await harness.api('sessionSetLocked', s2.id, false);
    });
    await harness.api('sessionSetPinned', s1.id, true);
    await harness.api('sessionSetLocked', s2.id, true);
    // 让 s1 跑完一个真实回合，使其具备 Recently Completed 卡片资格（未读前总控台应真实呈现该卡）。
    await harness.api('sessionPrompt', { sessionId: s1.id, text: 'hello mission board' });
    expect((await harness.settle(s1.id, undefined, { timeoutMs: 30_000 })).settled).toBe(true);

    const metasAfterFlag = await harness.api('sessionList');
    expect(metasAfterFlag.find((m) => m.id === s1.id)?.pinned).toBe(true);
    expect(metasAfterFlag.find((m) => m.id === s2.id)?.locked).toBe(true);

    await waitFor(
      () => harness.eval(({ sel, title }) => (document.querySelector(sel)?.textContent || '').includes(title), {
        sel: SELECTORS.sessionRow(s1.id),
        title: renamed,
      }),
      { timeoutMs: 15_000, intervalMs: 100, label: 'renamed pinned session visible in sidebar' },
    );

    await harness.act('click-css', SELECTORS.sidebarMissionBtn);
    await waitFor(
      () => harness.eval((sel) => Boolean(document.querySelector(sel)), SELECTORS.missionControlView),
      { timeoutMs: 15_000, intervalMs: 100, label: 'mission control view mounted' },
    );
    // 严格限定在总控台容器内断言，避免被侧栏文本恒真满足。
    await waitFor(
      () => harness.eval(({ sel, title }) => (document.querySelector(sel)?.textContent || '').includes(title), {
        sel: SELECTORS.missionControlView,
        title: renamed,
      }),
      { timeoutMs: 15_000, intervalMs: 100, label: 'mission control shows session card' },
    );

    const mcLayout = await harness.layout() as { ok: boolean; blind?: boolean; violations: unknown[] };
    expect(mcLayout.blind).not.toBe(true);
    expect(mcLayout.ok, JSON.stringify(mcLayout.violations)).toBe(true);

    await captureVisualEvidence(harness, run, 'mission-control', { action: 'visual:mission-control' });

    await harness.api('sessionMarkRead', s1.id);
    const metasAfterRead = await harness.api('sessionList');
    expect(Boolean(metasAfterRead.find((m) => m.id === s1.id)?.unread)).toBe(false);

    await harness.api('sessionSetArchived', s1.id, true);
    await waitFor(
      () => harness.eval((sel) => !document.querySelector(sel), SELECTORS.sessionRow(s1.id)),
      { timeoutMs: 10_000, intervalMs: 100, label: 'archived session disappears from sidebar' },
    );
    await harness.act('click-css', SELECTORS.sidebarArchivedBtn);
    await waitFor(
      () => harness.eval((sel) => Boolean(document.querySelector(sel)), SELECTORS.archivedView),
      { timeoutMs: 15_000, intervalMs: 100, label: 'archived view mounted' },
    );
    await waitFor(
      () => harness.eval(({ sel, title }) => (document.querySelector(sel)?.textContent || '').includes(title), {
        sel: SELECTORS.archivedView,
        title: renamed,
      }),
      { timeoutMs: 15_000, intervalMs: 100, label: 'archived view lists archived session' },
    );
    await captureVisualEvidence(harness, run, 'archived-view', { action: 'visual:archived' });

    await harness.act('press', 'Escape');
    await waitFor(
      () => harness.eval((sel) => !document.querySelector(sel), SELECTORS.archivedView),
      { timeoutMs: 10_000, intervalMs: 100, label: 'archived view closes on Escape' },
    );

    await harness.api('sessionSetArchived', s1.id, false);
    await harness.api('sessionSetLocked', s2.id, false);
    await waitFor(
      () => harness.eval((sel) => Boolean(document.querySelector(sel)), SELECTORS.sessionRow(s1.id)),
      { timeoutMs: 10_000, intervalMs: 100, label: 'restored session returns to sidebar' },
    );
    await finishRun(run, true);
  });
});
