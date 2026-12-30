/**
 * mdBlockBudget — 巨型 Markdown 块级渲染预算切分纯函数（双端/测试复用，零外部依赖）。
 *
 * 目标：单条 > 48 KiB 的长 Markdown 正文不再一次性把整篇 AST/DOM 压进主线程，
 * 而是按**安全块级边界**（不在开放代码围栏 / 列表或引用缩进围栏 / `$$` 数学公式块 / 表格行中部）
 * 切分首屏块，且若尾部含文末引用链接定义（`[id]: url`）或 GFM 脚注（`[^id]:`）则保守整篇渲染避免断链；
 * 其余段落由用户按需展开（支持 `minCutoff` 严格前推防原地踏步）。
 */

export const MD_GIANT_BUDGET_CHARS = 48_000;
export const MD_GIANT_CHUNK_STEP_CHARS = 48_000;

/** 匹配顶层或列表/引用内嵌围栏开栏（CommonMark §4.5 缩进规则 + 反引号 info string 严禁含反引号）。 */
const LIST_MARKER_PREFIX_RE = /^([ ]*)((?:[-+*]|\d{1,9}[.)])[ ]+)/;
const FENCE_OPEN_BODY_RE = /^([ ]{0,3})(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_BODY_RE = /^([ ]{0,3})(`{3,}|~{3,})[ \t]*$/;
const DISPLAY_MATH_DELIM_RE = /^[ ]{0,3}(?:>[ ]?)*\$\$[ \t]*$/;
const REF_OR_FOOTNOTE_DEF_RE = /(?:^|\n)[ ]{0,3}\[(?:\^)?[^\]\n]+\]:[ \t]*\S/;

interface OpenFenceState {
  readonly char: string;
  readonly len: number;
  readonly quoteDepth: number;
  readonly containerIndent: number;
}

function stripContainerQuotes(line: string): { quoteDepth: number; rest: string } {
  let quoteDepth = 0;
  let i = 0;
  while (i < line.length) {
    let spaces = 0;
    while (i + spaces < line.length && line[i + spaces] === ' ' && spaces < 3) spaces += 1;
    if (line[i + spaces] === '>') {
      quoteDepth += 1;
      i += spaces + 1;
      if (line[i] === ' ') i += 1;
    } else {
      break;
    }
  }
  return { quoteDepth, rest: line.slice(i) };
}

function matchFenceOpen(line: string): OpenFenceState | null {
  const { quoteDepth, rest } = stripContainerQuotes(line);
  let containerIndent = 0;
  let body = rest;
  const listMatch = LIST_MARKER_PREFIX_RE.exec(body);
  if (listMatch) {
    containerIndent = listMatch[1]!.length + listMatch[2]!.length;
    body = body.slice(containerIndent);
  }
  const m = FENCE_OPEN_BODY_RE.exec(body);
  if (!m) return null;
  const run = m[2]!;
  const trailing = m[3] ?? '';
  // CommonMark §4.5：反引号围栏的 info string 不能包含反引号（否则如 ```js``` 是单行行内代码跨度而非开栏）。
  if (run[0] === '`' && trailing.includes('`')) return null;
  return { char: run[0]!, len: run.length, quoteDepth, containerIndent };
}

function isFenceClose(line: string, fence: OpenFenceState): boolean {
  const { quoteDepth, rest } = stripContainerQuotes(line);
  if (quoteDepth !== fence.quoteDepth) return false;
  let body = rest;
  if (fence.containerIndent > 0) {
    let consumed = 0;
    while (consumed < fence.containerIndent && body[consumed] === ' ') consumed += 1;
    body = body.slice(consumed);
  }
  // CommonMark §4.5：闭合围栏最多允许容器基准后再缩进 0–3 个空格；4 空格缩进的 ``` 属于代码正文而非闭栏。
  const m = FENCE_CLOSE_BODY_RE.exec(body);
  if (!m) return false;
  const run = m[2]!;
  return run[0] === fence.char && run.length >= fence.len;
}

function isTableLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('|') && trimmed.endsWith('|');
}

function isTopLevelBlank(line: string): boolean {
  return line.trim().length === 0;
}

/**
 * 寻找最接近 `targetChars` 且严格大于 `minCutoff` 的安全块级切分位置（UTF-16 字符下标）：
 *  - 绝不在开放代码围栏（含列表/引用缩进的 ` ``` ` / `~~~`）或 `$$` 数学公式块内部切分；
 *  - 绝不在 Markdown 表格行内部切分；
 *  - 若剩余尾部含文末引用链接定义或 GFM 脚注定义，整篇返回 `source.length` 防止引用失效；
 *  - 优先在 `[Math.max(targetChars, minCutoff + 1), maxScan]` 内的首个安全空行边界切分；
 *  - 其次回落到 `(minCutoff, targetChars)` 内且 `>= targetChars * 0.4` 的最后一个安全空行边界；
 *  - 若找不到严格推进的安全边界，返回 `source.length`（不破坏语法且保证点击展开必有进展）。
 */
export function splitMarkdownAtSafeBlockBoundary(
  source: string,
  targetChars: number,
  minCutoff = 0,
): number {
  if (source.length <= targetChars || targetChars <= 0) return source.length;
  const effectiveTarget = Math.max(targetChars, minCutoff + 1);
  if (source.length <= effectiveTarget) return source.length;
  const maxScan = Math.min(source.length, Math.floor(effectiveTarget * 1.5));
  const minFallback = Math.max(minCutoff + 1, Math.floor(targetChars * 0.4));

  let openFence: OpenFenceState | null = null;
  let inMathBlock = false;
  let lastSafeBefore = -1;
  let prevLineWasTable = false;

  const finalizeCutoff = (candidate: number): number => {
    if (candidate <= minCutoff || candidate >= source.length) return source.length;
    if (REF_OR_FOOTNOTE_DEF_RE.test(source.slice(candidate))) return source.length;
    return candidate;
  };

  let offset = 0;
  const totalLen = source.length;
  while (offset < totalLen) {
    const nl = source.indexOf('\n', offset);
    const lineEnd = nl === -1 ? totalLen : nl;
    const nextOffset = nl === -1 ? totalLen : nl + 1;
    const line = source.slice(offset, lineEnd);

    if (openFence !== null) {
      if (isFenceClose(line, openFence)) {
        openFence = null;
      }
      prevLineWasTable = false;
    } else if (inMathBlock) {
      if (DISPLAY_MATH_DELIM_RE.test(line)) {
        inMathBlock = false;
      }
      prevLineWasTable = false;
    } else {
      const opened = matchFenceOpen(line);
      if (opened) {
        openFence = opened;
        prevLineWasTable = false;
      } else if (DISPLAY_MATH_DELIM_RE.test(line)) {
        inMathBlock = true;
        prevLineWasTable = false;
      } else {
        const isBlank = isTopLevelBlank(line);
        if (isBlank && !prevLineWasTable && offset > 0) {
          if (nextOffset >= effectiveTarget) {
            return finalizeCutoff(nextOffset);
          }
          if (nextOffset >= minFallback) {
            lastSafeBefore = nextOffset;
          }
        }
        prevLineWasTable = isTableLine(line);
      }
    }

    if (nextOffset > maxScan && openFence === null && !inMathBlock) {
      break;
    }
    offset = nextOffset;
  }

  return lastSafeBefore > minCutoff ? finalizeCutoff(lastSafeBefore) : source.length;
}
