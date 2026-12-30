/**
 * Step 2.3 端到端并发对抗单测套件（覆盖 Plan v16 §6 Step 2.3 全部 12 项并发与两段延续不变式）：
 * 1. 生产管线不提前展平 deferred（mock_route(waitForHit) 与 handle_dialog 在 Phase 2 时已释放锁与写屏障）
 * 2. A 页 click 在途 + show_page(B) 排他等待 A 终态
 * 3. click→alert + 已排队 close_page + handle_dialog（含释锁后关页不崩溃）
 * 4. 双页同时 dialog：B 弹窗不误关 A、内联 dialogAction 同步摘除不留幽灵、省略 pageId 报 DIALOG_AMBIGUOUS、指定 pageId 精准解
 * 5. popup dialog 等待 opener owningBarrierId 真实 settle
 * 6. mock_route(waitForHit: true) 并发 click/navigate、中途 AbortSignal、两段间隙 disable 且零 waiter 残留
 * 7. 排队期 ruleId 写操作走 runSessionExclusive 防 TOCTOU
 * 8. aborted A 页屏障不阻断并发 B 页，仅阻断同页 A 与会话级写
 * 9. 省略 pageId 与并发 select_page 读最新 selectedPageId
 * 10. 含 scope:"session" 项的 batch 走 runSessionExclusive
 * 11. 两页同 URL 并发执行互不串台
 * 12. 同步 popup 归属（无 await popup.opener()）+ $host 换宿主排他
 */

import { describe, expect, it, vi } from "vitest";
import type { Dialog, Page, Route } from "playwright-core";

import type { SettingsStore } from "../config/settings";
import { BrowserService } from "./BrowserService";
import { SessionGate } from "./sessionGate";
import type { SessionBucket } from "./sessionBucket";
import { toolSpec } from "./toolSpec";

