import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { HARNESS_NON_INVOKE_SAFE_METHODS } from '../../test/e2e/sdk/harness';
import { NON_INVOKE_SAFE_METHODS } from './cdp.mjs';
import { checkE2eSelectors } from './e2e-selectors-guard.mjs';

const ROOT = resolve(import.meta.dirname, '../..');

describe('Harness SDK 与 E2E 基线契约 parity', () => {
  it('Harness.api 排除表与 cdp.mjs 运行时拒绝表逐项一致', () => {
    expect([...HARNESS_NON_INVOKE_SAFE_METHODS].sort()).toEqual([...NON_INVOKE_SAFE_METHODS].sort());
  });

  it('modules.manifest.json 完整冻结 test/e2e/scenarios 下全部场景且无悬空/重复', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'test/e2e/modules.manifest.json'), 'utf8')) as {
      scenarios: Array<{ id: string; file: string; capability: string }>;
    };
    const diskFiles = readdirSync(join(ROOT, 'test/e2e/scenarios'))
      .filter((name) => name.endsWith('.scenario.ts'))
      .map((name) => `test/e2e/scenarios/${name}`)
      .sort();
    const manifestFiles = manifest.scenarios.map((entry) => entry.file).sort();
    expect(manifestFiles).toEqual(diskFiles);
    expect(new Set(manifest.scenarios.map((entry) => entry.id)).size).toBe(manifest.scenarios.length);
    for (const entry of manifest.scenarios as Array<{ id: string; status?: string; criticality?: string; pauseReason?: string }>) {
      if (entry.status === 'paused') {
        expect(entry.criticality, `${entry.id} is core and cannot be paused`).not.toBe('core');
        expect(entry.pauseReason?.trim(), `${entry.id} must declare pauseReason`).toBeTruthy();
      }
    }
  });

  it('场景文件之间禁止互相 import', () => {
    const dir = join(ROOT, 'test/e2e/scenarios');
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.scenario.ts'))) {
      const source = readFileSync(join(dir, file), 'utf8');
      expect(source, `${file} must not import another *.scenario`).not.toMatch(/from\s+['"][^'"]*\.scenario(?:\.ts)?['"]/);
    }
  });

  it('SELECTORS 声明的 data-testid 在产品源码中全部真实存在', () => {
    const result = checkE2eSelectors();
    expect(result.ok, JSON.stringify(result.violations)).toBe(true);
    expect(result.declaredCount).toBeGreaterThan(0);
  });
});
