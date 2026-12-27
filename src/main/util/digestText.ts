/**
 * digestText — 列表摘要单遍有界空白折叠扫描器（L1 纯函数，engine 与 remote 共用，守 D3）。
 *
 * 与历史 `s.replace(/\s+/g, ' ').trim()` + `flat.length > cap ? flat.slice(0, cap) + '…' : flat`
 * 严格逐字符等价（覆盖完整 JS `\s`，含 `\u00A0` / `\u3000` 等 Unicode 空白；连续空白在遇下一个
 * 非空白字符时惰性落单空格，杜绝 `cap` 后纯尾空白误拼 `…`；不劈 UTF-16 代理对），同时避免为
 * 超长正文做整串 `.replace()` / `.split('\n')` 分配。
 */

const JS_WS_RE = /\s/;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function detachDisplayText(s: string): string {
  // 契约 778：切断对大字符串的 sliced-string 父串引用。
  return s.length === 0 ? s : Buffer.from(s, 'utf8').toString('utf8');
}

/** 从 `start` 起按单遍空白折叠扫描至遇 `\n` 或满 `cap` 个码元（无原始预切片，代理对安全）。 */
function scanLineCollapsed(
  s: string,
  start: number,
  maxEnd: number,
  cap: number,
  outInit: string,
  pendingInit: boolean,
): { out: string; pendingSpace: boolean; truncated: boolean } {
  let out = outInit;
  let pendingSpace = pendingInit;
  let truncated = false;
  for (let i = start; i < maxEnd; ) {
    const code = s.charCodeAt(i);
    let step = 1;
    let ch = s[i]!;
    if (isHighSurrogate(code) && i + 1 < maxEnd && isLowSurrogate(s.charCodeAt(i + 1))) {
      step = 2;
      ch = s.slice(i, i + 2);
    }
    if (JS_WS_RE.test(ch)) {
      if (out.length > 0) pendingSpace = true;
      i += step;
      continue;
    }
    if (pendingSpace) {
      if (out.length >= cap) {
        truncated = true;
        break;
      }
      out += ' ';
      pendingSpace = false;
    }
    if (out.length >= cap) {
      truncated = true;
      break;
    }
    if (step === 2 && out.length + 2 > cap) {
      truncated = true;
      break;
    }
    out += ch;
    i += step;
  }
  return { out, pendingSpace, truncated };
}

export function oneLineDigest(s: string, cap: number): string {
  if (!s || cap <= 0) return '';
  const { out, truncated } = scanLineCollapsed(s, 0, s.length, cap, '', false);
  return detachDisplayText(truncated ? `${out}…` : out);
}

/** 有界扫描前 2 个非空行并以单空格连接（直接按原索引单遍折叠，零预切片丢正文）。 */
export function firstTwoNonEmptyLines(s: string, cap = 160): string {
  if (!s || cap <= 0) return '';
  let lineStart = 0;
  let found = 0;
  let out = '';
  let pendingSpace = false;
  let truncated = false;
  const maxScan = s.length;
  while (lineStart < maxScan && found < 2 && !truncated) {
    let nl = s.indexOf('\n', lineStart);
    if (nl < 0) nl = maxScan;
    let nonWsStart = -1;
    for (let i = lineStart; i < nl; i += 1) {
      if (!JS_WS_RE.test(s[i]!)) {
        nonWsStart = i;
        break;
      }
    }
    if (nonWsStart >= 0) {
      if (found > 0 && out.length > 0) pendingSpace = true;
      const step = scanLineCollapsed(s, nonWsStart, nl, cap, out, pendingSpace);
      out = step.out;
      pendingSpace = step.pendingSpace;
      truncated = step.truncated;
      found += 1;
    }
    lineStart = nl + 1;
  }
  return detachDisplayText(truncated ? `${out}…` : out);
}

/** 取首段非空文本的首行（直接按原索引单遍折叠，零预切片丢正文）。 */
export function firstNonEmptyLine(s: string, cap = 120): string {
  if (!s || cap <= 0) return '';
  let start = 0;
  while (start < s.length && JS_WS_RE.test(s[start]!)) start += 1;
  if (start >= s.length) return '';
  const nl = s.indexOf('\n', start);
  const end = nl < 0 ? s.length : nl;
  const { out, truncated } = scanLineCollapsed(s, start, end, cap, '', false);
  return detachDisplayText(truncated ? `${out}…` : out);
}