vi.mock("electron", () => ({
  app: { getPath: () => "/tmp" },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));

function makeSettings(): SettingsStore {
  const value = {
    browserUse: {
      enabled: true,
      mode: "managed",
      agentTabs: true,
      navWhitelist: ["a.example", "b.example", "same.example"],
      devtoolsReadPolicy: "allow",
      devtoolsWhitelist: ["a.example", "b.example", "same.example"],
    },
    fsGuard: [],
  };
  return {
    get: () => value,
    onChange: () => () => undefined,
  } as unknown as SettingsStore;
}

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  const first = res.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

class FakeDialog {
  accepted = false;
  dismissed = false;
  promptVal: string | undefined;
  constructor(
    private readonly kind: string,
    private readonly ownerPage: FakeManagedPage,
    private readonly onResolved?: () => void,
  ) {}
  type(): string { return this.kind; }
  message(): string { return ""; }
  page(): Page { return this.ownerPage as unknown as Page; }
  async accept(promptText?: string): Promise<void> {
    this.accepted = true;
    this.promptVal = promptText;
    this.onResolved?.();
  }
  async dismiss(): Promise<void> {
    this.dismissed = true;
    this.onResolved?.();
  }
}

class FakeManagedPage {
  urlText: string;
  titleText: string;
  closed = false;
  gotoCalls: string[] = [];
  bringToFrontCalls = 0;
  readonly handlers = new Map<string, Set<(...args: unknown[]) => void>>();
  routeHandler?: (route: Route) => Promise<void>;
  clickImpl?: (selector: string) => Promise<void>;
  gotoImpl?: (url: string) => Promise<void>;
  readonly frameObj: { url: () => string };

  constructor(url = "https://a.example/", title = "Page") {
    this.urlText = url;
    this.titleText = title;
    this.frameObj = { url: () => this.urlText };
  }
  url(): string { return this.urlText; }
  async title(): Promise<string> { return this.titleText; }
  isClosed(): boolean { return this.closed; }
  mainFrame() { return this.frameObj; }
  frames() { return [this.frameObj]; }
  async setViewportSize(): Promise<void> { /* noop */ }
  async bringToFront(): Promise<void> { this.bringToFrontCalls++; }
  async evaluate(): Promise<unknown> { return undefined; }
  async waitForLoadState(): Promise<void> { /* noop */ }
  async goto(u: string): Promise<null> {
    this.gotoCalls.push(u);
    if (this.gotoImpl) {
      await this.gotoImpl(u);
    }
    this.urlText = u;
    return null;
  }
  async click(selector: string): Promise<void> {
    if (this.clickImpl) await this.clickImpl(selector);
  }
  locator(selector: string) {
    return {
      first: () => ({
        click: async () => this.click(selector),
      }),
    };
  }
  async route(_target: unknown, handler: (route: Route) => Promise<void>): Promise<void> {
    this.routeHandler = handler;
  }
  async unroute(): Promise<void> {
    this.routeHandler = undefined;
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }
  on(event: string, fn: (...args: unknown[]) => void): this {
    let set = this.handlers.get(event);
    if (!set) this.handlers.set(event, (set = new Set()));
    set.add(fn);
    return this;
  }
  off(event: string, fn: (...args: unknown[]) => void): this {
    this.handlers.get(event)?.delete(fn);
    return this;
  }
  emit(event: string, ...args: unknown[]): void {
    for (const fn of [...(this.handlers.get(event) ?? [])]) fn(...args);
  }
  async dispatchMockRequest(url: string, method = "GET"): Promise<void> {
    if (!this.routeHandler) throw new Error("no route handler installed");
    const route = {
      request: () => ({
        url: () => url,
        method: () => method,
        headers: () => ({}),
        postData: () => null,
        resourceType: () => "fetch",
      }),
      fulfill: vi.fn(async () => undefined),
      fallback: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
    } as unknown as Route;
    await this.routeHandler(route);
  }
}

function makeHarness(initialPages: FakeManagedPage[]) {
  const pages = [...initialPages];
  const ctx = {
    pages: () => pages.filter((p) => !p.closed),
    newPage: async () => {
      const p = new FakeManagedPage("about:blank", "New");
      pages.push(p);
      return p;
    },
    newCDPSession: async () => ({
      send: vi.fn(async (method: string) => {
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      }),
      on: vi.fn(),
      off: vi.fn(),
      detach: vi.fn(async () => undefined),
    }),
  };
  const svc = new BrowserService(makeSettings());
  svc.bindSessionResolver((() => ({ engine: "kimi", permissionMode: "yolo" })) as never);
  (svc as unknown as { status: string }).status = "running";
  (svc as unknown as { pwBrowser: unknown }).pwBrowser = {
    isConnected: () => true,
    contexts: () => [ctx],
  };
  (svc as unknown as { host: unknown }).host = {
    mode: "managed",
    running: true,
    setExitHook: () => undefined,
    ensure: async () => 9222,
    stop: () => undefined,
  };
  const gate = (svc as unknown as { sessionGate: SessionGate }).sessionGate;
  const bucketOf = (sid: string) =>
    (svc as unknown as { pages: Map<string, SessionBucket> }).pages.get(sid);
  return { svc, pages, gate, bucketOf };
}

async function listIds(svc: BrowserService, sid: string): Promise<Array<{ pageId: string; url: string; title: string }>> {
  const res = await svc.execute(sid, "list_pages", {});
  return JSON.parse(textOf(res));
}

describe("Step 2.3: TaskRunner 并发规划、*Outcome 两段延续、多页弹窗与同步 popup 归属", () => {
  it("两页同 URL 并发导航并行执行，互不串台且各自导航到目标", async () => {
    const pA = new FakeManagedPage("https://same.example/", "A");
    const pB = new FakeManagedPage("https://same.example/", "B");
    const { svc } = makeHarness([pA, pB]);
    const [rA, rB] = await listIds(svc, "s1");

    const order: string[] = [];
    let releaseA!: () => void;
    let releaseB!: () => void;
    pA.gotoImpl = async () => {
      order.push("start:A");
      await new Promise<void>((r) => { releaseA = r; });
      order.push("end:A");
    };
    pB.gotoImpl = async () => {
      order.push("start:B");
      await new Promise<void>((r) => { releaseB = r; });
      order.push("end:B");
    };

    const taskA = svc.execute("s1", "navigate_page", { pageId: rA!.pageId, url: "https://same.example/a" });
    const taskB = svc.execute("s1", "navigate_page", { pageId: rB!.pageId, url: "https://same.example/b" });

    // 两页必须真正并行进入 goto（绝不互相阻塞）
    await vi.waitFor(() => {
      expect(order).toContain("start:A");
      expect(order).toContain("start:B");
    });

    releaseB();
    releaseA();
    const [resA, resB] = await Promise.all([taskA, taskB]);
    expect(resA.isError).toBeUndefined();
    expect(resB.isError).toBeUndefined();
    expect(pA.url()).toBe("https://same.example/a");
    expect(pB.url()).toBe("https://same.example/b");
  });

  it("A 页动作在途 + show_page(B) 排他等待 A 终态后再切页", async () => {
    const pA = new FakeManagedPage("https://a.example/", "A");
    const pB = new FakeManagedPage("https://b.example/", "B");
    const { svc } = makeHarness([pA, pB]);
    const [rA, rB] = await listIds(svc, "s1");

    const order: string[] = [];
    let releaseA!: () => void;
    pA.gotoImpl = async () => {
      order.push("navA:start");
      await new Promise<void>((r) => { releaseA = r; });
      order.push("navA:end");
    };

    const navA = svc.execute("s1", "navigate_page", { pageId: rA!.pageId, url: "https://a.example/next" });
    await vi.waitFor(() => expect(order).toEqual(["navA:start"]));

    const showB = svc.execute("s1", "show_page", { pageId: rB!.pageId });
    await Promise.resolve();
    await Promise.resolve();
    // show_page 属 session-exclusive，在 A 终态前绝不 bringToFront
    expect(pB.bringToFrontCalls).toBe(0);

    releaseA();
    await navA;
    const resShow = await showB;
    expect(resShow.isError).toBeUndefined();
    expect(pB.bringToFrontCalls).toBe(1);
    expect(order).toEqual(["navA:start", "navA:end"]);
  });

  it("生产管线不提前展平 deferred：mock_route(waitForHit: true) 释锁后并发 navigate 命中唤醒，且支持中途 Abort 无 waiter 残留", async () => {
    const pA = new FakeManagedPage("https://a.example/", "A");
    const { svc, gate, bucketOf } = makeHarness([pA]);
    const [rA] = await listIds(svc, "s1");
    await svc.execute("s1", "select_page", { pageId: rA!.pageId });

    // 1. waitForHit=true 进入 Phase 2 后必须已经释放会话锁和写屏障，并发 navigate 可立即执行并触发路由命中
    const waitCall = svc.execute("s1", "mock_route", {
      pageId: rA!.pageId,
      ruleId: "wait-hit-1",
      urlPattern: "/api/ping",
      body: "pong",
      waitForHit: true,
      timeoutMs: 5_000,
    });
    await vi.waitFor(() => expect(pA.routeHandler).toBeDefined());
    // Phase 1 已结束、Phase 2 正在锁外等待：锁表和页面写屏障必须已清空
    await vi.waitFor(() => expect(gate.hasSessionLock("s1")).toBe(false));
    expect(gate.isPageBlocked(pA as unknown as Page)).toBe(false);

    // 并发触发同页导航不死锁，且 dispatch 命中唤醒 waitCall
    const navConcurrent = svc.execute("s1", "navigate_page", {
      pageId: rA!.pageId,
      url: "https://a.example/ping",
    });
    const navRes = await navConcurrent;
    expect(navRes.isError).toBeUndefined();
    await pA.dispatchMockRequest("https://a.example/api/ping", "GET");

    const waitRes = await waitCall;
    expect(waitRes.isError).toBeUndefined();
    expect(JSON.parse(textOf(waitRes))).toMatchObject({
      ruleId: "wait-hit-1",
      matched: true,
      hitCount: 1,
      timedOut: false,
    });
    const entry1 = bucketOf("s1")?.findMockEntry("wait-hit-1")?.entry;
    expect(entry1?.hitWaiters?.size ?? 0).toBe(0);

    // 2. 中途 AbortSignal 立即退出，不污染 assertWriteAllowed 且零 waiter 残留
    const abortCtl = new AbortController();
    const abortedWait = svc.execute(
      "s1",
      "mock_route",
      {
        pageId: rA!.pageId,
        ruleId: "wait-abort-2",
        urlPattern: "/api/never",
        body: "x",
        waitForHit: true,
        timeoutMs: 10_000,
      },
      abortCtl.signal,
    );
    const entry2 = await vi.waitFor(() => {
      const found = bucketOf("s1")?.findMockEntry("wait-abort-2")?.entry;
      expect(found?.hitWaiters?.size).toBe(1);
      return found!;
    });
    await vi.waitFor(() => expect(gate.hasSessionLock("s1")).toBe(false));
    abortCtl.abort();

    const abortedRes = await abortedWait;
    expect(JSON.parse(textOf(abortedRes))).toMatchObject({
      ruleId: "wait-abort-2",
      matched: false,
      cancelledReason: "aborted",
    });
    expect(entry2.hitWaiters?.size ?? 0).toBe(0);
    // 绝不污染后续写动作（Phase 1 写屏障已 settle）
    expect(() => gate.assertWriteAllowed("s1", "click", {}, rA!.pageId)).not.toThrow();
  });

  it("双页同时 dialog：B 页弹窗不误关 A 页、省略 pageId 报 DIALOG_AMBIGUOUS、指定 pageId 精准解除", async () => {
    const pA = new FakeManagedPage("https://a.example/", "A");
    const pB = new FakeManagedPage("https://b.example/", "B");
    const { svc } = makeHarness([pA, pB]);
    const [rA, rB] = await listIds(svc, "s1");

    // 先触发两页挂起监听
    await svc.execute("s1", "select_page", { pageId: rA!.pageId });
    await svc.execute("s1", "snapshot", { pageId: rB!.pageId });

    const dlgA = new FakeDialog("alert", pA);
    const dlgB = new FakeDialog("confirm", pB);
    pA.emit("dialog", dlgA as unknown as Dialog);
    pB.emit("dialog", dlgB as unknown as Dialog);

    // B 页弹窗绝不能误关 A 页弹窗
    expect(dlgA.dismissed).toBe(false);
    expect(dlgB.dismissed).toBe(false);

    // 省略 pageId → 返回结构化 DIALOG_AMBIGUOUS 且列出两候选 pageId
    const amb = await svc.execute("s1", "handle_dialog", { action: "accept" });
    expect(amb.isError).toBe(true);
    const ambJson = JSON.parse(textOf(amb)) as { errorCode: string; candidates: Array<{ pageId: string }> };
    expect(ambJson.errorCode).toBe("DIALOG_AMBIGUOUS");
    expect(ambJson.candidates.map((c) => c.pageId).sort()).toEqual([rA!.pageId, rB!.pageId].sort());
    expect(dlgA.accepted).toBe(false);
    expect(dlgB.accepted).toBe(false);

    // 指定 pageId=B → 仅解除 B，A 保持 pending
    const resB = await svc.execute("s1", "handle_dialog", { pageId: rB!.pageId, action: "dismiss" });
    expect(resB.isError).toBeUndefined();
    expect(dlgB.dismissed).toBe(true);
    expect(dlgA.accepted).toBe(false);

    // 仅剩 A 一个弹窗时，省略 pageId 也能精准定位 A
    const resA = await svc.execute("s1", "handle_dialog", { action: "accept" });
    expect(resA.isError).toBeUndefined();
    expect(dlgA.accepted).toBe(true);
  });

  it("click→alert + 已排队 close_page + handle_dialog 救援通道不死锁，且释锁后关页 Phase 2 不崩溃", async () => {
    const pA = new FakeManagedPage("https://a.example/", "A");
    const pB = new FakeManagedPage("https://b.example/", "B");
    const { svc } = makeHarness([pA, pB]);
    const [rA] = await listIds(svc, "s1");
    // 先认领 pA，使本会话拥有两页（满足 close_page 非最后一页约束）
    await svc.execute("s1", "select_page", { pageId: rA!.pageId });
    const createdRes = await svc.execute("s1", "new_page", { url: "https://a.example/owned" });
    expect(createdRes.isError).toBeUndefined();
    const listed = await listIds(svc, "s1");
    const ownedInfo = listed.find((p) => p.url === "https://a.example/owned")!;
    const ownedPage = (svc as unknown as { pages: Map<string, SessionBucket> }).pages.get("s1")!.activePage() as unknown as FakeManagedPage;

    let unblockClick!: () => void;
    let notifyDialogFired!: () => void;
    const dialogFired = new Promise<void>((r) => { notifyDialogFired = r; });
    ownedPage.clickImpl = async () => {
      const dlg = new FakeDialog("alert", ownedPage, () => unblockClick());
      ownedPage.emit("dialog", dlg as unknown as Dialog);
      notifyDialogFired();
      await new Promise<void>((r) => { unblockClick = r; });
    };

    const clickCall = svc.execute("s1", "click", { pageId: ownedInfo.pageId, selector: "#trigger" });
    // 同步捕获 dialog 触发时机（早于 ActionScope 15ms dialogHeld 脱身窗），保证 close_page 真正排在 click 之后
    await dialogFired;
    expect(
      (svc as unknown as { pages: Map<string, SessionBucket> }).pages
        .get("s1")
        ?.pendingDialogForPage(ownedPage as unknown as Page),
    ).toBeDefined();

    // 排队一个 close_page（session-exclusive），同时发 handle_dialog（dialog-rescue 必须绕过 close_page）
    const closeCall = svc.execute("s1", "close_page", { pageId: ownedInfo.pageId });
    const handleCall = svc.execute("s1", "handle_dialog", { pageId: ownedInfo.pageId, action: "accept" });

    const [clickRes, handleRes, closeRes] = await Promise.all([clickCall, handleCall, closeCall]);
    expect(clickRes.isError).toBeUndefined();
    expect(handleRes.isError).toBeUndefined();
    expect(closeRes.isError).toBeUndefined();
    expect(ownedPage.closed).toBe(true);
  });

  it("aborted A 页未 settle 写屏障仅阻断 A 页与会话级写，绝不阻断并发 B 页", async () => {
    const pA = new FakeManagedPage("https://a.example/", "A");
    const pB = new FakeManagedPage("https://b.example/", "B");
    const { svc, gate } = makeHarness([pA, pB]);
    const [rA, rB] = await listIds(svc, "s1");

    const barrierA = gate.beginBarrier("s1", pA as unknown as Page, rA!.pageId);
    barrierA.markDispatched();
    barrierA.abort();

    // A 页写入被阻断
    const blockedA = await svc.execute("s1", "navigate_page", { pageId: rA!.pageId, url: "https://a.example/x" });
    expect(blockedA.isError).toBe(true);
    expect(textOf(blockedA)).toContain("仍在收口");

    // 并发 B 页（显式 pageId）放行成功
    const okB = await svc.execute("s1", "navigate_page", { pageId: rB!.pageId, url: "https://b.example/ok" });
    expect(okB.isError).toBeUndefined();
    expect(pB.url()).toBe("https://b.example/ok");

    // 会话级写（如 select_page）仍 fail-closed 阻断
    const blockedSession = await svc.execute("s1", "select_page", { pageId: rB!.pageId });
    expect(blockedSession.isError).toBe(true);
    expect(textOf(blockedSession)).toContain("仍在收口");

    barrierA.settle();
  });

  it("统一并发规划器：show_page、含 ruleId mock 控制、含 session 项 batch 均归 session-exclusive", () => {
    expect(toolSpec("show_page")!.concurrencyPlan({ pageId: "p1" })).toBe("session-exclusive");
    expect(toolSpec("set_mock_enabled")!.concurrencyPlan({ ruleId: "r1", pageId: "p1" })).toBe("session-exclusive");
    expect(toolSpec("clear_mocks")!.concurrencyPlan({ ruleId: "r1", pageId: "p1" })).toBe("session-exclusive");
    expect(toolSpec("clear_mocks")!.concurrencyPlan({ pageId: "p1" })).toBe("page-scoped");
    expect(toolSpec("clear_mocks")!.concurrencyPlan({})).toBe("session-exclusive");
    expect(
      toolSpec("mock_route")!.concurrencyPlan({
        pageId: "p1",
        batch: [{ urlPattern: "/a" }, { urlPattern: "/b", scope: "session" }],
      }),
    ).toBe("session-exclusive");
    expect(
      toolSpec("mock_route")!.concurrencyPlan({
        pageId: "p1",
        batch: [{ urlPattern: "/a" }],
      }),
    ).toBe("page-scoped");
    expect(toolSpec("handle_dialog")!.concurrencyPlan({ action: "accept" })).toBe("dialog-rescue");
  });

  it("popup 同步挂入 opener 写屏障（无 await popup.opener()），popup 上 dialog 继承 owningBarrierId 并在 handle_dialog Phase 2 等屏障收敛", async () => {
    const pA = new FakeManagedPage("https://a.example/", "A");
    const popup = new FakeManagedPage("https://a.example/popup", "Popup");
    const { svc, gate, bucketOf } = makeHarness([pA]);
    const [rA] = await listIds(svc, "s1");
    await svc.execute("s1", "select_page", { pageId: rA!.pageId });

    let releaseAction!: () => void;
    let barrierSettledAtResume = false;
    pA.clickImpl = async () => {
      // 动作内同步触发 popup，再在 popup 上弹出 dialog
      pA.emit("popup", popup as unknown as Page);
      const dlg = new FakeDialog("alert", popup, () => {
        setTimeout(() => {
          barrierSettledAtResume = true;
          releaseAction();
        }, 30);
      });
      popup.emit("dialog", dlg as unknown as Dialog);
      await new Promise<void>((r) => { releaseAction = r; });
    };

    const clickCall = svc.execute("s1", "click", { pageId: rA!.pageId, selector: "#open-popup" });
    const regEntry = await vi.waitFor(() => {
      const entry = bucketOf("s1")?.pendingDialogForPage(popup as unknown as Page);
      expect(entry).toBeDefined();
      return entry!;
    });
    // popup 必须已同步挂进 opener 的写屏障且 dialog 记录了 owningBarrierId
    expect(regEntry.owningBarrierId).toBeTruthy();
    expect(gate.isPageBlocked(popup as unknown as Page)).toBe(true);

    const handleRes = await svc.execute("s1", "handle_dialog", { action: "accept" });
    expect(handleRes.isError).toBeUndefined();
    expect(barrierSettledAtResume).toBe(true);
    await clickCall;
    expect(gate.isPageBlocked(popup as unknown as Page)).toBe(false);
  });

  it("内联 dialogAction 同步摘除 pendingDialogRegistry 不留幽灵；A 页挂起弹窗仍可省略 pageId 精准解除", async () => {
    const pA = new FakeManagedPage("https://a.example/", "A");
    const pB = new FakeManagedPage("https://b.example/", "B");
    const { svc, bucketOf } = makeHarness([pA, pB]);
    const [rA, rB] = await listIds(svc, "s1");

    await svc.execute("s1", "select_page", { pageId: rA!.pageId });
    await svc.execute("s1", "snapshot", { pageId: rB!.pageId });

    // A 页存在待处理 alert
    const dlgA = new FakeDialog("alert", pA);
    pA.emit("dialog", dlgA as unknown as Dialog);

    // B 页导航带内联 dialogAction="dismiss"，同步消费 B 的弹窗，绝不在 pendingDialogRegistry 留幽灵
    let dlgB!: FakeDialog;
    pB.gotoImpl = async () => {
      dlgB = new FakeDialog("beforeunload", pB);
      pB.emit("dialog", dlgB as unknown as Dialog);
    };
    const navB = await svc.execute("s1", "navigate_page", {
      pageId: rB!.pageId,
      url: "https://b.example/after-inline-dialog",
      dialogAction: "dismiss",
    });
    expect(navB.isError).toBeUndefined();
    expect(dlgB.dismissed).toBe(true);
    expect(bucketOf("s1")?.pendingDialogForPage(pB as unknown as Page)).toBeUndefined();
    expect(bucketOf("s1")?.livePendingDialogs().length).toBe(1);

    // 省略 pageId 调用 handle_dialog 不应误报 DIALOG_AMBIGUOUS，直接解除 A 页弹窗
    const resA = await svc.execute("s1", "handle_dialog", { action: "accept" });
    expect(resA.isError).toBeUndefined();
    expect(dlgA.accepted).toBe(true);
  });

  it("省略 pageId 并发 select_page：在 sessionReadLock 排空写者后读取最新 selectedPageId", async () => {
    const pA = new FakeManagedPage("https://a.example/", "A");
    const pB = new FakeManagedPage("https://b.example/", "B");
    const { svc } = makeHarness([pA, pB]);
    const [rA, rB] = await listIds(svc, "s1");
    await svc.execute("s1", "select_page", { pageId: rA!.pageId });

    // 阻塞 A 页导航以让随后的 select_page(B) 进入 pendingWriters，再发省略 pageId 的 navigate_page
    let releaseA!: () => void;
    pA.gotoImpl = async () => {
      await new Promise<void>((r) => { releaseA = r; });
    };
    const navA = svc.execute("s1", "navigate_page", { pageId: rA!.pageId, url: "https://a.example/busy" });
    await vi.waitFor(() => expect(releaseA).toBeDefined());

    const selB = svc.execute("s1", "select_page", { pageId: rB!.pageId });
    const navDefault = svc.execute("s1", "navigate_page", { url: "https://b.example/after-select" });

    releaseA();
    const [resA, resSel, resDefault] = await Promise.all([navA, selB, navDefault]);
    expect(resA.isError).toBeUndefined();
    expect(resSel.isError).toBeUndefined();
    expect(resDefault.isError).toBeUndefined();
    // 省略 pageId 的导航必须落到 select_page 后的最新活动页 pB，而不是旧页 pA
    expect(pB.url()).toBe("https://b.example/after-select");
    expect(pA.url()).toBe("https://a.example/busy");
  });

  it("mock_route(waitForHit: true) 在 Phase 2 等待期间被 set_mock_enabled(false) 停用，立即以 disabled 退出且零 waiter 残留", async () => {
    const pA = new FakeManagedPage("https://a.example/", "A");
    const { svc, gate, bucketOf } = makeHarness([pA]);
    const [rA] = await listIds(svc, "s1");
    await svc.execute("s1", "select_page", { pageId: rA!.pageId });

    const waitCall = svc.execute("s1", "mock_route", {
      pageId: rA!.pageId,
      ruleId: "wait-disable-1",
      urlPattern: "/api/slow",
      body: "ok",
      waitForHit: true,
      timeoutMs: 10_000,
    });
    const entry = await vi.waitFor(() => {
      const found = bucketOf("s1")?.findMockEntry("wait-disable-1")?.entry;
      expect(found?.hitWaiters?.size).toBe(1);
      return found!;
    });
    await vi.waitFor(() => expect(gate.hasSessionLock("s1")).toBe(false));

    // set_mock_enabled(ruleId) 走 session-exclusive 停用规则，唤醒 Phase 2 waiter
    const disableRes = await svc.execute("s1", "set_mock_enabled", {
      ruleId: "wait-disable-1",
      enabled: false,
    });
    expect(disableRes.isError).toBeUndefined();

    const waitRes = await waitCall;
    expect(JSON.parse(textOf(waitRes))).toMatchObject({
      ruleId: "wait-disable-1",
      matched: false,
      cancelledReason: "disabled",
    });
    expect(entry.hitWaiters?.size ?? 0).toBe(0);
  });

  it("排队期 set_mock_enabled(ruleId) 走 session-exclusive 排他等待在途页动作，防 TOCTOU", async () => {
    const pA = new FakeManagedPage("https://a.example/", "A");
    const { svc } = makeHarness([pA]);
    const [rA] = await listIds(svc, "s1");
    await svc.execute("s1", "mock_route", {
      pageId: rA!.pageId,
      ruleId: "r-toctou",
      urlPattern: "/api/toctou",
      body: "v1",
    });

    const events: string[] = [];
    let releaseA!: () => void;
    pA.gotoImpl = async () => {
      events.push("nav:start");
      await new Promise<void>((r) => { releaseA = r; });
      events.push("nav:end");
    };

    const navA = svc.execute("s1", "navigate_page", { pageId: rA!.pageId, url: "https://a.example/toctou" });
    await vi.waitFor(() => expect(events).toEqual(["nav:start"]));

    const toggleP = svc
      .execute("s1", "set_mock_enabled", { ruleId: "r-toctou", enabled: false })
      .then((res) => {
        events.push("toggle:done");
        return res;
      });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["nav:start"]);

    releaseA();
    const [navRes, toggleRes] = await Promise.all([navA, toggleP]);
    expect(navRes.isError).toBeUndefined();
    expect(toggleRes.isError).toBeUndefined();
    expect(events).toEqual(["nav:start", "nav:end", "toggle:done"]);
  });

  it("Wave 2 回归：upload_file(clear:true) 走 session-exclusive；显式非活动 pageId 触发 popup 不抢活动页不丢 pageMocks；handle_dialog 失败回滚 pendingDialogRegistry", async () => {
    expect(toolSpec("upload_file")!.concurrencyPlan({ clear: true, selector: "input[type=file]" })).toBe("session-exclusive");
    expect(toolSpec("upload_file")!.concurrencyPlan({ filePath: "a.txt", selector: "input[type=file]" })).toBe("page-scoped");

    const pA = new FakeManagedPage("https://a.example/", "A");
    const pB = new FakeManagedPage("https://b.example/", "B");
    const popupFromB = new FakeManagedPage("https://b.example/popup", "PopupB");
    const { svc, bucketOf } = makeHarness([pA, pB]);
    const [rA, rB] = await listIds(svc, "s1");

    // 1) A 为活动页并挂页级 Mock；显式对非活动页 B 执行 click 触发 popup
    await svc.execute("s1", "select_page", { pageId: rA!.pageId });
    await svc.execute("s1", "mock_route", { pageId: rA!.pageId, ruleId: "a-keep", urlPattern: "/api/a", body: "ok" });
    pB.clickImpl = async () => {
      pB.emit("popup", popupFromB as unknown as Page);
    };
    const clickB = await svc.execute("s1", "click", { pageId: rB!.pageId, selector: "#open" });
    expect(clickB.isError).toBeUndefined();
    const bucket = bucketOf("s1")!;
    // A 必须仍是活动页且 A 的 pageMocks 完好无损
    expect(bucket.activePage()).toBe(pA as unknown as Page);
    expect(bucket.selectedPageId).toBe(rA!.pageId);
    expect(bucket.sessionFor(pA as unknown as Page)?.pageMocks.map((e) => e.id)).toEqual(["a-keep"]);

    // 2) handle_dialog 首次 accept 抛非 already-handled 错：必须同时恢复 ps.pendingDialog 与 bucket.pendingDialogRegistry，重试可成功
    let failOnce = true;
    const flakyDialog = {
      type: () => "confirm",
      message: () => "sure?",
      accepted: false,
      dismissed: false,
      accept: async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("transient cdp error");
        }
        flakyDialog.accepted = true;
      },
      dismiss: async () => {
        flakyDialog.dismissed = true;
      },
    };
    pA.emit("dialog", flakyDialog as unknown as Dialog);
    const epochBefore = bucket.pendingDialogForPage(pA as unknown as Page)?.dialogEpoch;
    expect(epochBefore).toBeDefined();

    const firstAttempt = await svc.execute("s1", "handle_dialog", { pageId: rA!.pageId, action: "accept" });
    expect(firstAttempt.isError).toBe(true);
    // 失败后必须按原 dialogEpoch 恢复登记，而不是永久丢失弹窗
    expect(bucket.pendingDialogForPage(pA as unknown as Page)?.dialogEpoch).toBe(epochBefore);
    expect(bucket.sessionFor(pA as unknown as Page)?.pendingDialog?.dialog).toBe(flakyDialog);

    const retry = await svc.execute("s1", "handle_dialog", { pageId: rA!.pageId, action: "accept" });
    expect(retry.isError).toBeUndefined();
    expect(flakyDialog.accepted).toBe(true);
    expect(bucket.pendingDialogForPage(pA as unknown as Page)).toBeUndefined();
  });

  it("Wave 2 回归：$host 换宿主经真实 syncHost() 与在途会话动作互斥，且同一 executeHost() 实例晚绑定读到新宿主", async () => {
    const pA = new FakeManagedPage("https://a.example/", "A");
    let currentMode: "managed" | "everyday" = "managed";
    const settings = {
      get: () => ({
        browserUse: {
          enabled: true,
          mode: currentMode,
          agentTabs: true,
          navWhitelist: ["a.example", "b.example", "same.example"],
          devtoolsReadPolicy: "allow",
          devtoolsWhitelist: ["a.example", "b.example", "same.example"],
        },
        fsGuard: [],
      }),
      onChange: () => () => undefined,
    } as unknown as SettingsStore;
    const svc = new BrowserService(settings);
    svc.bindSessionResolver((() => ({ engine: "kimi", permissionMode: "yolo" })) as never);
    const anySvc = svc as unknown as Record<string, unknown>;
    anySvc.host = {
      mode: "managed",
      running: true,
      ensure: async () => 9222,
      stop: () => undefined,
      setExitHook: () => undefined,
    };
    anySvc.ensure = async () => undefined;
    anySvc.status = "running";
    anySvc.pwBrowser = { isConnected: () => true, contexts: () => [{ pages: () => [pA], newPage: async () => new FakeManagedPage() }] };
    anySvc.connectedPort = 9222;
    anySvc.scheduleTeardown = async () => undefined;
    const execHostSnapshot = (svc as unknown as { executeHost(): { host: { mode?: string } } }).executeHost();
    expect(execHostSnapshot.host.mode).toBe("managed");

    const [rA] = await listIds(svc, "s1");
    const order: string[] = [];
    let releaseClick!: () => void;
    pA.clickImpl = async () => {
      order.push("click:start");
      await new Promise<void>((r) => { releaseClick = r; });
      order.push("click:end");
    };

    const clickP = svc.execute("s1", "click", { pageId: rA!.pageId, selector: "#btn" });
    await vi.waitFor(() => expect(order).toEqual(["click:start"]));

    // 真实设置模式切换触发生产路径 BrowserService.syncHost()（走 runHostExclusive）
    currentMode = "everyday";
    let syncDone = false;
    const syncP = (svc as unknown as { syncHost(): Promise<void> }).syncHost().then(() => {
      order.push("syncHost:done");
      syncDone = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(syncDone).toBe(false);
    expect(order).toEqual(["click:start"]);

    releaseClick();
    await Promise.all([clickP, syncP]);
    expect(order).toEqual(["click:start", "click:end", "syncHost:done"]);
    expect(syncDone).toBe(true);
    // 同一个 executeHost 实例经 getter 晚绑定观察到新宿主
    expect(execHostSnapshot.host.mode).toBe("everyday");
    const caps = await svc.execute("s1", "get_capabilities", {});
    expect(caps.isError).toBeUndefined();
    expect(JSON.parse(textOf(caps))).toMatchObject({ hostMode: "everyday" });
  });

  it("Wave 2 回归：跨页 scope:'session' waitForHit 生产管线释锁、由 B 页并发动作唤醒且不改 selectedPageId", async () => {
    const pA = new FakeManagedPage("https://a.example/", "A");
    const pB = new FakeManagedPage("https://b.example/", "B");
    const { svc, gate, bucketOf } = makeHarness([pA, pB]);
    const [rA, rB] = await listIds(svc, "s1");
    await svc.execute("s1", "select_page", { pageId: rB!.pageId });
    await svc.execute("s1", "select_page", { pageId: rA!.pageId });

    // A 页注册 session 级规则并等待命中（已入会话桶的存活页 B 也必须同步安装 runtime）
    const waitP = svc.execute("s1", "mock_route", {
      pageId: rA!.pageId,
      ruleId: "sess-wait-1",
      scope: "session",
      urlPattern: "/api/shared",
      body: '{"ok":true}',
      waitForHit: true,
      timeoutMs: 10_000,
    });
    await vi.waitFor(() => {
      const found = bucketOf("s1")?.findMockEntry("sess-wait-1")?.entry;
      expect(found?.hitWaiters?.size).toBe(1);
    });
    await vi.waitFor(() => expect(gate.hasSessionLock("s1")).toBe(false));
    // B 页在注册时同步安装了 runtime，并发 click B 页触发 B 上请求命中该 session 规则
    expect(pB.routeHandler).toBeDefined();
    pB.clickImpl = async () => {
      const route = {
        request: () => ({
          url: () => "https://b.example/api/shared",
          method: () => "GET",
          headers: () => ({}),
          postData: () => null,
          resourceType: () => "fetch",
        }),
        fulfill: vi.fn(async () => undefined),
        fallback: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
      } as unknown as Route;
      await pB.routeHandler?.(route);
    };
    const clickB = await svc.execute("s1", "click", { pageId: rB!.pageId, selector: "#trigger" });
    expect(clickB.isError).toBeUndefined();

    const waitRes = await waitP;
    expect(waitRes.isError).toBeUndefined();
    expect(JSON.parse(textOf(waitRes))).toMatchObject({
      ruleId: "sess-wait-1",
      scope: "session",
      matched: true,
      timedOut: false,
    });
    // selectedPageId 仍为 A（未漂移到 B）
    expect(bucketOf("s1")?.selectedPageId).toBe(rA!.pageId);
  });

  it("Wave 2 回归：A 页在途 click + show_page(B) 排他等待；click→alert + 排队 resetRef + handle_dialog 释锁后不崩；含 session 项 batch 走排他", async () => {
    const pA = new FakeManagedPage("https://a.example/", "A");
    const pB = new FakeManagedPage("https://b.example/", "B");
    const { svc, gate, bucketOf } = makeHarness([pA, pB]);
    const [rA, rB] = await listIds(svc, "s1");
    await svc.execute("s1", "select_page", { pageId: rA!.pageId });

    // 1) A 页真实 click 在途 + show_page(B) 排他等待
    const order: string[] = [];
    let releaseClick!: () => void;
    pA.clickImpl = async () => {
      order.push("clickA:start");
      await new Promise<void>((r) => { releaseClick = r; });
      order.push("clickA:end");
    };
    const clickA = svc.execute("s1", "click", { pageId: rA!.pageId, selector: "#a" });
    await vi.waitFor(() => expect(order).toEqual(["clickA:start"]));
    const showB = svc.execute("s1", "show_page", { pageId: rB!.pageId }).then((res) => {
      order.push("showB:done");
      return res;
    });
    await vi.waitFor(() => expect(gate.hasPendingSessionWriter("s1")).toBe(true));
    expect(order).toEqual(["clickA:start"]);
    releaseClick();
    const [cRes, sRes] = await Promise.all([clickA, showB]);
    expect(cRes.isError).toBeUndefined();
    expect(sRes.isError).toBeUndefined();
    expect(order).toEqual(["clickA:start", "clickA:end", "showB:done"]);

    // 2) click → alert + 排队 session-exclusive resetRef + handle_dialog 救援释放后页面失效不崩
    let unlockDialogClick!: () => void;
    let notifyDialogFired!: () => void;
    const dialogFired = new Promise<void>((r) => { notifyDialogFired = r; });
    pB.clickImpl = async () => {
      const dlg = new FakeDialog("alert", pB, () => unlockDialogClick());
      pB.emit("dialog", dlg as unknown as Dialog);
      notifyDialogFired();
      await new Promise<void>((r) => { unlockDialogClick = r; });
    };
    const clickAlert = svc.execute("s1", "click", { pageId: rB!.pageId, selector: "#alert" });
    await dialogFired;
    expect(bucketOf("s1")?.pendingDialogForPage(pB as unknown as Page)).toBeDefined();

    let resetRan = false;
    const queuedReset = gate.runSessionExclusive("s1", async () => {
      const b = bucketOf("s1");
      if (b) (svc as unknown as { resetRef: (ref: SessionBucket) => void }).resetRef(b);
      resetRan = true;
    });
    const rescueRes = await svc.execute("s1", "handle_dialog", { pageId: rB!.pageId, action: "accept" });
    await Promise.all([clickAlert, queuedReset]);
    expect(rescueRes.isError).toBeUndefined();
    expect(resetRan).toBe(true);

    // 3) 含 session 项的混合 batch 在另一页动作阻塞时真正排队等待排他写锁
    const [rA2, rB2] = await listIds(svc, "s1");
    expect(
      toolSpec("mock_route")!.concurrencyPlan({
        pageId: rA2!.pageId,
        batch: [
          { ruleId: "b-page", urlPattern: "/api/p", body: "1" },
          { ruleId: "b-sess", scope: "session", urlPattern: "/api/s", body: "2" },
        ],
      }),
    ).toBe("session-exclusive");
    const batchOrder: string[] = [];
    let releaseNavB!: () => void;
    pB.gotoImpl = async () => {
      batchOrder.push("navB:start");
      await new Promise<void>((r) => { releaseNavB = r; });
      batchOrder.push("navB:end");
    };
    const navB = svc.execute("s1", "navigate_page", { pageId: rB2!.pageId, url: "https://b.example/block" });
    await vi.waitFor(() => expect(batchOrder).toEqual(["navB:start"]));
    const batchP = svc
      .execute("s1", "mock_route", {
        pageId: rA2!.pageId,
        batch: [
          { ruleId: "b-page", urlPattern: "/api/p", body: "1" },
          { ruleId: "b-sess", scope: "session", urlPattern: "/api/s", body: "2" },
        ],
      })
      .then((res) => {
        batchOrder.push("batch:done");
        return res;
      });
    await vi.waitFor(() => expect(gate.hasPendingSessionWriter("s1")).toBe(true));
    expect(batchOrder).toEqual(["navB:start"]);
    releaseNavB();
    const [navBRes, batchRes] = await Promise.all([navB, batchP]);
    expect(navBRes.isError).toBeUndefined();
    expect(batchRes.isError).toBeUndefined();
    expect(batchOrder).toEqual(["navB:start", "navB:end", "batch:done"]);
    expect(JSON.parse(textOf(batchRes))).toMatchObject({ batchCount: 2, completed: 2 });
  });

  it("Wave 2 回归：并发双 popup 同步归属（分别验证有/无 opener 写屏障与 clear_mocks({ pageId }) 并发隔离）", async () => {
    const pA = new FakeManagedPage("https://a.example/", "A");
    const pB = new FakeManagedPage("https://b.example/", "B");
    const pop1 = new FakeManagedPage("https://a.example/p1", "Pop1");
    const pop2 = new FakeManagedPage("https://b.example/p2", "Pop2");
    const { svc, gate, bucketOf } = makeHarness([pA, pB]);
    const [rA, rB] = await listIds(svc, "s1");

    // 1) A、B 并行 click 各自触发 popup，验证两页各自精准挂入自身屏障（无跨页污染）
    let relA!: () => void;
    let relB!: () => void;
    pA.clickImpl = async () => {
      pA.emit("popup", pop1 as unknown as Page);
      await new Promise<void>((r) => { relA = r; });
    };
    pB.clickImpl = async () => {
      pB.emit("popup", pop2 as unknown as Page);
      await new Promise<void>((r) => { relB = r; });
    };
    const actA = svc.execute("s1", "click", { pageId: rA!.pageId, selector: "#p1" });
    const actB = svc.execute("s1", "click", { pageId: rB!.pageId, selector: "#p2" });
    await vi.waitFor(() => {
      expect(relA).toBeDefined();
      expect(relB).toBeDefined();
    });
    const bA = gate.barrierIdForPage("s1", pA as unknown as Page);
    const bB = gate.barrierIdForPage("s1", pB as unknown as Page);
    expect(bA).toBeTruthy();
    expect(bB).toBeTruthy();
    expect(bA).not.toBe(bB);
    expect(gate.barrierIdForPage("s1", pop1 as unknown as Page)).toBe(bA);
    expect(gate.barrierIdForPage("s1", pop2 as unknown as Page)).toBe(bB);
    relA();
    relB();
    await Promise.all([actA, actB]);

    // 2) clear_mocks({ pageId: A }) 阻塞在 A 的 unroute 时，B 页 mock_route 必须在 A 释放前并行完成（证明真实并发而非串行）
    await svc.execute("s1", "mock_route", { pageId: rA!.pageId, ruleId: "clr-a", urlPattern: "/api/a", body: "a" });
    let releaseUnrouteA!: () => void;
    let unrouteAEntered!: () => void;
    const unrouteStarted = new Promise<void>((r) => { unrouteAEntered = r; });
    const origUnroute = pA.unroute.bind(pA);
    pA.unroute = async () => {
      unrouteAEntered();
      await new Promise<void>((r) => { releaseUnrouteA = r; });
      await origUnroute();
    };
    const clrAP = svc.execute("s1", "clear_mocks", { pageId: rA!.pageId });
    await unrouteStarted;
    // A 仍卡在 unroute 时启动 B 注册，并要求 B 在释放 A 前先完成
    const regB = await svc.execute("s1", "mock_route", { pageId: rB!.pageId, ruleId: "keep-b", urlPattern: "/api/b", body: "b" });
    expect(regB.isError).toBeUndefined();
    expect(pB.routeHandler).toBeDefined();
    releaseUnrouteA();
    const clrA = await clrAP;
    expect(clrA.isError).toBeUndefined();
    expect(bucketOf("s1")?.findMockEntry("clr-a")).toBeUndefined();
    expect(bucketOf("s1")?.findMockEntry("keep-b")?.entry.scope).toBe("page");
  });
});
