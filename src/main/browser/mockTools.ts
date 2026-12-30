import type { Page, Route } from "playwright-core";

import { log } from "../log/logger";
import { L } from "../i18n";
import { sleep, withTimeout } from "../util/async";
import { redactUrlForTool } from "../util/urlRedact";
import { buildPageMismatchError, buildTargetIdentity } from "./actionTargetEcho";
import { hostOf } from "./snapshotWire";
import {
  completeOutcome,
  deferredOutcome,
  textResult,
  type PageToolResult,
  type ToolRunOutcome,
} from "./toolResult";
import {
  detectShadowedMockRules,
  filterActiveMethodMismatches,
  findMethodMismatchRules,
  isMockRuleActiveOnCurrentPage,
  recordBoundedRing,
  shouldBlockUnmatchedRequest,
} from "./mockSafety";
import {
  checkMockConflictPolicy,
  mergeHeaders,
  stripLengthHeaders,
} from "./mockContinueHeaders";
import {
  deliverContinueHeadersRoute,
  realResponseRejection,
  validateLoadedMockBody,
} from "./mockRouteDelivery";
import { readSafeRegularFileBytes } from "./uploadPath";
import { earlyMockToolResult as earlyMockToolResultImpl, mockPolicyReceipt } from "./mockEarly";
import {
  formatMockPattern,
  isMockToolName,
  matchesMockRequest,
  MOCK_ROUTE_LIMITS,
  mockResponseBodyBytes,
  mockRuleSpecificity,
  parseMockRouteArgs,
  validateMockRouteArgs,
  type MockAbortReason,
  type MockPageRuntime,
  type MockRequestHit,
  type MockResponseStep,
  type MockRouteEntry,
} from "./mockRouteSpec";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import {
  resolveEffectiveUnmatchedPolicy,
  type MockRuleOwner,
  type SessionBucket,
} from "./sessionBucket";

const UNROUTE_TIMEOUT_MS = MOCK_ROUTE_LIMITS.unrouteTimeoutMs;
const FETCH_REAL_TIMEOUT_MS = MOCK_ROUTE_LIMITS.fetchRealTimeoutMs;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function mockToolErrorText(result: PageToolResult): string | undefined {
  if (!result.isError) return undefined;
  const first = result.content[0];
  return first?.type === "text" ? first.text : L("执行失败", "Execution failed");
}

/** 可早退的 mock 工具（不建页、不 ensure、不弹审批）：`list_mocks` / 空清除 / 未命中规则。 */
export function earlyMockToolResult(
  tool: string,
  bucket: SessionBucket | undefined,
  args: Record<string, unknown>,
  targetPage?: Page,
): PageToolResult | undefined {
  return earlyMockToolResultImpl(tool, bucket, args, listMockRoutes, targetPage);
}

const runtimeCloseCleanup = new WeakMap<MockPageRuntime, () => void>();
const holdOwnerPage = new WeakMap<(deliverMock: boolean) => void, Page>();

function detachRuntimeClose(runtime: MockPageRuntime | undefined): void {
  if (!runtime) return;
  const off = runtimeCloseCleanup.get(runtime);
  if (off) {
    runtimeCloseCleanup.delete(runtime);
    off();
  }
}

function releasePendingHolds(entry: MockRouteEntry, deliverMock = false): number {
  const holds = entry.pendingHolds;
  if (!holds?.size) return 0;
  const count = holds.size;
  for (const release of [...holds]) release(deliverMock);
  holds.clear();
  return count;
}

function wakeHitWaiters(
  entry: MockRouteEntry,
  reason: "hit" | "disabled" | "closed" | "replaced" = "closed",
): void {
  if (reason !== "hit") releasePendingHolds(entry);
  if (!entry.hitWaiters?.size) return;
  for (const wake of [...entry.hitWaiters]) wake(reason);
  entry.hitWaiters.clear();
}

function appendDroppedPageMocks(
  ps: PageRuntimeSession,
  entries: readonly MockRouteEntry[],
  reason = "page-changed",
): string[] {
  if (entries.length === 0) return [];
  const now = Date.now();
  const prevIds = ps.droppedPageMockIds ?? [];
  const newIds: string[] = [];
  for (const e of entries) {
    if (!prevIds.includes(e.id) && !newIds.includes(e.id)) {
      newIds.push(e.id);
    }
    ps.expiredPageMocks = recordBoundedRing(
      ps.expiredPageMocks,
      {
        ruleId: e.id,
        urlPattern: formatMockPattern(e.urlPattern),
        scope: "page",
        expiredAt: now,
        reason,
      },
      50,
    );
  }
  if (newIds.length > 0) {
    ps.droppedPageMockCount = (ps.droppedPageMockCount ?? 0) + newIds.length;
    ps.droppedPageMockIds = [...prevIds, ...newIds];
  }
  return newIds;
}

function releaseSessionHoldsForPage(bucket: SessionBucket, page: Page): void {
  for (const entry of bucket.sessionMocks) {
    if (entry.pendingHolds?.size) {
      for (const release of [...entry.pendingHolds]) {
        if (holdOwnerPage.get(release) === page) release(false);
      }
    }
  }
}

/** 淘汰单个 `PageRuntimeSession` 下的全部 `scope:'page'` 规则并归还 `mockRegistry` 额度。 */
export function dropPageScopedMocks(
  bucket: SessionBucket,
  ps: PageRuntimeSession,
  reason = "page-changed",
): string[] {
  const droppedEnabled: MockRouteEntry[] = [];
  for (const entry of ps.pageMocks) {
    if (entry.active && entry.enabled) droppedEnabled.push(entry);
    entry.active = false;
    wakeHitWaiters(entry, "closed");
    bucket.mockRegistry.release(entry.id);
  }
  ps.pageMocks = [];
  return appendDroppedPageMocks(ps, droppedEnabled, reason);
}

/** 会话级全量 Mock 重置（断连 / 会话回收）：同步失活全桶规则并释放 `mockRegistry`，再异步摘除全部 dispatcher。 */
export function resetMockState(bucket: SessionBucket): void {
  bucket.sessionMockResetEpoch += 1;
  bucket.mockRegistry.clearAll();
  for (const entry of bucket.sessionMocks) {
    entry.active = false;
    wakeHitWaiters(entry, "closed");
  }
  bucket.sessionMocks = [];
  bucket.sessionUnmatchedPolicy = undefined;
  bucket.sessionUnmatchedPolicyExplicit = undefined;

  const runtimes = new Map<Page, MockPageRuntime>();
  for (const ps of bucket.allPageSessions()) {
    ps.pageMockResetEpoch += 1;
    for (const entry of ps.pageMocks) {
      entry.active = false;
      wakeHitWaiters(entry, "closed");
    }
    ps.pageMocks = [];
    ps.pageUnmatchedPolicyOverride = undefined;
    ps.pageUnmatchedPolicyExplicit = undefined;
    ps.mockHits = undefined;
    ps.mockMethodMismatches = undefined;
    ps.mockBlockedRequests = undefined;
    ps.mockUnmatchedPassthroughCount = undefined;
    ps.droppedPageMockCount = undefined;
    ps.droppedPageMockIds = undefined;
    ps.expiredPageMocks = undefined;
    if (ps.mockRuntime) {
      detachRuntimeClose(ps.mockRuntime);
      runtimes.set(ps.page, ps.mockRuntime);
      ps.mockRuntime = undefined;
    }
  }
  if (runtimes.size > 0) {
    void unrouteRuntimes(runtimes);
  }
}

