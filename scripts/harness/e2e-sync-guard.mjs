#!/usr/bin/env node
/**
 * e2e-sync-guard.mjs — 提交前极简 E2E 同步检查（供 `/e2e-sync` skill 与便宜模型低 token 调用）。
 * 单源读取 `test/e2e/modules.manifest.json`（复用 `select-e2e.mjs` 的 `loadE2eManifest`/`globToRegExp`）
 * 并同步执行零启动 `e2e-selectors-guard.mjs` 锚点校验。
 *
 * 用法：
 *   node scripts/harness/e2e-sync-guard.mjs                 # 检查当前工作区（staged + unstaged + untracked）
 *   node scripts/harness/e2e-sync-guard.mjs --staged        # 仅检查暂存区
 *   node scripts/harness/e2e-sync-guard.mjs --base <ref>    # 检查 <ref>...HEAD 区间（识别 E2E-Waiver: / E2E-Pending:）
 *   node scripts/harness/e2e-sync-guard.mjs --json          # 精简 JSON（喂给便宜模型）
 *   node scripts/harness/e2e-sync-guard.mjs --selftest      # 合成正/反例自检
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzeSelectorsSource, checkE2eSelectors, collectTestIdsFromSource } from './e2e-selectors-guard.mjs';
import { globToRegExp, loadE2eManifest, parseNameStatus } from './select-e2e.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const CONFIG_BY_CAPABILITY = {
  'desktop-shared': 'vitest.e2e.desktop.config.ts',
  'desktop-isolated': 'vitest.e2e.isolated.config.ts',
  'remote-mobile': 'vitest.e2e.mobile.config.ts',
};

function runGit(args) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function collectWorkingChanges(mode, baseRef) {
  const byPath = new Map();
  const push = (entries) => {
    for (const entry of entries) {
      if (!entry.path || entry.path.startsWith('.dev/')) continue;
      byPath.set(`${entry.status}:${entry.path}`, entry);
    }
  };
  if (mode === 'staged') {
    push(parseNameStatus(runGit(['diff', '--cached', '--name-status', '-M'])));
    return [...byPath.values()];
  }
  if (mode === 'base') {
    push(parseNameStatus(runGit(['diff', '--name-status', '-M', `${baseRef}...HEAD`])));
    return [...byPath.values()];
  }
  push(parseNameStatus(runGit(['diff', '--name-status', '-M', 'HEAD'])));
  push(parseNameStatus(runGit(['diff', '--cached', '--name-status', '-M'])));
  for (const line of runGit(['ls-files', '--others', '--exclude-standard']).split(/\r?\n/)) {
    const file = line.trim().replace(/\\/g, '/');
    if (file && !file.startsWith('.dev/')) push([{ status: 'A', path: file }]);
  }
  return [...byPath.values()];
}

const PLACEHOLDER_TRAILER_RE = /^(?:tbd|todo|n\/a|none|wip|-|\.+|xxx)(?:[:\s].*)?$/i;

function isValidReason(raw) {
  const value = String(raw ?? '').trim();
  if (!value || PLACEHOLDER_TRAILER_RE.test(value)) return false;
  if (value.includes(':')) {
    const tailAfterColon = value.slice(value.lastIndexOf(':') + 1).trim();
    if (!tailAfterColon || PLACEHOLDER_TRAILER_RE.test(tailAfterColon)) return false;
  }
  return true;
}

/**
 * 复用 Git 原生 `git interpret-trailers --parse` 提取末尾 trailer 块，
 * 杜绝手写倒扫空行误收正文示例或无空行两行提交。
 */
