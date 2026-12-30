/**
 * spaRouteNav 单测（Step 3.2）：验证 `navigate_page({ routeMode: "spa" })` 的
 * BrowserRouter、HashRouter、拒绝跨源（SPA_CROSS_ORIGIN_FORBIDDEN）与无 popstate 监听降级提示。
 */

import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright-core";

import { runSpaSoftNavigation, type SpaNavHost } from "./spaRouteNav";

function makeSpaPage(initialUrl: string, setup?: (win: JSDOM["window"]) => void) {
  const dom = new JSDOM("<!doctype html><html><head><title>App</title></head><body><main>Home</main></body></html>", {
    url: initialUrl,
  } as never);
  setup?.(dom.window);
  const page = {
    url: () => dom.window.location.href,
    evaluate: vi.fn(async (expr: string) => {
      return new Function(
        "window",
        "document",
        "location",
        "history",
        "PopStateEvent",
        "HashChangeEvent",
        "Event",
        `return (${expr});`,
      )(
        dom.window,
        dom.window.document,
        dom.window.location,
        dom.window.history,
        dom.window.PopStateEvent,
        dom.window.HashChangeEvent,
        dom.window.Event,
      );
    }),
  } as unknown as Page;
  return { dom, page };
}

function makeHost(): SpaNavHost {
  return {
    pageId: "p-spa",
    scopedRun: async (fn) => fn(),
    settleDomQuiet: async () => undefined,
    refreshPageInfo: async () => undefined,
    getPageTitle: () => "App",
    outcomeSuffix: () => "",
    clearSnapshotCaches: vi.fn(),
  };
}

describe("spaRouteNav — best-effort same-origin SPA navigation", () => {
  it("BrowserRouter: history.pushState + PopStateEvent 更新路由并检测到 DOM 变更", async () => {
    const { dom, page } = makeSpaPage("https://app.example.com/home", (win) => {
      win.addEventListener("popstate", () => {
        win.document.querySelector("main")!.textContent = `Route: ${win.location.pathname}`;
      });
    });
    const host = makeHost();
    const res = await runSpaSoftNavigation(host, page, "https://app.example.com/settings?tab=security");
    expect(res.isError).toBeUndefined();
    expect(dom.window.location.href).toBe("https://app.example.com/settings?tab=security");
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toContain('"routeMode":"spa"');
    expect(text).toContain('"channel":"history"');
    expect(text).toContain('"domMutated":true');
    expect(host.clearSnapshotCaches).toHaveBeenCalledTimes(1);
  });

  it("HashRouter: 同路径仅 hash 变更触发 hashchange 且更新 DOM", async () => {
    const { dom, page } = makeSpaPage("https://app.example.com/#/home", (win) => {
      win.addEventListener("hashchange", () => {
        win.document.querySelector("main")!.textContent = `Hash: ${win.location.hash}`;
      });
    });
    const res = await runSpaSoftNavigation(makeHost(), page, "https://app.example.com/#/orders/42");
    expect(res.isError).toBeUndefined();
    expect(dom.window.location.hash).toBe("#/orders/42");
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toContain('"channel":"hash"');
    expect(text).toContain('"domMutated":true');
  });

  it("拒绝跨源 SPA 软导航（SPA_CROSS_ORIGIN_FORBIDDEN）", async () => {
    const { page } = makeSpaPage("https://app.example.com/home");
    const res = await runSpaSoftNavigation(makeHost(), page, "https://evil.example.org/phish");
    expect(res.isError).toBe(true);
    const payload = JSON.parse(res.content[0]?.type === "text" ? res.content[0].text : "{}");
    expect(payload.errorCode).toBe("SPA_CROSS_ORIGIN_FORBIDDEN");
  });

  it("页面未监听 popstate 时如实报告 domMutated=false 与降级警告（不伪装真导航）", async () => {
    const { page } = makeSpaPage("https://app.example.com/home");
    const res = await runSpaSoftNavigation(makeHost(), page, "https://app.example.com/unhandled");
    expect(res.isError).toBeUndefined();
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toContain('"domMutated":false');
    expect(text).toContain("warning");
  });
});