/** 切页/建页时的 Mock 同步：淘汰旧活动页的 page 作用域规则，保留 session 规则与会话级显式策略，不跨页泄漏页级策略覆盖。 */
export async function rebindMockStateOnPageChange(
  bucket: SessionBucket,
  nextPage: Page | undefined,
  opts?: { previousPage?: Page; keepPreviousPageMocks?: boolean },
): Promise<void> {
  const prevPage = opts?.previousPage ?? bucket.activePage();
  const prevPs = prevPage && prevPage !== nextPage ? bucket.sessionFor(prevPage) : undefined;
  let carriedDroppedIds: string[] = [];
  let carriedExpired = prevPs?.expiredPageMocks ? [...prevPs.expiredPageMocks] : [];
  if (prevPs && !opts?.keepPreviousPageMocks) {
    dropPageScopedMocks(bucket, prevPs, "page-changed");
    carriedDroppedIds = prevPs.droppedPageMockIds ? [...prevPs.droppedPageMockIds] : [];
    carriedExpired = prevPs.expiredPageMocks ? [...prevPs.expiredPageMocks] : [];
    prevPs.mockHits = undefined;
    prevPs.mockBlockedRequests = undefined;
    prevPs.mockMethodMismatches = undefined;
  }

  // 清理已关闭页面的 runtime 与 session hold
  for (const ps of bucket.allPageSessions()) {
    if (!ps.page.isClosed()) continue;
    dropPageScopedMocks(bucket, ps, "page-closed");
    if (ps.droppedPageMockIds?.length) {
      for (const id of ps.droppedPageMockIds) {
        if (!carriedDroppedIds.includes(id)) carriedDroppedIds.push(id);
      }
    }
    releaseSessionHoldsForPage(bucket, ps.page);
    if (ps.mockRuntime) {
      detachRuntimeClose(ps.mockRuntime);
      const rt = ps.mockRuntime;
      ps.mockRuntime = undefined;
      void drainRuntime(rt);
    }
  }

  if (prevPs && !prevPs.page.isClosed()) {
    await dropRuntimeIfUnusedForPage(bucket, prevPs);
  }

  if (!nextPage || nextPage.isClosed()) return;
  const nextPs = bucket.ensurePageSession(nextPage);
  if (carriedDroppedIds.length > 0) {
    const existing = nextPs.droppedPageMockIds ?? [];
    const merged = [...existing];
    for (const id of carriedDroppedIds) {
      if (!merged.includes(id)) merged.push(id);
    }
    nextPs.droppedPageMockIds = merged;
    nextPs.droppedPageMockCount = merged.length;
  }
  if (carriedExpired.length > 0) {
    nextPs.expiredPageMocks = carriedExpired;
  }

  const effectivePolicy = resolveEffectiveUnmatchedPolicy(bucket, nextPs);
  const needsRuntime =
    bucket.sessionMocks.some((e) => e.active) ||
    nextPs.pageMocks.some((e) => e.active) ||
    effectivePolicy !== "passthrough";
  if (needsRuntime) {
    await installRuntimeForPage(bucket, nextPs);
  }
}

/** 新页/popup 出现时确保 session 作用域 Mock 与未命中防护立即挂上拦截器。 */
export async function syncSessionMockRoutesToPage(
  bucket: SessionBucket,
  page: Page | undefined,
): Promise<void> {
  if (!page || page.isClosed()) return;
  const ps = bucket.ensurePageSession(page);
  const effectivePolicy = resolveEffectiveUnmatchedPolicy(bucket, ps);
  const hasRules =
    bucket.sessionMocks.some((e) => e.active) ||
    ps.pageMocks.some((e) => e.active);
  if (hasRules || effectivePolicy !== "passthrough") {
    await installRuntimeForPage(bucket, ps);
  }
}

async function unrouteRuntimes(runtimes: Map<Page, MockPageRuntime>): Promise<void> {
  await Promise.all(
    [...runtimes].map(async ([page, runtime]) => {
      detachRuntimeClose(runtime);
      if (page.isClosed()) return;
      try {
        await drainRuntime(runtime);
        await withTimeout(
          page.unroute(runtime.target, runtime.handler),
          UNROUTE_TIMEOUT_MS,
          "mock route unroute timed out",
        );
      } catch (error) {
        log.warn("browser", "mock dispatcher unroute failed", { reason: errorText(error) });
      }
    }),
  );
}

async function drainRuntime(runtime: MockPageRuntime): Promise<void> {
  const deadline = Date.now() + MOCK_ROUTE_LIMITS.drainTimeoutMs;
  while (runtime.inFlight > 0 && Date.now() < deadline) await sleep(20);
}

function pruneClosedPageMocks(bucket: SessionBucket): void {
  for (const ps of bucket.allPageSessions()) {
    if (!ps.page.isClosed()) continue;
    dropPageScopedMocks(bucket, ps, "page-closed");
    if (ps.mockRuntime) {
      detachRuntimeClose(ps.mockRuntime);
      ps.mockRuntime = undefined;
      releaseSessionHoldsForPage(bucket, ps.page);
    }
  }
}

function combinedEpoch(bucket: SessionBucket, ps: PageRuntimeSession): number {
  return bucket.sessionMockResetEpoch * 1_000_000 + ps.pageMockResetEpoch;
}

/** 供 pageReplay / mockTools 共用：单页单飞安装 Mock dispatcher，严守 session+page 双代次防陈旧。 */
export async function installRuntimeForPage(
  bucket: SessionBucket,
  ps: PageRuntimeSession,
): Promise<MockPageRuntime | undefined> {
  const page = ps.page;
  if (ps.mockRuntime) return ps.mockRuntime;
  if (page.isClosed()) return undefined;

  while (ps.inFlightRuntimeInstall) {
    const curEpoch = combinedEpoch(bucket, ps);
    const pending = ps.inFlightRuntimeInstall;
    if (pending.epoch === curEpoch) return pending.promise;
    await pending.promise.catch(() => undefined);
    if (combinedEpoch(bucket, ps) !== curEpoch || page.isClosed()) return undefined;
    if (ps.mockRuntime) return ps.mockRuntime;
  }

  const epochBefore = combinedEpoch(bucket, ps);
  const task = (async (): Promise<MockPageRuntime | undefined> => {
    const runtime: MockPageRuntime = {
      target: () => true,
      inFlight: 0,
      handler: async (route) => {
        runtime.inFlight++;
        try {
          await dispatchRoute(bucket, ps, route);
        } finally {
          runtime.inFlight--;
        }
      },
    };
    try {
      await withTimeout(
        page.route(runtime.target, runtime.handler),
        MOCK_ROUTE_LIMITS.routeInstallTimeoutMs,
        "mock route install timed out",
      );
    } catch (error) {
      log.warn("browser", "mock dispatcher install failed", { reason: errorText(error) });
      await page.unroute(runtime.target, runtime.handler).catch(() => undefined);
      return undefined;
    }
    if (combinedEpoch(bucket, ps) !== epochBefore || page.isClosed()) {
      await page.unroute(runtime.target, runtime.handler).catch(() => undefined);
      return undefined;
    }
    const onPageClose = (): void => {
      detachRuntimeClose(runtime);
      if (ps.mockRuntime === runtime) {
        ps.mockRuntime = undefined;
      }
      dropPageScopedMocks(bucket, ps, "page-closed");
      releaseSessionHoldsForPage(bucket, page);
    };
    page.on?.("close", onPageClose);
    runtimeCloseCleanup.set(runtime, () => page.off?.("close", onPageClose));
    ps.mockRuntime = runtime;
    return runtime;
  })().finally(() => {
    if (ps.inFlightRuntimeInstall?.promise === task) {
      ps.inFlightRuntimeInstall = undefined;
    }
  });
  ps.inFlightRuntimeInstall = { epoch: epochBefore, promise: task };
  return task;
}

/** 会话级规则/策略需覆盖当前会话全部未关闭页签，任一失败返回 ok=false 供调用方全量回滚。 */
async function installRuntimeForAllLivePages(
  bucket: SessionBucket,
  primaryPs: PageRuntimeSession,
): Promise<{ ok: boolean; sessions: PageRuntimeSession[] }> {
  const targets: PageRuntimeSession[] = [];
  const seen = new Set<Page>();
  if (!primaryPs.page.isClosed()) {
    targets.push(primaryPs);
    seen.add(primaryPs.page);
  }
  for (const s of bucket.allPageSessions()) {
    if (!seen.has(s.page) && !s.page.isClosed()) {
      targets.push(s);
      seen.add(s.page);
    }
  }
  const sessions: PageRuntimeSession[] = [];
  for (const s of targets) {
    const rt = await installRuntimeForPage(bucket, s);
    if (!rt) return { ok: false, sessions };
    sessions.push(s);
  }
  return { ok: true, sessions };
}

