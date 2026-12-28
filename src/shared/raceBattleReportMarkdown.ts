/**
 * raceBattleReportMarkdown — 赛马结果战报的完整复盘 Markdown 生成器（纯函数，零平台依赖）。
 *
 * 与分享图严格分工：
 *  - 图片承担「3 秒看懂谁赢了、交付链路、总耗时与费用」；
 *  - Markdown 完整承接：全量设计来源明细表、未截断交叉反驳与吸纳原文、裁判取舍、
 *    多轮审计修复台账、分阶段成本账单，以及可选的最终方案正文折叠块；
 *  - 全文直呼「Agent · 干净模型名」，杜绝 `A/B/C` 代号、「血统 / 主框架 / 定稿版本」。
 */

import {
  BATTLE_REPORT_STRINGS,
  CYBERSLOTS_REPO_LABEL,
  CYBERSLOTS_REPO_URL,
  type RaceBattleReportModel,
} from './raceBattleReport';

// 全量拦截任意原始 HTML 开闭标签/注释/DOCTYPE/CDATA/PI（匹配 marked 的 \w / 闭合标签 : / Unicode \s，保留 <https://...>、<mailto:...>、<user@host> 与泛型 <A, B>）
const RAW_HTML_TAG_RE = /<(\/[A-Za-z][\w:-]*|[A-Za-z][\w-]*)(?=[\s/>]|$)/g;
const RAW_HTML_SPECIAL_RE = /<(!--|![A-Za-z[]|\?)/g;
const ASCII_PUNCT_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;

/** 覆盖全部 18 个 JS `\s` Unicode 空白符（不含 `\r`/`\n`）及 U+FEFF，匹配 marked 行内目的地裁剪行为。 */
function isHorizWsOrBom(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0c ||
    code === 0x0b ||
    code === 0x00a0 ||
    code === 0xfeff ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

/** 严格线性 O(N) 剥离嵌套 blockquote (`>`) 与列表项标记（支持列表内 ≥4 空格嵌套 `>`，零回溯）。 */
function stripContainerPrefix(line: string, allowIndentedQuote = true): number {
  let p = 0;
  let seenList = false;
  while (p < line.length) {
    let q = p;
    let indent = 0;
    while (q < line.length) {
      const ch = line[q]!;
      if (ch === ' ') {
        indent += 1;
        q += 1;
      } else if (ch === '\t') {
        indent += 4 - (indent % 4);
        q += 1;
      } else {
        break;
      }
    }
    if (q >= line.length) return q;
    const ch = line[q]!;
    if (ch === '>' && (indent <= 3 || seenList || allowIndentedQuote)) {
      p = q + 1;
      if (p < line.length && (line[p] === ' ' || line[p] === '\t')) p += 1;
      continue;
    }
    if (
      (ch === '-' || ch === '*' || ch === '+') &&
      (indent <= 3 || seenList || allowIndentedQuote) &&
      q + 1 < line.length &&
      (line[q + 1] === ' ' || line[q + 1] === '\t')
    ) {
      seenList = true;
      p = q + 2;
      continue;
    }
    if (ch >= '0' && ch <= '9' && (indent <= 3 || seenList || allowIndentedQuote)) {
      let numEnd = q;
      while (numEnd < line.length && numEnd - q < 9 && line[numEnd]! >= '0' && line[numEnd]! <= '9') {
        numEnd += 1;
      }
      if (
        numEnd < line.length &&
        (line[numEnd] === '.' || line[numEnd] === ')') &&
        numEnd + 1 < line.length &&
        (line[numEnd + 1] === ' ' || line[numEnd + 1] === '\t')
      ) {
        seenList = true;
        p = numEnd + 2;
        continue;
      }
    }
    return q;
  }
  return p;
}

/** 扫描引用式定义标签 `[label]:` 的末尾下标（严格按 CommonMark 反斜杠奇偶性跳过 `\]` / `\\`）。 */
function findRefDefColonEnd(s: string, start: number): number {
  if (s[start] !== '[') return -1;
  for (let i = start + 1; i < s.length; i += 1) {
    const ch = s[i]!;
    if (ch === '\\' && i + 1 < s.length) {
      i += 1;
      continue;
    }
    if (ch === '[') return -1;
    if (ch === ']') {
      if (i > start + 1 && s[i + 1] === ':') return i + 2;
      return -1;
    }
  }
  return -1;
}

/** 跨行引用标签续行扫描：返回 `>=0`（`]:` 后下标）、`-1`（无冒号闭合）、`-2`（遇未转义 `[`）、`-3`（仍未闭合）。 */
function findPendingRefLabelClose(stripped: string): number {
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i]!;
    if (ch === '\\' && i + 1 < stripped.length) {
      i += 1;
      continue;
    }
    if (ch === '[') return -2;
    if (ch === ']') {
      if (stripped[i + 1] === ':') return i + 2;
      return -1;
    }
  }
  return -3;
}

/** 判定一行（剥离容器前缀后）是否留下未闭合的 `[`（跳过反斜杠转义 `\]` / `\[`）。 */
function hasUnclosedOpenBracket(stripped: string): boolean {
  let open = false;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i]!;
    if (ch === '\\' && i + 1 < stripped.length) {
      i += 1;
      continue;
    }
    if (ch === '[') open = true;
    else if (ch === ']') open = false;
  }
  return open;
}

/** 跳过单个 CommonMark 反斜杠转义的 ASCII 标点（不跳过 `\\` 双反斜杠，保留字面反斜杠语义）。 */
function skipSinglePunctEscape(input: string, pos: number, end: number): number {
  if (
    input[pos] === '\\' &&
    pos + 1 < end &&
    input[pos + 1] !== '\\' &&
    ASCII_PUNCT_RE.test(input[pos + 1]!)
  ) {
    return pos + 1;
  }
  return pos;
}

/** 从 `&` 起解码实体，兼容实体内部 CommonMark 反斜杠标点转义（防 `marked` 先解转义导致 `&Tab\;` / `&\#x09;` 绕过）。 */
function readEntityAt(input: string, ampPos: number, end: number): { cp: number; nextP: number } | null {
  let q = skipSinglePunctEscape(input, ampPos + 1, end);
  if (q >= end) return null;
  if (input[q] === '#') {
    q = skipSinglePunctEscape(input, q + 1, end);
    if (q >= end) return null;
    const isHex = input[q] === 'x' || input[q] === 'X';
    if (isHex) q += 1;
    let digits = '';
    while (q < end) {
      const ch = input[q]!;
      if (isHex ? /[0-9a-fA-F]/.test(ch) : ch >= '0' && ch <= '9') {
        digits += ch;
        q += 1;
      } else {
        break;
      }
    }
    if (!digits) return null;
    const semiPos = skipSinglePunctEscape(input, q, end);
    const nextP = semiPos < end && input[semiPos] === ';' ? semiPos + 1 : q;
    const parsed = Number.parseInt(digits, isHex ? 16 : 10);
    return {
      cp: Number.isFinite(parsed) && parsed >= 0 && parsed <= 0x10ffff ? parsed : -1,
      nextP,
    };
  }
  let name = '';
  while (q < end && name.length < 8) {
    const uq = skipSinglePunctEscape(input, q, end);
    if (uq >= end) break;
    const ch = input[uq]!;
    name += ch;
    q = uq + 1;
    if (ch === ';') break;
  }
  if (name === 'colon;') return { cp: 58, nextP: q };
  if (name === 'Tab;') return { cp: 9, nextP: q };
  if (name === 'NewLine;') return { cp: 10, nextP: q };
  return null;
}

/** 零分配流式归一化反斜杠标点转义、HTML5 命名/数字实体（含实体内转义）与空白/BOM，判定危险 URL scheme。 */
function hasDangerousSchemePrefix(input: string, start: number, end: number, stopChar = ''): boolean {
  let scheme = '';
  let p = start;
  while (p < end) {
    const raw = input[p]!;
    if (raw === ' ' || raw === '\r' || raw === '\n' || raw === '>' || (stopChar && raw === stopChar)) {
      return false;
    }
    let cp = -1;
    let nextP = p + 1;
    if (raw === '\\' && p + 1 < end && ASCII_PUNCT_RE.test(input[p + 1]!)) {
      // 若反斜杠后紧接实体前缀 `&`，跳过反斜杠以便下一轮正常解码实体（如 `java\&#x09;script:` / `\&colon;`）
      if (input[p + 1] === '&') {
        p += 1;
        continue;
      }
      cp = input.charCodeAt(p + 1);
      nextP = p + 2;
    } else if (raw === '&') {
      const ent = readEntityAt(input, p, end);
      if (ent) {
        cp = ent.cp;
        nextP = ent.nextP;
      } else {
        cp = 38;
      }
    } else {
      cp = input.charCodeAt(p);
    }
    p = nextP;
    if (cp < 0 || cp <= 0x20 || isHorizWsOrBom(cp)) continue;
    if (cp >= 65 && cp <= 90) cp += 32;
    scheme += String.fromCharCode(cp);
    if (
      !('javascript:'.startsWith(scheme) || 'vbscript:'.startsWith(scheme) || 'data:'.startsWith(scheme))
    ) {
      return false;
    }
    if (scheme === 'javascript:' || scheme === 'vbscript:' || scheme === 'data:') {
      return true;
    }
  }
  return false;
}

