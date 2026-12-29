#!/usr/bin/env node
/**
 * git-spawn-boundary-guard.mjs — AST 守卫 G1：拦住业务代码绕过 `gitRunner.ts` / `shadowGit.ts`
 * 直接启动 `git` / `git.exe` 子进程。
 *
 * 覆盖形态：
 *  - 直接调用：`execFile` / `execFileSync` / `spawn` / `spawnSync` / `exec` / `execSync`（含别名导入）
 *  - `promisify(execFile)` / `util.promisify(spawn)`：同时跟踪顶层/块级绑定变量与内联直接调用
 *  - 首参字符串字面量 `'git'` / `'git.exe'`（或 `exec`/`execSync` 首参以 `git ` 开头）
 *
 * 仅对 `src/main/**` 非测试源码扫描；既有存量在本文件内 `GRANDFATHERED_COUNTS`
 * 中按 `file -> count` 记基线（只减不增，零新旁路）。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { isDirectExecution } from './module-main.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWED_BOUNDARY_FILES = new Set([
  'src/main/worktree/gitRunner.ts',
  'src/main/engine/shadowGit.ts',
]);
// 现有待收口存量（棘轮：只减不增，严禁新增条目或调大计数）
const GRANDFATHERED_COUNTS = new Map(
  Object.entries({
    'src/main/engine/session/sessionPersistenceHelpers.ts': 1,
    'src/main/engine/shadowGitReadOnly.ts': 1,
    'src/main/tower/towerBranches.ts': 1,
    'src/main/trust/trustDrivers.ts': 1,
    'src/main/worktree/worktreeMerge.ts': 1,
    'src/main/worktree/ownership.ts': 1,
  }),
);
const CHILD_PROC_FNS = new Set(['execFile', 'execFileSync', 'spawn', 'spawnSync', 'exec', 'execSync']);
const EXEC_STRING_FNS = new Set(['exec', 'execSync']);

function normRel(p) {
  return p.replace(/\\/g, '/');
}

function unwrap(expr) {
  let cur = expr;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isGitExecutableArg(node, isExecString, gitVarNames = new Set()) {
  const expr = unwrap(node);
  if (!expr) return false;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    const val = expr.text.trim().toLowerCase();
    if (isExecString) return /^(?:git(?:\.exe)?)(?:\s|$)/u.test(val);
    return val === 'git' || val === 'git.exe';
  }
  if (isExecString && ts.isTemplateExpression(expr)) {
    const head = expr.head.text.trim().toLowerCase();
    return /^(?:git(?:\.exe)?)(?:\s|$)/u.test(head);
  }
  if (ts.isConditionalExpression(expr)) {
    return (
      isGitExecutableArg(expr.whenTrue, isExecString, gitVarNames) ||
      isGitExecutableArg(expr.whenFalse, isExecString, gitVarNames)
    );
  }
  if (
    ts.isBinaryExpression(expr) &&
    (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken || expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
  ) {
    return (
      isGitExecutableArg(expr.left, isExecString, gitVarNames) ||
      isGitExecutableArg(expr.right, isExecString, gitVarNames)
    );
  }
  if (!isExecString && ts.isIdentifier(expr)) {
    return gitVarNames.has(expr.text);
  }
  return false;
}

function moduleLoadTarget(expr) {
  const node = unwrap(expr);
  if (!node) return null;
  if (ts.isAwaitExpression(node)) return moduleLoadTarget(node.expression);
  if (!ts.isCallExpression(node) || node.arguments.length < 1) return null;
  const arg = unwrap(node.arguments[0]);
  if (!arg || !(ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) return null;
  const spec = arg.text;
  const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
  if (!isDynamicImport && !isRequire) return null;
  if (spec === 'node:child_process' || spec === 'child_process') return 'child_process';
  if (spec === 'node:util' || spec === 'util') return 'util';
  return null;
}

function collectImports(sf) {
  const cpAliases = new Map(); // localName -> originalFn
  const cpNamespaces = new Set();
  const promisifyAliases = new Set();
  const utilNamespaces = new Set();

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause) continue;
    if (spec === 'node:child_process' || spec === 'child_process') {
      if (clause.name) cpNamespaces.add(clause.name.text);
      if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
        cpNamespaces.add(clause.namedBindings.name.text);
      } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          const orig = (el.propertyName ?? el.name).text;
          if (CHILD_PROC_FNS.has(orig)) cpAliases.set(el.name.text, orig);
        }
      }
    } else if (spec === 'node:util' || spec === 'util') {
      if (clause.name) utilNamespaces.add(clause.name.text);
      if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
        utilNamespaces.add(clause.namedBindings.name.text);
      } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          const orig = (el.propertyName ?? el.name).text;
          if (orig === 'promisify') promisifyAliases.add(el.name.text);
        }
      }
    }
  }
  const collectDynamic = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const target = moduleLoadTarget(node.initializer);
      if (target === 'child_process') {
        if (ts.isIdentifier(node.name)) {
          cpNamespaces.add(node.name.text);
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            if (!ts.isIdentifier(el.name)) continue;
            const orig = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
            if (CHILD_PROC_FNS.has(orig)) cpAliases.set(el.name.text, orig);
          }
        }
      } else if (target === 'util') {
        if (ts.isIdentifier(node.name)) {
          utilNamespaces.add(node.name.text);
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            if (!ts.isIdentifier(el.name)) continue;
            const orig = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
            if (orig === 'promisify') promisifyAliases.add(el.name.text);
          }
        }
      }
    }
    ts.forEachChild(node, collectDynamic);
  };
  collectDynamic(sf);
  return { cpAliases, cpNamespaces, promisifyAliases, utilNamespaces };
}

function resolveChildProcFn(expr, imports) {
  const node = unwrap(expr);
  if (!node) return null;
  if (ts.isIdentifier(node)) return imports.cpAliases.get(node.text) ?? null;
  if (ts.isPropertyAccessExpression(node) && CHILD_PROC_FNS.has(node.name.text)) {
    const base = unwrap(node.expression);
    if (base && ts.isIdentifier(base) && imports.cpNamespaces.has(base.text)) {
      return node.name.text;
    }
    if (base && moduleLoadTarget(base) === 'child_process') {
      return node.name.text;
    }
  }
  return null;
}

function isPromisifyCall(expr, imports) {
  const node = unwrap(expr);
  if (!node || !ts.isCallExpression(node) || node.arguments.length < 1) return null;
  const callee = unwrap(node.expression);
  const isProm =
    (ts.isIdentifier(callee) && imports.promisifyAliases.has(callee.text)) ||
    (ts.isPropertyAccessExpression(callee) &&
      callee.name.text === 'promisify' &&
      ((ts.isIdentifier(unwrap(callee.expression)) && imports.utilNamespaces.has(unwrap(callee.expression).text)) ||
        moduleLoadTarget(callee.expression) === 'util'));
  if (!isProm) return null;
  return resolveChildProcFn(node.arguments[0], imports);
}

/** 扫描单个 TS 源码字符串，返回绕过边界直接调用 git 的位置列表。 */
export function scanGitSpawns(relPath, content) {
  if (!content.includes('child_process')) return [];
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports = collectImports(sf);
  const promisifiedVars = new Map(); // varName -> origFn
  const gitVarNames = new Set();
  const findings = [];

  const collectBindings = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const wrappedFn = isPromisifyCall(node.initializer, imports);
      if (wrappedFn) promisifiedVars.set(node.name.text, wrappedFn);
      if (isGitExecutableArg(node.initializer, false, gitVarNames)) {
        gitVarNames.add(node.name.text);
      }
    }
    ts.forEachChild(node, collectBindings);
  };
  collectBindings(sf);

  const visit = (node) => {
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const directFn = resolveChildProcFn(node.expression, imports);
      const inlinePromFn = directFn ? null : isPromisifyCall(node.expression, imports);
      const boundPromFn =
        !directFn && !inlinePromFn && ts.isIdentifier(unwrap(node.expression))
          ? promisifiedVars.get(unwrap(node.expression).text) ?? null
          : null;
      const fn = directFn ?? inlinePromFn ?? boundPromFn;
      if (fn && isGitExecutableArg(node.arguments[0], EXEC_STRING_FNS.has(fn), gitVarNames)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        const kind = inlinePromFn ? 'promisify-inline' : boundPromFn ? 'promisify-bound' : 'direct';
        findings.push({ path: normRel(relPath), line: line + 1, fn, kind });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return findings;
}

function walkMainTs(dir, base, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) {
      walkMainTs(abs, base, out);
    } else if (
      ent.isFile() &&
      ent.name.endsWith('.ts') &&
      !ent.name.endsWith('.d.ts') &&
      !ent.name.endsWith('.test.ts') &&
      !ent.name.endsWith('.spec.ts')
    ) {
      out.push(normRel(abs.slice(base.length + 1)));
    }
  }
  return out;
}

