// @vitest-environment node
/**
 * CodeMirror 语法高亮映射与主题选择器回归守卫（CM_HIGHLIGHT / CM_THEME）
 *
 * 根因防护：
 *  1) 此前 CM_HIGHLIGHT 把 tags.definition(tags.variableName) / tags.name 误映射到亮蓝 --code-title；
 *  2) 此前容器/继承标签（quote / heading / link / meta / special(string) / content）顺序错位，
 *     导致 Markdown 列表/引用/链接及 JS 模板插值内部子 token 高亮被祖先继承类覆写；
 *  3) 此前 .cm-matchingBracket 特异性 (0,2,0) 低于 @codemirror/language 内置 baseTheme (0,3,0)；
 *  4) 此前 .cm-searchMatch .cm-selectionMatch 未清除 outline 导致双框叠加；
 *  5) 此前 .cm-button / .cm-panels 受 &light baseTheme background-image / color: black 泄露影响；
 *  6) 此前 .cm-tooltip-autocomplete 选中态在纯白肤误用暖米色 --accent-soft（契约 648）。
 */
import { markdown } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import { type Parser } from '@lezer/common';
import { highlightTree } from '@lezer/highlight';
import { beforeAll, describe, expect, it } from 'vitest';

import { CM_HIGHLIGHT, CM_THEME } from './filePreviewCodeMirror';

type LangExt = 'js' | 'ts' | 'tsx' | 'json' | 'md' | 'css' | 'html' | 'py' | 'rs' | 'yaml' | 'cpp' | 'sql' | 'go' | 'sh';

const parsers = new Map<LangExt, Parser>();
let mdWithCodeParser: Parser;

beforeAll(async () => {
  const exts: LangExt[] = ['js', 'ts', 'tsx', 'json', 'md', 'css', 'html', 'py', 'rs', 'yaml', 'cpp', 'sql', 'go', 'sh'];
  for (const ext of exts) {
    const desc = languages.find((l) => l.extensions.includes(ext));
    if (!desc) throw new Error(`language-data missing extension: ${ext}`);
    const support = await desc.load();
    parsers.set(ext, support.language.parser);
  }
  // 预加载 JS 后构造支持嵌套代码块解析的 Markdown parser（与运行时一致）
  mdWithCodeParser = markdown({ codeLanguages: languages }).language.parser;
});

interface CssRule {
  className: string;
  order: number;
  decls: Map<string, string>;
}

/** 解析 HighlightStyle.module.getRules() 中每条单类规则的声明与样式表顺序（末尾胜出级联）。 */
function parseHighlightRules(): Map<string, CssRule> {
  const raw = CM_HIGHLIGHT.module?.getRules() ?? '';
  const map = new Map<string, CssRule>();
  const ruleRe = /\.([^\s.{},]+)\s*\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  let order = 0;
  while ((m = ruleRe.exec(raw)) !== null) {
    const className = m[1]!;
    const decls = new Map<string, string>();
    for (const part of (m[2] ?? '').split(';')) {
      const colon = part.indexOf(':');
      if (colon < 0) continue;
      decls.set(part.slice(0, colon).trim().toLowerCase(), part.slice(colon + 1).trim());
    }
    map.set(className, { className, order: order++, decls });
  }
  return map;
}

const HL_RULES = parseHighlightRules();

function highlightSpans(code: string, parser: Parser): Array<{ from: number; to: number; classes: string[] }> {
  const tree = parser.parse(code);
  const spans: Array<{ from: number; to: number; classes: string[] }> = [];
  highlightTree(tree, CM_HIGHLIGHT, (from, to, cls) => {
    spans.push({ from, to, classes: cls.split(/\s+/).filter(Boolean) });
  });
  return spans;
}

function resolveRangeStyle(code: string, parser: Parser, idx: number, end: number, expectToken: boolean): Map<string, string> {
  const matched = highlightSpans(code, parser).filter((s) => s.from <= idx && s.to >= end);
  if (expectToken && matched.length === 0) {
    throw new Error(`no highlight span covers ${JSON.stringify(code.slice(idx, end))} [${idx},${end})`);
  }
  const rules: CssRule[] = [];
  for (const span of matched) {
    for (const cls of span.classes) {
      const r = HL_RULES.get(cls);
      if (r) rules.push(r);
    }
  }
  rules.sort((a, b) => a.order - b.order);
  const out = new Map<string, string>();
  for (const r of rules) for (const [k, v] of r.decls) out.set(k, v);
  return out;
}

