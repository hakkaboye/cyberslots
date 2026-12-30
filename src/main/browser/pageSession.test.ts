/**
 * Step 2.1 状态分层、同步 MockRegistry 预算、逐页 MockLedger 公式、pageReplay Staged CAS 与 list_pages 修复单测。
 *
 * 变异锚点（契约 203）：
 * - 去掉 `MockRegistry.reserve` 同步 pending 占位 → 并发第 51 条 / 并发超 8 MiB / 两页同 ruleId 全部变红；
 * - `resolveEffectiveUnmatchedPolicy` 若让 `P.pageMocks.length > 0` 抢占 `SB.sessionUnmatchedPolicyExplicit` → 契约 767 降级旁路用例变红；
 * - `clearMockRoutes({ targetPage })` 若递增 `sessionMockResetEpoch` → Q 页并发安装回滚用例变红；
 * - `replayPageRuntimeOnRebuild` 若吞掉失败或不在同源重绑 `entry.page` → partial/rebind 用例变红。
 */

import type { CDPSession, Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { FakePage } from "./__fixtures__/fakePage";
import { fakeRoute } from "./__fixtures__/fakeRoute";
import { MOCK_ROUTE_LIMITS } from "./mockRouteSpec";
import { clearMockRoutes, listMockRoutes, runMockTool } from "./mockTools";
import { newPageLedger } from "./pageIdentity";
import { replayPageRuntimeOnRebuild } from "./pageReplay";
import { runListPages } from "./pageListTool";
import { createTestSessionBucket } from "./pageSessionTestHelpers";
import { resolveEffectiveUnmatchedPolicy, SessionBucket } from "./sessionBucket";
import type { PageToolHost } from "./pageTools";
import type { PageToolResult } from "./toolResult";

function textOf(result: PageToolResult): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

describe("Step 2.1 SessionBucket / PageRuntimeSession / MockRegistry / pageReplay", () => {
  it("两页同自定义 ruleId 强制拒绝，同页覆盖允许且不占双份配额", async () => {
    const bucket = createTestSessionBucket();
    const fakeA = new FakePage("page-a");
    const fakeB = new FakePage("page-b");
    const pageA = fakeA as unknown as Page;
    const pageB = fakeB as unknown as Page;
    bucket.setActivePage(pageA, "p-a");
    bucket.ensurePageSession(pageB, "p-b");

    const okA = await runMockTool(
      "s1",
      bucket,
      pageA,
      "mock_route",
      { ruleId: "shared-id", urlPattern: "/api/a", body: "A" },
      () => true,
      undefined,
      { targetPageId: "p-a", explicitPageTarget: true },
    );
    expect(okA.isError).toBeUndefined();

    // B 页复用同自定义 ruleId：必须拒绝，且 A 页规则纹丝不动
    const conflictB = await runMockTool(
      "s1",
      bucket,
      pageB,
      "mock_route",
      { ruleId: "shared-id", urlPattern: "/api/b", body: "B" },
      () => true,
      undefined,
      { targetPageId: "p-b", explicitPageTarget: true },
    );
    expect(conflictB.isError).toBe(true);
    expect(textOf(conflictB)).toContain("shared-id");
    expect(bucket.sessionFor(pageA)?.pageMocks.map((e) => e.id)).toEqual(["shared-id"]);
    expect(bucket.sessionFor(pageB)?.pageMocks).toHaveLength(0);

    // 同页 A 覆盖更新同一 ruleId：允许，且全会话计数保持 1
    const replaceA = await runMockTool(
      "s1",
      bucket,
      pageA,
      "mock_route",
      { ruleId: "shared-id", urlPattern: "/api/a", body: "A-v2" },
      () => true,
      undefined,
      { targetPageId: "p-a", explicitPageTarget: true },
    );
    expect(replaceA.isError).toBeUndefined();
    expect(bucket.mockRegistry.totalCommittedRules()).toBe(1);
    const reqA = fakeRoute({ url: "https://app.example/api/a" });
    await fakeA.dispatchRoute(reqA.route);
    expect(reqA.calls.fulfill[0]?.body).toBe("A-v2");
  });

  it("双页并发注册同步预留：严守全会话 ≤50 条（第 51 条必拒）与 ≤8 MiB UTF-8 预算", async () => {
    // 1) 并发第 51 条
    const bucket50 = createTestSessionBucket();
    const fakeA = new FakePage("cap-a");
    const fakeB = new FakePage("cap-b");
    const pageA = fakeA as unknown as Page;
    const pageB = fakeB as unknown as Page;
    bucket50.setActivePage(pageA, "p-a");
    bucket50.ensurePageSession(pageB, "p-b");

    // 预填 49 条
    for (let i = 0; i < MOCK_ROUTE_LIMITS.maxPerSession - 1; i++) {
      const r = await runMockTool(
        "s1",
        bucket50,
        pageA,
        "mock_route",
        { ruleId: `r-${i}`, urlPattern: `/r/${i}`, body: "x" },
        () => true,
        undefined,
        { targetPageId: "p-a", explicitPageTarget: true },
      );
      expect(r.isError).toBeUndefined();
    }

    // 挂起 B 页的 route 安装，同时并发发起第 50（A）与第 51（B）条注册
    let releaseB!: () => void;
    const gateB = new Promise<void>((res) => {
      releaseB = res;
    });
    const origRouteB = fakeB.route.bind(fakeB);
    fakeB.route = (async (p, h) => {
      await gateB;
      return origRouteB(p, h);
    }) as typeof fakeB.route;

    const p50 = runMockTool(
      "s1",
      bucket50,
      pageB,
      "mock_route",
      { ruleId: "r-50", urlPattern: "/r/50", body: "50" },
      () => true,
      undefined,
      { targetPageId: "p-b", explicitPageTarget: true },
    );
    // 同步未 await 时，第 50 条已占 pending 额度；第 51 条必须立即同步被拒
    const p51 = runMockTool(
      "s1",
      bucket50,
      pageA,
      "mock_route",
      { ruleId: "r-51", urlPattern: "/r/51", body: "51" },
      () => true,
      undefined,
      { targetPageId: "p-a", explicitPageTarget: true },
    );
    releaseB();
    const [res50, res51] = await Promise.all([p50, p51]);
    expect(res50.isError).toBeUndefined();
    expect(res51.isError).toBe(true);
    expect(textOf(res51)).toContain("50");
    expect(bucket50.mockRegistry.totalCommittedRules()).toBe(50);

    // 2) 并发超 8 MiB UTF-8 预算
    const bucketBytes = createTestSessionBucket();
    const fakeX = new FakePage("bytes-x");
    const fakeY = new FakePage("bytes-y");
    const pageX = fakeX as unknown as Page;
    const pageY = fakeY as unknown as Page;
    bucketBytes.setActivePage(pageX, "p-x");
    bucketBytes.ensurePageSession(pageY, "p-y");
    const oneMb = "x".repeat(MOCK_ROUTE_LIMITS.bodyMaxBytes);
    for (let i = 0; i < 7; i++) {
      const r = await runMockTool(
        "s1",
        bucketBytes,
        pageX,
        "mock_route",
        { ruleId: `mb-${i}`, urlPattern: `/mb/${i}`, body: oneMb },
        () => true,
        undefined,
        { targetPageId: "p-x", explicitPageTarget: true },
      );
      expect(r.isError).toBeUndefined();
    }
    let releaseY!: () => void;
    const gateY = new Promise<void>((res) => {
      releaseY = res;
    });
    const origRouteY = fakeY.route.bind(fakeY);
    fakeY.route = (async (p, h) => {
      await gateY;
      return origRouteY(p, h);
    }) as typeof fakeY.route;

    const p8th = runMockTool(
      "s1",
      bucketBytes,
      pageY,
      "mock_route",
      { ruleId: "mb-7", urlPattern: "/mb/7", body: oneMb },
      () => true,
      undefined,
      { targetPageId: "p-y", explicitPageTarget: true },
    );
    const pOverflow = runMockTool(
      "s1",
      bucketBytes,
      pageX,
      "mock_route",
      { ruleId: "mb-over", urlPattern: "/mb/over", body: "z" },
      () => true,
      undefined,
      { targetPageId: "p-x", explicitPageTarget: true },
    );
    releaseY();
    const [r8, rOver] = await Promise.all([p8th, pOverflow]);
    expect(r8.isError).toBeUndefined();
    expect(rOver.isError).toBe(true);
    expect(textOf(rOver)).toContain("正文总量");
  });

  it("逐页未命中策略公式（契约 767）：A 页规则不阻断 B 页；会话显式 block-api/passthrough 绝不被页级普通规则降级或覆盖", async () => {
    // 1) A 页注册页级规则：A 隐式 block-writes，B 无规则保持 passthrough（不误阻断 B）
    const bucket = createTestSessionBucket();
    const fakeA = new FakePage("pol-a");
    const fakeB = new FakePage("pol-b");
    const pageA = fakeA as unknown as Page;
    const pageB = fakeB as unknown as Page;
    const psA = bucket.setActivePage(pageA, "p-a")!;
    const psB = bucket.ensurePageSession(pageB, "p-b");

    await runMockTool(
      "s1",
      bucket,
      pageA,
      "mock_route",
      { ruleId: "a-only", urlPattern: "/api/a", body: "ok" },
      () => true,
      undefined,
      { targetPageId: "p-a", explicitPageTarget: true },
    );
    expect(resolveEffectiveUnmatchedPolicy(bucket, psA)).toBe("block-writes");
    expect(resolveEffectiveUnmatchedPolicy(bucket, psB)).toBe("passthrough");
    expect(psB.mockRuntime).toBeUndefined();

    const postA = fakeRoute({ url: "https://app.example/api/other", method: "POST" });
    await fakeA.dispatchRoute(postA.route);
    expect(postA.calls.fulfill[0]?.status).toBe(499);

    // 2) 会话显式设为 block-api → 页 P 注册未带策略的普通页级规则，仍必须按 block-api 拦截 GET XHR/fetch（绝不降级回 block-writes！）
    const bucketApi = createTestSessionBucket();
    const fakeP = new FakePage("pol-block-api");
    const pageP = fakeP as unknown as Page;
    const psP = bucketApi.setActivePage(pageP, "p-1")!;
    await runMockTool("s1", bucketApi, pageP, "mock_route", { unmatchedPolicy: "block-api" }, () => true);
    await runMockTool(
      "s1",
      bucketApi,
      pageP,
      "mock_route",
      { ruleId: "p-ordinary", urlPattern: "/api/known", body: "ok" },
      () => true,
    );
    expect(resolveEffectiveUnmatchedPolicy(bucketApi, psP)).toBe("block-api");
    const unmatchedGetXhr = fakeRoute({
      url: "https://app.example/api/unmatched",
      method: "GET",
      resourceType: "xhr",
    });
    await fakeP.dispatchRoute(unmatchedGetXhr.route);
    expect(unmatchedGetXhr.calls.fallback).toBe(0);
    expect(unmatchedGetXhr.calls.fulfill[0]?.status).toBe(499);

    // 3) 会话显式设为 passthrough → 页 P 注册普通页级规则，仍必须透传（不被翻回 block-writes）
    const bucketPass = createTestSessionBucket();
    const fakePass = new FakePage("pol-pass");
    const pagePass = fakePass as unknown as Page;
    const psPass = bucketPass.setActivePage(pagePass, "p-2")!;
    await runMockTool("s1", bucketPass, pagePass, "mock_route", { unmatchedPolicy: "passthrough" }, () => true);
    await runMockTool(
      "s1",
      bucketPass,
      pagePass,
      "mock_route",
      { ruleId: "p-ordinary-pass", urlPattern: "/api/known", body: "ok" },
      () => true,
    );
    expect(resolveEffectiveUnmatchedPolicy(bucketPass, psPass)).toBe("passthrough");
    const unmatchedPost = fakeRoute({ url: "https://app.example/api/save", method: "POST" });
    await fakePass.dispatchRoute(unmatchedPost.route);
    expect(unmatchedPost.calls.fallback).toBe(1);
    expect(unmatchedPost.calls.fulfill).toHaveLength(0);
  });

  it("P 页局部清理仅递增 P.pageMockResetEpoch，不递增 sessionMockResetEpoch、不打断 Q 页并发安装", async () => {
    const bucket = createTestSessionBucket();
    const fakeP = new FakePage("iso-p");
    const fakeQ = new FakePage("iso-q");
    const pageP = fakeP as unknown as Page;
    const pageQ = fakeQ as unknown as Page;
    const psP = bucket.setActivePage(pageP, "p-p")!;
    const psQ = bucket.ensurePageSession(pageQ, "p-q");

    await runMockTool(
      "s1",
      bucket,
      pageP,
      "mock_route",
      { ruleId: "p-rule", urlPattern: "/api/p", body: "P" },
      () => true,
      undefined,
      { targetPageId: "p-p", explicitPageTarget: true },
    );

    let releaseQ!: () => void;
    const gateQ = new Promise<void>((res) => {
      releaseQ = res;
    });
    const origRouteQ = fakeQ.route.bind(fakeQ);
    fakeQ.route = (async (pat, h) => {
      await gateQ;
      return origRouteQ(pat, h);
    }) as typeof fakeQ.route;

    const sessionEpochBefore = bucket.sessionMockResetEpoch;
    const pEpochBefore = psP.pageMockResetEpoch;
    const qEpochBefore = psQ.pageMockResetEpoch;

    // Q 页正在安装路由期间，清理 P 页的页级规则
    const installingQ = runMockTool(
      "s1",
      bucket,
      pageQ,
      "mock_route",
      { ruleId: "q-rule", urlPattern: "/api/q", body: "Q" },
      () => true,
      undefined,
      { targetPageId: "p-q", explicitPageTarget: true },
    );
    await Promise.resolve();
    const clearedP = await clearMockRoutes(bucket, { page: pageP });
    expect(clearedP.cleared).toBe(1);
    expect(bucket.sessionMockResetEpoch).toBe(sessionEpochBefore);
    expect(psP.pageMockResetEpoch).toBe(pEpochBefore + 1);
    expect(psQ.pageMockResetEpoch).toBe(qEpochBefore);

    releaseQ();
    const resQ = await installingQ;
    expect(resQ.isError).toBeUndefined();
    expect(psQ.pageMocks.map((e) => e.id)).toEqual(["q-rule"]);
    expect(psQ.mockRuntime).toBeDefined();
    expect(JSON.parse(textOf(listMockRoutes(bucket, pageQ))).count).toBe(1);
  });

  it("pageReplay：同源跨进程重建重绑 pageMocks 并重放 initScript/viewport；跨源淘汰 pageMocks；任一步失败明报 partial", async () => {
    const bucket = createTestSessionBucket({ origin: "builtin" });
    const oldFake = new FakePage("old-proc", { url: "https://app.example/a" });
    const newFake = new FakePage("new-proc", { url: "https://app.example/b" });
    const oldPage = oldFake as unknown as Page;
    const newPage = newFake as unknown as Page;
    const ps = bucket.setActivePage(oldPage, "p-1")!;
    bucket.tabInitScripts = new Map([["1:tab-1", "window.__BOOT=1;"]]);
    bucket.builtinTabViewports = new Map([["1:tab-1", { width: 1440, height: 900 }]]);

    await runMockTool("s1", bucket, oldPage, "mock_route", { ruleId: "p-stay", urlPattern: "/api/stay", body: "ok" }, () => true);
    bucket.rebindPageSession(oldPage, newPage, "p-1");

    const cdpCalls: string[] = [];
    const fakeCdp = {
      send: vi.fn(async (method: string) => {
        cdpCalls.push(method);
        if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: "script-42" };
        return {};
      }),
    } as unknown as CDPSession;
    const applyViewport = vi.fn(async () => undefined);
    const installMockRuntime = vi.fn(async () => true);

    const okReplay = await replayPageRuntimeOnRebuild({
      bucket,
      ps,
      page: newPage,
      tabKey: "1:tab-1",
      sameOrigin: true,
      sameRenderer: false,
      isCurrent: () => true,
      getPageCdp: async () => fakeCdp,
      installMockRuntime,
      applyViewport,
    });
    expect(okReplay).toMatchObject({
      ok: true,
      initScriptReplayed: true,
      mocksReplayed: true,
      viewportReplayed: true,
      droppedMockIds: [],
    });
    expect(ps.pageMocks[0]?.page).toBe(newPage);
    expect(ps.initScriptCdpIds?.get("1:tab-1")).toBe("script-42");
    expect(bucket.mockRegistry.ownerOf("p-stay")).toEqual({ scope: "page", page: newPage, pageId: "p-1" });
    expect(cdpCalls).toContain("Page.addScriptToEvaluateOnNewDocument");
    expect(applyViewport).toHaveBeenCalledWith(newPage, { width: 1440, height: 900 });

    // 跨源重建：淘汰 pageMocks 并从 mockRegistry 释放额度
    const crossReplay = await replayPageRuntimeOnRebuild({
      bucket,
      ps,
      page: newPage,
      tabKey: "1:tab-1",
      sameOrigin: false,
      isCurrent: () => true,
      installMockRuntime: async () => true,
    });
    expect(crossReplay).toMatchObject({ ok: true, droppedMockIds: ["p-stay"] });
    expect(ps.pageMocks).toHaveLength(0);
    expect(bucket.mockRegistry.ownerOf("p-stay")).toBeUndefined();

    // 任一阶段失败：绝不吞错，明报 contextReset: "partial" + failedStage
    const failedReplay = await replayPageRuntimeOnRebuild({
      bucket,
      ps,
      page: newPage,
      tabKey: "1:tab-1",
      sameOrigin: true,
      isCurrent: () => true,
      getPageCdp: async () => {
        throw new Error("cdp offline");
      },
    });
    expect(failedReplay).toMatchObject({
      ok: false,
      contextReset: "partial",
      failedStage: "initScripts",
    });
  });

  it("list_pages 语义：输出 canOperate / shortAlias / reconnectNotice，且冻结 builtin 页不标 active", async () => {
    const ledger = newPageLedger("list-test");
    const bucket = new SessionBucket();
    bucket.origin = "builtin";
    bucket.lastReconnectNotice = { at: 1234, reason: "bridge-restarted" };
    const activeFake = new FakePage("live-1", { url: "https://app.example/live", title: "Live" });
    const activePage = activeFake as unknown as Page;
    const recLive = ledger.bind(activePage, {
      origin: "builtin",
      ownsPage: true,
      owner: "s1",
      builtin: { epoch: 1, tabId: "tab-live" },
    });
    bucket.setActivePage(activePage, recLive.id);

    const host = {
      ledger,
      pages: new Map([["s1", bucket]]),
      settings: { get: () => ({ browserUse: { agentTabs: true } }) },
      host: {
        mode: "builtin",
        running: true,
        agentListTabs: () => [
          {
            targetId: "t-live",
            tabId: "tab-live",
            epoch: 1,
            sessionId: "s1",
            webContentsId: 1,
            url: "https://app.example/live",
            title: "Live",
            owner: "agent" as const,
            active: true,
            visible: false,
          },
          {
            targetId: "t-frozen",
            tabId: "tab-frozen",
            epoch: 1,
            sessionId: "s1",
            webContentsId: 2,
            url: "https://app.example/frozen",
            title: "Frozen",
            owner: "agent" as const,
            active: false,
            visible: false,
            frozen: true,
          },
        ],
        agentViewReady: () => false,
      },
      pageActionPending: () => false,
    } as unknown as PageToolHost;

    const listed = JSON.parse(textOf(await runListPages(host, "s1"))) as Array<{
      pageId?: string;
      shortAlias?: string;
      tabId?: string;
      active?: boolean;
      canOperate?: boolean;
      frozen?: boolean;
      reconnectNotice?: { reason: string };
    }>;
    const liveRow = listed.find((r) => r.tabId === "tab-live")!;
    const frozenRow = listed.find((r) => r.tabId === "tab-frozen")!;
    expect(liveRow.active).toBe(true);
    expect(liveRow.canOperate).toBe(true);
    expect(liveRow.shortAlias).toBe("p1");
    expect(liveRow.reconnectNotice?.reason).toBe("bridge-restarted");
    expect(frozenRow.active).toBe(false);
    expect(frozenRow.frozen).toBe(true);
    expect(frozenRow.canOperate).toBe(true);
    expect(frozenRow.shortAlias).toBe("p2");

    // 回收墓碑保留 freezeReason / recycledAt
    ledger.markStale(recLive.id, "已回收", { freezeReason: "idle-lru", recycledAt: 5678 });
    expect(ledger.staleMeta(recLive.id)).toMatchObject({
      reason: "已回收",
      freezeReason: "idle-lru",
      recycledAt: 5678,
    });
  });

  it("Wave 2 回归：deletePageSession 释放非活动页 Mock 配额并唤醒 waiter；restorePendingDialog 守住 epoch；pageReplay 满足 add-before-remove 与 CAS 回滚", async () => {
    const bucket = createTestSessionBucket({ origin: "builtin" });
    const fakeA = new FakePage("pA", { url: "https://app.example/a" });
    const fakeB = new FakePage("pB", { url: "https://app.example/b" });
    const pageA = fakeA as unknown as Page;
    const pageB = fakeB as unknown as Page;
    bucket.setActivePage(pageA, "p-a");
    const psB = bucket.ensurePageSession(pageB, "p-b");

    // 1) 非活动页 B 注册页级规则并挂 waiter，deletePageSession(B) 必须唤醒 waiter 并释放 mockRegistry 配额
    const regB = await runMockTool(
      "s1",
      bucket,
      pageB,
      "mock_route",
      { ruleId: "b-inactive", urlPattern: "/api/b", body: "ok" },
      () => true,
      undefined,
      { targetPageId: "p-b", explicitPageTarget: true },
    );
    expect(regB.isError).toBeUndefined();
    const reasons: string[] = [];
    psB.pageMocks[0]!.hitWaiters = new Set([(r) => reasons.push(r)]);
    bucket.deletePageSession(pageB);
    expect(reasons).toEqual(["closed"]);
    expect(bucket.mockRegistry.ownerOf("b-inactive")).toBeUndefined();
    expect(psB.pageMocks).toHaveLength(0);

    // 2) restorePendingDialog 保留原 epoch / owningBarrierId，不覆盖更新 epoch 弹窗
    const fakeDlg1 = { type: () => "alert" } as unknown as import("playwright-core").Dialog;
    const fakeDlg2 = { type: () => "confirm" } as unknown as import("playwright-core").Dialog;
    const reg1 = bucket.registerPendingDialog(pageA, fakeDlg1, { pageId: "p-a", owningBarrierId: "b-1" });
    bucket.clearPendingDialog(pageA, fakeDlg1);
    expect(bucket.pendingDialogForPage(pageA)).toBeUndefined();
    bucket.restorePendingDialog(reg1);
    expect(bucket.pendingDialogForPage(pageA)).toMatchObject({
      dialogEpoch: reg1.dialogEpoch,
      owningBarrierId: "b-1",
    });
    const reg2 = bucket.registerPendingDialog(pageA, fakeDlg2, { pageId: "p-a", owningBarrierId: "b-2" });
    bucket.restorePendingDialog(reg1); // 旧代不得覆写新代
    expect(bucket.pendingDialogForPage(pageA)?.dialogEpoch).toBe(reg2.dialogEpoch);

    // 3) pageReplay：sameRenderer 先 add 后 remove，且 reload 后 isCurrent()=false 必报 casCommit；mocks 失败必回滚 entry.page
    const psA = bucket.ensurePageSession(pageA, "p-a");
    psA.initScriptCdpIds = new Map([["1:tab-a", "old-id"]]);
    bucket.tabInitScripts = new Map([["1:tab-a", "window.__R=1;"]]);
    const cdpOrder: string[] = [];
    const cdp = {
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        cdpOrder.push(`${method}:${String(params?.identifier ?? "")}`);
        if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: "new-id" };
        return {};
      }),
    } as unknown as CDPSession;
    let current = true;
    const reloadFake = new FakePage("pA-reload", { url: "https://app.example/a" });
    (reloadFake as unknown as { reload: () => Promise<void> }).reload = async () => {
      current = false;
    };
    const resReloadStale = await replayPageRuntimeOnRebuild({
      bucket,
      ps: psA,
      page: reloadFake as unknown as Page,
      tabKey: "1:tab-a",
      sameOrigin: true,
      sameRenderer: true,
      reloadAfterInitScript: true,
      isCurrent: () => current,
      getPageCdp: async () => cdp,
    });
    expect(resReloadStale).toMatchObject({ ok: false, contextReset: "partial", failedStage: "casCommit" });
    const addIdx = cdpOrder.findIndex((s) => s.startsWith("Page.addScriptToEvaluateOnNewDocument:"));
    const rmIdx = cdpOrder.findIndex((s) => s === "Page.removeScriptToEvaluateOnNewDocument:old-id");
    expect(addIdx).toBeGreaterThan(-1);
    expect(rmIdx).toBeGreaterThan(addIdx);

    // mocks 阶段 installMockRuntime 失败时，entry.page 必须回滚回旧 page
    await runMockTool("s1", bucket, pageA, "mock_route", { ruleId: "a-rollback", urlPattern: "/api/rb", body: "ok" }, () => true);
    const nextPage = new FakePage("pA-next", { url: "https://app.example/a2" }) as unknown as Page;
    const mockFail = await replayPageRuntimeOnRebuild({
      bucket,
      ps: psA,
      page: nextPage,
      sameOrigin: true,
      isCurrent: () => true,
      installMockRuntime: async () => false,
    });
    expect(mockFail).toMatchObject({ ok: false, contextReset: "partial", failedStage: "mocks" });
    expect(psA.pageMocks[0]?.page).toBe(pageA);

    // 4) pageReplay 分支矩阵：!sameOrigin 在 installMockRuntime 失败时不得提前销毁 ps.pageMocks；viewport 失败保留 completedStages；page+session 一起重放
    await runMockTool(
      "s1",
      bucket,
      pageA,
      "mock_route",
      { ruleId: "s-together", scope: "session", urlPattern: "/api/s", body: "ok" },
      () => true,
    );
    const crossFail = await replayPageRuntimeOnRebuild({
      bucket,
      ps: psA,
      page: nextPage,
      sameOrigin: false,
      isCurrent: () => true,
      installMockRuntime: async () => false,
    });
    expect(crossFail).toMatchObject({ ok: false, contextReset: "partial", failedStage: "mocks" });
    expect(psA.pageMocks.map((e) => e.id)).toEqual(["a-rollback"]);

    psA.emulation = { viewport: { width: 1280, height: 720 } };
    const vpFail = await replayPageRuntimeOnRebuild({
      bucket,
      ps: psA,
      page: nextPage,
      sameOrigin: true,
      isCurrent: () => true,
      installMockRuntime: async () => true,
      applyViewport: async () => {
        throw new Error("vp failed");
      },
    });
    expect(vpFail).toMatchObject({
      ok: false,
      contextReset: "partial",
      failedStage: "viewport",
      mocksReplayed: true,
    });
    expect(vpFail.ok ? [] : vpFail.completedStages).toContain("mocks");
    expect(psA.pageMocks[0]?.page).toBe(nextPage);
  });
});
