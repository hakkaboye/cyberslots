/**
 * networkQuietWait 独立叶子单测（Step 3.1）：
 * 覆盖：仅追踪 document/xhr/fetch、排除 eventsource/websocket/ping/beacon、
 * 500ms 静默窗重置、5s 超时降级 partial=true 与 URL 脱敏、abort 与关页回收。
 */

import { EventEmitter } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright-core";

import {
  beginNetworkQuietTracker,
  formatNetworkQuietNotice,
  NETWORK_QUIET_DEFAULT_TIMEOUT_MS,
  NETWORK_QUIET_IDLE_MS,
} from "./networkQuietWait";

function makeReq(resourceType: string, url: string, method = "GET") {
  return {
    resourceType: () => resourceType,
    url: () => url,
    method: () => method,
  };
}

function makeFakePage() {
  const ev = new EventEmitter();
  let closed = false;
  const page = {
    isClosed: () => closed,
    on: (name: string, fn: (...a: unknown[]) => void) => ev.on(name, fn),
    off: (name: string, fn: (...a: unknown[]) => void) => ev.off(name, fn),
  } as unknown as Page;
  return {
    page,
    ev,
    close: () => {
      closed = true;
      ev.emit("close");
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("networkQuietWait", () => {
  it("忽略 eventsource/websocket/ping/beacon 与静态资源，仅追踪 document/xhr/fetch 并等待 500ms 静默窗", async () => {
    vi.useFakeTimers();
    const { page, ev } = makeFakePage();
    const tracker = beginNetworkQuietTracker(page);

    // 导航发起期间各类请求涌入
    ev.emit("request", makeReq("eventsource", "https://example.com/sse"));
    ev.emit("request", makeReq("websocket", "wss://example.com/ws"));
    ev.emit("request", makeReq("ping", "https://example.com/ping"));
    ev.emit("request", makeReq("beacon", "https://example.com/beacon"));
    ev.emit("request", makeReq("image", "https://example.com/logo.png"));
    const apiReq = makeReq("fetch", "https://example.com/api/list");
    ev.emit("request", apiReq);

    const pending = tracker.waitQuiet();
    await vi.advanceTimersByTimeAsync(1_000);
    // apiReq 仍在途，未静默；结束 apiReq 后需再等满 500ms
    ev.emit("requestfinished", apiReq);
    let resolved = false;
    void pending.then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(NETWORK_QUIET_IDLE_MS - 50);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(60);
    const res = await pending;
    expect(res).toMatchObject({
      quiet: true,
      partial: false,
      stage: "settled",
      trackedCount: 1,
      inFlightCount: 0,
      inFlightRequests: [],
    });
    expect(formatNetworkQuietNotice(res)).toBe("");
    expect(ev.listenerCount("request")).toBe(0);
    expect(ev.listenerCount("close")).toBe(0);
  });

  it("5s 超时降级为 partial=true 并携带脱敏 inFlightRequests，不抛错且零定时器残留", async () => {
    vi.useFakeTimers();
    const { page, ev } = makeFakePage();
    const tracker = beginNetworkQuietTracker(page);
    ev.emit("request", makeReq("xhr", "https://example.com/slow?api_key=TOPSECRET", "POST"));

    const pending = tracker.waitQuiet();
    await vi.advanceTimersByTimeAsync(NETWORK_QUIET_DEFAULT_TIMEOUT_MS + 10);
    const res = await pending;
    expect(res.quiet).toBe(false);
    expect(res.partial).toBe(true);
    expect(res.stage).toBe("network-quiet");
    expect(res.inFlightCount).toBe(1);
    expect(res.inFlightRequests[0]?.method).toBe("POST");
    expect(res.inFlightRequests[0]?.url).not.toContain("TOPSECRET");
    const notice = formatNetworkQuietNotice(res);
    expect(notice).toContain('"partial":true');
    expect(notice).not.toContain("TOPSECRET");
    expect(vi.getTimerCount()).toBe(0);
    expect(ev.listenerCount("request")).toBe(0);
  });

  it("支持 abort 与 page close 快速收口并清理所有监听", async () => {
    vi.useFakeTimers();
    const { page, ev } = makeFakePage();
    const ctl = new AbortController();
    const tracker = beginNetworkQuietTracker(page);
    ev.emit("request", makeReq("document", "https://example.com/doc"));
    const pending = tracker.waitQuiet({ signal: ctl.signal });
    ctl.abort();
    const res = await pending;
    expect(res.stage).toBe("aborted");
    expect(res.partial).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(ev.listenerCount("request")).toBe(0);

    const p2 = makeFakePage();
    const t2 = beginNetworkQuietTracker(p2.page);
    p2.ev.emit("request", makeReq("fetch", "https://example.com/hang"));
    const pending2 = t2.waitQuiet();
    p2.close();
    const res2 = await pending2;
    expect(res2.stage).toBe("page-closed");
    expect(res2.partial).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
