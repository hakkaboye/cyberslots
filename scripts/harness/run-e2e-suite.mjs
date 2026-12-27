#!/usr/bin/env node
/**
 * run-e2e-suite.mjs — 跨平台 Dev Harness E2E suite 执行器（desktop / mobile）。
 * 职责：
 *   1. 按独立能力档与独立 runsDir 启动对应 Vitest 配置（mobile 跳过桌面 globalSetup，先预检系统浏览器）；
 *   2. 支持读取 CS_E2E_PLAN_FILE（mode=selected|full|no-op）；
 *   3. 退出前（无论成败）冻结最小必要日志与 bootstrap.log、重跑 analyze、导出脱敏 bundle 并过 evidence-guard。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { systemBrowserSpecs } from './cdp.mjs';
import { freezeHarnessEvidenceFromDevHome } from './evidence-freeze.mjs';
import { scanEvidenceBundle } from './evidence-guard.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const VITEST_BIN = join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');

function parseSuite() {
  const idx = process.argv.indexOf('--suite');
  const suite = idx >= 0 ? process.argv[idx + 1] : undefined;
  if (suite !== 'desktop' && suite !== 'mobile') {
    throw new Error(`Invalid --suite value: ${String(suite)} (expected desktop | mobile)`);
  }
  return suite;
}

function loadPlan() {
  const file = process.env.CS_E2E_PLAN_FILE?.trim();
  if (!file || !existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, 'utf8'));
}

function runVitestConfig(configFile, testFiles, reportFile, runsDir) {
  const args = [
    VITEST_BIN,
    'run',
    '--config',
    configFile,
    '--reporter=default',
    '--reporter=json',
    `--outputFile.json=${reportFile}`,
    ...testFiles,
  ];
  console.log(`[e2e-suite] running ${configFile} (${testFiles.length || 'all'} targets) -> ${reportFile}`);
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, CS_HARNESS_RUNS_DIR: runsDir },
    stdio: 'inherit',
    windowsHide: true,
  });
  return result.status ?? 1;
}

async function main() {
  const suite = parseSuite();
  const runsDir = process.env.CS_HARNESS_RUNS_DIR?.trim()
    ? resolve(process.env.CS_HARNESS_RUNS_DIR.trim())
    : join(ROOT, '.dev', 'test-runs', `suite-${suite}-${process.pid}-${Date.now().toString(36)}`);
  mkdirSync(runsDir, { recursive: true });
  const plan = loadPlan();
  if (plan) {
    writeFileSync(join(runsDir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
  }

  let exitCode = 0;
  try {
    if (suite === 'desktop') {
      const desktopTests = plan ? (plan.desktopTests ?? []) : [];
      const isolatedTests = plan ? (plan.isolatedTests ?? []) : [];
      if (plan?.mode === 'no-op') {
        console.log(`[e2e-suite] desktop no-op (reason=${plan.fallbackReason})`);
      } else {
        if (!plan || desktopTests.length > 0) {
          const code = runVitestConfig('vitest.e2e.desktop.config.ts', desktopTests, join(runsDir, 'vitest-results-desktop.json'), runsDir);
          if (code !== 0) exitCode = code;
        }
        // 软顺序：即使 shared desktop 失败，isolated 也照常执行以一次暴露全部问题。
        if (!plan || isolatedTests.length > 0) {
          const code = runVitestConfig('vitest.e2e.isolated.config.ts', isolatedTests, join(runsDir, 'vitest-results-isolated.json'), runsDir);
          if (code !== 0 && exitCode === 0) exitCode = code;
        }
      }
    } else {
      const mobileTests = plan ? (plan.mobileTests ?? []) : [];
      if (plan?.mode === 'no-op' || (plan && mobileTests.length === 0)) {
        console.log(`[e2e-suite] mobile no-op (mode=${plan?.mode}, reason=${plan?.fallbackReason ?? 'not-selected'})`);
      } else {
        const specs = await systemBrowserSpecs();
        if (!Array.isArray(specs) || specs.length === 0) {
          throw new Error('No installed Chrome/Edge/Chromium browser found on host (fail-closed for mobile simulation E2E)');
        }
        console.log(`[e2e-suite] mobile browser preflight OK: ${specs.map((s) => `${s.label}:${s.exe}`).join(', ')}`);
        exitCode = runVitestConfig('vitest.e2e.mobile.config.ts', mobileTests, join(runsDir, 'vitest-results-mobile.json'), runsDir);
      }
    }
  } finally {
    const bundleDir = join(runsDir, 'upload');
    const devHome = process.env.CS_DEV_HOME?.trim() || undefined;
    const frozen = await freezeHarnessEvidenceFromDevHome({ devHome, runsDir, exportBundleDir: bundleDir });
    console.log(`[e2e-suite] evidence frozen (${suite}): ${JSON.stringify(frozen)}`);
    const guard = await scanEvidenceBundle(bundleDir);
    if (!guard.ok) {
      if (exitCode !== 0 && frozen.bundleFiles === 0 && guard.violations.length === 1 && guard.violations[0].rule === 'bundle-empty') {
        console.log(`[e2e-suite] skipping empty bundle scan after earlier failure (exitCode=${exitCode})`);
      } else {
        console.error(`[e2e-suite] evidence-guard FAIL (${guard.violations.length} violations):`);
        for (const v of guard.violations) console.error(`  ✗ ${v.file} [${v.rule}] ${v.detail}`);
        if (exitCode === 0) exitCode = 1;
      }
    } else {
      console.log(`[e2e-suite] evidence-guard OK (${guard.filesScanned} files scanned)`);
    }
  }

  if (exitCode !== 0) process.exit(exitCode);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(`[e2e-suite] ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
