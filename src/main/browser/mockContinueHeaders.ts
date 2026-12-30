/**
 * mockContinueHeaders —— `mock_route` 的请求头注入（continueHeaders）、JSON 正文校验、
 * 冲突检测策略（conflictPolicy）与响应头合并辅助纯叶子（Step 3.3，L0）。
 *
 * 硬约束：
 * - 零 electron / fs / playwright-core 运行时导入（仅 `import type`，可被 L0 `mockRouteSpec` / `toolSpec` 安全依赖）；
 * - `continueHeaders` 默认禁止注入 Cookie / Authorization / Host / Origin / Referer 等敏感或传输层头；
 * - 审批与摘要文案绝不回显任何请求头值（只显头名与风险说明）。
 */

import type { Page } from "playwright-core";

import { L } from "../i18n";
import type { MockRouteEntry } from "./mockRouteSpec";

export const MOCK_CONFLICT_POLICIES = ["error", "warn"] as const;
export type MockConflictPolicy = (typeof MOCK_CONFLICT_POLICIES)[number];

export const CONTINUE_HEADER_LIMITS = {
  maxCount: 10,
  maxValueChars: 1_024,
  maxTotalChars: 4_096,
} as const;

/** 禁止通过 `continueHeaders` 注入的敏感凭据 / 源站身份 / 逐跳传输层请求头（全小写）。 */
export const FORBIDDEN_CONTINUE_HEADERS: ReadonlySet<string> = new Set([
  "cookie",
  "authorization",
  "proxy-authorization",
  "host",
  "origin",
  "referer",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "te",
  "via",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
  "x-real-ip",
  "true-client-ip",
  "client-ip",
  "cf-connecting-ip",
]);

export function isForbiddenContinueHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    FORBIDDEN_CONTINUE_HEADERS.has(lower) ||
    lower.startsWith("sec-") ||
    lower.startsWith("proxy-") ||
    lower.startsWith("x-forwarded-")
  );
}

export type ContinueHeadersParseResult =
  | { ok: true; value: Record<string, string> }
  | { ok: false; error: string };

/** 严格校验 `continueHeaders`：白名单安全边界、条数/长度上限、无控制字符、禁止敏感头。 */
export function parseContinueHeaders(raw: unknown): ContinueHeadersParseResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      error: L(
        "continueHeaders 必须是非空字符串键值对象",
        "continueHeaders must be a non-empty string key-value object",
      ),
    };
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) {
    return {
      ok: false,
      error: L(
        "continueHeaders 至少需要 1 个请求头",
        "continueHeaders must contain at least 1 header",
      ),
    };
  }
  if (entries.length > CONTINUE_HEADER_LIMITS.maxCount) {
    return {
      ok: false,
      error: L(
        `continueHeaders 不得超过 ${CONTINUE_HEADER_LIMITS.maxCount} 项`,
        `continueHeaders must not exceed ${CONTINUE_HEADER_LIMITS.maxCount} entries`,
      ),
    };
  }
  const headers: Record<string, string> = {};
  const seen = new Set<string>();
  let totalChars = 0;
  for (const [key, item] of entries) {
    const normalized = key.toLowerCase();
    if (
      !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(key) ||
      ["__proto__", "prototype", "constructor"].includes(normalized) ||
      seen.has(normalized)
    ) {
      return {
        ok: false,
        error: L(
          `continueHeaders 含非法或大小写重复的头名：${key}`,
          `continueHeaders contains an invalid or duplicate header name: ${key}`,
        ),
      };
    }
    if (isForbiddenContinueHeader(key)) {
      return {
        ok: false,
        error: L(
          `continueHeaders 禁止注入敏感/源站/传输层请求头：${key}`,
          `continueHeaders forbids injecting sensitive, origin, or transport header: ${key}`,
        ),
      };
    }
    if (typeof item !== "string" || /[\x00-\x08\x0a-\x1f\x7f]/.test(item)) {
      return {
        ok: false,
        error: L(
          "continueHeaders 必须是无控制字符的字符串键值",
          "continueHeaders must contain string values without control characters",
        ),
      };
    }
    if (item.length > CONTINUE_HEADER_LIMITS.maxValueChars) {
      return {
        ok: false,
        error: L(
          `continueHeaders 单值不得超过 ${CONTINUE_HEADER_LIMITS.maxValueChars} 字符`,
          `continueHeaders value must not exceed ${CONTINUE_HEADER_LIMITS.maxValueChars} chars`,
        ),
      };
    }
    seen.add(normalized);
    totalChars += key.length + item.length;
    headers[key] = item;
  }
  if (totalChars > CONTINUE_HEADER_LIMITS.maxTotalChars) {
    return {
      ok: false,
      error: L(
        `continueHeaders 键值总长不得超过 ${CONTINUE_HEADER_LIMITS.maxTotalChars} 字符`,
        `continueHeaders total length must not exceed ${CONTINUE_HEADER_LIMITS.maxTotalChars} chars`,
      ),
    };
  }
  return { ok: true, value: headers };
}

