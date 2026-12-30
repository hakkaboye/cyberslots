/**
 * evalWrap —— 编译期顶层 `return` 自动包裹独立叶子（Step 3.2，L0）。
 *
 * 严格约束（契约 766 + `pageEval.test.ts` AST 守卫）：
 * - 纯词法扫描编译期包裹，绝不在页面内调用 `eval()` 或 `new Function()`；
 * - 精准追踪字符串、模板字面量（含 `${...}` 嵌套）、注释、正则字面量（含 `if (a) /re/` 控制语句后正则）、
 *   函数体（含 `function`、箭头函数、对象/类方法简写、getter/setter/computed/generator/async 方法）与括号层级，
 *   区分顶层 `return` 与函数体内 `return`、`.return` 属性访问或 `{ return: 1 }` 对象键；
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

const CONTROL_PAREN_WORDS = new Set(["if", "while", "for", "with", "switch", "catch"]);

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

function peekNextNonWs(src: string, pos: number): string {
  let k = pos;
  while (k < src.length && /\s/.test(src[k]!)) k++;
  return src[k] ?? "";
}

type ParenKind = "control" | "fn" | "method" | "other";

/**
 * 判断脚本是否存在「顶层 `return` 语句」（不落在任何 `function` / 箭头函数 / 对象或类方法体内、
 * 字符串、模板字面量、注释或正则内，且不是 `.return` 属性名或对象键 `return:`）。
 */
export function hasTopLevelReturn(script: string): boolean {
  let i = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let canRegex = true;
  let afterDot = false;
  let expectingFnBody = false;
  let expectingMethodBody = false;
  let afterArrow = false;
  let prevTokenKind: "none" | "ident" | "control" | "rbracket" | "other" = "none";
  let fnDepth = 0;
  const braceStartsFunction: boolean[] = [];
  const parenKindStack: ParenKind[] = [];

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
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = "other";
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
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = "other";
      continue;
    }
    if (ch === "=" && script[i + 1] === ">") {
      afterArrow = true;
      canRegex = true;
      afterDot = false;
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = "other";
      i += 2;
      continue;
    }
    if (ch === ".") {
      afterDot = true;
      canRegex = false;
      afterArrow = false;
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = "other";
      i++;
      continue;
    }
    if (ch === "(") {
      let kind: ParenKind = "other";
      if (expectingFnBody) {
        kind = "fn";
      } else if (prevTokenKind === "control") {
        kind = "control";
      } else if (
        braceStartsFunction.length > 0 &&
        (prevTokenKind === "ident" || prevTokenKind === "rbracket")
      ) {
        // 对象/类体内的 `foo(...) {`、`get x() {`、`[k]() {`、`*g() {`、`async f() {`
        kind = "method";
      }
      parenKindStack.push(kind);
      parenDepth++;
      canRegex = true;
      afterDot = false;
      afterArrow = false;
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = "other";
      i++;
      continue;
    }
    if (ch === ")") {
      const closedKind = parenKindStack.pop() ?? "other";
      parenDepth = Math.max(0, parenDepth - 1);
      if (closedKind === "fn") {
        expectingFnBody = true;
        expectingMethodBody = false;
      } else if (closedKind === "method") {
        expectingMethodBody = true;
        expectingFnBody = false;
      } else {
        expectingFnBody = false;
        expectingMethodBody = false;
      }
      // `if (a) /re/.test(b)` 等控制语句条件括号结束后，`/` 必须是正则字面量而非除号
      canRegex = closedKind === "control";
      afterDot = false;
      prevTokenKind = "other";
      i++;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
      canRegex = true;
      afterDot = false;
      afterArrow = false;
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = "other";
      i++;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      canRegex = false;
      afterDot = false;
      afterArrow = false;
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = "rbracket";
      i++;
      continue;
    }
    if (ch === "{") {
      const startsFn = expectingFnBody || expectingMethodBody || afterArrow;
      braceStartsFunction.push(startsFn);
      if (startsFn) fnDepth++;
      expectingFnBody = false;
      expectingMethodBody = false;
      afterArrow = false;
      canRegex = true;
      afterDot = false;
      prevTokenKind = "other";
      i++;
      continue;
    }
    if (ch === "}") {
      const endedFn = braceStartsFunction.pop() ?? false;
      if (endedFn) fnDepth = Math.max(0, fnDepth - 1);
      canRegex = true;
      afterDot = false;
      afterArrow = false;
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = "other";
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < script.length && /[\w$]/.test(script[j]!)) j++;
      const word = script.slice(i, j);
      const isProp = afterDot;
      const nextNonWs = peekNextNonWs(script, j);
      afterDot = false;
      afterArrow = false;
      expectingMethodBody = false;
      if (!isProp) {
        if (word === "function") {
          // 排除 `{ function: 1 }` 对象属性键，防止 expectingFnBody 泄漏到后续代码块
          expectingFnBody = nextNonWs !== ":";
          prevTokenKind = "other";
        } else {
          // `function foo(...)` 中函数名保留 expectingFnBody；其余标识符清除
          if (expectingFnBody && nextNonWs !== "(") {
            expectingFnBody = false;
          }
          if (word === "return" && fnDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
            if (nextNonWs !== ":") {
              return true;
            }
          }
          prevTokenKind = CONTROL_PAREN_WORDS.has(word) ? "control" : "ident";
        }
        canRegex = REGEX_AFTER_WORDS.has(word);
      } else {
        expectingFnBody = false;
        canRegex = false;
        prevTokenKind = "ident";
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
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = "other";
      i = j;
      continue;
    }
    // `function* foo()` 中的 `*` 保留 expectingFnBody；其余标点一律清掉防泄漏
    if (!(ch === "*" && expectingFnBody)) {
      expectingFnBody = false;
    }
    expectingMethodBody = false;
    canRegex = true;
    afterDot = false;
    afterArrow = false;
    prevTokenKind = "other";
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
