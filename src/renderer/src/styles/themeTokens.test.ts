// @vitest-environment node
/**
 * 主题语义色 token 完备性守卫（桌面 + 手机）
 *
 * 本守卫静态解析每个皮肤实际生效的变量集合，要求语义色、代码语法色、行号色、
 * 编辑器叠加色与 diff 行色一应俱全；同时验证 WCAG 对比度、CIEDE2000 色差、
 * 叠加态防塌方、双端 .hljs-* 规则零漂移（含作用域覆写与末尾胜出级联）及契约 64/611/625/648。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const SEMANTIC_TOKENS = ['--accent', '--accent-soft', '--ok', '--warn', '--err', '--info'] as const;
const CODE_TOKENS = [
  '--code-comment',
  '--code-keyword',
  '--code-control',
  '--code-title',
  '--code-type',
  '--code-string',
  '--code-number',
  '--code-attr',
  '--code-punct',
] as const;
const DIFF_TOKENS = [
  '--code-diff-add-fg',
  '--code-diff-add-bg',
  '--code-diff-del-fg',
  '--code-diff-del-bg',
  '--code-diff-hunk-fg',
  '--code-diff-hunk-bg',
] as const;
const CM_OVERLAY_TOKENS = [
  '--code-active-line',
  '--code-selection-bg',
  '--code-selection-cursor',
  '--code-selection-match-bg',
  '--code-selection-match-outline',
  '--code-match-bg',
  '--code-match-outline',
  '--code-match-current-bg',
  '--code-match-current-outline',
  '--code-bracket-bg',
  '--code-bracket-outline',
  '--code-ui-accent',
  '--code-ui-accent-soft',
] as const;

type Block = { selectors: string[]; body: string; atContext: string[] };

/** 跳过字符串内注释符号、精确剥离 CSS 块注释，防止误伤 `content: "/*"` 或 `url("data:...")`。 */
function stripCssComments(raw: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < raw.length) out += raw[++i]!;
      else if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      const end = raw.indexOf('*/', i + 2);
      out += ' ';
      i = end < 0 ? raw.length : end + 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** 跳过注释与字符串内花括号，解析 CSS 规则块；includeAtRules=true 时递归 @layer / @media / @supports 内部规则。 */
function blocks(cssRaw: string, opts: { includeAtRules?: boolean } = {}): Block[] {
  const css = stripCssComments(cssRaw);
  const includeAt = opts.includeAtRules ?? false;
  const out: Block[] = [];

  const splitSelectors = (header: string): string[] => {
    const res: string[] = [];
    let cur = '';
    let paren = 0;
    let bracket = 0;
    let quote: string | null = null;
    for (let i = 0; i < header.length; i++) {
      const ch = header[i]!;
      if (quote) {
        cur += ch;
        if (ch === '\\' && i + 1 < header.length) cur += header[++i]!;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
      } else if (ch === '(') {
        paren++;
        cur += ch;
      } else if (ch === ')') {
        paren = Math.max(0, paren - 1);
        cur += ch;
      } else if (ch === '[') {
        bracket++;
        cur += ch;
      } else if (ch === ']') {
        bracket = Math.max(0, bracket - 1);
        cur += ch;
      } else if (ch === ',' && paren === 0 && bracket === 0) {
        const s = cur.trim();
        if (s) res.push(s);
        cur = '';
      } else {
        cur += ch;
      }
    }
    const last = cur.trim();
    if (last) res.push(last);
    return res;
  };

  const scan = (src: string, atContext: string[]): void => {
    let i = 0;
    let headerStart = 0;
    let quote: string | null = null;
    while (i < src.length) {
      const ch = src[i]!;
      if (quote) {
        if (ch === '\\' && i + 1 < src.length) i++;
        else if (ch === quote) quote = null;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
        continue;
      }
      if (ch === ';' && quote === null) {
        headerStart = i + 1;
        i++;
        continue;
      }
      if (ch === '{') {
        const header = src.slice(headerStart, i).trim();
        let depth = 1;
        let j = i + 1;
        let innerQuote: string | null = null;
        while (j < src.length && depth > 0) {
          const cj = src[j]!;
          if (innerQuote) {
            if (cj === '\\' && j + 1 < src.length) j++;
            else if (cj === innerQuote) innerQuote = null;
          } else if (cj === '"' || cj === "'") {
            innerQuote = cj;
          } else if (cj === '{') depth++;
          else if (cj === '}') depth--;
          j++;
        }
        const body = src.slice(i + 1, j - 1);
        if (header.startsWith('@')) {
          if (includeAt && /^@(?:layer|media|supports)\b/i.test(header)) {
            scan(body, [...atContext, header]);
          }
        } else {
          out.push({ selectors: splitSelectors(header), body, atContext });
        }
        i = j;
        headerStart = j;
        continue;
      }
      i++;
    }
  };

  scan(css, []);
  return out;
}