async function dropRuntimeIfUnusedForPage(
  bucket: SessionBucket,
  ps: PageRuntimeSession,
): Promise<{ failed: number; skippedClosed: number }> {
  const effectivePolicy = resolveEffectiveUnmatchedPolicy(bucket, ps);
  const hasRules =
    ps.pageMocks.some((e) => e.active) || bucket.sessionMocks.some((e) => e.active);
  if (hasRules || effectivePolicy !== "passthrough") {
    return { failed: 0, skippedClosed: 0 };
  }
  const runtime = ps.mockRuntime;
  if (!runtime) return { failed: 0, skippedClosed: 0 };
  if (ps.page.isClosed()) {
    detachRuntimeClose(runtime);
    ps.mockRuntime = undefined;
    return { failed: 0, skippedClosed: 1 };
  }
  try {
    await drainRuntime(runtime);
    await withTimeout(
      ps.page.unroute(runtime.target, runtime.handler),
      UNROUTE_TIMEOUT_MS,
      "mock route unroute timed out",
    );
    detachRuntimeClose(runtime);
    ps.mockRuntime = undefined;
    return { failed: 0, skippedClosed: 0 };
  } catch (error) {
    log.warn("browser", "mock dispatcher unroute failed", { reason: errorText(error) });
    return { failed: 1, skippedClosed: 0 };
  }
}

export async function clearMockRoutes(
  bucket: SessionBucket | undefined,
  options: { ruleId?: string; page?: Page } = {},
): Promise<{ cleared: number; failed: number; skippedClosed: number; releasedPendingToNetwork?: number }> {
  if (!bucket) return { cleared: 0, failed: 0, skippedClosed: 0 };

  // 1) 按精确 ruleId 清理（按 mockRegistry 路由至对应桶，绝不误伤他页）
  if (options.ruleId) {
    const found = bucket.findMockEntry(options.ruleId);
    if (!found) return { cleared: 0, failed: 0, skippedClosed: 0 };
    const { entry } = found;
    const releasedPendingToNetwork = entry.pendingHolds?.size ?? 0;
    entry.active = false;
    wakeHitWaiters(entry);
    bucket.mockRegistry.release(entry.id);
    const affectedSessions: PageRuntimeSession[] = [];
    if (found.ownerScope === "session") {
      bucket.sessionMocks = bucket.sessionMocks.filter((e) => e !== entry);
      affectedSessions.push(...bucket.allPageSessions());
    } else {
      found.ps.pageMocks = found.ps.pageMocks.filter((e) => e !== entry);
      affectedSessions.push(found.ps);
    }
    for (const ps of affectedSessions) {
      if (ps.mockMethodMismatches?.length) {
        const rest = ps.mockMethodMismatches.filter((m) => m.ruleId !== entry.id);
        ps.mockMethodMismatches = rest.length > 0 ? rest : undefined;
      }
    }
    let failed = 0;
    let skippedClosed = 0;
    for (const ps of affectedSessions) {
      const r = await dropRuntimeIfUnusedForPage(bucket, ps);
      failed += r.failed;
      skippedClosed += r.skippedClosed;
    }
    return {
      cleared: 1,
      failed,
      skippedClosed,
      ...(releasedPendingToNetwork > 0 ? { releasedPendingToNetwork } : {}),
    };
  }

  // 2) 指定 page 的页级清理：仅清 P.pageMocks + P 策略/诊断，仅递增 P.pageMockResetEpoch，不误清 SB.sessionMocks
  if (options.page) {
    const ps = bucket.sessionFor(options.page);
    if (!ps) return { cleared: 0, failed: 0, skippedClosed: 0 };
    const hadPagePolicy =
      ps.pageUnmatchedPolicyOverride !== undefined || ps.pageUnmatchedPolicyExplicit === true;
    ps.pageMockResetEpoch += 1;
    ps.pageUnmatchedPolicyOverride = undefined;
    ps.pageUnmatchedPolicyExplicit = undefined;
    ps.mockHits = undefined;
    ps.mockMethodMismatches = undefined;
    ps.mockBlockedRequests = undefined;
    ps.droppedPageMockIds = undefined;
    ps.droppedPageMockCount = undefined;
    ps.expiredPageMocks = undefined;
    ps.mockUnmatchedPassthroughCount = undefined;
    if (ps.inFlightRuntimeInstall) {
      await ps.inFlightRuntimeInstall.promise.catch(() => undefined);
    }
    const targets = [...ps.pageMocks];
    if (targets.length === 0 && !hadPagePolicy && !ps.mockRuntime) {
      return { cleared: 0, failed: 0, skippedClosed: 0 };
    }
    let releasedPendingToNetwork = 0;
    for (const entry of targets) {
      releasedPendingToNetwork += entry.pendingHolds?.size ?? 0;
      entry.active = false;
      wakeHitWaiters(entry);
      bucket.mockRegistry.release(entry.id);
    }
    ps.pageMocks = [];
    const { failed, skippedClosed } = await dropRuntimeIfUnusedForPage(bucket, ps);
    return {
      cleared: targets.length,
      failed,
      skippedClosed,
      ...(releasedPendingToNetwork > 0 ? { releasedPendingToNetwork } : {}),
    };
  }

  // 3) 全会话清理：递增 sessionMockResetEpoch + 全桶规则/策略/诊断归零
  const hadPolicy =
    bucket.sessionUnmatchedPolicy !== undefined ||
    bucket.sessionUnmatchedPolicyExplicit === true ||
    bucket.allPageSessions().some(
      (ps) => ps.pageUnmatchedPolicyOverride !== undefined || ps.pageUnmatchedPolicyExplicit === true,
    );
  bucket.sessionMockResetEpoch += 1;
  bucket.sessionUnmatchedPolicy = undefined;
  bucket.sessionUnmatchedPolicyExplicit = undefined;

  const inFlightPromises: Promise<unknown>[] = [];
  for (const ps of bucket.allPageSessions()) {
    ps.pageMockResetEpoch += 1;
    ps.pageUnmatchedPolicyOverride = undefined;
    ps.pageUnmatchedPolicyExplicit = undefined;
    ps.mockHits = undefined;
    ps.mockMethodMismatches = undefined;
    ps.mockBlockedRequests = undefined;
    ps.droppedPageMockIds = undefined;
    ps.droppedPageMockCount = undefined;
    ps.expiredPageMocks = undefined;
    ps.mockUnmatchedPassthroughCount = undefined;
    if (ps.inFlightRuntimeInstall) {
      inFlightPromises.push(ps.inFlightRuntimeInstall.promise.catch(() => undefined));
    }
  }
  if (inFlightPromises.length > 0) {
    await Promise.all(inFlightPromises);
  }

  const allTargets: MockRouteEntry[] = [...bucket.sessionMocks];
  for (const ps of bucket.allPageSessions()) {
    allTargets.push(...ps.pageMocks);
  }
  const hasAnyRuntime = bucket.allPageSessions().some((ps) => Boolean(ps.mockRuntime));
  if (allTargets.length === 0 && !hadPolicy && !hasAnyRuntime) {
    return { cleared: 0, failed: 0, skippedClosed: 0 };
  }

  let releasedPendingToNetwork = 0;
  for (const entry of allTargets) {
    releasedPendingToNetwork += entry.pendingHolds?.size ?? 0;
    entry.active = false;
    wakeHitWaiters(entry);
  }
  bucket.sessionMocks = [];
  for (const ps of bucket.allPageSessions()) {
    ps.pageMocks = [];
  }
  bucket.mockRegistry.clearAll();

  let failed = 0;
  let skippedClosed = 0;
  for (const ps of bucket.allPageSessions()) {
    const r = await dropRuntimeIfUnusedForPage(bucket, ps);
    failed += r.failed;
    skippedClosed += r.skippedClosed;
  }
  return {
    cleared: allTargets.length,
    failed,
    skippedClosed,
    ...(releasedPendingToNetwork > 0 ? { releasedPendingToNetwork } : {}),
  };
}

