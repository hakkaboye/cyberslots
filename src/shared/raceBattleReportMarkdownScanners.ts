// 全量拦截任意原始 HTML 开闭标签/注释/DOCTYPE/CDATA/PI（匹配 marked 的 \w / 闭合标签 : / Unicode \s，保留 <https://...>、<mailto:...>、<user@host> 与泛型 <A, B>）
export const RAW_HTML_TAG_RE = /<(\/[A-Za-z][\w:-]*|[A-Za-z][\w-]*)(?=[\s/>]|$)/g;
export const RAW_HTML_SPECIAL_RE = /<(!--|![A-Za-z[]|\?)/g;
export const ASCII_PUNCT_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;

/** 覆盖全部 18 个 JS `\s` Unicode 空白符（不含 `\r`/`\n`）及 U+FEFF，匹配 marked 行内目的地裁剪行为。 */
export function isHorizWsOrBom(code: number): boolean {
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
export function stripContainerPrefix(line: string, allowIndentedQuote = true): number {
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
export function findRefDefColonEnd(s: string, start: number): number {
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
export function findPendingRefLabelClose(stripped: string): number {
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
export function hasUnclosedOpenBracket(stripped: string): boolean {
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

export function neutralizeLinkTargets(text: string): string {
  // 行内/图片链接：`](<scheme:...)` / `](scheme:...)`（严格 O(N)，覆盖实体/反斜杠/Unicode 空白/BOM）
  let out = neutralizeInlineLinks(text);
  // 引用式链接定义（含嵌套 blockquote `>`、列表前缀 ≥4 空格缩进与转义 `\]` 标签）
  if (out.includes(']:')) {
    out = out.includes('\n') ? out.split('\n').map(neutralizeRefDefInLine).join('\n') : neutralizeRefDefInLine(out);
  }
  // 危险协议自动链接：`<javascript:...>` / `<data:...>` / `<vbscript:...>`（严格 O(N)）
  return neutralizeAutolinks(out);
}

export function isBlankHorizWsLine(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    if (!isHorizWsOrBom(s.charCodeAt(i))) return false;
  }
  return true;
}

/** 严格空格空行（仅 ASCII `' '`）：规避 `marked@16.4.2` 不将 `\t` 视为空行/闭合围栏尾空白的差异（对全解析器均 fail-closed）。 */
export function isStrictSpaceLine(s: string): boolean {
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

export function isClosingFenceText(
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

export function matchOpeningFenceText(line: string, idx: number): { char: '`' | '~'; len: number } | null {
  const ch = line[idx];
  if (ch !== '`' && ch !== '~') return null;
  let p = idx;
  while (p < line.length && line[p] === ch) p += 1;
  const len = p - idx;
  if (len < 3) return null;
  if (ch === '`' && line.indexOf('`', p) >= 0) return null;
  return { char: ch, len };
}

export interface Col0FenceState {
  char: '`' | '~';
  len: number;
}

export function stripLeadingBoms(text: string): string {
  return text.replace(/^\ufeff+/, '');
}

/** 剥离纯空列表标记行（如 `- ` / `1. ` / `> -   `）尾部 ASCII 空白，消除 `marked@16.4.2` 与 `micromark@4.0.2` 空列表分歧。 */
export function stripTrailingWsOnEmptyListMarker(line: string): string {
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
export function isThematicBreak(line: string, start: number): boolean {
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
export function isSetextUnderline(line: string, start: number): boolean {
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
export function isAtxHeadingStart(line: string, start: number): boolean {
  if (start >= line.length || line[start] !== '#') return false;
  let p = start;
  while (p < line.length && p - start < 6 && line[p] === '#') p += 1;
  return p - start <= 6 && (p >= line.length || line[p] === ' ' || line[p] === '\t');
}

/** 检测非列 0 行在剥离空白/BOM/`>`/列表标记后是否以 ` ``` ` 或 `~~~` 开头（防 1–3 空格或嵌套围栏反转列 0 奇偶态）。 */
export function hasPotentialNonCol0FenceMarker(line: string): boolean {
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
export function expandLeadingContainerTabs(line: string): string {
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
export function stripTrailingWsOnFenceLine(line: string): string {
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
export function startsWithAnyFenceMarker(line: string): boolean {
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
export function stepCol0Fence(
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

/** 跳过无歧义列 0 代码围栏处理跨行链接目标、引用嵌套（`>` / 列表 ≥4 空格缩进）与跨行/转义 `\]` 引用标签；遇非列 0 围栏或冒号悬空即永久 fail-closed。 */
export function neutralizeMultilineDangerousLinks(markdown: string): string {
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

