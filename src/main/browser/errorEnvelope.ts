/**
 * errorEnvelope —— 浏览器 MCP 统一结构化错误信封纯工厂（L0 纯叶子，契约 448）。
 *
 * 硬约束（scripts/browser-arch-guard.mjs B2 守卫）：
 * - 零 electron / playwright-core / node:fs / 采集器依赖；
 * - 诊断摘要（recentConsoleErrors / recentNetworkErrors）由外层管线预采只读脱敏数据后
 *   以纯数据字段传入，本模块绝不直接查询采集器；
 * - 保留 MCP `isError: true`、契约 879 `OUTCOME_UNKNOWN` 与 `evaluate_script` 业务错误边界；
 * - 扁平展开 `extra` 保持所有既有结构化错误字段向后兼容（BLANK_FRAME / STALE_FRAME / DEGRADED_PAGE / WAIT_TIMEOUT）。
 */

import { textResult, type PageToolResult } from "./toolResult";

export type ErrorEnvelopeCategory =
  | "arg"
  | "policy"
  | "stale"
  | "timeout"
  | "navigation"
  | "capture"
  | "runtime"
  | "outcome-unknown";

export interface ErrorEnvelopeDiagnostics {
  readonly recentConsoleErrors?: ReadonlyArray<{
    readonly level: string;
    readonly text: string;
    readonly ts: number;
  }>;
  readonly recentNetworkErrors?: ReadonlyArray<{
    readonly method?: string;
    readonly url?: string;
    readonly status?: number;
    readonly errorText?: string;
  }>;
}

export interface BrowserErrorEnvelopeInput {
  readonly errorCode: string;
  readonly error: string;
  readonly category?: ErrorEnvelopeCategory;
  readonly recoverable?: boolean;
  readonly hint?: string;
  readonly pageId?: string;
  readonly url?: string;
  readonly diagnostics?: ErrorEnvelopeDiagnostics;
  readonly extra?: Readonly<Record<string, unknown>>;
}

/** 构造统一扁平结构化错误载荷（纯函数，保留所有既有顶层字段语义）。 */
export function buildErrorEnvelope(
  input: BrowserErrorEnvelopeInput,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ok: false,
    errorCode: input.errorCode,
    error: input.error,
    ...(input.category ? { category: input.category } : {}),
    ...(input.recoverable !== undefined ? { recoverable: input.recoverable } : {}),
    ...(input.pageId ? { pageId: input.pageId } : {}),
    ...(input.url !== undefined ? { url: input.url } : {}),
    ...(input.hint ? { hint: input.hint } : {}),
    ...(input.diagnostics ? { diagnostics: input.diagnostics } : {}),
  };
  if (input.extra) {
    for (const [k, v] of Object.entries(input.extra)) {
      if (v !== undefined) {
        out[k] = v;
      }
    }
  }
  return out;
}

/** 将结构化错误信封封装为标准 MCP `isError: true` 回执。 */
export function errorEnvelopeResult(
  input: BrowserErrorEnvelopeInput,
): PageToolResult {
  return textResult(JSON.stringify(buildErrorEnvelope(input)), true);
}

/** 判断解析后的 JSON 错误载荷是否属于参数/策略拒类错误（用于跳过盲挂 15 字段 `[env]`）。 */
export function isArgOrPolicyErrorEnvelope(parsed: Record<string, unknown>): boolean {
  return parsed.category === "arg" || parsed.category === "policy";
}
