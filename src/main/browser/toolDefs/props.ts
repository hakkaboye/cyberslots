/**
 * toolDefs/props —— 全部 52 个浏览器 MCP 工具共享的 JSON Schema 片段（纯 L0 叶子）。
 */

import type { BrowserToolTier } from "@shared/types";

import { SOURCE_FILTER_VALUES } from "../consoleSourceKind";
import { MOCK_ABORT_REASONS, MOCK_ROUTE_LIMITS } from "../mockRouteSpec";
export { NAV_WAIT_UNTIL_PROP, STATIC_HTML_PROP } from "../navArgs";

export interface BrowserToolDef {
  /** MCP 工具名（chrome-devtools-mcp 风格）。 */
  name: string;
  /** 动作分级元数据 —— 审批分级的唯一基础依据（动态分级见 toolSpec.effectiveTier）。 */
  tier: BrowserToolTier;
  description: string;
  /** JSON Schema（MCP inputSchema 原样下发）。 */
  inputSchema: Record<string, unknown>;
}

/** includeSnapshot 可选参数（动作类工具共用：默认 false，true 追加全量快照，'diff' 追加增量头与变更摘要）。 */
export const INCLUDE_SNAPSHOT_PROP = {
  anyOf: [
    { type: "boolean" },
    { type: "string", enum: ["diff"] },
  ],
} as const;

export const INCLUDE_PREVIOUS_DOCUMENT_PROP = {
  type: "boolean",
} as const;

/** pageId 可选参数（页级工具共用：显式传 pageId 非粘性直达目标页，不改默认活动页）。 */
export const PAGE_ID_GUARD_PROP = {
  type: "string",
} as const;

/** uid 可选参数（click/fill/fill_form 共用：snapshot 分配的元素编号，优先于 selector）。 */
export const UID_PROP = {
  type: "number",
} as const;

export const HEADER_MAP_SCHEMA = {
  oneOf: [{ type: "object", additionalProperties: { type: "string" } }],
} as const;

export const MOCK_SEQUENCE_STEP_PROPERTIES = {
  statusCode: { type: "integer", minimum: 200, maximum: 599 },
  headers: HEADER_MAP_SCHEMA,
  body: { type: "string" },
  bodyBase64: { type: "string", maxLength: MOCK_ROUTE_LIMITS.bodyMaxBytes * 2 },
  bodyPath: { type: "string" },
  delayMs: { type: "integer", minimum: 0, maximum: MOCK_ROUTE_LIMITS.delayMaxMs },
  hold: { type: "boolean" },
  fail: { type: "string", enum: [...MOCK_ABORT_REASONS] },
} as const;

/** sequence 项精简结构（去重 14 项 fail 枚举与重复数值上下界；运行时校验与顶层共用同一验证器）。 */
export const MOCK_SEQUENCE_ITEM_PROPERTIES = {
  statusCode: { type: "integer" },
  headers: HEADER_MAP_SCHEMA,
  body: { type: "string" },
  bodyBase64: { type: "string" },
  bodyPath: { type: "string" },
  delayMs: { type: "integer" },
  hold: { type: "boolean" },
  fail: { type: "string" },
} as const;

export const DIALOG_ACTION_PROPS = {
  dialogAction: {
    type: "string",
    enum: ["accept", "dismiss"],
  },
  dialogPromptText: {
    type: "string",
  },
} as const;

export const SOURCE_FILTER_PROP = {
  type: "string",
  enum: [...SOURCE_FILTER_VALUES],
};