/** 判定单个或 batch `mock_route` 参数是否包含 `continueHeaders`。 */
export function hasContinueHeadersArg(args: Record<string, unknown>): boolean {
  if (args.continueHeaders !== undefined && args.continueHeaders !== null) return true;
  if (Array.isArray(args.batch)) {
    return args.batch.some(
      (entry) =>
        !!entry &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        (entry as Record<string, unknown>).continueHeaders !== undefined &&
        (entry as Record<string, unknown>).continueHeaders !== null,
    );
  }
  return false;
}

/** 提取 `continueHeaders` 的头名清单（按字典序去重，绝不返回任何头值）。 */
export function extractContinueHeaderNames(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const names = Object.keys(raw as Record<string, unknown>)
    .filter((k) => k.length > 0)
    .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  return names.slice(0, CONTINUE_HEADER_LIMITS.maxCount);
}

/** 生成 `continueHeaders` 风险披露文案（仅显头名与外发风险，绝不回显头值）。 */
export function formatContinueHeadersDisclosure(names: readonly string[]): string {
  const list = names.length > 0 ? names.join(", ") : "(headers)";
  return L(
    `向真实后端转发请求并注入请求头 [${list}]（仅显示头名，不回显值；会修改发往真实服务器的请求头）`,
    `forward request to real backend with injected request headers [${list}] (header names only, values hidden; modifies headers sent to the real server)`,
  );
}

function isJsonContentTypeHeader(headers: Record<string, string>): boolean {
  const ctEntry = Object.entries(headers).find(([k]) => k.toLowerCase() === "content-type");
  return Boolean(ctEntry && /\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/i.test(ctEntry[1]));
}

/** 当响应头声明 JSON（application/json 或 +json）且提供非空字符串 body 时校验合法 JSON。 */
export function validateJsonBodyIfApplicable(
  headers: Record<string, string>,
  body: string | undefined,
): string | undefined {
  if (typeof body !== "string" || body.length === 0) return undefined;
  if (!isJsonContentTypeHeader(headers)) return undefined;
  try {
    JSON.parse(body);
    return undefined;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return L(
      `content-type 为 JSON，但 body 不是合法 JSON：${detail}`,
      `content-type is JSON, but body is not valid JSON: ${detail}`,
    );
  }
}

/**
 * 当响应头声明 JSON 且正文以二进制字节（`bodyBase64` / `bodyPath`）提供时，
 * 先经严格 UTF-8（`fatal: true`）解码拒绝非法字节序列，再校验合法 JSON。
 */
export function validateJsonBufferIfApplicable(
  headers: Record<string, string>,
  bytes: Uint8Array | undefined,
): string | undefined {
  if (!bytes || bytes.byteLength === 0) return undefined;
  if (!isJsonContentTypeHeader(headers)) return undefined;
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return L(
      "content-type 为 JSON，但二进制正文包含非法 UTF-8 字节序列",
      "content-type is JSON, but binary body contains invalid UTF-8 byte sequences",
    );
  }
  return validateJsonBodyIfApplicable(headers, decoded);
}

export interface MockConflictDetail {
  readonly existingRuleId: string;
  readonly existingScope: "page" | "session";
  readonly existingUrlPattern: string;
  readonly reason: string;
}

export type MockConflictCheckResult =
  | { ok: true; warnings: MockConflictDetail[] }
  | { ok: false; error: string; conflicts: MockConflictDetail[] };

function staticPrefixBeforeStar(pattern: string): string {
  const idx = pattern.indexOf("*");
  return idx < 0 ? pattern : pattern.slice(0, idx);
}