function findOffset(code: string, snippet: string, occurrence = 1, context?: string): [number, number] {
  if (context !== undefined) {
    const ctxIdx = code.indexOf(context);
    if (ctxIdx < 0) throw new Error(`context not found: ${JSON.stringify(context)}`);
    const rel = context.indexOf(snippet);
    if (rel < 0) throw new Error(`snippet not in context: ${JSON.stringify(snippet)} not in ${JSON.stringify(context)}`);
    return [ctxIdx + rel, ctxIdx + rel + snippet.length];
  }
  let idx = -1;
  let from = 0;
  for (let i = 0; i < occurrence; i++) {
    idx = code.indexOf(snippet, from);
    if (idx < 0) throw new Error(`snippet #${occurrence} not found: ${JSON.stringify(snippet)}`);
    from = idx + 1;
  }
  return [idx, idx + snippet.length];
}

function styleAt(
  code: string,
  snippet: string,
  extOrParser: LangExt | Parser,
  opts: { occurrence?: number; context?: string; expectToken?: boolean } = {},
): Map<string, string> {
  const parser = typeof extOrParser === 'string' ? parsers.get(extOrParser)! : extOrParser;
  const [idx, end] = findOffset(code, snippet, opts.occurrence ?? 1, opts.context);
  return resolveRangeStyle(code, parser, idx, end, opts.expectToken ?? true);
}

function colorAt(
  code: string,
  snippet: string,
  extOrParser: LangExt | Parser,
  opts: { occurrence?: number; context?: string; expectToken?: boolean } = {},
): string {
  return styleAt(code, snippet, extOrParser, opts).get('color') ?? 'var(--ink)';
}

/** 解析 CM_THEME 中每条 CSS 规则块（跳过字符串内花括号/逗号/分号），按精确尾部选择器查询声明。 */
function parseThemeRules(): Array<{ selectors: string[]; decls: Map<string, string> }> {
  const ext = CM_THEME as unknown as Array<{ value?: { getRules?: () => string } }>;
  const raw = ext.map((e) => e?.value?.getRules?.() ?? '').join('\n');
  const out: Array<{ selectors: string[]; decls: Map<string, string> }> = [];
  let i = 0;
  let hs = 0;
  let quote: string | null = null;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === '\\' && i + 1 < raw.length) i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{') {
      const header = raw.slice(hs, i).trim();
      let depth = 1;
      let j = i + 1;
      let q2: string | null = null;
      while (j < raw.length && depth > 0) {
        const cj = raw[j]!;
        if (q2) {
          if (cj === '\\' && j + 1 < raw.length) j++;
          else if (cj === q2) q2 = null;
        } else if (cj === '"' || cj === "'") {
          q2 = cj;
        } else if (cj === '{') depth++;
        else if (cj === '}') depth--;
        j++;
      }
      const body = raw.slice(i + 1, j - 1);
      const selectors: string[] = [];
      let sc = '';
      let par = 0;
      let brk = 0;
      let q3: string | null = null;
      for (let k = 0; k < header.length; k++) {
        const ck = header[k]!;
        if (q3) {
          sc += ck;
          if (ck === '\\' && k + 1 < header.length) sc += header[++k]!;
          else if (ck === q3) q3 = null;
        } else if (ck === '"' || ck === "'") {
          q3 = ck;
          sc += ck;
        } else if (ck === '(') {
          par++;
          sc += ck;
        } else if (ck === ')') {
          par = Math.max(0, par - 1);
          sc += ck;
        } else if (ck === '[') {
          brk++;
          sc += ck;
        } else if (ck === ']') {
          brk = Math.max(0, brk - 1);
          sc += ck;
        } else if (ck === ',' && par === 0 && brk === 0) {
          if (sc.trim()) selectors.push(sc.trim());
          sc = '';
        } else {
          sc += ck;
        }
      }
      if (sc.trim()) selectors.push(sc.trim());

      const decls = new Map<string, string>();
      let dc = '';
      let dpar = 0;
      let q4: string | null = null;
      const flush = (): void => {
        const colon = dc.indexOf(':');
        if (colon > 0) decls.set(dc.slice(0, colon).trim().toLowerCase(), dc.slice(colon + 1).trim());
        dc = '';
      };
      for (let k = 0; k < body.length; k++) {
        const ck = body[k]!;
        if (q4) {
          dc += ck;
          if (ck === '\\' && k + 1 < body.length) dc += body[++k]!;
          else if (ck === q4) q4 = null;
        } else if (ck === '"' || ck === "'") {
          q4 = ck;
          dc += ck;
        } else if (ck === '(') {
          dpar++;
          dc += ck;
        } else if (ck === ')') {
          dpar = Math.max(0, dpar - 1);
          dc += ck;
        } else if (ck === ';' && dpar === 0) {
          flush();
        } else {
          dc += ck;
        }
      }
      flush();
      out.push({ selectors, decls });
      i = j;
      hs = j;
      continue;
    }
    i++;
  }
  return out;
}

