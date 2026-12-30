/** 核心内置工具的静态 Schema 与审计面摘要（参数校验统一收口在 policyValidation.ts）。 */

import { pathBaseName } from "@shared/remote";
import type { BrowserToolTier } from "@shared/types";
import { truncate } from "@shared/text";

import { SOURCE_FILTER_VALUES } from "./consoleSourceKind";
import { BUDGET } from "./budget";
import {
  MOCK_ABORT_REASONS,
  MOCK_METHODS,
  MOCK_ROUTE_LIMITS,
} from "./mockRouteSpec";
import { formatClickSummaryPrefix } from "./inputClickOptions";
import { NAV_WAIT_UNTIL_PROP, STATIC_HTML_PROP } from "./navArgs";
import { L, mainLang } from "../i18n";

export interface BrowserToolDef {
  /** MCP 工具名（chrome-devtools-mcp 风格）。 */
  name: string;
  /** 动作分级元数据 —— 审批分级的唯一依据。 */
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

/** pageId 守卫可选参数（非切页工具共用：传入则与当前活动页比对，防跨页串台）。 */
export const PAGE_ID_GUARD_PROP = {
  type: "string",
} as const;

/** uid 可选参数（click/fill/fill_form 共用：snapshot 分配的元素编号，优先于 selector）。 */
export const UID_PROP = {
  type: "number",
} as const;

const HEADER_MAP_SCHEMA = {
  oneOf: [{ type: "object", additionalProperties: { type: "string" } }],
} as const;

const MOCK_SEQUENCE_STEP_PROPERTIES = {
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
const MOCK_SEQUENCE_ITEM_PROPERTIES = {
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

const SOURCE_FILTER_PROP = {
  type: "string",
  enum: [...SOURCE_FILTER_VALUES],
};

export const CORE_INLINE_TOOL_DEFS: BrowserToolDef[] = [
  {
    name: "navigate_page",
    tier: "navigate",
    description: "Navigate current tab in place, or inject static HTML.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        url: { type: "string", description: "http(s)/about:blank/data:text/html." },
        html: STATIC_HTML_PROP,
        waitUntil: NAV_WAIT_UNTIL_PROP,
        ignoreCache: { type: "boolean" },
        initScript: { type: "string" },
        initScriptPath: { type: "string" },
        persistInitScript: { type: "boolean" },
        certificateFingerprint: {
          type: "string",
          description: "Trust https cert fingerprint for tab/origin (approval; session).",
        },
        ...DIALOG_ACTION_PROPS,
      },
      anyOf: [{ required: ["url"] }, { required: ["html"] }],
    },
  },
  {
    name: "snapshot",
    tier: "read",
    description: 'AX snapshot (`uid=N role "name"`), 40k chars (max 120k).',
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        depth: { type: "number" },
        target: { type: "number" },
        offset: { type: "integer", minimum: 0 },
        maxChars: { type: "integer", minimum: 1000, maximum: 120000 },
        interestingOnly: { type: "boolean" },
        boxes: { type: "boolean" },
        includeValues: { type: "boolean" },
      },
    },
  },
  {
    name: "extract_content",
    tier: "read",
    description: "Extract visible plain text (>20k spills to file).",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        selector: { type: "string" },
        maxChars: { type: "number" },
      },
    },
  },
  {
    name: "find",
    tier: "read",
    description: "Search snapshot with ±3 lines context (auto-snapshots if needed).",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        query: { type: "string" },
        regex: { type: "boolean" },
      },
      required: ["query"],
    },
  },
  {
    name: "click",
    tier: "write",
    description: "Click element by uid or selector.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        uid: UID_PROP,
        selector: { type: "string" },
        button: { type: "string", enum: ["left", "right", "middle"] },
        dblClick: { type: "boolean" },
        force: { type: "boolean" },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
    },
  },
  {
    name: "fill",
    tier: "write",
    description: "Fill input/textarea by uid or selector.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        uid: UID_PROP,
        selector: { type: "string" },
        value: { type: "string" },
        trusted: { type: "boolean" },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ["value"],
    },
  },
  {
    name: "fill_form",
    tier: "write",
    description: "Fill multiple form fields in one call.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        fields: {
          type: "array",
          items: {
            type: "object",
            properties: {
              uid: UID_PROP,
              selector: { type: "string" },
              value: { type: "string" },
              trusted: { type: "boolean" },
            },
            required: ["value"],
          },
        },
        trusted: { type: "boolean" },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ["fields"],
    },
  },
  {
    name: "scroll_page",
    tier: "write",
    description: "Scroll document or SPA container; returns offsets/moved/atEdge.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        amount: { type: "number" },
        selector: { type: "string" },
        trusted: { type: "boolean" },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ["direction"],
    },
  },
  {
    name: "go_back",
    tier: "write",
    description: "History back.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        waitUntil: NAV_WAIT_UNTIL_PROP,
        initScript: { type: "string" },
        initScriptPath: { type: "string" },
        persistInitScript: { type: "boolean" },
        ...DIALOG_ACTION_PROPS,
      },
    },
  },
  {
    name: "go_forward",
    tier: "write",
    description: "History forward.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        waitUntil: NAV_WAIT_UNTIL_PROP,
        initScript: { type: "string" },
        initScriptPath: { type: "string" },
        persistInitScript: { type: "boolean" },
        ...DIALOG_ACTION_PROPS,
      },
    },
  },
  {
    name: "reload",
    tier: "write",
    description: "Reload page.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        waitUntil: NAV_WAIT_UNTIL_PROP,
        ignoreCache: { type: "boolean" },
        initScript: { type: "string" },
        initScriptPath: { type: "string" },
        persistInitScript: { type: "boolean" },
        ...DIALOG_ACTION_PROPS,
      },
    },
  },
  {
    name: "new_page",
    tier: "write",
    description: "Open new tab (background unless foreground=true).",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        html: STATIC_HTML_PROP,
        waitUntil: NAV_WAIT_UNTIL_PROP,
        foreground: { type: "boolean" },
        keepAlive: { type: "boolean" },
        initScript: { type: "string" },
        initScriptPath: { type: "string" },
        persistInitScript: { type: "boolean" },
        isolatedContext: {
          oneOf: [{ type: "boolean" }, { type: "string" }],
        },
        width: { type: "integer", minimum: 1, maximum: 4096 },
        height: { type: "integer", minimum: 1, maximum: 4096 },
        deviceScaleFactor: { type: "number", minimum: 0.25, maximum: 4 },
        mobile: { type: "boolean" },
      },
    },
  },
  {
    name: "show_page",
    tier: "read",
    description: "Focus tab by pageId.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string" },
      },
      required: ["pageId"],
    },
  },
  {
    name: "set_viewport",
    tier: "read",
    description: "Set viewport size/scale/mobile.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        width: { type: "integer", minimum: 1, maximum: 4096 },
        height: { type: "integer", minimum: 1, maximum: 4096 },
        deviceScaleFactor: { type: "number", minimum: 0.25, maximum: 4 },
        mobile: { type: "boolean" },
      },
      required: ["width", "height"],
    },
  },
  {
    name: "close_page",
    tier: "write",
    description: "Close agent/owned tab by pageId.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string" },
        ...DIALOG_ACTION_PROPS,
      },
      required: ["pageId"],
    },
  },
  {
    name: "wait_for",
    tier: "read",
    description: "Wait for text or selector state (default 10s).",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        text: { type: "string" },
        selector: { type: "string" },
        state: {
          type: "string",
          enum: ["attached", "visible", "hidden", "detached", "stable"],
        },
        timeoutMs: { type: "number" },
      },
    },
  },
  {
    name: "click_at",
    tier: "write",
    description: "Click at (x,y) or selector + offset.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        x: { type: "number" },
        y: { type: "number" },
        selector: { type: "string" },
        offsetX: { type: "number" },
        offsetY: { type: "number" },
        space: { type: "string", enum: ["shot", "css"] },
        expectSelector: { type: "string" },
        button: { type: "string", enum: ["left", "right", "middle"] },
        dblClick: { type: "boolean" },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
    },
  },
  {
    name: "hover",
    tier: "read",
    description: "Hover element or coordinates.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        uid: UID_PROP,
        selector: { type: "string" },
        offsetX: { type: "number" },
        offsetY: { type: "number" },
        x: { type: "number" },
        y: { type: "number" },
        space: { type: "string", enum: ["shot", "css"] },
        waitMs: { type: "integer", minimum: 0, maximum: 5000 },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
    },
  },
  {
    name: "upload_file",
    tier: "write",
    description:
      "Upload regular file (no symbolic links) in workspace/downloads, inline base64 (<=5MiB), or clear.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        uid: UID_PROP,
        selector: { type: "string" },
        path: { type: "string", description: "Absolute path in workspace or downloads." },
        contentBase64: { type: "string", description: "Inline base64 (<=5MiB; with fileName)." },
        fileName: { type: "string" },
        clear: { type: "boolean" },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      anyOf: [
        { required: ["path"] },
        { required: ["contentBase64", "fileName"] },
        { required: ["clear"] },
      ],
    },
  },
  {
    name: "press_key",
    tier: "write",
    description: "Press key or combo (e.g. Enter, Control+A).",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        keys: { type: "string" },
      },
      required: ["keys"],
    },
  },
  {
    name: "scroll_to_text",
    tier: "write",
    description: "Scroll element containing text into view.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        text: { type: "string" },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ["text"],
    },
  },
  {
    name: "take_screenshot",
    tier: "read",
    description: "Capture screenshot with provenance/md5/scale.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        format: { type: "string", enum: ["png", "jpeg", "webp"] },
        quality: { type: "number" },
        fullPage: { type: "boolean" },
        uid: UID_PROP,
        filePath: { type: "string" },
        clip: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
            scale: { type: "number" },
          },
          required: ["x", "y", "width", "height"],
        },
        captureBeyondViewport: { type: "boolean" },
        fromSurface: { type: "boolean" },
        scale: { type: "number" },
        waitForAnimations: { type: "boolean" },
        stabilize: { type: "boolean" },
        samplePoints: {
          type: "array",
          items: {
            type: "object",
            properties: {
              x: { type: "number" },
              y: { type: "number" },
            },
            required: ["x", "y"],
          },
        },
      },
    },
  },
  {
    name: "visual_compare",
    tier: "read",
    description: "Pixel diff vs baseline (YIQ, AA filter, masks, top-5 regions).",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        baselinePath: { type: "string" },
        filePath: { type: "string" },
        threshold: { type: "number", minimum: 0, maximum: 1 },
        maxDiffRatio: { type: "number", minimum: 0, maximum: 1 },
        uid: { type: "integer", minimum: 1 },
        selector: { type: "string" },
        ignoreAntialiasing: { type: "boolean" },
        mask: {
          type: "array",
          items: {
            type: "object",
            properties: {
              uid: { type: "integer", minimum: 1 },
              selector: { type: "string" },
              clip: {
                type: "object",
                properties: {
                  x: { type: "number" },
                  y: { type: "number" },
                  width: { type: "number" },
                  height: { type: "number" },
                },
                required: ["x", "y", "width", "height"],
              },
            },
          },
        },
        stabilize: { type: "boolean" },
        fullPage: { type: "boolean" },
        clip: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
            scale: { type: "number" },
          },
          required: ["x", "y", "width", "height"],
        },
        captureBeyondViewport: { type: "boolean" },
        fromSurface: { type: "boolean" },
      },
      required: ["baselinePath"],
    },
  },
  {
    name: "evaluate_script",
    tier: "write",
    description: "Run JS or mode:'dom-probe' (>4k spills).",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        mode: {
          type: "string",
          enum: ["dom-probe"],
        },
        selector: { type: "string" },
        maxElements: { type: "integer", minimum: 1, maximum: 200 },
        maxTextChars: { type: "integer", minimum: 40, maximum: 2000 },
        script: { type: "string" },
        scriptPath: { type: "string" },
        frameSelector: { type: "string" },
        afterNavigate: { type: "string", enum: ["return", "wait"] },
        resultOffset: { type: "integer", minimum: 0 },
        resultLimit: { type: "integer", minimum: 1, maximum: 16000 },
        allowNavigation: { type: "boolean" },
        timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 },
        args: {
          type: "array",
          items: {
            oneOf: [
              { type: "string" },
              { type: "number" },
              { type: "boolean" },
              { type: "null" },
              {
                type: "object",
                properties: { uid: { type: "number" } },
                required: ["uid"],
                additionalProperties: false,
              },
            ],
          },
        },
        ...DIALOG_ACTION_PROPS,
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      anyOf: [{ required: ["script"] }, { required: ["scriptPath"] }, { required: ["mode"] }],
    },
  },
  {
    name: "get_console_errors",
    tier: "read",
    description: "Console error summary (no approval).",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        since: { type: "number" },
        source: SOURCE_FILTER_PROP,
        includePreviousDocument: INCLUDE_PREVIOUS_DOCUMENT_PROP,
        clear: { type: "boolean" },
      },
    },
  },
  {
    name: "get_network_errors",
    tier: "read",
    description: "4xx/5xx/network error summary (no approval).",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        since: { type: "number" },
        methodExclude: { type: "array", items: { type: "string" } },
        urlPattern: { type: "string" },
        source: SOURCE_FILTER_PROP,
        includePreviousDocument: INCLUDE_PREVIOUS_DOCUMENT_PROP,
        clear: { type: "boolean" },
      },
    },
  },
  {
    name: "clear_console",
    tier: "read",
    description: "Clear console/network buffers.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", enum: ["console", "network", "all"] },
      },
    },
  },
  {
    name: "get_console",
    tier: "inspect",
    description: "Read console logs (inspect; masked).",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        limit: { type: "number" },
        since: { type: "number" },
        level: { type: "string", enum: ["log", "info", "warn", "error", "debug"] },
        source: SOURCE_FILTER_PROP,
        includePreviousDocument: INCLUDE_PREVIOUS_DOCUMENT_PROP,
        clear: { type: "boolean" },
        resolveSourceMaps: { type: "boolean" },
      },
    },
  },
  {
    name: "get_network",
    tier: "inspect",
    description: "Read network log; bodies need approval/whitelist.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        limit: { type: "number" },
        since: { type: "number" },
        method: { type: "string" },
        urlPattern: { type: "string" },
        resourceTypes: { type: "array", items: { type: "string" } },
        source: SOURCE_FILTER_PROP,
        includePreviousDocument: INCLUDE_PREVIOUS_DOCUMENT_PROP,
        includeBody: { type: "boolean" },
        includeShape: { type: "boolean" },
        includeHeaders: { type: "boolean" },
        requestId: { type: "string" },
        responseFilePath: { type: "string" },
        clear: { type: "boolean" },
      },
    },
  },
  {
    name: "get_storage",
    tier: "inspect",
    description: "Read storage keys/sizes (values=true requires keys/prefix).",
    inputSchema: {
      type: "object",
      properties: {
        pageId: PAGE_ID_GUARD_PROP,
        storageType: {
          type: "string",
          enum: ["local", "session", "cookies", "indexeddb"],
        },
        dbName: { type: "string" },
        storeName: { type: "string" },
        keys: { type: "array", items: { type: "string" } },
        prefix: { type: "string" },
        values: { type: "boolean" },
      },
    },
  },
  {
    name: "list_pages",
    tier: "read",
    description: "List pages by pageId. No global index.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string", enum: ["agent", "user", "all"] },
      },
    },
  },
  {
    name: "select_page",
    tier: "read",
    description: "Select tab by pageId.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string" },
      },
      required: ["pageId"],
    },
  },
  {
    name: "mock_route",
    tier: "write",
    description: "Intercept HTTP (priority/specificity/LIFO; static/seq/hold/fetchReal).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ruleId: { type: "string", maxLength: MOCK_ROUTE_LIMITS.ruleIdMaxChars },
        urlPattern: {
          type: "string",
          maxLength: MOCK_ROUTE_LIMITS.urlPatternMaxChars,
          description: "URL, /path, or wildcard starting with * (regex no longer supported; invalid rejected).",
        },
        method: { type: "string", enum: [...MOCK_METHODS] },
        requestHeaders: HEADER_MAP_SCHEMA,
        requestBody: { type: "string", maxLength: MOCK_ROUTE_LIMITS.requestBodyMaxChars },
        requestBodyContains: { type: "string", maxLength: MOCK_ROUTE_LIMITS.requestBodyMaxChars },
        resourceType: { type: "string", maxLength: 32 },
        statusCode: MOCK_SEQUENCE_STEP_PROPERTIES.statusCode,
        headers: MOCK_SEQUENCE_STEP_PROPERTIES.headers,
        body: MOCK_SEQUENCE_STEP_PROPERTIES.body,
        bodyBase64: MOCK_SEQUENCE_STEP_PROPERTIES.bodyBase64,
        bodyPath: { type: "string", description: "Fixture file." },
        delayMs: MOCK_SEQUENCE_STEP_PROPERTIES.delayMs,
        hold: MOCK_SEQUENCE_STEP_PROPERTIES.hold,
        fail: MOCK_SEQUENCE_STEP_PROPERTIES.fail,
        fetchReal: { type: "boolean", description: "Replay real req+cookies (<=8MB)." },
        times: { type: "integer", minimum: 1, maximum: MOCK_ROUTE_LIMITS.timesMax },
        priority: { type: "integer", minimum: -100, maximum: 100 },
        sequence: {
          type: "array",
          minItems: 1,
          maxItems: MOCK_ROUTE_LIMITS.sequenceMaxLength,
          items: { type: "object", additionalProperties: false, properties: MOCK_SEQUENCE_ITEM_PROPERTIES },
        },
        batch: {
          type: "array",
          minItems: 1,
          maxItems: MOCK_ROUTE_LIMITS.batchMaxLength,
          items: {
            oneOf: [{ type: "object", properties: { urlPattern: { type: "string" } }, required: ["urlPattern"] }],
          },
        },
        scope: { type: "string", enum: ["page", "session"], description: "page|session." },
        unmatchedPolicy: {
          type: "string",
          enum: ["passthrough", "block-writes", "block-api"],
          description: "Default 'block-writes'.",
        },
        waitForHit: { type: "boolean" },
        timeoutMs: { type: "integer", minimum: 1, maximum: 60000 },
      },
      anyOf: [{ required: ["urlPattern"] }, { required: ["batch"] }, { required: ["unmatchedPolicy"] }],
    },
  },
  {
    name: "list_mocks",
    tier: "read",
    description: "List active mock rules.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "set_mock_enabled",
    tier: "write",
    description: "Pause/resume mock rule or releasePending.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ruleId: { type: "string" },
        enabled: { type: "boolean" },
        releasePending: { type: "boolean" },
      },
      required: ["ruleId"],
    },
  },
  {
    name: "clear_mocks",
    tier: "write",
    description: "Clear mock rule(s).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ruleId: { type: "string" },
      },
    },
  },
];

