/**
 * spaRouteNav —— `navigate_page({ routeMode: "spa" })` 同源 best-effort SPA 软导航叶子（Step 3.2）。
 *
 * 严格语义：
 * - 仅允许同源 `http(s)` URL，跨源或非 `http(s)` 当前页一律 fail-closed 返回 `SPA_CROSS_ORIGIN_FORBIDDEN`；
 * - 显式定位为 best-effort 软路由（不等价于真实文档导航）：
 *   - 同路径仅 hash 变化（HashRouter）修改 `location.hash` 并触发 `hashchange`/`popstate`；
 *   - 路径或查询变化（BrowserRouter）调用 `history.pushState` 并派发 `PopStateEvent`；
 * - 通过 `settleDomQuiet` 与前后 DOM 摘要比对观测页面是否实际响应路由变更，未观察到 DOM 变化时
 *   返回明确提示（不伪装真实整页导航），引导改用 `wait_for` 或常规 `navigate_page`。
 */

import type { Page } from "playwright-core";

import { L } from "../i18n";
import { sanitizeTargetUrl } from "./actionTargetEcho";
import { BUDGET } from "./budget";
import { actionConfirmationText } from "./actionScope";
import { errorEnvelopeResult } from "./errorEnvelope";
import { invokePageFn } from "./pageEval";
import { textResult, type PageToolResult } from "./toolResult";

export interface SpaNavHost {
  readonly pageId?: string;
  scopedRun: (fn: () => Promise<void>) => Promise<void>;
  settleDomQuiet: (page: Page) => Promise<void>;
  refreshPageInfo: () => Promise<void>;
  getPageTitle: () => string | undefined;
  outcomeSuffix: () => string;
  clearSnapshotCaches?: () => void;
}

interface SpaPushOutcome {
  ok: boolean;
  reason?: string;
  mode?: "hash" | "history";
  beforeHref?: string;
  afterHref?: string;
  beforeSig?: string;
}

function parseHttpUrl(raw: string): URL | undefined {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    return u;
  } catch {
    return undefined;
  }
}

