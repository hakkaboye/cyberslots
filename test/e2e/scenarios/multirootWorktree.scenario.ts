import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import type { WorkspaceCreateResult } from '../../../src/shared/ipc';
import type { SessionMeta } from '../../../src/shared/types';
import type { WorktreeIsolatePrecheck } from '../../../src/shared/worktreeIsolate';
import { contextSeedFilePath } from '../../../src/main/engine/session/contextSeedStore';
import { mobileDown, mobileUp } from '../../../scripts/harness/mobile.mjs';
import { downProfile, profilePaths, upProfile } from '../../../scripts/harness/profile.mjs';
import { Harness } from '../sdk/harness';

const execFileAsync = promisify(execFile);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const createdSessionIds = new Set<string>();

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastValue: T | undefined;
  while (Date.now() < deadline) {
    lastValue = await fn();
    if (lastValue !== undefined) return lastValue;
    await sleep(100);
  }
  throw new Error(`Condition did not become true within ${timeoutMs}ms`);
}

async function evaluate<T>(harness: Harness, script: string): Promise<T> {
  return (await harness.act('evaluate', script)) as T;
}

async function clickButtonText(harness: Harness, text: string | string[]): Promise<void> {
  const texts = Array.isArray(text) ? text : [text];
  const clicked = await evaluate<boolean>(harness, `(() => {
    const labels = ${JSON.stringify(texts)};
    const button = [...document.querySelectorAll('button')].find((item) => labels.some((label) => item.textContent?.includes(label)));
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`);
  if (!clicked) throw new Error(`Button not found or disabled: ${texts.join(' / ')}`);
}

async function openDesktopIsolate(harness: Harness): Promise<void> {
  await evaluate(harness, `(() => {
    const button = document.querySelector('header button:has(svg.lucide-ellipsis),header button:has(svg.lucide-more-horizontal)');
    if (!button) throw new Error('Session title menu not found');
    button.click();
    return true;
  })()`);
  await waitFor(async () => evaluate<boolean>(harness, `(() => {
    const labels = ['在隔离 Worktree 中继续', 'Continue in isolated worktree'];
    const item = [...document.querySelectorAll('button')].find((candidate) => labels.some((label) => candidate.textContent?.includes(label)));
    return Boolean(item && !item.disabled);
  })()`));
  await clickButtonText(harness, ['在隔离 Worktree 中继续', 'Continue in isolated worktree']);
  await waitFor(async () => evaluate<boolean>(harness, `Boolean(document.querySelector('[role="dialog"][aria-label*="worktree" i]'))`));
}

async function desktopDialogText(harness: Harness): Promise<string> {
  return evaluate<string>(harness, `document.querySelector('[role="dialog"][aria-label*="worktree" i]')?.textContent ?? ''`);
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync('git', ['-c', 'user.name=Harness', '-c', 'user.email=harness@example.invalid', ...args], { cwd });
}

async function initRepo(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await git(path, ['init', '-b', 'main']);
  await writeFile(join(path, 'README.md'), `# ${path.split('/').at(-1)}\n`, 'utf8');
  await writeFile(join(path, 'package.json'), '{"name":"multiroot-fixture","private":true}\n', 'utf8');
  await git(path, ['add', 'README.md', 'package.json']);
  await git(path, ['commit', '-m', 'initial']);
}

async function createDesktopWorkspace(harness: Harness, title: string, planMode = false): Promise<{ source: SessionMeta; repoA: string; repoB: string }> {
  const nonce = crypto.randomUUID();
  const rawRepoA = join(harness.paths.sandboxDir, `wt-${nonce}-a`);
  const rawRepoB = join(harness.paths.sandboxDir, `wt-${nonce}-b`);
  await Promise.all([initRepo(rawRepoA), initRepo(rawRepoB)]);
  // Windows runner 的 CS_DEV_HOME 可能是 8.3 短路径；主进程建会话前会 realpath，
  // 信任记录必须写同一物理路径，否则 pathKeyOf 精确匹配会判 UNTRUSTED_WORKSPACE。
  const repoA = await realpath(rawRepoA);
  const repoB = await realpath(rawRepoB);
  const created = await harness.api('workspaceCreate', { folders: [repoA, repoB] });
  await harness.api('trustConfirm', { engine: 'kimi', cwd: repoA });
  await harness.api('trustConfirm', { engine: 'kimi', cwd: repoB });
  const source = await harness.api('sessionCreate', {
    engine: 'kimi',
    cwd: repoA,
    workspaceId: created.workspace.id,
    modelId: 'kimi/k3.1-pro',
    permissionMode: 'default',
    planMode,
    title,
  });
  createdSessionIds.add(source.id);
  if ((await harness.find('Skip tour')).matches > 0) await harness.act('click-css', 'text=Skip tour');
  await harness.act('click-css', `[data-session-id="${source.id}"] > .cursor-pointer`);
  return { source, repoA, repoB };
}