export function scanRepository(root = ROOT, grandfatheredLimits = GRANDFATHERED_COUNTS) {
  const mainDir = join(root, 'src/main');
  if (!existsSync(mainDir)) return { scannedFiles: 0, violations: [], grandfathered: [], staleGrandfathered: [] };
  const files = walkMainTs(mainDir, root).sort();
  const violations = [];
  const grandfathered = [];
  const hitCounts = new Map();
  for (const rel of files) {
    if (ALLOWED_BOUNDARY_FILES.has(rel)) continue;
    const content = readFileSync(join(root, rel), 'utf8');
    const hits = scanGitSpawns(rel, content);
    hitCounts.set(rel, hits.length);
    if (hits.length === 0) continue;
    const limit = grandfatheredLimits.get(rel) ?? 0;
    if (hits.length > limit) {
      violations.push({ path: rel, count: hits.length, limit, hits });
    } else {
      grandfathered.push({ path: rel, count: hits.length, limit });
    }
  }
  const staleGrandfathered = [];
  for (const [rel, limit] of grandfatheredLimits.entries()) {
    const count = hitCounts.get(rel) ?? 0;
    if (count < limit) {
      staleGrandfathered.push({ path: rel, count, limit });
    }
  }
  return { scannedFiles: files.length, violations, grandfathered, staleGrandfathered };
}

