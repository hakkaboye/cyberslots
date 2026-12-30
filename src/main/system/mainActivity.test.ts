import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { maskSensitiveInlineText } from '@shared/sensitiveText';
import {
  beginMainInFlight,
  getLatestDiagnosisSummary,
  hasMainActivity,
  LATEST_DIAGNOSIS_TTL_MS,
  noteMainActivity,
  recordLatestDiagnosisSummary,
  recordMainSyncSpan,
  resetLatestDiagnosisSummaryForTest,
  resetMainActivity,
  resetMainInFlightForTest,
  snapshotMainInFlight,
  STALL_ATTRIBUTION_LAG_MS,
  SYNC_SPAN_WARN_MS,
  takeActivitySummary,
  takeMainSyncSpans,
} from './mainActivity';

describe('mainActivity (pure Node leaf)', () => {
  beforeEach(() => {
    delete process.env.CS_PERF_LOG;
    resetMainActivity();
    resetMainInFlightForTest();
    resetLatestDiagnosisSummaryForTest();
  });

  afterEach(() => {
    delete process.env.CS_PERF_LOG;
    resetMainActivity();
    resetMainInFlightForTest();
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

  it('tracks bounded in-flight operations and top-5 slow sync spans (>= 50ms)', () => {
    const endA = beginMainInFlight('ipc:session:changes-list', 1000);
    const endB1 = beginMainInFlight('git', 1200);
    const endB2 = beginMainInFlight('git', 1400);

    expect(snapshotMainInFlight(2000)).toEqual([
      { kind: 'ipc:session:changes-list', count: 1, oldestMs: 1000 },
      { kind: 'git', count: 2, oldestMs: 800 },
    ]);

    // Idempotent release
    endB1();
    endB1();
    expect(snapshotMainInFlight(2000)).toEqual([
      { kind: 'ipc:session:changes-list', count: 1, oldestMs: 1000 },
      { kind: 'git', count: 1, oldestMs: 600 },
    ]);
    endA();
    endB2();
    expect(snapshotMainInFlight(2000)).toEqual([]);

    // Slow sync spans: ignores < 50ms, keeps top 5 descending, clears on take
    recordMainSyncSpan('too-fast', SYNC_SPAN_WARN_MS - 1, 100);
    for (let i = 1; i <= 7; i += 1) {
      recordMainSyncSpan(`span-${i}`, i * 100, 1000 + i);
    }
    expect(takeMainSyncSpans()).toEqual([
      { kind: 'span-7', ms: 700, at: 1007 },
      { kind: 'span-6', ms: 600, at: 1006 },
      { kind: 'span-5', ms: 500, at: 1005 },
      { kind: 'span-4', ms: 400, at: 1004 },
      { kind: 'span-3', ms: 300, at: 1003 },
    ]);
    expect(takeMainSyncSpans()).toEqual([]);

    // Stale release handle resolved after reset must not pop a newer entry
    const staleEnd = beginMainInFlight('git', 1000);
    resetMainInFlightForTest();
    const freshEnd = beginMainInFlight('git', 2000);
    staleEnd();
    expect(snapshotMainInFlight(2500)).toEqual([{ kind: 'git', count: 1, oldestMs: 500 }]);
    freshEnd();
    expect(snapshotMainInFlight(2500)).toEqual([]);
  });
});
