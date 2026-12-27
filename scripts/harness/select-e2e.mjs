#!/usr/bin/env node
/**
 * select-e2e.mjs — fail-closed PR E2E 选测计划生成器。
 * 使用 `git diff --name-status`（显式包含 A/M/R/D，绝不剔除删除文件）。
 * 共享核、高风险入口、E2E SDK/配置、CI、删除文件及未映射生产文件一律升级 `full`；
 * 仅纯文档改动才允许 `no-op`。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const DEFAULT_MANIFEST = join(ROOT, 'test', 'e2e', 'modules.manifest.json');

const FULL_ESCALATION_PATTERNS = [
  /^src\/shared\//,
  /^src\/main\/ipc\//,
  /^src\/main\/remote\//,
  /^src\/main\/index\.ts$/,
  /^src\/main\/quitFlow\.ts$/,
  /^src\/preload\//,
  /^src\/renderer\/src\/main\.tsx$/,
  /^src\/renderer\/src\/App\.tsx$/,
  /^src\/renderer\/src\/store\/chatStore\.ts$/,
  /^src\/renderer\/src\/styles\//,
  /^src\/renderer\/src\/index\.css$/,
  /^test\/e2e\/sdk\//,
  /^test\/e2e\/globalSetup.*\.ts$/,
  /^test\/e2e\/setup\.evidence\.ts$/,
  /^test\/e2e\/modules\.manifest\.json$/,
  /^scripts\/harness\//,
  /^scripts\/run-gates\.mjs$/,
  /^scripts\/seam-packs\.json$/,
  /^vitest(?:\.e2e(?:\.[a-z]+)?)?\.config\.ts$/,
  /^electron\.vite\.config\.ts$/,
  /^package(?:-lock)?\.json$/,
  /^\.github\/workflows\//,
];

const DOC_ONLY_PATTERNS = [
  /^docs\/.*\.md$/i,
  /^README[^/]*$/i,
  /^CHANGELOG[^/]*$/i,
  /^LICENSE$/i,
  /^AGENTS\.md$/,
  /^CLAUDE\.md$/,
  /^assets\/.*\.(?:png|jpe?g|svg|webp|ico|gif)$/i,
  /^\.agents\/notes\/.*\.md$/i,
  /^\.agents\/skills\/[^/]+\/SKILL\.md$/,
];

function normalizePosix(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

export function globToRegExp(glob) {
  const escaped = normalizePosix(glob)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '__CS_DOUBLE_STAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/__CS_DOUBLE_STAR__/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function isDocOnly(path) {
  return DOC_ONLY_PATTERNS.some((re) => re.test(path));
}

function isFullEscalation(path) {
  return FULL_ESCALATION_PATTERNS.some((re) => re.test(path));
}

function validateManifest(manifest) {
  if (!Array.isArray(manifest?.scenarios) || manifest.scenarios.length === 0) {
    throw new Error('Invalid E2E manifest: scenarios must be a non-empty array');
  }
  for (const s of manifest.scenarios) {
    if (s.status === 'paused') {
      if (s.criticality === 'core') {
        throw new Error(`Core E2E scenario "${s.id}" cannot be paused`);
      }
      if (typeof s.pauseReason !== 'string' || !s.pauseReason.trim()) {
        throw new Error(`Paused E2E scenario "${s.id}" must declare a non-empty pauseReason`);
      }
    }
  }
}

export function loadE2eManifest(manifestPath = DEFAULT_MANIFEST) {
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
  validateManifest(raw);
  return raw;
}

/**
 * 解析 `git diff --name-status` 输出，保留 A/M/R/D（重命名同时返回旧/新路径）。
 */
export function parseNameStatus(stdout) {
  const entries = [];
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split('\t');
    const status = (cols[0] ?? '').trim();
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = normalizePosix(cols[1]);
      const newPath = normalizePosix(cols[2]);
      if (oldPath) entries.push({ status: status[0], path: oldPath, renamedTo: newPath || undefined });
      if (newPath) entries.push({ status: status[0], path: newPath, renamedFrom: oldPath || undefined });
    } else if (cols[1]) {
      entries.push({ status: status[0] || 'M', path: normalizePosix(cols[1]) });
    }
  }
  return entries;
}

/**
 * 计算 fail-closed E2E 执行计划。
 */
