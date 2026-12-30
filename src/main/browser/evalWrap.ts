/**
 * evalWrap —— 编译期顶层 `return` 自动包裹独立叶子（Step 3.2，L0）。
 *
 * 严格约束（契约 766 + `pageEval.test.ts` AST 守卫）：
 * - 纯词法/上下文扫描编译期包裹，绝不在页面内调用 `eval()` 或 `new Function()`；
 * - 精准追踪字符串、注释、模板字面量（`${...}` 复用主扫描栈，完整支持插值内注释/正则/嵌套模板）、
 *   正则字面量（区分表达式 `}` 如 `{}`/`function(){}`/`class{}` 后的除号与语句块 `}` 后的正则）、
 *   函数体（`function`/箭头函数/对象与类方法简写含字符串/数字/计算属性/私有/getter/setter/async/generator），
 *   严格区分顶层 `return` 与函数体内 `return`、`.return` 属性访问及对象/类成员名 `return:`/`return()`；
 * - 仅对含顶层 `return` 的脚本包裹为 `(async () => { ... })()`，并复用不可序列化返回值哨兵包装。
 */

const EXPR_PREFIX_WORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "in",
  "instanceof",
  "await",
  "new",
]);

const ID_START_RE = /^[\p{ID_Start}$_]/u;
const ID_CONT_RE = /^[\p{ID_Continue}$\u200C\u200D]/u;

function readIdentEnd(src: string, start: number): number {
  let j = start;
  let first = true;
  while (j < src.length) {
    const cp = src.codePointAt(j)!;
    const s = String.fromCodePoint(cp);
    if (first ? !ID_START_RE.test(s) : !ID_CONT_RE.test(s)) break;
    first = false;
    j += s.length;
  }
  return j;
}

const STMT_REGEX_WORDS = new Set(["else", "do"]);
const CONTROL_PAREN_WORDS = new Set(["if", "while", "for", "with", "switch", "catch"]);

type BraceKind = "block" | "object" | "class" | "fn-decl" | "fn-expr" | "template";

interface BraceFrame {
  kind: BraceKind;
  startsFn: boolean;
  isExpr: boolean;
  parenDepth: number;
  bracketDepth: number;
  expectingObjKey?: boolean;
  inClassFieldInit?: boolean;
}

interface ParenFrame {
  kind: "control" | "fn" | "method" | "other";
  fnIsExpr: boolean;
}

function skipSimpleQuoted(src: string, start: number): number {
  const quote = src[start]!;
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i++;
  }
  return src.length;
}

function scanTemplateChunk(src: string, start: number): { next: number; ended: boolean } {
  let i = start;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") return { next: i + 1, ended: true };
    if (ch === "$" && src[i + 1] === "{") return { next: i + 2, ended: false };
    i++;
  }
  return { next: src.length, ended: true };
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