/** 将声明体解析为小写 prop -> value Map（字符串/括号感知按 `;` 拆分，尊重 !important 优先级与末尾胜出）。 */
function parseDecls(body: string): Map<string, string> {
  const map = new Map<string, string>();
  const importantProps = new Set<string>();
  let cur = '';
  let paren = 0;
  let quote: string | null = null;
  const flush = (): void => {
    const colon = cur.indexOf(':');
    if (colon > 0) {
      const prop = cur.slice(0, colon).trim().toLowerCase();
      const rawVal = cur.slice(colon + 1).trim();
      const isImportant = /\s*!important$/i.test(rawVal);
      const val = rawVal.replace(/\s*!important$/i, '').trim();
      if (prop && val && (isImportant || !importantProps.has(prop))) {
        map.set(prop, val);
        if (isImportant) importantProps.add(prop);
      }
    }
    cur = '';
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < body.length) cur += body[++i]!;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '(') {
      paren++;
      cur += ch;
    } else if (ch === ')') {
      paren = Math.max(0, paren - 1);
      cur += ch;
    } else if (ch === ';' && paren === 0) {
      flush();
    } else {
      cur += ch;
    }
  }
  flush();
  return map;
}

function resolveEffectiveMap(css: string, layers: string[]): Map<string, string> {
  // 仅读取顶层规则，避免 @media (prefers-reduced-motion: reduce) { :root { ... } } 污染默认变量集
  const all = blocks(css);
  const map = new Map<string, string>();
  for (const layer of layers) {
    for (const b of all) {
      if (!b.selectors.includes(layer)) continue;
      for (const [k, v] of parseDecls(b.body)) {
        if (k.startsWith('--')) map.set(k, v);
      }
    }
  }
  return map;
}

function resolveColorValue(map: Map<string, string>, token: string): string {
  let cur = map.get(token) ?? '';
  for (let i = 0; i < 4; i++) {
    const m = /^var\(\s*(--[a-z0-9-]+)\s*\)$/.exec(cur);
    if (!m) break;
    cur = map.get(m[1]!) ?? '';
  }
  return cur;
}

function parseHex(hex: string): [number, number, number] {
  const h = hex.replace('#', '').trim();
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function blendHex(fgHex: string, bgHex: string, alpha: number): string {
  const f = parseHex(fgHex);
  const b = parseHex(bgHex);
  return (
    '#' +
    [0, 1, 2]
      .map((i) => Math.round(Math.max(0, Math.min(255, f[i]! * alpha + b[i]! * (1 - alpha)))).toString(16).padStart(2, '0'))
      .join('')
  );
}

function parseRgba(rgba: string): { hex: string; alpha: number } {
  const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(rgba.trim());
  if (!m) throw new Error(`invalid rgba: ${rgba}`);
  const hex =
    '#' +
    [Number(m[1]), Number(m[2]), Number(m[3])]
      .map((v) => Math.round(v).toString(16).padStart(2, '0'))
      .join('');
  return { hex, alpha: m[4] !== undefined ? Number(m[4]) : 1 };
}

function relLum([r, g, b]: [number, number, number]): number {
  const sRGB = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * sRGB[0]! + 0.7152 * sRGB[1]! + 0.0722 * sRGB[2]!;
}

function contrastRatio(hex1: string, hex2: string): number {
  const l1 = relLum(parseHex(hex1));
  const l2 = relLum(parseHex(hex2));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function rgbToLab([r, g, b]: [number, number, number]): { L: number; a: number; b: number; C: number } {
  const lin = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const x = f((lin[0]! * 0.4124 + lin[1]! * 0.3576 + lin[2]! * 0.1805) / 0.95047);
  const y = f((lin[0]! * 0.2126 + lin[1]! * 0.7152 + lin[2]! * 0.0722) / 1.0);
  const z = f((lin[0]! * 0.0193 + lin[1]! * 0.1192 + lin[2]! * 0.9505) / 1.08883);
  const L = 116 * y - 16;
  const a = 500 * (x - y);
  const bv = 200 * (y - z);
  return { L, a, b: bv, C: Math.hypot(a, bv) };
}

function deltaE00(hex1: string, hex2: string): number {
  const p = rgbToLab(parseHex(hex1));
  const q = rgbToLab(parseHex(hex2));
  const deg = Math.PI / 180;
  const rad = 180 / Math.PI;
  const Cbar = (p.C + q.C) / 2;
  const G = 0.5 * (1 - Math.sqrt(Math.pow(Cbar, 7) / (Math.pow(Cbar, 7) + Math.pow(25, 7))));
  const a1p = p.a * (1 + G);
  const a2p = q.a * (1 + G);
  const C1p = Math.hypot(a1p, p.b);
  const C2p = Math.hypot(a2p, q.b);
  const hp = (ap: number, bv: number) => (ap === 0 && bv === 0 ? 0 : ((Math.atan2(bv, ap) * rad) + 360) % 360);
  const h1p = hp(a1p, p.b);
  const h2p = hp(a2p, q.b);
  const dLp = q.L - p.L;
  const dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    if (Math.abs(h2p - h1p) <= 180) dhp = h2p - h1p;
    else if (h2p - h1p > 180) dhp = h2p - h1p - 360;
    else dhp = h2p - h1p + 360;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp * deg) / 2);
  const Lbp = (p.L + q.L) / 2;
  const Cbp = (C1p + C2p) / 2;
  let hbp = h1p + h2p;
  if (C1p * C2p !== 0) {
    if (Math.abs(h1p - h2p) <= 180) hbp = (h1p + h2p) / 2;
    else if (h1p + h2p < 360) hbp = (h1p + h2p + 360) / 2;
    else hbp = (h1p + h2p - 360) / 2;
  }
  const T =
    1 -
    0.17 * Math.cos((hbp - 30) * deg) +
    0.24 * Math.cos(2 * hbp * deg) +
    0.32 * Math.cos((3 * hbp + 6) * deg) -
    0.2 * Math.cos((4 * hbp - 63) * deg);
  const dth = 30 * Math.exp(-Math.pow((hbp - 275) / 25, 2));
  const Rc = 2 * Math.sqrt(Math.pow(Cbp, 7) / (Math.pow(Cbp, 7) + Math.pow(25, 7)));
  const Sl = 1 + (0.015 * Math.pow(Lbp - 50, 2)) / Math.sqrt(20 + Math.pow(Lbp - 50, 2));
  const Sc = 1 + 0.045 * Cbp;
  const Sh = 1 + 0.015 * Cbp * T;
  const Rt = -Math.sin(2 * dth * deg) * Rc;
  return Math.sqrt(Math.pow(dLp / Sl, 2) + Math.pow(dCp / Sc, 2) + Math.pow(dHp / Sh, 2) + Rt * (dCp / Sc) * (dHp / Sh));
}

