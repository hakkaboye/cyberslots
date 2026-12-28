/**
 * svgTextLayout — 纯矢量 SVG 文本测宽、XML 安全转义与 CJK/Latin 混排折行引擎（零平台依赖，可复用）。
 *
 * 设计要点：
 *  - 单一字体栈常量 `SVG_FONT_SANS` / `SVG_FONT_MONO` 供 SVG 渲染器与 Canvas 测宽适配器共用；
 *  - `escapeXmlSafe` 先剥离 ANSI 控制序列、XML 1.0 非法控制字符与孤立 UTF-16 代理项，再转义实体，
 *    彻底防止严格 `image/svg+xml` 解析失败或 `encodeURIComponent` 抛 `URIError`；
 *  - 支持注入浏览器 Canvas `ctx.measureText`，无 Canvas 环境下回落校准后的 CJK/Latin 宽度估算；
 *  - 截断严格复用 `@shared/text#cutText`，绝不劈断 UTF-16 代理对（契约 456）。
 */

import { cutText, escapeHtml } from './text';

export const SVG_FONT_SANS =
  "'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei UI', 'Noto Sans CJK SC', 'Noto Sans SC', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";

export const SVG_FONT_MONO =
  "'SF Mono', 'Cascadia Code', 'JetBrains Mono', 'Iosevka', Consolas, ui-monospace, monospace";

export type SvgTextMeasureFn = (
  text: string,
  fontSize: number,
  fontWeight?: number,
  mono?: boolean,
) => number;

export interface WrapSvgTextOptions {
  maxLines: number;
  fontWeight?: number;
  mono?: boolean;
  measure?: SvgTextMeasureFn;
}

export interface WrapSvgTextResult {
  lines: string[];
  truncated: boolean;
}

// ANSI CSI 序列（如 CLI 输出残留的颜色码 `\x1b[31m`）
const ANSI_CSI_RE = /\u001b\[[0-9;?]*[A-Za-z]/g;
// XML 1.0 非法控制字符与非字符码位
const XML_ILLEGAL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFE\uFFFF]/g;

/** 剥离 ANSI 转义、XML 1.0 非法控制字符与孤立 UTF-16 代理项，保证产出合法 Unicode / XML 文本。 */
export function stripXmlUnsafeChars(raw: string): string {
  if (!raw) return '';
  const cleaned = raw.replace(ANSI_CSI_RE, '').replace(XML_ILLEGAL_RE, '');
  let out = '';
  for (let i = 0; i < cleaned.length; i++) {
    const code = cleaned.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < cleaned.length ? cleaned.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += cleaned[i]! + cleaned[i + 1]!;
        i += 1;
      }
      // 孤立高代理项直接丢弃，防 encodeURIComponent 抛 URIError
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      // 孤立低代理项直接丢弃
      continue;
    }
    out += cleaned[i]!;
  }
  return out;
}

/** XML 1.0 安全转义（先清非法控制符与孤立代理项，再转义 `& < > "`）。 */
export function escapeXmlSafe(raw: string): string {
  return escapeHtml(stripXmlUnsafeChars(raw));
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp >= 0x1f000
  );
}

/** 校准后的字符视觉宽估算（无 Canvas 环境回落实现）。 */
export function estimateSvgTextWidth(
  text: string,
  fontSize: number,
  fontWeight = 400,
  mono = false,
): number {
  if (!text || fontSize <= 0) return 0;
  const weightBoost = fontWeight >= 600 ? 1.04 : 1;
  let units = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (isWideCodePoint(cp)) {
      units += 1.0;
    } else if (mono) {
      units += 0.62;
    } else if (ch === ' ') {
      units += 0.28;
    } else if ('ilI|!.,:;\'`'.includes(ch)) {
      units += 0.3;
    } else if ('mwMW@%'.includes(ch)) {
      units += 0.82;
    } else if (cp >= 0x41 && cp <= 0x5a) {
      units += 0.66;
    } else if (cp >= 0x30 && cp <= 0x39) {
      units += 0.58;
    } else {
      units += 0.54;
    }
  }
  return units * fontSize * weightBoost;
}

function measureWidth(
  text: string,
  fontSize: number,
  fontWeight: number,
  mono: boolean,
  measure?: SvgTextMeasureFn,
): number {
  if (!text) return 0;
  return measure ? measure(text, fontSize, fontWeight, mono) : estimateSvgTextWidth(text, fontSize, fontWeight, mono);
}

