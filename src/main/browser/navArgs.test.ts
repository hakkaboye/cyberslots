/**
 * navArgs 单测（Step 3.1）：校验 5 个导航工具（navigate_page / reload / go_back / go_forward / new_page）
 * 对 `waitUntil: "network-quiet"` 的正反向校验与摘要输出。
 */

import { describe, expect, it } from "vitest";

import {
  NAV_WAIT_UNTIL_PROP,
  summarizeNavigatePageArgs,
  summarizeNewPageArgs,
  summarizeReloadArgs,
  validateHistoryNavArgs,
  validateNavigatePageArgs,
  validateNewPageArgs,
  validateReloadArgs,
} from "./navArgs";

describe("navArgs — waitUntil: 'network-quiet' across all 5 nav tools", () => {
  it("NAV_WAIT_UNTIL_PROP enum 包含 network-quiet", () => {
    expect(NAV_WAIT_UNTIL_PROP.enum).toContain("network-quiet");
  });

  it("navigate_page: 放行 waitUntil='network-quiet' 并拒绝未知枚举", () => {
    expect(
      validateNavigatePageArgs({ url: "https://example.com", waitUntil: "network-quiet" }),
    ).toBeUndefined();
    expect(
      validateNavigatePageArgs({ url: "https://example.com", waitUntil: "network-busy" }),
    ).toContain("waitUntil");
    expect(
      summarizeNavigatePageArgs({ url: "https://example.com", waitUntil: "network-quiet" }),
    ).toContain("network-quiet");
  });

  it("reload: 放行 waitUntil='network-quiet' 并拒绝未知枚举", () => {
    expect(validateReloadArgs({ waitUntil: "network-quiet" })).toBeUndefined();
    expect(validateReloadArgs({ waitUntil: "invalid-stage" })).toContain("waitUntil");
    expect(summarizeReloadArgs({ waitUntil: "network-quiet" })).toContain("network-quiet");
  });

  it("go_back & go_forward: 放行 waitUntil='network-quiet' 并拒绝未知枚举", () => {
    expect(validateHistoryNavArgs("go_back", { waitUntil: "network-quiet" })).toBeUndefined();
    expect(validateHistoryNavArgs("go_forward", { waitUntil: "network-quiet" })).toBeUndefined();
    expect(validateHistoryNavArgs("go_back", { waitUntil: "bogus" })).toContain("waitUntil");
    expect(validateHistoryNavArgs("go_forward", { waitUntil: 123 })).toContain("waitUntil");
  });

  it("new_page: 放行 waitUntil='network-quiet' 并拒绝未知枚举", () => {
    expect(
      validateNewPageArgs({ url: "https://example.com", waitUntil: "network-quiet" }),
    ).toBeUndefined();
    expect(
      validateNewPageArgs({ url: "https://example.com", waitUntil: "bogus" }),
    ).toContain("waitUntil");
    expect(
      summarizeNewPageArgs({ url: "https://example.com", waitUntil: "network-quiet" }),
    ).toContain("https://example.com");
  });
});