const HLJS_SEL_RE = /\.hljs(?:-[\w-]+|\b)/;

/** 收集 CSS 中全部含 `.hljs` 的选择器（含作用域覆写与 @layer/@media 内规则），按属性末尾胜出合并。 */
function collectHljsRules(css: string): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const b of blocks(css, { includeAtRules: true })) {
    const decls = parseDecls(b.body);
    for (const sel of b.selectors) {
      if (!HLJS_SEL_RE.test(sel)) continue;
      const key = b.atContext.length ? `${b.atContext.join(' | ')} :: ${sel}` : sel;
      let merged = out.get(key);
      if (!merged) {
        merged = new Map<string, string>();
        out.set(key, merged);
      }
      for (const [k, v] of decls) merged.set(k, v);
    }
  }
  return out;
}

function serializeRuleMap(m: Map<string, Map<string, string>>): Array<[string, Array<[string, string]>]> {
  return [...m.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([sel, decls]) => [sel, [...decls.entries()].sort(([a], [b]) => a.localeCompare(b))]);
}

/** 仅匹配目标类位于最右复合选择器、不含伪类且处于顶层或 @layer 的规则，防后代/状态/媒体规则污染基态断言。 */
function finalDeclsForClass(css: string, classToken: string): Map<string, string> {
  const clsRe = new RegExp(`\\.${classToken}(?![\\w-])`);
  const merged = new Map<string, string>();
  for (const b of blocks(css, { includeAtRules: true })) {
    if (b.atContext.some((a) => !/^@layer\b/i.test(a))) continue;
    const matched = b.selectors.some((s) => {
      if (/:[a-z]/i.test(s)) return false;
      const tail = s.split(/[\s>+~]+/).at(-1) ?? '';
      return clsRe.test(tail);
    });
    if (!matched) continue;
    for (const [k, v] of parseDecls(b.body)) merged.set(k, v);
  }
  return merged;
}

const DESKTOP_CSS = readFileSync(resolve(__dirname, 'index.css'), 'utf8');
const MOBILE_CSS = readFileSync(resolve(__dirname, '../../../../mobile/src/styles/index.css'), 'utf8');

