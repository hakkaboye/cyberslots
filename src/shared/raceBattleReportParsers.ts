/**
 * raceBattleReportParsers — 赛马战报的纯函数解析器与公开发布脱敏层（零平台依赖）。
 *
 * 职责边界：
 *  1. 隐私脱敏（`sanitizePublicText`）：剥离 ANSI/控制符、凭据形态（含下划线前缀环境变量、
 *     JWT、AWS、PEM/SSH 私钥、Basic Auth、URL 内嵌账密、IPv4）、引擎虚拟路径与本机绝对路径
 *     （兼容 Windows 反斜杠/正斜杠/UNC 与 POSIX 常见根目录，绝不误伤公开 https:// URL）；
 *  2. 设计溯源表解析（`parseProvenanceTable`）：从裁判 `finalPlan` 的固定章节 `二、设计溯源` /
 *     `II. Design Provenance` 提取各来源占比（最大余数法精确合计 100%，兼容转义竖线 `\|`）；
 *  3. 对抗看点提取（`parseRebuttalHighlights` & `parseTradeoffHighlights`）：按真实标题深度切片，
 *     完整保留 `### 选手 B` / `### Racer B` 子分组并精准归属目标对手，且对 3 选手采用公平轮询抽取。
 */

import type { RaceArtifacts, RacerRole } from './race';
import { stripXmlUnsafeChars } from './svgTextLayout';
import { truncateOneLine } from './text';

export type ProvenanceSourceKind =
  | 'racerA'
  | 'racerB'
  | 'racerC'
  | 'source'
  | 'consensus'
  | 'judge'
  | 'user';

export interface ParsedProvenanceRow {
  point: string;
  source: ProvenanceSourceKind;
  note: string;
}

export interface ParsedProvenanceSegment {
  source: ProvenanceSourceKind;
  count: number;
  pct: number;
}

export interface ParsedProvenanceSummary {
  totalPoints: number;
  segments: ParsedProvenanceSegment[];
  rows: ParsedProvenanceRow[];
}

export type HighlightKind = 'rebuttal' | 'adopt' | 'preJudge' | 'tradeoff' | 'audit';

export interface ParsedHighlightItem {
  id: string;
  kind: HighlightKind;
  actor?: RacerRole;
  target?: RacerRole;
  text: string;
}

// 凭据与网络地址脱敏（安全红线：绝不把 token / key / IP / 私钥带进公开战报图）
const LEAD_DELIM_CLASS = `[\\s([{"'\`:,=|<>?&*~;/#“‘（「『【《，；、。：｜＜]`;
const TRAIL_DELIM_LOOKAHEAD = `(?=$|[\\s)\\]}"'\`,;.:|<>?!*”’）」』】》，；、。：｜＞！？=&])`;

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bssh-(?:rsa|ed25519|ecdsa|dss)\s+[A-Za-z0-9+/=]{20,}(?:\s+\S+)?/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:(?:sk|pk|rk)(?:-(?:live|test)-|_(?:live|test)_|-)|glpat-|xox[baprs]-)[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  /(?<![A-Za-z0-9+.-])(?:[a-z][a-z0-9+.-]*:\/\/)[^\s/@:?#]*:[^\s/?#]+@/gi,
  /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g,
];

const KEY_VALUE_HEADER_RE = new RegExp(
  `(?:^|(?<=${LEAD_DELIM_CLASS}))([A-Za-z0-9_.-]+)['"\`]?\\s*[:=]\\s*`,
  'gi',
);
const SECRET_KEY_NAME_RE =
  /(?:api[_-]?key|openai[_-]?key|secret(?:[_-][a-z0-9_-]+|key)?|private[_-]?key|signing[_-]?key|encryption[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|password|passwd|pwd|(?<![a-z0-9])pass)$/i;
const CAMEL_PASS_KEY_RE = /[a-z0-9]Pass$/;

function isSecretKeyName(key: string): boolean {
  return SECRET_KEY_NAME_RE.test(key) || CAMEL_PASS_KEY_RE.test(key);
}

function findClosingQuoteBounded(
  input: string,
  start: number,
  quote: string,
  limit: number,
): number {
  for (let i = start; i < limit; i += 1) {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < limit) {
      i += 1;
      continue;
    }
    if (ch === quote) return i;
  }
  return -1;
}

function stripTrailingChars(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1]!)) end -= 1;
  return end === s.length ? s : s.slice(0, end);
}

function splitTrailingChars(s: string, chars: string): [string, string] {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1]!)) end -= 1;
  return end === s.length ? [s, ''] : [s.slice(0, end), s.slice(end)];
}

