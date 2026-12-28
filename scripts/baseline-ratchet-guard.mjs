#!/usr/bin/env node
/** 基线/白名单注册、结构与防膨胀判据自检（真实回归拦截由 commit-msg / land 执行）。 */
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  auditBaselineRegistry,
  checkFixtureBaseAncestry,
  collectCommitBaselineRegressions,
  collectStagedBaselineRegressions,
  detectBaselineRegression,
  REGISTERED_BASELINE_SCHEMAS,
  validateBaselineDocument,
} from './lib/baselineDiff.mjs';
import { validateExemptions } from './perf-hygiene-guard.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function parseArgs(argv) {
  let root = ROOT;
  let json = false;
  let selftest = false;
  let ciDiff = false;
  let base = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      if (!argv[++i]) throw new Error('--root 缺少目录参数');
      root = resolve(argv[i]);
    } else if (arg.startsWith('--root=')) root = resolve(arg.slice(7));
    else if (arg === '--base') {
      if (!argv[++i]) throw new Error('--base 缺少 SHA/ref 参数');
      base = String(argv[i]).trim();
    } else if (arg.startsWith('--base=')) base = arg.slice(7).trim();
    else if (arg === '--ci-diff') ciDiff = true;
    else if (arg === '--json') json = true;
    else if (arg === '--selftest') selftest = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('用法：node scripts/baseline-ratchet-guard.mjs [--root <dir>] [--ci-diff] [--base <ref>] [--json] [--selftest]');
      return null;
    } else if (arg !== '--') throw new Error(`未知参数：${arg}`);
  }
  return { root, json, selftest, ciDiff, base };
}

function runGitChecked(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: String(res.stdout ?? '').trim(),
    stderr: String(res.stderr ?? res.error?.message ?? '').trim(),
    status: res.status ?? -1,
  };
}

/** 仅在 GitHub Actions（GITHUB_ACTIONS === 'true'）或显式传 --base 时执行 CI 基线防膨胀逐提交 diff 校验（fail-closed）。 */
export function runCiBaselineDiff(root, opts = {}) {
  const env = opts.env ?? process.env;
  const explicitBase = String(opts.base ?? '').trim();
  const inGitHubActions = env.GITHUB_ACTIONS === 'true';
  if (!inGitHubActions && !explicitBase) {
    return { skipped: true, reason: '非 GitHub Actions 环境（跳过 --ci-diff；本地不因假 CI=true 误拦）', problems: [], commitsChecked: 0 };
  }

  const problems = [];
  const shallow = runGitChecked(root, ['rev-parse', '--is-shallow-repository']);
  if (!shallow.ok) {
    return { skipped: false, problems: [`无法判定仓库浅克隆状态（fail-closed）：${shallow.stderr || shallow.status}`], commitsChecked: 0 };
  }
  if (shallow.stdout === 'true') {
    return { skipped: false, problems: ['检测到浅克隆仓库（shallow repo），无法执行权威基线祖先 diff（fail-closed，需 fetch-depth: 0）'], commitsChecked: 0 };
  }

  const prBase = String(env.PR_BASE_SHA ?? '').trim();
  const pushBefore = String(env.PUSH_BEFORE_SHA ?? '').trim();
  const validPushBefore = pushBefore && !/^0+$/u.test(pushBefore) ? pushBefore : '';
  const baseCandidate = explicitBase || prBase || validPushBefore || 'origin/main';

  const resolvedBase = runGitChecked(root, ['rev-parse', '--verify', `${baseCandidate}^{commit}`]);
  if (!resolvedBase.ok || !/^[0-9a-f]{40}$/u.test(resolvedBase.stdout)) {
    return {
      skipped: false,
      base: baseCandidate,
      problems: [`无法解析 CI diff 基线提交「${baseCandidate}」（fail-closed）：${resolvedBase.stderr || 'missing commit'}`],
      commitsChecked: 0,
    };
  }
  const baseSha = resolvedBase.stdout;

  // 校验证明无已过期/畸形临时性能豁免（复用 perf-hygiene-guard 权威 validateExemptions）。
  const exemptionsFile = join(root, 'scripts/perf-hygiene-exemptions.json');
  if (existsSync(exemptionsFile)) {
    try {
      const parsed = JSON.parse(readFileSync(exemptionsFile, 'utf8'));
      const checked = validateExemptions(parsed.entries, opts.now ?? Date.now());
      for (const p of checked.problems) problems.push(`scripts/perf-hygiene-exemptions.json: ${p}`);
    } catch (err) {
      problems.push(`scripts/perf-hygiene-exemptions.json: JSON 解析失败（fail-closed）：${err.message}`);
    }
  }

  const revList = runGitChecked(root, ['rev-list', '--right-only', '--reverse', `${baseSha}...HEAD`]);
  if (!revList.ok) {
    return {
      skipped: false,
      base: baseSha,
      problems: [...problems, `无法枚举 ${baseSha.slice(0, 8)}...HEAD 提交区间（fail-closed）：${revList.stderr || revList.status}`],
      commitsChecked: 0,
    };
  }
  const commits = revList.stdout ? revList.stdout.split(/\r?\n/u).filter(Boolean) : [];
  for (const sha of commits) {
    const diffTree = runGitChecked(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '--first-parent', sha]);
    if (!diffTree.ok) {
      problems.push(`提交 ${sha.slice(0, 8)} diff-tree 失败（fail-closed）：${diffTree.stderr || diffTree.status}`);
      continue;
    }
    const files = diffTree.stdout ? diffTree.stdout.split(/\r?\n/u).filter(Boolean) : [];
    const regressions = collectCommitBaselineRegressions(root, sha, files);
    for (const r of regressions) problems.push(`${sha.slice(0, 8)} ${r}`);
  }
  return { skipped: false, base: baseSha, commitsChecked: commits.length, problems };
}