function neutralizeDestAt(line: string, start: number, stopAtParen: boolean): string {
  let p = start;
  while (p < line.length && isHorizWsOrBom(line.charCodeAt(p))) p += 1;
  let inAngle = false;
  if (p < line.length && line[p] === '<') {
    inAngle = true;
    p += 1;
    while (p < line.length && isHorizWsOrBom(line.charCodeAt(p))) p += 1;
  }
  const destStart = p;
  if (!hasDangerousSchemePrefix(line, destStart, line.length, !inAngle && stopAtParen ? ')' : '')) {
    return line;
  }
  while (p < line.length) {
    const ch = line[p]!;
    if (ch === ' ' || ch === '\r' || ch === '\n' || ch === '>') break;
    if (!inAngle && stopAtParen && ch === ')') break;
    p += 1;
  }
  return `${line.slice(0, destStart)}#blocked:${line.slice(p)}`;
}

function neutralizeInlineLinks(text: string): string {
  if (!text.includes('](')) return text;
  let out = '';
  let cursor = 0;
  let pos = 0;
  while (pos < text.length) {
    const idx = text.indexOf('](', pos);
    if (idx < 0) break;
    let p = idx + 2;
    while (p < text.length && isHorizWsOrBom(text.charCodeAt(p))) p += 1;
    let inAngle = false;
    if (p < text.length && text[p] === '<') {
      inAngle = true;
      p += 1;
      while (p < text.length && isHorizWsOrBom(text.charCodeAt(p))) p += 1;
    }
    const destStart = p;
    if (hasDangerousSchemePrefix(text, destStart, text.length, inAngle ? '>' : ')')) {
      while (p < text.length) {
        const ch = text[p]!;
        if (ch === ' ' || ch === '\r' || ch === '\n' || ch === '>') break;
        if (!inAngle && ch === ')') break;
        p += 1;
      }
      out += text.slice(cursor, destStart);
      out += '#blocked:';
      cursor = p;
      pos = p;
    } else {
      pos = idx + 2;
    }
  }
  if (cursor === 0) return text;
  out += text.slice(cursor);
  return out;
}

function neutralizeRefDefInLine(line: string): string {
  if (!line.includes(']:')) return line;
  const start = stripContainerPrefix(line, true);
  if (line[start] !== '[') return line;
  const colonEnd = findRefDefColonEnd(line, start);
  if (colonEnd < 0) return line;
  return neutralizeDestAt(line, colonEnd, false);
}

function neutralizeAutolinks(text: string): string {
  if (!text.includes('<')) return text;
  let out = '';
  let cursor = 0;
  let pos = 0;
  while (pos < text.length) {
    const lt = text.indexOf('<', pos);
    if (lt < 0) break;
    let p = lt + 1;
    let stoppedAtNextLt = false;
    while (p < text.length) {
      const ch = text[p]!;
      if (ch === '<') {
        stoppedAtNextLt = true;
        break;
      }
      if (ch === ' ' || ch === '\r' || ch === '\n' || ch === '>') break;
      p += 1;
    }
    if (stoppedAtNextLt) {
      pos = p;
      continue;
    }
    if (p > lt + 1 && hasDangerousSchemePrefix(text, lt + 1, p)) {
      out += text.slice(cursor, lt);
      out += `&lt;${text.slice(lt + 1, p)}`;
      cursor = p;
      pos = p;
    } else {
      pos = p + 1;
    }
  }
  if (cursor === 0) return text;
  out += text.slice(cursor);
  return out;
}

function neutralizeLinkTargets(text: string): string {
  // 行内/图片链接：`](<scheme:...)` / `](scheme:...)`（严格 O(N)，覆盖实体/反斜杠/Unicode 空白/BOM）
  let out = neutralizeInlineLinks(text);
  // 引用式链接定义（含嵌套 blockquote `>`、列表前缀 ≥4 空格缩进与转义 `\]` 标签）
  if (out.includes(']:')) {
    out = out.includes('\n') ? out.split('\n').map(neutralizeRefDefInLine).join('\n') : neutralizeRefDefInLine(out);
  }
  // 危险协议自动链接：`<javascript:...>` / `<data:...>` / `<vbscript:...>`（严格 O(N)）
  return neutralizeAutolinks(out);
}

function isBlankHorizWsLine(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    if (!isHorizWsOrBom(s.charCodeAt(i))) return false;
  }
  return true;
}

/** 严格空格空行（仅 ASCII `' '`）：规避 `marked@16.4.2` 不将 `\t` 视为空行/闭合围栏尾空白的差异（对全解析器均 fail-closed）。 */
function isStrictSpaceLine(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] !== ' ') return false;
  }
  return true;
}

/** 检测行尾是否为 `](` 加任意水平空白/BOM（覆盖全部 18 个 JS `\s` 与 `\ufeff`，严格 O(N) 零正则）。 */
function endsWithLinkOpenParen(s: string): boolean {
  let p = s.length;
  while (p > 0 && isHorizWsOrBom(s.charCodeAt(p - 1))) p -= 1;
  return p >= 2 && s[p - 2] === ']' && s[p - 1] === '(';
}

function isClosingFenceText(
  line: string,
  idx: number,
  char: '`' | '~',
  minLen: number,
  allowTabs = false,
  allowMixedClose = false,
): boolean {
  let p = idx;
  while (p < line.length && line[p] === char) p += 1;
  if (p - idx < minLen) return false;
  if (allowMixedClose) {
    // 兼容 marked@16.4.2 围栏正则 `Oe`：闭合行在 `\1` 后允许混合 `[~`]*`（剥离混合尾使四解析器严格一致闭合）
    while (p < line.length && (line[p] === '~' || line[p] === '`')) p += 1;
  }
  for (let i = p; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch !== ' ' && !(allowTabs && ch === '\t')) return false;
  }
  return true;
}

function matchOpeningFenceText(line: string, idx: number): { char: '`' | '~'; len: number } | null {
  const ch = line[idx];
  if (ch !== '`' && ch !== '~') return null;
  let p = idx;
  while (p < line.length && line[p] === ch) p += 1;
  const len = p - idx;
  if (len < 3) return null;
  if (ch === '`' && line.indexOf('`', p) >= 0) return null;
  return { char: ch, len };
}

interface Col0FenceState {
  char: '`' | '~';
  len: number;
}

function stripLeadingBoms(text: string): string {
  return text.replace(/^\ufeff+/, '');
}

/** 剥离纯空列表标记行（如 `- ` / `1. ` / `> -   `）尾部 ASCII 空白，消除 `marked@16.4.2` 与 `micromark@4.0.2` 空列表分歧。 */
function stripTrailingWsOnEmptyListMarker(line: string): string {
  let i = 0;
  let sawList = false;
  let lastMarkerEnd = -1;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === ' ' || ch === '\t' || ch === '>') {
      i += 1;
      continue;
    }
    if ((ch === '-' || ch === '*' || ch === '+') && (i + 1 >= line.length || line[i + 1] === ' ' || line[i + 1] === '\t')) {
      sawList = true;
      lastMarkerEnd = i + 1;
      i += 1;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      let j = i;
      while (j < line.length && j - i < 9 && line[j]! >= '0' && line[j]! <= '9') j += 1;
      if (j < line.length && (line[j] === '.' || line[j] === ')') && (j + 1 >= line.length || line[j + 1] === ' ' || line[j + 1] === '\t')) {
        sawList = true;
        lastMarkerEnd = j + 1;
        i = j + 1;
        continue;
      }
    }
    return line;
  }
  return sawList && lastMarkerEnd >= 0 && lastMarkerEnd < line.length ? line.slice(0, lastMarkerEnd) : line;
}

/** 判定 CommonMark §4.1 主题分隔线（`-`/`*`/`_` 重复 ≥3 次，仅含可选空格/制表符），优先于列表标记。 */
function isThematicBreak(line: string, start: number): boolean {
  if (start >= line.length) return false;
  const marker = line[start]!;
  if (marker !== '-' && marker !== '*' && marker !== '_') return false;
  let count = 0;
  for (let i = start; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === marker) count += 1;
    else if (ch !== ' ' && ch !== '\t') return false;
  }
  return count >= 3;
}

/** 判定 `line[start..]` 是否为 CommonMark §4.3 Setext 标题下划线（1+ 个 `=` 或 `-` 后仅含可选空格/制表符）。 */
function isSetextUnderline(line: string, start: number): boolean {
  if (start >= line.length) return false;
  const marker = line[start]!;
  if (marker !== '=' && marker !== '-') return false;
  let p = start;
  while (p < line.length && line[p] === marker) p += 1;
  while (p < line.length) {
    const ch = line[p]!;
    if (ch !== ' ' && ch !== '\t') return false;
    p += 1;
  }
  return true;
}

/** 判定 `line[start..]` 是否为 CommonMark §4.2 ATX 标题（1–6 个 `#` 后接空白或行尾）。 */
function isAtxHeadingStart(line: string, start: number): boolean {
  if (start >= line.length || line[start] !== '#') return false;
  let p = start;
  while (p < line.length && p - start < 6 && line[p] === '#') p += 1;
  return p - start <= 6 && (p >= line.length || line[p] === ' ' || line[p] === '\t');
}

