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

/** 匹配顶层或列表/引用内嵌围栏开栏；反引号围栏的 info string 按 CommonMark 规范严禁含反引号。 */
const FENCE_OPEN_RE = /^[ \t]*(?:>[ \t]*)*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})[ \t]*$/;
const DISPLAY_MATH_DELIM_RE = /^[ \t]*(?:>[ \t]*)*\$\$[ \t]*$/;
const REF_OR_FOOTNOTE_DEF_RE = /(?:^|\n)[ \t]{0,3}\[(?:\^)?[^\]\n]+\]:[ \t]*\S/;

function matchFenceOpen(line: string): { char: string; len: number } | null {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return null;
  const run = m[1]!;
  const trailing = m[2] ?? '';
  // CommonMark §4.5：反引号围栏的 info string 不能包含反引号（否则如 ```js``` 是单行行内代码跨度而非开栏）。
  if (run[0] === '`' && trailing.includes('`')) return null;
  return { char: run[0]!, len: run.length };
}

function isFenceClose(line: string, char: string, minLen: number): boolean {
  const m = FENCE_CLOSE_RE.exec(line);
  if (!m) return false;
  const run = m[1]!;
  return run[0] === char && run.length >= minLen;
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

  let inFenceChar: string | null = null;
  let inFenceLen = 0;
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

    if (inFenceChar !== null) {
      if (isFenceClose(line, inFenceChar, inFenceLen)) {
        inFenceChar = null;
        inFenceLen = 0;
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
        inFenceChar = opened.char;
        inFenceLen = opened.len;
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

    if (nextOffset > maxScan && inFenceChar === null && !inMathBlock) {
      break;
    }
    offset = nextOffset;
  }

  return lastSafeBefore > minCutoff ? finalizeCutoff(lastSafeBefore) : source.length;
}