async function childOf(harness: Harness, parentId: string): Promise<SessionMeta> {
  const child = await waitFor(async () => (await harness.api('sessionList')).find((meta) => meta.parentId === parentId));
  createdSessionIds.add(child.id);
  return child;
}

async function precheckOf(harness: Harness, sessionId: string, predicate: (pre: WorktreeIsolatePrecheck) => boolean): Promise<WorktreeIsolatePrecheck> {
  let latest: WorktreeIsolatePrecheck | undefined;
  try {
    return await waitFor(async () => {
      latest = await harness.api('worktreeIsolatePrecheck', { sessionId });
      return predicate(latest) ? latest : undefined;
    });
  } catch (error) {
    throw new Error(`Unexpected worktree precheck: ${JSON.stringify(latest)}`, { cause: error });
  }
}

async function desktopApi<T>(instance: unknown, method: string, args: unknown[] = []): Promise<T> {
  const { withCdp, callApi } = await import('../../../scripts/harness/cdp.mjs');
  const { value, errors } = await withCdp(instance, (page: import('playwright-core').Page) => callApi(page, method, args));
  if (errors.length > 0) throw new AggregateError(errors.map((entry) => entry.error), `Desktop renderer failed while calling ${method}`);
  return value as T;
}

afterEach(async () => {
  if (createdSessionIds.size === 0) return;
  const harness = await Harness.attach();
  const existing = new Set((await harness.api('sessionList')).map((meta) => meta.id));
  const errors: unknown[] = [];
  for (const id of createdSessionIds) {
    if (!existing.has(id)) continue;
    await harness.api('sessionDelete', id).catch((error) => errors.push(error));
  }
  createdSessionIds.clear();
  if (errors.length > 0) throw new AggregateError(errors, 'Multi-root session cleanup failed');
});