/** 动作目标摘要：uid 或 selector（uid 优先，与执行语义一致）。 */
export function formatTarget(args: Record<string, unknown>): string {
  if (typeof args.uid === "number") return `uid=${args.uid}`;
  if (typeof args.selector === "string" && args.selector) return args.selector;
  return L("(无目标)", "(no target)");
}

/** 核心内置工具的审计面摘要。 */
export function summarizeCoreToolArgs(
  tool: string,
  args: Record<string, unknown>,
): string | undefined {
  const target = formatTarget(args);
  switch (tool) {
    case "snapshot": {
      const bits: string[] = [];
      if (typeof args.depth === "number") bits.push(`depth=${args.depth}`);
      if (typeof args.target === "number")
        bits.push(`target=uid${args.target}`);
      if (typeof args.offset === "number" && args.offset > 0)
        bits.push(`offset=${args.offset}`);
      if (typeof args.maxChars === "number")
        bits.push(`maxChars=${args.maxChars}`);
      if (args.interestingOnly === false) bits.push(L("全量", "full"));
      if (args.boxes === true) bits.push("boxes");
      const joined = bits.join(" ");
      return L(
        `快照${bits.length ? `（${joined}）` : ""}`,
        `Snapshot${bits.length ? ` (${joined})` : ""}`,
      );
    }
    case "find": {
      const len = typeof args.query === "string" ? args.query.length : 0;
      return L(
        `查找${args.regex === true ? "正则" : "文本"}（${len} 字符）`,
        `Find ${args.regex === true ? "regex" : "text"} (${len} chars)`,
      );
    }
    case "extract_content":
      return typeof args.selector === "string" && args.selector
        ? L(
            `抽取正文（selector ${truncate(args.selector, 120, mainLang())}）`,
            `Extract content (selector ${truncate(args.selector, 120, mainLang())})`,
          )
        : L("抽取页面正文", "Extract page content");
    case "click":
      return `${formatClickSummaryPrefix("click", args)} ${target}`;
    case "fill": {
      const len = typeof args.value === "string" ? args.value.length : 0;
      return L(`输入 ${target}（${len} 字符）`, `Fill ${target} (${len} chars)`);
    }
    case "fill_form": {
      const fields = Array.isArray(args.fields) ? args.fields : [];
      const targets = fields
        .slice(0, 3)
        .map((f) => formatTarget((f ?? {}) as Record<string, unknown>))
        .join(", ");
      const more = fields.length > 3 ? L(" 等", ", ...") : "";
      return L(
        `批量填写 ${fields.length} 个字段（${targets}${more}）`,
        `Fill form (${fields.length} fields: ${targets}${more})`,
      );
    }
    case "scroll_page": {
      const dir = String(args.direction ?? "down");
      const amt = typeof args.amount === "number" ? args.amount : 600;
      return typeof args.selector === "string" && args.selector.trim()
        ? L(
            `滚动内层容器 ${truncate(args.selector, 80, mainLang())} ${dir} ${amt}px`,
            `Scroll container ${truncate(args.selector, 80, mainLang())} ${dir} ${amt}px`,
          )
        : L(`滚动 ${dir} ${amt}px`, `Scroll ${dir} ${amt}px`);
    }
    case "go_back":
      return L("后退", "Go back");
    case "go_forward":
      return L("前进", "Go forward");
    case "show_page": {
      const pid = typeof args.pageId === "string" ? args.pageId : L("(无效)", "(invalid)");
      return L(`置前台标签页 pageId=${pid}`, `Focus tab pageId=${pid}`);
    }
    case "set_viewport":
      return L(
        `设置视口 ${typeof args.width === "number" ? args.width : "?"}x${typeof args.height === "number" ? args.height : "?"}${args.mobile === true ? " (mobile)" : ""}`,
        `Set viewport ${typeof args.width === "number" ? args.width : "?"}x${typeof args.height === "number" ? args.height : "?"}${args.mobile === true ? " (mobile)" : ""}`,
      );
    case "close_page": {
      const pid = typeof args.pageId === "string" ? args.pageId : L("(无效)", "(invalid)");
      return L(`关闭标签页 pageId=${pid}`, `Close tab pageId=${pid}`);
    }
    case "wait_for": {
      const waitTarget =
        typeof args.selector === "string" && args.selector
          ? args.selector
          : typeof args.text === "string"
            ? L(`文本（${args.text.length} 字符）`, `text (${args.text.length} chars)`)
            : L("(无目标)", "(no target)");
      const st = typeof args.state === "string" ? args.state : "visible";
      return L(`等待 ${waitTarget} (${st})`, `Wait for ${waitTarget} (${st})`);
    }
    case "click_at": {
      const sel = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;
      return sel
        ? `${formatClickSummaryPrefix("click_at", args, sel)} ${sel}`
        : `${formatClickSummaryPrefix("click_at", args)} (${typeof args.x === "number" ? args.x : "?"},${typeof args.y === "number" ? args.y : "?"})`;
    }
    case "hover":
      return L(`悬停 ${target}`, `Hover ${target}`);
    case "press_key": {
      const k = typeof args.keys === "string" ? args.keys : L("(无按键)", "(no key)");
      return L(`按键 ${k}`, `Press key ${k}`);
    }
    case "upload_file": {
      if (args.clear === true) {
        return L(
          `清空上传文件 → ${formatTarget(args)}`,
          `Clear uploaded files -> ${formatTarget(args)}`,
        );
      }
      if (typeof args.contentBase64 === "string") {
        return L(
          `上传内联文件（${args.contentBase64.length} base64 字符）→ ${formatTarget(args)}`,
          `Upload inline file (${args.contentBase64.length} base64 chars) -> ${formatTarget(args)}`,
        );
      }
      const len = typeof args.path === "string" ? args.path.length : 0;
      return L(
        `上传文件（${len} 字符路径）→ ${formatTarget(args)}`,
        `Upload file (${len}-char path) -> ${formatTarget(args)}`,
      );
    }
    case "scroll_to_text": {
      const len = typeof args.text === "string" ? args.text.length : 0;
      return L(`滚动到文本（${len} 字符）`, `Scroll to text (${len} chars)`);
    }
    case "evaluate_script": {
      if (args.mode === "dom-probe") {
        return L("页面诊断（dom-probe）", "Inspect page (dom-probe)");
      }
      if (typeof args.scriptPath === "string" && args.scriptPath.trim()) {
        return L(
          `执行脚本文件（${args.scriptPath.length} 字符路径）`,
          `Evaluate script file (${args.scriptPath.length}-char path)`,
        );
      }
      const len = typeof args.script === "string" ? args.script.length : 0;
      return L(`执行脚本（${len} 字符）`, `Evaluate script (${len} chars)`);
    }
    case "get_console_errors":
      return L("读取 console 错误摘要", "Read console error summary");
    case "get_network_errors":
      return L("读取网络错误摘要", "Read network error summary");
    case "clear_console":
      return L(
        `清空调试缓冲（${typeof args.target === "string" ? args.target : "all"}）`,
        `Clear debug buffer (${typeof args.target === "string" ? args.target : "all"})`,
      );
    case "get_console": {
      const limit =
        typeof args.limit === "number"
          ? args.limit
          : BUDGET.devtoolsDefaultLimit;
      return L(
        `读取 console 缓冲（最近 ${limit} 条）`,
        `Read console buffer (last ${limit})`,
      );
    }
    case "get_network": {
      const limit =
        typeof args.limit === "number"
          ? args.limit
          : BUDGET.devtoolsDefaultLimit;
      const flags = [
        args.includeBody === true ? (mainLang() === "en" ? "with body" : "含 body") : "",
        args.includeShape === true ? "shape" : "",
        typeof args.requestId === "string" && args.requestId.trim() ? `id=${args.requestId.trim()}` : "",
        typeof args.responseFilePath === "string" && args.responseFilePath.trim()
          ? `save=${pathBaseName(args.responseFilePath.trim())}`
          : "",
      ].filter(Boolean);
      const zhSuffix = flags.length ? `，${flags.join("，")}` : "";
      const enSuffix = flags.length ? `, ${flags.join(", ")}` : "";
      return L(
        `读取 network 缓冲（最近 ${limit} 条${zhSuffix}）`,
        `Read network buffer (last ${limit}${enSuffix})`,
      );
    }
    case "list_mocks":
      return L("列出 Mock 路由", "List mock routes");
    case "set_mock_enabled": {
      const id = String(args.ruleId ?? L("(无效)", "(invalid)"));
      return args.releasePending === true && args.enabled === undefined
        ? L(`放行挂起的 Mock 响应 ${id}`, `Release pending mock responses ${id}`)
        : args.enabled === true
          ? L(`启用 Mock 规则 ${id}`, `Enable mock rule ${id}`)
          : L(`暂停 Mock 规则 ${id}`, `Pause mock rule ${id}`);
    }
    case "clear_mocks":
      return args.ruleId
        ? L(`删除 Mock 规则 ${String(args.ruleId)}`, `Remove mock rule ${String(args.ruleId)}`)
        : L("清除全部 Mock 路由", "Clear all mock routes");
    case "list_pages":
      return L("列出标签页", "List tabs");
    case "select_page": {
      const pid = typeof args.pageId === "string" ? args.pageId : L("(无效)", "(invalid)");
      return L(`切换标签页 pageId=${pid}`, `Select tab pageId=${pid}`);
    }
    default:
      return undefined;
  }
}
