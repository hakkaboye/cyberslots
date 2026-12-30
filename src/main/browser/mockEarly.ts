/**
 * Mock 工具的无页面早退与 unmatchedPolicy 回执（Step 2.1 迁至 SessionBucket / PageRuntimeSession）。
 */
import type { Page } from "playwright-core";

import { L } from "../i18n";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import { resolveUnmatchedPolicySource, type SessionBucket } from "./sessionBucket";
import { textResult, type PageToolResult } from "./toolResult";

export function mockPolicyReceipt(
  bucket: SessionBucket,
  ps?: PageRuntimeSession,
): {
  policy: string;
  source: "explicit" | "implicit" | "default";
  message: string;
} {
  const { policy, source } = resolveUnmatchedPolicySource(bucket, ps);
  const message =
    source === "implicit"
      ? L(
          "未命中防护：隐式 block-writes（未命中写请求以 499 本地阻断）",
          "Unmatched guard: implicit block-writes (unmatched writes are blocked locally with 499)",
        )
      : L(`未命中防护：unmatchedPolicy=${policy}`, `Unmatched guard: unmatchedPolicy=${policy}`);
  return { policy, source, message };
}

function hasAnyPageMockState(bucket: SessionBucket, targetPage?: Page): boolean {
  const sessions = targetPage
    ? [bucket.sessionFor(targetPage)].filter((s): s is PageRuntimeSession => Boolean(s))
    : bucket.allPageSessions();
  for (const ps of sessions) {
    if (
      ps.pageMocks.length > 0 ||
      ps.mockRuntime !== undefined ||
      ps.pageUnmatchedPolicyOverride !== undefined ||
      ps.pageUnmatchedPolicyExplicit === true ||
      Boolean(ps.droppedPageMockIds?.length) ||
      Boolean(ps.expiredPageMocks?.length) ||
      Boolean(ps.mockBlockedRequests?.length) ||
      Boolean(ps.mockMethodMismatches?.length) ||
      Boolean(ps.mockUnmatchedPassthroughCount)
    ) {
      return true;
    }
  }
  return false;
}

/** 可早退的 mock 工具（不建页、不 ensure、不弹审批）：`list_mocks` / 空清除 / 未命中规则。 */
export function earlyMockToolResult(
  tool: string,
  bucket: SessionBucket | undefined,
  args: Record<string, unknown>,
  listMockRoutes: (bucket: SessionBucket | undefined, targetPage?: Page) => PageToolResult,
  targetPage?: Page,
): PageToolResult | undefined {
  if (tool === "list_mocks") return listMockRoutes(bucket, targetPage);
  if (tool === "clear_mocks") {
    const ruleId = typeof args.ruleId === "string" ? args.ruleId : undefined;
    if (ruleId) {
      if (!bucket?.findMockEntry(ruleId)) {
        return textResult(
          L(`未找到 Mock 规则：${ruleId}`, `Mock rule not found: ${ruleId}`),
          true,
        );
      }
      return undefined;
    }
    if (!bucket) {
      return textResult(L("已清除 0 个 Mock 规则", "Cleared 0 mock rules"));
    }
    if (targetPage) {
      if (!hasAnyPageMockState(bucket, targetPage)) {
        return textResult(L("已清除 0 个 Mock 规则", "Cleared 0 mock rules"));
      }
      return undefined;
    }
    if (
      bucket.sessionMocks.length === 0 &&
      !bucket.sessionUnmatchedPolicy &&
      bucket.sessionUnmatchedPolicyExplicit !== true &&
      !hasAnyPageMockState(bucket)
    ) {
      return textResult(L("已清除 0 个 Mock 规则", "Cleared 0 mock rules"));
    }
    return undefined;
  }
  if (tool === "set_mock_enabled") {
    const ruleId = typeof args.ruleId === "string" ? args.ruleId : "";
    const hit = bucket?.findMockEntry(ruleId);
    if (!hit || (hit.ownerScope === "page" && hit.entry.page.isClosed())) {
      return textResult(
        L(`未找到 Mock 规则：${ruleId}`, `Mock rule not found: ${ruleId}`),
        true,
      );
    }
  }
  return undefined;
}