/** 剥离 style-mod 生成的首个私有 scope class（如 `.ͼo`），按完整选择器精确匹配，防 `.cm-selectionMatch` 误命 `.cm-searchMatch .cm-selectionMatch`。 */
function getThemeDecls(exactSelector: string): Map<string, string> {
  const rules = parseThemeRules();
  const merged = new Map<string, string>();
  let found = false;
  for (const r of rules) {
    if (
      r.selectors.some((s) => {
        const stripped = s.replace(/^\.[^\s.:[]+/, '').trim();
        return stripped === exactSelector;
      })
    ) {
      found = true;
      for (const [k, v] of r.decls) merged.set(k, v);
    }
  }
  if (!found) throw new Error(`CM_THEME rule not found matching exact selector: ${exactSelector}`);
  return merged;
}

describe('CM_HIGHLIGHT 语义色映射（highlightTree 真实级联）', () => {
  const sampleJs = [
    "import NProgress from 'nprogress'",
    "import { redirectToLogin, logout } from '../auth/auth'",
    '// 中文注释应保持正体苔绿',
    'let _inWhiteList = false',
    'export function getInWhiteList() {',
    '  return _inWhiteList',
    '}',
    'function setInWhiteList(paramVal) {',
    '  setResourceInWhiteList(paramVal)',
    '  const cfg = { retryCount: 42 }',
    '  const msg = `hi ${obj.run(/ab/g)} \\n`',
    '  return cfg.retryCount',
    '}',
  ].join('\n');

  it('导入标识符、变量声明/引用与形参声明/引用均回归主墨 --ink', () => {
    expect(colorAt(sampleJs, 'NProgress', 'js')).toBe('var(--ink)');
    expect(colorAt(sampleJs, 'redirectToLogin', 'js')).toBe('var(--ink)');
    expect(colorAt(sampleJs, 'logout', 'js')).toBe('var(--ink)');
    expect(colorAt(sampleJs, '_inWhiteList', 'js', { occurrence: 1 })).toBe('var(--ink)');
    expect(colorAt(sampleJs, '_inWhiteList', 'js', { occurrence: 2 })).toBe('var(--ink)');
    expect(colorAt(sampleJs, 'paramVal', 'js', { occurrence: 1 })).toBe('var(--ink)');
    expect(colorAt(sampleJs, 'paramVal', 'js', { occurrence: 2 })).toBe('var(--ink)');
    expect(colorAt(sampleJs, 'cfg', 'js', { occurrence: 1 })).toBe('var(--ink)');
    expect(colorAt(sampleJs, 'cfg', 'js', { occurrence: 2 })).toBe('var(--ink)');
    expect(colorAt(sampleJs, 'obj', 'js')).toBe('var(--ink)');
  });

  it('函数声明、普通调用与方法调用（obj.run）落入 --code-title 香槟金', () => {
    expect(colorAt(sampleJs, 'getInWhiteList', 'js')).toBe('var(--code-title)');
    expect(colorAt(sampleJs, 'setInWhiteList', 'js')).toBe('var(--code-title)');
    expect(colorAt(sampleJs, 'setResourceInWhiteList', 'js')).toBe('var(--code-title)');
    expect(colorAt(sampleJs, 'run', 'js')).toBe('var(--code-title)');
  });

  it('模板字符串插值内部不被外层 special(string) 洗白', () => {
    expect(colorAt(sampleJs, 'hi ', 'js', { context: '`hi ${obj.run(/ab/g)} \\n`' })).toBe('var(--code-string)');
    expect(colorAt(sampleJs, '${', 'js', { context: '`hi ${obj.run(/ab/g)} \\n`' })).toBe('var(--code-keyword)');
    expect(colorAt(sampleJs, 'obj', 'js', { context: '`hi ${obj.run(/ab/g)} \\n`' })).toBe('var(--ink)');
    expect(colorAt(sampleJs, '.', 'js', { context: 'obj.run' })).toBe('var(--code-punct)');
    expect(colorAt(sampleJs, 'run', 'js', { context: 'obj.run' })).toBe('var(--code-title)');
    expect(colorAt(sampleJs, '/ab/g', 'js', { context: '`hi ${obj.run(/ab/g)} \\n`' })).toBe('var(--code-string)');
  });

  it('控制流/模块关键字与声明关键字分层着色，对象属性声明与引用均走 --code-attr', () => {
    expect(colorAt(sampleJs, 'import', 'js', { occurrence: 1 })).toBe('var(--code-control)');
    expect(colorAt(sampleJs, 'from', 'js')).toBe('var(--code-control)');
    expect(colorAt(sampleJs, 'export', 'js')).toBe('var(--code-control)');
    expect(colorAt(sampleJs, 'return', 'js', { occurrence: 1 })).toBe('var(--code-control)');
    expect(colorAt(sampleJs, 'let', 'js')).toBe('var(--code-keyword)');
    expect(colorAt(sampleJs, 'function', 'js', { occurrence: 1 })).toBe('var(--code-keyword)');
    expect(colorAt(sampleJs, 'false', 'js')).toBe('var(--code-keyword)');
    expect(colorAt(sampleJs, 'retryCount', 'js', { occurrence: 1 })).toBe('var(--code-attr)');
    expect(colorAt(sampleJs, 'retryCount', 'js', { occurrence: 2 })).toBe('var(--code-attr)');
  });

  it('注释走 --code-comment 且正体不斜，字符串/数字/转义各归其位', () => {
    const commentStyle = styleAt(sampleJs, '// 中文注释应保持正体苔绿', 'js');
    expect(commentStyle.get('color')).toBe('var(--code-comment)');
    expect(commentStyle.get('font-style')).not.toBe('italic');

    expect(colorAt(sampleJs, "'nprogress'", 'js')).toBe('var(--code-string)');
    expect(colorAt(sampleJs, '42', 'js')).toBe('var(--code-number)');
    expect(colorAt(sampleJs, '\\n', 'js')).toBe('var(--code-title)');
  });

  it('Markdown 列表 / 引用 / 链接 / 嵌套 JS 围栏代码块 / 分隔线均保留子 token 语义色', () => {
    const sampleMd = [
      '# Title',
      '- item `listCode` \\* [label](https://example.com "tip")',
      '- ```',
      '  plainBlock',
      '  ```',
      '> quote `quoteCode` [ql](https://q.example.com)',
      '> # QuoteHeading',
      '> ```js',
      '> export function fencedFn() { return 1 }',
      '> ```',
      '---',
    ].join('\n');

    const h1 = styleAt(sampleMd, 'Title', mdWithCodeParser);
    expect(h1.get('color')).toBe('var(--code-title)');
    expect(h1.get('font-weight')).toBe('600');

    expect(colorAt(sampleMd, 'listCode', mdWithCodeParser)).toBe('var(--code-string)');
    expect(colorAt(sampleMd, '`', mdWithCodeParser, { context: '`listCode`' })).toBe('var(--code-punct)');
    expect(colorAt(sampleMd, '\\*', mdWithCodeParser)).toBe('var(--code-title)');
    expect(colorAt(sampleMd, 'label', mdWithCodeParser)).toBe('var(--code-type)');
    expect(styleAt(sampleMd, 'label', mdWithCodeParser).get('text-decoration')).not.toBe('underline');
    const urlStyle = styleAt(sampleMd, 'https://example.com', mdWithCodeParser);
    expect(urlStyle.get('color')).toBe('var(--code-type)');
    expect(urlStyle.get('text-decoration')).toBe('underline');
    expect(colorAt(sampleMd, '"tip"', mdWithCodeParser)).toBe('var(--code-string)');
    expect(colorAt(sampleMd, '[', mdWithCodeParser, { occurrence: 1 })).toBe('var(--code-punct)');
    expect(colorAt(sampleMd, 'plainBlock', mdWithCodeParser)).toBe('var(--code-string)');

    expect(colorAt(sampleMd, 'quote ', mdWithCodeParser)).toBe('var(--code-comment)');
    expect(colorAt(sampleMd, '>', mdWithCodeParser, { occurrence: 1 })).toBe('var(--code-punct)');
    expect(colorAt(sampleMd, 'quoteCode', mdWithCodeParser)).toBe('var(--code-string)');
    expect(colorAt(sampleMd, 'ql', mdWithCodeParser)).toBe('var(--code-type)');
    expect(styleAt(sampleMd, 'QuoteHeading', mdWithCodeParser).get('color')).toBe('var(--code-title)');

    // 引用块内嵌套 JS 围栏代码块不被 Blockquote 的 quote 标签洗成注释绿
    expect(colorAt(sampleMd, 'export', mdWithCodeParser)).toBe('var(--code-control)');
    expect(colorAt(sampleMd, 'function', mdWithCodeParser)).toBe('var(--code-keyword)');
    expect(colorAt(sampleMd, 'fencedFn', mdWithCodeParser)).toBe('var(--code-title)');
    expect(colorAt(sampleMd, '1', mdWithCodeParser)).toBe('var(--code-number)');

    expect(colorAt(sampleMd, '---', mdWithCodeParser)).toBe('var(--code-punct)');
  });

  it('TSX / JSON / CSS / HTML / Python / Rust / YAML / C++ / SQL / Go / Shell 均正确分层', () => {
    const sampleTsx = 'interface PermConfig { ok: boolean }\nconst el = <ActionBar className="top"><div /></ActionBar>';
    expect(colorAt(sampleTsx, 'PermConfig', 'tsx')).toBe('var(--code-type)');
    expect(colorAt(sampleTsx, 'boolean', 'tsx')).toBe('var(--code-type)');
    expect(colorAt(sampleTsx, 'ActionBar', 'tsx')).toBe('var(--code-type)');
    expect(colorAt(sampleTsx, 'div', 'tsx')).toBe('var(--code-keyword)');
    expect(colorAt(sampleTsx, 'className', 'tsx')).toBe('var(--code-attr)');
    expect(colorAt(sampleTsx, '"top"', 'tsx')).toBe('var(--code-string)');

    const sampleJson = '{ "theme": "cyberslots", "size": 13, "comfortable": true, "strict": false, "fallback": null }';
    expect(colorAt(sampleJson, '"theme"', 'json')).toBe('var(--code-attr)');
    expect(colorAt(sampleJson, '"cyberslots"', 'json')).toBe('var(--code-string)');
    expect(colorAt(sampleJson, '13', 'json')).toBe('var(--code-number)');
    expect(colorAt(sampleJson, 'true', 'json')).toBe('var(--code-keyword)');
    expect(colorAt(sampleJson, 'false', 'json')).toBe('var(--code-keyword)');
    expect(colorAt(sampleJson, 'null', 'json')).toBe('var(--code-keyword)');

    const sampleCss = '.card { color: #fff; font-size: 13px; }';
    expect(colorAt(sampleCss, 'card', 'css')).toBe('var(--code-type)');
    expect(colorAt(sampleCss, 'color', 'css')).toBe('var(--code-attr)');
    expect(colorAt(sampleCss, '13', 'css')).toBe('var(--code-number)');
    expect(colorAt(sampleCss, 'px', 'css')).toBe('var(--code-number)');

    const sampleHtml = '<!DOCTYPE html><div class="a">hi</div>';
    expect(colorAt(sampleHtml, '<!DOCTYPE html>', 'html')).toBe('var(--code-punct)');
    expect(colorAt(sampleHtml, 'div', 'html')).toBe('var(--code-type)');
    expect(colorAt(sampleHtml, 'class', 'html')).toBe('var(--code-attr)');
    expect(colorAt(sampleHtml, '"a"', 'html')).toBe('var(--code-string)');
    expect(colorAt(sampleHtml, 'hi', 'html', { expectToken: false })).toBe('var(--ink)');

    const samplePy = 'from os import path\nasync def run():\n  await work()\n';
    expect(colorAt(samplePy, 'import', 'py')).toBe('var(--code-control)');
    expect(colorAt(samplePy, 'await', 'py')).toBe('var(--code-control)');
    expect(colorAt(samplePy, 'def', 'py')).toBe('var(--code-keyword)');
    expect(colorAt(samplePy, 'run', 'py')).toBe('var(--code-title)');
    expect(colorAt(samplePy, 'work', 'py')).toBe('var(--code-title)');

    const sampleRs = '#[derive(Debug)]\nfn main() { let count = 1; }';
    expect(colorAt(sampleRs, '#', 'rs')).toBe('var(--code-punct)');
    expect(colorAt(sampleRs, 'fn', 'rs')).toBe('var(--code-keyword)');
    expect(colorAt(sampleRs, 'main', 'rs')).toBe('var(--code-title)');
    expect(colorAt(sampleRs, 'count', 'rs')).toBe('var(--ink)');
    expect(colorAt(sampleRs, '1', 'rs')).toBe('var(--code-number)');

    const sampleYaml = '---\nname: cyberslots\n';
    expect(colorAt(sampleYaml, '---', 'yaml')).toBe('var(--code-punct)');
    expect(colorAt(sampleYaml, 'name', 'yaml')).toBe('var(--code-attr)');
    expect(colorAt(sampleYaml, 'cyberslots', 'yaml', { expectToken: false })).toBe('var(--ink)');

    const sampleCpp = '#include <stdio.h>\nint add(int a) { return a + 1; }';
    expect(colorAt(sampleCpp, '#include', 'cpp')).toBe('var(--code-punct)');
    expect(colorAt(sampleCpp, '<stdio.h>', 'cpp')).toBe('var(--code-string)');
    expect(colorAt(sampleCpp, 'add', 'cpp')).toBe('var(--code-title)');
    expect(colorAt(sampleCpp, 'return', 'cpp')).toBe('var(--code-control)');

    const sampleSql = 'SELECT id FROM users WHERE count > 0;';
    expect(colorAt(sampleSql, 'SELECT', 'sql')).toBe('var(--code-keyword)');
    expect(colorAt(sampleSql, '0', 'sql')).toBe('var(--code-number)');

    const sampleGo = 'package main\nfunc run() int { return 7 }';
    expect(colorAt(sampleGo, 'package', 'go')).toBe('var(--code-control)');
    expect(colorAt(sampleGo, 'func', 'go')).toBe('var(--code-keyword)');
    expect(colorAt(sampleGo, 'run', 'go')).toBe('var(--code-title)');
    expect(colorAt(sampleGo, '7', 'go')).toBe('var(--code-number)');

    const sampleSh = 'echo "hello" # note';
    expect(colorAt(sampleSh, '"hello"', 'sh')).toBe('var(--code-string)');
    expect(colorAt(sampleSh, '# note', 'sh')).toBe('var(--code-comment)');
  });
});

describe('CM_THEME 选择器特异性与 baseTheme 防泄露守卫', () => {
  it('括号匹配压过 @codemirror/language baseTheme 且无双outline/light主题泄露', () => {
    expect(getThemeDecls('.cm-focused .cm-matchingBracket').get('background-color')).toBe('var(--code-bracket-bg)');
    expect(getThemeDecls('.cm-focused .cm-nonmatchingBracket').get('background-color')).toBe('transparent');
    expect(getThemeDecls('.cm-focused .cm-nonmatchingBracket').get('outline')).toBe('1px solid var(--err)');
    expect(getThemeDecls('.cm-lineNumbers .cm-activeLineGutter').get('color')).toBe('var(--ink)');

    // 搜索匹配与选中词高亮基础规则 & 防双层 1px outline 叠加
    expect(getThemeDecls('.cm-searchMatch').get('background-color')).toBe('var(--code-match-bg)');
    expect(getThemeDecls('.cm-searchMatch.cm-searchMatch-selected').get('background-color')).toBe('var(--code-match-current-bg)');
    expect(getThemeDecls('.cm-selectionMatch').get('background-color')).toBe('var(--code-selection-match-bg)');
    const nestedSelMatch = getThemeDecls('.cm-searchMatch .cm-selectionMatch');
    expect(nestedSelMatch.get('background-color')).toBe('transparent');
    expect(nestedSelMatch.get('outline')).toBe('none');

    // 防 .cm-searchMatch-selected 与 .cm-selected-mark 双重叠亮
    expect(getThemeDecls('.cm-searchMatch-selected .cm-selected-mark').get('background-color')).toBe('transparent');

    // 防 &light baseTheme 泄露 black text / light-gray linear-gradient / tooltip border / specialChar red / snippet / arrow
    const panels = getThemeDecls('.cm-panels');
    expect(panels.get('color')).toBe('var(--ink)');
    expect(panels.get('border')).toBe('none');
    expect(getThemeDecls('.cm-button').get('background-image')).toBe('none');
    expect(getThemeDecls('.cm-button:hover').get('background-image')).toBe('none');
    expect(getThemeDecls('.cm-button:active').get('background-image')).toBe('none');
    expect(getThemeDecls('.cm-tooltip-section:not(:first-child)').get('border-top')).toBe('1px solid var(--line)');
    expect(getThemeDecls('.cm-specialChar').get('color')).toBe('var(--err)');
    expect(getThemeDecls('.cm-snippetField').get('background-color')).toContain('var(--code-ui-accent)');
    expect(getThemeDecls('.cm-tooltip-above .cm-tooltip-arrow:before').get('border-top-color')).toBe('var(--line)');
    expect(getThemeDecls('.cm-tooltip-above .cm-tooltip-arrow:after').get('border-top-color')).toBe('var(--bg-input)');
    expect(getThemeDecls('.cm-tooltip-below .cm-tooltip-arrow:before').get('border-bottom-color')).toBe('var(--line)');
    expect(getThemeDecls('.cm-tooltip-below .cm-tooltip-arrow:after').get('border-bottom-color')).toBe('var(--bg-input)');

    // 防纯白肤自动补全选中项误用暖米色 --accent-soft（契约 648）及禁用态被覆盖
    expect(getThemeDecls('.cm-tooltip-autocomplete ul li[aria-selected]').get('background-color')).toBe('var(--code-ui-accent-soft)');
    const disabledAc = getThemeDecls('.cm-tooltip-autocomplete-disabled ul li[aria-selected]');
    expect(disabledAc.get('background-color')).toBe('var(--bg-hover)');
    expect(disabledAc.get('color')).toBe('var(--ink-soft)');

    // 与预览 NumberedSource w-3.5 (14px) 图标槽同宽；.cm-foldMarker 不显式覆写 color 以免阻断活跃行继承 --ink
    expect(getThemeDecls('.cm-foldSlot').get('width')).toBe('14px');
    expect(getThemeDecls('.cm-gutters').get('color')).toBe('var(--code-gutter)');
    expect(getThemeDecls('.cm-foldMarker').get('color')).toBeUndefined();
    expect(getThemeDecls('.cm-foldPlaceholder').get('color')).toBe('var(--ink-soft)');
    expect(getThemeDecls('.cm-completionDetail').get('color')).toBe('var(--ink-soft)');
  });
});