function originOfAbsolutePattern(pattern: string): string | undefined {
  if (!/^https?:\/\//i.test(pattern)) return undefined;
  const prefix = staticPrefixBeforeStar(pattern);
  const schemeEnd = prefix.indexOf("://");
  if (schemeEnd < 0) return undefined;
  const slashAfterHost = prefix.indexOf("/", schemeEnd + 3);
  if (slashAfterHost < 0) return undefined; // host 本身包含通配符
  try {
    return new URL(prefix.slice(0, slashAfterHost)).origin;
  } catch {
    return undefined;
  }
}

function patternsPotentiallyOverlap(
  existing: MockRouteEntry,
  candidatePattern: string,
  candidateMatcher: (url: URL) => boolean,
): boolean {
  const ep = existing.urlPattern.trim();
  const cp = candidatePattern.trim();
  if (ep === cp) return true;
  if (/^\*+$/.test(ep) || /^\*+$/.test(cp)) return true;
  const probeOf = (raw: string): URL | undefined => {
    if (raw.includes("*")) return undefined;
    try {
      return /^https?:\/\//i.test(raw)
        ? new URL(raw)
        : new URL(raw.startsWith("/") ? raw : `/${raw}`, "http://pattern.invalid");
    } catch {
      return undefined;
    }
  };
  const cpProbe = probeOf(cp);
  if (cpProbe && existing.matcher(cpProbe)) return true;
  const epProbe = probeOf(ep);
  if (epProbe && candidateMatcher(epProbe)) return true;
  // 双通配符重叠判定：同属具体不同 origin 或互不兼容的静态前缀则不重叠，其余保守判重叠
  if (ep.includes("*") && cp.includes("*")) {
    const eOrigin = originOfAbsolutePattern(ep);
    const cOrigin = originOfAbsolutePattern(cp);
    if (eOrigin && cOrigin && eOrigin !== cOrigin) return false;
    const ePref = staticPrefixBeforeStar(ep);
    const cPref = staticPrefixBeforeStar(cp);
    if (ePref.startsWith("/") && cPref.startsWith("/")) {
      if (!ePref.startsWith(cPref) && !cPref.startsWith(ePref)) return false;
    }
    if (eOrigin && cOrigin && eOrigin === cOrigin) {
      const eRest = ePref.slice(eOrigin.length);
      const cRest = cPref.slice(cOrigin.length);
      if (!eRest.startsWith(cRest) && !cRest.startsWith(eRest)) return false;
    }
    return true;
  }
  return false;
}

function matchConditionsOverlap(
  existing: MockRouteEntry,
  candidate: { method?: string; resourceType?: string },
): boolean {
  const em = existing.config.match.method;
  if (em && candidate.method && em !== candidate.method) return false;
  const er = existing.config.match.resourceType;
  if (er && candidate.resourceType && er !== candidate.resourceType) return false;
  return true;
}

/**
 * 冲突检测（`conflictPolicy: "error" | "warn"`，守契约 767 确定性排序）：
 * - 按 `(createdSeq ASC, id ASC)` 稳定排序报告冲突，绝不改变规则运行期调度顺序；
 * - 同 `ruleId` 替换自身不视为冲突。
 */
export function checkMockConflictPolicy(
  policy: MockConflictPolicy | undefined,
  existingEntries: readonly MockRouteEntry[],
  candidate: {
    ruleId?: string;
    urlPattern: string;
    matcher: (url: URL) => boolean;
    method?: string;
    resourceType?: string;
    scope: "page" | "session";
    page: Page;
  },
): MockConflictCheckResult {
  if (!policy) return { ok: true, warnings: [] };
  const activeExisting = existingEntries
    .filter((entry) => {
      if (!entry.active || !entry.enabled || entry.remainingTimes === 0) return false;
      if (candidate.ruleId && entry.id === candidate.ruleId) return false;
      const scopeOverlap =
        candidate.scope === "session" || entry.scope === "session" || entry.page === candidate.page;
      if (!scopeOverlap) return false;
      if (!matchConditionsOverlap(entry, candidate)) return false;
      return patternsPotentiallyOverlap(entry, candidate.urlPattern, candidate.matcher);
    })
    .sort((a, b) => (a.createdSeq ?? 0) - (b.createdSeq ?? 0) || a.id.localeCompare(b.id));

  if (activeExisting.length === 0) return { ok: true, warnings: [] };

  const details: MockConflictDetail[] = activeExisting.map((entry) => ({
    existingRuleId: entry.id,
    existingScope: entry.scope ?? "page",
    existingUrlPattern: entry.urlPattern,
    reason: L(
      `与已有活跃规则 ${entry.id}（scope=${entry.scope ?? "page"}，pattern=${entry.urlPattern}）重叠；调度顺序仍按 priority/specificity/注册序确定性执行`,
      `Overlaps existing active rule ${entry.id} (scope=${entry.scope ?? "page"}, pattern=${entry.urlPattern}); dispatch order remains deterministic by priority/specificity/registration order`,
    ),
  }));

  if (policy === "error") {
    const ids = details.map((d) => d.existingRuleId).join(", ");
    return {
      ok: false,
      conflicts: details,
      error: L(
        `MOCK_RULE_CONFLICT：Mock 规则与已有活跃规则冲突（${ids}）；请更改 urlPattern/method/ruleId 或改用 conflictPolicy='warn'`,
        `MOCK_RULE_CONFLICT: Mock rule conflicts with existing active rule(s) (${ids}); change urlPattern/method/ruleId or use conflictPolicy='warn'`,
      ),
    };
  }
  return { ok: true, warnings: details };
}

export function mergeHeaders(
  real: Record<string, string>,
  override: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(real)) headers[key.toLowerCase()] = value;
  for (const [key, value] of Object.entries(override)) headers[key.toLowerCase()] = value;
  return headers;
}

export function stripLengthHeaders(headers: Record<string, string>): void {
  delete headers["content-length"];
  delete headers["content-encoding"];
  delete headers["transfer-encoding"];
}
