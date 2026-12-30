/**
 * mockEarlyRouter —— `list_mocks` / `set_mock_enabled` / `clear_mocks` 带显式 `pageId` 的早退路由（Step 2.2）。
 *
 * 边界：
 * - `mock_route` 严禁进入本路由（恒走完整审批 + 写屏障）；
 * - 传入 `pageId` 时先经 `PageLedger`（`lookupExistingPageTarget`）校验归属/失效/墓碑，
 *   再检查 `ruleId` 页归属（他页 page-scoped 规则返回 `PAGE_TARGET_MISMATCH`），
 *   绝不修改 `selectedPageId` 或在未授权时误操他页。
 */

import type { Page } from "playwright-core";

import { L } from "../i18n";
import { buildPageMismatchError, buildTargetIdentity } from "./actionTargetEcho";
import { earlyMockToolResult } from "./mockEarly";
import type { BrowserHostLike } from "./hostTypes";
import type { PageLedger } from "./pageIdentity";
import { lookupExistingPageTarget } from "./pageTargetRouter";
import type { SessionBucket } from "./sessionBucket";
import { textResult, type PageToolResult } from "./toolResult";

export interface MockEarlyRouterHost {
  readonly host: BrowserHostLike;
  readonly ledger: PageLedger;
  readonly pages: Map<string, SessionBucket>;
}

export function routeEarlyMockTool(
  routerHost: MockEarlyRouterHost,
  sessionId: string,
  tool: string,
  bucket: SessionBucket | undefined,
  args: Record<string, unknown>,
  listMockRoutes: (bucket: SessionBucket | undefined, targetPage?: Page) => PageToolResult,
): PageToolResult | undefined {
  if (tool === "mock_route") return undefined;
  const reqPageId = typeof args.pageId === "string" ? args.pageId.trim() : "";
  if (!reqPageId) {
    return earlyMockToolResult(tool, bucket, args, listMockRoutes);
  }
  const lookup = lookupExistingPageTarget(routerHost, sessionId, reqPageId);
  if (lookup.kind === "error") return lookup.result;
  // 冻结/休眠内置页留给后续 preparePageTarget 走标准解冻重放链
  if (lookup.kind === "needs-prepare") return undefined;

  const targetPage = lookup.page;
  if (tool === "list_mocks") {
    return listMockRoutes(bucket, targetPage);
  }

  const ruleId = typeof args.ruleId === "string" ? args.ruleId : undefined;
  if ((tool === "set_mock_enabled" || tool === "clear_mocks") && ruleId) {
    const hit = bucket?.findMockEntry(ruleId);
    if (!hit || (hit.ownerScope === "page" && hit.entry.page.isClosed())) {
      return textResult(
        L(`未找到 Mock 规则：${ruleId}`, `Mock rule not found: ${ruleId}`),
        true,
      );
    }
    if (hit.ownerScope === "page" && hit.entry.page !== targetPage) {
      const actualId = hit.entry.pageId ?? routerHost.ledger.idOf(hit.entry.page);
      const actualTitle = bucket?.sessionFor(hit.entry.page)?.pageTitle;
      return textResult(
        buildPageMismatchError(
          reqPageId,
          buildTargetIdentity(hit.entry.page, actualId, actualTitle),
        ),
        true,
      );
    }
    return undefined;
  }

  return earlyMockToolResult(tool, bucket, args, listMockRoutes, targetPage);
}