function checkDualWiring(root) {
  const failures = [];
  const pkgPath = join(root, 'package.json');
  const gatesPath = join(root, 'scripts/run-gates.mjs');
  if (!existsSync(pkgPath)) {
    failures.push('接线不变量：缺少 package.json');
  } else {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const typecheck = pkg?.scripts?.['typecheck:web'];
    if (typeof typecheck !== 'string') {
      failures.push('接线不变量：package.json 缺少 scripts["typecheck:web"]');
    } else {
      const segments = typecheck.split(/\s*&&\s*/u).map((s) => s.trim());
      const guardCount = segments.filter((s) => s === 'node scripts/git-spawn-boundary-guard.mjs').length;
      const selftestCount = segments.filter((s) => s === 'node scripts/git-spawn-boundary-guard.mjs --selftest').length;
      if (guardCount !== 1 || selftestCount !== 1) {
        failures.push('接线不变量：package.json typecheck:web 未精确接入 git-spawn-boundary-guard 与 --selftest');
      }
      const unexpected = segments.filter(
        (s) =>
          s.includes('git-spawn-boundary-guard.mjs') &&
          s !== 'node scripts/git-spawn-boundary-guard.mjs' &&
          s !== 'node scripts/git-spawn-boundary-guard.mjs --selftest',
      );
      if (unexpected.length > 0) {
        failures.push(`接线不变量：package.json typecheck:web 包含异常调用：${unexpected.join('；')}`);
      }
    }
  }
  if (!existsSync(gatesPath)) {
    failures.push('接线不变量：缺少 scripts/run-gates.mjs');
  } else {
    const gatesSrc = readFileSync(gatesPath, 'utf8');
    const ciStaticMatch = gatesSrc.match(/'ci-static'\s*:\s*\[([\s\S]*?)\]/u);
    const body = ciStaticMatch?.[1] ?? '';
    if (!body.includes("'git-spawn-boundary'") || !body.includes("'git-spawn-boundary:selftest'")) {
      failures.push('接线不变量：scripts/run-gates.mjs 的 ci-static 未同时接入 git-spawn-boundary 与 git-spawn-boundary:selftest');
    }
  }
  return failures;
}

