#!/usr/bin/env node
/**
 * e2e-selectors-guard.mjs — 零启动静态守卫：校验 `test/e2e/sdk/selectors.ts` 声明的
 * 每个 `data-testid` 仍在产品源码（src/renderer/src、mobile/src）中真实存在，
 * 且不包含脆弱实现锚点（svg.lucide-* / .tab-in / .tab-out / 任意 Tailwind 工具类组合）。
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const DEFAULT_SELECTORS_FILE = join(ROOT, 'test', 'e2e', 'sdk', 'selectors.ts');
const DEFAULT_SCAN_DIRS = [join(ROOT, 'src', 'renderer', 'src'), join(ROOT, 'mobile', 'src')];

const BRITTLE_PATTERNS = [
  { id: 'lucide-svg', re: /svg\.lucide-/ },
  { id: 'tab-animation-class', re: /\.tab-(?:in|out)\b/ },
  { id: 'tailwind-layout-chain', re: /\.(?:flex|grid|h-\d+|w-\d+|items-center|justify-center)\./ },
  { id: 'tailwind-utility-class', re: /\.cursor-pointer\b/ },
  { id: 'bilingual-placeholder-regex', re: /placeholder\*=/ },
];

function scriptKindFor(fileName = 'file.tsx') {
  const ext = extname(fileName).toLowerCase();
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

const printer = ts.createPrinter({ removeComments: true });

/**
 * 基于 TypeScript 官方 AST 解析器剥离 JS/TS/JSX 全部注释，
 * 彻底免疫手写词法器在正则字面量、非空断言 `!`、属性 `obj.return`、JSX 撇号与模板插值上的边界漏洞。
 */
export function stripComments(source, fileName = 'file.tsx') {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKindFor(fileName));
  return printer.printFile(sf);
}

/**
 * 基于 TypeScript 官方 AST 提取源码中真实渲染的 `data-testid` 属性值。
 * 自动覆盖单/双引号、等号两侧空白以及 `{"..."}` / `{'...'}` / `` {`...`} `` 表达式，并天然免疫注释。
 */
export function collectTestIdsFromSource(source, fileName = 'file.tsx') {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKindFor(fileName));
  const ids = new Set();
  const visit = (node) => {
    if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && node.name.text === 'data-testid' && node.initializer) {
      if (ts.isStringLiteral(node.initializer)) {
        if (node.initializer.text) ids.add(node.initializer.text);
      } else if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
        const expr = node.initializer.expression;
        if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
          if (expr.text) ids.add(expr.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return ids;
}

function collectProdTestIds(scanDirs) {
  const testIds = new Set();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.(?:tsx?|jsx?)$/.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name)) {
        for (const id of collectTestIdsFromSource(readFileSync(full, 'utf8'), entry.name)) {
          testIds.add(id);
        }
      }
    }
  };
  for (const dir of scanDirs) walk(dir);
  return testIds;
}

/**
 * 单源分析 selectors.ts 源码（语法诊断 + 锚点提取 + BRITTLE_PATTERNS 校验），
 * 供 checkE2eSelectors()（工作区）与 checkStagedE2eSelectors()（暂存区）复用。
 */
export function analyzeSelectorsSource(raw, fileName = 'selectors.ts') {
  const sf = ts.createSourceFile(fileName, raw, ts.ScriptTarget.Latest, true, scriptKindFor(fileName));
  if (Array.isArray(sf.parseDiagnostics) && sf.parseDiagnostics.length > 0) {
    return {
      ok: false,
      declared: [],
      violations: [{ rule: 'selectors-syntax-error', target: `parse error count=${sf.parseDiagnostics.length}` }],
    };
  }
  const text = printer.printFile(sf);
  const declared = [...new Set([...text.matchAll(/\[data-testid=["']([^"']+)["']\]/g)].map((m) => m[1]))];
  const violations = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    for (const rule of BRITTLE_PATTERNS) {
      if (rule.re.test(trimmed)) {
        violations.push({ rule: rule.id, target: trimmed });
      }
    }
  }
  return { ok: violations.length === 0, declared, violations };
}