/** 按自然断行点分词（CJK 按单字、空白与英文/代码词成块，连字符/下划线/斜杠附于前词后作为软断行点，避免单词生劈两半）。 */
function tokenizeForWrap(text: string): string[] {
  const tokens: string[] = [];
  let buf = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === ' ') {
      if (buf) {
        tokens.push(buf);
        buf = '';
      }
      tokens.push(' ');
    } else if (isWideCodePoint(cp)) {
      if (buf) {
        tokens.push(buf);
        buf = '';
      }
      tokens.push(ch);
    } else if (ch === '-' || ch === '_' || ch === '/') {
      buf += ch;
      tokens.push(buf);
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf) tokens.push(buf);
  return tokens;
}

/** 单行安全裁切，超出 `maxWidth` 时尾部追加 `…`（代理对安全）。 */
export function fitSvgLine(
  text: string,
  maxWidth: number,
  fontSize: number,
  opts?: { fontWeight?: number; mono?: boolean; measure?: SvgTextMeasureFn },
): string {
  const clean = stripXmlUnsafeChars(text).replace(/\s+/g, ' ').trim();
  if (!clean || maxWidth <= 0) return '';
  const fw = opts?.fontWeight ?? 400;
  const mono = opts?.mono ?? false;
  if (measureWidth(clean, fontSize, fw, mono, opts?.measure) <= maxWidth) return clean;
  const ellipsis = '…';
  const ellW = measureWidth(ellipsis, fontSize, fw, mono, opts?.measure);
  const budget = Math.max(0, maxWidth - ellW);
  if (budget <= 0) return ellipsis;

  let lo = 0;
  let hi = clean.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = cutText(clean, mid);
    if (measureWidth(candidate, fontSize, fw, mono, opts?.measure) <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const head = cutText(clean, lo).trimEnd();
  return head ? `${head}${ellipsis}` : ellipsis;
}

/** 拆开超长无空格 token（如长标识符/URL）使其不超过单行宽。 */
function splitOversizedToken(
  token: string,
  maxWidth: number,
  fontSize: number,
  fw: number,
  mono: boolean,
  measure?: SvgTextMeasureFn,
): string[] {
  const parts: string[] = [];
  let cur = '';
  for (const ch of token) {
    const next = cur + ch;
    if (cur && measureWidth(next, fontSize, fw, mono, measure) > maxWidth) {
      parts.push(cur);
      cur = ch;
    } else {
      cur = next;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

/** 多行折行器：支持 CJK+Latin 混排、受控行数上限与末行安全省略号。 */
export function wrapSvgText(
  text: string,
  maxWidth: number,
  fontSize: number,
  opts: WrapSvgTextOptions,
): WrapSvgTextResult {
  const clean = stripXmlUnsafeChars(text).replace(/\s+/g, ' ').trim();
  const maxLines = Math.max(1, Math.floor(opts.maxLines));
  if (!clean || maxWidth <= 0) return { lines: [], truncated: false };
  const fw = opts.fontWeight ?? 400;
  const mono = opts.mono ?? false;
  const m = opts.measure;

  if (measureWidth(clean, fontSize, fw, mono, m) <= maxWidth) {
    return { lines: [clean], truncated: false };
  }

  const rawTokens = tokenizeForWrap(clean);
  const tokens: string[] = [];
  for (const tok of rawTokens) {
    if (tok !== ' ' && measureWidth(tok, fontSize, fw, mono, m) > maxWidth) {
      tokens.push(...splitOversizedToken(tok, maxWidth, fontSize, fw, mono, m));
    } else {
      tokens.push(tok);
    }
  }

  const lines: string[] = [];
  let current = '';
  let idx = 0;

  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (!current && tok === ' ') {
      idx += 1;
      continue;
    }
    const candidate = current + tok;
    if (measureWidth(candidate, fontSize, fw, mono, m) <= maxWidth) {
      current = candidate;
      idx += 1;
      continue;
    }
    if (lines.length + 1 >= maxLines) {
      const rest = (current + tokens.slice(idx).join('')).trim();
      lines.push(fitSvgLine(rest, maxWidth, fontSize, { fontWeight: fw, mono, measure: m }));
      return { lines, truncated: true };
    }
    if (current.trim()) {
      lines.push(current.trimEnd());
      current = '';
    } else {
      lines.push(tok);
      idx += 1;
    }
  }

  if (current.trim()) {
    lines.push(current.trimEnd());
  }
  return { lines, truncated: false };
}