export function selectE2ePlan({
  manifest,
  changes = [],
  event = 'pull_request',
  baseSha = '',
  headSha = '',
  platform = process.platform,
  forceFull = false,
}) {
  validateManifest(manifest);
  const osAll = manifest.scenarios.filter((s) => !Array.isArray(s.os) || s.os.includes(platform));
  const pausedTests = osAll.filter((s) => s.status === 'paused').map((s) => s.file);
  const osEligible = osAll.filter((s) => s.status !== 'paused');
  const partition = (list) => ({
    selectedTests: list.map((s) => s.file),
    desktopTests: list.filter((s) => s.capability === 'desktop-shared').map((s) => s.file),
    isolatedTests: list.filter((s) => s.capability === 'desktop-isolated').map((s) => s.file),
    mobileTests: list.filter((s) => s.capability === 'remote-mobile').map((s) => s.file),
    pausedTests,
  });
  const basePlan = {
    version: 1,
    headSha,
    baseSha,
    event,
    platform,
    changedFiles: [...new Set(changes.map((c) => `${c.status}:${c.path}`))].sort(),
  };

  if (forceFull || event !== 'pull_request') {
    return {
      ...basePlan,
      mode: 'full',
      fallbackReason: forceFull ? 'force-full' : `event:${event}`,
      ...partition(osEligible),
    };
  }
  if (changes.length === 0) {
    return {
      ...basePlan,
      mode: 'full',
      fallbackReason: 'empty-diff-fail-closed',
      ...partition(osEligible),
    };
  }
  const nonDocChanges = changes.filter((c) => !isDocOnly(c.path));
  if (nonDocChanges.length === 0) {
    return {
      ...basePlan,
      mode: 'no-op',
      fallbackReason: 'docs-only',
      ...partition([]),
    };
  }

  for (const change of nonDocChanges) {
    if (change.status === 'D') {
      return { ...basePlan, mode: 'full', fallbackReason: `deleted-file:${change.path}`, ...partition(osEligible) };
    }
    if (isFullEscalation(change.path)) {
      return { ...basePlan, mode: 'full', fallbackReason: `core-path:${change.path}`, ...partition(osEligible) };
    }
  }

  const matchedIds = new Set();
  const pausedMatched = new Set();
  for (const change of nonDocChanges) {
    const matchedAll = osAll.filter((scenario) => {
      if (scenario.file === change.path) return true;
      return (scenario.patterns ?? []).some((pattern) => globToRegExp(pattern).test(change.path));
    });
    if (matchedAll.length === 0) {
      return { ...basePlan, mode: 'full', fallbackReason: `unmapped-file:${change.path}`, ...partition(osEligible) };
    }
    for (const scenario of matchedAll) {
      if (scenario.status === 'paused') pausedMatched.add(scenario.file);
      else matchedIds.add(scenario.id);
    }
  }

  if (matchedIds.size === 0 && pausedMatched.size > 0) {
    return {
      ...basePlan,
      mode: 'no-op',
      fallbackReason: 'paused-only',
      ...partition([]),
      pausedTests: [...pausedMatched].sort(),
    };
  }

  for (const scenario of osEligible) {
    if (scenario.criticality === 'core') matchedIds.add(scenario.id);
  }
  const selected = osEligible.filter((scenario) => matchedIds.has(scenario.id));
  return {
    ...basePlan,
    mode: 'selected',
    fallbackReason: null,
    ...partition(selected),
  };
}