/** 检测非列 0 行在剥离空白/BOM/`>`/列表标记后是否以 ` ``` ` 或 `~~~` 开头（防 1–3 空格或嵌套围栏反转列 0 奇偶态）。 */
function hasPotentialNonCol0FenceMarker(line: string): boolean {
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (isHorizWsOrBom(line.charCodeAt(i)) || ch === '>') {
      i += 1;
      continue;
    }
    if ((ch === '-' || ch === '*' || ch === '+') && (i + 1 >= line.length || isHorizWsOrBom(line.charCodeAt(i + 1)))) {
      i += 1;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      let j = i;
      while (j < line.length && j - i < 9 && line[j]! >= '0' && line[j]! <= '9') j += 1;
      if (j < line.length && (line[j] === '.' || line[j] === ')') && (j + 1 >= line.length || isHorizWsOrBom(line.charCodeAt(j + 1)))) {
        i = j + 1;
        continue;
      }
    }
    break;
  }
  if (i === 0 || i >= line.length) return false;
  const fc = line[i]!;
  if (fc !== '`' && fc !== '~') return false;
  let end = i;
  while (end < line.length && line[end] === fc) end += 1;
  return end - i >= 3;
}

/** 仅在容器前缀行（`>`/列表标记）或前导空白后接围栏标记时，按 4 列制表位展开前导容器 `\t`（纯 `\t` 行保持原样）。 */
function expandLeadingContainerTabs(line: string): string {
  if (!line.includes('\t')) return line;
  let col = 0;
  let i = 0;
  let sawContainer = false;
  let sawTab = false;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === ' ') {
      col += 1;
      i += 1;
      continue;
    }
    if (ch === '\t') {
      sawTab = true;
      col += 4 - (col % 4);
      i += 1;
      continue;
    }
    if (ch === '>') {
      sawContainer = true;
      col += 1;
      i += 1;
      continue;
    }
    if ((ch === '-' || ch === '*' || ch === '+') && (i + 1 >= line.length || line[i + 1] === ' ' || line[i + 1] === '\t')) {
      sawContainer = true;
      col += 1;
      i += 1;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      let j = i;
      while (j < line.length && j - i < 9 && line[j]! >= '0' && line[j]! <= '9') j += 1;
      if (j < line.length && (line[j] === '.' || line[j] === ')') && (j + 1 >= line.length || line[j + 1] === ' ' || line[j + 1] === '\t')) {
        sawContainer = true;
        col += j + 1 - i;
        i = j + 1;
        continue;
      }
    }
    break;
  }
  if (!sawTab) return line;
  let hasFenceAfter = false;
  if (!sawContainer && i < line.length && (line[i] === '`' || line[i] === '~')) {
    let e = i;
    while (e < line.length && line[e] === line[i]) e += 1;
    hasFenceAfter = e - i >= 3;
  }
  if (!sawContainer && !hasFenceAfter) return line;
  let c = 0;
  let out = '';
  for (let k = 0; k < i; k += 1) {
    const ch = line[k]!;
    if (ch === '\t') {
      const adv = 4 - (c % 4);
      out += ' '.repeat(adv);
      c += adv;
    } else {
      out += ch;
      c += 1;
    }
  }
  return out + line.slice(i);
}

/** 剥离纯闭合围栏行（可选容器前缀 + ≥3 同字符反引号/波浪线）尾部的 `[ \t]+`，消除 marked/micromark 闭合分歧。 */
function stripTrailingWsOnFenceLine(line: string): string {
  const start = stripContainerPrefix(line, true);
  if (start >= line.length) return line;
  const fc = line[start]!;
  if (fc !== '`' && fc !== '~') return line;
  let end = start;
  while (end < line.length && line[end] === fc) end += 1;
  if (end - start < 3 || end >= line.length) return line;
  for (let k = end; k < line.length; k += 1) {
    if (line[k] !== ' ' && line[k] !== '\t') return line;
  }
  return line.slice(0, end);
}

/** 检测行是否以围栏标记（可选前导容器前缀）开头，用于 `[label]:` 冒号转义预判。 */
function startsWithAnyFenceMarker(line: string): boolean {
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (isHorizWsOrBom(line.charCodeAt(i)) || ch === '>') {
      i += 1;
      continue;
    }
    break;
  }
  if (i >= line.length) return false;
  const fc = line[i]!;
  if (fc !== '`' && fc !== '~') return false;
  let end = i;
  while (end < line.length && line[end] === fc) end += 1;
  return end - i >= 3;
}

/** 严格列 0 围栏步进（无前导空格/制表符/容器标记，四解析器语义完全一致）；闭合行允许并剥离尾部 `\t`。 */
function stepCol0Fence(
  state: { fence: Col0FenceState | null },
  line: string,
): { kind: 'inside' | 'open' | 'close' | 'outside'; normalizedLine: string } {
  if (state.fence) {
    let lead = 0;
    while (lead < 3 && lead < line.length && line[lead] === ' ') lead += 1;
    if (isClosingFenceText(line, lead, state.fence.char, state.fence.len, true, true)) {
      let end = lead;
      while (end < line.length && line[end] === state.fence.char) end += 1;
      state.fence = null;
      return { kind: 'close', normalizedLine: line.slice(0, end) };
    }
    return { kind: 'inside', normalizedLine: line };
  }
  const opened = matchOpeningFenceText(line, 0);
  if (opened) {
    state.fence = opened;
    return { kind: 'open', normalizedLine: line };
  }
  return { kind: 'outside', normalizedLine: line };
}

interface ContainerFrame {
  kind: 'bq' | 'list';
  minCol: number;
  hasContent: boolean;
}

interface NestedFenceState {
  char: '`' | '~';
  len: number;
  frames: ContainerFrame[];
  closePrefix: string;
}

interface NestedFenceTracker {
  fence: NestedFenceState | null;
  activeFrames: ContainerFrame[];
  inParagraph: boolean;
}

function buildFramesClosePrefix(frames: ContainerFrame[]): string {
  let out = '';
  for (const f of frames) {
    out += f.kind === 'bq' ? '> ' : ' '.repeat(f.minCol);
  }
  return out;
}