export function listMockRoutes(
  bucket: SessionBucket | undefined,
  targetPage?: Page,
): PageToolResult {
  const viewPage = targetPage ?? bucket?.activePage();
  const viewPs = viewPage ? bucket?.sessionFor(viewPage) : bucket?.activePageSession();
  const entries = bucket ? bucket.allMockEntries(targetPage) : [];
  const lookup = bucket ?? {};
  const shadows = detectShadowedMockRules(entries, mockRuleSpecificity, lookup, viewPage);
  const mismatches = filterActiveMethodMismatches(
    viewPs?.mockMethodMismatches,
    entries,
    lookup,
    viewPage,
  );

  const mocks = entries.map((entry) => {
    const shadow = shadows.get(entry.id);
    const mismatchSamples =
      entry.hitCount === 0 ? mismatches.filter((m) => m.ruleId === entry.id).slice(-5) : [];
    const ownerPage = entry.scope === "session" ? viewPage : entry.page;
    const ownerPs = ownerPage ? bucket?.sessionFor(ownerPage) : undefined;
    const runtimeAttached = Boolean(ownerPage && !ownerPage.isClosed() && ownerPs?.mockRuntime);
    const currentPage =
      entry.scope === "session"
        ? Boolean(viewPage && !viewPage.isClosed())
        : viewPage === entry.page;
    const active = isMockRuleActiveOnCurrentPage(lookup, entry, viewPage);
    return {
      ruleId: entry.id,
      scope: entry.scope ?? "page",
      ...(entry.scope !== "session" && entry.pageId ? { pageId: entry.pageId } : {}),
      scopeExpiresOn: entry.scope === "session" ? "session" : "active-page-switch-or-page-close-or-cross-origin-or-reset",
      priority: entry.config.priority ?? 0,
      urlPattern: formatMockPattern(entry.urlPattern),
      method: entry.config.match.method,
      requestHeaderNames: Object.keys(entry.config.match.headers),
      requestBodyChars: entry.config.match.body?.length,
      requestBodyContainsChars: entry.config.match.bodyContains?.length,
      resourceType: entry.config.match.resourceType,
      steps: entry.config.steps.map((step) => ({
        statusCode: step.fail ? undefined : step.statusCode ?? (entry.config.fetchReal ? undefined : 200),
        fail: step.fail,
        headerNames: Object.keys(step.headers),
        bodyBytes: mockResponseBodyBytes(step),
        delayMs: step.delayMs,
        hold: step.hold === true,
      })),
      sequenceIndex: entry.sequenceIndex,
      times: entry.config.times,
      remainingTimes: entry.remainingTimes,
      specificity: mockRuleSpecificity(entry),
      fetchReal: entry.config.fetchReal,
      ...(entry.config.continueHeaders ? { continueHeaderNames: Object.keys(entry.config.continueHeaders) } : {}),
      enabled: entry.enabled,
      active,
      runtimeAttached,
      currentPage,
      status: active ? "active" : !entry.enabled ? "disabled" : !currentPage ? "inactive-page" : "detached",
      hitCount: entry.hitCount,
      lastHitAt: entry.lastHitAt,
      pendingHoldCount: entry.pendingHolds?.size ?? 0,
      ...(shadow
        ? { shadowedBy: shadow.shadowedBy, likelyShadowed: true, shadowReason: shadow.reason }
        : {}),
      ...(mismatchSamples.length > 0
        ? { likelyMethodMismatch: true, unmatchedMethodSamples: mismatchSamples }
        : {}),
    };
  });

  const policy = bucket ? resolveEffectiveUnmatchedPolicy(bucket, viewPs) : "passthrough";
  const blocked = viewPs?.mockBlockedRequests ?? [];
  const expired = viewPs?.expiredPageMocks ?? [];
  return textResult(
    JSON.stringify({
      mocks,
      count: mocks.length,
      unmatchedPolicy: policy,
      ...(blocked.length > 0 ? { blockedCount: blocked.length, blockedRequests: blocked.slice(-20) } : {}),
      ...(viewPs?.mockUnmatchedPassthroughCount ? { unmatchedPassthroughCount: viewPs.mockUnmatchedPassthroughCount } : {}),
      ...(mismatches.length > 0 ? { unmatchedMethodWarnings: mismatches.slice(-20) } : {}),
      ...(viewPs?.droppedPageMockIds?.length ? { mocksLost: viewPs.droppedPageMockIds } : {}),
      ...(expired.length > 0 ? { expiredMocks: expired.slice(-20) } : {}),
    }),
  );
}

function responseBody(step: MockResponseStep): string | Buffer | undefined {
  if (step.bodyBase64 !== undefined) return Buffer.from(step.bodyBase64, "base64");
  return step.body;
}

async function abortQuietly(route: Route, reason: MockAbortReason): Promise<void> {
  try {
    await route.abort(reason);
  } catch {
    /* 页面已关闭或请求已结束 */
  }
}

type MockDelivery = "delivered" | "aborted" | "skipped" | "failed";

