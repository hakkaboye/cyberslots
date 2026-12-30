/** pageRuntime 的异步 freshness：真实 SessionGate/PageLedger + 共享 FakePage。 */

import type { CDPSession, Page } from "playwright-core";

import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
});

import { FakePage } from "./__fixtures__/fakePage";
import { newPageLedger } from "./pageIdentity";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import { createTestSessionBucket } from "./pageSessionTestHelpers";
import {
  dropPageCdp,
  getPageCdp,
  refreshPageInfo,
  refreshPageInfoAsync,
  type PageRuntimeHost,
} from "./pageRuntime";
import type { SessionBucket } from "./sessionBucket";
import { SessionGate } from "./sessionGate";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeRef(page?: Page): SessionBucket {
  const bucket = createTestSessionBucket({ origin: "browser" });
  if (page) bucket.setActivePage(page);
  return bucket;
}

function hostFor(bucket: SessionBucket): PageRuntimeHost {
  return {
    pages: new Map([["s1", bucket]]),
    ledger: newPageLedger("test"),
    sessionGate: new SessionGate(),
    focusSessionId: "s1",
    pushState: vi.fn(),
  };
}

function boundPage(host: PageRuntimeHost, bucket: SessionBucket, tag: string): { page: Page; ps: PageRuntimeSession } {
  const page = new FakePage(tag, { url: `https://${tag}.example/` }) as unknown as Page;
  const rec = host.ledger.bind(page, { origin: "browser", ownsPage: true, owner: "s1" });
  const ps = bucket.setActivePage(page, rec.id)!;
  return { page, ps };
}