/** 按 CommonMark §2.2/§5.1/§5.2（含 `>` 后 `\t` 仅消耗 1 虚拟空格）逐层匹配既有容器栈，仅供 `closeUnclosedFence` 使用。 */
function stepNestedFenceTracker(tracker: NestedFenceTracker, line: string): string | null {
  const consumeWs = (
    pIn: number,
    colIn: number,
    virtIn: number,
  ): { p: number; col: number; relCol: number } => {
    let p = pIn;
    let col = colIn;
    let relCol = virtIn;
    while (p < line.length) {
      const ch = line[p]!;
      if (ch === ' ') {
        p += 1;
        col += 1;
        relCol += 1;
      } else if (ch === '\t') {
        const adv = 4 - (col % 4);
        p += 1;
        col += adv;
        relCol += adv;
      } else {
        break;
      }
    }
    return { p, col, relCol };
  };

  if (tracker.fence) {
    const f = tracker.fence;
    let p = 0;
    let col = 0;
    let virt = 0;
    let matched = true;
    for (let i = 0; i < f.frames.length; i += 1) {
      const frame = f.frames[i]!;
      const ws = consumeWs(p, col, virt);
      p = ws.p;
      col = ws.col;
      virt = 0;
      if (p >= line.length) {
        // 若后续仍有未匹配的引用层 `>`，则空白行已退出该引用块并隐式闭合围栏
        for (let j = i; j < f.frames.length; j += 1) {
          if (f.frames[j]!.kind === 'bq') {
            matched = false;
            break;
          }
        }
        if (matched) return null;
        break;
      }
      if (frame.kind === 'list') {
        if (ws.relCol < frame.minCol) {
          matched = false;
          break;
        }
        virt = ws.relCol - frame.minCol;
      } else {
        if (ws.relCol > 3 || line[p] !== '>') {
          matched = false;
          break;
        }
        p += 1;
        col += 1;
        if (p < line.length && line[p] === ' ') {
          p += 1;
          col += 1;
        } else if (p < line.length && line[p] === '\t') {
          virt = 4 - (col % 4) - 1;
          p += 1;
          col += 1;
        }
      }
    }
    if (matched) {
      const ws = consumeWs(p, col, virt);
      if (ws.p >= line.length) return null;
      if (ws.relCol <= 3 && isClosingFenceText(line, ws.p, f.char, f.len, false, true)) {
        let end = ws.p;
        while (end < line.length && line[end] === f.char) end += 1;
        tracker.fence = null;
        tracker.inParagraph = false;
        return end < line.length ? line.slice(0, end) : null;
      }
      return null;
    }
    tracker.fence = null;
    tracker.inParagraph = false;
  }

  // 辅助：判断给定位置是否开启块级中断结构（用于区分懒惰段落续行与真实退容器）
  const isBlockInterruptAt = (pos: number): boolean => {
    if (pos >= line.length) return true;
    const c = line[pos]!;
    if (c === '>' || isThematicBreak(line, pos) || isAtxHeadingStart(line, pos) || matchOpeningFenceText(line, pos)) {
      return true;
    }
    if ((c === '-' || c === '*' || c === '+') && (pos + 1 >= line.length || line[pos + 1] === ' ' || line[pos + 1] === '\t')) {
      return true;
    }
    if (c >= '0' && c <= '9') {
      let ne = pos;
      while (ne < line.length && ne - pos < 9 && line[ne]! >= '0' && line[ne]! <= '9') ne += 1;
      if (ne > pos && (line[ne] === '.' || line[ne] === ')') && (ne + 1 >= line.length || line[ne + 1] === ' ' || line[ne + 1] === '\t')) {
        return true;
      }
    }
    return false;
  };

  // 空行（含无活跃容器时）立即终止段落态，并弹空尚未接收正文的列表栈（修复 R25 P1-1）
  if (isStrictSpaceLine(line)) {
    while (tracker.activeFrames.length > 0) {
      const tail = tracker.activeFrames[tracker.activeFrames.length - 1]!;
      if (tail.kind === 'list' && !tail.hasContent) tracker.activeFrames.pop();
      else break;
    }
    tracker.inParagraph = false;
    return null;
  }

  // 先匹配既有活跃容器栈前缀，再允许在其内开启新容器或新围栏
  let p = 0;
  let col = 0;
  let virt = 0;
  let matchedCount = 0;
  for (let i = 0; i < tracker.activeFrames.length; i += 1) {
    const frame = tracker.activeFrames[i]!;
    const ws = consumeWs(p, col, virt);
    if (ws.p >= line.length) {
      // CommonMark §5.2：空行立即终止尚未接收正文的空列表项
      while (tracker.activeFrames.length > 0) {
        const tail = tracker.activeFrames[tracker.activeFrames.length - 1]!;
        if (tail.kind === 'list' && !tail.hasContent) tracker.activeFrames.pop();
        else break;
      }
      tracker.inParagraph = false;
      return null;
    }
    if (frame.kind === 'list') {
      if (ws.relCol < frame.minCol) {
        if (tracker.inParagraph && !isBlockInterruptAt(ws.p)) {
          // 懒惰段落续行：保留活跃列表栈，避免后续缩进围栏被误判为顶层围栏
          return null;
        }
        break;
      }
      frame.hasContent = true;
      p = ws.p;
      col = ws.col;
      virt = ws.relCol - frame.minCol;
      matchedCount += 1;
    } else {
      if (ws.relCol > 3 || line[ws.p] !== '>') {
        if (tracker.inParagraph && !isBlockInterruptAt(ws.p)) {
          return null;
        }
        break;
      }
      p = ws.p + 1;
      col = ws.col + 1;
      virt = 0;
      if (p < line.length && line[p] === ' ') {
        p += 1;
        col += 1;
      } else if (p < line.length && line[p] === '\t') {
        virt = 4 - (col % 4) - 1;
        p += 1;
        col += 1;
      }
      matchedCount += 1;
    }
  }
  // 退出既有容器（如列表切列表 `1. a` -> `2. b` / `- a` -> `+`）时须同步复位段落态（修复 R25 P1-2）
  if (matchedCount < tracker.activeFrames.length) {
    tracker.inParagraph = false;
  }
  tracker.activeFrames.length = matchedCount;

  while (p < line.length) {
    const ws = consumeWs(p, col, virt);
    p = ws.p;
    col = ws.col;
    virt = 0;
    if (p >= line.length) {
      while (tracker.activeFrames.length > 0) {
        const tail = tracker.activeFrames[tracker.activeFrames.length - 1]!;
        if (tail.kind === 'list' && !tail.hasContent) tracker.activeFrames.pop();
        else break;
      }
      tracker.inParagraph = false;
      return null;
    }
    if (ws.relCol > 3) {
      // CommonMark §4.4：缩进代码块不可中断段落，段落内 ≥4 空格缩进仍属段落续行（保留 `inParagraph`）
      return null;
    }
    // CommonMark §4.1：主题分隔线优先于列表标记
    if (isThematicBreak(line, p)) {
      tracker.inParagraph = false;
      return null;
    }
    // CommonMark §4.3：Setext 标题下划线终止段落（防 `1. x\n   --\ny\n    ```js` 误把 `y` 当作懒惰续行）
    if (tracker.inParagraph && isSetextUnderline(line, p)) {
      tracker.inParagraph = false;
      return null;
    }
    if (isAtxHeadingStart(line, p)) {
      tracker.inParagraph = false;
      return null;
    }
    const ch = line[p]!;
    if (ch === '>') {
      tracker.activeFrames.push({ kind: 'bq', minCol: 0, hasContent: true });
      tracker.inParagraph = false;
      p += 1;
      col += 1;
      if (p < line.length && line[p] === ' ') {
        p += 1;
        col += 1;
      } else if (p < line.length && line[p] === '\t') {
        virt = 4 - (col % 4) - 1;
        p += 1;
        col += 1;
      }
      continue;
    }

    let markerEnd = -1;
    let markerWidth = 0;
    let orderedStartNum = -1;
    if (
      (ch === '-' || ch === '*' || ch === '+') &&
      (p + 1 >= line.length || line[p + 1] === ' ' || line[p + 1] === '\t')
    ) {
      markerEnd = p + 1;
      markerWidth = 1;
    } else if (ch >= '0' && ch <= '9') {
      let numEnd = p;
      while (numEnd < line.length && numEnd - p < 9 && line[numEnd]! >= '0' && line[numEnd]! <= '9') {
        numEnd += 1;
      }
      if (
        numEnd > p &&
        (numEnd >= line.length ||
          ((line[numEnd] === '.' || line[numEnd] === ')') &&
            (numEnd + 1 >= line.length || line[numEnd + 1] === ' ' || line[numEnd + 1] === '\t')))
      ) {
        if (numEnd < line.length) {
          markerEnd = numEnd + 1;
          markerWidth = numEnd - p + 1;
          orderedStartNum = Number.parseInt(line.slice(p, numEnd), 10);
        }
      }
    }
    if (markerEnd >= 0) {
      const mCol = col + markerWidth;
      const afterMarker = consumeWs(markerEnd, mCol, 0);
      const isEmptyItem = afterMarker.p >= line.length;
      // CommonMark §5.2：空列表项与起始号 !== 1 的有序列表不可中断段落
      if (tracker.inParagraph && (isEmptyItem || (orderedStartNum >= 0 && orderedStartNum !== 1))) {
        tracker.inParagraph = true;
        return null;
      }
      if (isEmptyItem) {
        tracker.activeFrames.push({ kind: 'list', minCol: ws.relCol + markerWidth + 1, hasContent: false });
        tracker.inParagraph = false;
        return null;
      }
      const wide = afterMarker.relCol > 4;
      const minCol = ws.relCol + markerWidth + (wide ? 1 : afterMarker.relCol);
      tracker.activeFrames.push({ kind: 'list', minCol, hasContent: true });
      tracker.inParagraph = false;
      if (wide) {
        p = markerEnd + 1;
        col = mCol + 1;
        virt = line[markerEnd] === '\t' ? 4 - (mCol % 4) - 1 : 0;
      } else {
        p = afterMarker.p;
        col = afterMarker.col;
        virt = 0;
      }
      continue;
    }

    const opened = matchOpeningFenceText(line, p);
    if (opened) {
      const frames = tracker.activeFrames.slice();
      tracker.fence = {
        char: opened.char,
        len: opened.len,
        frames,
        closePrefix: buildFramesClosePrefix(frames),
      };
      tracker.inParagraph = false;
      return null;
    }
    tracker.inParagraph = true;
    return null;
  }
  return null;
}