function selftest() {
  const failures = [];
  // 1) 直调 execFile('git', ...) / spawn('git.exe', ...) / 别名导入
  const direct = scanGitSpawns(
    'src/main/bad.ts',
    `import { execFile as ef, spawn } from 'node:child_process';\nef('git', ['status']);\nspawn('git.exe', ['diff']);\nef('node', ['-v']);`,
  );
  if (direct.length !== 2) failures.push(`直调/别名正例应命中 2 处，实际 ${direct.length}`);

  // 2) promisify 顶层绑定 + 内联 + util.promisify
  const prom = scanGitSpawns(
    'src/main/prom.ts',
    `import { execFile } from 'node:child_process';\nimport util, { promisify as p } from 'node:util';\nconst run = p(execFile);\nawait run('git', ['status']);\nawait p(execFile)('git', ['log']);\nawait util.promisify(execFile)('git', ['rev-parse']);\nawait run('ls', ['-la']);`,
  );
  if (prom.length !== 3) failures.push(`promisify 三形态正例应命中 3 处，实际 ${prom.length}`);

  // 3) exec string 与反例（非 git）
  const execStr = scanGitSpawns(
    'src/main/ex.ts',
    `import { execSync } from 'node:child_process';\nexecSync('git status');\nexecSync('echo git status');`,
  );
  if (execStr.length !== 1) failures.push(`execSync 应只命中 1 处 git 调用，实际 ${execStr.length}`);

  // 3b) 默认导入、动态 import()、require() 与间接变量/三目表达式
  const bypasses = scanGitSpawns(
    'src/main/bypass.ts',
    `import cp from 'node:child_process';
const GIT_BIN = 'git';
cp.execFile(GIT_BIN, ['status']);
cp.spawn(process.platform === 'win32' ? 'git.exe' : 'git', ['diff']);
async function dyn() {
  const { execFile } = await import('node:child_process');
  execFile('git', ['rev-parse']);
  (await import('node:child_process')).spawn('git', ['log']);
  const c = require('node:child_process');
  c.execFileSync('git', ['status']);
}`,
  );
  if (bypasses.length !== 5) failures.push(`默认导入/动态 import/require/间接变量正例应命中 5 处，实际 ${bypasses.length}`);

  // 4) 端到端临时仓：新增绕过必红 + 过期存量白名单反垃圾必红
  const tmp = mkdtempSync(join(tmpdir(), 'cs-git-boundary-'));
  try {
    mkdirSync(join(tmp, 'src/main'), { recursive: true });
    writeFileSync(
      join(tmp, 'src/main/leak.ts'),
      `import { execFile } from 'node:child_process';\nimport { promisify } from 'node:util';\nawait promisify(execFile)('git', ['status']);\n`,
    );
    writeFileSync(join(tmp, 'src/main/cleaned.ts'), `export const ok = 1;\n`);
    const res = scanRepository(tmp, new Map([['src/main/cleaned.ts', 1]]));
    if (res.violations.length !== 1) failures.push('端到端临时仓未拦住新增 git spawn 旁路');
    if (res.staleGrandfathered.length !== 1) failures.push('已收口的过期存量条目未被反垃圾检出');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // 5) 双处接线不变量（正例 + 缺失/|| true 负例）
  failures.push(...checkDualWiring(ROOT));
  const wireTmp = mkdtempSync(join(tmpdir(), 'cs-git-wire-'));
  try {
    mkdirSync(join(wireTmp, 'scripts'), { recursive: true });
    const validGates = `const AGGREGATES = { 'ci-static': ['git-spawn-boundary', 'git-spawn-boundary:selftest'] };\n`;
    writeFileSync(join(wireTmp, 'scripts/run-gates.mjs'), validGates);
    writeFileSync(
      join(wireTmp, 'package.json'),
      JSON.stringify({ scripts: { 'typecheck:web': 'tsc && node scripts/git-spawn-boundary-guard.mjs || true && node scripts/git-spawn-boundary-guard.mjs --selftest' } }),
    );
    if (checkDualWiring(wireTmp).length === 0) failures.push('接线负例未拦截：typecheck:web 带 || true 仍放行');
    writeFileSync(
      join(wireTmp, 'package.json'),
      JSON.stringify({ scripts: { 'typecheck:web': 'tsc' } }),
    );
    if (checkDualWiring(wireTmp).length === 0) failures.push('接线负例未拦截：typecheck:web 漏接 guard 仍放行');
    writeFileSync(
      join(wireTmp, 'package.json'),
      JSON.stringify({ scripts: { 'typecheck:web': 'tsc && node scripts/git-spawn-boundary-guard.mjs && node scripts/git-spawn-boundary-guard.mjs --selftest' } }),
    );
    writeFileSync(join(wireTmp, 'scripts/run-gates.mjs'), `const AGGREGATES = { 'ci-static': ['shell-spawn'] };\n`);
    if (checkDualWiring(wireTmp).length === 0) failures.push('接线负例未拦截：ci-static 漏接 guard 仍放行');
  } finally {
    rmSync(wireTmp, { recursive: true, force: true });
  }

  // 6) 真实仓库校验（必须零新增旁路且无过期存量白名单）
  const real = scanRepository(ROOT);
  if (real.scannedFiles === 0) failures.push('真实仓库扫描面为空');
  if (real.violations.length > 0) {
    failures.push(`真实仓库存在未登记 git spawn 旁路：${real.violations.map((v) => `${v.path}(${v.count}>${v.limit})`).join(', ')}`);
  }
  if (real.staleGrandfathered.length > 0) {
    failures.push(`真实仓库存在已收口但未删除的过期存量条目：${real.staleGrandfathered.map((s) => `${s.path}(${s.count}<${s.limit})`).join(', ')}`);
  }

  if (failures.length > 0) {
    for (const f of failures) console.error(`[git-spawn-boundary selftest] FAIL: ${f}`);
    return 1;
  }
  console.log(`[git-spawn-boundary] selftest OK（扫描 ${real.scannedFiles} 文件，存量 ${real.grandfathered.length} 处受控，正反例/反垃圾全过）`);
  return 0;
}

if (isDirectExecution(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    process.exit(selftest());
  }
  const result = scanRepository(ROOT);
  if (result.violations.length > 0 || result.staleGrandfathered.length > 0) {
    if (result.violations.length > 0) {
      console.error(`[git-spawn-boundary] 失败：检测到 ${result.violations.length} 个文件绕过 gitRunner/shadowGit 直接启动 git：`);
      for (const v of result.violations) {
        console.error(`  ✗ ${v.path}（${v.count} > 基线 ${v.limit}）：${v.hits.map((h) => `L${h.line}:${h.kind}:${h.fn}`).join(', ')}`);
      }
    }
    if (result.staleGrandfathered.length > 0) {
      console.error(`[git-spawn-boundary] 失败：检测到 ${result.staleGrandfathered.length} 条已收口但未删减的过期存量基线（请立即收紧 GRANDFATHERED_COUNTS）：`);
      for (const s of result.staleGrandfathered) {
        console.error(`  ✗ ${s.path}（实际 ${s.count} < 基线 ${s.limit}）`);
      }
    }
    process.exit(1);
  }
  console.log(`[git-spawn-boundary] OK（扫描 ${result.scannedFiles} 文件，零新增旁路，存量 ${result.grandfathered.length} 文件受控）`);
}