export function parseCommitTrailersText(commitMsg) {
  const parsed = execFileSync('git', ['interpret-trailers', '--parse'], {
    cwd: ROOT,
    input: `${String(commitMsg ?? '').trimEnd()}\n`,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const waivers = [];
  const pendings = [];
  for (const rawLine of parsed.split(/\r?\n/)) {
    const line = rawLine.trim();
    const w = /^E2E-Waiver:\s*(.*)$/i.exec(line);
    if (w) {
      const value = w[1].trim();
      if (isValidReason(value)) waivers.push(value);
      continue;
    }
    const p = /^E2E-Pending:\s*(.*)$/i.exec(line);
    if (p) {
      const value = p[1].trim();
      if (isValidReason(value)) pendings.push(value);
    }
  }
  return { waivers, pendings };
}

function readCommitTrailers(baseRef) {
  const rawCommits = runGit(['log', '--format=%B%x1e', `${baseRef}..HEAD`]);
  const waivers = [];
  const pendings = [];
  for (const commitMsg of rawCommits.split('\x1e')) {
    if (!commitMsg.trim()) continue;
    const one = parseCommitTrailersText(commitMsg);
    waivers.push(...one.waivers);
    pendings.push(...one.pendings);
  }
  return { waivers, pendings };
}

function buildKnownScopeTokens(manifest) {
  const tokens = new Set();
  for (const s of manifest?.scenarios ?? []) {
    if (s.id) tokens.add(s.id);
    if (s.module) tokens.add(s.module);
    if (s.file) tokens.add(s.file);
  }
  return tokens;
}

/**
 * 严格作用域解析（零退化）：
 * 凡含冒号（`scope[,scope2]: reason`）一律视作定向条目；
 * 任一 token 不在 knownTokens（且非 `*`）或 reason 为空/占位符时直接拒收，绝不静默退化为全局通配！
 * 全局豁免请写无冒号纯理由（如 `E2E-Waiver: pure copy tweak`）。
 */
function parseStrictScopedEntry(entry) {
  const trimmed = String(entry ?? '').trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx < 0) return { scoped: false, scopes: [], reason: trimmed };
  const lhs = trimmed.slice(0, colonIdx).trim();
  const reason = trimmed.slice(colonIdx + 1).trim();
  const scopes = lhs.split(',').map((s) => s.trim()).filter(Boolean);
  return { scoped: true, scopes, reason };
}

function waiverMatchesScenario(entries, scenario, knownTokens) {
  return entries.some((entry) => {
    const parsed = parseStrictScopedEntry(entry);
    if (!parsed.scoped) {
      // 无冒号 `E2E-Waiver: sidebar-mission` / `E2E-Waiver: *`（照抄 E2E-Pending 漏写 `: 理由`）严禁升级为全局豁免。
      const tokens = String(entry ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (tokens.some((tok) => tok === '*' || knownTokens.has(tok))) return false;
      return isValidReason(parsed.reason);
    }
    if (!isValidReason(parsed.reason) || parsed.scopes.length === 0) return false;
    if (!parsed.scopes.every((tok) => tok === '*' || knownTokens.has(tok))) return false;
    return parsed.scopes.includes('*') || parsed.scopes.some((tok) => tok === scenario.id || tok === scenario.module || tok === scenario.file);
  });
}

function pendingMatchesScenario(entries, scenario, knownTokens) {
  return entries.some((entry) => {
    const parsed = parseStrictScopedEntry(entry);
    if (parsed.scoped) {
      if (!isValidReason(parsed.reason) || parsed.scopes.length === 0) return false;
      if (!parsed.scopes.every((tok) => tok === '*' || knownTokens.has(tok))) return false;
      return parsed.scopes.includes('*') || parsed.scopes.some((tok) => tok === scenario.id || tok === scenario.module || tok === scenario.file);
    }
    const tokens = String(entry ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (tokens.length === 0 || !tokens.every((tok) => tok === '*' || knownTokens.has(tok))) return false;
    return tokens.includes('*') || tokens.some((tok) => tok === scenario.id || tok === scenario.module || tok === scenario.file);
  });
}

function hasTestIdInSource(source, id, fileName = 'file.tsx') {
  return collectTestIdsFromSource(source, fileName).has(id);
}

function stagedHasTestIdAnywhere(id) {
  let files = '';
  try {
    files = runGit(['grep', '-l', '-F', '--cached', '-e', id, '--', 'src/renderer/src', 'mobile/src']);
  } catch {
    return false;
  }
  for (const rawFile of files.split(/\r?\n/)) {
    const file = rawFile.trim().replace(/\\/g, '/');
    if (!file || /\.(?:test|spec)\.(?:tsx?|jsx?)$/.test(file) || !/\.(?:tsx?|jsx?)$/.test(file)) continue;
    try {
      if (hasTestIdInSource(runGit(['show', `:${file}`]), id, file)) return true;
    } catch {
      /* ignore missing blob */
    }
  }
  return false;
}

function checkStagedE2eSelectors(stagedAnywhereCache) {
  let stagedSelectors = '';
  try {
    stagedSelectors = runGit(['show', ':test/e2e/sdk/selectors.ts']);
  } catch {
    return {
      ok: false,
      declaredCount: 0,
      prodTestIdCount: 0,
      violations: [{ rule: 'selectors-missing-in-index', target: 'test/e2e/sdk/selectors.ts is not present in staged index' }],
    };
  }
  const analysis = analyzeSelectorsSource(stagedSelectors, 'selectors.ts');
  if (analysis.violations.some((v) => v.rule === 'selectors-syntax-error')) {
    return { ok: false, declaredCount: 0, prodTestIdCount: 0, violations: analysis.violations };
  }
  const violations = [...analysis.violations];
  let matched = 0;
  for (const id of analysis.declared) {
    let exists = stagedAnywhereCache.get(id);
    if (exists === undefined) {
      exists = stagedHasTestIdAnywhere(id);
      stagedAnywhereCache.set(id, exists);
    }
    if (exists) matched += 1;
    else violations.unshift({ rule: 'missing-data-testid', target: `${id} (missing in staged index)` });
  }
  return { ok: violations.length === 0, declaredCount: analysis.declared.length, prodTestIdCount: matched, violations };
}

function findUnstagedSelectorDependencies(selectorResult, stagedAnywhereCache = new Map()) {
  if (!selectorResult.ok) return [];
  const unstaged = new Set(
    runGit(['diff', '--name-only'])
      .split(/\r?\n/)
      .map((s) => s.trim().replace(/\\/g, '/'))
      .filter(Boolean),
  );
  const untracked = runGit(['ls-files', '--others', '--exclude-standard'])
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/\\/g, '/'))
    .filter(Boolean);
  const dirtyProd = [...new Set([...unstaged, ...untracked])].filter((f) =>
    /^(?:src\/renderer\/src|mobile\/src)\/.*\.(?:tsx?|jsx?)$/.test(f) && !/\.(?:test|spec)\.(?:tsx?|jsx?)$/.test(f),
  );
  if (dirtyProd.length === 0) return [];
  let stagedSelectors = '';
  try {
    stagedSelectors = runGit(['show', ':test/e2e/sdk/selectors.ts']);
  } catch {
    return [];
  }
  const analysis = analyzeSelectorsSource(stagedSelectors, 'selectors.ts');
  if (analysis.violations.some((v) => v.rule === 'selectors-syntax-error')) return [];
  const declared = analysis.declared;
  const issues = [];
  for (const file of dirtyProd) {
    let diskSrc = '';
    try {
      diskSrc = readFileSync(resolve(ROOT, file), 'utf8');
    } catch {
      continue;
    }
    let stagedSrc = '';
    let hasStagedBlob = true;
    try {
      stagedSrc = runGit(['show', `:${file}`]);
    } catch {
      hasStagedBlob = false;
    }
    const diskIds = collectTestIdsFromSource(diskSrc, file);
    const stagedIds = hasStagedBlob ? collectTestIdsFromSource(stagedSrc, file) : new Set();
    for (const id of declared) {
      if (diskIds.has(id) && (!hasStagedBlob || !stagedIds.has(id))) {
        let definedElsewhere = stagedAnywhereCache.get(id);
        if (definedElsewhere === undefined) {
          definedElsewhere = stagedHasTestIdAnywhere(id);
          stagedAnywhereCache.set(id, definedElsewhere);
        }
        if (definedElsewhere) continue;
        issues.push({
          rule: 'selector-unstaged-dependency',
          target: `${id} (defined in ${hasStagedBlob ? 'unstaged' : 'untracked'} ${file})`,
        });
      }
    }
  }
  return issues;
}

/**
 * 纯函数：计算本次变更对 E2E 场景的同步状态。
 * @param {{ manifest: any, changes: Array<{status: string, path: string}>, selectorResult?: {ok: boolean, violations: any[]}, waivers?: string[], pendings?: string[] }} params
 */
export function evaluateE2eSync({ manifest, changes, selectorResult, waivers = [], pendings = [] }) {
  const changedPaths = new Set(changes.map((c) => c.path));
  const changedScenarios = new Set([...changedPaths].filter((p) => p.endsWith('.scenario.ts')));
  const hitsByScenario = new Map();
  const pausedHits = new Set();

  for (const change of changes) {
    const path = change.path;
    if (path.endsWith('.scenario.ts') || path.endsWith('.test.ts') || path.endsWith('.test.tsx') || /\.md$/i.test(path)) {
      continue;
    }
    for (const scenario of manifest.scenarios) {
      const matched = (scenario.patterns ?? []).some((pattern) => globToRegExp(pattern).test(path));
      if (!matched) continue;
      if (scenario.status === 'paused') {
        pausedHits.add(scenario.file);
        continue;
      }
      const entry = hitsByScenario.get(scenario.file) ?? {
        id: scenario.id,
        module: scenario.module,
        file: scenario.file,
        capability: scenario.capability,
        config: CONFIG_BY_CAPABILITY[scenario.capability] ?? 'vitest.e2e.config.ts',
        touchedFiles: new Set(),
        scenarioEdited: changedScenarios.has(scenario.file),
      };
      entry.touchedFiles.add(path);
      hitsByScenario.set(scenario.file, entry);
    }
  }

  const matched = [...hitsByScenario.values()].map((item) => ({
    ...item,
    touchedFiles: [...item.touchedFiles].sort(),
  }));
  const needsSync = matched.filter((item) => !item.scenarioEdited);
  const selectorOk = selectorResult ? selectorResult.ok : true;
  const selectorViolations = selectorResult ? selectorResult.violations : [];
  const knownTokens = buildKnownScopeTokens(manifest);
  const uncovered = needsSync.filter((item) => !waiverMatchesScenario(waivers, item, knownTokens) && !pendingMatchesScenario(pendings, item, knownTokens));
  const pendingCovered = needsSync.some((item) => pendingMatchesScenario(pendings, item, knownTokens));
  const waiverCovered = needsSync.some((item) => waiverMatchesScenario(waivers, item, knownTokens));

  let status = 'ok';
  if (!selectorOk) status = 'selector-broken';
  else if (uncovered.length > 0) status = 'needs-sync';
  else if (needsSync.length > 0 && pendingCovered) status = 'pending';
  else if (needsSync.length > 0 && waiverCovered) status = 'waived';

  return {
    status,
    selectorOk,
    selectorViolations,
    matched,
    needsSync,
    pausedHits: [...pausedHits].sort(),
    waivers,
    pendings,
    changedScenarioFiles: [...changedScenarios].sort(),
  };
}

function selftest() {
  const manifest = {
    scenarios: [
      {
        id: 'sidebar.flow',
        module: 'sidebar',
        status: 'active',
        file: 'test/e2e/scenarios/sidebarMission.scenario.ts',
        capability: 'desktop-shared',
        patterns: ['src/renderer/src/components/Sidebar.tsx'],
      },
      {
        id: 'race.flow',
        status: 'paused',
        file: 'test/e2e/scenarios/race.scenario.ts',
        capability: 'desktop-shared',
        patterns: ['src/renderer/src/components/race/**'],
      },
    ],
  };
  const okSel = { ok: true, violations: [] };
  const badSel = { ok: false, violations: [{ rule: 'missing-data-testid', target: 'gone-id' }] };

  const dirty = evaluateE2eSync({
    manifest,
    changes: [{ status: 'M', path: 'src/renderer/src/components/Sidebar.tsx' }],
    selectorResult: okSel,
  });
  if (dirty.status !== 'needs-sync' || dirty.needsSync.length !== 1) {
    throw new Error(`expected needs-sync: ${JSON.stringify(dirty)}`);
  }

  const synced = evaluateE2eSync({
    manifest,
    changes: [
      { status: 'M', path: 'src/renderer/src/components/Sidebar.tsx' },
      { status: 'M', path: 'test/e2e/scenarios/sidebarMission.scenario.ts' },
    ],
    selectorResult: okSel,
  });
  if (synced.status !== 'ok') throw new Error(`expected ok when scenario edited: ${JSON.stringify(synced)}`);

  const paused = evaluateE2eSync({
    manifest,
    changes: [{ status: 'M', path: 'src/renderer/src/components/race/RaceView.tsx' }],
    selectorResult: okSel,
  });
  if (paused.status !== 'ok' || paused.pausedHits.length !== 1) {
    throw new Error(`paused module should not block: ${JSON.stringify(paused)}`);
  }

  const waived = evaluateE2eSync({
    manifest,
    changes: [{ status: 'M', path: 'src/renderer/src/components/Sidebar.tsx' }],
    selectorResult: okSel,
    waivers: ['pure copy tweak'],
  });
  if (waived.status !== 'waived') throw new Error(`waiver not honored: ${JSON.stringify(waived)}`);

  const pending = evaluateE2eSync({
    manifest,
    changes: [{ status: 'M', path: 'src/renderer/src/components/Sidebar.tsx' }],
    selectorResult: okSel,
    pendings: ['sidebar.flow'],
  });
  if (pending.status !== 'pending') throw new Error(`pending not honored: ${JSON.stringify(pending)}`);

  const broken = evaluateE2eSync({
    manifest,
    changes: [{ status: 'M', path: 'src/renderer/src/components/Sidebar.tsx' }],
    selectorResult: badSel,
    waivers: ['cannot waive missing testid'],
  });
  if (broken.status !== 'selector-broken') throw new Error(`broken selector must not be waived: ${JSON.stringify(broken)}`);

  const tbdWaiver = evaluateE2eSync({
    manifest,
    changes: [{ status: 'M', path: 'src/renderer/src/components/Sidebar.tsx' }],
    selectorResult: okSel,
    waivers: ['TBD: fix later', '*:'],
  });
  if (tbdWaiver.status !== 'needs-sync') throw new Error(`placeholder/empty waiver must be rejected: ${JSON.stringify(tbdWaiver)}`);

  const singleWordWaiver = evaluateE2eSync({
    manifest,
    changes: [{ status: 'M', path: 'src/renderer/src/components/Sidebar.tsx' }],
    selectorResult: okSel,
    waivers: ['formatting'],
  });
  if (singleWordWaiver.status !== 'waived') throw new Error(`single-word waiver reason should be honored: ${JSON.stringify(singleWordWaiver)}`);

  const scopedPending = evaluateE2eSync({
    manifest,
    changes: [{ status: 'M', path: 'src/renderer/src/components/Sidebar.tsx' }],
    selectorResult: okSel,
    pendings: ['other.flow'],
  });
  if (scopedPending.status !== 'needs-sync') throw new Error(`unrelated pending must not waive sidebar: ${JSON.stringify(scopedPending)}`);

  const modulePending = evaluateE2eSync({
    manifest,
    changes: [{ status: 'M', path: 'src/renderer/src/components/Sidebar.tsx' }],
    selectorResult: okSel,
    pendings: ['sidebar'],
  });
  if (modulePending.status !== 'pending') throw new Error(`module-level pending not honored: ${JSON.stringify(modulePending)}`);

  const moduleWaiver = evaluateE2eSync({
    manifest,
    changes: [{ status: 'M', path: 'src/renderer/src/components/Sidebar.tsx' }],
    selectorResult: okSel,
    waivers: ['sidebar: pure copy tweak'],
  });
  if (moduleWaiver.status !== 'waived') throw new Error(`module-level waiver not honored: ${JSON.stringify(moduleWaiver)}`);

  const rejectMixedOrTypo = evaluateE2eSync({
    manifest,
    changes: [{ status: 'M', path: 'src/renderer/src/components/Sidebar.tsx' }],
    selectorResult: okSel,
    waivers: ['sidebar, unknown: pure copy tweak', 'sidebr: pure copy tweak', 'Fix: TBD'],
  });
  if (rejectMixedOrTypo.status !== 'needs-sync') {
    throw new Error(`unknown/mixed/placeholder scoped waiver must never fall back to global: ${JSON.stringify(rejectMixedOrTypo)}`);
  }

  const bodyTrailerIgnored = parseCommitTrailersText('feat: x\n\nE2E-Waiver: docs example\n\nCo-Authored-By: Bot <b@x.com>\n');
  if (bodyTrailerIgnored.waivers.length !== 0) {
    throw new Error(`body line falsely parsed as trailer: ${JSON.stringify(bodyTrailerIgnored)}`);
  }
  const noBlankLineIgnored = parseCommitTrailersText('feat: x\nE2E-Waiver: quick fix\n');
  if (noBlankLineIgnored.waivers.length !== 0) {
    throw new Error(`two-line commit without blank line falsely parsed as trailer: ${JSON.stringify(noBlankLineIgnored)}`);
  }
  const realTrailerParsed = parseCommitTrailersText('feat: x\n\nE2E-Waiver: pure copy tweak\nCo-Authored-By: Bot <b@x.com>\n');
  if (realTrailerParsed.waivers[0] !== 'pure copy tweak') {
    throw new Error(`valid trailer not parsed: ${JSON.stringify(realTrailerParsed)}`);
  }

  console.log('e2e-sync-guard --selftest: OK（AST 依赖检查 / git interpret-trailers / 严格零退化作用域 / 占位符必拒 / 断锚不可豁免）');
}

function main() {
  let asJson = false;
  let staged = false;
  let working = false;
  let runSelftest = false;
  let baseRef;
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg === '--base') {
      if (baseRef !== undefined) throw new Error('Duplicate --base flag');
      const next = process.argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error('Missing value for --base');
      baseRef = next;
      i += 1;
      continue;
    }
    if (arg === '--staged') {
      staged = true;
      continue;
    }
    if (arg === '--working') {
      working = true;
      continue;
    }
    if (arg === '--json') {
      asJson = true;
      continue;
    }
    if (arg === '--selftest') {
      runSelftest = true;
      continue;
    }
    throw new Error(`Unknown flag: ${arg}`);
  }
  if (runSelftest) {
    selftest();
    return;
  }
  if ([baseRef !== undefined, staged, working].filter(Boolean).length > 1) {
    throw new Error('Flags --base, --staged, and --working are mutually exclusive');
  }
  const mode = baseRef !== undefined ? 'base' : staged ? 'staged' : 'working';

  const manifest = loadE2eManifest();
  const changes = collectWorkingChanges(mode, baseRef);
  const stagedAnywhereCache = new Map();
  const baseSelectorResult = mode === 'staged' ? checkStagedE2eSelectors(stagedAnywhereCache) : checkE2eSelectors();
  const unstagedIssues = mode === 'staged' ? findUnstagedSelectorDependencies({ ok: true, violations: [] }, stagedAnywhereCache) : [];
  const mergedViolations = [...baseSelectorResult.violations];
  for (const issue of unstagedIssues) {
    if (!mergedViolations.some((v) => v.rule === issue.rule && v.target === issue.target)) mergedViolations.push(issue);
  }
  const selectorResult = mergedViolations.length > baseSelectorResult.violations.length
    ? { ...baseSelectorResult, ok: false, violations: mergedViolations }
    : baseSelectorResult;
  const trailers = mode === 'base' ? readCommitTrailers(baseRef) : { waivers: [], pendings: [] };
  const result = evaluateE2eSync({ manifest, changes, selectorResult, ...trailers });

  if (asJson) {
    process.stdout.write(`${JSON.stringify({ mode, ...result }, null, 2)}\n`);
  } else {
    console.log(`[e2e-sync] status=${result.status} mode=${mode} matched=${result.matched.length} needsSync=${result.needsSync.length} paused=${result.pausedHits.length}`);
    if (!result.selectorOk) {
      for (const v of result.selectorViolations) console.log(`  ✗ selector [${v.rule}] ${v.target}`);
    }
    for (const item of result.needsSync) {
      console.log(`  • ${item.file} (${item.config}) ← ${item.touchedFiles.slice(0, 4).join(', ')}${item.touchedFiles.length > 4 ? ' …' : ''}`);
    }
    if (result.pausedHits.length > 0) {
      console.log(`  (paused: ${result.pausedHits.join(', ')})`);
    }
  }
  if (result.status === 'selector-broken') process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
