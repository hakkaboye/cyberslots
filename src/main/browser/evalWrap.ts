/**
 * evalWrap —— 编译期顶层 `return` 自动包裹独立叶子（Step 3.2）。
 *
 * 严格约束（契约 766 + `pageEval.test.ts` AST 守卫）：
 * - 纯词法扫描编译期包裹，绝不在页面内调用 `eval()` 或 `new Function()`；
 * - 精准追踪字符串、模板字面量（含 `${...}` 嵌套）、注释、正则字面量与括号层级，
 *   区分顶层 `return` 与函数体内 `return` 或属性访问 `.return`；
 * - 仅对含顶层 `return` 的脚本（且非未调用函数字面量）包裹为 `(async () => { ... })()`，
 *   并复用不可序列化返回值哨兵包装。
 */

const REGEX_AFTER_WORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "in",
  "instanceof",
  "await",
  "yield",
  "else",
  "do",
  "new",
  "of",
]);

function skipQuoted(src: string, start: number): number {
  const quote = src[start]!;
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && src[i + 1] === "{") {
      let depth = 1;
      i += 2;
      while (i < src.length && depth > 0) {
        const c = src[i]!;
        if (c === "'" || c === '"' || c === "`") {
          i = skipQuoted(src, i);
          continue;
        }
        if (c === "{") depth++;
        else if (c === "}") depth--;
        i++;
      }
      continue;
    }
    if (ch === quote) return i + 1;
    i++;
  }
  return src.length;
}

function skipRegex(src: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "\n" || ch === "\r") return start + 1;
    if (inClass) {
      if (ch === "]") inClass = false;
      i++;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      i++;
      continue;
    }
    if (ch === "/") {
      i++;
      while (i < src.length && /[A-Za-z]/.test(src[i]!)) i++;
      return i;
    }
    i++;
  }
  return src.length;
}

/**
 * 判断脚本是否存在「顶层 `return` 语句」（不落在任何 `function` / 箭头函数体、
 * 对象字面量方法、字符串、模板字面量、注释或正则内，且不是 `.return` 属性名或对象键 `return:`）。
 */
export function hasTopLevelReturn(script: string): boolean {
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let canRegex = true;
  let afterDot = false;
  let expectingFnBody = false;
  // 记录每个 `{` 是否开启函数体（用于精准识别顶层代码块如 `if (x) { return 1; }`）
  const braceStartsFunction: boolean[] = [];
  let fnDepth = 0;
  // 追踪 `function foo(...)` 参数括号结束后的 `{`
  let pendingFnParenDepth = -1;
  let afterArrow = false;

  while (i < script.length) {
    const ch = script[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && script[i + 1] === "/") {
      const nl = script.indexOf("\n", i + 2);
      i = nl < 0 ? script.length : nl + 1;
      continue;
    }
    if (ch === "/" && script[i + 1] === "*") {
      const end = script.indexOf("*/", i + 2);
      i = end < 0 ? script.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuoted(script, i);
      canRegex = false;
      afterDot = false;
      afterArrow = false;
      continue;
    }
    if (ch === "/") {
      if (canRegex) {
        i = skipRegex(script, i);
        canRegex = false;
      } else {
        i++;
        canRegex = true;
      }
      afterDot = false;
      afterArrow = false;
      continue;
    }
    if (ch === "=" && script[i + 1] === ">") {
      afterArrow = true;
      canRegex = true;
      afterDot = false;
      i += 2;
      continue;
    }
    if (ch === ".") {
      afterDot = true;
      canRegex = false;
      afterArrow = false;
      i++;
      continue;
    }
    if (ch === "(") {
      if (expectingFnBody && pendingFnParenDepth < 0) {
        pendingFnParenDepth = parenDepth;
      }
      parenDepth++;
      canRegex = true;
      afterDot = false;
      afterArrow = false;
      i++;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      if (pendingFnParenDepth >= 0 && parenDepth === pendingFnParenDepth) {
        pendingFnParenDepth = -1;
        // `function(...)` 参数闭合并等待紧随的 `{`
        expectingFnBody = true;
      }
      canRegex = false;
      afterDot = false;
      i++;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
      canRegex = true;
      afterDot = false;
      afterArrow = false;
      i++;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      canRegex = false;
      afterDot = false;
      afterArrow = false;
      i++;
      continue;
    }
    if (ch === "{") {
      const startsFn = expectingFnBody || afterArrow;
      braceStartsFunction.push(startsFn);
      if (startsFn) fnDepth++;
      expectingFnBody = false;
      afterArrow = false;
      braceDepth++;
      canRegex = true;
      afterDot = false;
      i++;
      continue;
    }
    if (ch === "}") {
      const endedFn = braceStartsFunction.pop() ?? false;
      if (endedFn) fnDepth = Math.max(0, fnDepth - 1);
      braceDepth = Math.max(0, braceDepth - 1);
      canRegex = true;
      afterDot = false;
      afterArrow = false;
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < script.length && /[\w$]/.test(script[j]!)) j++;
      const word = script.slice(i, j);
      const isProp = afterDot;
      afterDot = false;
      afterArrow = false;
      if (!isProp) {
        if (word === "function") {
          expectingFnBody = true;
          pendingFnParenDepth = -1;
        } else if (word === "return" && fnDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
          // 排除对象字面量属性键 `{ return: 1 }`
          let k = j;
          while (k < script.length && /\s/.test(script[k]!)) k++;
          if (script[k] !== ":") {
            return true;
          }
        }
        canRegex = REGEX_AFTER_WORDS.has(word);
      } else {
        canRegex = false;
      }
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < script.length && /[\w.]/.test(script[j]!)) j++;
      canRegex = false;
      afterDot = false;
      afterArrow = false;
      i = j;
      continue;
    }
    canRegex = ch !== ";" ? true : true;
    afterDot = false;
    afterArrow = false;
    i++;
  }
  return false;
}

/**
 * 若脚本包含顶层 `return`，编译期包裹为无 `eval()` 的 `async` IIFE 并接入不可序列化哨兵；
 * 否则返回 `undefined` 交由原表达式路径处理。
 */
export function wrapTopLevelReturnScript(
  script: string,
  wrapGuardBody: (varName: string) => string,
): string | undefined {
  if (!hasTopLevelReturn(script)) return undefined;
  return `(async () => {
  const __csVal = await (async () => {
${script}
  })();
  ${wrapGuardBody("__csVal")}
})()`;
}