/** 跳过无歧义列 0 代码围栏处理跨行链接目标、引用嵌套（`>` / 列表 ≥4 空格缩进）与跨行/转义 `\]` 引用标签；遇非列 0 围栏或冒号悬空即永久 fail-closed。 */
function neutralizeMultilineDangerousLinks(markdown: string): string {
  const lines = stripLeadingBoms(markdown).replace(/\r\n|\r/g, '\n').split('\n');
  const col0State: { fence: Col0FenceState | null } = { fence: null };
  let fenceSkipPoisoned = false;
  let afterRefDefColon = false;
  let pendingRefLabel = false;
  const neutralizeNextLineDest = (nextIdx: number, stopAtParen: boolean): void => {
    let idx = nextIdx;
    while (idx < lines.length) {
      const nextLine = lines[idx]!;
      const destStart = stripContainerPrefix(nextLine, true);
      // 跳过仅含水平空白/BOM 的中间行（marked@16.4.2 不会因含 `\t`/`\u00a0` 的空行断开段落）
      if (isBlankHorizWsLine(nextLine.slice(destStart))) {
        idx += 1;
        continue;
      }
      lines[idx] = neutralizeDestAt(nextLine, destStart, stopAtParen);
      return;
    }
  };
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    if (!fenceSkipPoisoned) {
      if (
        col0State.fence === null &&
        (hasPotentialNonCol0FenceMarker(rawLine) ||
          (afterRefDefColon && startsWithAnyFenceMarker(rawLine)))
      ) {
        fenceSkipPoisoned = true;
      } else {
        const step = stepCol0Fence(col0State, rawLine);
        lines[i] = step.normalizedLine;
        if (step.kind === 'open') {
          pendingRefLabel = false;
          afterRefDefColon = false;
          continue;
        }
        if (step.kind === 'inside' || step.kind === 'close') {
          continue;
        }
      }
    }
    const line = lines[i]!;
    const start = stripContainerPrefix(line, true);
    const stripped = line.slice(start);
    if (!isBlankHorizWsLine(stripped)) {
      afterRefDefColon = false;
    }
    if (pendingRefLabel && !isBlankHorizWsLine(stripped)) {
      const closeEnd = findPendingRefLabelClose(stripped);
      if (closeEnd >= 0) {
        if (isBlankHorizWsLine(stripped.slice(closeEnd))) {
          afterRefDefColon = true;
          neutralizeNextLineDest(i + 1, false);
        } else {
          lines[i] = neutralizeDestAt(line, start + closeEnd, false);
        }
        pendingRefLabel = false;
      } else if (closeEnd === -1) {
        pendingRefLabel = false;
      } else if (closeEnd === -2) {
        pendingRefLabel = hasUnclosedOpenBracket(stripped);
      }
    }
    if (!pendingRefLabel && hasUnclosedOpenBracket(stripped)) {
      pendingRefLabel = true;
    }
    if (endsWithLinkOpenParen(stripped)) {
      neutralizeNextLineDest(i + 1, true);
    } else if (stripped[0] === '[') {
      const colonEnd = findRefDefColonEnd(stripped, 0);
      if (colonEnd >= 0) {
        if (isBlankHorizWsLine(stripped.slice(colonEnd))) {
          afterRefDefColon = true;
          neutralizeNextLineDest(i + 1, false);
        } else {
          lines[i] = neutralizeDestAt(line, start + colonEnd, false);
        }
      }
    }
  }
  return lines.join('\n');
}

function escapeRawHtmlSegment(plain: string): string {
  return neutralizeLinkTargets(
    plain
      .replace(RAW_HTML_SPECIAL_RE, '&lt;$1')
      .replace(RAW_HTML_TAG_RE, '&lt;$1'),
  );
}

/** 单行字段专用：不做围栏开启状态机判定（避免孤立 ```` ``` ```` 前缀关掉整行转义）。 */
function escapeUnsafeHtmlTagsInline(text: string): string {
  return escapeRawHtmlSegment(text);
}

interface InlineLinkState {
  linkOpen: boolean;
  inAngle: boolean;
  parenDepth: number;
  titleQuote: '"' | "'" | null;
  bracketDepth: number;
  openTilde1: boolean;
  openTilde2: boolean;
}

function createInlineLinkState(): InlineLinkState {
  return {
    linkOpen: false,
    inAngle: false,
    parenDepth: 0,
    titleQuote: null,
    bracketDepth: 0,
    openTilde1: false,
    openTilde2: false,
  };
}

function resetInlineLinkState(state: InlineLinkState): void {
  state.linkOpen = false;
  state.inAngle = false;
  state.parenDepth = 0;
  state.titleQuote = null;
  state.bracketDepth = 0;
  state.openTilde1 = false;
  state.openTilde2 = false;
}

/** 跟踪 CommonMark §6.3/§6.5 链接与引用标签开闭态及 marked GFM 删除线 `~`/`~~`（跨非空行，空行或围栏复位），严格 O(N)。 */
function advanceInlineLinkState(
  state: InlineLinkState,
  text: string,
  nextCharAfter = '',
  prevCharBefore = '',
): void {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < text.length && ASCII_PUNCT_RE.test(text[i + 1]!)) {
      i += 1;
      continue;
    }
    if (ch === '~') {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === '~') runEnd += 1;
      const runLen = runEnd - i;
      const before = i > 0 ? text[i - 1]! : prevCharBefore;
      const after = runEnd < text.length ? text[runEnd]! : nextCharAfter;
      const canClose = before !== '' && !/[\s~]/.test(before);
      const canOpen = after !== '' && !/\s/.test(after);
      if (runLen === 1) {
        if (state.openTilde1) {
          if (canClose) state.openTilde1 = false;
        } else if (canOpen) {
          state.openTilde1 = true;
        }
      } else if (runLen === 2) {
        if (state.openTilde2) {
          if (canClose) state.openTilde2 = false;
        } else if (canOpen) {
          state.openTilde2 = true;
        }
      }
      i = runEnd - 1;
      continue;
    }
    if (state.linkOpen) {
      if (state.titleQuote) {
        if (ch === state.titleQuote) state.titleQuote = null;
        continue;
      }
      if (state.inAngle) {
        if (ch === '>') state.inAngle = false;
        continue;
      }
      if (ch === '"' || ch === "'") {
        state.titleQuote = ch;
      } else if (ch === '<') {
        state.inAngle = true;
      } else if (ch === '(') {
        state.parenDepth += 1;
      } else if (ch === ')') {
        state.parenDepth -= 1;
        if (state.parenDepth <= 0) {
          state.linkOpen = false;
          state.parenDepth = 0;
        }
      }
    } else if (ch === '[') {
      state.bracketDepth += 1;
    } else if (ch === ']') {
      if (state.bracketDepth > 0) state.bracketDepth -= 1;
      if (text[i + 1] === '(') {
        state.linkOpen = true;
        state.inAngle = false;
        state.parenDepth = 1;
        state.titleQuote = null;
        i += 1;
      }
    }
  }
}

/** 判定紧接反引号之前是否存在未闭合的 CommonMark §6.6 尖括号自动链接（含非字母开头的邮件地址）或 GFM 裸 URL 自动链接（允许含 `>`）。 */
function hasOpenAutolinkOrUrlBefore(plain: string): boolean {
  let tokStart = plain.length;
  while (tokStart > 0) {
    if (isHorizWsOrBom(plain.charCodeAt(tokStart - 1))) break;
    tokStart -= 1;
  }
  const token = plain.slice(tokStart);
  if (!token) return false;
  if (token.includes('<')) return true;
  return /(?:(?:https?|ftp):\/\/|www\.)/i.test(token);
}

function countBlockquoteDepth(line: string, prefixLen: number): number {
  let depth = 0;
  for (let i = 0; i < prefixLen; i += 1) {
    if (line[i] === '>') depth += 1;
  }
  return depth;
}

/** 严格 O(N) 按 GFM `splitCells` 语义计数表格单元格（跳过可选首尾单 `|`，按反斜杠奇偶性识别未转义 `|`）。 */
function countTableCells(stripped: string): number {
  let start = 0;
  let end = stripped.length;
  while (start < end && isHorizWsOrBom(stripped.charCodeAt(start))) start += 1;
  while (end > start && isHorizWsOrBom(stripped.charCodeAt(end - 1))) end -= 1;
  if (start >= end) return 0;
  if (stripped[start] === '|') start += 1;
  if (end > start && stripped[end - 1] === '|') {
    let bs = 0;
    for (let k = end - 2; k >= start && stripped[k] === '\\'; k -= 1) bs += 1;
    if (bs % 2 === 0) end -= 1;
  }
  let cells = 1;
  let bs = 0;
  for (let i = start; i < end; i += 1) {
    const ch = stripped[i]!;
    if (ch === '\\') {
      bs += 1;
    } else if (ch === '|') {
      if (bs % 2 === 0) cells += 1;
      bs = 0;
    } else {
      bs = 0;
    }
  }
  return cells;
}

/** 严格 O(N) 判定 GFM 表格分隔行并返回列数（无效返回 `0`；须含 `|`，每格仅允许可选首尾 `:` 与至少一个 `-`）。 */
function getTableDelimiterColumnCount(stripped: string): number {
  let start = 0;
  let end = stripped.length;
  while (start < end && isHorizWsOrBom(stripped.charCodeAt(start))) start += 1;
  while (end > start && isHorizWsOrBom(stripped.charCodeAt(end - 1))) end -= 1;
  const pipeIdx = stripped.indexOf('|', start);
  if (start >= end || pipeIdx < 0 || pipeIdx >= end) return 0;
  if (stripped[start] === '|') start += 1;
  if (end > start && stripped[end - 1] === '|') end -= 1;
  if (start >= end) return 0;
  let cells = 0;
  let cellStart = start;
  for (let i = start; i <= end; i += 1) {
    if (i < end && stripped[i] !== '|') continue;
    let a = cellStart;
    let b = i;
    while (a < b && isHorizWsOrBom(stripped.charCodeAt(a))) a += 1;
    while (b > a && isHorizWsOrBom(stripped.charCodeAt(b - 1))) b -= 1;
    if (a < b && stripped[a] === ':') a += 1;
    if (b > a && stripped[b - 1] === ':') b -= 1;
    if (a >= b) return 0;
    for (let k = a; k < b; k += 1) {
      if (stripped[k] !== '-') return 0;
    }
    cells += 1;
    cellStart = i + 1;
  }
  return cells;
}

/** 按 GFM `splitCells` 反斜杠奇偶性切分未转义 `|`，偶数下标为单元格文本、奇数下标为 `|` 分隔符。 */
function splitTableRowPreservePipes(line: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let backslashes = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '\\') {
      backslashes += 1;
    } else if (ch === '|') {
      if (backslashes % 2 === 0) {
        parts.push(line.slice(start, i));
        parts.push('|');
        start = i + 1;
      }
      backslashes = 0;
    } else {
      backslashes = 0;
    }
  }
  parts.push(line.slice(start));
  return parts;
}

