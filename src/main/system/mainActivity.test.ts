import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { maskSensitiveInlineText } from '@shared/sensitiveText';
import {
  getLatestDiagnosisSummary,
  hasMainActivity,
  LATEST_DIAGNOSIS_TTL_MS,
  noteMainActivity,
  recordLatestDiagnosisSummary,
  resetLatestDiagnosisSummaryForTest,
  resetMainActivity,
  STALL_ATTRIBUTION_LAG_MS,
  takeActivitySummary,
} from './mainActivity';

describe('mainActivity (pure Node leaf)', () => {
  beforeEach(() => {
    delete process.env.CS_PERF_LOG;
    resetMainActivity();
    resetLatestDiagnosisSummaryForTest();
  });

  afterEach(() => {
    delete process.env.CS_PERF_LOG;
    resetMainActivity();
    resetLatestDiagnosisSummaryForTest();
  });

  it('has zero electron and logger dependencies in source', () => {
    const src = readFileSync(join(__dirname, 'mainActivity.ts'), 'utf8');
    expect(src).not.toMatch(/from\s+['"]electron['"]/);
    expect(src).not.toMatch(/from\s+['"][^'"]*logger['"]/);
    expect(STALL_ATTRIBUTION_LAG_MS).toBe(500);
  });

  it('tracks bounded activity summaries, sorts top 5, folds overflow into other, and resets after take', () => {
    expect(hasMainActivity()).toBe(false);
    expect(takeActivitySummary()).toBeUndefined();

    noteMainActivity('', 10);
    expect(hasMainActivity()).toBe(false);

    for (let i = 0; i < 4; i += 1) noteMainActivity('rpc:session.list', 100 + i);
    for (let i = 0; i < 2; i += 1) noteMainActivity('store:snapshot', 200 + i);
    noteMainActivity('git', 300);

    expect(hasMainActivity()).toBe(true);
    expect(takeActivitySummary()).toEqual({
      total: 7,
      last: 'git',
      lastAt: 300,
      top: [
        { kind: 'rpc:session.list', count: 4 },
        { kind: 'store:snapshot', count: 2 },
        { kind: 'git', count: 1 },
      ],
    });
    expect(hasMainActivity()).toBe(false);
    expect(takeActivitySummary()).toBeUndefined();

    for (let i = 0; i < 40; i += 1) noteMainActivity(`ipc:k-${i}`, 1000 + i);
    const summary = takeActivitySummary();
    expect(summary?.total).toBe(40);
    expect(summary?.other).toBe(8);
    expect(summary?.last).toBe('ipc:k-39');
    expect(summary?.top).toHaveLength(5);
  });

  it('truncates long labels with UTF-16 surrogate-pair safety and honors CS_PERF_LOG=off', () => {
    const longLabel = `${'a'.repeat(63)}😀tail`;
    noteMainActivity(longLabel, 500);
    const taken = takeActivitySummary();
    expect(taken?.last.length).toBeLessThanOrEqual(64);
    expect(taken?.last).toBe('a'.repeat(63));

    process.env.CS_PERF_LOG = 'off';
    noteMainActivity('git', 600);
    expect(hasMainActivity()).toBe(false);
    expect(takeActivitySummary()).toBeUndefined();
  });

  it('keeps rpc/store/git activity labels free from sensitiveText false redaction', () => {
    for (const label of ['rpc:session.list', 'rpc:auth.verify', 'store:snapshot', 'git']) {
      expect(maskSensitiveInlineText(label)).toBe(label);
    }
  });

  it('stores read-only latest diagnosis summary defensively and resets cleanly', () => {
    expect(getLatestDiagnosisSummary()).toBeUndefined();

    recordLatestDiagnosisSummary({ childCount: Number.NaN, childMemMb: 100, at: 1000 });
    expect(getLatestDiagnosisSummary()).toBeUndefined();

    recordLatestDiagnosisSummary({ childCount: 3.9, childMemMb: 512.36, at: 12_345 });
    const first = getLatestDiagnosisSummary(12_345 + 1_000);
    expect(first).toEqual({ childCount: 3, childMemMb: 512.4, at: 12_345 });

    // Mutating returned snapshot must not corrupt stored summary
    first!.childCount = 999;
    expect(getLatestDiagnosisSummary(12_345 + LATEST_DIAGNOSIS_TTL_MS)).toEqual({
      childCount: 3,
      childMemMb: 512.4,
      at: 12_345,
    });

    // Expired or clock-skewed lookup returns undefined
    expect(getLatestDiagnosisSummary(12_345 + LATEST_DIAGNOSIS_TTL_MS + 1)).toBeUndefined();
    expect(getLatestDiagnosisSummary(12_344)).toBeUndefined();

    resetLatestDiagnosisSummaryForTest();
    expect(getLatestDiagnosisSummary(12_345)).toBeUndefined();
  });
});