describe('E2E 多目录 Workspace 派生隔离 Worktree', () => {
  it('干净双目录通过桌面菜单派生并保留双根隔离映射', async () => {
    const harness = await Harness.attach();
    const { source, repoA, repoB } = await createDesktopWorkspace(harness, 'E2E clean multiroot');
    await openDesktopIsolate(harness);
    await waitFor(async () => {
      const text = await desktopDialogText(harness);
      return text.includes('创建并切换') || text.includes('Create & switch') ? true : undefined;
    });
    await clickButtonText(harness, ['创建并切换', 'Create & switch']);
    const child = await childOf(harness, source.id);
    expect(child.workspaceRoots).toHaveLength(2);
    expect(child.workspaceRoots?.[0]).not.toBe(repoA);
    expect(child.workspaceRoots?.[1]).not.toBe(repoB);
    for (const root of child.workspaceRoots ?? []) {
      expect(root.startsWith(join(harness.instance.canonicalUserData, 'worktrees'))).toBe(true);
      expect(root.includes('node_modules')).toBe(false);
    }
    const original = (await harness.api('sessionList')).find((meta) => meta.id === source.id);
    expect(original?.cwd).toBe(repoA);
    expect(original?.worktree).toBeUndefined();
    expect(await harness.api('worktreeCurrentBranch', child.id)).toBe(child.worktree?.branch ?? null);
    const probe = join(child.workspaceRoots![0]!, 'harness-write.txt');
    await harness.api('fsWrite', probe, 'isolated', child.workspaceRoots![0]!);
    expect(await readFile(probe, 'utf8')).toBe('isolated');
    await rm(probe);
  });

  it('第二目录脏状态精确阻断且不显示矛盾提示，清理后重试恢复', async () => {
    const harness = await Harness.attach();
    const { source, repoB } = await createDesktopWorkspace(harness, 'E2E dirty second root');
    await openDesktopIsolate(harness);
    await precheckOf(harness, source.id, (pre) => pre.eligible);
    await clickButtonText(harness, ['取消', 'Cancel']);
    const dirtyPath = join(repoB, 'wip.txt');
    await writeFile(dirtyPath, 'do not carry\n', 'utf8');
    await openDesktopIsolate(harness);
    await precheckOf(harness, source.id, (pre) => !pre.eligible && pre.multiRootBlockKind === 'source-dirty' && pre.sourceDirtyCount === 1);
    await waitFor(async () => {
      const text = await desktopDialogText(harness);
      return text.includes('多目录工作区源目录当前有 1 处未提交改动') || text.includes('have 1 uncommitted change(s)') ? true : undefined;
    });
    const blockedText = await desktopDialogText(harness);
    expect(blockedText).not.toContain('不会带入隔离区');
    expect(blockedText).not.toContain('will not be copied into the isolated checkout');
    expect(blockedText).toMatch(/重试|Retry/);
    await expect(clickButtonText(harness, ['创建并切换', 'Create & switch'])).rejects.toThrow('disabled');
    await rm(dirtyPath);
    await clickButtonText(harness, ['重试', 'Retry']);
    await precheckOf(harness, source.id, (pre) => pre.eligible);
    await waitFor(async () => evaluate<boolean>(harness, `[...document.querySelectorAll('button')].some((item) => (item.textContent?.includes('创建并切换') || item.textContent?.includes('Create & switch')) && !item.disabled)`));
    await clickButtonText(harness, ['创建并切换', 'Create & switch']);
    const child = await childOf(harness, source.id);
    expect(child.workspaceRoots).toHaveLength(2);
  });

  it('已有仓内改动记录即使提交也阻断且没有重试按钮', async () => {
    const harness = await Harness.attach();
    const { source, repoA } = await createDesktopWorkspace(harness, 'E2E committed multiroot change');
    const baselineDelivery = await harness.api('sessionPrompt', { sessionId: source.id, text: 'establish baseline', ack: 'dispatch' });
    expect(baselineDelivery.delivered).toBe(true);
    expect((await harness.settle(source.id, undefined, { timeoutMs: 30_000 })).settled).toBe(true);
    await openDesktopIsolate(harness);
    await precheckOf(harness, source.id, (pre) => pre.eligible);
    await clickButtonText(harness, ['取消', 'Cancel']);
    const delivery = await harness.api('sessionPrompt', { sessionId: source.id, text: 'WRITE:src-change.txt:recorded', ack: 'dispatch' });
    expect(delivery.delivered).toBe(true);
    expect((await harness.settle(source.id, undefined, { timeoutMs: 30_000 })).settled).toBe(true);
    const writeTail = await harness.api('sessionMessagesTail', source.id, 10);
    expect(writeTail.messages.map((message) => `${message.kind}:${'toolName' in message ? message.toolName : ''}`)).toContain('tool_call:write');
    const recordedChanges = await waitFor(async () => {
      const changes = await harness.api('sessionChangesList', source.id);
      return changes.some((change) => change.path.endsWith('src-change.txt')) ? changes : undefined;
    }, 10_000);
    expect(recordedChanges.some((change) => change.path.endsWith('src-change.txt'))).toBe(true);
    await git(repoA, ['add', 'src-change.txt']);
    await git(repoA, ['commit', '-m', 'recorded change']);
    await openDesktopIsolate(harness);
    await precheckOf(harness, source.id, (pre) => !pre.eligible && pre.multiRootBlockKind === 'session-changed');
    await waitFor(async () => {
      const text = await desktopDialogText(harness);
      return text.includes('即使已提交也不适用') || text.includes('even after committing') ? true : undefined;
    });
    const blockedText = await desktopDialogText(harness);
    expect(blockedText).not.toContain('重试');
    expect(blockedText).not.toContain('Retry');
    await expect(clickButtonText(harness, ['创建并切换', 'Create & switch'])).rejects.toThrow('disabled');
  });

  it('双目录 Plan 在隔离区实施并携带共享依赖禁写交接提示', async () => {
    const harness = await Harness.attach();
    const { source, repoA } = await createDesktopWorkspace(harness, 'E2E multiroot plan', true);
    const fixture = join(repoA, 'plan-fixture.json');
    await writeFile(fixture, JSON.stringify({
      events: [
        { type: 'turn.started' },
        {
          type: 'permission.request',
          title: 'ExitPlanMode',
          planReview: true,
          isQuestion: false,
          options: [{ optionId: 'approve', name: 'Approve', kind: 'allow_once' }],
        },
        { type: 'turn.ended', stopReason: 'end_turn' },
      ],
    }), 'utf8');
    await git(repoA, ['add', 'plan-fixture.json']);
    await git(repoA, ['commit', '-m', 'plan fixture']);
    const delivery = await harness.api('sessionPrompt', { sessionId: source.id, text: `REPLAY:${fixture}`, ack: 'dispatch' });
    expect(delivery.delivered).toBe(true);
    const permission = await waitFor(async () => {
      const tail = await harness.api('sessionMessagesTail', source.id, 4);
      return tail.messages.find((message) => message.kind === 'permission' && message.planReview);
    }).catch(async (error) => {
      const tail = await harness.api('sessionMessagesTail', source.id, 10);
      throw new Error(`Plan approval card missing: ${JSON.stringify(tail.messages).slice(0, 4000)}`, { cause: error });
    });
    if (!permission || permission.kind !== 'permission') throw new Error('Plan approval card missing');
    expect((await harness.api('sessionList')).find((meta) => meta.id === source.id)?.status).toBe('awaiting');
    let planPre = await harness.api('worktreeIsolatePrecheck', { sessionId: source.id, forPlan: true, planRequestId: permission.requestId });
    for (let attempt = 0; attempt < 100 && !planPre.eligible; attempt += 1) {
      await sleep(100);
      planPre = await harness.api('worktreeIsolatePrecheck', { sessionId: source.id, forPlan: true, planRequestId: permission.requestId });
    }
    if (!planPre.eligible) throw new Error(`Unexpected plan precheck: ${JSON.stringify(planPre)}`);
    await clickButtonText(harness, ['在 Worktree 中实施', 'Implement in Worktree']);
    const child = await childOf(harness, source.id);
    expect(child.workspaceRoots).toHaveLength(2);
    const seedPath = contextSeedFilePath(harness.instance.canonicalUserData, child.id);
    expect(seedPath).toBeTruthy();
    const seed = await readFile(seedPath!, 'utf8');
    expect(seed).toContain('node_modules');
    expect(seed).toMatch(/软链接|symlink/);
    expect(seed).toContain('npm install');
    expect(seed).toContain(repoA);
    expect((await harness.api('sessionList')).find((meta) => meta.id === source.id)?.status).toBe('closed');
    expect((await harness.settle(child.id, undefined, { timeoutMs: 30_000 })).settled).toBe(true);
  });
});

