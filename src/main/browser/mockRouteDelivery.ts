/**
 * mockRouteDelivery —— `mock_route` 运行期投递与载荷校验 L3 辅助叶子（Step 3.3 Remediation）。
 *
 * 将 Playwright `Route` 运行期处理（`continueHeaders` 合并转发、real response 校验、
 * `bodyPath` 落盘读取后体积与 JSON 校验）独立于 L0 `mockContinueHeaders.ts`，
 * 保持 `toolSpec.ts` → `mockRouteSpec.ts` → `mockContinueHeaders.ts` 严格零处理器语义，
 * 并避免 `mockTools.ts` 增加分支。
 */

import type { Route } from "playwright-core";

import { L } from "../i18n";
import { mergeHeaders, validateJsonBodyIfApplicable } from "./mockContinueHeaders";

export function realResponseRejection(
  headers: Record<string, string>,
  maxBytes: number,
): string | undefined {
  const type = (headers["content-type"] ?? "").toLowerCase();
  if (type.includes("text/event-stream")) return "event-stream";
  const length = Number(headers["content-length"]);
  if (Number.isFinite(length) && length > maxBytes) return "too-large";
  return undefined;
}

/** 校验 `bodyPath` 加载后的体积上限与 JSON 合法性（当响应头声明 JSON 时）。 */
export function validateLoadedMockBody(
  headers: Record<string, string>,
  buffer: Buffer,
  maxBytes: number,
): string | undefined {
  if (buffer.byteLength > maxBytes) {
    return L(
      `bodyPath 文件大小（${buffer.byteLength} 字节）超过上限 ${maxBytes} 字节`,
      `bodyPath file size (${buffer.byteLength} bytes) exceeds limit ${maxBytes} bytes`,
    );
  }
  return validateJsonBodyIfApplicable(headers, buffer.toString("utf8"));
}

/**
 * 放行真实请求并合并注入 `continueHeaders`：
 * - 必须经 `req.allHeaders()` 保留完整浏览器请求头（含 Cookie/UA/Sec-*），失败时不降级到
 *   会剥离浏览器头的 `req.headers()`（fail-closed）；
 * - 过滤 HTTP/2 伪头（以 `:` 开头）避免 Playwright `route.continue({ headers })` 报错。
 */
export async function deliverContinueHeadersRoute(
  route: Route,
  continueHeaders: Record<string, string>,
): Promise<void> {
  const req = route.request();
  const rawBase =
    typeof req.allHeaders === "function" ? await req.allHeaders() : req.headers();
  const cleanBase: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawBase)) {
    if (!k.startsWith(":")) cleanBase[k] = v;
  }
  const merged = mergeHeaders(cleanBase, continueHeaders);
  await route.continue({ headers: merged });
}