/** 判断 `line[0..end)` 是否以未被转义的 `~` 结尾（匹配 marked@16.4.2 GFM `inline.text` 吞噬 `~+\`` 行为）。 */
function endsWithUnescapedTilde(line: string, end: number): boolean {
  if (end <= 0 || line[end - 1] !== '~') return false;
  let tildeStart = end - 1;
  while (tildeStart > 0 && line[tildeStart - 1] === '~') tildeStart -= 1;
  let backslashes = 0;
  for (let k = tildeStart - 1; k >= 0 && line[k] === '\\'; k -= 1) backslashes += 1;
  // 偶数反斜杠时全部 `~` 均未转义；奇数反斜杠仅转义首个 `~`，≥2 个 `~` 时仍有未转义 `~` 紧贴反引号
  return backslashes % 2 === 0 || end - tildeStart >= 2;
}

/** 严格 O(N) 检测片段内是否存在奇数个同长度未转义反引号串（单调置位，避免跨块/跨表误抵消）。 */
function hasUnmatchedBacktick(text: string): boolean {
  if (!text.includes('`')) return false;
  const oddLens = new Set<number>();
  for (let p = 0; p < text.length; ) {
    if (text[p] !== '`') {
      p += 1;
      continue;
    }
    let end = p;
    while (end < text.length && text[end] === '`') end += 1;
    let backslashes = 0;
    for (let k = p - 1; k >= 0 && text[k] === '\\'; k -= 1) backslashes += 1;
    if (backslashes % 2 === 1) {
      // CommonMark §2.4/§6.1：单个反斜杠仅转义紧邻的 1 个反引号，剩余 `k - 1` 个仍可开启代码跨度
      p += 1;
      continue;
    }
    const len = end - p;
    if (oddLens.has(len)) oddLens.delete(len);
    else oddLens.add(len);
    p = end;
  }
  return oddLens.size > 0;
}

/** 优先级感知的严格 O(N) 转义器：仅在前方无未闭合链接/引用标签/标题/自动链接/GFM 裸 URL/删除线/紧邻 `~+`/段内未闭合反引号时保留行内代码字面量。 */
function escapeLineRespectingLinkPrecedence(
  line: string,
  state: InlineLinkState,
  lineIdx: number,
  lastTildeLine: number,
  forceEscape = false,
): { text: string; openedBacktick: boolean } {
  if (forceEscape) {
    advanceInlineLinkState(state, line);
    return { text: escapeRawHtmlSegment(line), openedBacktick: true };
  }
  const hasTildeLaterLine = lineIdx < lastTildeLine;
  const lastTildeInLine = line.includes('~') ? line.lastIndexOf('~') : -1;
  if (
    state.linkOpen ||
    state.bracketDepth > 0 ||
    ((state.openTilde1 || state.openTilde2) && (hasTildeLaterLine || lastTildeInLine >= 0))
  ) {
    advanceInlineLinkState(state, line);
    return { text: escapeRawHtmlSegment(line), openedBacktick: line.includes('`') };
  }
  if (!line.includes('`')) {
    advanceInlineLinkState(state, line);
    return { text: escapeRawHtmlSegment(line), openedBacktick: false };
  }
  const runsByLen = new Map<number, number[]>();
  const cursorsByLen = new Map<number, number>();
  for (let p = 0; p < line.length; ) {
    if (line[p] !== '`') {
      p += 1;
      continue;
    }
    let end = p;
    while (end < line.length && line[end] === '`') end += 1;
    const len = end - p;
    const list = runsByLen.get(len);
    if (list) list.push(p);
    else runsByLen.set(len, [p]);
    p = end;
  }

  let out = '';
  let plainStart = 0;
  let openedBacktick = false;
  for (let p = 0; p < line.length; ) {
    if (line[p] !== '`') {
      p += 1;
      continue;
    }
    let end = p;
    while (end < line.length && line[end] === '`') end += 1;
    const len = end - p;
    let backslashes = 0;
    for (let k = p - 1; k >= 0 && line[k] === '\\'; k -= 1) backslashes += 1;
    if (backslashes % 2 === 1) {
      // CommonMark §2.4/§6.1：单个反斜杠仅转义紧邻的 1 个反引号，剩余 `k - 1` 个仍可开启代码跨度（修复 R29 P0-1）
      p += 1;
      continue;
    }
    const list = runsByLen.get(len);
    if (!list) {
      p = end;
      continue;
    }
    let cursor = cursorsByLen.get(len) ?? 0;
    while (cursor < list.length && list[cursor]! < end) cursor += 1;
    cursorsByLen.set(len, cursor);
    if (cursor < list.length) {
      const plain = line.slice(plainStart, p);
      advanceInlineLinkState(state, plain, line[p], plainStart > 0 ? line[plainStart - 1]! : '');
      const preemptedByDel =
        (state.openTilde1 || state.openTilde2) && (hasTildeLaterLine || lastTildeInLine >= p);
      if (
        state.linkOpen ||
        state.bracketDepth > 0 ||
        preemptedByDel ||
        endsWithUnescapedTilde(line, p) ||
        hasOpenAutolinkOrUrlBefore(plain)
      ) {
        // CommonMark §6.3/§6.5/§6.6 与 GFM URL/del/inline.text(~+`) 优先于反引号代码跨度：整段退回安全转义并单调置位
        const rest = line.slice(p);
        advanceInlineLinkState(state, rest, '', p > 0 ? line[p - 1]! : '');
        out += escapeRawHtmlSegment(plain + rest);
        return { text: out, openedBacktick: true };
      }
      const closeStart = list[cursor]!;
      if (hasUnmatchedBacktick(plain)) openedBacktick = true;
      out += escapeRawHtmlSegment(plain);
      out += line.slice(p, closeStart + len);
      p = closeStart + len;
      plainStart = p;
    } else {
      p = end;
    }
  }
  const tail = line.slice(plainStart);
  if (hasUnmatchedBacktick(tail)) openedBacktick = true;
  advanceInlineLinkState(state, tail, '', plainStart > 0 ? line[plainStart - 1]! : '');
  out += escapeRawHtmlSegment(tail);
  return { text: out, openedBacktick };
}

