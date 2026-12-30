/**
 * debugWindowProjection —— 跨导航/跨端共享的调试窗口只读投影纯叶子（Step 2.4，守 D8 / D16）。
 *
 * 边界（D16）：
 * - 零领域依赖（不 import `src/main/browser` / `src/main/webbrowser` / `electron` / `playwright-core`）；
 * - 仅供 `get_console` / `get_network`（及未来内置/受管调试只读面板）复用同一投影口径，
 *   绝不另建第三套 `PageCollector`（采集层仍分别复用 `netCapture.ts` 与 `pwDebugCollector.ts`）。
 *
 * 三项核心不变量：
 * 1. **游标强上下文绑定**：`cursor` 摘要绑定 `(sessionId, pageId, navigationId, origin, filterHash)`，
 *    跨会话 / 跨页 / 跨导航 / 跨源 / 过滤条件变更一律 fail-closed 拒收（且 token 本身不回显明文 sessionId/origin）；
 * 2. **字段白名单与审批求交**：`fields` 先过工具白名单，再与 `includeBody` / `includeHeaders` 审批结果求交，
 *    未批准时即便请求 `fields: ["body", "reqHeaders"]` 也绝不绕过审批泄漏正文或请求头；
 * 3. **UTF-8 字节安全截断 + 脱离父串**：按 UTF-8 字节预算二分定位合法 UTF-16 边界（不劈裂多字节序列与
 *    UTF-16 代理对），并通过 `detachDisplayText` / `cutDetachedText` 切断 V8 ConsString/SlicedString 内存滞留。
 */

import { createHash } from "node:crypto";
import { cutDetachedText, detachDisplayText } from "@shared/text";

export const DEBUG_CURSOR_VERSION = 1;
export const DEBUG_MAX_FIELDS = 32;
export const DEBUG_MAX_CURSOR_CHARS = 512;
export const DEBUG_MIN_BODY_BYTES = 64;
export const DEBUG_MAX_BODY_BYTES = 65_536;

export const CONSOLE_PROJECTABLE_FIELDS = [
  "id",
  "navigationId",
  "fromPreviousDocument",
  "level",
  "text",
  "source",
  "sourceKind",
  "mappedSource",
  "mappedStack",
  "ts",
] as const;

export const NETWORK_PROJECTABLE_FIELDS = [
  "id",
  "navigationId",
  "fromPreviousDocument",
  "method",
  "url",
  "type",
  "status",
  "error",
  "reqHeaders",
  "resHeaders",
  "postData",
  "body",
  "bodyTruncated",
  "bodyUnavailable",
  "reqShape",
  "resShape",
  "resShapeUnavailable",
  "wsFrameCount",
  "wsCapturedFrameCount",
  "initiatorType",
  "initiatorSourceKind",
  "initiatorUrl",
  "timings",
  "mocked",
  "mockRuleId",
  "mockHitCount",
  "mockSequenceIndex",
  "unmatched",
  "blockedByMockPolicy",
  "ts",
] as const;

export const CONSOLE_PROJECTABLE_FIELD_SET: ReadonlySet<string> = new Set(CONSOLE_PROJECTABLE_FIELDS);
export const NETWORK_PROJECTABLE_FIELD_SET: ReadonlySet<string> = new Set(NETWORK_PROJECTABLE_FIELDS);

export interface DebugWindowCursorBinding {
  sessionId: string;
  pageId: string;
  navigationId: number;
  origin: string;
  filterHash: string;
}

export type DebugCursorErrorReason = "cursor-malformed" | "cursor-context-mismatch";

export type DebugCursorDecodeResult =
  | { ok: true; endOffset: number }
  | { ok: false; reason: DebugCursorErrorReason };

export type DebugWindowSliceResult<T> =
  | {
      ok: true;
      items: T[];
      total: number;
      returned: number;
      omitted: number;
      hasMore: boolean;
      nextCursor?: string;
    }
  | {
      ok: false;
      reason: DebugCursorErrorReason;
    };