function skipWsAndComments(src: string, pos: number): number {
  let k = pos;
  while (k < src.length) {
    const c = src[k]!;
    if (/\s/.test(c)) {
      k++;
      continue;
    }
    if (c === "/" && src[k + 1] === "/") {
      const nl = src.indexOf("\n", k + 2);
      k = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (c === "/" && src[k + 1] === "*") {
      const end = src.indexOf("*/", k + 2);
      k = end < 0 ? src.length : end + 2;
      continue;
    }
    break;
  }
  return k;
}

function peekNextTokenChar(src: string, pos: number): string {
  const k = skipWsAndComments(src, pos);
  return src[k] ?? "";
}

/**
 * 判断脚本是否存在「顶层 `return` 语句」（不落在任何 `function` / 箭头函数 / 对象或类方法体内、
 * 字符串、模板字面量、注释或正则内，且不是 `.return` 属性名或对象/类成员名）。
 */
export function hasTopLevelReturn(script: string): boolean {
  let i = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let ternaryDepth = 0;
  let canRegex = true;
  let exprExpected = false;
  let afterDot = false;
  let expectingFnBody = false;
  let fnIsExpr = false;
  let expectingMethodBody = false;
  const pendingClasses: Array<{ parenDepth: number; bracketDepth: number; isExpr: boolean }> = [];
  let afterArrow = false;
  let prevTokenKind: "none" | "control" | "propName" | "other" = "none";
  let fnDepth = 0;
  const braceStack: BraceFrame[] = [];
  const parenStack: ParenFrame[] = [];

  const topBrace = (): BraceFrame | undefined => braceStack[braceStack.length - 1];
  const atObjKeyPos = (): boolean => {
    const top = topBrace();
    return Boolean(
      top &&
        top.kind === "object" &&
        top.expectingObjKey === true &&
        parenDepth === top.parenDepth &&
        bracketDepth === top.bracketDepth,
    );
  };
  const atClassMemberPos = (): boolean => {
    const top = topBrace();
    return Boolean(
      top &&
        top.kind === "class" &&
        top.inClassFieldInit !== true &&
        parenDepth === top.parenDepth &&
        bracketDepth === top.bracketDepth,
    );
  };
  const atMethodNamePos = (): boolean => atObjKeyPos() || atClassMemberPos();

  while (i < script.length) {
    const ch = script[i]!;
    if (/\s/.test(ch)) {
      if (ch === "\n" || ch === "\r") {
        const top = topBrace();
        if (
          top &&
          top.kind === "class" &&
          top.inClassFieldInit === true &&
          parenDepth === top.parenDepth &&
          bracketDepth === top.bracketDepth &&
          !exprExpected
        ) {
          top.inClassFieldInit = false;
        }
      }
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
    if (ch === "'" || ch === '"') {
      const isMethodName = atMethodNamePos();
      i = skipSimpleQuoted(script, i);
      canRegex = false;
      exprExpected = false;
      afterDot = false;
      afterArrow = false;
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = isMethodName ? "propName" : "other";
      continue;
    }
    if (ch === "`") {
      const chunk = scanTemplateChunk(script, i + 1);
      i = chunk.next;
      afterDot = false;
      afterArrow = false;
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = "other";
      if (!chunk.ended) {
        braceStack.push({
          kind: "template",
          startsFn: false,
          isExpr: true,
          parenDepth,
          bracketDepth,
        });
        canRegex = true;
        exprExpected = true;
      } else {
        canRegex = false;
        exprExpected = false;
      }
      continue;
    }
    if (ch === "/") {
      if (canRegex) {
        i = skipRegex(script, i);
        canRegex = false;
        exprExpected = false;
      } else {
        i++;
        canRegex = true;
        exprExpected = true;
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
      exprExpected = true;
      afterDot = false;
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = "other";
      i += 2;
      continue;
    }
    if (ch === "." && script[i + 1] === "." && script[i + 2] === ".") {
      const top = topBrace();
      if (
        top &&
        top.kind === "object" &&
        parenDepth === top.parenDepth &&
        bracketDepth === top.bracketDepth
      ) {
        top.expectingObjKey = false;
      }
      afterDot = false;
      canRegex = true;
      exprExpected = true;
      afterArrow = false;
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = "other";
      i += 3;
      continue;
    }
    if (ch === ".") {
      afterDot = true;
      canRegex = false;
      exprExpected = false;
      afterArrow = false;
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = "other";
      i++;
      continue;
    }
    if (ch === "(") {
      let kind: ParenFrame["kind"] = "other";
      const savedFnIsExpr = fnIsExpr;
      if (expectingFnBody) {
        kind = "fn";
      } else if (prevTokenKind === "control") {
        kind = "control";
      } else if (prevTokenKind === "propName" && atMethodNamePos()) {
        kind = "method";
      }
      parenStack.push({ kind, fnIsExpr: savedFnIsExpr });
      parenDepth++;
      canRegex = true;
      exprExpected = true;
      afterDot = false;
      afterArrow = false;
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = "other";
      i++;
      continue;
    }
    if (ch === ")") {
      const closed = parenStack.pop() ?? { kind: "other", fnIsExpr: false };
      parenDepth = Math.max(0, parenDepth - 1);
      if (closed.kind === "fn") {
        expectingFnBody = true;
        fnIsExpr = closed.fnIsExpr;
        expectingMethodBody = false;
      } else if (closed.kind === "method") {
        expectingMethodBody = true;
        expectingFnBody = false;
      } else {
        expectingFnBody = false;
        expectingMethodBody = false;
      }
      canRegex = closed.kind === "control";
      exprExpected = false;
      afterDot = false;
      prevTokenKind = "other";
      i++;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
      canRegex = true;
      exprExpected = true;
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
      const isMethodName = atMethodNamePos();
      canRegex = false;
      exprExpected = false;
      afterDot = false;
      afterArrow = false;
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = isMethodName ? "propName" : "other";
      i++;
      continue;
    }
    if (ch === "{") {
      let frame: BraceFrame;
      const topPendingClass = pendingClasses[pendingClasses.length - 1];
      if (
        topPendingClass &&
        parenDepth === topPendingClass.parenDepth &&
        bracketDepth === topPendingClass.bracketDepth
      ) {
        pendingClasses.pop();
        frame = {
          kind: "class",
          startsFn: false,
          isExpr: topPendingClass.isExpr,
          parenDepth,
          bracketDepth,
          inClassFieldInit: false,
        };
      } else if (expectingFnBody) {
        frame = {
          kind: fnIsExpr ? "fn-expr" : "fn-decl",
          startsFn: true,
          isExpr: fnIsExpr,
          parenDepth,
          bracketDepth,
        };
        fnDepth++;
      } else if (expectingMethodBody || afterArrow) {
        frame = {
          kind: "fn-expr",
          startsFn: true,
          isExpr: true,
          parenDepth,
          bracketDepth,
        };
        fnDepth++;
      } else if (exprExpected) {
        frame = {
          kind: "object",
          startsFn: false,
          isExpr: true,
          parenDepth,
          bracketDepth,
          expectingObjKey: true,
        };
      } else {
        frame = {
          kind: "block",
          startsFn: false,
          isExpr: false,
          parenDepth,
          bracketDepth,
        };
      }
      braceStack.push(frame);
      expectingFnBody = false;
      expectingMethodBody = false;
      afterArrow = false;
      canRegex = true;
      exprExpected = false;
      afterDot = false;
      prevTokenKind = "other";
      i++;
      continue;
    }
    if (ch === "}") {
      while (
        pendingClasses.length > 0 &&
        pendingClasses[pendingClasses.length - 1]!.parenDepth === parenDepth &&
        pendingClasses[pendingClasses.length - 1]!.bracketDepth === bracketDepth
      ) {
        pendingClasses.pop();
      }
      const closed = braceStack.pop();
      if (closed?.startsFn) fnDepth = Math.max(0, fnDepth - 1);
      afterDot = false;
      afterArrow = false;
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = "other";
      if (closed?.kind === "template") {
        const chunk = scanTemplateChunk(script, i + 1);
        i = chunk.next;
        if (!chunk.ended) {
          braceStack.push({
            kind: "template",
            startsFn: false,
            isExpr: true,
            parenDepth,
            bracketDepth,
          });
          canRegex = true;
          exprExpected = true;
        } else {
          canRegex = false;
          exprExpected = false;
        }
        continue;
      }
      const isExprClose =
        closed?.kind === "object" ||
        closed?.kind === "fn-expr" ||
        (closed?.kind === "class" && closed.isExpr);
      canRegex = !isExprClose;
      exprExpected = false;
      i++;
      continue;
    }
    if (ch === "#") {
      const identEnd = readIdentEnd(script, i + 1);
      if (identEnd > i + 1) {
        const isMethodName = atClassMemberPos();
        canRegex = false;
        exprExpected = false;
        afterDot = false;
        afterArrow = false;
        expectingFnBody = false;
        expectingMethodBody = false;
        prevTokenKind = isMethodName ? "propName" : "other";
        i = identEnd;
        continue;
      }
    }
    const identEnd = readIdentEnd(script, i);
    if (identEnd > i) {
      const j = identEnd;
      const word = script.slice(i, j);
      const isProp = afterDot;
      const nextTok = peekNextTokenChar(script, j);
      const methodKeySpot = !isProp && atMethodNamePos();
      afterDot = false;
      afterArrow = false;
      expectingMethodBody = false;
      if (!isProp) {
        if (methodKeySpot && (nextTok === ":" || nextTok === "(" || nextTok === "=" || nextTok === ";" || nextTok === "}")) {
          expectingFnBody = false;
          canRegex = false;
          exprExpected = false;
          prevTokenKind = "propName";
          i = j;
          continue;
        }
        if (word === "function" && !methodKeySpot) {
          expectingFnBody = nextTok !== ":";
          fnIsExpr = exprExpected;
          canRegex = false;
          exprExpected = false;
          prevTokenKind = "other";
        } else if (word === "class" && !methodKeySpot) {
          if (nextTok !== ":") {
            pendingClasses.push({ parenDepth, bracketDepth, isExpr: exprExpected });
          }
          expectingFnBody = false;
          canRegex = false;
          exprExpected = false;
          prevTokenKind = "other";
        } else {
          if (expectingFnBody && nextTok !== "(") {
            expectingFnBody = false;
          }
          if (
            word === "return" &&
            fnDepth === 0 &&
            parenDepth === 0 &&
            bracketDepth === 0 &&
            nextTok !== ":"
          ) {
            return true;
          }
          const topParen = parenStack[parenStack.length - 1];
          if (CONTROL_PAREN_WORDS.has(word)) {
            prevTokenKind = "control";
            canRegex = false;
            exprExpected = false;
          } else if (word === "async" && exprExpected && (nextTok === "(" || ID_START_RE.test(nextTok))) {
            // 仅 `async function` / `async (...) =>` / `async x =>`（同表达式位置后接非换行标识符/括号）保留表达式上下文
            const wsBetween = script.slice(j, skipWsAndComments(script, j));
            const hasNewline = /[\r\n]/.test(wsBetween);
            prevTokenKind = methodKeySpot ? "propName" : "other";
            canRegex = false;
            if (hasNewline) exprExpected = false;
          } else if (word === "of" && topParen?.kind === "control") {
            prevTokenKind = "other";
            canRegex = true;
            exprExpected = true;
          } else if (EXPR_PREFIX_WORDS.has(word)) {
            prevTokenKind = methodKeySpot ? "propName" : "other";
            canRegex = true;
            exprExpected = true;
          } else if (STMT_REGEX_WORDS.has(word)) {
            prevTokenKind = methodKeySpot ? "propName" : "other";
            canRegex = true;
            exprExpected = false;
          } else {
            prevTokenKind = methodKeySpot ? "propName" : "other";
            canRegex = false;
            exprExpected = false;
          }
        }
      } else {
        expectingFnBody = false;
        canRegex = false;
        exprExpected = false;
        prevTokenKind = "other";
      }
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < script.length && /[\w.]/.test(script[j]!)) j++;
      const isMethodName = atMethodNamePos();
      canRegex = false;
      exprExpected = false;
      afterDot = false;
      afterArrow = false;
      expectingFnBody = false;
      expectingMethodBody = false;
      prevTokenKind = isMethodName ? "propName" : "other";
      i = j;
      continue;
    }
    // 标点符号处理
    if (!(ch === "*" && expectingFnBody)) {
      expectingFnBody = false;
    }
    expectingMethodBody = false;
    afterDot = false;
    afterArrow = false;
    prevTokenKind = "other";

    const top = topBrace();
    if (ch === ";") {
      while (
        pendingClasses.length > 0 &&
        pendingClasses[pendingClasses.length - 1]!.parenDepth === parenDepth &&
        pendingClasses[pendingClasses.length - 1]!.bracketDepth === bracketDepth
      ) {
        pendingClasses.pop();
      }
      if (
        top &&
        top.kind === "class" &&
        parenDepth === top.parenDepth &&
        bracketDepth === top.bracketDepth
      ) {
        top.inClassFieldInit = false;
      }
      canRegex = true;
      exprExpected = false;
      i++;
      continue;
    }
    if (ch === ",") {
      if (
        top &&
        top.kind === "object" &&
        parenDepth === top.parenDepth &&
        bracketDepth === top.bracketDepth
      ) {
        top.expectingObjKey = true;
      }
      canRegex = true;
      exprExpected = true;
      i++;
      continue;
    }
    if (ch === "?") {
      if (script[i + 1] === "." && !/[0-9]/.test(script[i + 2] ?? "")) {
        // 可选链 `?.`
        afterDot = true;
        canRegex = false;
        exprExpected = false;
        i += 2;
        continue;
      }
      if (script[i + 1] === "?") {
        // 空值合并 `??` / `??=`
        canRegex = true;
        exprExpected = true;
        i += script[i + 2] === "=" ? 3 : 2;
        continue;
      }
      ternaryDepth++;
      canRegex = true;
      exprExpected = true;
      i++;
      continue;
    }
    if (ch === ":") {
      if (
        top &&
        top.kind === "object" &&
        parenDepth === top.parenDepth &&
        bracketDepth === top.bracketDepth &&
        top.expectingObjKey === true
      ) {
        top.expectingObjKey = false;
        canRegex = true;
        exprExpected = true;
      } else if (ternaryDepth > 0) {
        ternaryDepth--;
        canRegex = true;
        exprExpected = true;
      } else {
        canRegex = true;
        exprExpected = false;
      }
      i++;
      continue;
    }
    if (ch === "=" && script[i + 1] !== "=") {
      if (
        top &&
        top.kind === "class" &&
        parenDepth === top.parenDepth &&
        bracketDepth === top.bracketDepth
      ) {
        top.inClassFieldInit = true;
      }
      canRegex = true;
      exprExpected = true;
      i++;
      continue;
    }
    if ((ch === "+" && script[i + 1] === "+") || (ch === "-" && script[i + 1] === "-")) {
      canRegex = false;
      exprExpected = false;
      i += 2;
      continue;
    }
    canRegex = true;
    exprExpected = true;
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