/** 多行块专用：仅在非纯净列 0 围栏外预归一容器制表符/空列表尾空白/闭合围栏尾 `\t` 与悬空 `[label]:`+围栏；遇非列 0 围栏或悬空引用定义即永久 fail-closed。 */
function escapeUnsafeHtmlTagsBlock(markdown: string): string {
  const lines = stripLeadingBoms(markdown).replace(/\r\n|\r/g, '\n').split('\n');

  // 预计算每个 `[label]:` 悬空行后首个非空白行是否为围栏标记，若是则转义冒号 `:` -> `\:` 使四解析器一致
  const nextNonBlankIsFence = (fromIdx: number): boolean => {
    for (let k = fromIdx; k < lines.length; k += 1) {
      const st = lines[k]!.slice(stripContainerPrefix(lines[k]!, true));
      if (isBlankHorizWsLine(st)) continue;
      return startsWithAnyFenceMarker(lines[k]!);
    }
    return false;
  };
  let refDefPoisonLine = Number.POSITIVE_INFINITY;
  {
    const normCol0: { fence: Col0FenceState | null } = { fence: null };
    let normPoisoned = false;
    let normPendingRef = false;
    for (let i = 0; i < lines.length; i += 1) {
      let line = lines[i]!;
      // 纯净列 0 围栏正文内保持字节级原样，不改动 diff/code 中的 tab 与尾空格（修复 P2-1）
      if (!normPoisoned && normCol0.fence !== null) {
        const stp = stepCol0Fence(normCol0, line);
        if (stp.kind === 'close') {
          lines[i] = stp.normalizedLine;
        }
        continue;
      }
      line = stripTrailingWsOnFenceLine(
        stripTrailingWsOnEmptyListMarker(expandLeadingContainerTabs(line)),
      );
      lines[i] = line;
      if (!normPoisoned) {
        if (hasPotentialNonCol0FenceMarker(line)) {
          normPoisoned = true;
        } else {
          const stp = stepCol0Fence(normCol0, line);
          if (stp.kind === 'open') {
            normPendingRef = false;
            continue;
          }
          if (stp.kind === 'inside' || stp.kind === 'close') continue;
        }
      }
      const start = stripContainerPrefix(line, true);
      const stripped = line.slice(start);
      if (normPendingRef && !isBlankHorizWsLine(stripped)) {
        const closeEnd = findPendingRefLabelClose(stripped);
        if (closeEnd >= 0) {
          if (isBlankHorizWsLine(stripped.slice(closeEnd)) && nextNonBlankIsFence(i + 1)) {
            const colonPos = start + closeEnd - 1;
            lines[i] = `${line.slice(0, colonPos)}\\${line.slice(colonPos)}`;
            normPoisoned = true;
            if (i < refDefPoisonLine) refDefPoisonLine = i;
          }
          normPendingRef = false;
        } else if (closeEnd === -1) {
          normPendingRef = false;
        } else if (closeEnd === -2) {
          normPendingRef = hasUnclosedOpenBracket(stripped);
        }
      }
      if (!normPendingRef && stripped[0] === '[') {
        const colonEnd = findRefDefColonEnd(stripped, 0);
        if (colonEnd >= 0 && isBlankHorizWsLine(stripped.slice(colonEnd)) && nextNonBlankIsFence(i + 1)) {
          const colonPos = start + colonEnd - 1;
          lines[i] = `${line.slice(0, colonPos)}\\${line.slice(colonPos)}`;
          normPoisoned = true;
          if (i < refDefPoisonLine) refDefPoisonLine = i;
          continue;
        }
      }
      if (!normPendingRef && hasUnclosedOpenBracket(stripped)) {
        normPendingRef = true;
      }
    }
  }

  // 预计算每段（严格空格空行分隔，防 `\t`/`\ufeff`/`\u00a0` 误复位）内最后一个含 `~` 的行号，严格 O(N)
  const lastTildeLineByIdx = new Int32Array(lines.length).fill(-1);
  let lastTilde = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (isStrictSpaceLine(lines[i]!)) {
      lastTilde = -1;
      continue;
    }
    if (lines[i]!.includes('~')) lastTilde = i;
    lastTildeLineByIdx[i] = lastTilde;
  }

  const col0State: { fence: Col0FenceState | null } = { fence: null };
  let fenceSkipPoisoned = false;
  let inTable = false;
  let tableBqDepth = 0;
  const linkState = createInlineLinkState();
  // 单调布尔保护：段落内一旦出现未闭合反引号或被抢占的含反引号行，直至严格空格空行或无歧义列 0 围栏前绝不误抵消
  let paragraphBacktickOpen = false;
  const out = lines.map((line, idx) => {
    if (idx >= refDefPoisonLine) fenceSkipPoisoned = true;
    if (!fenceSkipPoisoned) {
      if (col0State.fence === null && hasPotentialNonCol0FenceMarker(line)) {
        fenceSkipPoisoned = true;
      } else {
        const step = stepCol0Fence(col0State, line);
        if (step.kind === 'open') {
          inTable = false;
          resetInlineLinkState(linkState);
          paragraphBacktickOpen = false;
          return step.normalizedLine;
        }
        if (step.kind === 'inside' || step.kind === 'close') {
          return step.normalizedLine;
        }
      }
    }
    if (isStrictSpaceLine(line)) {
      inTable = false;
      resetInlineLinkState(linkState);
      paragraphBacktickOpen = false;
      return line;
    }
    const prefixLen = stripContainerPrefix(line, true);
    const stripped = line.slice(prefixLen);
    const bqDepth = countBlockquoteDepth(line, prefixLen);
    let isTableRow = false;
    if (inTable) {
      if (bqDepth === tableBqDepth && stripped.includes('|')) {
        isTableRow = true;
      } else {
        inTable = false;
      }
    }
    if (!isTableRow && idx + 1 < lines.length && stripped.includes('|')) {
      const nextLine = lines[idx + 1]!;
      const nextPrefixLen = stripContainerPrefix(nextLine, true);
      const nextBqDepth = countBlockquoteDepth(nextLine, nextPrefixLen);
      if (nextBqDepth === bqDepth) {
        const delimCols = getTableDelimiterColumnCount(nextLine.slice(nextPrefixLen));
        if (delimCols > 0 && delimCols === countTableCells(stripped)) {
          inTable = true;
          tableBqDepth = bqDepth;
          isTableRow = true;
        }
      }
    }
    if (isTableRow) {
      resetInlineLinkState(linkState);
      let forceCellEscape = paragraphBacktickOpen;
      const escapedRow = splitTableRowPreservePipes(line)
        .map((part, partIdx) => {
          if (partIdx % 2 === 1) return part;
          const res = escapeLineRespectingLinkPrecedence(
            part,
            createInlineLinkState(),
            0,
            -1,
            forceCellEscape,
          );
          if (res.openedBacktick) {
            forceCellEscape = true;
            paragraphBacktickOpen = true;
          }
          return res.text;
        })
        .join('');
      return escapedRow;
    }
    const res = escapeLineRespectingLinkPrecedence(
      line,
      linkState,
      idx,
      lastTildeLineByIdx[idx]!,
      paragraphBacktickOpen,
    );
    if (res.openedBacktick) paragraphBacktickOpen = true;
    return res.text;
  });
  return neutralizeMultilineDangerousLinks(out.join('\n'));
}

/** 检测并按完整容器前缀闭合 `finalPlanMarkdown` 末尾未闭合的代码围栏（同时剥离非列 0 闭合行混合 `[~`]*` 尾），防吞噬外层 `</details>`。 */
function closeUnclosedFence(markdown: string): string {
  const normalized = stripLeadingBoms(markdown).replace(/\r\n|\r/g, '\n');
  const lines = normalized.split('\n');
  const tracker: NestedFenceTracker = { fence: null, activeFrames: [], inParagraph: false };
  let changed = false;
  for (let i = 0; i < lines.length; i += 1) {
    const rewritten = stepNestedFenceTracker(tracker, lines[i]!);
    if (rewritten !== null) {
      lines[i] = rewritten;
      changed = true;
    }
  }
  const body = changed ? lines.join('\n') : normalized;
  if (!tracker.fence) return body;
  return `${body}\n${tracker.fence.closePrefix}${tracker.fence.char.repeat(tracker.fence.len)}`;
}

function escapeMdCell(text: string): string {
  const escaped = escapeUnsafeHtmlTagsInline(text.replace(/\r\n|\r|\n/g, ' '));
  let withPipes = '';
  let backslashes = 0;
  for (let i = 0; i < escaped.length; i += 1) {
    const ch = escaped[i]!;
    if (ch === '\\') {
      backslashes += 1;
      withPipes += ch;
    } else if (ch === '|') {
      if (backslashes > 0) withPipes += '\\'.repeat(backslashes);
      withPipes += '\\|';
      backslashes = 0;
    } else {
      backslashes = 0;
      withPipes += ch;
    }
  }
  const trimmed = withPipes.trim();
  let tailBs = 0;
  for (let i = trimmed.length - 1; i >= 0 && trimmed[i] === '\\'; i -= 1) {
    tailBs += 1;
  }
  return tailBs % 2 === 1 ? `${trimmed}\\` : trimmed;
}