export interface ProjectionApprovalGate {
  allowBody?: boolean;
  allowHeaders?: boolean;
}

export interface Utf8TruncateResult {
  text: string;
  truncated: boolean;
  originalBytes: number;
  keptBytes: number;
}

/** 从 URL 提取规范化 origin（纯函数，非法 URL 回落空串）。 */
export function normalizeProjectionOrigin(rawUrl: string | undefined): string {
  if (!rawUrl) return "";
  try {
    const u = new URL(rawUrl);
    if (u.origin && u.origin !== "null") return u.origin.toLowerCase();
    return `${u.protocol}//`.toLowerCase();
  } catch {
    return "";
  }
}

function canonicalValue(val: unknown): unknown {
  if (val === undefined) return undefined;
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map((item) => canonicalValue(item));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(val as Record<string, unknown>).sort()) {
    const v = canonicalValue((val as Record<string, unknown>)[key]);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

/** 计算稳定过滤条件指纹（键排序规范化 + SHA-256 前 16 hex）。 */
export function computeDebugFilterHash(filter: Record<string, unknown>): string {
  const normalized = JSON.stringify(canonicalValue(filter));
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

function bindingDigest(binding: DebugWindowCursorBinding): string {
  const canonical = JSON.stringify([
    binding.sessionId,
    binding.pageId,
    binding.navigationId,
    binding.origin,
    binding.filterHash,
  ]);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 20);
}

/** 编码不透明游标 token（不暴露明文 sessionId/origin/pageId，强绑定 5 元上下文摘要）。 */
export function encodeDebugWindowCursor(
  binding: DebugWindowCursorBinding,
  endOffset: number,
): string {
  const safeOffset = Math.max(0, Math.floor(endOffset));
  const payload = JSON.stringify({
    v: DEBUG_CURSOR_VERSION,
    o: safeOffset,
    h: bindingDigest(binding),
  });
  return Buffer.from(payload, "utf8").toString("base64url");
}

/** 解码并验证游标 token（格式非法或上下文摘要不符一律 fail-closed）。 */
export function decodeDebugWindowCursor(
  raw: string,
  binding: DebugWindowCursorBinding,
): DebugCursorDecodeResult {
  if (typeof raw !== "string" || !raw.trim() || raw.length > DEBUG_MAX_CURSOR_CHARS) {
    return { ok: false, reason: "cursor-malformed" };
  }
  let parsed: unknown;
  try {
    const decoded = Buffer.from(raw.trim(), "base64url").toString("utf8");
    parsed = JSON.parse(decoded);
  } catch {
    return { ok: false, reason: "cursor-malformed" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "cursor-malformed" };
  }
  const rec = parsed as Record<string, unknown>;
  if (
    rec.v !== DEBUG_CURSOR_VERSION ||
    typeof rec.o !== "number" ||
    !Number.isInteger(rec.o) ||
    rec.o < 0 ||
    typeof rec.h !== "string" ||
    !/^[0-9a-f]{20}$/.test(rec.h)
  ) {
    return { ok: false, reason: "cursor-malformed" };
  }
  if (rec.h !== bindingDigest(binding)) {
    return { ok: false, reason: "cursor-context-mismatch" };
  }
  return { ok: true, endOffset: rec.o };
}

/**
 * 调试缓冲向后翻页切片（默认无 cursor 时返回最新 `limit` 条，与既有语义 100% 一致；
 * 若还有更早条目则返回绑定 5 元上下文的 `nextCursor`，供调用方继续翻看历史窗口）。
 */
export function sliceDebugWindow<T>(
  items: readonly T[],
  opts: {
    limit: number;
    cursor?: string;
    binding: DebugWindowCursorBinding;
  },
): DebugWindowSliceResult<T> {
  const safeLimit = Math.max(1, Math.floor(opts.limit));
  const total = items.length;
  let end = total;
  if (opts.cursor !== undefined) {
    const decoded = decodeDebugWindowCursor(opts.cursor, opts.binding);
    if (!decoded.ok) return decoded;
    end = Math.min(total, decoded.endOffset);
  }
  const start = Math.max(0, end - safeLimit);
  const sliced = items.slice(start, end);
  const omitted = start;
  const hasMore = start > 0;
  return {
    ok: true,
    items: sliced,
    total,
    returned: sliced.length,
    omitted,
    hasMore,
    ...(hasMore ? { nextCursor: encodeDebugWindowCursor(opts.binding, start) } : {}),
  };
}

/**
 * 解析并求交字段白名单与审批闸门：
 * - 未传 `requested` → 返回 `undefined`（完整默认投影，零破坏既有契约）；
 * - 传入 `requested` → 仅保留属于 `whitelist` 的去重字段，且当 `allowBody !== true` 时剔除 `body`，
 *   当 `allowHeaders !== true` 时剔除 `reqHeaders`/`resHeaders`（绝不允许 `fields` 绕过审批）。
 */
export function resolveAllowedProjectionFields(
  requested: readonly string[] | undefined,
  whitelist: ReadonlySet<string>,
  gate?: ProjectionApprovalGate,
): { fields?: string[]; strippedForApproval: string[] } {
  if (!requested) return { strippedForApproval: [] };
  const allowBody = gate?.allowBody === true;
  const allowHeaders = gate?.allowHeaders === true;
  const fields: string[] = [];
  const seen = new Set<string>();
  const strippedForApproval: string[] = [];
  for (const raw of requested) {
    const key = raw.trim();
    if (!key || seen.has(key) || !whitelist.has(key)) continue;
    seen.add(key);
    if (key === "body" && !allowBody) {
      strippedForApproval.push(key);
      continue;
    }
    if ((key === "reqHeaders" || key === "resHeaders") && !allowHeaders) {
      strippedForApproval.push(key);
      continue;
    }
    fields.push(key);
  }
  return { fields, strippedForApproval };
}

/** 按白名单字段投影单条记录（未指定 `allowedFields` 时原样返回）。 */
export function projectRecordFields<T extends Record<string, unknown>>(
  record: T,
  allowedFields: readonly string[] | undefined,
): Record<string, unknown> {
  if (!allowedFields) return record;
  const projected: Record<string, unknown> = {};
  for (const key of allowedFields) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined) {
      projected[key] = record[key];
    }
  }
  return projected;
}

