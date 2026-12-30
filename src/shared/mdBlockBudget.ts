/**
 * mdBlockBudget — 巨型 Markdown 块级渲染预算切分纯函数（双端/测试复用，零外部依赖）。
 *
 * 目标：单条 > 48 KiB 的长 Markdown 正文不再一次性把整篇 AST/DOM 压进主线程，
 * 而是按**安全块级边界**（不在开放代码围栏内、不在表格行中部）切分首屏块，
 * 其余段落由用户按需展开；巨型单个围栏代码块则交给 `MdCodeBlock` 的行级折叠切片处理。
 */

export const MD_GIANT_BUDGET_CHARS = 48_000;
export const MD_GIANT_CHUNK_STEP_CHARS = 48_000;

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

function isFenceClose(line: string, char: string, minLen: number): boolean {
  const m = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!m) return false;
  const run = m[1]!;
  return run[0] === char && run.length >= minLen;
}

function isTableLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('|') && trimmed.endsWith('|');
}

/**
 * 寻找最接近 `targetChars` 的安全块级切分位置（UTF-16 字符下标）：
 *  - 绝不在开放代码围栏（` ``` ` / `~~~`）内部切分；
 *  - 绝不在 Markdown 表格行内部切分；
 *  - 优先在 `[targetChars, targetChars * 1.5]` 内的首个空行边界切分；
 *  - 其次回落到 `[targetChars * 0.4, targetChars]` 内的最后一个安全空行边界；
 *  - 若整篇属于单个巨型围栏/块而找不到安全边界，返回 `source.length`（不破坏语法）。
 */
export function splitMarkdownAtSafeBlockBoundary(source: string, targetChars: number): number {
  if (source.length <= targetChars || targetChars <= 0) return source.length;
  const maxScan = Math.min(source.length, Math.floor(targetChars * 1.5));
  const minFallback = Math.floor(targetChars * 0.4);

  let inFenceChar: string | null = null;
  let inFenceLen = 0;
  let lastSafeBefore = -1;
  let prevLineWasTable = false;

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
    } else {
      const openMatch = FENCE_OPEN_RE.exec(line);
      if (openMatch) {
        const run = openMatch[1]!;
        inFenceChar = run[0]!;
        inFenceLen = run.length;
        prevLineWasTable = false;
      } else {
        const isBlank = line.trim().length === 0;
        if (isBlank && !prevLineWasTable && offset > 0) {
          if (nextOffset >= targetChars) {
            return nextOffset;
          }
          if (nextOffset >= minFallback) {
            lastSafeBefore = nextOffset;
          }
        }
        prevLineWasTable = isTableLine(line);
      }
    }

    if (nextOffset > maxScan && inFenceChar === null) {
      break;
    }
    offset = nextOffset;
  }

  return lastSafeBefore > 0 ? lastSafeBefore : source.length;
}