function selftest() {
  const failures = [];
  const real = auditBaselineRegistry(ROOT);
  if (real.problems.length) failures.push(`真实仓库基线注册/结构校验失败：${real.problems.join('；')}`);
  const tmp = mkdtempSync(join(tmpdir(), 'cs-baseline-ratchet-'));
  try {
    mkdirSync(join(tmp, 'scripts'), { recursive: true });
    writeFileSync(join(tmp, 'scripts/foo-baseline.json'), '{}\n');
    if (!auditBaselineRegistry(tmp).problems.some((p) => p.includes('foo-baseline.json'))) failures.push('未登记新基线未被检出');
    for (const rel of Object.keys(REGISTERED_BASELINE_SCHEMAS)) {
      const src = join(ROOT, rel);
      const dst = join(tmp, rel);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
    }
    rmSync(join(tmp, 'scripts/deps-baseline.json'));
    if (!auditBaselineRegistry(tmp).problems.some((p) => p.includes('已登记但磁盘不存在'))) failures.push('磁盘缺失的注册项未被检出');

    const tightening = [
      ['scripts/oxlint-baseline.json', { violations: [{ path: 'a.ts', rule: 'r', count: 2 }] }, { violations: [{ path: 'a.ts', rule: 'r', count: 1 }] }],
      ['scripts/deps-baseline.json', { violations: [{ file: 'a' }], cycles: [['a', 'b']] }, { violations: [], cycles: [] }],
      ['scripts/arch-budget-baseline.json', { policy: { maxBranches: 400, maxStatements: 2000, maxBytes: 200000 }, grandfathered: { 'a.ts': { branches: 401, statements: 10, bytes: 20 } } }, { policy: { maxBranches: 400, maxStatements: 2000, maxBytes: 200000 }, grandfathered: {} }],
      ['scripts/engine-lifecycle-bypass-baseline.json', { files: { 'a.ts': { raw: 2 } }, reason: 'fixture' }, { files: {}, reason: 'tighten' }],
      ['scripts/airspace-allowlist.json', { entries: [{ file: 'a', reason: 'old' }] }, { entries: [] }],
      ['scripts/coverage-baseline.json', { partitions: { 'src/main': { percent: 70 } } }, { partitions: { 'src/main': { percent: 72 } } }],
      ['scripts/engine-onboarding-baseline.json', { recordEngineIdFiles: ['a.test.ts'] }, { recordEngineIdFiles: ['a.test.ts', 'b.test.ts'] }],
      ['scripts/rpc-wire-baseline.json', { unresolvedCalls: 1, staleTimeoutKeys: 0, unresolvedCallKeys: ['a'], staleTimeoutKeyNames: [], missingMethods: [], missingEvents: [] }, { unresolvedCalls: 0, staleTimeoutKeys: 0, unresolvedCallKeys: [], staleTimeoutKeyNames: [], missingMethods: [], missingEvents: [] }],
    ];
    for (const [rel, before, after] of tightening) {
      const got = detectBaselineRegression(rel, before, after);
      if (got.length) failures.push(`收紧被误报 ${rel}：${got.join('；')}`);
    }
    const extraTightening = [
      ['scripts/airspace-baseline.json', { entries: [{ signature: 'a', count: 2 }] }, { entries: [{ signature: 'a', count: 1 }] }],
      ['scripts/contract-verify-baseline.json', { unbound: [1], weakLegacy: [2] }, { unbound: [], weakLegacy: [] }],
      ['scripts/coverage-desktop-baseline.json', { base: { 'src/main': 70 }, policy: { maxCoverageByDir: { 'src/main': 70 } } }, { base: { 'src/main': 72 }, policy: { maxCoverageByDir: { 'src/main': 72 } } }],
      ['scripts/engine-capability-scenario-baseline.json', { totalGaps: 2, byEngine: { kimi: 2 } }, { totalGaps: 1, byEngine: { kimi: 1 } }],
      ['scripts/engine-compatibility-baseline.json', { identities: [{ file: 'a', hash: 'x' }] }, { identities: [] }],
      ['scripts/engine-contract-binding-baseline.json', { unbound: ['447'] }, { unbound: [] }],
      ['scripts/engine-fixture-baseline.json', { base: 'a'.repeat(40), reason: 'old' }, { base: 'b'.repeat(40), reason: 'fixture repair' }],
      ['scripts/engine-literals-baseline.json', { counts: { kimi: 2 }, history: [{ total: 2 }] }, { counts: {}, history: [{ total: 0 }] }],
      ['scripts/tracked-artifacts-baseline.json', { violations: [{ path: 'a', rule: 'probe' }] }, { violations: [] }],
      ['scripts/engine-capability-evidence-baseline.json', { unproven: ['a.b', 'c.d'] }, { unproven: ['a.b'] }],
      ['scripts/perf-hygiene-baseline.json', { entries: [{ path: 'a.ts', rule: 'P1', signature: 'x', count: 2 }], maxAllowDirectives: 2 }, { entries: [{ path: 'a.ts', rule: 'P1', signature: 'x', count: 1 }], maxAllowDirectives: 1 }],
      ['scripts/perf-hygiene-exemptions.json', { entries: [{ path: 'a.ts', rule: 'P1', signature: 'x', owner: 'me', reason: 'migration', expiresAt: '2099-01-01' }] }, { entries: [] }],
      ['scripts/perf-envelope-baseline.json', { metrics: { projectorSetCalls: 2 }, history: [] }, { metrics: { projectorSetCalls: 1 }, history: [] }],
      ['scripts/arch-hub-baseline.json', { sessionUiStateMaxFields: 23, chatStoreMaxBytes: 100, history: [] }, { sessionUiStateMaxFields: 22, chatStoreMaxBytes: 90, history: [] }],
      ['scripts/doc-budget-baseline.json', { version: 1, policy: { featureModuleMaxBytes: 204800 }, grandfathered: { 'docs/features/04-features/04-12-engine-layer.md': 608401 } }, { version: 1, policy: { featureModuleMaxBytes: 204800 }, grandfathered: {} }],
    ];
    for (const [rel, before, after] of extraTightening) {
      const got = detectBaselineRegression(rel, before, after);
      if (got.length) failures.push(`额外族收紧被误报 ${rel}：${got.join('；')}`);
    }
    const regressions = [
      ['scripts/oxlint-baseline.json', { violations: [] }, { violations: [{ path: 'a.ts', rule: 'r', count: 1 }] }],
      ['scripts/deps-baseline.json', { violations: [], cycles: [] }, { violations: [{ file: 'a' }], cycles: [] }],
      ['scripts/arch-budget-baseline.json', { policy: { maxBranches: 400 }, grandfathered: {} }, { policy: { maxBranches: 401 }, grandfathered: {} }],
      ['scripts/engine-lifecycle-bypass-baseline.json', { files: { 'a.ts': { raw: 1 } } }, { files: { 'a.ts': { raw: 2 } } }],
      ['scripts/airspace-allowlist.json', { entries: [] }, { entries: [{ file: 'a', reason: 'new' }] }],
      ['scripts/coverage-baseline.json', { partitions: { 'src/main': { percent: 70 } } }, { partitions: { 'src/main': { percent: 69 } } }],
      ['scripts/engine-onboarding-baseline.json', { recordEngineIdFiles: ['a.test.ts'] }, { recordEngineIdFiles: [] }],
      ['scripts/rpc-wire-baseline.json', { unresolvedCalls: 0 }, { unresolvedCalls: 1 }],
      ['scripts/oxlint-baseline.json', { violations: [] }, null],
      ['scripts/engine-capability-evidence-baseline.json', { unproven: ['a.b'] }, { unproven: ['a.b', 'x.y'] }],
      ['scripts/engine-capability-evidence-baseline.json', { unproven: ['a.b'] }, { unproven: 'not-an-array' }],
      ['scripts/engine-capability-evidence-baseline.json', null, { unproven: ['a.b'] }],
      ['scripts/engine-capability-evidence-baseline.json', { unproven: [] }, { unproven: [], contradictions: ['kimi.totalTokens'] }],
      ['scripts/engine-capability-evidence-baseline.json', { unproven: [] }, { unproven: [], contradictions: 'bad' }],
      ['scripts/engine-capability-evidence-baseline.json', { unproven: [] }, { unproven: [], contradictions: {} }],
      ['scripts/perf-hygiene-baseline.json', { entries: [] }, { entries: [{ path: 'a.ts', rule: 'P1', signature: 'x', count: 1 }] }],
      ['scripts/perf-hygiene-baseline.json', { entries: [], maxAllowDirectives: 1 }, { entries: [], maxAllowDirectives: 2 }],
      ['scripts/perf-hygiene-exemptions.json', { entries: [] }, { entries: [{ path: 'a.ts', rule: 'P1', signature: 'x', owner: 'me', reason: 'migration', expiresAt: '2099-01-01' }] }],
      ['scripts/perf-envelope-baseline.json', { metrics: { projectorSetCalls: 1 }, history: [] }, { metrics: { projectorSetCalls: 2 }, history: [] }],
      ['scripts/arch-hub-baseline.json', { sessionUiStateMaxFields: 23, chatStoreMaxBytes: 100, history: [] }, { sessionUiStateMaxFields: 24, chatStoreMaxBytes: 100, history: [] }],
      ['scripts/doc-budget-baseline.json', { version: 1, policy: { featureModuleMaxBytes: 204800 }, grandfathered: { 'docs/features/04-features/04-12-engine-layer.md': 608401 } }, { version: 1, policy: { featureModuleMaxBytes: 204800 }, grandfathered: { 'docs/features/04-features/04-12-engine-layer.md': 608402 } }],
      ['scripts/doc-budget-baseline.json', { version: 1, policy: { featureModuleMaxBytes: 204800 }, grandfathered: {} }, { version: 1, policy: { featureModuleMaxBytes: 204801 }, grandfathered: {} }],
    ];
    for (const [rel, before, after] of regressions) {
      if (!detectBaselineRegression(rel, before, after).length) failures.push(`膨胀/删除未被阻断 ${rel}`);
    }
    if (!detectBaselineRegression('scripts/perf-envelope-baseline.json', { metrics: { a: 1, b: 1 }, history: [] }, { metrics: { a: 1 }, history: [] }).length) {
      failures.push('删除包络指标键未被拦截');
    }
    if (!validateBaselineDocument('scripts/perf-envelope-baseline.json', { metrics: { a: 3 }, history: [{ metric: 'a', reason: 'bad', before: 0, after: 2 }] }).length) {
      failures.push('包络 history 与 metrics 不一致未被拦截');
    }
    if (validateBaselineDocument('scripts/perf-envelope-baseline.json', { metrics: { a: 1 }, history: [{ metric: 'a', reason: 'tighten', before: 0, after: 2 }] }).length) {
      failures.push('包络合法收紧被误报');
    }
    if (!detectBaselineRegression('scripts/perf-hygiene-baseline.json', null, { entries: [], maxAllowDirectives: 1 }).length) {
      failures.push('新建基线携带 maxAllowDirectives 上限未被拦截');
    }
    if (detectBaselineRegression('scripts/engine-capability-evidence-baseline.json', null, { unproven: [] }).length) {
      failures.push('新建零债务 capability-evidence 基线被误报');
    }
    if (!detectBaselineRegression('scripts/perf-hygiene-baseline.json', null, { entries: [{ path: 'a.ts', rule: 'P1', signature: 'x', count: 1, reason: 'legacy debt' }] }).length) {
      failures.push('新建非零 perf-hygiene 基线未被拦截');
    }
    for (const badDoc of [
      { unproven: [], contradictions: ['kimi.totalTokens'] },
      { unproven: [], contradictions: 'bad' },
      { unproven: [], contradictions: {} },
      { unproven: [], contradictions: 1 },
    ]) {
      if (!validateBaselineDocument('scripts/engine-capability-evidence-baseline.json', badDoc).length) {
        failures.push(`畸形/非空 contradictions 未被 validateBaselineDocument 拦截：${JSON.stringify(badDoc)}`);
      }
    }
    // fixture-base 祖先方向校验（隔离宿主 git 配置；覆盖前移、倒退、分叉、缺失对象、非法 SHA、首建与 staged 端到端）
    const gitTmp = mkdtempSync(join(tmpdir(), 'cs-fixture-base-ancestry-'));
    const emptyCfg = join(gitTmp, 'empty.gitconfig');
    const emptyHooks = join(gitTmp, 'empty-hooks');
    mkdirSync(emptyHooks, { recursive: true });
    writeFileSync(emptyCfg, '');
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: emptyCfg,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Selftest',
      GIT_AUTHOR_EMAIL: 'selftest@cyberslots.local',
      GIT_COMMITTER_NAME: 'Selftest',
      GIT_COMMITTER_EMAIL: 'selftest@cyberslots.local',
    };
    const gitRun = (args) =>
      execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${emptyHooks}`, ...args], {
        cwd: gitTmp,
        env: gitEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    try {
      gitRun(['init', '-b', 'main']);
      mkdirSync(join(gitTmp, 'scripts'), { recursive: true });
      writeFileSync(join(gitTmp, 'a.txt'), 'a\n');
      gitRun(['add', '.']);
      gitRun(['commit', '-m', 'A']);
      const shaA = gitRun(['rev-parse', 'HEAD']);
      writeFileSync(join(gitTmp, 'scripts/engine-fixture-baseline.json'), JSON.stringify({ base: shaA, reason: 'init' }, null, 2));
      gitRun(['add', '.']);
      gitRun(['commit', '-m', 'B']);
      const shaB = gitRun(['rev-parse', 'HEAD']);
      gitRun(['checkout', '-b', 'side', shaA]);
      writeFileSync(join(gitTmp, 'c.txt'), 'c\n');
      gitRun(['add', '.']);
      gitRun(['commit', '-m', 'C']);
      const shaC = gitRun(['rev-parse', 'HEAD']);
      gitRun(['checkout', 'main']);

      if (checkFixtureBaseAncestry(gitTmp, { base: shaA }, { base: shaB }).length) {
        failures.push('fixture base 合法前移（A → B）被误报');
      }
      if (checkFixtureBaseAncestry(gitTmp, null, { base: shaA }).length) {
        failures.push('fixture base 首次建立合法 SHA 被误报');
      }
      if (!checkFixtureBaseAncestry(gitTmp, null, { base: 'not-a-sha' }).length) {
        failures.push('fixture base 首次建立非法 SHA 未被阻断');
      }
      if (!checkFixtureBaseAncestry(gitTmp, { base: shaA }, { base: 'not-a-sha' }).length) {
        failures.push('fixture base 改写为非法 SHA 未被阻断');
      }
      if (!checkFixtureBaseAncestry(gitTmp, { base: 'not-a-sha' }, { base: shaA }).length) {
        failures.push('旧 fixture base 非法时未 fail-closed');
      }
      if (!checkFixtureBaseAncestry(gitTmp, { base: shaA }, { base: 'D'.repeat(40) }).length) {
        failures.push('fixture base 改写为大写十六进制 SHA 未被阻断');
      }
      if (!checkFixtureBaseAncestry(gitTmp, { base: shaB }, { base: shaA }).some((p) => p.includes('祖先'))) {
        failures.push('fixture base 倒退（B → A）未被阻断');
      }
      if (!checkFixtureBaseAncestry(gitTmp, { base: shaB }, { base: shaC }).some((p) => p.includes('祖先'))) {
        failures.push('fixture base 分叉（B → C）未被阻断');
      }
      if (!checkFixtureBaseAncestry(gitTmp, { base: shaB }, { base: 'd'.repeat(40) }).length) {
        failures.push('fixture base 指向不存在提交时未 fail-closed');
      }
      // 端到端 staged 检查：先把 HEAD 的 base 前移到 shaB，再手改暂存倒退回 shaA（即使附非空 reason）仍须被拦截
      writeFileSync(join(gitTmp, 'scripts/engine-fixture-baseline.json'), JSON.stringify({ base: shaB, reason: 'advance to B' }, null, 2));
      gitRun(['add', 'scripts/engine-fixture-baseline.json']);
      gitRun(['commit', '-m', 'advance baseline to B']);
      writeFileSync(join(gitTmp, 'scripts/engine-fixture-baseline.json'), JSON.stringify({ base: shaA, reason: 'manual rollback' }, null, 2));
      gitRun(['add', 'scripts/engine-fixture-baseline.json']);
      if (!collectStagedBaselineRegressions(gitTmp, ['scripts/engine-fixture-baseline.json']).some((p) => p.includes('祖先'))) {
        failures.push('collectStagedBaselineRegressions 未拦截带 reason 的手改倒退 fixture base');
      }
      // --ci-diff 行为自检（本地 CI=true 跳过 / 真 GHA 缺失 base fail-closed / 膨胀拦截 / 精确 1:1 搬迁放行 / 过期豁免拦截）
      const localFakeCi = runCiBaselineDiff(gitTmp, { env: { CI: 'true' } });
      if (!localFakeCi.skipped || localFakeCi.problems.length) {
        failures.push('非 GitHub Actions 环境注入 CI=true 时 --ci-diff 未显式 skip');
      }
      const missingBase = runCiBaselineDiff(gitTmp, { env: { GITHUB_ACTIONS: 'true', PR_BASE_SHA: 'deadbeef' } });
      if (missingBase.skipped || !missingBase.problems.length) {
        failures.push('GITHUB_ACTIONS=true 且 base SHA 无效时未 fail-closed');
      }
      // 跨签名 +10/-10 抵消必须阻断；精确同 rule+signature+count 1:1 跨路径搬迁放行
      const hyBefore = { entries: [{ path: 'src/a.ts', rule: 'P1-hot-sync-fs', signature: 'sigA', count: 10, reason: 'legacy' }], maxAllowDirectives: 0, history: [] };
      const hyCrossSwap = { entries: [{ path: 'src/b.ts', rule: 'P1-hot-sync-fs', signature: 'sigB', count: 10, reason: 'swap' }], maxAllowDirectives: 0, history: [] };
      const hyRelocate = { entries: [{ path: 'src/a-moved.ts', rule: 'P1-hot-sync-fs', signature: 'sigA', count: 10, reason: 'moved' }], maxAllowDirectives: 0, history: [] };
      if (!detectBaselineRegression('scripts/perf-hygiene-baseline.json', hyBefore, hyCrossSwap).length) {
        failures.push('perf-hygiene 跨签名 +10/-10 抵消未被阻断');
      }
      if (detectBaselineRegression('scripts/perf-hygiene-baseline.json', hyBefore, hyRelocate).length) {
        failures.push('perf-hygiene 精确 1:1 同 rule+signature+count 跨路径搬迁被误报');
      }
      const envBefore = { metrics: { a: 1, b: 2 }, history: [] };
      const envSwap = { metrics: { a: 2, b: 1 }, history: [] };
      if (!detectBaselineRegression('scripts/perf-envelope-baseline.json', envBefore, envSwap).length) {
        failures.push('perf-envelope 跨指标 +1/-1 抵消未被阻断');
      }
      // 真 commit 区间 --ci-diff 拦截：提交一个 perf-envelope 膨胀 + 一个过期豁免
      gitRun(['reset', '--hard', shaB]);
      writeFileSync(join(gitTmp, 'scripts/perf-envelope-baseline.json'), JSON.stringify({ metrics: { a: 1 }, history: [] }, null, 2));
      writeFileSync(join(gitTmp, 'scripts/perf-hygiene-exemptions.json'), JSON.stringify({ entries: [] }, null, 2));
      gitRun(['add', 'scripts/perf-envelope-baseline.json', 'scripts/perf-hygiene-exemptions.json']);
      gitRun(['commit', '-m', 'seed perf baselines']);
      const shaSeed = gitRun(['rev-parse', 'HEAD']);
      const cleanCi = runCiBaselineDiff(gitTmp, { env: { GITHUB_ACTIONS: 'true', PR_BASE_SHA: shaSeed } });
      if (cleanCi.problems.length) failures.push(`干净 CI 区间被误报：${cleanCi.problems.join('；')}`);
      writeFileSync(join(gitTmp, 'scripts/perf-envelope-baseline.json'), JSON.stringify({ metrics: { a: 2 }, history: [] }, null, 2));
      writeFileSync(join(gitTmp, 'scripts/perf-hygiene-exemptions.json'), JSON.stringify({ entries: [{ path: 'src/a.ts', rule: 'P1-hot-sync-fs', signature: 'x', owner: 'qa', reason: 'tmp', expiresAt: '2020-01-01' }] }, null, 2));
      gitRun(['add', 'scripts/perf-envelope-baseline.json', 'scripts/perf-hygiene-exemptions.json']);
      gitRun(['commit', '-m', 'bad baseline bump']);
      const badCi = runCiBaselineDiff(gitTmp, { env: { GITHUB_ACTIONS: 'true', PR_BASE_SHA: shaSeed }, now: Date.parse('2026-12-28') });
      if (!badCi.problems.some((p) => p.includes('perf-envelope-baseline.json'))) failures.push('--ci-diff 未拦截区间内 perf-envelope 膨胀');
      if (!badCi.problems.some((p) => p.includes('已过期'))) failures.push('--ci-diff 未拦截过期 perf-hygiene 临时豁免');
    } finally {
      rmSync(gitTmp, { recursive: true, force: true });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (failures.length) {
    for (const f of failures) console.error(`[baseline-ratchet selftest] FAIL: ${f}`);
    return 1;
  }
  console.log(`[baseline-ratchet] selftest OK（真仓 ${real.scannedCount} 个文件 + 未登记/失效注册 + 8 族收紧放行/膨胀阻断 + 删除拦截 + fixture-base 祖先方向校验 + --ci-diff 门禁）`);
  return 0;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts) return;
  if (opts.selftest) process.exit(selftest());
  if (opts.ciDiff) {
    const res = runCiBaselineDiff(opts.root, { base: opts.base });
    if (opts.json) console.log(JSON.stringify({ ok: res.problems.length === 0, ...res }, null, 2));
    else if (res.skipped) console.log(`[baseline-ratchet] ${res.reason}`);
    else if (res.problems.length === 0) console.log(`[baseline-ratchet] ci-diff OK（base=${res.base.slice(0, 8)}，检查 ${res.commitsChecked} 个提交，零基线膨胀）`);
    else {
      console.error(`[baseline-ratchet] ci-diff 失败（${res.problems.length} 项）：`);
      for (const p of res.problems) console.error(`  ✗ ${p}`);
    }
    process.exit(res.problems.length ? 1 : 0);
  }
  const result = auditBaselineRegistry(opts.root);
  if (opts.json) console.log(JSON.stringify({ ok: result.problems.length === 0, ...result }, null, 2));
  else if (result.problems.length === 0) console.log(`[baseline-ratchet] OK（扫描 ${result.scannedCount} 个基线/白名单文件，注册表 ${result.registeredCount}/${result.scannedCount} 零漏管，结构与账本校验全部通过）`);
  else {
    console.error(`[baseline-ratchet] 失败（${result.problems.length} 项）：`);
    for (const p of result.problems) console.error(`  ✗ ${p}`);
  }
  process.exit(result.problems.length ? 1 : 0);
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try { main(); } catch (err) { console.error(`[baseline-ratchet] ${err.message}`); process.exit(2); }
}
