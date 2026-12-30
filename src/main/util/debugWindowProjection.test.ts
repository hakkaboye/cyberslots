/**
 * debugWindowProjection 纯叶子单测（Step 2.4，守 D16）。
 */

import { describe, expect, it } from "vitest";

import {
  computeDebugFilterHash,
  CONSOLE_PROJECTABLE_FIELD_SET,
  decodeDebugWindowCursor,
  encodeDebugWindowCursor,
  NETWORK_PROJECTABLE_FIELD_SET,
  normalizeProjectionOrigin,
  projectRecordFields,
  resolveAllowedProjectionFields,
  sliceDebugWindow,
  truncateUtf8BytesDetached,
  type DebugWindowCursorBinding,
} from "./debugWindowProjection";

function makeBinding(overrides: Partial<DebugWindowCursorBinding> = {}): DebugWindowCursorBinding {
  return {
    sessionId: "sess-1",
    pageId: "p-1",
    navigationId: 3,
    origin: "https://app.example",
    filterHash: computeDebugFilterHash({ level: "error", includePreviousDocument: false }),
    ...overrides,
  };
}

describe("debugWindowProjection 游标上下文强绑定", () => {
  it("同上下文可正确往返分页，且 token 不泄漏明文 sessionId/pageId/origin", () => {
    const binding = makeBinding();
    const items = Array.from({ length: 7 }, (_, i) => ({ id: i + 1 }));

    const p1 = sliceDebugWindow(items, { limit: 3, binding });
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    expect(p1.items.map((x) => x.id)).toEqual([5, 6, 7]);
    expect(p1.omitted).toBe(4);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBeTruthy();

    // 不透明 token 绝不含明文上下文
    const rawDecoded = Buffer.from(p1.nextCursor!, "base64url").toString("utf8");
    expect(rawDecoded).not.toContain("sess-1");
    expect(rawDecoded).not.toContain("app.example");
    expect(rawDecoded).not.toContain("p-1");

    const p2 = sliceDebugWindow(items, { limit: 3, cursor: p1.nextCursor, binding });
    expect(p2.ok).toBe(true);
    if (!p2.ok) return;
    expect(p2.items.map((x) => x.id)).toEqual([2, 3, 4]);
    expect(p2.omitted).toBe(1);
    expect(p2.hasMore).toBe(true);

    const p3 = sliceDebugWindow(items, { limit: 3, cursor: p2.nextCursor, binding });
    expect(p3.ok).toBe(true);
    if (!p3.ok) return;
    expect(p3.items.map((x) => x.id)).toEqual([1]);
    expect(p3.omitted).toBe(0);
    expect(p3.hasMore).toBe(false);
    expect(p3.nextCursor).toBeUndefined();
  });

  it("5 元绑定任一字段漂移（sessionId/pageId/navigationId/origin/filterHash）均 fail-closed 拒收", () => {
    const base = makeBinding();
    const cursor = encodeDebugWindowCursor(base, 4);

    expect(decodeDebugWindowCursor(cursor, base)).toEqual({ ok: true, endOffset: 4 });
    expect(decodeDebugWindowCursor(cursor, makeBinding({ sessionId: "sess-2" }))).toEqual({
      ok: false,
      reason: "cursor-context-mismatch",
    });
    expect(decodeDebugWindowCursor(cursor, makeBinding({ pageId: "p-2" }))).toEqual({
      ok: false,
      reason: "cursor-context-mismatch",
    });
    expect(decodeDebugWindowCursor(cursor, makeBinding({ navigationId: 4 }))).toEqual({
      ok: false,
      reason: "cursor-context-mismatch",
    });
    expect(decodeDebugWindowCursor(cursor, makeBinding({ origin: "https://other.example" }))).toEqual({
      ok: false,
      reason: "cursor-context-mismatch",
    });
    expect(
      decodeDebugWindowCursor(
        cursor,
        makeBinding({ filterHash: computeDebugFilterHash({ level: "warn" }) }),
      ),
    ).toEqual({
      ok: false,
      reason: "cursor-context-mismatch",
    });
  });

  it("畸形/篡改/超长游标返回 cursor-malformed", () => {
    const base = makeBinding();
    expect(decodeDebugWindowCursor("", base)).toEqual({ ok: false, reason: "cursor-malformed" });
    expect(decodeDebugWindowCursor("not-valid-json", base)).toEqual({
      ok: false,
      reason: "cursor-malformed",
    });
    expect(decodeDebugWindowCursor("a".repeat(600), base)).toEqual({
      ok: false,
      reason: "cursor-malformed",
    });
    const badVersion = Buffer.from(JSON.stringify({ v: 99, o: 1, h: "a".repeat(20) })).toString(
      "base64url",
    );
    expect(decodeDebugWindowCursor(badVersion, base)).toEqual({
      ok: false,
      reason: "cursor-malformed",
    });
  });

  it("computeDebugFilterHash 对对象键顺序不敏感且区分实际值", () => {
    const h1 = computeDebugFilterHash({ a: 1, b: "x", nested: { z: true, y: 2 } });
    const h2 = computeDebugFilterHash({ nested: { y: 2, z: true }, b: "x", a: 1 });
    const h3 = computeDebugFilterHash({ a: 2, b: "x", nested: { z: true, y: 2 } });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(normalizeProjectionOrigin("HTTPS://Example.COM/path?a=1")).toBe("https://example.com");
  });
});

