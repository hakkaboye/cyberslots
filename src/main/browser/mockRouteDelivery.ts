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
import { mergeHeaders, validateJsonBufferIfApplicable } from "./mockContinueHeaders";
import { MOCK_ROUTE_LIMITS } from "./mockRouteSpec";
import { readSafeRegularFileBytes } from "./uploadPath";

export type MockBodyPathReader = (
  rawPath: string,
) => { ok: true; buffer: Buffer } | { ok: false; error: string };

/**
 * 构造受路径准入保护的 `bodyPath` 安全读取器：
 * 准入前校验 + `open(O_RDONLY|O_NOFOLLOW)` + 打开后/读完后重跑 `admitPath`（复核祖先 symlink 与授权根未漂移）
 * + 前后 `fstat` 身份/体积比对 + 有界读取，且将分支独立于 `mockTools.ts` 之外。
 */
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
    const loaded = readSafeRegularFileBytes(
      verdict.realPath,
      MOCK_ROUTE_LIMITS.bodyMaxBytes,
      () => {
        const reVerdict = admitPath(rawPath);
        return reVerdict.ok && reVerdict.realPath === verdict.realPath;
      },
    );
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
        error: L("读取 Mock 本地文件失败：文件或祖先路径在读取期间发生替换或并发改写", "Failed to read mock local file: file or ancestor path changed during read"),
      };
    }
    return {
      ok: false,
      error: L(`读取 Mock 本地文件失败：${loaded.detail ?? "read-failed"}`, `Failed to read mock local file: ${loaded.detail ?? "read-failed"}`),
    };
  };
}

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
  return validateJsonBufferIfApplicable(headers, buffer);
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
