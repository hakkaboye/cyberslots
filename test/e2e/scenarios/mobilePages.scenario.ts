import { readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { freezeHarnessEvidenceFromDevHome } from '../../../scripts/harness/evidence-freeze.mjs';
import { mobileDown, mobileUp } from '../../../scripts/harness/mobile.mjs';
import { downProfile, profilePaths, upProfile } from '../../../scripts/harness/profile.mjs';
import { Harness } from '../sdk/harness';
import { uniqueProfileName } from '../sdk/profiles';
import { SELECTORS } from '../sdk/selectors';

describe('E2E 移动端非赛马核心页面可视化巡检', () => {
  it('配对后依次巡检 #home / #session / #archive / #settings 并验证真实回放渲染与截图证据', async () => {
    const profile = uniqueProfileName('remote-mobile', `pages-${process.pid}`);
    const paths = profilePaths(profile);
    let failure: unknown;
    let desktopHarness: Harness | undefined;
    let evidenceRunId: string | undefined;
    try {
      await upProfile(paths, { withRemote: true, fresh: true });
      desktopHarness = await Harness.attach(paths.profile);
      const harness = desktopHarness;

      const result = await mobileUp({
        profile: paths.profile,
        pair: true,
        screenshot: true,
        onPage: async (page: import('playwright-core').Page) => {
          // 在 mobileUp 激活的 runId 租约内创建并回收会话，避免 newRun 轮转导致 cleanup 被主进程拒绝。
          const session = await harness.createSession('E2E mobile session view');
          try {
            const fixture = resolve('test/snapshots/kimi/basic-turn/expected.json');
            await harness.api('sessionPrompt', { sessionId: session.id, text: `REPLAY:${fixture}` });
            expect((await harness.settle(session.id, undefined, { timeoutMs: 30_000 })).settled).toBe(true);

            // 1) HomePage
            await page.locator(SELECTORS.mobileHomePage).waitFor({ state: 'visible', timeout: 15_000 });
            await page.getByText('E2E mobile session view').first().waitFor({ state: 'visible', timeout: 15_000 });

            // 2) SessionPage（真实点击会话卡片进入，并验证非空渲染）
            await page.getByText('E2E mobile session view').first().click();
            await page.locator(SELECTORS.mobileSessionPage).waitFor({ state: 'visible', timeout: 15_000 }).catch(async (err) => {
              const diag = await page.evaluate(() => ({
                href: location.href,
                hash: location.hash,
                bodyLen: document.body.innerText.length,
                head: document.body.innerText.slice(0, 200),
              })).catch(() => ({}));
              throw new Error(`${err instanceof Error ? err.message : String(err)} diag=${JSON.stringify(diag)}`);
            });
            await page.waitForFunction(
              (sel) => {
                const el = document.querySelector(sel);
                return Boolean(el && (el.textContent || '').includes('text:length=7'));
              },
              SELECTORS.mobileSessionPage,
              { timeout: 15_000 },
            );

            // 3) ArchivePage
            await page.evaluate(() => {
              location.hash = '#archive';
              window.dispatchEvent(new HashChangeEvent('hashchange'));
            });
            await page.locator(SELECTORS.mobileArchivePage).waitFor({ state: 'visible', timeout: 15_000 });
            await page.waitForFunction(
              (sel) => Boolean(document.querySelector(sel)?.textContent?.trim()),
              SELECTORS.mobileArchivePage,
              { timeout: 15_000 },
            );

            // 4) SettingsPage
            await page.evaluate(() => {
              location.hash = '#settings';
              window.dispatchEvent(new HashChangeEvent('hashchange'));
            });
            await page.locator(SELECTORS.mobileSettingsPage).waitFor({ state: 'visible', timeout: 15_000 });
            await page.waitForFunction(
              (sel) => {
                const el = document.querySelector(sel);
                return Boolean(el && el.querySelectorAll('button,input,select').length > 0);
              },
              SELECTORS.mobileSettingsPage,
              { timeout: 15_000 },
            );
          } finally {
            await harness.api('sessionDelete', session.id);
          }
        },
      });
      expect(result.paired).toBe(true);
      expect(result.evidenceRunId).toBeTruthy();
      expect(result.screenshot).toBeTruthy();
      evidenceRunId = result.evidenceRunId;
      const runDir = join(paths.runsDir, evidenceRunId!);
      const relShot = relative(runDir, result.screenshot!).replace(/\\/g, '/');
      const manifest = JSON.parse(await readFile(join(runDir, 'manifest.json'), 'utf8')) as {
        artifactRecords: Array<{ file: string; sha256: string }>;
      };
      expect(manifest.artifactRecords.some((a) => a.file === relShot && /^[0-9a-f]{64}$/.test(a.sha256))).toBe(true);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      const errors: unknown[] = [];
      await mobileDown({ profile: paths.profile }).catch((error) => errors.push(error));
      if (!failure && evidenceRunId && errors.length === 0) {
        try {
          const cleaned = JSON.parse(await readFile(join(paths.runsDir, evidenceRunId, 'manifest.json'), 'utf8')) as { cleanupOk?: boolean };
          expect(cleaned.cleanupOk).toBe(true);
        } catch (error) {
          errors.push(error);
        }
      }
      if (desktopHarness) await desktopHarness.closeConnection().catch(() => undefined);
      await downProfile(paths).catch((error) => errors.push(error));
      await freezeHarnessEvidenceFromDevHome({
        devHome: process.env.CS_DEV_HOME?.trim() || undefined,
        runsDir: paths.runsDir,
      }).catch((error) => errors.push(error));
      if (errors.length > 0) {
        throw new AggregateError([...(failure ? [failure] : []), ...errors], 'Mobile pages E2E cleanup failed');
      }
    }
  });
});
