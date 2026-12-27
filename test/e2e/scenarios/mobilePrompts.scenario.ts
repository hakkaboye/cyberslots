import { readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

import { freezeHarnessEvidenceFromDevHome } from '../../../scripts/harness/evidence-freeze.mjs';
import { mobileDown, mobileUp } from '../../../scripts/harness/mobile.mjs';
import { downProfile, profilePaths, upProfile } from '../../../scripts/harness/profile.mjs';
import { Harness } from '../sdk/harness';
import { uniqueProfileName } from '../sdk/profiles';
import { SELECTORS } from '../sdk/selectors';
import { waitFor } from '../sdk/waits';

describe('E2E 移动端提示词真实配对与插入', () => {
  it('PWA 经真实 PairPage 配对后打开自动任务表单插入提示词，连续配对不累积设备', async () => {
    const profile = uniqueProfileName('remote-mobile');
    const paths = profilePaths(profile);
    let failure: unknown;
    let evidenceRunId: string | undefined;
    let desktopHarness: Harness | undefined;
    let createdPromptId: string | undefined;
    try {
      await upProfile(paths, { withRemote: true, fresh: true });
      desktopHarness = await Harness.attach(paths.profile);
      const harness = desktopHarness;
      const result = await mobileUp({
        profile: paths.profile,
        pair: true,
        onPage: async (page: import('playwright-core').Page) => {
          const marker = `Mobile prompt ${crypto.randomUUID()}`;
          const content = `Mobile prompt body ${crypto.randomUUID()}`;
          const saved = await harness.api('promptsSave', { title: marker, content, tags: ['e2e'] });
          createdPromptId = saved.id;
          await page.locator('button[aria-label="设置"],button[aria-label="Settings"]').first().click();
          await page.getByText(/自动任务|Automations/).first().click();
          await page.getByText(/新建(?:定时|自动)任务|New scheduled task|New Task/).first().click();
          await page.locator(SELECTORS.mobilePromptInsertTrigger).click();
          await page.locator(SELECTORS.mobilePromptRow).filter({ hasText: marker }).first().click();
          await page.waitForFunction(
            (expected) => [...document.querySelectorAll('textarea')].some((textarea) => textarea.value.includes(expected)),
            content,
            { timeout: 15_000 },
          );
          const usageCount = await waitFor(async () => {
            const items = await harness.api('promptsList');
            const count = items.find((item) => item.id === saved.id)?.usageCount ?? 0;
            return count >= 1 ? count : 0;
          }, {
            timeoutMs: 15_000,
            intervalMs: 100,
            label: `Mobile prompts.recordUse persisted for ${saved.id}`,
          });
          expect(usageCount).toBeGreaterThanOrEqual(1);
        },
      });
      expect(result.paired).toBe(true);
      expect(result.screenshot).toBeTruthy();
      expect(result.evidenceRunId).toBeTruthy();
      evidenceRunId = result.evidenceRunId;
      const runDir = join(paths.runsDir, result.evidenceRunId!);
      const relScreenshot = relative(runDir, result.screenshot!).replace(/\\/g, '/');
      const evidence = JSON.parse(await readFile(join(runDir, 'manifest.json'), 'utf8')) as {
        hmr: boolean;
        mobile: { status: string; paired: boolean; logAck: string };
        coverage: { mobile: { status: string } };
        artifactRecords: Array<{ file: string; action: string; size: number; sha256: string }>;
        degradedStreams: string[];
        blind: string[];
      };
      expect(evidence.hmr).toBe(false);
      expect(evidence.mobile).toMatchObject({ status: 'observed', paired: true, logAck: 'unavailable' });
      expect(evidence.coverage.mobile.status).toBe('observed');
      const shotRecord = evidence.artifactRecords.find((artifact) => artifact.file === relScreenshot && artifact.action === 'mobile:pair');
      expect(shotRecord).toBeDefined();
      expect(shotRecord?.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(evidence.degradedStreams).toContain('mobile-log-ack');
      expect(evidence.degradedStreams).not.toContain('mobile');
      expect(evidence.blind).toContain('mobileLogAck:not-connected');
      const second = await mobileUp({ profile: paths.profile, pair: true, screenshot: false });
      expect(result.deviceId).toBeTruthy();
      expect(second.deviceId).toBeTruthy();
      expect(second.deviceId, `first=${result.deviceId} second=${second.deviceId}`).not.toBe(result.deviceId);
      const status = await harness.api('remoteGetStatus');
      expect(status.devices.map((device) => device.deviceId), JSON.stringify(status.devices.map((device) => device.deviceId))).toEqual([second.deviceId]);
      expect(status.relayProviders?.map((provider) => provider.id)).toEqual(['lan']);
      expect(status.relayUrl).toBe('');
      expect(status.relayExtraUrls).toEqual([]);
      const unpaired = await mobileUp({ profile: paths.profile, pair: false, screenshot: false });
      expect(unpaired.paired).toBe(false);
      expect(unpaired.deviceId).toBeUndefined();
      const afterUnpaired = await harness.api('remoteGetStatus');
      expect(afterUnpaired.devices, JSON.stringify(afterUnpaired.devices.map((device) => device.deviceId))).toEqual([]);
      const attached = await mobileUp({ profile: paths.profile, pair: false, screenshot: false });
      expect(attached.attached, JSON.stringify(attached)).toBe(true);
      expect(attached.paired).toBe(false);
      expect(attached.screenshot).toBeNull();
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      const errors: unknown[] = [];
      if (createdPromptId && desktopHarness) {
        await desktopHarness.api('promptsDelete', createdPromptId).catch((error) => errors.push(error));
      }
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
        throw new AggregateError([...(failure ? [failure] : []), ...errors], 'Mobile prompt scenario cleanup failed');
      }
    }
  });
});