describe('主题语义色 token 完备性', () => {
  const skins: Array<[string, string, string[]]> = [
    ['桌面 · 浅色米色肤', DESKTOP_CSS, [':root']],
    ['桌面 · 纯白肤', DESKTOP_CSS, [':root', "[data-mode='white']"]],
    ['桌面 · 暗色肤', DESKTOP_CSS, [':root', "[data-mode='dark']"]],
    ['手机 · 浅色肤', MOBILE_CSS, [':root', "[data-mode='light']"]],
    ['手机 · 暗色肤', MOBILE_CSS, [':root', "[data-mode='dark']"]],
  ];

  it.each(skins)('%s 定义了全部语义色、代码语法色、diff 色、行号色与选区色', (_name, css, layers) => {
    const vars = resolveEffectiveMap(css, layers);
    const missing = [...SEMANTIC_TOKENS, ...CODE_TOKENS, ...DIFF_TOKENS, '--code-gutter', '--selection-bg'].filter((t) => !vars.has(t));
    expect(missing).toEqual([]);
  });

  it('桌面三套皮肤定义了全部编辑器交互叠加与UI色 token', () => {
    for (const layers of [[':root'], [':root', "[data-mode='white']"], [':root', "[data-mode='dark']"]]) {
      const vars = resolveEffectiveMap(DESKTOP_CSS, layers);
      const missing = CM_OVERLAY_TOKENS.filter((t) => !vars.has(t));
      expect(missing, `${layers.join(' + ')} 缺少编辑器叠加 token`).toEqual([]);
    }
  });

  it('桌面 · 浅色米色肤确实定义了 --warn（历史漏定义回归点）', () => {
    expect(resolveEffectiveMap(DESKTOP_CSS, [':root']).has('--warn')).toBe(true);
  });

  const desktopVar = (layer: string, varName: string): string => {
    const layers = layer === ':root' ? [':root'] : [':root', layer];
    const v = resolveEffectiveMap(DESKTOP_CSS, layers).get(varName);
    if (!v) throw new Error(`missing ${varName} in ${layer}`);
    return v;
  };

  it('桌面浅色（米色与白色）下 --bg-active 与 --bg-canvas 具有显著可视对比度（≥1.2:1，杜绝高亮不可辨）', () => {
    expect(contrastRatio(desktopVar(':root', '--bg-canvas'), desktopVar(':root', '--bg-active'))).toBeGreaterThanOrEqual(1.2);
    expect(
      contrastRatio(desktopVar("[data-mode='white']", '--bg-canvas'), desktopVar("[data-mode='white']", '--bg-active')),
    ).toBeGreaterThanOrEqual(1.2);
  });

  it('桌面三肤分段胶囊（.seg-track / .seg-pill）均定义材质 token 且滑块与轨道对比度 ≥1.15:1 并带 1px 微描边环', () => {
    for (const layer of [':root', "[data-mode='white']", "[data-mode='dark']"] as const) {
      const trackBg = desktopVar(layer, '--seg-track-bg');
      const pillBg = desktopVar(layer, '--seg-pill-bg');
      const pillShadow = desktopVar(layer, '--seg-pill-shadow');
      expect(contrastRatio(pillBg, trackBg), `${layer} 滑块与轨道对比度不足`).toBeGreaterThanOrEqual(1.15);
      expect(pillShadow, `${layer} 滑块必须带 0 0 0 1px 微描边环`).toContain('0 0 0 1px');
    }

    expect(desktopVar(':root', '--seg-pill-bg').toLowerCase()).not.toBe('#ffffff');
    expect(desktopVar("[data-mode='white']", '--seg-track-bg').toLowerCase()).not.toBe(
      desktopVar("[data-mode='white']", '--bg-panel').toLowerCase(),
    );

    const cleanCss = stripCssComments(DESKTOP_CSS);
    const utilMatch = [...cleanCss.matchAll(/@tailwind\s+utilities\s*;/g)].at(-1);
    expect(utilMatch, '缺少 @tailwind utilities;').toBeTruthy();
    const afterUtilities = cleanCss.slice(utilMatch!.index! + utilMatch![0].length);
    // 跳过 @layer 嵌套块，仅检查顶层未分层规则
    const topBlocks = blocks(afterUtilities);
    expect(topBlocks.some((b) => b.selectors.includes('.seg-track'))).toBe(true);
    expect(topBlocks.some((b) => b.selectors.includes('.seg-pill'))).toBe(true);
    expect(afterUtilities).toContain(".seg-track button:not([data-active='true']):not([aria-disabled='true']):not(:disabled) > svg");
  });

  it('桌面暖色护眼浅肤（:root）严格遵循「暖白宣纸 × 暖云石」单调明度阶梯与三通道等差极低黄度约束', () => {
    const ladder = ['--bg-input', '--bg', '--bg-panel', '--bg-canvas', '--bg-hover', '--seg-track-bg', '--line', '--bg-active'] as const;
    const hexes = ladder.map((token) => desktopVar(':root', token));
    const lums = hexes.map((h) => relLum(parseHex(h)));
    for (let i = 0; i < lums.length - 1; i++) {
      expect(lums[i]!, `${ladder[i]} (${hexes[i]}) 明度应高于 ${ladder[i + 1]} (${hexes[i + 1]})`).toBeGreaterThan(lums[i + 1]!);
    }
    expect(contrastRatio(desktopVar(':root', '--bg'), desktopVar(':root', '--bg-canvas'))).toBeGreaterThanOrEqual(1.09);

    for (let i = 0; i < ladder.length; i++) {
      const [r, g, b] = parseHex(hexes[i]!);
      expect(r).toBeGreaterThan(g);
      expect(g).toBeGreaterThan(b);
      expect(r - g).toBe(g - b);
      expect(r - b).toBeGreaterThanOrEqual(2);
      expect(r - b).toBeLessThanOrEqual(6);
    }

    const windowThemeSrc = readFileSync(resolve(__dirname, '../../../main/windowTheme.ts'), 'utf8');
    expect(windowThemeSrc.toLowerCase()).toContain(`bg: '${desktopVar(':root', '--bg-canvas').toLowerCase()}'`);

    const notifyWinSrc = readFileSync(resolve(__dirname, '../../../main/notify/NotifyPopupWindow.ts'), 'utf8');
    expect(notifyWinSrc.toLowerCase()).toContain(`light: '${desktopVar(':root', '--bg-panel').toLowerCase()}'`);

    const annotationSrc = readFileSync(resolve(__dirname, '../../../main/webbrowser/annotationLayer.ts'), 'utf8');
    expect(annotationSrc.toLowerCase()).toContain(`panel: '${desktopVar(':root', '--bg-panel').toLowerCase()}'`);
    expect(annotationSrc.toLowerCase()).toContain(`input: '${desktopVar(':root', '--bg-input').toLowerCase()}'`);
    expect(annotationSrc.toLowerCase()).toContain(`line: '${desktopVar(':root', '--line').toLowerCase()}'`);
    expect(annotationSrc.toLowerCase()).toContain(`accentsoft: '${desktopVar(':root', '--accent-soft').toLowerCase()}'`);

    const notifyHtml = readFileSync(resolve(__dirname, '../../../../resources/notify-popup/notify-popup.html'), 'utf8');
    expect(notifyHtml.toLowerCase()).toContain(`--bg-panel: ${desktopVar(':root', '--bg-panel').toLowerCase()}`);
    expect(notifyHtml.toLowerCase()).toContain(`--bg-hover: ${desktopVar(':root', '--bg-hover').toLowerCase()}`);
    expect(notifyHtml.toLowerCase()).toContain(`--line: ${desktopVar(':root', '--line').toLowerCase()}`);

    const popupHtml = readFileSync(resolve(__dirname, '../../popup.html'), 'utf8');
    expect(popupHtml.toLowerCase()).toContain(`--bar-bg: ${desktopVar(':root', '--bg').toLowerCase()}`);
    expect(popupHtml.toLowerCase()).toContain(`--bar-border: ${desktopVar(':root', '--line').toLowerCase()}`);
    expect(popupHtml.toLowerCase()).toContain(`--btn-hover: ${desktopVar(':root', '--bg-hover').toLowerCase()}`);
    expect(popupHtml.toLowerCase()).toContain(`--btn-active: ${desktopVar(':root', '--bg-active').toLowerCase()}`);
    expect(popupHtml.toLowerCase()).toContain(`--input-bg: ${desktopVar(':root', '--bg-panel').toLowerCase()}`);

    const bubbleHtml = readFileSync(resolve(__dirname, '../../../../resources/slotbot/bubble.html'), 'utf8');
    expect(bubbleHtml.toLowerCase()).toContain(`--bg-panel: ${desktopVar(':root', '--bg-panel').toLowerCase()}`);
  });

  it('白色模式（[data-mode="white"]）下设置搜索与编辑器高亮均改用冷灰/冷蓝 --info，禁含黄/金 token（契约 648）', () => {
    const cleanCss = stripCssComments(DESKTOP_CSS);
    expect(cleanCss).toMatch(/\[data-mode=['"]white['"]\]\s+\.settings-search-hit\s*\{[^}]*var\(--info\)/);
    expect(cleanCss).not.toMatch(/\[data-mode=['"]white['"]\]\s+\.settings-search-hit\s*\{[^}]*var\(--accent/);
    expect(cleanCss).toMatch(/\[data-mode=['"]white['"]\]\s+\.search-flash\s*\{[^}]*search-flash-pulse-white/);
    expect(cleanCss).toMatch(/\.settings-search-hit\[data-settings-section-title\]\s*\{[^}]*box-shadow:\s*none/);
    expect(cleanCss).toMatch(/\[data-settings-group\]\s*>\s*\.settings-search-hit\[data-settings-row\]/);

    const whiteMap = resolveEffectiveMap(DESKTOP_CSS, [':root', "[data-mode='white']"]);
    for (const tok of ['--code-selection-cursor', '--code-match-outline', '--code-match-current-outline', '--code-bracket-outline']) {
      const val = whiteMap.get(tok) ?? '';
      expect(val, `纯白肤 ${tok} 应改用 --info`).toContain('var(--info)');
      expect(val, `纯白肤 ${tok} 禁含暖金 token`).not.toMatch(/var\(--(?:accent|brand-)/);
    }
    expect(whiteMap.get('--code-bracket-bg')).toBe('transparent');
    for (const tok of ['--code-selection-match-bg', '--code-selection-match-outline']) {
      const val = whiteMap.get(tok) ?? '';
      expect(val, `纯白肤 ${tok} 应保持中性 --ink`).toContain('var(--ink)');
      expect(val).not.toMatch(/var\(--(?:accent|brand-)/);
    }
    for (const tok of ['--code-selection-bg', '--code-match-bg', '--code-match-current-bg', '--code-ui-accent', '--code-ui-accent-soft']) {
      const hex = whiteMap.get(tok)!;
      expect(hex).toMatch(/^#[0-9a-f]{6}$/i);
      const [r, , b] = parseHex(hex);
      expect(b, `纯白肤 ${tok} (${hex}) 偏黄`).toBeGreaterThanOrEqual(r);
    }
    const { hex: selHex } = parseRgba(whiteMap.get('--selection-bg') ?? '');
    const [sr, , sb] = parseHex(selHex);
    expect(sb).toBeGreaterThan(sr);
  });

  it('双端代码语法色、diff 色、叠加色与选区对比度均达标且 .hljs-* 零漂移', () => {
    const checks: Array<{
      name: string;
      css: string;
      layers: string[];
      bgs: string[];
      gutterBg: string;
      maxChroma?: number;
      desktopOverlays?: boolean;
      minSelCR: number;
    }> = [
      {
        name: '桌面 · 暗色肤',
        css: DESKTOP_CSS,
        layers: [':root', "[data-mode='dark']"],
        bgs: ['--bg', '--bg-panel', '--bg-hover', '--code-active-line'],
        gutterBg: '--bg',
        maxChroma: 32,
        desktopOverlays: true,
        minSelCR: 4.5,
      },
      {
        name: '桌面 · 浅色米色肤',
        css: DESKTOP_CSS,
        layers: [':root'],
        bgs: ['--bg', '--bg-panel', '--bg-hover', '--code-active-line'],
        gutterBg: '--bg',
        desktopOverlays: true,
        minSelCR: 5.0,
      },
      {
        name: '桌面 · 纯白肤',
        css: DESKTOP_CSS,
        layers: [':root', "[data-mode='white']"],
        bgs: ['--bg', '--bg-panel', '--bg-hover', '--code-active-line'],
        gutterBg: '--bg',
        desktopOverlays: true,
        minSelCR: 4.6,
      },
      {
        name: '手机 · 暗色肤',
        css: MOBILE_CSS,
        layers: [':root', "[data-mode='dark']"],
        bgs: ['--bg', '--bg-panel', '--bg-hover'],
        gutterBg: '--bg-panel',
        maxChroma: 32,
        minSelCR: 4.5,
      },
      {
        name: '手机 · 浅色肤',
        css: MOBILE_CSS,
        layers: [':root', "[data-mode='light']"],
        bgs: ['--bg', '--bg-panel', '--bg-hover'],
        gutterBg: '--bg-panel',
        minSelCR: 4.6,
      },
    ];

    for (const c of checks) {
      const map = resolveEffectiveMap(c.css, c.layers);
      for (const token of CODE_TOKENS) {
        const fg = resolveColorValue(map, token);
        expect(fg, `${c.name} 缺少 ${token}`).toMatch(/^#[0-9a-f]{6}$/i);
        for (const bgToken of c.bgs) {
          const bg = resolveColorValue(map, bgToken);
          expect(contrastRatio(fg, bg), `${c.name} ${token} 在 ${bgToken} 上不足 4.5:1`).toBeGreaterThanOrEqual(4.5);
        }
        if (c.maxChroma !== undefined) {
          expect(rgbToLab(parseHex(fg)).C, `${c.name} ${token} 色度过高`).toBeLessThanOrEqual(c.maxChroma);
        }
      }

      // 任意两语法槽成对 CIEDE2000 色差 ≥ 12.0
      for (let i = 0; i < CODE_TOKENS.length; i++) {
        for (let j = i + 1; j < CODE_TOKENS.length; j++) {
          const a = CODE_TOKENS[i]!;
          const b = CODE_TOKENS[j]!;
          expect(deltaE00(resolveColorValue(map, a), resolveColorValue(map, b)), `${c.name} ${a} 与 ${b} 色差过近`).toBeGreaterThanOrEqual(12.0);
        }
      }
      expect(deltaE00(resolveColorValue(map, '--code-attr'), resolveColorValue(map, '--ink-soft')), `${c.name} attr/soft 撞色`).toBeGreaterThanOrEqual(10.5);

      // 行号色 --code-gutter 守在 [3.0, 4.5] 护眼退阶区间
      const gutterCR = contrastRatio(resolveColorValue(map, '--code-gutter'), resolveColorValue(map, c.gutterBg));
      expect(gutterCR).toBeGreaterThanOrEqual(3.0);
      expect(gutterCR).toBeLessThanOrEqual(4.5);

      // diff 行前景与底色均达 WCAG AA ≥ 4.5:1（且语法 token 在 add/del 底上亦 ≥ 4.5:1）
      for (const kind of ['add', 'del', 'hunk'] as const) {
        const fg = resolveColorValue(map, `--code-diff-${kind}-fg`);
        const bg = resolveColorValue(map, `--code-diff-${kind}-bg`);
        expect(contrastRatio(fg, bg), `${c.name} diff-${kind} 对比度不足`).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(fg, resolveColorValue(map, '--bg-panel'))).toBeGreaterThanOrEqual(4.5);
      }
      for (const bgKind of ['add', 'del', 'hunk'] as const) {
        const bg = resolveColorValue(map, `--code-diff-${bgKind}-bg`);
        for (const token of CODE_TOKENS) {
          expect(contrastRatio(resolveColorValue(map, token), bg), `${c.name} ${token} 在 diff-${bgKind}-bg 上不足 4.5:1`).toBeGreaterThanOrEqual(4.5);
        }
      }

      // 原生 ::selection 叠在 --bg / --bg-panel 上维持清晰可读性
      const sel = parseRgba(map.get('--selection-bg') ?? '');
      for (const baseToken of ['--bg', '--bg-panel']) {
        const comp = blendHex(sel.hex, resolveColorValue(map, baseToken), sel.alpha);
        for (const token of CODE_TOKENS) {
          expect(contrastRatio(resolveColorValue(map, token), comp), `${c.name} ${token} 在 ::selection@${baseToken} 上不足`).toBeGreaterThanOrEqual(c.minSelCR);
        }
      }

      // 桌面编辑器叠加底（全部 ≥ WCAG AA 4.5:1）、色差分离、括号透明描边防叠暗、10-11px UI 文本 --ink-soft 对比度
      if (c.desktopOverlays) {
        const baseBg = resolveColorValue(map, '--bg');
        const selBg = resolveColorValue(map, '--code-selection-bg');
        const matchBg = resolveColorValue(map, '--code-match-bg');
        const curMatchBg = resolveColorValue(map, '--code-match-current-bg');
        expect(resolveColorValue(map, '--code-bracket-bg')).toBe('transparent');
        expect(deltaE00(selBg, matchBg), `${c.name} 选区与搜索命中色差过近`).toBeGreaterThanOrEqual(4.4);
        expect(deltaE00(curMatchBg, baseBg)).toBeGreaterThan(deltaE00(matchBg, baseBg));

        for (const token of CODE_TOKENS) {
          const fg = resolveColorValue(map, token);
          expect(contrastRatio(fg, selBg), `${c.name} ${token} 在选区底上不足 4.5:1`).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(fg, matchBg), `${c.name} ${token} 在普通命中底上不足 4.5:1`).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(fg, curMatchBg), `${c.name} ${token} 在当前命中底上不足 4.5:1`).toBeGreaterThanOrEqual(4.5);
        }

        const uiFg = resolveColorValue(map, '--code-ui-accent');
        const uiBg = resolveColorValue(map, '--code-ui-accent-soft');
        expect(contrastRatio(uiFg, uiBg), `${c.name} --code-ui-accent 静息对比度不足`).toBeGreaterThanOrEqual(4.5);
        // 直接从 filePreviewCodeMirror.ts 解析 .cm-button:hover / :active 的 color-mix 占比，防 8% 被改大却假绿
        const cmSrc = readFileSync(resolve(__dirname, '../components/workspace/filePreviewCodeMirror.ts'), 'utf8');
        for (const state of ['hover', 'active'] as const) {
          const re = new RegExp(`'\\.cm-button:${state}'\\s*:\\s*\\{[^}]*backgroundColor\\s*:\\s*'color-mix\\([^']*var\\(--code-ui-accent\\)\\s+(\\d+(?:\\.\\d+)?)%`);
          const m = re.exec(cmSrc);
          expect(m, `缺少 .cm-button:${state} backgroundColor color-mix 声明`).toBeTruthy();
          expect(
            contrastRatio(uiFg, blendHex(uiFg, uiBg, Number(m![1]) / 100)),
            `${c.name} --code-ui-accent :${state} (${m![1]}%) 对比度不足`,
          ).toBeGreaterThanOrEqual(4.5);
        }

        const inkSoft = resolveColorValue(map, '--ink-soft');
        const foldBg = blendHex(resolveColorValue(map, '--ink'), baseBg, 0.06);
        for (const [label, bg] of [
          ['--bg-input', resolveColorValue(map, '--bg-input')],
          ['--code-ui-accent-soft', uiBg],
          ['--bg-active', resolveColorValue(map, '--bg-active')],
          ['foldLine(6% ink)', foldBg],
        ] as const) {
          expect(contrastRatio(inkSoft, bg), `${c.name} --ink-soft 在 ${label} 上不足 4.5:1`).toBeGreaterThanOrEqual(4.5);
        }

        // .cm-selectionMatch 叠在活跃行上亦维持全 9 槽 WCAG AA ≥ 4.5:1
        const selMatchRaw = map.get('--code-selection-match-bg') ?? '';
        const smAlphaM = /var\(--ink\)\s+(\d+(?:\.\d+)?)%/.exec(selMatchRaw);
        expect(smAlphaM, `${c.name} --code-selection-match-bg 应基于 --ink 百分比`).toBeTruthy();
        const selMatchOnActive = blendHex(
          resolveColorValue(map, '--ink'),
          resolveColorValue(map, '--code-active-line'),
          Number(smAlphaM![1]) / 100,
        );
        for (const token of CODE_TOKENS) {
          expect(
            contrastRatio(resolveColorValue(map, token), selMatchOnActive),
            `${c.name} ${token} 在 selectionMatch@activeLine 上不足 4.5:1`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }

    // 桌面与手机全部 .hljs* 规则（含作用域覆写与 @layer/@media）逐条属性末尾胜出零漂移
    const desktopHljs = collectHljsRules(DESKTOP_CSS);
    const mobileHljs = collectHljsRules(MOBILE_CSS);
    expect(serializeRuleMap(mobileHljs)).toEqual(serializeRuleMap(desktopHljs));

    expect(desktopHljs.get('.hljs-code')?.get('color')).toBe('var(--code-string)');
    expect(desktopHljs.get('.hljs-char.escape_')?.get('color')).toBe('var(--code-title)');
    expect(desktopHljs.get('.hljs-meta-keyword')?.get('color')).toBe('var(--code-keyword)');
    expect(desktopHljs.get('.hljs-section')?.get('font-weight')).toBe('600');
    expect(desktopHljs.get('.hljs-link')?.get('text-decoration')).toBe('underline');

    // 检查全部包含 .hljs-comment 的规则（含作用域覆写）绝无 italic
    for (const [label, map] of [
      ['桌面', desktopHljs],
      ['手机', mobileHljs],
    ] as const) {
      const commentEntries = [...map.entries()].filter(([sel]) => /\.hljs-comment\b/.test(sel));
      expect(commentEntries.length, `${label} 缺少 .hljs-comment 规则`).toBeGreaterThanOrEqual(1);
      for (const [sel, decls] of commentEntries) {
        expect(decls.get('font-style') ?? '', `${label} ${sel} 禁止斜体`).not.toMatch(/italic|oblique/i);
      }
      expect(map.get('.hljs-comment')?.get('color')).toBe('var(--code-comment)');
    }

    // 校验 .md-diff-* / .pv-find-match* / ::selection 最终合并声明（防后续覆写与子串误判）
    for (const [label, css] of [
      ['桌面', DESKTOP_CSS],
      ['手机', MOBILE_CSS],
    ] as const) {
      const addDecls = finalDeclsForClass(css, 'md-diff-add');
      const delDecls = finalDeclsForClass(css, 'md-diff-del');
      const hunkDecls = finalDeclsForClass(css, 'md-diff-hunk');
      expect(addDecls.get('color'), `${label} .md-diff-add color`).toBe('var(--code-diff-add-fg)');
      expect(addDecls.get('background'), `${label} .md-diff-add bg`).toBe('var(--code-diff-add-bg)');
      expect(addDecls.get('display'), `${label} 契约 64 禁改 display`).toBe('inline');
      expect(delDecls.get('color'), `${label} .md-diff-del color`).toBe('var(--code-diff-del-fg)');
      expect(delDecls.get('background'), `${label} .md-diff-del bg`).toBe('var(--code-diff-del-bg)');
      expect(hunkDecls.get('color'), `${label} .md-diff-hunk color`).toBe('var(--code-diff-hunk-fg)');
      expect(hunkDecls.get('background'), `${label} .md-diff-hunk bg`).toBe('var(--code-diff-hunk-bg)');
    }

    const pvFind = finalDeclsForClass(DESKTOP_CSS, 'pv-find-match');
    const pvFindCur = finalDeclsForClass(DESKTOP_CSS, 'pv-find-match-current');
    expect(pvFind.get('background-color')).toBe('var(--code-match-bg)');
    expect(pvFind.get('color')).toBe('inherit');
    expect(pvFindCur.get('background-color')).toBe('var(--code-match-current-bg)');
    expect(pvFindCur.get('color')).toBe('inherit');

    for (const [label, css] of [
      ['桌面', DESKTOP_CSS],
      ['手机', MOBILE_CSS],
    ] as const) {
      const selDecls = new Map<string, string>();
      for (const b of blocks(css, { includeAtRules: true })) {
        if (b.atContext.some((a) => !/^@layer\b/i.test(a))) continue;
        if (b.selectors.includes('::selection')) for (const [k, v] of parseDecls(b.body)) selDecls.set(k, v);
      }
      expect(selDecls.get('background'), `${label} ::selection`).toBe('var(--selection-bg)');
    }
  });
});
