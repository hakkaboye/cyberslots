/**
 * evalWrap 单测（Step 3.2）：验证编译期顶层 `return` 自动包裹（零页面内 `eval()`，守契约 766）。
 */

import { describe, expect, it } from "vitest";

import { hasTopLevelReturn, wrapTopLevelReturnScript } from "./evalWrap";
import { buildUserEvalExpression, wrapUnserializableReturnJs } from "./pageEval";

describe("evalWrap — compile-time top-level return detection & wrapping", () => {
  it("精确识别顶层 return（含 top-level await 与块内 if/for return），不误判嵌套函数/字符串/注释/属性/对象键", () => {
    expect(hasTopLevelReturn("return 42")).toBe(true);
    expect(hasTopLevelReturn("const x = 1; return x + 2;")).toBe(true);
    expect(hasTopLevelReturn("if (true) { return 'yes'; }")).toBe(true);
    expect(hasTopLevelReturn("const v = await Promise.resolve(7); return v * 2;")).toBe(true);

    // 非顶层 return：嵌套 function / 箭头函数 / 字符串 / 模板 / 注释 / 正则 / 属性名 / 对象键
    expect(hasTopLevelReturn("() => { return 42; }")).toBe(false);
    expect(hasTopLevelReturn("function f() { return 1; } f()")).toBe(false);
    expect(hasTopLevelReturn("const fn = async (x) => { if (x) return x; }; fn(1)")).toBe(false);
    expect(hasTopLevelReturn("'return 42'")).toBe(false);
    expect(hasTopLevelReturn("`hello return world`")).toBe(false);
    expect(hasTopLevelReturn("// return 1\n1 + 2")).toBe(false);
    expect(hasTopLevelReturn("/* return 1 */ 1 + 2")).toBe(false);
    expect(hasTopLevelReturn("/return/.test('return')")).toBe(false);
    expect(hasTopLevelReturn("obj.return")).toBe(false);
    expect(hasTopLevelReturn("({ return: 1 })")).toBe(false);
  });

  it("buildUserEvalExpression 编译期包裹顶层 return 后可在真实 JS 引擎执行且不调用 eval()", async () => {
    const compiled = buildUserEvalExpression("const a = 19; const b = await Promise.resolve(23); return a + b;");
    expect(compiled).not.toMatch(/\beval\s*\(/);
    expect(await (0, eval)(compiled)).toBe(42);

    // 不可序列化返回值（如 BigInt / Function）依然被哨兵拦截
    const badCompiled = buildUserEvalExpression("return 123n;");
    expect(await (0, eval)(badCompiled)).toMatchObject({
      __csEvalErr: "unserializable",
      type: "BigInt",
    });

    // 无顶层 return 时返回 undefined
    expect(wrapTopLevelReturnScript("1 + 2", wrapUnserializableReturnJs)).toBeUndefined();
  });

  it("Wave 3 Remediation：对象/类方法简写、getter/setter/computed/generator/async、if 后正则与 { function: 1 } 不误判", () => {
    // 方法简写/类方法/getter/setter/computed/generator/async 内 return 绝不是顶层 return
    expect(hasTopLevelReturn("const o = { foo() { return 1; } }; o.foo();")).toBe(false);
    expect(hasTopLevelReturn("class A { bar() { return 2; } } new A().bar();")).toBe(false);
    expect(hasTopLevelReturn("const o = { get x() { return 3; }, set x(v) { return; } }; o.x;")).toBe(false);
    expect(hasTopLevelReturn("const k = 'm'; const o = { [k]() { return 4; } }; o[k]();")).toBe(false);
    expect(hasTopLevelReturn("const o = { *g() { return 5; } }; o.g();")).toBe(false);
    expect(hasTopLevelReturn("const o = { async f() { return 6; } }; o.f();")).toBe(false);
    expect(hasTopLevelReturn("class B { static async run() { return 7; } }; B")).toBe(false);

    // 控制语句括号后的正则含引号不得吞掉后续顶层 return
    expect(hasTopLevelReturn("if (a) /'/.test(b);\nreturn 1;")).toBe(true);
    expect(hasTopLevelReturn("while (ok) /\"/.test(s);\nreturn 2;")).toBe(true);

    // 对象键 { function: 1 } 不得让 expectingFnBody 泄漏到后续 if 块
    expect(hasTopLevelReturn("const o = { function: 1 }; if (x) { return 1; }")).toBe(true);
  });
});
