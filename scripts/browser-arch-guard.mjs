#!/usr/bin/env node
/**
 * browser-arch-guard — 内置浏览器 MCP 架构层级与纯度静态 AST 门禁（契约 205）。
 *
 * 强制守卫规则：
 *   B1 no-scattered-tool-defs  禁止在 src/main/browser/toolDefs/** 之外以字面量声明 *_TOOL_DEF
 *   B2 l0-pure                 L0 纯叶子（toolDefs/**、toolArgSpecs/**、toolSpec.ts、inlineUploadArgs.ts、
 *                              screenshotArgs.ts、emulateArgs.ts、argValidation.ts、toolResult.ts、budget.ts、
 *                              policyRedaction.ts）零非 type-only 的 electron/playwright-core 依赖（含传递边），
 *                              且严禁向 L1/L3 产生 value import 或 export ... from 边（物理断 D7 环）
 *   B3 policy-no-l3            policy.ts / policyValidation.ts / policyGate.ts 对 L3 工具实现零 value import / export from
 *   B4 l3-no-policy            非门禁文件对 ./policy / ./policyValidation / ./policyGate / ./toolPipeline 零 value import
 *   B5 single-write-broker     除 artifactBroker.ts（与只读 O_RDONLY 的 uploadPath.ts）外，src/main/browser/**
 *                              严禁出现任何全族写盘原语（含 open/openSync+write/writeSync、fs/promises.writeFile 等）、
 *                              tmpdir()/os.tmpdir() 与 writeAtomicBinary
 *   (Step 2.5b 将启用 B6 业务层零 isBuiltinHost 扫描)
 *
 * 用法：
 *   node scripts/browser-arch-guard.mjs            # 校验仓库（0 通过 / 1 违规）
 *   node scripts/browser-arch-guard.mjs --selftest # 合成正反例自检（契约 205）
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const BROWSER_DIR = 'src/main/browser';

const L0_FILES = new Set([
  'src/main/browser/toolSpec.ts',
  'src/main/browser/inlineUploadArgs.ts',
  'src/main/browser/screenshotArgs.ts',
  'src/main/browser/emulateArgs.ts',
  'src/main/browser/argValidation.ts',
  'src/main/browser/toolResult.ts',
  'src/main/browser/errorEnvelope.ts',
  'src/main/browser/keyAlias.ts',
  'src/main/browser/budget.ts',
  'src/main/browser/policyRedaction.ts',
]);

const L1_FILES = new Set([
  'src/main/browser/artifactBroker.ts',
  'src/main/browser/toolResponse.ts',
  'src/main/browser/policy.ts',
  'src/main/browser/policyValidation.ts',
  'src/main/browser/policyGate.ts',
  'src/main/browser/toolPipeline.ts',
]);

const POLICY_GATE_FILES = new Set([
  'src/main/browser/policy.ts',
  'src/main/browser/policyValidation.ts',
  'src/main/browser/policyGate.ts',
]);

const POLICY_ALLOWED_CONSUMERS = new Set([
  'src/main/browser/policy.ts',
  'src/main/browser/policyValidation.ts',
  'src/main/browser/policyGate.ts',
  'src/main/browser/browserExecuteGate.ts',
  'src/main/browser/toolPipeline.ts',
  'src/main/browser/BrowserService.ts',
]);

const POLICY_TARGET_FILES = new Set([
  'src/main/browser/policy.ts',
  'src/main/browser/policyValidation.ts',
  'src/main/browser/policyGate.ts',
  'src/main/browser/toolPipeline.ts',
]);

const L3_FILES = new Set([
  'src/main/browser/auditTool.ts',
  'src/main/browser/browserDomTools.ts',
  'src/main/browser/BrowserService.ts',
  'src/main/browser/browserToolRunner.ts',
  'src/main/browser/capabilitiesTool.ts',
  'src/main/browser/consoleTool.ts',
  'src/main/browser/coverageTool.ts',
  'src/main/browser/cssStylesTool.ts',
  'src/main/browser/dataTools.ts',
  'src/main/browser/diagnosticsTool.ts',
  'src/main/browser/downloadTool.ts',
  'src/main/browser/emulateTool.ts',
  'src/main/browser/frameTools.ts',
  'src/main/browser/inlineUpload.ts',
  'src/main/browser/inputTools.ts',
  'src/main/browser/mockTools.ts',
  'src/main/browser/navProbe.ts',
  'src/main/browser/networkTool.ts',
  'src/main/browser/pageEval.ts',
  'src/main/browser/pageTools.ts',
  'src/main/browser/performanceTool.ts',
  'src/main/browser/probePage.ts',
  'src/main/browser/pwDebugCollector.ts',
  'src/main/browser/screencastTool.ts',
  'src/main/browser/screenshotTool.ts',
  'src/main/browser/storageTool.ts',
  'src/main/browser/verifyTool.ts',
  'src/main/browser/visualCompareTool.ts',
]);

const WRITE_BROKER_FILE = 'src/main/browser/artifactBroker.ts';
const READONLY_OPEN_ONLY_FILE = 'src/main/browser/uploadPath.ts';

const FORBIDDEN_WRITE_FS_SYMBOLS = new Set([
  'writeFile',
  'writeFileSync',
  'appendFile',
  'appendFileSync',
  'rename',
  'renameSync',
  'createWriteStream',
  'mkdir',
  'mkdirSync',
  'mkdtemp',
  'mkdtempSync',
  'link',
  'linkSync',
  'copyFile',
  'copyFileSync',
  'cp',
  'cpSync',
  'symlink',
  'symlinkSync',
  'truncate',
  'truncateSync',
  'write',
  'writeSync',
  'writev',
  'writevSync',
]);

const OPEN_FS_SYMBOLS = new Set(['open', 'openSync']);

const FS_MODULE_SPECS = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises']);
const OS_MODULE_SPECS = new Set(['os', 'node:os']);

function isL0File(rel) {
  return (
    L0_FILES.has(rel) ||
    rel.startsWith('src/main/browser/toolDefs/') ||
    rel.startsWith('src/main/browser/toolArgSpecs/')
  );
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function isProductTs(rel) {
  if (!/\.(ts|tsx|mts|cts)$/.test(rel)) return false;
  if (/\.d\.(ts|mts|cts)$/.test(rel)) return false;
  if (/\.(test|spec)\./.test(rel)) return false;
  if (/(^|\/)(__fixtures__|fixtures|node_modules)\//.test(rel)) return false;
  return true;
}

function isTestTs(rel) {
  return /\.(ts|tsx|mts|cts)$/.test(rel) && /\.(test|spec)\./.test(rel);
}

function walkFiles(root, dirRel) {
  const product = [];
  let skippedTests = 0;
  function visit(rel) {
    const abs = path.join(root, rel);
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const child = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules') continue;
        visit(child);
      } else if (ent.isFile()) {
        if (isTestTs(child)) skippedTests++;
        else if (isProductTs(child)) product.push(child);
      }
    }
  }
  visit(dirRel);
  product.sort();
  return { product, skippedTests };
}

function resolveImportTarget(root, fromRel, spec) {
  if (!spec) return { kind: 'unknown', target: spec };
  if (spec === 'electron' || spec.startsWith('electron/')) return { kind: 'pkg', target: 'electron' };
  if (spec === 'playwright-core' || spec.startsWith('playwright-core/')) return { kind: 'pkg', target: 'playwright-core' };
  if (spec.startsWith('@shared/')) {
    return resolveLocalPath(root, `src/shared/${spec.slice('@shared/'.length)}`);
  }
  if (!spec.startsWith('.')) return { kind: 'pkg', target: spec };
  const fromDir = path.posix.dirname(fromRel);
  const joined = path.posix.normalize(path.posix.join(fromDir, spec));
  return resolveLocalPath(root, joined);
}

function resolveLocalPath(root, relNoExt) {
  const candidates = [
    relNoExt,
    `${relNoExt}.ts`,
    `${relNoExt}.tsx`,
    `${relNoExt}.mts`,
    `${relNoExt}.cts`,
    `${relNoExt}/index.ts`,
    `${relNoExt}/index.tsx`,
  ];
  for (const cand of candidates) {
    if (existsSync(path.join(root, cand)) && !cand.endsWith('/')) {
      return { kind: 'file', target: toPosix(cand) };
    }
  }
  return { kind: 'file', target: `${relNoExt}.ts` };
}

function analyzeFile(root, rel) {
  const abs = path.join(root, rel);
  const src = readFileSync(abs, 'utf8');
  const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true);
  const valueEdges = [];
  const toolDefDecls = [];
  const writeViolations = [];
  const fsNamespaces = new Set();
  const osNamespaces = new Set();
  const fsOpenLocals = new Set();
  const fsWriteLocals = new Map();
  const tmpdirLocals = new Set();

  function lineOf(node) {
    return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  }

  function isWriteModeArg(arg) {
    if (!arg) return false;
    const text = arg.getText(sf);
    if (/(?:O_WRONLY|O_RDWR|O_CREAT|O_APPEND|O_TRUNC)/u.test(text)) return true;
    if (ts.isStringLiteral(arg) && /[wa+]/u.test(arg.text)) return true;
    return false;
  }

  function visit(node) {
    // 1. Static import declarations
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      const clause = node.importClause;
      let isTypeOnly = false;
      if (clause) {
        if (clause.isTypeOnly) {
          isTypeOnly = true;
        } else if (
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly)
        ) {
          isTypeOnly = true;
        }
      }
      if (!isTypeOnly) {
        valueEdges.push({
          spec,
          resolved: resolveImportTarget(root, rel, spec),
          line: lineOf(node),
          kind: 'import',
        });

        // Track node:fs / node:fs/promises / node:os bindings for B5
        if (clause && FS_MODULE_SPECS.has(spec)) {
          if (clause.name) fsNamespaces.add(clause.name.text);
          if (clause.namedBindings) {
            if (ts.isNamespaceImport(clause.namedBindings)) {
              fsNamespaces.add(clause.namedBindings.name.text);
            } else if (ts.isNamedImports(clause.namedBindings)) {
              for (const el of clause.namedBindings.elements) {
                if (el.isTypeOnly) continue;
                const orig = el.propertyName ? el.propertyName.text : el.name.text;
                const local = el.name.text;
                if (FORBIDDEN_WRITE_FS_SYMBOLS.has(orig)) {
                  fsWriteLocals.set(local, orig);
                  writeViolations.push({
                    line: lineOf(el),
                    detail: `禁止在 artifactBroker.ts 之外导入写盘原语 ${spec}.${orig}`,
                  });
                } else if (OPEN_FS_SYMBOLS.has(orig)) {
                  fsOpenLocals.add(local);
                  if (rel !== READONLY_OPEN_ONLY_FILE) {
                    writeViolations.push({
                      line: lineOf(el),
                      detail: `禁止在 artifactBroker.ts 之外导入 ${spec}.${orig}（防绕过写盘门禁）`,
                    });
                  }
                } else if (orig === 'promises') {
                  fsNamespaces.add(local);
                }
              }
            }
          }
        }
        if (clause && OS_MODULE_SPECS.has(spec)) {
          if (clause.name) osNamespaces.add(clause.name.text);
          if (clause.namedBindings) {
            if (ts.isNamespaceImport(clause.namedBindings)) {
              osNamespaces.add(clause.namedBindings.name.text);
            } else if (ts.isNamedImports(clause.namedBindings)) {
              for (const el of clause.namedBindings.elements) {
                if (el.isTypeOnly) continue;
                const orig = el.propertyName ? el.propertyName.text : el.name.text;
                const local = el.name.text;
                if (orig === 'tmpdir') {
                  tmpdirLocals.add(local);
                  writeViolations.push({
                    line: lineOf(el),
                    detail: `禁止在 src/main/browser/** 使用 ${spec}.tmpdir()（须统一走 ArtifactBroker 隔离目录）`,
                  });
                }
              }
            }
          }
        }
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            const orig = el.propertyName ? el.propertyName.text : el.name.text;
            if (orig === 'writeAtomicBinary') {
              writeViolations.push({
                line: lineOf(el),
                detail: '禁止引用已废弃的 writeAtomicBinary（请改用 artifactBroker.writeAtomic）',
              });
            }
          }
        }
      }
    }

    // 2. Re-export declarations (`export ... from "..."`) — counted as value edge unless `export type`
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      let isTypeOnly = node.isTypeOnly;
      if (
        !isTypeOnly &&
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        isTypeOnly = true;
      }
      if (!isTypeOnly) {
        valueEdges.push({
          spec: node.moduleSpecifier.text,
          resolved: resolveImportTarget(root, rel, node.moduleSpecifier.text),
          line: lineOf(node),
          kind: 'reexport',
        });
      }
    }

    // 3. Dynamic import() / require() & B5 call/member checks
    if (ts.isCallExpression(node)) {
      const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if ((isDynImport || isRequire) && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
        const spec = node.arguments[0].text;
        valueEdges.push({
          spec,
          resolved: resolveImportTarget(root, rel, spec),
          line: lineOf(node),
          kind: isDynImport ? 'dynamic' : 'require',
        });
        if (FS_MODULE_SPECS.has(spec)) {
          writeViolations.push({
            line: lineOf(node),
            detail: `禁止在 artifactBroker.ts 之外动态加载 ${spec}`,
          });
        }
      }

      // Direct call to writeAtomicBinary or tmpdir or fs open/write
      if (ts.isIdentifier(node.expression)) {
        const id = node.expression.text;
        if (id === 'writeAtomicBinary') {
          writeViolations.push({
            line: lineOf(node),
            detail: '禁止调用已废弃的 writeAtomicBinary（请改用 artifactBroker.writeAtomic）',
          });
        } else if (tmpdirLocals.has(id)) {
          writeViolations.push({
            line: lineOf(node),
            detail: '禁止调用 tmpdir()（请改用 ArtifactBroker 隔离目录）',
          });
        } else if (fsOpenLocals.has(id)) {
          if (rel === READONLY_OPEN_ONLY_FILE) {
            const flagArg = node.arguments[1];
            if (!flagArg || isWriteModeArg(flagArg) || !/O_RDONLY/u.test(flagArg.getText(sf))) {
              writeViolations.push({
                line: lineOf(node),
                detail: `${rel} 中 ${id}() 仅允许显式只读 O_RDONLY`,
              });
            }
          }
        }
      } else if (ts.isPropertyAccessExpression(node.expression)) {
        const prop = node.expression.name.text;
        const recv = node.expression.expression;
        // os.tmpdir()
        if (prop === 'tmpdir' && ts.isIdentifier(recv) && osNamespaces.has(recv.text)) {
          writeViolations.push({
            line: lineOf(node),
            detail: `禁止调用 ${recv.text}.tmpdir()（请改用 ArtifactBroker 隔离目录）`,
          });
        }
        // fs.<writeOp>() / fs.promises.<writeOp>() / fsPromises.<writeOp>()
        const isFsRecv =
          (ts.isIdentifier(recv) && fsNamespaces.has(recv.text)) ||
          (ts.isPropertyAccessExpression(recv) &&
            recv.name.text === 'promises' &&
            ts.isIdentifier(recv.expression) &&
            fsNamespaces.has(recv.expression.text));
        if (isFsRecv && (FORBIDDEN_WRITE_FS_SYMBOLS.has(prop) || OPEN_FS_SYMBOLS.has(prop))) {
          writeViolations.push({
            line: lineOf(node),
            detail: `禁止在 artifactBroker.ts 之外调用写盘原语 ${node.expression.getText(sf)}()`,
          });
        }
      }
    }

    // 4. Scattered *_TOOL_DEF literal declarations (B1) & writeAtomicBinary function decls (B5)
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && /_TOOL_DEF$/.test(decl.name.text) && decl.initializer) {
          toolDefDecls.push({ name: decl.name.text, line: lineOf(decl) });
        }
        if (ts.isIdentifier(decl.name) && decl.name.text === 'writeAtomicBinary') {
          writeViolations.push({
            line: lineOf(decl),
            detail: '禁止声明 writeAtomicBinary（请统一收口至 artifactBroker.writeAtomic）',
          });
        }
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'writeAtomicBinary') {
      writeViolations.push({
        line: lineOf(node),
        detail: '禁止声明 writeAtomicBinary（请统一收口至 artifactBroker.writeAtomic）',
      });
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return { rel, valueEdges, toolDefDecls, writeViolations };
}

export function scanBrowserArch(root = ROOT) {
  const { product, skippedTests } = walkFiles(root, BROWSER_DIR);
  const analysis = new Map();
  for (const rel of product) {
    analysis.set(rel, analyzeFile(root, rel));
  }

  // Also load any local files outside src/main/browser referenced transitively from L0 (e.g., src/main/i18n.ts)
  const extraCache = new Map();
  function getEdges(rel) {
    if (analysis.has(rel)) return analysis.get(rel).valueEdges;
    if (extraCache.has(rel)) return extraCache.get(rel);
    const abs = path.join(root, rel);
    if (!existsSync(abs) || !isProductTs(rel)) {
      extraCache.set(rel, []);
      return [];
    }
    const edges = analyzeFile(root, rel).valueEdges;
    extraCache.set(rel, edges);
    return edges;
  }

  const violations = [];

  for (const rel of product) {
    const info = analysis.get(rel);

    // B1: No scattered *_TOOL_DEF literal declarations outside toolDefs/
    if (!rel.startsWith('src/main/browser/toolDefs/')) {
      for (const decl of info.toolDefDecls) {
        violations.push({
          rule: 'B1',
          file: rel,
          line: decl.line,
          detail: `禁止在 toolDefs/ 外字面量声明 ${decl.name}（请迁入 src/main/browser/toolDefs/ 并在原处仅留 re-export）`,
        });
      }
    }

    // B2: L0 purity (direct L1/L3 edge forbidden + transitive electron/playwright-core forbidden)
    if (isL0File(rel)) {
      for (const edge of info.valueEdges) {
        if (edge.resolved.kind === 'file') {
          if (L1_FILES.has(edge.resolved.target) || L3_FILES.has(edge.resolved.target)) {
            violations.push({
              rule: 'B2',
              file: rel,
              line: edge.line,
              detail: `L0 纯叶子禁止 ${edge.kind} 上层模块 ${edge.resolved.target}`,
            });
          }
        }
      }

      // BFS transitive check for electron / playwright-core
      const visited = new Set([rel]);
      const queue = [{ node: rel, trail: [rel], firstLine: 0 }];
      while (queue.length > 0) {
        const { node, trail, firstLine } = queue.shift();
        for (const edge of getEdges(node)) {
          const line = firstLine || edge.line;
          if (edge.resolved.kind === 'pkg' && (edge.resolved.target === 'electron' || edge.resolved.target === 'playwright-core')) {
            violations.push({
              rule: 'B2',
              file: rel,
              line,
              detail: `L0 纯叶子存在非 type-only 的 ${edge.resolved.target} 依赖链：${[...trail, edge.resolved.target].join(' -> ')}`,
            });
            continue;
          }
          if (edge.resolved.kind === 'file' && !visited.has(edge.resolved.target)) {
            visited.add(edge.resolved.target);
            queue.push({ node: edge.resolved.target, trail: [...trail, edge.resolved.target], firstLine: line });
          }
        }
      }
    }

    // B3: policy.ts / policyValidation.ts / policyGate.ts must not value-import L3
    if (POLICY_GATE_FILES.has(rel)) {
      for (const edge of info.valueEdges) {
        if (edge.resolved.kind === 'file' && L3_FILES.has(edge.resolved.target)) {
          violations.push({
            rule: 'B3',
            file: rel,
            line: edge.line,
            detail: `策略层禁止 ${edge.kind} L3 工具实现 ${edge.resolved.target}`,
          });
        }
      }
    }

    // B4: Non-gate browser files must not value-import ./policy / ./policyValidation / ./policyGate / ./toolPipeline
    if (!POLICY_ALLOWED_CONSUMERS.has(rel)) {
      for (const edge of info.valueEdges) {
        if (edge.resolved.kind === 'file' && POLICY_TARGET_FILES.has(edge.resolved.target)) {
          violations.push({
            rule: 'B4',
            file: rel,
            line: edge.line,
            detail: `非门禁模块禁止 ${edge.kind} ${edge.resolved.target}（请直接依赖 L0 叶子）`,
          });
        }
      }
    }

    // B5: Single write broker — no fs write primitives / tmpdir / writeAtomicBinary outside artifactBroker.ts
    if (rel !== WRITE_BROKER_FILE) {
      for (const wv of info.writeViolations) {
        violations.push({
          rule: 'B5',
          file: rel,
          line: wv.line,
          detail: wv.detail,
        });
      }
    }
  }

  return { scanned: product.length, skippedTests, violations };
}

function runSelftest() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'cs-browser-arch-guard-'));
  try {
    const write = (rel, content) => {
      const abs = path.join(tmp, rel);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    };

    // 1. Clean positive fixture
    write('src/main/browser/toolDefs/index.ts', 'export const FOO_TOOL_DEF = { name: "foo", tier: "read" };\n');
    write('src/main/browser/toolSpec.ts', 'export { FOO_TOOL_DEF } from "./toolDefs/index";\n');
    write('src/main/browser/toolResult.ts', 'export interface PageToolResult { text: string }\n');
    write('src/main/browser/artifactBroker.ts', 'import type { PageToolResult } from "./toolResult";\nexport const writeArt = (r: PageToolResult) => r;\n');
    write('src/main/browser/policy.ts', 'import { FOO_TOOL_DEF } from "./toolSpec";\nexport const TOOLS = [FOO_TOOL_DEF];\n');
    write('src/main/browser/consoleTool.ts', 'import type { PageToolResult } from "./toolResult";\nexport const run = (r: PageToolResult) => r;\n');
    write('src/main/browser/consoleTool.test.ts', 'import { TOOLS } from "./policy";\nexport const t = TOOLS;\n');

    const clean = scanBrowserArch(tmp);
    if (clean.violations.length !== 0 || clean.skippedTests !== 1) {
      throw new Error(`selftest positive case failed: ${JSON.stringify(clean)}`);
    }

    // 2. Negative B1: scattered *_TOOL_DEF literal outside toolDefs/
    write('src/main/browser/consoleTool.ts', 'export const BAD_TOOL_DEF = { name: "bad" };\n');
    const b1 = scanBrowserArch(tmp);
    if (!b1.violations.some((v) => v.rule === 'B1')) {
      throw new Error(`selftest B1 counterexample not caught: ${JSON.stringify(b1)}`);
    }
    write('src/main/browser/consoleTool.ts', 'export const ok = 1;\n');

    // 3. Negative B2a: L0 re-exporting L1 (D7 cycle trap)
    write('src/main/browser/toolResult.ts', 'export { writeArt } from "./artifactBroker";\n');
    const b2a = scanBrowserArch(tmp);
    if (!b2a.violations.some((v) => v.rule === 'B2' && v.detail.includes('artifactBroker'))) {
      throw new Error(`selftest B2 L0->L1 re-export not caught: ${JSON.stringify(b2a)}`);
    }

    // 4. Negative B2b: L0 transitive electron dependency
    write('src/main/browser/helperTransit.ts', 'import { app } from "electron";\nexport const p = app.getPath("userData");\n');
    write('src/main/browser/toolResult.ts', 'import { p } from "./helperTransit";\nexport const x = p;\n');
    const b2b = scanBrowserArch(tmp);
    if (!b2b.violations.some((v) => v.rule === 'B2' && v.detail.includes('electron'))) {
      throw new Error(`selftest B2 transitive electron not caught: ${JSON.stringify(b2b)}`);
    }
    write('src/main/browser/toolResult.ts', 'export const ok = 1;\n');
    rmSync(path.join(tmp, 'src/main/browser/helperTransit.ts'), { force: true });

    // 5. Negative B3: policy.ts value-importing L3
    write('src/main/browser/auditTool.ts', 'export const validateAudit = () => undefined;\n');
    write('src/main/browser/policy.ts', 'import { validateAudit } from "./auditTool";\nexport const v = validateAudit;\n');
    const b3 = scanBrowserArch(tmp);
    if (!b3.violations.some((v) => v.rule === 'B3')) {
      throw new Error(`selftest B3 counterexample not caught: ${JSON.stringify(b3)}`);
    }
    write('src/main/browser/policy.ts', 'export const TOOLS = [];\n');

    // 6. Negative B4: L3 value-importing ./policy
    write('src/main/browser/consoleTool.ts', 'import { TOOLS } from "./policy";\nexport const x = TOOLS;\n');
    const b4 = scanBrowserArch(tmp);
    if (!b4.violations.some((v) => v.rule === 'B4')) {
      throw new Error(`selftest B4 counterexample not caught: ${JSON.stringify(b4)}`);
    }
    write('src/main/browser/consoleTool.ts', 'export const ok = 1;\n');

    // 7. Negative B5a: openSync + writeSync bypass in L3 tool
    write('src/main/browser/consoleTool.ts', 'import { openSync, writeSync } from "node:fs";\nexport const f = () => { const fd = openSync("/tmp/x", "wx"); writeSync(fd, "hi"); };\n');
    const b5a = scanBrowserArch(tmp);
    if (!b5a.violations.some((v) => v.rule === 'B5' && v.detail.includes('openSync'))) {
      throw new Error(`selftest B5a openSync+writeSync counterexample not caught: ${JSON.stringify(b5a)}`);
    }

    // 8. Negative B5b: fs/promises.writeFile (named & namespace)
    write('src/main/browser/consoleTool.ts', 'import * as fsp from "node:fs/promises";\nexport const f = () => fsp.writeFile("/tmp/x", "hi");\n');
    const b5b = scanBrowserArch(tmp);
    if (!b5b.violations.some((v) => v.rule === 'B5' && v.detail.includes('writeFile'))) {
      throw new Error(`selftest B5b fs/promises.writeFile counterexample not caught: ${JSON.stringify(b5b)}`);
    }

    // 9. Negative B5c: os.tmpdir() & writeAtomicBinary
    write('src/main/browser/consoleTool.ts', 'import * as os from "node:os";\nexport const p = () => os.tmpdir();\n');
    const b5c = scanBrowserArch(tmp);
    if (!b5c.violations.some((v) => v.rule === 'B5' && v.detail.includes('tmpdir'))) {
      throw new Error(`selftest B5c os.tmpdir counterexample not caught: ${JSON.stringify(b5c)}`);
    }
    write('src/main/browser/consoleTool.ts', 'export function writeAtomicBinary() {}\n');
    const b5d = scanBrowserArch(tmp);
    if (!b5d.violations.some((v) => v.rule === 'B5' && v.detail.includes('writeAtomicBinary'))) {
      throw new Error(`selftest B5d writeAtomicBinary counterexample not caught: ${JSON.stringify(b5d)}`);
    }

    // 10. Positive B5e: uploadPath.ts read-only openSync(O_RDONLY) allowed, write-mode rejected
    write('src/main/browser/consoleTool.ts', 'export const ok = 1;\n');
    write('src/main/browser/uploadPath.ts', 'import { constants, openSync } from "node:fs";\nexport const r = (p: string) => openSync(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));\n');
    const b5eOk = scanBrowserArch(tmp);
    if (b5eOk.violations.length !== 0) {
      throw new Error(`selftest B5e uploadPath O_RDONLY false positive: ${JSON.stringify(b5eOk)}`);
    }
    write('src/main/browser/uploadPath.ts', 'import { constants, openSync } from "node:fs";\nexport const r = (p: string) => openSync(p, constants.O_WRONLY | constants.O_CREAT);\n');
    const b5eBad = scanBrowserArch(tmp);
    if (!b5eBad.violations.some((v) => v.rule === 'B5')) {
      throw new Error(`selftest B5e uploadPath O_WRONLY not caught: ${JSON.stringify(b5eBad)}`);
    }

    console.log('[browser-arch-guard] selftest OK (positive + B1/B2-reexport/B2-transitive-electron/B3/B4/B5-openSync+writeSync/B5-fsp.writeFile/B5-tmpdir/B5-writeAtomicBinary/B5-uploadPath-readonly verified)');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function main() {
  if (process.argv.includes('--selftest')) {
    runSelftest();
    return;
  }
  const { scanned, skippedTests, violations } = scanBrowserArch(ROOT);
  if (violations.length > 0) {
    console.error(`[browser-arch-guard] FAIL: ${violations.length} 条架构违规（扫描 ${scanned} 个生产文件，跳过测试 ${skippedTests} 个）：`);
    for (const v of violations) {
      console.error(`  [${v.rule}] ${v.file}:${v.line} — ${v.detail}`);
    }
    process.exit(1);
  }
  console.log(`[browser-arch-guard] OK：扫描 ${scanned} 个生产文件（跳过测试 ${skippedTests} 个）；B1/B2/B3/B4/B5 违规 0 条`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