describe('E2E 手机端多目录 Worktree 入口', () => {
  it('真实 PairPage 配对后经标题菜单创建双根隔离会话', async () => {
    const paths = profilePaths('mobile-worktree-test');
    let failure: unknown;
    let sourceId = '';
    let childId = '';
    try {
      await upProfile(paths, { withRemote: true });
      await mobileDown({ profile: paths.profile });
      const instance = await upProfile(paths, { withRemote: true, fresh: true });
      const nonce = crypto.randomUUID();
      const rawRepoA = join(paths.sandboxDir, `mobile-wt-${nonce}-a`);
      const rawRepoB = join(paths.sandboxDir, `mobile-wt-${nonce}-b`);
      await Promise.all([initRepo(rawRepoA), initRepo(rawRepoB)]);
      // 与桌面场景同口径：信任记录与 sessionCreate 必须使用同一物理（realpath）路径。
      const repoA = await realpath(rawRepoA);
      const repoB = await realpath(rawRepoB);
      const title = `Mobile clean multiroot ${nonce}`;
      const result = await mobileUp({
        profile: paths.profile,
        pair: true,
        onPage: async (page: import('playwright-core').Page) => {
          const created = await desktopApi<WorkspaceCreateResult>(instance, 'workspaceCreate', [{ folders: [repoA, repoB] }]);
          await desktopApi(instance, 'trustConfirm', [{ engine: 'kimi', cwd: repoA }]);
          await desktopApi(instance, 'trustConfirm', [{ engine: 'kimi', cwd: repoB }]);
          const source = await desktopApi<SessionMeta>(instance, 'sessionCreate', [{
            engine: 'kimi',
            cwd: repoA,
            workspaceId: created.workspace.id,
            modelId: 'kimi/k3.1-pro',
            permissionMode: 'default',
            title,
          }]);
          sourceId = source.id;
          await page.getByText(title, { exact: true }).first().click();
          await page.locator('button[aria-label="对话操作"]').click();
          await page.getByRole('button', { name: /在隔离 Worktree 中继续/ }).click();
          await page.getByRole('button', { name: '创建并切换' }).click();
          const child = await waitFor(async () => (await desktopApi<SessionMeta[]>(instance, 'sessionList')).find((meta) => meta.parentId === source.id));
          childId = child.id;
          expect(child.workspaceRoots).toHaveLength(2);
          await page.waitForURL(`**/#session/${child.id}`, { timeout: 30_000 });
        },
      });
      expect(result.paired).toBe(true);
      expect(result.screenshot).toBeTruthy();
      const sessions = await desktopApi<SessionMeta[]>(instance, 'sessionList');
      const branched = sessions.find((meta) => meta.id === childId);
      expect(branched?.workspaceRoots).toHaveLength(2);
      await desktopApi(instance, 'sessionDelete', [childId]);
      await desktopApi(instance, 'sessionDelete', [sourceId]);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      const errors: unknown[] = [];
      if (failure && sourceId) {
        const instance = await upProfile(paths, { withRemote: true }).catch(() => undefined);
        if (instance) {
          if (childId) await desktopApi(instance, 'sessionDelete', [childId]).catch((error) => errors.push(error));
          await desktopApi(instance, 'sessionDelete', [sourceId]).catch((error) => errors.push(error));
        }
      }
      await mobileDown({ profile: paths.profile }).catch((error) => errors.push(error));
      await downProfile(paths).catch((error) => errors.push(error));
      if (errors.length > 0) throw new AggregateError([...(failure ? [failure] : []), ...errors], 'Mobile worktree scenario cleanup failed');
    }
  });
});
