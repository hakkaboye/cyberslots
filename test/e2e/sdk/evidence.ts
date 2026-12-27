import type { Page } from 'playwright-core';

import {
  beginRun,
  finishRun,
  recordAction,
  recordFailureArtifact,
} from '../../../scripts/harness/recorder.mjs';
import { Harness } from './harness';

export interface TestTaskSnapshot {
  name: string;
  suiteName?: string;
  file?: string;
  failed: boolean;
  error?: unknown;
  attempt?: number;
}

function actionLabel(task: TestTaskSnapshot): string {
  const parts = ['test'];
  if (task.suiteName) parts.push(task.suiteName);
  parts.push(task.name);
  return parts.join(':').slice(0, 180);
}

function toError(raw: unknown, fallbackLabel: string): Error {
  if (raw instanceof Error) return raw;
  if (raw && typeof raw === 'object') {
    const record = raw as {
      name?: unknown;
      message?: unknown;
      stack?: unknown;
      code?: unknown;
      cause?: unknown;
      actual?: unknown;
      expected?: unknown;
    };
    const baseMsg = typeof record.message === 'string' && record.message ? record.message : fallbackLabel;
    const detail = record.actual !== undefined || record.expected !== undefined
      ? ` (actual=${String(record.actual)}, expected=${String(record.expected)})`
      : '';
    const err = new Error(`${baseMsg}${detail}`, record.cause !== undefined ? { cause: record.cause } : undefined);
    if (typeof record.name === 'string' && record.name) err.name = record.name;
    if (typeof record.stack === 'string' && record.stack) err.stack = record.stack;
    if (record.code !== undefined) (err as Error & { code?: unknown }).code = record.code;
    return err;
  }
  return new Error(raw !== undefined ? String(raw) : fallbackLabel);
}

/**
 * 统一测试级收尾取证：普通断言失败（即使场景本身未显式调用 recorder）也会自动产生
 * actions.ndjson / errors.ndjson / perf.ndjson / manifest.json / report.md 与失败截图。
 */
export async function captureTestEvidence(task: TestTaskSnapshot): Promise<void> {
  const profile = process.env.CS_HARNESS_E2E_PROFILE;
  if (!profile) return;
  let harness: Harness | undefined;
  try {
    harness = await Harness.attach(profile);
  } catch {
    return;
  }
  try {
    const label = actionLabel(task);
    const run = await beginRun(harness.paths, harness.instance, label).catch(() => undefined);
    if (!run) return;
    if (!task.failed) {
      await recordAction(run, label, async () => ({
        ok: true,
        file: task.file,
        attempt: task.attempt ?? 1,
      })).catch(() => undefined);
      await finishRun(run, true).catch(() => undefined);
      return;
    }
    const failureError = toError(task.error, `Test failed: ${label}`);
    await recordAction(run, label, async () => {
      throw failureError;
    }).catch(() => undefined);
    await harness.withPage(async (page: Page) => {
      await recordFailureArtifact(run, page, `fail-${task.name}`, { action: label }).catch(() => undefined);
    }).catch(() => undefined);
    await finishRun(run, false).catch(() => undefined);
  } finally {
    if (task.failed) {
      await harness.closeConnection().catch(() => undefined);
    }
  }
}