export function checkE2eSelectors(selectorsFile = DEFAULT_SELECTORS_FILE, scanDirs = DEFAULT_SCAN_DIRS) {
  const raw = readFileSync(selectorsFile, 'utf8');
  const analysis = analyzeSelectorsSource(raw, selectorsFile);
  if (analysis.violations.some((v) => v.rule === 'selectors-syntax-error')) {
    return { ok: false, declaredCount: 0, prodTestIdCount: 0, violations: analysis.violations };
  }
  const prodTestIds = collectProdTestIds(scanDirs);
  const violations = [...analysis.violations];
  for (const id of analysis.declared) {
    if (!prodTestIds.has(id)) {
      violations.unshift({ rule: 'missing-data-testid', target: id });
    }
  }
  return { ok: violations.length === 0, declaredCount: analysis.declared.length, prodTestIdCount: prodTestIds.size, violations };
}

function selftest() {
  const temp = mkdtempSync(join(tmpdir(), 'cs-e2e-selectors-'));
  try {
    const srcDir = join(temp, 'src');
    const selGood = join(temp, 'selectors-good.ts');
    const selMissing = join(temp, 'selectors-missing.ts');
    const selBrittle = join(temp, 'selectors-brittle.ts');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, 'Comp.tsx'), '<button data-testid="good-anchor" />\n// <button data-testid="commented-anchor" />\n/* data-testid="block-commented-anchor" */');
    writeFileSync(join(srcDir, 'Comp.test.tsx'), '<button data-testid="test-only-anchor" />');
    writeFileSync(selGood, 'export const SELECTORS = { good: \'[data-testid="good-anchor"]\' }; // svg.lucide-x\n');
    writeFileSync(selMissing, 'export const SELECTORS = { bad: \'[data-testid="test-only-anchor"]\', ghost: \'[data-testid="commented-anchor"]\', block: \'[data-testid="block-commented-anchor"]\' };\n');
    writeFileSync(selBrittle, 'export const SELECTORS = { bad: \'button.flex.h-6.w-6:has(svg.lucide-plus)\', row: \'.cursor-pointer\' };\n');
    const selSyntax = join(temp, 'selectors-syntax.ts');
    writeFileSync(selSyntax, 'export const SELECTORS = { bad: ;;; };\n');
    const good = checkE2eSelectors(selGood, [srcDir]);
    if (!good.ok || good.declaredCount !== 1) throw new Error(`good selectors failed: ${JSON.stringify(good)}`);
    const missing = checkE2eSelectors(selMissing, [srcDir]);
    if (missing.ok || missing.violations.filter((v) => v.rule === 'missing-data-testid').length !== 3) {
      throw new Error(`test-only and commented anchors should fail: ${JSON.stringify(missing)}`);
    }
    const brittle = checkE2eSelectors(selBrittle, [srcDir]);
    if (brittle.ok || !brittle.violations.some((v) => v.rule === 'lucide-svg') || !brittle.violations.some((v) => v.rule === 'tailwind-utility-class')) {
      throw new Error(`brittle selector should fail: ${JSON.stringify(brittle)}`);
    }
    const syntax = checkE2eSelectors(selSyntax, [srcDir]);
    if (syntax.ok || !syntax.violations.some((v) => v.rule === 'selectors-syntax-error')) {
      throw new Error(`syntax error in selectors should fail: ${JSON.stringify(syntax)}`);
    }
    console.log('e2e-selectors-guard --selftest: OK（真实锚点+行尾注释放行 / 测试文件与注释锚点必红 / lucide 与 .cursor-pointer 必红 / 语法错误必红）');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function main() {
  if (process.argv.includes('--selftest')) {
    selftest();
    return;
  }
  const result = checkE2eSelectors();
  if (!result.ok) {
    console.error(`[e2e-selectors-guard] FAIL（已检 ${result.declaredCount} 个锚点 / 产品 ${result.prodTestIdCount} 个 data-testid）：`);
    for (const v of result.violations) console.error(`  ✗ [${v.rule}] ${v.target}`);
    process.exit(1);
  }
  console.log(`[e2e-selectors-guard] OK（${result.declaredCount} 个声明锚点均在 ${result.prodTestIdCount} 个产品 data-testid 中存在，无脆弱选择器）`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