async function deliverMockStep(
  route: Route,
  entry: MockRouteEntry,
  step: MockResponseStep,
  page: Page,
): Promise<MockDelivery> {
  if (step.hold) {
    if ((entry.pendingHolds?.size ?? 0) >= MOCK_ROUTE_LIMITS.holdMaxPending) {
      await route.abort("failed");
      return "failed";
    }
    const deliver = await new Promise<boolean>((resolve) => {
      const holds = (entry.pendingHolds ??= new Set());
      let timer: ReturnType<typeof setTimeout> | undefined;
      const release = (deliverMock: boolean): void => {
        if (timer !== undefined) clearTimeout(timer);
        holds.delete(release);
        holdOwnerPage.delete(release);
        resolve(deliverMock);
      };
      holdOwnerPage.set(release, page);
      holds.add(release);
      timer = setTimeout(() => release(false), MOCK_ROUTE_LIMITS.holdTimeoutMs);
    });
    if (!deliver || !entry.active) {
      await route.fallback();
      return "skipped";
    }
  }
  if (step.fail) {
    await route.abort(step.fail);
    return "aborted";
  }
  if (step.delayMs > 0) await sleep(step.delayMs);
  if (!entry.active) {
    await route.fallback();
    return "skipped";
  }
  if (entry.config.continueHeaders) {
    await deliverContinueHeadersRoute(route, entry.config.continueHeaders);
    return "delivered";
  }
  const body = responseBody(step);
  const patched = body !== undefined || step.statusCode !== undefined || Object.keys(step.headers).length > 0;
  if (entry.config.fetchReal && !patched) {
    await route.continue();
    return "delivered";
  }
  if (!entry.config.fetchReal) {
    await route.fulfill({ status: step.statusCode ?? 200, headers: step.headers, body: body ?? "" });
    return "delivered";
  }
  const response = await route.fetch({ maxRedirects: 0, timeout: FETCH_REAL_TIMEOUT_MS });
  try {
    const rejection = realResponseRejection(response.headers(), MOCK_ROUTE_LIMITS.fetchRealMaxBytes);
    if (rejection) {
      log.warn("browser", "mock fetchReal rejected real response", { ruleId: entry.id, reason: rejection });
      await abortQuietly(route, "blockedbyresponse");
      return "aborted";
    }
    const headers = mergeHeaders(response.headers(), step.headers);
    if (body !== undefined) stripLengthHeaders(headers);
    await route.fulfill({
      response,
      status: step.statusCode ?? response.status(),
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    log.info("browser", "mock route replayed real request", {
      ruleId: entry.id,
      method: route.request().method(),
      host: hostOf(route.request().url()),
      status: step.statusCode ?? response.status(),
    });
    return "delivered";
  } finally {
    await response.dispose().catch(() => undefined);
  }
}

function recordMockHit(
  ps: PageRuntimeSession,
  entry: MockRouteEntry,
  route: Route,
  stepIndex: number,
  startedAt: number,
): void {
  const request = route.request();
  const hit: MockRequestHit = {
    ruleId: entry.id,
    ...(ps.pageId ? { pageId: ps.pageId } : {}),
    method: request.method(),
    url: request.url(),
    ts: startedAt,
    hitCount: entry.hitCount,
    stepIndex,
  };
  const hits = ps.mockHits ?? [];
  hits.push(hit);
  if (hits.length > MOCK_ROUTE_LIMITS.hitHistoryMax) hits.splice(0, hits.length - MOCK_ROUTE_LIMITS.hitHistoryMax);
  ps.mockHits = hits;
}

async function matchEntry(entry: MockRouteEntry, route: Route): Promise<boolean> {
  try {
    const request = route.request();
    if (!entry.matcher(new URL(request.url()))) return false;
    const headers =
      Object.keys(entry.config.match.headers).length > 0
        ? await request.allHeaders()
        : request.headers();
    return matchesMockRequest(entry.config.match, {
      method: request.method(),
      headers,
      postData: request.postData() ?? "",
      resourceType: request.resourceType(),
    });
  } catch (error) {
    log.warn("browser", "mock route match failed", { ruleId: entry.id, reason: errorText(error) });
    return false;
  }
}

async function dispatchRoute(
  bucket: SessionBucket,
  ps: PageRuntimeSession,
  route: Route,
): Promise<void> {
  const combined = [...ps.pageMocks, ...bucket.sessionMocks];
  const candidates: Array<{ entry: MockRouteEntry; specificity: number; order: number }> = [];
  for (let i = 0; i < combined.length; i++) {
    const entry = combined[i];
    if (!entry || !entry.active) continue;
    if (entry.scope !== "session" && entry.page !== ps.page) continue;
    if (!entry.enabled || entry.remainingTimes === 0) continue;
    candidates.push({
      entry,
      specificity: mockRuleSpecificity(entry),
      order: entry.createdSeq ?? i,
    });
  }
  candidates.sort(
    (a, b) =>
      (b.entry.config.priority ?? 0) - (a.entry.config.priority ?? 0) ||
      b.specificity - a.specificity ||
      b.order - a.order,
  );
  for (const { entry } of candidates) {
    if (!entry.active || !entry.enabled || entry.remainingTimes === 0) continue;
    const startedAt = Date.now();
    if (!(await matchEntry(entry, route))) continue;
    if (!entry.active || !entry.enabled || entry.remainingTimes === 0) continue;
    if (entry.remainingTimes !== undefined) {
      entry.remainingTimes = Math.max(0, entry.remainingTimes - 1);
      if (entry.remainingTimes === 0) entry.enabled = false;
    }
    const stepIndex = entry.sequenceIndex;
    const step = entry.config.steps[Math.min(stepIndex, entry.config.steps.length - 1)]!;
    entry.sequenceIndex = Math.min(stepIndex + 1, entry.config.steps.length - 1);
    let outcome: MockDelivery;
    try {
      outcome = await deliverMockStep(route, entry, step, ps.page);
    } catch (error) {
      log.warn("browser", "mock route handler failed", { ruleId: entry.id, reason: errorText(error) });
      await abortQuietly(route, "failed");
      outcome = "failed";
    }
    if (outcome === "skipped" || outcome === "failed") return;
    entry.hitCount++;
    entry.lastHitAt = startedAt;
    recordMockHit(ps, entry, route, stepIndex, startedAt);
    wakeHitWaiters(entry, "hit");
    return;
  }
  await handleUnmatchedRoute(bucket, ps, candidates.map((c) => c.entry), route);
}

async function handleUnmatchedRoute(
  bucket: SessionBucket,
  ps: PageRuntimeSession,
  candidates: readonly MockRouteEntry[],
  route: Route,
): Promise<void> {
  const req = route.request();
  const method = req.method().toUpperCase();
  const resourceType = req.resourceType();
  const rawUrl = req.url();
  let parsedUrl: URL | undefined;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    parsedUrl = undefined;
  }
  if (parsedUrl) {
    const mismatches = findMethodMismatchRules(candidates, parsedUrl, method, resourceType);
    for (const m of mismatches) {
      ps.mockMethodMismatches = recordBoundedRing(
        ps.mockMethodMismatches,
        { ...m, ...(ps.pageId ? { pageId: ps.pageId } : {}) },
        50,
      );
      log.warn("browser", "mock unmatched method mismatch", {
        ruleId: m.ruleId,
        expectedMethod: m.expectedMethod,
        actualMethod: m.actualMethod,
      });
    }
  }
  const effectivePolicy = resolveEffectiveUnmatchedPolicy(bucket, ps);
  if (shouldBlockUnmatchedRequest(effectivePolicy, method, resourceType)) {
    const cleanUrl = redactUrlForTool(rawUrl);
    ps.mockBlockedRequests = recordBoundedRing(
      ps.mockBlockedRequests,
      {
        ...(ps.pageId ? { pageId: ps.pageId } : {}),
        method,
        url: cleanUrl,
        resourceType,
        policy: effectivePolicy,
        ts: Date.now(),
      },
      50,
    );
    log.warn("browser", "mock unmatched request blocked", {
      method,
      resourceType,
      policy: effectivePolicy,
    });
    await route
      .fulfill({
        status: 499,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          error: "MOCK_UNMATCHED_BLOCKED",
          policy: effectivePolicy,
          method,
          resourceType,
          url: cleanUrl,
          hint: L(
            "未命中 Mock 规则的请求已被 unmatchedPolicy 本地拦截，未发往真实后端。",
            "Unmatched request was blocked locally by unmatchedPolicy and did not reach the backend.",
          ),
        }),
      })
      .catch(() => undefined);
    return;
  }
  ps.mockUnmatchedPassthroughCount = (ps.mockUnmatchedPassthroughCount ?? 0) + 1;
  await route.fallback().catch((error: unknown) => {
    log.warn("browser", "mock dispatcher fallback failed", { reason: errorText(error) });
  });
}

function mockConfigBodyBytes(config: MockRouteEntry["config"]): number {
  return config.steps.reduce((sum, step) => sum + mockResponseBodyBytes(step), 0);
}

export type MockBodyPathReader = (
  rawPath: string,
) => { ok: true; buffer: Buffer } | { ok: false; error: string };

export function createMockBodyPathReader(
  admitPath?: (rawPath: string) => { ok: true; realPath: string } | { ok: false; reason: string },
): MockBodyPathReader | undefined {
  if (!admitPath) return undefined;
  return (rawPath: string) => {
    const verdict = admitPath(rawPath);
    if (!verdict.ok) {
      return {
        ok: false,
        error: L(
          `读取 Mock 本地文件被拒绝（${verdict.reason}）：仅允许会话工作区、下载或浏览器载荷目录内的普通文件`,
          `Mock local file read denied (${verdict.reason}): only regular files inside the session workspace, downloads, or browser payloads dir are allowed`,
        ),
      };
    }
    const loaded = readSafeRegularFileBytes(verdict.realPath, MOCK_ROUTE_LIMITS.bodyMaxBytes);
    if (loaded.ok) return loaded;
    if (loaded.reason === "not-file") {
      return {
        ok: false,
        error: L("读取 Mock 本地文件失败：目标不是普通文件", "Failed to read mock local file: target is not a regular file"),
      };
    }
    if (loaded.reason === "too-large") {
      return {
        ok: false,
        error: L(
          `读取 Mock 本地文件失败：文件大小（${loaded.size ?? `>${MOCK_ROUTE_LIMITS.bodyMaxBytes}`} 字节）超过上限 ${MOCK_ROUTE_LIMITS.bodyMaxBytes} 字节`,
          `Failed to read mock local file: size (${loaded.size ?? `>${MOCK_ROUTE_LIMITS.bodyMaxBytes}`} bytes) exceeds limit ${MOCK_ROUTE_LIMITS.bodyMaxBytes} bytes`,
        ),
      };
    }
    if (loaded.reason === "file-changed") {
      return {
        ok: false,
        error: L("读取 Mock 本地文件失败：文件在读取期间发生替换或并发改写", "Failed to read mock local file: file changed or was replaced during read"),
      };
    }
    return {
      ok: false,
      error: L(`读取 Mock 本地文件失败：${loaded.detail ?? "read-failed"}`, `Failed to read mock local file: ${loaded.detail ?? "read-failed"}`),
    };
  };
}