function findUnclosedSecretEnd(input: string, keyIndex: number, lineEnd: number): {
  endCursor: number;
  hasContinuationSecret: boolean;
} {
  const keyLineStart = input.lastIndexOf('\n', keyIndex) + 1;
  let keyIndent = 0;
  while (
    keyLineStart + keyIndent < keyIndex &&
    (input[keyLineStart + keyIndent] === ' ' || input[keyLineStart + keyIndent] === '\t')
  ) {
    keyIndent += 1;
  }
  let endCursor = lineEnd;
  let hasContinuationSecret = false;
  let blankLines = 0;
  if (lineEnd < input.length) {
    let p = lineEnd + 1;
    while (p < input.length) {
      const nl = input.indexOf('\n', p);
      const lEnd = nl >= 0 ? nl : input.length;
      const rawLine = input.slice(p, lEnd);
      const t = rawLine.trim();
      if (!t) {
        blankLines += 1;
        if (blankLines > 2) break;
        p = nl >= 0 ? nl + 1 : lEnd;
        continue;
      }
      blankLines = 0;
      let indent = 0;
      while (indent < rawLine.length && (rawLine[indent] === ' ' || rawLine[indent] === '\t')) {
        indent += 1;
      }
      const isHeaderLine = /^(?:["'`]?[A-Za-z0-9_.-]+["'`]?):[ \t]/.test(t);
      const isCont =
        !isHeaderLine &&
        ((indent > keyIndent && t.length >= 2) || (t.length >= 4 && !/[\s]/.test(t)));
      if (isCont) {
        hasContinuationSecret = true;
        endCursor = lEnd;
        p = nl >= 0 ? nl + 1 : lEnd;
        continue;
      }
      break;
    }
  }
  return { endCursor, hasContinuationSecret };
}

/** 单遍线性 O(N) key=value / key:value 密钥脱敏（缓存行尾与多行/三引号闭合索引、支持 `(` 包裹引号/多行/YAML 块标量/非引号特殊字符，零回溯）。 */
function redactKeyValues(input: string): string {
  KEY_VALUE_HEADER_RE.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let cachedNl = -2;
  let cachedCloseBracket = -2;
  const cachedTripleClose = new Map<string, number>();
  const multiClosingQuotes = new Map<string, number[]>();
  const multiClosingCursors = new Map<string, number>();
  const findMultiClosingQuote = (quote: string, afterIdx: number, limit: number): number => {
    let list = multiClosingQuotes.get(quote);
    if (!list) {
      list = [];
      let bs = 0;
      let cachedNonWs = -1;
      for (let i = 0; i < input.length; i += 1) {
        const c = input[i]!;
        if (c === '\\') {
          bs += 1;
          continue;
        }
        if (c === quote && bs % 2 === 0) {
          if (cachedNonWs <= i) {
            let p = i + 1;
            while (p < input.length && (input[p] === ' ' || input[p] === '\t')) p += 1;
            cachedNonWs = p;
          }
          if (cachedNonWs >= input.length || '\n,}];#)>'.includes(input[cachedNonWs]!)) {
            list.push(i);
          }
        }
        bs = 0;
      }
      multiClosingQuotes.set(quote, list);
      multiClosingCursors.set(quote, 0);
    }
    let idx = multiClosingCursors.get(quote) ?? 0;
    while (idx < list.length && list[idx]! <= afterIdx) idx += 1;
    multiClosingCursors.set(quote, idx);
    if (idx < list.length && list[idx]! <= limit) return list[idx]!;
    return -1;
  };
  let m: RegExpExecArray | null;
  while ((m = KEY_VALUE_HEADER_RE.exec(input)) !== null) {
    const key = m[1]!;
    if (!isSecretKeyName(key)) {
      // 不跳过值段，确保 `options=pass=secret123` 等链式赋值仍会在下一个边界被检出
      continue;
    }
    const headerEnd = m.index + m[0].length;
    if (headerEnd >= input.length) break;
    const rawCh = input[headerEnd]!;
    const isParenQuoted =
      rawCh === '(' &&
      headerEnd + 1 < input.length &&
      (input[headerEnd + 1] === '"' || input[headerEnd + 1] === "'" || input[headerEnd + 1] === '`');
    const quoteStart = isParenQuoted ? headerEnd + 1 : headerEnd;
    const ch = input[quoteStart]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      if (cachedNl !== -1 && cachedNl <= quoteStart) {
        cachedNl = input.indexOf('\n', quoteStart + 1);
      }
      const lineEnd = cachedNl >= 0 ? cachedNl : input.length;
      if (
        (ch === '"' || ch === "'") &&
        quoteStart + 2 < input.length &&
        input[quoteStart + 1] === ch &&
        input[quoteStart + 2] === ch
      ) {
        const delim = `${ch}${ch}${ch}`;
        let closeIdx = cachedTripleClose.get(delim) ?? -2;
        if (closeIdx !== -1 && closeIdx < quoteStart + 3) {
          let searchPos = quoteStart + 3;
          closeIdx = -1;
          while (searchPos < input.length) {
            const idx = input.indexOf(delim, searchPos);
            if (idx < 0) break;
            let bs = 0;
            for (let k = idx - 1; k >= quoteStart + 3 && input[k] === '\\'; k -= 1) bs += 1;
            if (bs % 2 === 0) {
              closeIdx = idx;
              break;
            }
            searchPos = idx + 1;
          }
          cachedTripleClose.set(delim, closeIdx);
        }
        if (closeIdx >= 0) {
          if (closeIdx > quoteStart + 3) {
            out += input.slice(cursor, quoteStart);
            out += `${delim}[redacted]${delim}`;
            cursor = closeIdx + 3;
            KEY_VALUE_HEADER_RE.lastIndex = cursor;
          }
          continue;
        }
        const tripleLineEnd = input.indexOf('\n', quoteStart + 3);
        const tLineEnd = tripleLineEnd >= 0 ? tripleLineEnd : input.length;
        const { endCursor, hasContinuationSecret } = findUnclosedSecretEnd(input, m.index, tLineEnd);
        if (input.slice(quoteStart + 3, tLineEnd).trim().length >= 4 || hasContinuationSecret) {
          out += input.slice(cursor, quoteStart);
          out += `${delim}[redacted]`;
          cursor = endCursor;
          KEY_VALUE_HEADER_RE.lastIndex = cursor;
        }
        continue;
      }
      const sameLineClose = findClosingQuoteBounded(input, quoteStart + 1, ch, lineEnd);
      if (sameLineClose >= 0) {
        if (sameLineClose - (quoteStart + 1) >= 4) {
          out += input.slice(cursor, quoteStart);
          out += `${ch}[redacted]${ch}`;
          cursor = sameLineClose + 1;
          KEY_VALUE_HEADER_RE.lastIndex = cursor;
        }
        continue;
      }
      // 允许受限窗口（65536 字符，闭区间 `<= limit` 无 off-by-one）内的多行引号值，O(1) 均摊查询
      const multiLimit = Math.min(input.length - 1, quoteStart + 1 + 65536);
      const multiClose = lineEnd < input.length ? findMultiClosingQuote(ch, quoteStart, multiLimit) : -1;
      if (multiClose >= 0) {
        out += input.slice(cursor, quoteStart);
        out += `${ch}[redacted]${ch}`;
        cursor = multiClose + 1;
        KEY_VALUE_HEADER_RE.lastIndex = cursor;
      } else {
        const line1Trim = input.slice(quoteStart + 1, lineEnd).trim();
        const { endCursor, hasContinuationSecret } = findUnclosedSecretEnd(input, m.index, lineEnd);
        if (line1Trim.length >= 6 || hasContinuationSecret) {
          out += input.slice(cursor, quoteStart);
          out += `${ch}[redacted]`;
          cursor = endCursor;
          KEY_VALUE_HEADER_RE.lastIndex = cursor;
        }
      }
      continue;
    }
    // YAML 块/折叠标量：支持 chomping(`-`/`+`)、缩进指示(`1-9`)、行尾注释(`# ...`)与前导空行
    if (ch === '|' || ch === '>') {
      let scalarEnd = headerEnd + 1;
      while (
        scalarEnd < input.length &&
        scalarEnd - (headerEnd + 1) < 2 &&
        '+-123456789'.includes(input[scalarEnd]!)
      ) {
        scalarEnd += 1;
      }
      while (scalarEnd < input.length && (input[scalarEnd] === ' ' || input[scalarEnd] === '\t')) {
        scalarEnd += 1;
      }
      if (scalarEnd < input.length && input[scalarEnd] === '#') {
        const commentNl = input.indexOf('\n', scalarEnd + 1);
        scalarEnd = commentNl >= 0 ? commentNl : input.length;
      }
      if (scalarEnd < input.length && input[scalarEnd] === '\n') {
        const keyLineStart = input.lastIndexOf('\n', m.index) + 1;
        let keyIndent = 0;
        while (keyLineStart + keyIndent < m.index && (input[keyLineStart + keyIndent] === ' ' || input[keyLineStart + keyIndent] === '\t')) {
          keyIndent += 1;
        }
        let p = scalarEnd + 1;
        let consumedBody = false;
        while (p < input.length) {
          const nl = input.indexOf('\n', p);
          const lEnd = nl >= 0 ? nl : input.length;
          const line = input.slice(p, lEnd);
          if (/^[ \t]*$/.test(line)) {
            p = nl >= 0 ? nl + 1 : lEnd;
            continue;
          }
          let indent = 0;
          while (indent < line.length && (line[indent] === ' ' || line[indent] === '\t')) indent += 1;
          if (indent <= keyIndent) break;
          consumedBody = true;
          p = nl >= 0 ? nl + 1 : lEnd;
        }
        if (consumedBody) {
          out += input.slice(cursor, headerEnd);
          out += `${ch}[redacted]\n`;
          cursor = p;
          KEY_VALUE_HEADER_RE.lastIndex = cursor;
          continue;
        }
      }
    }
    // 非引号值：支持 `[secret]` 与含 `!@#$%:,` 等特殊字符的值，仅在真实分隔符处截断
    if (ch === '[') {
      if (cachedNl !== -1 && cachedNl <= headerEnd) {
        cachedNl = input.indexOf('\n', headerEnd + 1);
      }
      const lineEnd = cachedNl >= 0 ? cachedNl : input.length;
      if (cachedCloseBracket !== -1 && cachedCloseBracket <= headerEnd) {
        cachedCloseBracket = input.indexOf(']', headerEnd + 1);
      }
      const closeBracket = cachedCloseBracket;
      if (closeBracket >= 0 && closeBracket < lineEnd && closeBracket - (headerEnd + 1) >= 6) {
        out += input.slice(cursor, headerEnd);
        out += '[redacted]';
        cursor = closeBracket + 1;
        KEY_VALUE_HEADER_RE.lastIndex = cursor;
        continue;
      }
    }
    let vEnd = headerEnd;
    while (vEnd < input.length) {
      const vc = input[vEnd]!;
      if (/[\s"'`;|&)}>\]）」』】》，；、。？]/.test(vc)) break;
      if (vc === ',' && (vEnd + 1 >= input.length || /[\s"'`)\]}]/.test(input[vEnd + 1]!))) break;
      vEnd += 1;
    }
    while (vEnd > headerEnd && /[.,:!?*~]/.test(input[vEnd - 1]!)) {
      vEnd -= 1;
    }
    if (vEnd - headerEnd >= 6) {
      out += input.slice(cursor, headerEnd);
      out += '[redacted]';
      cursor = vEnd;
      KEY_VALUE_HEADER_RE.lastIndex = cursor;
    }
  }
  out += input.slice(cursor);
  return out;
}

/** 严格线性 O(N) PEM/PGP 私钥脱敏（预索引全部 BEGIN/END 位置，支持额外空行、未闭合与内联拼接块）。 */
function redactPemBlocks(input: string): string {
  const BEGIN_RE = /-----BEGIN ([A-Z0-9 ]*?)(PRIVATE KEY BLOCK|PRIVATE KEY)-----/g;
  const END_RE = /-----END ([A-Z0-9 ]*?)(PRIVATE KEY BLOCK|PRIVATE KEY)-----/g;
  const HEADER_LINE_RE = /^[ \t]*[A-Za-z0-9-]+:[^\r\n]*$/;
  const BASE64_LINE_RE = /^[ \t]*[A-Za-z0-9+/=]{4,}[ \t]*$/;

  const beginPositions: number[] = [];
  let bm: RegExpExecArray | null;
  while ((bm = BEGIN_RE.exec(input)) !== null) {
    beginPositions.push(bm.index);
  }
  let beginCursor = 0;

  const endPositions = new Map<string, number[]>();
  const endCursors = new Map<string, number>();
  let em: RegExpExecArray | null;
  while ((em = END_RE.exec(input)) !== null) {
    const label = `${em[1]!}${em[2]!}`;
    const list = endPositions.get(label);
    if (list) list.push(em.index);
    else endPositions.set(label, [em.index]);
  }

  let out = '';
  let cursor = 0;

  while (cursor < input.length) {
    BEGIN_RE.lastIndex = cursor;
    const m = BEGIN_RE.exec(input);
    if (!m) {
      out += input.slice(cursor);
      break;
    }
    const label = `${m[1]!}${m[2]!}`;
    const start = m.index;
    const afterBegin = start + m[0].length;
    out += input.slice(cursor, start);

    const endMarker = `-----END ${label}-----`;
    const positions = endPositions.get(label);
    let endIdx = -1;
    if (positions) {
      let idx = endCursors.get(label) ?? 0;
      while (idx < positions.length && positions[idx]! < afterBegin) idx += 1;
      endCursors.set(label, idx);
      if (idx < positions.length) endIdx = positions[idx]!;
    }
    if (endIdx >= 0) {
      out += '[redacted]';
      cursor = endIdx + endMarker.length;
      continue;
    }

    // 未闭合块：跳过前导空行/RFC 1421 头行 + 连续 base64 行，并止步于下一个 BEGIN 标记
    while (beginCursor < beginPositions.length && beginPositions[beginCursor]! < afterBegin) {
      beginCursor += 1;
    }
    const nextBegin = beginCursor < beginPositions.length ? beginPositions[beginCursor]! : input.length;
    let p = afterBegin;
    let inPreamble = true;
    while (p < nextBegin) {
      const nl = input.indexOf('\n', p);
      const lineEnd = Math.min(nextBegin, nl >= 0 ? nl : input.length);
      const line = input.slice(p, lineEnd);
      const advanceTo = nl >= 0 && nl < nextBegin ? nl + 1 : lineEnd;
      if (inPreamble && /^[ \t]*$/.test(line)) {
        if (advanceTo === p) break;
        p = advanceTo;
        continue;
      }
      if (inPreamble && HEADER_LINE_RE.test(line)) {
        p = advanceTo;
        continue;
      }
      if (BASE64_LINE_RE.test(line)) {
        inPreamble = false;
        p = advanceTo;
        continue;
      }
      break;
    }
    out += '[redacted]';
    cursor = p;
  }
  return out;
}

/** 严格线性 O(N) Markdown 链接剥离 `[text](url)` → `text`（单调游标缓存，零 EOF 反复扫描）。 */
function stripMarkdownLinks(input: string): string {
  let out = '';
  let i = 0;
  let cachedCloseBracket = -2;
  let cachedOpen = -2;
  let cachedCloseParen = -2;

  const findNext = (ch: string, from: number, cached: number): number => {
    if (cached === -1) return -1;
    if (cached >= from) return cached;
    return input.indexOf(ch, from);
  };

  while (i < input.length) {
    const open = (cachedOpen = findNext('[', i, cachedOpen));
    if (open < 0) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, open);
    const closeBracket = (cachedCloseBracket = findNext(']', open + 1, cachedCloseBracket));
    if (closeBracket < 0 || input[closeBracket + 1] !== '(') {
      const nextOpen = (cachedOpen = findNext('[', open + 1, cachedOpen));
      if (closeBracket < 0 || (nextOpen >= 0 && nextOpen < closeBracket)) {
        out += '[';
        i = open + 1;
      } else {
        out += input.slice(open, closeBracket + 1);
        i = closeBracket + 1;
      }
      continue;
    }
    const nestedOpen = (cachedOpen = findNext('[', open + 1, cachedOpen));
    if (nestedOpen >= 0 && nestedOpen < closeBracket) {
      out += input.slice(open, nestedOpen);
      i = nestedOpen;
      continue;
    }
    const closeParen = (cachedCloseParen = findNext(')', closeBracket + 2, cachedCloseParen));
    if (closeParen < 0 || closeParen === closeBracket + 2) {
      out += input.slice(open, closeBracket + 2);
      i = closeBracket + 2;
      continue;
    }
    out += input.slice(open + 1, closeBracket);
    i = closeParen + 1;
  }
  return out;
}

const FILE_URI_RE = /\bfile:\/\/(?:localhost)?\/[^\s`"'”’<>|*?)\]）」』】》，；、。！？＞=&]+/gi;
const SPACED_PATH_ROOT_RE =
  /(?:^|(?<=[^A-Za-z0-9_]))(?:file:\/\/(?:localhost)?\/(?:[A-Za-z](?::|%3A)[\\/])?(?:Users|home|Program Files(?: \(x86\))?|Windows|work|projects?)[\\/]|[A-Za-z]:[\\/](?:Users|Program Files(?: \(x86\))?|Windows|work|projects?)[\\/]|\\\\[^\s\\`"'<>|*?]+\\)|(?:^|(?<=[\s([{"'`:,=|<>?&*~;“‘（「『【《，；、。：｜＜]))\/(?:Users|home)\//gi;
const SPACED_ROOT_DELIM =
  '(?=$|[\\s.,;:!?！？)\\]`"\'”’\\}*~>|&=）：｜＞]|[」』】》，；、。])';
const SPACED_USER_NO_TRAIL_RE = new RegExp(
  `^[A-Za-z0-9._\\u4e00-\\u9fff-]+(?:[ \\t]{1,2}(?:[A-Z\\u4e00-\\u9fff][A-Za-z0-9._\\u4e00-\\u9fff-]*|\\([A-Za-z0-9._\\u4e00-\\u9fff -]+\\))){1,3}${SPACED_ROOT_DELIM}`,
);
const SPACED_LOWER_2WORD_RE =
  /^[A-Za-z0-9._-]+[ \t]{1,2}([a-z][a-z0-9._-]*)(?=$|[ \t]*(?:\r|\n|$)|[.,;:!?！？)\]`"'”’\}*~>|&=）：｜＞]|[」』】》，；、。])/;
const URI_SCHEME_WORDS = new Set([
  'file',
  'http',
  'https',
  'ftp',
  'ftps',
  'ssh',
  'git',
  'redis',
  'rediss',
  'postgres',
  'postgresql',
  'mysql',
  'mongodb',
  'amqp',
  'amqps',
  'ws',
  'wss',
  'local',
  'agent',
  'pr',
  'conflict',
  'xd',
  'mailto',
  'tel',
  'data',
  'blob',
]);
const LOWER_PROSE_STOPWORDS = new Set([
  'is',
  'was',
  'are',
  'were',
  'be',
  'been',
  'being',
  'has',
  'have',
  'had',
  'did',
  'does',
  'do',
  'can',
  'could',
  'may',
  'might',
  'will',
  'would',
  'shall',
  'should',
  'must',
  'and',
  'or',
  'but',
  'if',
  'in',
  'on',
  'at',
  'to',
  'for',
  'of',
  'by',
  'as',
  'no',
  'not',
  'ok',
  'fixed',
  'moved',
  'ran',
  'said',
  'made',
  'used',
  'kept',
  'left',
  'got',
  'set',
  'put',
  'saw',
  'wrote',
  'added',
  'broke',
  'built',
  'tried',
  'found',
]);
const WINDOWS_UNC_PATH_RE = new RegExp(
  `(?:^|(?<=${LEAD_DELIM_CLASS}))\\\\\\\\[^\\\\\\s\`"'”’<>|*?）」』】》，；、。！？＞=&]+\\\\[^\\\\\\s\`"'”’<>|*?）」』】》，；、。！？＞=&]+(?:\\\\[^\\s\`"'”’<>|*?\\\\）」』】》，；、。！？＞=&]+)*`,
  'g',
);
const WINDOWS_USER_DIR_RE = new RegExp(
  `(?:^|(?<=[^A-Za-z0-9_]))[A-Za-z]:[\\\\/](?:Users|work|projects?)[\\\\/][^\\\\\\s\`"'”’<>|*?\\\\/）」』】》，；、。！？＞=&:：｜]+${TRAIL_DELIM_LOOKAHEAD}`,
  'gi',
);
const WINDOWS_ROOT_USER_RE = new RegExp(
  `(?:^|(?<=[^A-Za-z0-9_]))[A-Za-z]:[\\\\/](?:Users|Program Files(?: \\(x86\\))?|Windows)[\\\\/][^\\\\\\s\`"'”’<>|*?\\\\/）」』】》，；、。！？＞=&:：｜]+[\\\\/]?${TRAIL_DELIM_LOOKAHEAD}`,
  'gim',
);
const WINDOWS_ABS_PATH_RE =
  /\b[A-Za-z]:[\\/](?:[^\s`"'”’<>|*?\\/）」』】》，；、。！？＞=&]+[\\/])+([^\s`"'”’<>|*?\\/）」』】》，；、。！？＞=&]+)/g;
const WINDOWS_ROOT_SINGLE_RE =
  /\b[A-Za-z]:[\\/](?:Users|Program Files(?: \(x86\))?|Windows|work|projects?)[\\/][^\s`"'”’<>|*?\\/）」』】》，；、。！？＞=&:：｜]+/gi;
// POSIX 路径不把 `#` 当作前导边界，避免误改 `https://example.com/#/app/dashboard` 等 SPA 路由
const POSIX_LEAD_DELIM_CLASS = `[\\s([{"'\`:,=|<>?&*~;“‘（「『【《，；、。：｜＜]`;
const POSIX_HOME_PATH_RE = new RegExp(
  `(^|${POSIX_LEAD_DELIM_CLASS})(?:(?<!~)~|\\/(?:Users|home|root|var|tmp|opt|etc|mnt|srv|data|Volumes|private\\/(?:var|tmp)|workspace|app))\\/(?:[^\\s\`"'<>|*?\\])）」』】》，；、。]+\\/)*([^\\s\`"'<>|*?\\/\\])）」』】》，；、。]*)`,
  'g',
);
const HASH_POSIX_HOME_RE =
  /(?<=#)\/(?:Users|home|root)\/(?:[^\s`"'<>|*?\])）」』】》，；、。]+\/)*([^\s`"'<>|*?\/\]）」』】》，；、。]*)/g;
const VIRTUAL_URI_RE = /\b(?:local|agent|pr|conflict|xd):\/\/[^\s`"'<>)\]]+/gi;
const WIN_SPACED_STOP_CHARS = '`"\'”’<>|*?]`）」』】》，；、。：｜＞！？=&;,';
const WIN_SPACED_INNER_STOP_CHARS = WIN_SPACED_STOP_CHARS;

/** 单遍线性 O(N) 处理含空格/括号目录段的 Windows/UNC/file:// 路径（同向分隔符 + 词形守卫，杜绝回溯与吞句）。 */
function redactWindowsSpacedPaths(input: string): string {
  SPACED_PATH_ROOT_RE.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = SPACED_PATH_ROOT_RE.exec(input)) !== null) {
    const start = m.index;
    const rootText = m[0];
    const afterRoot = start + rootText.length;
    const sep = rootText.endsWith('/') ? '/' : '\\';
    let p = afterRoot;
    let lastSep = -1;
    let segStart = afterRoot;
    let parenDepth = 0;

    while (p < input.length) {
      const ch = input[p]!;
      if (
        ch === '\n' ||
        ch === '\r' ||
        WIN_SPACED_STOP_CHARS.includes(ch) ||
        (ch === '~' && input[p + 1] === '~') ||
        (ch === '*' && input[p + 1] === '*')
      ) {
        break;
      }
      if (ch === '(') {
        parenDepth += 1;
        p += 1;
        continue;
      }
      if (ch === ')') {
        if (parenDepth > 0) {
          parenDepth -= 1;
          p += 1;
          continue;
        }
        break;
      }
      if (ch === sep || (sep === '\\' && ch === '/' && lastSep >= 0)) {
        lastSep = p;
        segStart = p + 1;
        parenDepth = 0;
        p += 1;
        continue;
      }
      if (ch === ' ' || ch === '\t') {
        // 仅在同向分隔符于受限窗口（≤48 字符，≤2 个词间空隙、每空隙 ≤2 空格；多词续段须大写/CJK/括号或混写斜杠非停用词）内出现时才跨空格；
        // 空白紧接 `/` 或 `\` 视为独立下一路径（防吞 `a.ts /Users/bob/b.ts`）
        let q = p;
        let lp = parenDepth;
        let gaps = 0;
        let runSpaces = 0;
        let words = 0;
        let inWord = false;
        let hasSepAhead = false;
        let mixedAllNonStop = false;
        let extraWordsCapitalized = true;
        let atWordStart = false;
        const limit = Math.min(input.length, p + 48);
        while (q < limit) {
          const c2 = input[q]!;
          if (
            c2 === '\n' ||
            c2 === '\r' ||
            WIN_SPACED_INNER_STOP_CHARS.includes(c2) ||
            (c2 === '~' && input[q + 1] === '~') ||
            (c2 === '*' && input[q + 1] === '*')
          ) {
            break;
          }
          if (!inWord && q > p && (c2 === '/' || c2 === '\\')) {
            break;
          }
          if (
            c2 === ':' &&
            q > p &&
            /[A-Za-z]/.test(input[q - 1]!) &&
            q + 1 < input.length &&
            (input[q + 1] === '\\' || input[q + 1] === '/')
          ) {
            break;
          }
          if (c2 === '(') {
            if (atWordStart) atWordStart = false;
            inWord = true;
            lp += 1;
            q += 1;
            continue;
          }
          if (c2 === ')') {
            if (lp === 0) break;
            lp -= 1;
            q += 1;
            continue;
          }
          if (c2 === sep) {
            hasSepAhead = true;
            break;
          }
          // 兼容混写分隔符（含双空格与 3 词大写/CJK/小写非停用词），拒判 `Alice and/or`
          if (sep === '\\' && c2 === '/' && (words === 1 || gaps <= 2)) {
            const segWords = input
              .slice(p + 1, q)
              .trim()
              .split(/[ \t]+/)
              .map((w) => w.toLowerCase());
            const word2 = segWords[0] ?? '';
            const noneStop = segWords.every((w) => !LOWER_PROSE_STOPWORDS.has(w));
            const afterSlash = input.slice(q + 1, Math.min(input.length, q + 32));
            const isAndOr =
              word2 === 'and' && /^or(?=$|[\s.,;:!?！？)\]`"'”’}*~>|&=）：｜＞])/.test(afterSlash);
            if (
              !isAndOr &&
              (/^(?:$|[\s.,;!?！？)\]`"'”’}*~>|&=）：｜＞])/.test(afterSlash) ||
                /^[A-Za-z0-9._-]+(?:\/[^\s`"'”’<>|*?]+|\.[A-Za-z0-9]{1,8}(?=$|[\s.,;:!?！？)\]`"'”’}*~>|&=）：｜＞]))/.test(
                  afterSlash,
                ) ||
                ((extraWordsCapitalized || noneStop) && /^[A-Za-z0-9._-]+/.test(afterSlash)))
            ) {
              hasSepAhead = true;
              mixedAllNonStop = noneStop;
              break;
            }
          }
          if (c2 === ' ' || c2 === '\t') {
            if (inWord || q === p) {
              gaps += 1;
              if (gaps > 2) break;
              runSpaces = 1;
            } else {
              runSpaces += 1;
              if (runSpaces > 2) break;
            }
            inWord = false;
            atWordStart = true;
            q += 1;
            continue;
          }
          if (!inWord) {
            words += 1;
            inWord = true;
          }
          if (atWordStart) {
            if (!/[A-Z0-9(\u4e00-\u9fff]/.test(c2)) extraWordsCapitalized = false;
            atWordStart = false;
          }
          q += 1;
        }
        if (hasSepAhead && (words <= 1 || gaps === 1 || extraWordsCapitalized || mixedAllNonStop)) {
          lastSep = q;
          segStart = q + 1;
          parenDepth = 0;
          p = q + 1;
          continue;
        }
        break;
      }
      p += 1;
    }

    if (lastSep >= 0) {
      const tail = input.slice(segStart, p);
      out += input.slice(cursor, start);
      out += tail || '[path]';
      cursor = p;
      SPACED_PATH_ROOT_RE.lastIndex = cursor;
    } else if (
      /(?:Users|home|Program Files(?: \(x86\))?|work|projects?)[\\/]$/i.test(rootText) ||
      rootText.startsWith('\\\\')
    ) {
      // 无尾斜杠的带空格用户 / Program Files (x86) / work / projects / UNC 根目录（支持多词大写、CJK 及行尾双词小写）
      const slice = input.slice(afterRoot, afterRoot + 80);
      const spacedRoot = SPACED_USER_NO_TRAIL_RE.exec(slice);
      const lowerRoot = !spacedRoot ? SPACED_LOWER_2WORD_RE.exec(slice) : null;
      const lowerRejected =
        lowerRoot &&
        (LOWER_PROSE_STOPWORDS.has(lowerRoot[1]!) ||
          (slice.startsWith('://', lowerRoot[0].length) && URI_SCHEME_WORDS.has(lowerRoot[1]!)));
      const matched = spacedRoot ?? (lowerRoot && !lowerRejected ? lowerRoot : null);
      if (matched) {
        const cleanLen = stripTrailingChars(matched[0], '.').length;
        out += input.slice(cursor, start);
        out += '[path]';
        cursor = afterRoot + cleanLen;
        SPACED_PATH_ROOT_RE.lastIndex = cursor;
      }
    }
  }
  out += input.slice(cursor);
  return out;
}

/** 单源脱敏管线：供单行 `sanitizePublicText` 与多行 `sanitizePublicBlock` 共用，杜绝正则分叉漏网。 */
function redactSecretsAndPaths(raw: string, opts?: { redactPaths?: boolean }): string {
  // 统一 LF 换行（CommonMark §2.2），消除孤立 `\r` 导致的 PEM 与分节边界失配
  let text = redactKeyValues(redactPemBlocks(raw.replace(/\r\n|\r/g, '\n')));
  for (const re of SECRET_PATTERNS) {
    text = text.replace(re, (match, g1?: string) => {
      const schemeMatch = /^([a-z][a-z0-9+.-]*:\/\/)/i.exec(match);
      if (schemeMatch) return `${schemeMatch[1]}[redacted]@`;
      if (re.source.startsWith('(^|[')) return `${g1 ?? ''}[redacted]`;
      return '[redacted]';
    });
  }
  text = text.replace(VIRTUAL_URI_RE, '[artifact]');

  if (opts?.redactPaths !== false) {
    text = redactWindowsSpacedPaths(text);
    text = text.replace(FILE_URI_RE, (m) => {
      const clean = stripTrailingChars(m, '\\/');
      if (/^file:\/\/(?:localhost)?\/(?:[A-Za-z](?::|%3A)[\\/])?(?:Users|home)[\\/][^\\/]+$/i.test(clean)) {
        return '[path]';
      }
      const seg = clean.split(/[\\/]/).filter(Boolean).pop();
      return seg || '[file]';
    });
    text = text.replace(WINDOWS_UNC_PATH_RE, (m) => {
      const seg = m.split('\\').filter(Boolean).pop();
      return seg || '[path]';
    });
    // 单段 Windows 用户根目录（如 C:\Users\Alice）先于通用绝对路径收拢，避免暴露用户名
    text = text.replace(WINDOWS_USER_DIR_RE, '[path]');
    text = text.replace(WINDOWS_ROOT_USER_RE, '[path]');
    text = text.replace(WINDOWS_ABS_PATH_RE, '$1');
    text = text.replace(WINDOWS_ROOT_SINGLE_RE, '[path]');
    text = text.replace(POSIX_HOME_PATH_RE, (match, lead: string, rawTail: string) => {
      const [tail, trailingDecor] = splitTrailingChars(rawTail, '*~');
      const fullPath = stripTrailingChars(match.slice(lead.length, match.length - trailingDecor.length), '/');
      const slashCount = (fullPath.match(/\//g) ?? []).length;
      if (
        !tail ||
        /^\/(?:Users|home)\/[^/]+$/i.test(fullPath) ||
        (fullPath.startsWith('~/') && slashCount === 1)
      ) {
        return `${lead}[path]${trailingDecor}`;
      }
      return `${lead}${tail}${trailingDecor}`;
    });
    // 兜底非 http(s) URL 中的 `#/home/...` / `#/Users/...` / `#/root/...`（不误伤 SPA `#/home/user`）
    let lastTokEnd = -1;
    let lastIsHttp = false;
    text = text.replace(HASH_POSIX_HOME_RE, (match, rawTail: string, offset: number, src: string) => {
      let isHttp = lastIsHttp;
      if (offset >= lastTokEnd) {
        let tokStart = offset;
        while (tokStart > 0 && !/[\s([{"'`<]/.test(src[tokStart - 1]!)) tokStart -= 1;
        let tokEnd = offset;
        while (tokEnd < src.length && !/[\s)\]}"'`>]/.test(src[tokEnd]!)) tokEnd += 1;
        lastTokEnd = tokEnd;
        isHttp = /^https?:\/\//i.test(src.slice(tokStart, offset));
        lastIsHttp = isHttp;
      }
      if (isHttp) return match;
      const [tail, trailingDecor] = splitTrailingChars(rawTail, '*~');
      const fullPath = stripTrailingChars(match.slice(0, match.length - trailingDecor.length), '/');
      if (!tail || /^\/(?:Users|home)\/[^/]+$/i.test(fullPath)) {
        return `[path]${trailingDecor}`;
      }
      return `${tail}${trailingDecor}`;
    });
  }
  return text;
}

/**
 * 在 Markdown 围栏代码块（支持 ≥3 反引号 / 波浪线嵌套）与行内代码跨度（支持多反引号）
 * 之外执行纯文本变换，避免破坏代码片段或被 `~~~` / 4-backtick 围栏翻转奇偶态。
 */
export function mapOutsideMarkdownCode(markdown: string, transform: (plain: string) => string): string {
  // CommonMark §2.2: 统一 CRLF 与孤立 CR 为 LF，防止围栏解析与下游渲染器失步
  const lines = markdown.replace(/\r\n|\r/g, '\n').split('\n');
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  const mapInline = (line: string): string => {
    // 预索引全部反引号游程（CommonMark §6.1: 代码跨度内反斜杠不转义，仅开启处校验前导奇数反斜杠），严格 O(N)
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
    let i = 0;
    let plainStart = 0;
    while (i < line.length) {
      if (line[i] !== '`') {
        i += 1;
        continue;
      }
      let bs = 0;
      for (let k = i - 1; k >= 0 && line[k] === '\\'; k -= 1) bs += 1;
      if (bs % 2 === 1) {
        i += 1;
        continue;
      }
      let openEnd = i;
      while (openEnd < line.length && line[openEnd] === '`') openEnd += 1;
      const tickLen = openEnd - i;
      const positions = runsByLen.get(tickLen);
      let foundClose = -1;
      if (positions) {
        let idx = cursorsByLen.get(tickLen) ?? 0;
        while (idx < positions.length && positions[idx]! < openEnd) idx += 1;
        cursorsByLen.set(tickLen, idx);
        if (idx < positions.length) foundClose = positions[idx]! + tickLen;
      }
      if (foundClose >= 0) {
        if (i > plainStart) out += transform(line.slice(plainStart, i));
        out += line.slice(i, foundClose);
        i = foundClose;
        plainStart = foundClose;
      } else {
        i = openEnd;
      }
    }
    if (plainStart < line.length) out += transform(line.slice(plainStart));
    return out;
  };

  return lines
    .map((line) => {
      if (fenceChar) {
        const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
        if (closeRe.test(line)) {
          fenceChar = null;
          fenceLen = 0;
        }
        return line;
      }
      const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const marker = openMatch[1]!;
        const info = openMatch[2] ?? '';
        // CommonMark: 反引号围栏 info string 不得包含反引号（避免误判单行 ` ``` `）
        if (marker[0] === '~' || !info.includes('`')) {
          fenceChar = marker[0] as '`' | '~';
          fenceLen = marker.length;
          return line;
        }
      }
      return mapInline(line);
    })
    .join('\n');
}

/** 清洗单段纯文本：去控制符与 Markdown 标记、剥离凭据/IP，按需收拢本机路径为短文件名。 */
export function sanitizePublicText(
  raw: string,
  opts?: { redactPaths?: boolean; maxChars?: number },
): string {
  if (!raw) return '';
  // 先剥离路径与凭据，再清理 Markdown 修饰符，避免 `~/repo` 的 `~` 被当成删除线提前吃掉
  let text = stripMarkdownLinks(
    redactSecretsAndPaths(stripXmlUnsafeChars(raw), opts).replace(/```[\s\S]*?```/g, ' '),
  )
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|\s)(?:[*_]+|~~+|~(?!\/))(?=\S)/g, '$1')
    .replace(/(?<=[^\s*_~])[*_~]+(?=\s|$)/g, '')
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+•]\s+|\d+[.)、]\s+|>\s+)/gm, '');

  text = text.replace(/\s+/g, ' ').trim();
  if (opts?.maxChars && opts.maxChars > 0) {
    return truncateOneLine(text, opts.maxChars);
  }
  return text;
}

/** 保留 Markdown 结构的多行脱敏（用于详细报告附带最终方案正文）。 */
export function sanitizePublicBlock(raw: string, opts?: { redactPaths?: boolean }): string {
  if (!raw) return '';
  return redactSecretsAndPaths(stripXmlUnsafeChars(raw), opts).trim();
}

// 精准匹配选手标识：英文与中文代号后的字母 A/B/C 严格区分大小写且阻断单词前缀（不误判 "方案 API" / "Plan a"）
const RACER_A_RE = /(?:(?:选手|方案)\s*A(?![A-Za-z0-9_])|\b(?:[Rr]acer|[Pp]lan)\s+A(?![A-Za-z0-9_]))/;
const RACER_B_RE = /(?:(?:选手|方案)\s*B(?![A-Za-z0-9_])|\b(?:[Rr]acer|[Pp]lan)\s+B(?![A-Za-z0-9_]))/;
const RACER_C_RE = /(?:(?:选手|方案)\s*C(?![A-Za-z0-9_])|\b(?:[Rr]acer|[Pp]lan)\s+C(?![A-Za-z0-9_]))/;
const UPPER_A_RE = /(?<![A-Za-z0-9_])A(?![A-Za-z0-9_])/;
const UPPER_B_RE = /(?<![A-Za-z0-9_])B(?![A-Za-z0-9_])/;
const UPPER_C_RE = /(?<![A-Za-z0-9_])C(?![A-Za-z0-9_])/;

function mentionsRacer(text: string, letter: 'A' | 'B' | 'C', allowBareUpper: boolean): boolean {
  if (letter === 'A') return RACER_A_RE.test(text) || (allowBareUpper && UPPER_A_RE.test(text));
  if (letter === 'B') return RACER_B_RE.test(text) || (allowBareUpper && UPPER_B_RE.test(text));
  return RACER_C_RE.test(text) || (allowBareUpper && UPPER_C_RE.test(text));
}

/** 分类裁判设计溯源表的「来源」单元格。 */
export function classifyProvenanceSource(rawCell: string): ProvenanceSourceKind | null {
  const cell = rawCell.replace(/[*_`]/g, '').trim();
  if (!cell) return null;
  if (/共识|一致|互相吸纳|双方|三方|consensus|mutual|agreed|both|all\s+racers/i.test(cell)) {
    return 'consensus';
  }
  if (/用户批注|用户修改|user\s*annotation|user\s*feedback|user\s*edit/i.test(cell)) {
    return 'user';
  }
  if (/裁判补充|裁判粘合|裁判新增|judge\s*(?:addition|glue|synthesis|added)/i.test(cell)) {
    return 'judge';
  }
  if (/原方案|original\s*plan|source\s*plan|\bsource\b/i.test(cell)) {
    return 'source';
  }
  const hasA = mentionsRacer(cell, 'A', true);
  const hasB = mentionsRacer(cell, 'B', true);
  const hasC = mentionsRacer(cell, 'C', true);
  const hitCount = (hasA ? 1 : 0) + (hasB ? 1 : 0) + (hasC ? 1 : 0);
  if (hitCount >= 2) return 'consensus';
  if (hasA) return 'racerA';
  if (hasB) return 'racerB';
  if (hasC) return 'racerC';
  if (/裁判|\bjudge\b/i.test(cell)) {
    return 'judge';
  }
  return null;
}

/** 最大余数法（Hamilton method）把频次转成总和精确为 100 的整数百分比。 */
export function distributePercentages(counts: readonly number[]): number[] {
  const total = counts.reduce((sum, n) => sum + Math.max(0, n), 0);
  if (total <= 0) return counts.map(() => 0);
  const exact = counts.map((n) => (Math.max(0, n) / total) * 100);
  const floored = exact.map((v) => Math.floor(v));
  const remainder = 100 - floored.reduce((sum, v) => sum + v, 0);
  const order = exact
    .map((v, idx) => ({ idx, frac: v - floored[idx]! }))
    .sort((a, b) => b.frac - a.frac || a.idx - b.idx);
  for (let i = 0; i < remainder && i < order.length; i++) {
    floored[order[i]!.idx] = floored[order[i]!.idx]! + 1;
  }
  return floored;
}

const PROVENANCE_HEADING_RE =
  /^[ \t]*(?:#{1,4}[ \t]*)?(?:二[、.． \t]*设计溯源|II[. \t]+Design[ \t]+Provenance|设计溯源|Design[ \t]+Provenance)[^\n]*/im;
const NEXT_SECTION_RE = /^[ \t]*(?:#{1,2}[ \t]+|(?:三[、.． \t]|III[. \t]+))/m;

/** 按未转义竖线 `|` 拆分 Markdown 表格行（兼容 `\|`）。 */
function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isSeparatorRow(cells: readonly string[]): boolean {
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

const PROVENANCE_ORDER: readonly ProvenanceSourceKind[] = [
  'racerA',
  'racerB',
  'racerC',
  'source',
  'consensus',
  'judge',
  'user',
];

/** 从裁判最终方案提取「二、设计溯源」表格及归类占比。解析不到有效表格返回 undefined。 */
export function parseProvenanceTable(
  finalPlan: string | undefined,
  opts?: { redactPaths?: boolean; fullText?: boolean },
): ParsedProvenanceSummary | undefined {
  if (!finalPlan?.trim()) return undefined;
  const normalizedPlan = finalPlan.replace(/\r\n|\r/g, '\n');
  const headingMatch = PROVENANCE_HEADING_RE.exec(normalizedPlan);
  if (!headingMatch) return undefined;

  const afterHeading = normalizedPlan.slice(headingMatch.index + headingMatch[0].length);
  const nextSec = NEXT_SECTION_RE.exec(afterHeading);
  const section = nextSec ? afterHeading.slice(0, nextSec.index) : afterHeading;

  const lines = section.split('\n').map((l) => l.trim());
  const rows: ParsedProvenanceRow[] = [];
  let inTable = false;
  let sawSeparator = false;
  let sourceCol = 1;
  let pointCol = 0;
  let noteCol = 2;

  for (const line of lines) {
    if (!line.includes('|')) {
      if (inTable && sawSeparator && rows.length > 0) break;
      continue;
    }
    const cells = splitTableRow(line);
    if (cells.length < 2) continue;

    if (!inTable) {
      inTable = true;
      const srcIdx = cells.findIndex((c) => /来源|source/i.test(c));
      const ptIdx = cells.findIndex((c) => /设计点|设计|模块|point|design/i.test(c));
      const ntIdx = cells.findIndex((c) => /说明|备注|notes?|reason/i.test(c));
      if (srcIdx >= 0) sourceCol = srcIdx;
      if (ptIdx >= 0) pointCol = ptIdx;
      if (ntIdx >= 0) noteCol = ntIdx;
      continue;
    }
    if (!sawSeparator && isSeparatorRow(cells)) {
      sawSeparator = true;
      continue;
    }
    if (isSeparatorRow(cells)) continue;

    const rawPoint = cells[pointCol] ?? '';
    const rawSource = cells[sourceCol] ?? '';
    const rawNote = cells[noteCol] ?? '';
    const source = classifyProvenanceSource(rawSource);
    const point = sanitizePublicText(rawPoint, {
      redactPaths: opts?.redactPaths,
      maxChars: opts?.fullText ? undefined : 64,
    });
    if (!source || !point) continue;
    rows.push({
      point,
      source,
      note: sanitizePublicText(rawNote, {
        redactPaths: opts?.redactPaths,
        maxChars: opts?.fullText ? undefined : 90,
      }),
    });
  }

  if (rows.length === 0) return undefined;

  const counts = new Map<ProvenanceSourceKind, number>();
  for (const row of rows) {
    counts.set(row.source, (counts.get(row.source) ?? 0) + 1);
  }
  const presentSources = PROVENANCE_ORDER.filter((s) => (counts.get(s) ?? 0) > 0);
  const rawCounts = presentSources.map((s) => counts.get(s)!);
  const pcts = distributePercentages(rawCounts);

  const segments: ParsedProvenanceSegment[] = presentSources
    .map((source, idx) => ({
      source,
      count: rawCounts[idx]!,
      pct: pcts[idx]!,
    }))
    .sort((a, b) => b.count - a.count || PROVENANCE_ORDER.indexOf(a.source) - PROVENANCE_ORDER.indexOf(b.source));

  return {
    totalPoints: rows.length,
    segments,
    rows,
  };
}

/** 过滤空洞/占位条目（如「无」「None」「N/A」）。 */
function isEmptyStatement(text: string): boolean {
  const t = stripTrailingChars(text.trim(), '。！!.，,；;');
  return !t || t.length < 6 || /^(?:无|暂无|没有|无明显|none|n\/a|nil|nothing)$/i.test(t);
}

interface ExtractedBullet {
  text: string;
  subheadingTarget?: RacerRole;
}

function parseOpponentSubheading(line: string): RacerRole | undefined {
  if (!/^#{3,6}\s+/.test(line)) return undefined;
  if (mentionsRacer(line, 'A', false)) return 'racerA';
  if (mentionsRacer(line, 'B', false)) return 'racerB';
  if (mentionsRacer(line, 'C', false)) return 'racerC';
  return undefined;
}

function extractSectionBullets(
  body: string,
  sectionHeadingRe: RegExp,
  maxItems: number,
  opts?: { redactPaths?: boolean; captureInlineAfterColon?: boolean; fullText?: boolean },
): ExtractedBullet[] {
  const m = sectionHeadingRe.exec(body);
  if (!m) return [];

  // 计算当前章节标题层级（如 `##` 为 2），只在遇到同级或更高级标题时截断，
  // 从而完整保留其下方的 `### 选手 B` / `### Racer B` 分组小节。
  const hashMatch = /^[ \t]*(#{1,6})[ \t]/.exec(m[0]);
  const level = hashMatch ? hashMatch[1]!.length : 2;
  const stopRe = new RegExp(`^[ \\t]*#{1,${level}}[ \\t]+`, 'm');
  const charCap = opts?.fullText ? undefined : 110;

  const items: ExtractedBullet[] = [];
  if (opts?.captureInlineAfterColon) {
    const colonIdx = m[0].search(/[:：]/);
    if (colonIdx >= 0) {
      const inline = sanitizePublicText(m[0].slice(colonIdx + 1), {
        redactPaths: opts?.redactPaths,
        maxChars: charCap,
      });
      if (!isEmptyStatement(inline)) {
        items.push({ text: inline });
      }
    }
  }

  const rest = body.slice(m.index + m[0].length);
  const nextHeading = stopRe.exec(rest);
  const block = nextHeading ? rest.slice(0, nextHeading.index) : rest;

  let activeTarget: RacerRole | undefined;
  const rawLines = block.split('\n');
  for (const line of rawLines) {
    if (items.length >= maxItems) break;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^#{3,6}\s+/.test(trimmed)) {
      const subTarget = parseOpponentSubheading(trimmed);
      if (subTarget) activeTarget = subTarget;
      continue;
    }
    const isBullet = /^(?:[-*+•]\s+|\d+[.)、]\s+)/.test(trimmed);
    const cleaned = sanitizePublicText(trimmed, { redactPaths: opts?.redactPaths, maxChars: charCap });
    if (isEmptyStatement(cleaned)) continue;
    if (isBullet || items.length === 0) {
      items.push({ text: cleaned, subheadingTarget: activeTarget });
    }
  }
  return items;
}

function inferTargetRacer(
  actor: RacerRole,
  text: string,
  activeRacers: readonly RacerRole[],
  subheadingTarget?: RacerRole,
): RacerRole | undefined {
  const others = activeRacers.filter((r) => r !== actor);
  if (subheadingTarget && others.includes(subheadingTarget)) return subheadingTarget;
  if (others.length === 1) return others[0];
  // 按显式指称优先匹配，不误用大小写不敏感的 `\bA\b/i`（会命中英文冠词 "a"）
  for (const [role, letter] of [
    ['racerA', 'A'],
    ['racerB', 'B'],
    ['racerC', 'C'],
  ] as const) {
    if (others.includes(role) && mentionsRacer(text, letter, false)) return role;
  }
  return undefined;
}

const REBUTTAL_SEC_RE = /^[ \t]*#{1,3}[ \t]*(?:⚔[ \t]*)?(?:反驳|Rebuttal)[^\n]*/im;
const ADOPT_SEC_RE = /^[ \t]*#{1,3}[ \t]*(?:🤝[ \t]*)?(?:吸纳|Adopt)[^\n]*/im;
const TRADEOFF_SEC_RE =
  /^[ \t]*(?:#{1,4}[ \t]*)?(?:三[、.． \t]*取舍说明|III[. \t]+Trade[- ]?offs|取舍说明|Trade[- ]?offs)[^\n]*/im;

const REBUTTAL_KEYS: ReadonlyArray<{ role: RacerRole; key: keyof RaceArtifacts }> = [
  { role: 'racerA', key: 'rebuttalA' },
  { role: 'racerB', key: 'rebuttalB' },
  { role: 'racerC', key: 'rebuttalC' },
];

/** 公平轮询抽取：确保 3 选手时 C 不会被 A/B 抢光配额。 */
function interleaveByRacer<T>(
  buckets: readonly (readonly T[])[],
  maxTotal: number,
  dedupeKey: (item: T) => string,
  seen: Set<string>,
): T[] {
  const out: T[] = [];
  const maxDepth = Math.max(0, ...buckets.map((b) => b.length));
  for (let pass = 0; pass < maxDepth && out.length < maxTotal; pass++) {
    for (const bucket of buckets) {
      if (out.length >= maxTotal) break;
      const item = bucket[pass];
      if (!item) continue;
      const key = dedupeKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

/** 提取交叉反驳（⚔）与共识吸纳（🤝）的高信号要点（按选手公平轮询抽取；`fullText` 时全量保留不截断）。 */
export function parseRebuttalHighlights(
  artifacts: RaceArtifacts | undefined,
  activeRacers: readonly RacerRole[],
  opts?: { redactPaths?: boolean; maxRebuttals?: number; maxAdopts?: number; fullText?: boolean },
): ParsedHighlightItem[] {
  if (!artifacts) return [];
  const full = Boolean(opts?.fullText);
  const maxRebuttals = opts?.maxRebuttals ?? (full ? Number.POSITIVE_INFINITY : 4);
  const maxAdopts = opts?.maxAdopts ?? (full ? Number.POSITIVE_INFINITY : 2);
  const perRoleRebuttalCap = full ? Number.POSITIVE_INFINITY : 3;
  const perRoleAdoptCap = full ? Number.POSITIVE_INFINITY : 2;
  const seen = new Set<string>();

  const rebuttalBuckets: ParsedHighlightItem[][] = [];
  const adoptBuckets: ParsedHighlightItem[][] = [];

  for (const { role, key } of REBUTTAL_KEYS) {
    if (!activeRacers.includes(role)) continue;
    const rawBody = artifacts[key];
    if (!rawBody?.trim()) continue;
    const body = rawBody.replace(/\r\n|\r/g, '\n');

    const rBullets = extractSectionBullets(body, REBUTTAL_SEC_RE, perRoleRebuttalCap, opts);
    rebuttalBuckets.push(
      rBullets.map((b, i) => ({
        id: `rebuttal:${role}:${i}`,
        kind: 'rebuttal',
        actor: role,
        target: inferTargetRacer(role, b.text, activeRacers, b.subheadingTarget),
        text: b.text,
      })),
    );

    const aBullets = extractSectionBullets(body, ADOPT_SEC_RE, perRoleAdoptCap, opts);
    adoptBuckets.push(
      aBullets.map((b, i) => ({
        id: `adopt:${role}:${i}`,
        kind: 'adopt',
        actor: role,
        target: inferTargetRacer(role, b.text, activeRacers, b.subheadingTarget),
        text: b.text,
      })),
    );
  }

  if (full) {
    return [...rebuttalBuckets.flat(), ...adoptBuckets.flat()];
  }
  const rebuttals = interleaveByRacer(rebuttalBuckets, maxRebuttals, (x) => x.text.toLowerCase(), seen);
  const adopts = interleaveByRacer(adoptBuckets, maxAdopts, (x) => x.text.toLowerCase(), seen);
  return [...rebuttals, ...adopts];
}

/** 从裁判最终方案提取「三、取舍说明」高信号要点（同时支持标题同行冒号内容；`fullText` 时全量不截断）。 */
export function parseTradeoffHighlights(
  finalPlan: string | undefined,
  opts?: { redactPaths?: boolean; maxItems?: number; fullText?: boolean },
): ParsedHighlightItem[] {
  if (!finalPlan?.trim()) return [];
  const cap = opts?.maxItems ?? (opts?.fullText ? Number.POSITIVE_INFINITY : 2);
  const bullets = extractSectionBullets(finalPlan.replace(/\r\n|\r/g, '\n'), TRADEOFF_SEC_RE, cap, {
    ...opts,
    captureInlineAfterColon: true,
  });
  return bullets.map((b, idx) => ({
    id: `tradeoff:${idx}`,
    kind: 'tradeoff',
    text: b.text,
  }));
}