function formatInlineCodeSafe(raw: string): string {
  const safe = escapeUnsafeHtmlTagsInline(raw.replace(/[`\r\n]+/g, ' ').trim());
  return safe ? `\`${safe}\`` : '—';
}

export function buildRaceBattleReportMarkdown(model: RaceBattleReportModel): string {
  const isEn = model.lang === 'en';
  const S = BATTLE_REPORT_STRINGS[model.lang];
  const { markdownDetails } = model;
  const lines: string[] = [];

  lines.push(`# ${escapeUnsafeHtmlTagsInline(model.title)}`);
  lines.push('');

  const metaParts: string[] = [
    `**${model.modeLabel}**`,
    `**${model.verdict.label}**`,
    ...(model.dateLabel ? [model.dateLabel] : []),
  ];
  lines.push(`> ${metaParts.join(' · ')}`);
  if (model.adoptSummary) {
    lines.push(`> ${escapeUnsafeHtmlTagsInline(model.adoptSummary)}`);
  }
  if (model.note) {
    lines.push(`> ${escapeUnsafeHtmlTagsInline(model.note)}`);
  }
  lines.push('');

  // 1. 参赛阵容与协作角色
  if (model.racers.length > 0 || model.supportRoles.length > 0) {
    lines.push(isEn ? '## Lineup' : '## 参赛阵容');
    lines.push('');
    const cols = model.telemetry.costHidden
      ? isEn
        ? ['Agent / Model', 'Role / Status', 'Time', 'Tokens']
        : ['Agent / 模型', '角色 / 状态', '用时', 'Token']
      : isEn
        ? ['Agent / Model', 'Role / Status', 'Time', 'Tokens', 'Est. Cost']
        : ['Agent / 模型', '角色 / 状态', '用时', 'Token', '估算费用'];
    lines.push(`| ${cols.join(' | ')} |`);
    lines.push(`| ${cols.map(() => '---').join(' | ')} |`);

    for (const r of model.racers) {
      const modelCell = `${r.displayIdentity}${r.effort && !r.disambiguator ? ` (${r.effort})` : ''}`;
      const row = model.telemetry.costHidden
        ? [modelCell, r.statusTag, r.durationText ?? '—', r.tokensText ?? '—']
        : [modelCell, r.statusTag, r.durationText ?? '—', r.tokensText ?? '—', r.costText ?? '—'];
      lines.push(`| ${row.map(escapeMdCell).join(' | ')} |`);
    }

    for (const sr of model.supportRoles) {
      const roleCell = sr.detail ? `${sr.roleLabel} · ${sr.detail}` : sr.roleLabel;
      const modelCell = `${sr.displayIdentity}${sr.effort ? ` (${sr.effort})` : ''}`;
      const row = model.telemetry.costHidden
        ? [modelCell, roleCell, '—', '—']
        : [modelCell, roleCell, '—', '—', '—'];
      lines.push(`| ${row.map(escapeMdCell).join(' | ')} |`);
    }
    lines.push('');

    if (markdownDetails.rawModelConfigs.length > 0) {
      lines.push('<details>');
      lines.push(`<summary>${S.rawModelsSummary}</summary>`);
      lines.push('');
      for (const entry of markdownDetails.rawModelConfigs) {
        lines.push(
          `- ${escapeUnsafeHtmlTagsInline(entry.roleLabel)} (${escapeUnsafeHtmlTagsInline(entry.engineName)}): ${formatInlineCodeSafe(entry.rawModelId)}`,
        );
      }
      lines.push('');
      lines.push('</details>');
      lines.push('');
    }
  }

  // 2. 最终方案设计来源（完整表格，不截断）
  if (markdownDetails.provenance && markdownDetails.provenance.rows.length > 0) {
    const prov = markdownDetails.provenance;
    lines.push(`## ${S.designSourcesTitle}`);
    lines.push('');
    const segLine = prov.segments
      .map(
        (seg) =>
          `**${escapeUnsafeHtmlTagsInline(markdownDetails.provenanceLabels[seg.source])}** (${seg.count} · ${seg.pct}%)`,
      )
      .join(' · ');
    lines.push(segLine);
    lines.push('');
    lines.push(`*${S.designSourcesNote}*`);
    lines.push('');

    const tableLines: string[] = [];
    const header = isEn ? ['Design Point', 'Source', 'Notes'] : ['设计点', '来源', '说明'];
    tableLines.push(`| ${header.join(' | ')} |`);
    tableLines.push(`| ${header.map(() => '---').join(' | ')} |`);
    for (const row of prov.rows) {
      tableLines.push(
        `| ${[row.point, markdownDetails.provenanceLabels[row.source], row.note || '—'].map(escapeMdCell).join(' | ')} |`,
      );
    }

    if (prov.rows.length > 8) {
      lines.push('<details>');
      lines.push(`<summary>${S.designSourcesExpand(prov.rows.length)}</summary>`);
      lines.push('');
      lines.push(...tableLines);
      lines.push('');
      lines.push('</details>');
    } else {
      lines.push(...tableLines);
    }
    lines.push('');
  }

  // 3. 交叉反驳与吸纳（完整保留原文，直呼模型名，英文使用半角标点）
  const kvSep = isEn ? ': ' : '：';
  if (markdownDetails.rebuttals.length > 0) {
    lines.push(`## ${S.rebuttalsTitle}`);
    lines.push('');
    for (const item of markdownDetails.rebuttals) {
      lines.push(
        `- **${escapeUnsafeHtmlTagsInline(S.critiqueAction(item.actorLabel, item.targetLabel))}**${kvSep}${escapeUnsafeHtmlTagsInline(item.text)}`,
      );
    }
    lines.push('');
  }

  if (markdownDetails.adopts.length > 0) {
    lines.push(`## ${S.adoptsTitle}`);
    lines.push('');
    for (const item of markdownDetails.adopts) {
      lines.push(
        `- **${escapeUnsafeHtmlTagsInline(S.adoptAction(item.actorLabel, item.targetLabel))}**${kvSep}${escapeUnsafeHtmlTagsInline(item.text)}`,
      );
    }
    lines.push('');
  }

  // 4. 裁判取舍说明
  if (markdownDetails.tradeoffs.length > 0) {
    lines.push(`## ${S.tradeoffsTitle}`);
    lines.push('');
    for (const item of markdownDetails.tradeoffs) {
      lines.push(`- ${escapeUnsafeHtmlTagsInline(item)}`);
    }
    lines.push('');
  }

  // 5. 独立审计与修复记录
  if (model.audit.ran) {
    lines.push(`## ${S.auditSectionTitle}`);
    lines.push('');
    if (model.audit.loop) {
      lines.push(`**${model.audit.loop.label}**`);
      lines.push('');
    }
    if (model.audit.votes.length > 0) {
      for (const v of model.audit.votes) {
        const st =
          v.status === 'pass'
            ? S.auditPass
            : v.status === 'fault'
              ? S.auditFault
              : v.issueCountText
                ? S.auditFailCount(v.issueCountText)
                : S.auditFailPlain;
        lines.push(
          `- ${escapeUnsafeHtmlTagsInline(v.label)} (${escapeUnsafeHtmlTagsInline(v.displayIdentity)}): **${st}**`,
        );
      }
      lines.push('');
    }
    if (model.audit.issuesHiddenByPrivacy) {
      const countText = model.audit.totalCaughtIssuesTruncated
        ? `${model.audit.totalCaughtIssues}+`
        : model.audit.totalCaughtIssues;
      lines.push(`- ${S.auditPrivacyMasked(countText)}`);
      lines.push('');
    } else if (markdownDetails.repairRounds.length > 0) {
      let emittedAnyIssue = false;
      for (const r of markdownDetails.repairRounds) {
        const headingSuffix = isEn ? ` (${r.decisionLabel})` : `（${r.decisionLabel}）`;
        lines.push(`### ${S.repairRoundTitle(r.round)}${headingSuffix}`);
        if (r.triggerIssues.length > 0) {
          emittedAnyIssue = true;
          for (const issue of r.triggerIssues) {
            lines.push(`- ${escapeUnsafeHtmlTagsInline(issue)}`);
          }
        }
        if (r.triggerIssuesTruncated) {
          lines.push(isEn ? '- *(more issues truncated in source record)*' : '- *（其余问题见原始审计记录）*');
        }
        if (r.outcomePassed === true) {
          lines.push(`- → **${S.auditPass}**`);
        } else if (r.outcomePassed === false) {
          lines.push(`- → **${S.auditFailPlain}**`);
          for (const issue of r.outcomeIssues) {
            emittedAnyIssue = true;
            lines.push(`  - ${escapeUnsafeHtmlTagsInline(issue)}`);
          }
          if (r.outcomeIssuesTruncated) {
            lines.push(
              isEn
                ? '  - *(more issues truncated in source record)*'
                : '  - *（其余问题见原始审计记录）*',
            );
          }
        }
        lines.push('');
      }
      if (!emittedAnyIssue && model.audit.topIssues.length > 0) {
        for (const issue of model.audit.topIssues) {
          lines.push(`- ${escapeUnsafeHtmlTagsInline(issue)}`);
        }
        lines.push('');
      }
    } else if (model.audit.topIssues.length > 0) {
      for (const issue of model.audit.topIssues) {
        lines.push(`- ${escapeUnsafeHtmlTagsInline(issue)}`);
      }
      lines.push('');
    }
  }

  // 6. 分阶段用时与成本账单
  lines.push(`## ${S.stageTableTitle}`);
  lines.push('');
  const summaryBits = [
    `${S.kpiDuration}: **${model.telemetry.totalDurationText}** (${S.kpiDurationSub})`,
    `${S.kpiTokens}: **${model.telemetry.totalTokensText}** (${model.telemetry.tokenBreakdownText})`,
  ];
  if (!model.telemetry.costHidden) {
    const altSuffix = model.telemetry.secondaryCostText ? ` (${model.telemetry.secondaryCostText})` : '';
    summaryBits.push(`${S.kpiCost}: **${model.telemetry.totalCostText}**${altSuffix}`);
  }
  if (model.telemetry.filesChangedCount && model.telemetry.filesChangedCount > 0) {
    summaryBits.push(
      `${S.kpiFilesChanged}: **${S.kpiFilesChangedValue(model.telemetry.filesChangedCount)}**`,
    );
  }
  lines.push(summaryBits.join(' · '));
  lines.push('');

  if (model.telemetry.stages.length > 0) {
    const hdr = model.telemetry.costHidden
      ? [S.colStage, S.colTime, S.colInput, S.colOutput]
      : [S.colStage, S.colTime, S.colInput, S.colOutput, S.colCost];
    lines.push(`| ${hdr.join(' | ')} |`);
    lines.push(`| ${hdr.map(() => '---').join(' | ')} |`);
    for (const st of model.telemetry.stages) {
      const row = model.telemetry.costHidden
        ? [st.label, st.durationText, st.inputTokensText, st.outputTokensText]
        : [st.label, st.durationText, st.inputTokensText, st.outputTokensText, st.costText];
      lines.push(`| ${row.map(escapeMdCell).join(' | ')} |`);
    }
    lines.push('');
  }

  // 7. 可选：最终方案正文（折叠块，转义危险标签并闭合未闭合围栏防止逃逸）
  if (markdownDetails.finalPlanMarkdown) {
    lines.push('<details>');
    lines.push(`<summary>${S.finalPlanSummary}</summary>`);
    lines.push('');
    lines.push(closeUnclosedFence(escapeUnsafeHtmlTagsBlock(markdownDetails.finalPlanMarkdown)));
    lines.push('');
    lines.push('</details>');
    lines.push('');
  }

  lines.push('---');
  lines.push(
    isEn
      ? `*Generated by [CyberSlots](${CYBERSLOTS_REPO_URL}) — ${S.footerTagline} (${CYBERSLOTS_REPO_LABEL})*`
      : `*Generated by [CyberSlots](${CYBERSLOTS_REPO_URL}) · ${S.footerTagline}（${CYBERSLOTS_REPO_LABEL}）*`,
  );

  return lines.join('\n');
}