describe("debugWindowProjection 字段白名单与审批求交", () => {
  it("未批准 includeBody/includeHeaders 时即便 fields 指定也剔除 body/reqHeaders/resHeaders", () => {
    const res = resolveAllowedProjectionFields(
      ["id", "url", "body", "reqHeaders", "resHeaders", "__proto__", "unknownField"],
      NETWORK_PROJECTABLE_FIELD_SET,
      { allowBody: false, allowHeaders: false },
    );
    expect(res.fields).toEqual(["id", "url"]);
    expect(res.strippedForApproval).toEqual(["body", "reqHeaders", "resHeaders"]);

    const projected = projectRecordFields(
      {
        id: "r1",
        url: "https://a.example",
        body: "secret",
        reqHeaders: { cookie: "x" },
        status: 200,
      },
      res.fields,
    );
    expect(projected).toEqual({ id: "r1", url: "https://a.example" });
  });

  it("已批准 includeBody 与 includeHeaders 时允许投影 body 与 headers", () => {
    const res = resolveAllowedProjectionFields(
      ["id", "body", "reqHeaders", "resHeaders"],
      NETWORK_PROJECTABLE_FIELD_SET,
      { allowBody: true, allowHeaders: true },
    );
    expect(res.fields).toEqual(["id", "body", "reqHeaders", "resHeaders"]);
    expect(res.strippedForApproval).toEqual([]);
  });

  it("console 白名单按需裁切且未传 fields 时保持原记录", () => {
    const res = resolveAllowedProjectionFields(["level", "text"], CONSOLE_PROJECTABLE_FIELD_SET);
    expect(res.fields).toEqual(["level", "text"]);
    expect(
      projectRecordFields({ id: 1, level: "error", text: "boom", ts: 99 }, res.fields),
    ).toEqual({ level: "error", text: "boom" });
    const full = { id: 1, level: "error", text: "boom", ts: 99 };
    expect(projectRecordFields(full, undefined)).toBe(full);
  });
});

describe("debugWindowProjection UTF-8 字节安全截断", () => {
  it("不劈裂中文 3 字节与 emoji 4 字节代理对，且严格不超过 maxBytes", () => {
    const s = "你好😀世界🚀ABC";
    for (let budget = 1; budget <= Buffer.byteLength(s, "utf8") + 2; budget++) {
      const out = truncateUtf8BytesDetached(s, budget);
      expect(Buffer.byteLength(out.text, "utf8")).toBeLessThanOrEqual(budget);
      expect(out.keptBytes).toBe(Buffer.byteLength(out.text, "utf8"));
      // 绝不出现替换字符 U+FFFD，也不以孤立高/低代理结尾
      expect(out.text).not.toContain("\uFFFD");
      if (out.text.length > 0) {
        const last = out.text.charCodeAt(out.text.length - 1);
        expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
      }
      expect(s.startsWith(out.text)).toBe(true);
    }
  });

  it("未超预算时完整保留且 truncated=false", () => {
    const out = truncateUtf8BytesDetached("hello 世界", 100);
    expect(out).toEqual({
      text: "hello 世界",
      truncated: false,
      originalBytes: Buffer.byteLength("hello 世界", "utf8"),
      keptBytes: Buffer.byteLength("hello 世界", "utf8"),
    });
  });
});