/**
 * Mock 工具两段延续入口（供 ToolPipeline / browserToolRunner 调用，绝不提前展平）：
 * - 当 `mock_route` 带 `waitForHit: true` 时，Phase 1 在锁与写屏障内完成 `reserve/installRuntime/commit`
 *   并同步挂载 `hitWaiters`（防止两段微任务间隙丢唤醒/丢禁用），随后返回 `{ kind: "deferred", phase1Settled: true, resume }`；
 * - 锁与写屏障释放后由管线调用 `resume()` 等待命中/取消/超时并在 `finally` 彻底清理回调与定时器。
 */
export async function runMockToolOutcome(
  sessionId: string,
  bucket: SessionBucket,
  page: Page | undefined,
  tool: string,
  args: Record<string, unknown>,
  isCurrent: () => boolean,
  readBodyPath?: MockBodyPathReader,
  opts?: { targetPageId?: string; explicitPageTarget?: boolean; signal?: AbortSignal },
): Promise<ToolRunOutcome> {
  if (!isMockToolName(tool)) {
    return completeOutcome(textResult(L(`未实现的工具：${tool}`, `Unimplemented tool: ${tool}`), true));
  }
  if (tool === "mock_route" && args.batch !== undefined) {
    return completeOutcome(await runMockBatchTool(sessionId, bucket, page, args, isCurrent, readBodyPath, opts));
  }
  if (tool === "list_mocks") {
    return completeOutcome(listMockRoutes(bucket, opts?.explicitPageTarget ? page : undefined));
  }
  if (tool === "set_mock_enabled") {
    const ruleId = String(args.ruleId ?? "");
    const hit = bucket.findMockEntry(ruleId);
    if (!hit || (hit.ownerScope === "page" && hit.entry.page.isClosed())) {
      return completeOutcome(
        textResult(L(`未找到 Mock 规则：${ruleId}`, `Mock rule not found: ${ruleId}`), true),
      );
    }
    if (opts?.explicitPageTarget && page && hit.ownerScope === "page" && hit.entry.page !== page) {
      return completeOutcome(
        textResult(
          buildPageMismatchError(
            opts.targetPageId ?? String(args.pageId ?? ""),
            buildTargetIdentity(hit.entry.page, hit.entry.pageId, hit.ps.pageTitle),
          ),
          true,
        ),
      );
    }
    const { entry } = hit;
    if (typeof args.enabled === "boolean") entry.enabled = args.enabled;
    const releasedPending =
      args.releasePending === true ? releasePendingHolds(entry, args.enabled !== false) : 0;
    if (!entry.enabled) {
      wakeHitWaiters(entry, "disabled");
    } else if (entry.remainingTimes === 0 && typeof args.enabled === "boolean") {
      entry.remainingTimes = entry.config.times;
      entry.sequenceIndex = 0;
    }
    return completeOutcome(
      textResult(
        JSON.stringify({
          ruleId: entry.id,
          enabled: entry.enabled,
          remainingTimes: entry.remainingTimes,
          releasedPending,
          ...(releasedPending > 0 ? { releasedPendingTo: args.enabled === false ? "network" : "mock" } : {}),
        }),
      ),
    );
  }
  if (tool === "clear_mocks") {
    if (typeof args.ruleId === "string" && opts?.explicitPageTarget && page) {
      const hit = bucket.findMockEntry(args.ruleId);
      if (hit && hit.ownerScope === "page" && hit.entry.page !== page) {
        return completeOutcome(
          textResult(
            buildPageMismatchError(
              opts.targetPageId ?? String(args.pageId ?? ""),
              buildTargetIdentity(hit.entry.page, hit.entry.pageId, hit.ps.pageTitle),
            ),
            true,
          ),
        );
      }
    }
    const clearPage = !args.ruleId && opts?.explicitPageTarget ? page : undefined;
    const targetSessions = clearPage
      ? [bucket.sessionFor(clearPage)].filter((s): s is PageRuntimeSession => Boolean(s))
      : bucket.allPageSessions();
    const hadPolicy = clearPage
      ? targetSessions.some(
          (ps) => ps.pageUnmatchedPolicyOverride !== undefined || ps.pageUnmatchedPolicyExplicit === true,
        )
      : bucket.sessionUnmatchedPolicy !== undefined ||
        bucket.sessionUnmatchedPolicyExplicit === true ||
        targetSessions.some(
          (ps) => ps.pageUnmatchedPolicyOverride !== undefined || ps.pageUnmatchedPolicyExplicit === true,
        );
    const result = await clearMockRoutes(bucket, {
      ...(typeof args.ruleId === "string" ? { ruleId: args.ruleId } : {}),
      ...(clearPage ? { page: clearPage } : {}),
    });
    log.info("browser", "mock routes cleared", { sessionId, ...result });
    if (result.cleared === 0) {
      if (!args.ruleId && hadPolicy) {
        return completeOutcome(
          textResult(
            JSON.stringify({
              cleared: 0,
              unmatchedPolicy: clearPage
                ? resolveEffectiveUnmatchedPolicy(bucket, bucket.sessionFor(clearPage))
                : "passthrough",
              message: L("已重置 Mock 未命中防护策略（0 条规则）", "Reset mock unmatched guard (0 rules)"),
            }),
          ),
        );
      }
      if (!args.ruleId) {
        return completeOutcome(textResult(L("已清除 0 个 Mock 规则", "Cleared 0 mock rules")));
      }
      return completeOutcome(
        textResult(
          L(`未找到 Mock 规则：${String(args.ruleId ?? "")}`, `Mock rule not found: ${String(args.ruleId ?? "")}`),
          true,
        ),
      );
    }
    const skipped =
      result.skippedClosed > 0
        ? L(`，${result.skippedClosed} 个页面已关闭`, `, ${result.skippedClosed} page(s) closed`)
        : "";
    const released =
      (result.releasedPendingToNetwork ?? 0) > 0
        ? L(
            `，${result.releasedPendingToNetwork} 个挂起请求已放回真实网络`,
            `, ${result.releasedPendingToNetwork} pending request(s) released to real network`,
          )
        : "";
    if (result.failed > 0) {
      return completeOutcome(
        textResult(
          L(
            `已清除 ${result.cleared} 个 Mock 规则，${result.failed} 个页面路由反注册失败（规则已失效，可重试）${skipped}${released}`,
            `Cleared ${result.cleared} mock rule(s); ${result.failed} page route unregistrations failed (rules disabled, retryable)${skipped}${released}`,
          ),
          true,
        ),
      );
    }
    return completeOutcome(
      textResult(
        L(
          `已清除 ${result.cleared} 个 Mock 规则${skipped}${released}`,
          `Cleared ${result.cleared} mock rule(s)${skipped}${released}`,
        ),
      ),
    );
  }

  const parsed = parseMockRouteArgs(args);
  if (!parsed.ok) return completeOutcome(textResult(parsed.error, true));
  if (!page) {
    return completeOutcome(textResult(L("mock_route 需要活动页面", "mock_route requires an active page"), true));
  }
  const ps = bucket.ensurePageSession(page, opts?.targetPageId);

  if (parsed.value.policyOnly && parsed.value.unmatchedPolicy !== undefined) {
    const nextPolicy = parsed.value.unmatchedPolicy;
    const isPagePolicy = opts?.explicitPageTarget === true || parsed.value.scope === "page";
    if (nextPolicy !== "passthrough") {
      const sessionEpochBefore = bucket.sessionMockResetEpoch;
      const epochBefore = combinedEpoch(bucket, ps);
      const installed = isPagePolicy
        ? await (async () => {
            const rt = await installRuntimeForPage(bucket, ps);
            return rt ? { ok: true as const, sessions: [ps], primaryRt: rt } : { ok: false as const, sessions: [] as PageRuntimeSession[] };
          })()
        : await installRuntimeForAllLivePages(bucket, ps);
      if (
        !installed.ok ||
        bucket.sessionMockResetEpoch !== sessionEpochBefore ||
        combinedEpoch(bucket, ps) !== epochBefore ||
        !ps.mockRuntime ||
        (!opts?.explicitPageTarget && bucket.activePage() && bucket.activePage() !== page) ||
        page.isClosed() ||
        !isCurrent()
      ) {
        for (const s of installed.sessions) {
          await dropRuntimeIfUnusedForPage(bucket, s);
        }
        await dropRuntimeIfUnusedForPage(bucket, ps);
        return completeOutcome(
          textResult(
            L(
              "设置 Mock 未命中防护失败：页面已关闭、已切换或路由注册被拒绝",
              "Failed to enable unmatched mock guard: page closed, switched, or route install rejected",
            ),
            true,
          ),
        );
      }
      if (isPagePolicy) {
        ps.pageUnmatchedPolicyOverride = nextPolicy;
        ps.pageUnmatchedPolicyExplicit = true;
      } else {
        bucket.sessionUnmatchedPolicy = nextPolicy;
        bucket.sessionUnmatchedPolicyExplicit = true;
      }
    } else if (isPagePolicy) {
      ps.pageUnmatchedPolicyOverride = undefined;
      ps.pageUnmatchedPolicyExplicit = true;
      await dropRuntimeIfUnusedForPage(bucket, ps);
    } else {
      bucket.sessionUnmatchedPolicy = undefined;
      bucket.sessionUnmatchedPolicyExplicit = true;
      for (const s of bucket.allPageSessions()) {
        await dropRuntimeIfUnusedForPage(bucket, s);
      }
    }
    return completeOutcome(
      textResult(
        JSON.stringify({
          ok: true,
          scope: isPagePolicy ? "page" : "session",
          ...(isPagePolicy && ps.pageId ? { pageId: ps.pageId } : {}),
          unmatchedPolicy: nextPolicy,
          message: L(
            `已更新 Mock 未命中防护策略：${nextPolicy}`,
            `Updated mock unmatched guard: ${nextPolicy}`,
          ),
        }),
      ),
    );
  }

  const { urlPattern, matcher, config, scope, waitForHit, timeoutMs } = parsed.value;
  for (const step of config.steps) {
    if (!step.bodyPath) continue;
    if (!readBodyPath) {
      return completeOutcome(
        textResult(
          L(
            "当前宿主未配置本地 Mock 文件读取准入，无法使用 bodyPath",
            "Local mock file admission is not configured on this host; bodyPath is unavailable",
          ),
          true,
        ),
      );
    }
    const loaded = readBodyPath(step.bodyPath);
    if (!loaded.ok) return completeOutcome(textResult(loaded.error, true));
    const bodyErr = validateLoadedMockBody(step.headers, loaded.buffer, MOCK_ROUTE_LIMITS.bodyMaxBytes);
    if (bodyErr) {
      return completeOutcome(textResult(bodyErr, true));
    }
    step.bodyBase64 = loaded.buffer.toString("base64");
    delete step.bodyPath;
  }

  pruneClosedPageMocks(bucket);
  const conflictCheck = checkMockConflictPolicy(
    parsed.value.conflictPolicy,
    bucket.allMockEntries(scope === "session" ? undefined : page),
    {
      ruleId: parsed.value.ruleId,
      urlPattern,
      matcher,
      method: config.match.method,
      resourceType: config.match.resourceType,
      scope,
      page,
    },
  );
  if (!conflictCheck.ok) {
    return completeOutcome(textResult(conflictCheck.error, true));
  }
  const bodyBytes = mockConfigBodyBytes(config);
  const owner: MockRuleOwner =
    scope === "session"
      ? { scope: "session" }
      : { scope: "page", page, ...(ps.pageId ? { pageId: ps.pageId } : {}) };

  // 同步非 await 预留全会话额度（≤50 条 / ≤8 MiB / 全局 ruleId 唯一 / 共享单调 createdSeq）
  const reserved = bucket.mockRegistry.reserve([
    {
      ...(parsed.value.ruleId ? { ruleId: parsed.value.ruleId } : {}),
      owner,
      bodyBytes,
      allowSameOwnerReplace: true,
    },
  ]);
  if (!reserved.ok) {
    return completeOutcome(textResult(reserved.error, true));
  }
  const { reservation } = reserved;
  const reservedItem = reservation.items[0]!;

  const sessionEpochBefore = bucket.sessionMockResetEpoch;
  const epochBefore = combinedEpoch(bucket, ps);
  const installed =
    scope === "session"
      ? await installRuntimeForAllLivePages(bucket, ps)
      : await (async () => {
          const rt = await installRuntimeForPage(bucket, ps);
          return rt ? { ok: true as const, sessions: [ps] } : { ok: false as const, sessions: [] as PageRuntimeSession[] };
        })();
  if (!installed.ok) {
    reservation.rollback();
    for (const s of installed.sessions) {
      await dropRuntimeIfUnusedForPage(bucket, s);
    }
    return completeOutcome(
      textResult(
        L(
          "注册 Mock 路由失败：页面已关闭或路由注册被拒绝；原规则未改动",
          "Failed to register mock route: page closed or registration rejected; existing rules unchanged",
        ),
        true,
      ),
    );
  }
  if (
    bucket.sessionMockResetEpoch !== sessionEpochBefore ||
    combinedEpoch(bucket, ps) !== epochBefore ||
    !ps.mockRuntime ||
    (!opts?.explicitPageTarget && bucket.activePage() && bucket.activePage() !== page) ||
    page.isClosed() ||
    !isCurrent()
  ) {
    reservation.rollback();
    for (const s of installed.sessions) {
      await dropRuntimeIfUnusedForPage(bucket, s);
    }
    await dropRuntimeIfUnusedForPage(bucket, ps);
    return completeOutcome(
      textResult(
        L("会话或页面已变化，新 Mock 路由未保留", "Session or page changed; new mock route not kept"),
        true,
      ),
    );
  }

  reservation.commit();
  const targetList = scope === "session" ? bucket.sessionMocks : ps.pageMocks;
  const staleIdx = targetList.findIndex((item) => item.id === reservedItem.ruleId);
  if (staleIdx >= 0) {
    targetList[staleIdx]!.active = false;
    wakeHitWaiters(targetList[staleIdx]!, "replaced");
    targetList.splice(staleIdx, 1);
    for (const s of scope === "session" ? bucket.allPageSessions() : [ps]) {
      if (s.mockMethodMismatches?.length) {
        const rest = s.mockMethodMismatches.filter((m) => m.ruleId !== reservedItem.ruleId);
        s.mockMethodMismatches = rest.length > 0 ? rest : undefined;
      }
    }
  }

  const entry: MockRouteEntry = {
    id: reservedItem.ruleId,
    page,
    ...(ps.pageId ? { pageId: ps.pageId } : {}),
    scope,
    createdSeq: reservedItem.createdSeq,
    urlPattern,
    matcher,
    config,
    active: true,
    enabled: true,
    hitCount: 0,
    sequenceIndex: 0,
    bodyBytes,
    ...(config.times !== undefined ? { remainingTimes: config.times } : {}),
  };
  targetList.push(entry);
  ps.droppedPageMockCount = undefined;
  ps.droppedPageMockIds = undefined;
  ps.expiredPageMocks = undefined;

  if (parsed.value.unmatchedPolicy !== undefined) {
    const normalized =
      parsed.value.unmatchedPolicy === "passthrough" ? undefined : parsed.value.unmatchedPolicy;
    if (scope === "page") {
      ps.pageUnmatchedPolicyOverride = normalized;
      ps.pageUnmatchedPolicyExplicit = true;
      if (normalized === undefined) {
        await dropRuntimeIfUnusedForPage(bucket, ps);
      }
    } else {
      bucket.sessionUnmatchedPolicy = normalized;
      bucket.sessionUnmatchedPolicyExplicit = true;
      if (normalized === undefined) {
        for (const s of bucket.allPageSessions()) {
          await dropRuntimeIfUnusedForPage(bucket, s);
        }
      }
    }
  }

  const policyReceipt = mockPolicyReceipt(bucket, ps);
  log.info("browser", "mock route registered", {
    sessionId,
    ruleId: entry.id,
    scope,
    patternChars: urlPattern.length,
    steps: config.steps.length,
    fetchReal: config.fetchReal,
    times: config.times,
  });

  const buildRegisterResult = (timedOut: boolean, cancelledReason?: string): PageToolResult => {
    const liveEntries = bucket.allMockEntries(page);
    const shadows = detectShadowedMockRules(liveEntries, mockRuleSpecificity, bucket, page);
    const selfShadow = shadows.get(entry.id);
    const shadowedOthers = [...shadows.values()].filter((w) => w.shadowedBy === entry.id);
    const warnings = [...(selfShadow ? [selfShadow] : []), ...shadowedOthers];
    return textResult(
      JSON.stringify({
        ruleId: entry.id,
        urlPattern: formatMockPattern(urlPattern),
        scope,
        ...(scope === "page" && ps.pageId ? { pageId: ps.pageId } : {}),
        scopeExpiresOn: scope === "session" ? "session" : "active-page-switch-or-page-close-or-cross-origin-or-reset",
        priority: config.priority ?? 0,
        unmatchedPolicy: policyReceipt.policy,
        unmatchedPolicySource: policyReceipt.source,
        steps: config.steps.length,
        specificity: mockRuleSpecificity(entry),
        ...(config.times !== undefined ? { times: config.times, remainingTimes: entry.remainingTimes } : {}),
        hitCount: entry.hitCount,
        ...(waitForHit ? { matched: entry.hitCount > 0, timedOut } : {}),
        ...(cancelledReason ? { cancelledReason } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(conflictCheck.warnings.length > 0 ? { conflictWarnings: conflictCheck.warnings } : {}),
        ...(scope === "page"
          ? {
              scopeNote: L(
                "默认 scope='page' 绑定当前标签页（切活动页 select_page/new_page、关页、跨源导航或重置时失效，显式 pageId 并行操作与同源跨进程重建自动保留）；跨标签页拦截请传 scope:'session'",
                "Default scope='page' is bound to the current tab (expires on active-page switch via select_page/new_page, page close, cross-origin navigation, or reset; preserved across explicit pageId parallel calls and same-origin process swaps); pass scope:'session' for cross-tab mocking",
              ),
            }
          : {}),
        message: L(
          `已注册 Mock 规则 ${entry.id}：${formatMockPattern(urlPattern)}（steps: ${config.steps.length}，scope: ${scope}）；${policyReceipt.message}`,
          `Registered mock rule ${entry.id}: ${formatMockPattern(urlPattern)} (steps: ${config.steps.length}, scope: ${scope}); ${policyReceipt.message}`,
        ),
      }),
    );
  };

  if (!waitForHit) {
    return completeOutcome(buildRegisterResult(false));
  }

  // Phase 1 锁内同步登记 waiter，捕获 Phase 1 → Phase 2 间隙内可能发生的命中/禁用/替换/关闭，绝不丢唤醒。
  const budget = timeoutMs ?? 10_000;
  const signal = opts?.signal;
  let earlyReason: "hit" | "disabled" | "closed" | "replaced" | undefined;
  let wakeResume: ((reason: "hit" | "disabled" | "closed" | "replaced") => void) | undefined;
  const waiters = (entry.hitWaiters ??= new Set());
  const onWaitEvent = (reason: "hit" | "disabled" | "closed" | "replaced"): void => {
    if (wakeResume) {
      wakeResume(reason);
    } else if (earlyReason === undefined) {
      earlyReason = reason;
    }
  };
  waiters.add(onWaitEvent);

  return deferredOutcome(async () => {
    let timedOut = false;
    let cancelledReason: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      if (earlyReason !== undefined) {
        if (earlyReason !== "hit" && entry.hitCount === 0) cancelledReason = earlyReason;
      } else if (signal?.aborted) {
        if (entry.hitCount === 0) cancelledReason = "aborted";
      } else if (!isCurrent()) {
        if (entry.hitCount === 0) cancelledReason = "closed";
      } else if (entry.hitCount === 0 && entry.active && entry.enabled) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = (
            reason: "hit" | "disabled" | "closed" | "replaced" | "aborted" | "timeout",
          ): void => {
            if (settled) return;
            settled = true;
            if (reason === "timeout") timedOut = entry.hitCount === 0;
            else if (reason !== "hit" && entry.hitCount === 0) cancelledReason = reason;
            resolve();
          };
          wakeResume = finish;
          timer = setTimeout(() => finish("timeout"), budget);
          if (signal) {
            onAbort = () => finish("aborted");
            signal.addEventListener("abort", onAbort, { once: true });
            if (signal.aborted) onAbort();
          }
        });
      }
    } finally {
      wakeResume = undefined;
      waiters.delete(onWaitEvent);
      if (timer !== undefined) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
    return buildRegisterResult(timedOut, cancelledReason);
  });
}