export async function runSpaSoftNavigation(
  h: SpaNavHost,
  page: Page,
  targetUrl: string,
): Promise<PageToolResult> {
  const currentRaw = typeof page.url === "function" ? page.url() : "";
  const cur = parseHttpUrl(currentRaw);
  const tgt = parseHttpUrl(targetUrl);
  if (!tgt) {
    return errorEnvelopeResult({
      errorCode: "SPA_INVALID_URL",
      category: "navigation",
      recoverable: true,
      pageId: h.pageId,
      url: sanitizeTargetUrl(currentRaw),
      error: L(
        "routeMode='spa' 仅支持 http(s) 同源 URL",
        "routeMode='spa' only supports same-origin http(s) URLs",
      ),
    });
  }
  if (!cur || cur.origin !== tgt.origin) {
    return errorEnvelopeResult({
      errorCode: "SPA_CROSS_ORIGIN_FORBIDDEN",
      category: "navigation",
      recoverable: true,
      pageId: h.pageId,
      url: sanitizeTargetUrl(currentRaw),
      error: L(
        `routeMode='spa' 拒绝跨源软导航（当前 ${cur?.origin ?? "非 http(s)"} ≠ 目标 ${tgt.origin}）；跨源请使用默认 document 导航`,
        `routeMode='spa' refused cross-origin soft navigation (current ${cur?.origin ?? "non-http(s)"} != target ${tgt.origin}); use standard document navigation for cross-origin URLs`,
      ),
      extra: {
        currentOrigin: cur?.origin ?? null,
        targetOrigin: tgt.origin,
      },
    });
  }

  const hashOnly = cur.pathname === tgt.pathname && cur.search === tgt.search && cur.hash !== tgt.hash;
  if (cur.href === tgt.href) {
    const safeUrl = sanitizeTargetUrl(cur.href);
    const pageIdNote = h.pageId ? ` pageId=${h.pageId}` : "";
    const spaMeta = JSON.stringify({
      routeMode: "spa",
      bestEffort: true,
      channel: "noop",
      domMutated: false,
      alreadyAtTarget: true,
    });
    return textResult(
      L(
        `已在目标 SPA 路由 ${safeUrl}${pageIdNote}，未重复压入历史记录 [spa=${spaMeta}]`,
        `Already at target SPA route ${safeUrl}${pageIdNote}; skipped duplicate pushState [spa=${spaMeta}]`,
      ),
    );
  }
  const relPath = `${tgt.pathname}${tgt.search}${tgt.hash}`;
  let pushRes: SpaPushOutcome | undefined;

  await h.scopedRun(async () => {
    pushRes = await invokePageFn<SpaPushOutcome>(
      page,
      `({ relPath, hashOnly }) => {
        const snapSig = () => {
          const body = document.body;
          const text = body ? (body.innerText || body.textContent || "").slice(0, 400) : "";
          const count = document.querySelectorAll ? document.querySelectorAll("*").length : 0;
          return document.title + "|" + count + "|" + text;
        };
        const beforeHref = location.href;
        const beforeSig = snapSig();
        try {
          // 统一使用 history.pushState(history.state, ...) 保留现有路由状态并避免
          // location.hash 与手工 dispatchEvent 双重派发 hashchange/popstate。
          const prevState = history.state;
          history.pushState(prevState, "", relPath);
          if (hashOnly) {
            try {
              window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL: beforeHref, newURL: location.href }));
            } catch {
              window.dispatchEvent(new Event("hashchange"));
            }
          }
          window.dispatchEvent(new PopStateEvent("popstate", { state: prevState }));
          return {
            ok: true,
            mode: hashOnly ? "hash" : "history",
            beforeHref,
            afterHref: location.href,
            beforeSig,
          };
        } catch (err) {
          return { ok: false, reason: String(err && err.message ? err.message : err) };
        }
      }`,
      { relPath, hashOnly },
    );
  });

  if (!pushRes?.ok) {
    return errorEnvelopeResult({
      errorCode: "SPA_NAVIGATION_FAILED",
      category: "navigation",
      recoverable: true,
      pageId: h.pageId,
      url: sanitizeTargetUrl(currentRaw),
      error: L(
        `SPA 软导航失败：${pushRes?.reason ?? "unknown"}`,
        `SPA soft navigation failed: ${pushRes?.reason ?? "unknown"}`,
      ),
    });
  }

  await h.settleDomQuiet(page);
  const afterSig = await invokePageFn<string>(
    page,
    `() => {
      const body = document.body;
      const text = body ? (body.innerText || body.textContent || "").slice(0, 400) : "";
      const count = document.querySelectorAll ? document.querySelectorAll("*").length : 0;
      return document.title + "|" + count + "|" + text;
    }`,
  ).catch(() => pushRes?.beforeSig ?? "");

  await h.refreshPageInfo();
  h.clearSnapshotCaches?.();

  const domMutated = afterSig !== pushRes.beforeSig;
  const safeUrl = sanitizeTargetUrl(pushRes.afterHref ?? (typeof page.url === "function" ? page.url() : targetUrl));
  const pageIdNote = h.pageId ? ` pageId=${h.pageId}` : "";
  const spaMeta = JSON.stringify({
    routeMode: "spa",
    bestEffort: true,
    channel: pushRes.mode ?? "history",
    domMutated,
    ...(!domMutated
      ? {
          warning:
            "No DOM change observed after pushState/popstate; the app router may not react to synthetic popstate — verify with wait_for or use default document navigation.",
        }
      : {}),
  });
  const confirmBody = L(
    `已执行 SPA 软导航到 ${safeUrl}${pageIdNote} [spa=${spaMeta}]`,
    `Performed best-effort SPA navigation to ${safeUrl}${pageIdNote} [spa=${spaMeta}]`,
  );
  return textResult(
    actionConfirmationText(confirmBody, h.outcomeSuffix(), BUDGET.confirmMaxChars),
  );
}