describe("pageRuntime CDP freshness", () => {
  it("正常创建后按 Page 复用同一 CDPSession", async () => {
    const bucket = makeRef();
    const host = hostFor(bucket);
    const { page, ps } = boundPage(host, bucket, "a");
    const cdp = { detach: vi.fn(async () => undefined) } as unknown as CDPSession;
    const create = vi.fn(async () => cdp);
    (page as unknown as FakePage).ctx = { newCDPSession: create } as never;

    await expect(getPageCdp(host, ps, page)).resolves.toBe(cdp);
    await expect(getPageCdp(host, ps, page)).resolves.toBe(cdp);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("代次变化后迟到 session 立即 detach 且不覆盖缓存（变异点：删 await 后 current 复核 → ps.cdp 被写入且不 detach）", async () => {
    const bucket = makeRef();
    const host = hostFor(bucket);
    const { page, ps } = boundPage(host, bucket, "a");
    const gate = deferred<CDPSession>();
    const create = vi.fn(() => gate.promise);
    (page as unknown as FakePage).ctx = { newCDPSession: create } as never;
    const pending = getPageCdp(host, ps, page);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));

    host.sessionGate.abort("s1");
    const late = { detach: vi.fn(async () => undefined) } as unknown as CDPSession;
    gate.resolve(late);

    await expect(pending).rejects.toThrow("已丢弃");
    expect(late.detach).toHaveBeenCalledTimes(1);
    expect(ps.cdp).toBeUndefined();
    expect(ps.cdpForPage).toBeUndefined();
  });

  it("title 等待期间换页：旧 URL/标题不回写新页面（变异点：await 前直接写或 await 后不复核 → 两条断言红）", async () => {
    const bucket = makeRef();
    const host = hostFor(bucket);
    const { page: oldPage, ps: oldPs } = boundPage(host, bucket, "old");
    const title = deferred<string>();
    (oldPage as unknown as FakePage).title = () => title.promise;
    oldPs.pageUrl = "keep-url";
    oldPs.pageTitle = "keep-title";

    const pending = refreshPageInfo(host, oldPs, oldPage);
    bucket.deletePageSession(oldPage);
    const { ps: newPs } = boundPage(host, bucket, "new");
    newPs.pageUrl = "keep-url";
    newPs.pageTitle = "keep-title";
    title.resolve("old-title");
    await pending;

    expect(oldPs.pageUrl).toBe("keep-url");
    expect(oldPs.pageTitle).toBe("keep-title");
    expect(newPs.pageUrl).toBe("keep-url");
    expect(newPs.pageTitle).toBe("keep-title");
  });

  it("非活动纳管页（appPages / popup）刷新只缓存标题并触发 pushState，不篡改当前活动页 pageUrl/pageTitle", async () => {
    const bucket = makeRef();
    const notePageTitle = vi.fn(() => true);
    const host: PageRuntimeHost = { ...hostFor(bucket), notePageTitle };
    const { page: activePage, ps: activePs } = boundPage(host, bucket, "active");
    activePs.pageUrl = "https://active.example/";
    activePs.pageTitle = "Active";

    const bgPage = new FakePage("bg", { url: "https://bg.example/", title: "BG Popup" }) as unknown as Page;
    bucket.appPages.add(bgPage);
    const bgRec = host.ledger.bind(bgPage, { origin: "app", ownsPage: false, owner: "s1" });
    const bgPs = bucket.ensurePageSession(bgPage, bgRec.id);

    await refreshPageInfo(host, bgPs, bgPage);

    expect(bucket.activePage()).toBe(activePage);
    expect(activePs.pageUrl).toBe("https://active.example/");
    expect(activePs.pageTitle).toBe("Active");
    expect(notePageTitle).toHaveBeenCalledWith(bgPage, "BG Popup");
    expect(host.pushState).toHaveBeenCalledTimes(1);
  });

  it("并发创建共享同一 newCDPSession，两个调用方都拿到同一会话", async () => {
    const bucket = makeRef();
    const host = hostFor(bucket);
    const { page, ps } = boundPage(host, bucket, "a");
    const gate = deferred<CDPSession>();
    const create = vi.fn(() => gate.promise);
    (page as unknown as FakePage).ctx = { newCDPSession: create } as never;

    const first = getPageCdp(host, ps, page);
    const second = getPageCdp(host, ps, page);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    const cdp = { detach: vi.fn(async () => undefined) } as unknown as CDPSession;
    gate.resolve(cdp);

    await expect(first).resolves.toBe(cdp);
    await expect(second).resolves.toBe(cdp);
    expect(create).toHaveBeenCalledTimes(1);
    expect(ps.cdp).toBe(cdp);
  });

  it("换页时 detach 旧 CDP 再创建新会话", async () => {
    const bucket = makeRef();
    const host = hostFor(bucket);
    const { page: oldPage, ps } = boundPage(host, bucket, "old");
    const oldCdp = { detach: vi.fn(async () => undefined) } as unknown as CDPSession;
    ps.cdp = oldCdp;
    ps.cdpForPage = oldPage;
    const newPage = new FakePage("new", { url: "https://new.example/" }) as unknown as Page;
    const newRec = host.ledger.bind(newPage, { origin: "browser", ownsPage: true, owner: "s1" });
    bucket.pageSessions.delete(oldPage);
    ps.page = newPage;
    ps.pageId = newRec.id;
    bucket.pageSessions.set(newPage, ps);
    bucket.setActivePage(newPage, newRec.id);
    const newCdp = { detach: vi.fn(async () => undefined) } as unknown as CDPSession;
    (newPage as unknown as FakePage).ctx = { newCDPSession: async () => newCdp } as never;

    await expect(getPageCdp(host, ps, newPage)).resolves.toBe(newCdp);
    expect(oldCdp.detach).toHaveBeenCalledTimes(1);
    expect(ps.cdp).toBe(newCdp);
  });

  it("create 前 stale 与 closed page 都在发 newCDPSession 前拒绝", async () => {
    const bucket = makeRef();
    const host = hostFor(bucket);
    const { page, ps } = boundPage(host, bucket, "a");
    const create = vi.fn();
    (page as unknown as FakePage).ctx = { newCDPSession: create } as never;

    bucket.deletePageSession(page);
    await expect(getPageCdp(host, ps, page)).rejects.toThrow("已丢弃");
    bucket.pageSessions.set(page, ps);
    bucket.setActivePage(page, ps.pageId);
    (page as unknown as FakePage).emitClose();
    await expect(getPageCdp(host, ps, page)).rejects.toThrow("已丢弃");
    expect(create).not.toHaveBeenCalled();
  });

  it("title 失败回落空串；refreshPageInfoAsync 同步 URL、异步标题并推一次状态", async () => {
    const bucket = makeRef();
    const host = hostFor(bucket);
    const { page, ps } = boundPage(host, bucket, "a");
    (page as unknown as FakePage).title = () => Promise.reject(new Error("closed"));
    await refreshPageInfo(host, ps, page);
    expect(ps.pageTitle).toBe("");

    const title = deferred<string>();
    (page as unknown as FakePage).title = () => title.promise;
    refreshPageInfoAsync(host, ps, page, "s1");
    expect(ps.pageUrl).toBe(page.url());
    title.resolve("async-title");
    await vi.waitFor(() => expect(ps.pageTitle).toBe("async-title"));
    expect(host.pushState).toHaveBeenCalledTimes(1);
    await dropPageCdp(ps);
  });

  it("detach 悬挂也有 3s 上限并清缓存（变异点：直接 await detach → 用例无法收尾）", async () => {
    vi.useFakeTimers();
    const bucket = makeRef();
    const page = new FakePage("a") as unknown as Page;
    const ps = bucket.setActivePage(page)!;
    ps.cdp = { detach: vi.fn(() => new Promise<void>(() => undefined)) } as unknown as PageRuntimeSession["cdp"];
    ps.cdpForPage = page;
    const pending = dropPageCdp(ps);
    await vi.advanceTimersByTimeAsync(3000);
    await pending;
    expect(ps.cdp).toBeUndefined();
    expect(ps.cdpForPage).toBeUndefined();
  });
});