/** 兼容直调单测的扁平包装（管线严禁调用本包装，必须调用 `runMockToolOutcome`）。 */
export async function runMockTool(
  sessionId: string,
  bucket: SessionBucket,
  page: Page | undefined,
  tool: string,
  args: Record<string, unknown>,
  isCurrent: () => boolean,
  readBodyPath?: MockBodyPathReader,
  opts?: { targetPageId?: string; explicitPageTarget?: boolean; signal?: AbortSignal },
): Promise<PageToolResult> {
  const outcome = await runMockToolOutcome(
    sessionId,
    bucket,
    page,
    tool,
    args,
    isCurrent,
    readBodyPath,
    opts,
  );
  return outcome.kind === "complete" ? outcome.result : outcome.resume();
}

async function runMockBatchTool(
  sessionId: string,
  bucket: SessionBucket,
  page: Page | undefined,
  args: Record<string, unknown>,
  isCurrent: () => boolean,
  readBodyPath?: MockBodyPathReader,
  opts?: { targetPageId?: string; explicitPageTarget?: boolean },
): Promise<PageToolResult> {
  const invalid = validateMockRouteArgs(args);
  if (invalid) return textResult(invalid, true);
  if (!page) return textResult(L("mock_route 需要活动页面", "mock_route requires an active page"), true);
  const ps = bucket.ensurePageSession(page, opts?.targetPageId);
  const batch = args.batch as Record<string, unknown>[];
  const results: Array<Record<string, unknown>> = [];
  let completed = 0;
  let failure: string | undefined;
  for (let index = 0; index < batch.length; index++) {
    if (!isCurrent()) {
      failure = L(
        "会话或页面已变化，剩余 Mock 规则未注册",
        "Session or page changed; remaining mock rules were not registered",
      );
      break;
    }
    const outcome = await runMockToolOutcome(
      sessionId,
      bucket,
      page,
      "mock_route",
      batch[index]!,
      isCurrent,
      readBodyPath,
      opts,
    );
    const result = outcome.kind === "complete" ? outcome.result : await outcome.resume();
    const first = result.content.find((item) => item.type === "text");
    const text = first?.type === "text" ? first.text : L("执行失败", "Execution failed");
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text) as unknown;
      payload =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : { message: text };
    } catch {
      payload = { message: text };
    }
    results.push({ index, ok: !result.isError, ...payload });
    if (result.isError) {
      failure = L(`batch[${index}] 注册失败：${text}`, `batch[${index}] registration failed: ${text}`);
      break;
    }
    completed++;
  }
  const unattempted = batch.length - results.length;
  const registeredRuleIds = results
    .filter((entry) => entry.ok === true && typeof entry.ruleId === "string")
    .map((entry) => entry.ruleId);
  if (failure) {
    const failedIndex = results.findIndex((entry) => entry.ok === false);
    return textResult(
      JSON.stringify(
        {
          batchCount: batch.length,
          completed,
          failed: 1,
          ...(failedIndex >= 0 ? { failedIndex } : {}),
          unattempted,
          partialFailure: completed > 0,
          registeredRuleIds,
          results,
          error: failure,
        },
        null,
        2,
      ),
      true,
    );
  }
  const policyReceipt = mockPolicyReceipt(bucket, ps);
  return textResult(
    JSON.stringify(
      {
        batchCount: batch.length,
        completed,
        failed: 0,
        unattempted: 0,
        ...(opts?.explicitPageTarget && ps.pageId ? { pageId: ps.pageId } : {}),
        unmatchedPolicy: policyReceipt.policy,
        unmatchedPolicySource: policyReceipt.source,
        ruleIds: registeredRuleIds,
        results,
        message: L(
          `已批量注册 ${completed} 个 Mock 规则；${policyReceipt.message}`,
          `Batch registered ${completed} mock rule(s); ${policyReceipt.message}`,
        ),
      },
      null,
      2,
    ),
  );
}