/**
 * UTF-8 字节安全截断并脱离父串：
 * - 保证 `Buffer.byteLength(result.text, "utf8") <= maxBytes`；
 * - 绝不劈裂多字节 UTF-8 字符或 UTF-16 代理对（emoji 等 4 字节字符）；
 * - 通过 `detachDisplayText` / `cutDetachedText` 断链 V8 SlicedString/ConsString 内存滞留。
 */
export function truncateUtf8BytesDetached(text: string, maxBytes: number): Utf8TruncateResult {
  const originalBytes = Buffer.byteLength(text, "utf8");
  const budget = Math.max(0, Math.floor(maxBytes));
  if (budget === 0) {
    return { text: "", truncated: originalBytes > 0, originalBytes, keptBytes: 0 };
  }
  if (originalBytes <= budget) {
    return {
      text: detachDisplayText(text),
      truncated: false,
      originalBytes,
      keptBytes: originalBytes,
    };
  }
  let lo = 0;
  let hi = Math.min(text.length, budget);
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    let candidate = mid;
    // 若 mid 正好落在 UTF-16 高代理上，向前退一码元，避免孤立高代理编成 U+FFFD（3 字节）误判边界
    if (candidate > 0) {
      const prevCode = text.charCodeAt(candidate - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
        candidate -= 1;
      }
    }
    const bytes = Buffer.byteLength(text.slice(0, candidate), "utf8");
    if (bytes <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // 最终落点再次保证绝不以孤立高代理结尾
  let end = lo;
  if (end > 0) {
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  const kept = cutDetachedText(text, end);
  const keptBytes = Buffer.byteLength(kept, "utf8");
  return {
    text: kept,
    truncated: true,
    originalBytes,
    keptBytes,
  };
}