function runGit(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function collectDiffChanges(baseRef, headRef) {
  if (baseRef) {
    const out = runGit(['diff', '--name-status', '-M', `${baseRef}...${headRef || 'HEAD'}`]);
    return parseNameStatus(out);
  }
  const out = runGit(['diff', '--name-status', '-M', 'HEAD']);
  return parseNameStatus(out);
}

function selftest() {
  const manifest = loadE2eManifest();
  const cases = [
    ['App.tsx 升级 full', [{ status: 'M', path: 'src/renderer/src/App.tsx' }], 'full'],
    ['chatStore.ts 升级 full', [{ status: 'M', path: 'src/renderer/src/store/chatStore.ts' }], 'full'],
    ['src/shared/types.ts 升级 full', [{ status: 'M', path: 'src/shared/types.ts' }], 'full'],
    ['E2E SDK 升级 full', [{ status: 'M', path: 'test/e2e/sdk/harness.ts' }], 'full'],
    ['CI 工作流升级 full', [{ status: 'M', path: '.github/workflows/e2e.yml' }], 'full'],
    ['删除源码升级 full', [{ status: 'D', path: 'src/renderer/src/components/composer/OldButton.tsx' }], 'full'],
    ['未映射生产文件升级 full', [{ status: 'A', path: 'src/main/brandNewSubsystem/index.ts' }], 'full'],
    ['纯文档允许 no-op', [{ status: 'M', path: 'docs/features/foo.md' }], 'no-op'],
    ['composer 叶子改动走 selected', [{ status: 'M', path: 'src/renderer/src/components/composer/PromptPickerPopover.tsx' }], 'selected'],
  ];
  for (const [label, changes, expectedMode] of cases) {
    const plan = selectE2ePlan({ manifest, changes, event: 'pull_request', platform: 'win32' });
    if (plan.mode !== expectedMode) {
      throw new Error(`${label}: expected mode=${expectedMode}, got ${plan.mode} (reason=${plan.fallbackReason})`);
    }
    if (expectedMode === 'selected') {
      if (!plan.selectedTests.includes('test/e2e/scenarios/prompts.scenario.ts')) {
        throw new Error(`${label}: composer prompt scenario missing`);
      }
      if (!plan.selectedTests.includes('test/e2e/scenarios/session.scenario.ts')) {
        throw new Error(`${label}: core scenario missing from selected plan`);
      }
      if (plan.mobileTests.length !== 0) {
        throw new Error(`${label}: unrelated mobile test should not be selected`);
      }
    }
  }
  const activeCount = manifest.scenarios.filter((s) => s.status !== 'paused' && (!Array.isArray(s.os) || s.os.includes('win32'))).length;
  const pushPlan = selectE2ePlan({ manifest, changes: [{ status: 'M', path: 'docs/a.md' }], event: 'push', platform: 'win32' });
  if (pushPlan.mode !== 'full' || pushPlan.selectedTests.length !== activeCount) {
    throw new Error(`push event must always run full active suite: ${JSON.stringify(pushPlan)}`);
  }
  const unknownEvent = selectE2ePlan({ manifest, changes: [{ status: 'M', path: 'docs/a.md' }], event: 'merge_group', platform: 'win32' });
  if (unknownEvent.mode !== 'full') {
    throw new Error(`unknown event must fail-closed to full: ${JSON.stringify(unknownEvent)}`);
  }
  const emptyPr = selectE2ePlan({ manifest, changes: [], event: 'pull_request', platform: 'win32' });
  if (emptyPr.mode !== 'full') {
    throw new Error(`empty PR diff must fail-closed to full: ${JSON.stringify(emptyPr)}`);
  }
  const pausedManifest = {
    scenarios: manifest.scenarios.map((s) => (s.id === 'composer.prompts' ? { ...s, status: 'paused', pauseReason: 'revamp' } : s)),
  };
  const pausedOnly = selectE2ePlan({
    manifest: pausedManifest,
    changes: [{ status: 'M', path: 'src/main/prompts/store.ts' }],
    event: 'pull_request',
    platform: 'win32',
  });
  if (pausedOnly.mode !== 'no-op' || pausedOnly.fallbackReason !== 'paused-only') {
    throw new Error(`paused-only change must not escalate to full: ${JSON.stringify(pausedOnly)}`);
  }
  const pausedCoreManifest = {
    scenarios: manifest.scenarios.map((s) => (s.id === 'isolation.session' ? { ...s, status: 'paused', pauseReason: 'bad' } : s)),
  };
  let pausedCoreRejected = false;
  try {
    selectE2ePlan({ manifest: pausedCoreManifest, changes: [], event: 'push', platform: 'win32' });
  } catch {
    pausedCoreRejected = true;
  }
  if (!pausedCoreRejected) throw new Error('pausing a core scenario must throw');
  const renamed = parseNameStatus('R100\tsrc/old.ts\tsrc/new.ts\n');
  if (renamed.length !== 2) throw new Error(`rename parsing failed: ${JSON.stringify(renamed)}`);
  console.log(`select-e2e --selftest: OK（${cases.length} 组选测反例 + push/未知事件/空 diff fail-closed + paused 不反转 + core 禁暂挂 + rename 双路径）`);
}

function main() {
  if (process.argv.includes('--selftest')) {
    selftest();
    return;
  }
  const arg = (name) => {
    const idx = process.argv.indexOf(name);
    return idx >= 0 ? process.argv[idx + 1] : undefined;
  };
  const event = arg('--event') ?? process.env.GITHUB_EVENT_NAME ?? 'pull_request';
  const baseRef = arg('--base');
  const headRef = arg('--head') ?? 'HEAD';
  const outPath = arg('--out');
  const forceFull = process.argv.includes('--full');
  const manifest = loadE2eManifest();
  let headSha = '';
  try {
    headSha = runGit(['rev-parse', headRef]).trim();
  } catch {
    headSha = '';
  }
  let baseSha = '';
  if (baseRef) {
    try {
      baseSha = runGit(['rev-parse', baseRef]).trim();
    } catch {
      baseSha = baseRef;
    }
  }
  let changes = [];
  if (!forceFull && event === 'pull_request') {
    changes = collectDiffChanges(baseRef, headRef);
  }
  const plan = selectE2ePlan({ manifest, changes, event, baseSha, headSha, forceFull });
  const json = `${JSON.stringify(plan, null, 2)}\n`;
  if (outPath) {
    const absOut = resolve(outPath);
    mkdirSync(dirname(absOut), { recursive: true });
    writeFileSync(absOut, json, 'utf8');
  }
  process.stdout.write(json);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
