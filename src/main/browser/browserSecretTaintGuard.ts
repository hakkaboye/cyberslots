/// <reference path="./playwrightUtilsBundle.d.ts" />
/**
 * browserSecretTaintGuard —— Wave 4 Step 4.1 浏览器层秘密凭据准入、唯一 `prepare/executeSecretFill`
 * 原子前置 taint 协议与通道 A/B/C/E(浏览器侧) 全链路污点守卫叶子模块。
 *
 * 架构红线（严守 check-deps D7/D8/D17、browser-arch-guard B3/B4/B5/B6 与 arch-budget-guard 400 分支）：
 * - 独立叶子模块：使 `BrowserService.ts` 保持零净增分支；
 * - 零 `./policy*` 导入（B4）、零写盘/临时目录原语（B5）、零 `isBuiltinHost` / `*.mode === 'builtin'`（B6）、
 *   零 L3 工具文件导入（B3，通过回调接收 `resolveUidObjectId` 与采集器释放钩子）；
 * - 解密前五重硬检：仅零 TCP 进程内 builtin 宿主 + 主进程 V8 Inspector 单调锁存 + Electron 宿主无调试开关
 *   + 无 Playwright `pw:protocol`/`DEBUG_FILE` 协议日志 + 无 `preload-error` + `safeStorage` 可用；
 * - 含明文的 `Runtime.callFunctionOn` 直接经原生已附着 `tab.dbg.sendCommand`（`directCdpSend`）发送，
 *   物理绕过 Playwright `CRConnection` / `debugProtocolLogger()`，明文仅经 CDP `arguments` 瞬态传入、零源码拼接。
 */

import * as inspector from "node:inspector";

import { app } from "electron";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import pwUtilsBundle from "playwright-core/lib/utilsBundle";

import type { BrowserActionPreview, BrowserPanelState, EngineId } from "@shared/types";

import { L } from "../i18n";
import {
  formatBuiltinIsolatedPartition,
  formatBuiltinSecretContextId,
  formatManagedSecretContextId,
  type SecretContextId,
  type SecretContextRegistry,
} from "../infra/secretContextRegistry";
import {
  jpegSize,
  redactUrlForMeta,
  type ScreencastFrameOut,
} from "./browserScreencast";
import { errorEnvelopeResult } from "./errorEnvelope";
import type { BrowserHostLike } from "./hostTypes";
import { parseKeySequence } from "./keyAlias";
import { resolvePageDriver, type PageDriver } from "./pageDriver";
import { callObjectFn } from "./pageEval";
import type { PageLedger } from "./pageIdentity";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import {
  containsSecretLeaseRef,
  normalizeExactSecretOrigin,
  parseSecretLeaseRef,
  type ScopedTestLeaseManager,
  type SecretCredentialStore,
} from "./secretCredentialStore";
import type { IsolatedContextPageMeta, SessionBucket } from "./sessionBucket";
import { originKeyOfUrl } from "./snapshotWire";
import type { BrowserToolDef } from "./toolDefs";
import { markSkipErrorEnvProbe, textResult, type PageToolResult } from "./toolResult";
import { effectiveTier } from "./toolSpec";

export type SecretIneligibilityReason =
  | "requires-inprocess-builtin-transport"
  | "main-process-inspector-active"
  | "host-debugger-active"
  | "playwright-protocol-logging-active"
  | "isolated-preload-error"
  | "safe-storage-unavailable";

export type SecretCredentialsCapability =
  | { available: true }
  | { available: false; reason: SecretIneligibilityReason };

export interface SecretGuardEnvProbe {
  inspectorUrl?: () => string | undefined;
  execArgv?: () => readonly string[];
  argv?: () => readonly string[];
  hasCommandLineSwitch?: (name: string) => boolean;
  env?: () => NodeJS.ProcessEnv;
  runtimeProtocolDebugEnabled?: () => boolean;
}

export class SecretGuardError extends Error {
  constructor(
    readonly errorCode: string,
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = "SecretGuardError";
  }
}

const INSPECT_FLAG_RE = /^--(?:inspect(?:-(?:brk(?:-node)?|port|wait|publish-uid))?|debug-port)(?:=|$)/;
const INSPECT_SWITCHES = [
  "inspect",
  "inspect-brk",
  "inspect-brk-node",
  "inspect-port",
  "inspect-wait",
  "inspect-publish-uid",
  "debug-port",
] as const;

const HOST_DEBUG_FLAG_RE = /^--(?:remote-debugging-port|remote-debugging-pipe|log-net-log)(?:=|$)/;
const HOST_DEBUG_SWITCHES = [
  "remote-debugging-port",
  "remote-debugging-pipe",
  "log-net-log",
] as const;

/** 进程级单调锁存：一旦观察到主进程 V8 Inspector 活跃，即便后续 `inspector.close()` 亦永久锁存拒绝解密。 */
let inspectorEverActive = false;

/** 仅限单测清理进程级单调锁存使用。 */
export function resetSecretGuardLatchesForTest(): void {
  inspectorEverActive = false;
}

function defaultHasCommandLineSwitch(name: string): boolean {
  try {
    return typeof app?.commandLine?.hasSwitch === "function" && app.commandLine.hasSwitch(name);
  } catch {
    return false;
  }
}

function defaultInspectorUrl(): string | undefined {
  try {
    return typeof inspector.url === "function" ? inspector.url() : undefined;
  } catch {
    return undefined;
  }
}

function defaultRuntimeProtocolDebugEnabled(): boolean {
  try {
    // Playwright coreBundle 的 `debugLogger.isEnabled('protocol')` 直接委托 `utilsBundle.debug.enabled('pw:protocol')`；
    // 采用默认导入以兼容 CJS 与 ESM 运行时（如 electron-vite 产物与 ESM 验收运行器）。
    const dbg = pwUtilsBundle?.debug;
    return typeof dbg?.enabled === "function" && dbg.enabled("pw:protocol");
  } catch {
    return false;
  }
}

/**
 * 精确模拟 `debug` 包的 `DEBUG` 环境变量匹配语义（覆盖 `pw:protocol`、`pw:*`、`*` 及 `-pattern` 排除规则）。
 */
export function matchesDebugNamespace(rawDebug: string | undefined, target: string): boolean {
  if (!rawDebug || !rawDebug.trim()) return false;
  const tokens = rawDebug.split(/[\s,]+/).filter(Boolean);
  const skips: RegExp[] = [];
  const names: RegExp[] = [];
  for (const token of tokens) {
    const isSkip = token.startsWith("-");
    const rawPattern = isSkip ? token.slice(1) : token;
    if (!rawPattern) continue;
    const escaped = rawPattern
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*?");
    const re = new RegExp(`^${escaped}$`);
    if (isSkip) skips.push(re);
    else names.push(re);
  }
  for (const re of skips) {
    if (re.test(target)) return false;
  }
  for (const re of names) {
    if (re.test(target)) return true;
  }
  return false;
}

/** 检测主进程是否曾开启或通过命令行携带任意 V8 Inspector 调试参数（单调锁存）。 */
export function isMainProcessInspectorActive(probe?: SecretGuardEnvProbe): boolean {
  const url = (probe?.inspectorUrl ?? defaultInspectorUrl)();
  if (url) {
    if (!probe?.inspectorUrl) inspectorEverActive = true;
    return true;
  }
  if (!probe?.inspectorUrl && inspectorEverActive) return true;
  const execArgv = (probe?.execArgv ?? (() => process.execArgv))();
  if (execArgv.some((arg) => INSPECT_FLAG_RE.test(arg))) {
    if (!probe?.execArgv) inspectorEverActive = true;
    return true;
  }
  const argv = (probe?.argv ?? (() => process.argv))();
  if (argv.some((arg) => INSPECT_FLAG_RE.test(arg))) {
    if (!probe?.argv) inspectorEverActive = true;
    return true;
  }
  const env = (probe?.env ?? (() => process.env))();
  const nodeOpts = typeof env.NODE_OPTIONS === "string" ? env.NODE_OPTIONS.trim() : "";
  if (nodeOpts && nodeOpts.split(/\s+/).some((tok) => INSPECT_FLAG_RE.test(tok))) {
    if (!probe?.env) inspectorEverActive = true;
    return true;
  }
  const hasSwitch = probe?.hasCommandLineSwitch ?? defaultHasCommandLineSwitch;
  if (INSPECT_SWITCHES.some((sw) => hasSwitch(sw))) {
    if (!probe?.hasCommandLineSwitch) inspectorEverActive = true;
    return true;
  }
  return false;
}

/** 检测 Electron 宿主是否携带 Chromium 远程调试或网络明文落盘开关。 */
export function isHostChromiumDebuggerActive(probe?: SecretGuardEnvProbe): boolean {
  const hasSwitch = probe?.hasCommandLineSwitch ?? defaultHasCommandLineSwitch;
  if (HOST_DEBUG_SWITCHES.some((sw) => hasSwitch(sw))) return true;
  const argv = (probe?.argv ?? (() => process.argv))();
  return argv.some((arg) => HOST_DEBUG_FLAG_RE.test(arg));
}

/** 检测 Playwright 协议日志（`DEBUG_FILE` / `PWDEBUG` / `DEBUG` 匹配 `pw:protocol` / 运行期 `debug.enabled('pw:protocol')`）。 */
export function isPlaywrightProtocolLoggingEnabled(probe?: SecretGuardEnvProbe): boolean {
  const env = (probe?.env ?? (() => process.env))();
  if (typeof env.DEBUG_FILE === "string" && env.DEBUG_FILE.trim().length > 0) return true;
  if (typeof env.PWDEBUG === "string" && env.PWDEBUG.trim().length > 0) return true;
  if (matchesDebugNamespace(env.DEBUG, "pw:protocol")) return true;
  return (probe?.runtimeProtocolDebugEnabled ?? defaultRuntimeProtocolDebugEnabled)();
}

/**
 * 评估当前宿主与运行环境是否满足秘密凭据测试准入（供 `get_capabilities` 与三处解密前硬检共用）。
 * 严禁在返回 `{ available: false }` 时调用 `safeStorage.decryptString()`。
 */
export function getSecretCredentialsCapability(opts: {
  host: BrowserHostLike;
  secretRegistry?: SecretContextRegistry;
  secretContextId?: SecretContextId;
  store?: Pick<SecretCredentialStore, "isEncryptionAvailable">;
  probe?: SecretGuardEnvProbe;
}): SecretCredentialsCapability {
  const driver = resolvePageDriver(opts.host);
  if (!driver.isBuiltin) {
    return { available: false, reason: "requires-inprocess-builtin-transport" };
  }
  if (isMainProcessInspectorActive(opts.probe)) {
    return { available: false, reason: "main-process-inspector-active" };
  }
  if (isHostChromiumDebuggerActive(opts.probe)) {
    return { available: false, reason: "host-debugger-active" };
  }
  if (isPlaywrightProtocolLoggingEnabled(opts.probe)) {
    return { available: false, reason: "playwright-protocol-logging-active" };
  }
  if (opts.secretContextId && opts.secretRegistry?.hasPreloadError(opts.secretContextId)) {
    return { available: false, reason: "isolated-preload-error" };
  }
  if (opts.store && !opts.store.isEncryptionAvailable()) {
    return { available: false, reason: "safe-storage-unavailable" };
  }
  return { available: true };
}

/** 租约签发、`prepareSecretFill` 与 `executeSecretFill` 解密前统一同步硬检。 */
export function assertSecretHostEligible(opts: {
  host: BrowserHostLike;
  secretRegistry?: SecretContextRegistry;
  secretContextId?: SecretContextId;
  store?: Pick<SecretCredentialStore, "isEncryptionAvailable">;
  probe?: SecretGuardEnvProbe;
}): void {
  const cap = getSecretCredentialsCapability(opts);
  if (!cap.available) {
    throw new SecretGuardError(
      "SECRET_HOST_INELIGIBLE",
      cap.reason,
      L(
        `当前宿主或运行环境不满足秘密凭据安全前置（${cap.reason}），已拒绝解密或签发`,
        `Current host or runtime does not satisfy secret credential security preconditions (${cap.reason}); refusing decrypt/issue`,
      ),
    );
  }
}

// ------------------------------------------------------------ 通道 A：跨页上下文解析与盲态策略

export const BLIND_MODE_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "click",
  "fill",
  "navigate_page",
  "close_page",
  "press_key",
  "handle_dialog",
]);

export const BLIND_MODE_SAFE_KEYS: ReadonlySet<string> = new Set([
  "Enter",
  "Tab",
  "Shift+Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Backspace",
  "Delete",
  "Space",
]);

const FORBIDDEN_MODIFIER_KEY_RE = /(?:^|\+)(?:Control|ControlOrMeta|Ctrl|Meta|Alt|Insert|Copy|Cut)(?:\+|$)/i;
const ORACLE_SELECTOR_PATTERNS: ReadonlyArray<RegExp> = [
  /[\[\]]/,
  /:has-text\s*\(/i,
  /:text(?:-is|-matches)?\s*\(/i,
  /:contains\s*\(/i,
  /:has\s*\(/i,
  /(?:^|>>|\s)text\s*=/i,
  /(?:^|>>|\s)xpath\s*=/i,
  />>/,
  /\/\//,
  /\btext\s*\(\s*\)/i,
  /\b(?:contains|starts-with|normalize-space|substring|concat)\s*\(/i,
  /=/,
];

/** 盲态防 Oracle 选择器校验：仅放行纯结构/ID/类/标签选择器，硬拒属性匹配、文本匹配与 XPath 谓词。 */
export function isTaintedOracleSelector(selector: string): boolean {
  const trimmed = selector.trim();
  if (!trimmed) return false;
  return ORACLE_SELECTOR_PATTERNS.some((re) => re.test(trimmed));
}

export function taintedActionSummary(toolName: string): string {
  return L(`受保护上下文动作：${toolName}`, `Protected context action: ${toolName}`);
}

export function taintedApprovalReason(toolName: string): string {
  return L(
    `受保护测试凭据上下文的盲态操作（${toolName}）需要逐次审批`,
    `Blind-mode action (${toolName}) in a protected test credential context requires per-call approval`,
  );
}

/** 解析页面所属的跨层 `SecretContextId`（覆盖 PageRuntimeSession / BuiltinPageMeta / isolatedContextOfPage / builtin tab list）。 */
export function resolvePageSecretContextId(
  ref: SessionBucket | undefined,
  page: Page | undefined,
  driver?: PageDriver,
  sessionId?: string,
): SecretContextId | undefined {
  if (ref && page) {
    const ps = ref.sessionFor(page);
    if (ps?.secretContextId) return ps.secretContextId;
    const bMeta = ref.builtinPageMeta.get(page);
    if (bMeta?.secretContextId) return bMeta.secretContextId;
    const isoMeta = ref.isolatedContextOfPage?.get(page);
    if (isoMeta?.secretContextId) return isoMeta.secretContextId;
    if (bMeta && driver?.isBuiltin && sessionId) {
      const liveTab = driver
        .listTabs(sessionId, { includeFrozen: true })
        .find((t) => t.epoch === bMeta.epoch && t.tabId === bMeta.tabId);
      if (liveTab?.secretContextId) return liveTab.secretContextId;
    }
  }
  return undefined;
}

/** 预解析某次工具调用目标的 `SecretContextId`（优先显式 `page` / `args.pageId`，回落会话活动页；
 *  仅 `new_page` 消费 `args.isolatedContext` 且不受伪造 `args.pageId` 干扰，其余工具一律忽略伪造 `isolatedContext`；
 *  `handle_dialog` 省略 `pageId` 时优先解析当前挂起弹窗实际目标页，多弹窗时优先命中已 tainted 上下文）。 */
export function resolveToolSecretContextId(
  host: BrowserHostLike,
  pages: ReadonlyMap<string, SessionBucket>,
  ledger: PageLedger,
  sessionId: string,
  args: Record<string, unknown>,
  resolvedPage?: Page,
  toolName?: string,
  secretRegistry?: SecretContextRegistry,
): SecretContextId | undefined {
  const driver = resolvePageDriver(host);
  const bucket = pages.get(sessionId);
  const namedIsolated =
    typeof args.isolatedContext === "string" && args.isolatedContext.trim()
      ? args.isolatedContext.trim()
      : undefined;
  const resolveNamedIsolated = (name: string): SecretContextId =>
    driver.isBuiltin
      ? formatBuiltinSecretContextId(
          formatBuiltinIsolatedPartition(sessionId, { kind: "named", name }),
        )
      : formatManagedSecretContextId(sessionId, `name:${name}`);
  if (resolvedPage) {
    // 显式已解析页面以该页自身隔离归属为准（普通页返回 undefined，绝不回落至活动页的 tainted 上下文！）
    return resolvePageSecretContextId(bucket, resolvedPage, driver, sessionId);
  }
  // 仅 `new_page` 消费 `args.isolatedContext`：先按具名 `isolatedContext` 推导规范上下文，且绝不允许附带伪造 `pageId` 绕过预检/审批脱敏。
  if (toolName === "new_page") {
    if (namedIsolated) return resolveNamedIsolated(namedIsolated);
    if (args.isolatedContext === true) return undefined;
  } else {
    const explicitPageId =
      typeof args.pageId === "string" && args.pageId.trim() ? args.pageId.trim() : undefined;
    if (explicitPageId) {
      const rec = ledger.get(explicitPageId);
      if (rec && (rec.owner === undefined || rec.owner === sessionId)) {
        const p = rec.page as Page;
        const fromRec = resolvePageSecretContextId(bucket, p, driver, sessionId);
        if (fromRec) return fromRec;
        if (rec.builtin && driver.isBuiltin) {
          const t = driver
            .listTabs(sessionId, { includeFrozen: true })
            .find((tab) => tab.epoch === rec.builtin!.epoch && tab.tabId === rec.builtin!.tabId);
          if (t?.secretContextId) return t.secretContextId;
        }
        return undefined;
      }
      const dormant = ledger.builtinKeyOf(explicitPageId);
      if (dormant && driver.isBuiltin) {
        const t = driver
          .listTabs(sessionId, { includeFrozen: true })
          .find((tab) => tab.epoch === dormant.epoch && tab.tabId === dormant.tabId);
        return t?.secretContextId;
      }
      // 显式传入 pageId 但该页不属于本会话隔离上下文：绝不借用活动页污点身份
      return undefined;
    }
    // `handle_dialog` 省略 `pageId` 时以当前挂起弹窗实际目标页为准（与锁内路由同源）；
    // 多弹窗时优先命中已 tainted 上下文，防先登记的干净隔离页遮蔽 tainted 候选页导致审批卡或 DIALOG_AMBIGUOUS 泄漏。
    if (toolName === "handle_dialog" && bucket) {
      const liveDialogs = bucket.livePendingDialogs();
      if (liveDialogs.length === 1) {
        return resolvePageSecretContextId(bucket, liveDialogs[0]!.page, driver, sessionId);
      }
      if (liveDialogs.length > 1) {
        let firstIsolated: SecretContextId | undefined;
        for (const d of liveDialogs) {
          const c = resolvePageSecretContextId(bucket, d.page, driver, sessionId);
          if (!c) continue;
          if (secretRegistry?.isContextTainted(c)) return c;
          firstIsolated ??= c;
        }
        if (firstIsolated) return firstIsolated;
      }
    }
  }
  const active = bucket?.activePage();
  if (active) {
    const fromActive = resolvePageSecretContextId(bucket, active, driver, sessionId);
    if (fromActive) return fromActive;
  }
  if (driver.isBuiltin) {
    const activeTab = driver.listTabs(sessionId, { includeFrozen: true }).find((t) => t.active);
    if (activeTab?.secretContextId) return activeTab.secretContextId;
  }
  return undefined;
}

/** 拦截非 `fill` 工具（含 `fill_form` / `evaluate_script`）或 `fill` 非 `value` 字段夹带 `cs-secret://` 占位符。 */
export function checkSecretPlaceholderUsage(
  toolName: string,
  args: Record<string, unknown>,
): PageToolResult | undefined {
  if (toolName !== "fill") {
    if (containsSecretLeaseRef(args)) {
      return markSkipErrorEnvProbe(
        errorEnvelopeResult({
          errorCode: "SECRET_PLACEHOLDER_FORBIDDEN",
          category: "policy",
          recoverable: false,
          error: L(
            `测试凭据占位符仅允许单字段 fill 的 value 消费，${toolName} 禁止使用 cs-secret://`,
            `Test credential placeholders may only be consumed by single-field fill(value); ${toolName} forbids cs-secret://`,
          ),
        }),
      );
    }
    return undefined;
  }
  for (const [k, v] of Object.entries(args)) {
    if (k === "value") continue;
    if (containsSecretLeaseRef(v)) {
      return markSkipErrorEnvProbe(
        errorEnvelopeResult({
          errorCode: "SECRET_PLACEHOLDER_FORBIDDEN",
          category: "policy",
          recoverable: false,
          error: L(
            "测试凭据占位符仅允许传入 fill.value 字段",
            "Test credential placeholders are only allowed in fill.value",
          ),
        }),
      );
    }
  }
  const parsed = parseSecretLeaseRef(args.value);
  if (parsed.kind === "invalid") {
    return markSkipErrorEnvProbe(
      errorEnvelopeResult({
        errorCode: "SECRET_LEASE_INVALID",
        category: "arg",
        recoverable: false,
        error: L("测试凭据租约占位符格式无效", "Invalid test credential lease placeholder format"),
      }),
    );
  }
  return undefined;
}

/** 通道 A：当目标页面所属上下文已 tainted 时，强制执行盲态白名单 + 防 Oracle 选择器 + 安全按键 + 纯 http(s) 导航。 */
export function evaluateTaintedToolPolicy(
  toolName: string,
  args: Record<string, unknown>,
  pageId?: string,
): { allowed: true } | { allowed: false; errorCode: string; result: PageToolResult } {
  if (toolName === "list_pages" || toolName === "get_capabilities") {
    return { allowed: true };
  }
  const fail = (errorCode: string): { allowed: false; errorCode: string; result: PageToolResult } => ({
    allowed: false,
    errorCode,
    result: markSkipErrorEnvProbe(
      textResult(
        JSON.stringify({
          ok: false,
          errorCode,
          ...(pageId ? { pageId } : {}),
        }),
        true,
      ),
    ),
  });
  if (!BLIND_MODE_ALLOWED_TOOLS.has(toolName)) {
    return fail("TAINTED_CONTEXT_BLOCKED");
  }
  if (toolName === "click" || toolName === "fill") {
    if (typeof args.selector === "string" && isTaintedOracleSelector(args.selector)) {
      return fail("TAINTED_SELECTOR_FORBIDDEN");
    }
    return { allowed: true };
  }
  if (toolName === "navigate_page") {
    if (
      (typeof args.initScript === "string" && args.initScript.trim()) ||
      (typeof args.initScriptPath === "string" && args.initScriptPath.trim()) ||
      (typeof args.html === "string" && args.html.trim())
    ) {
      return fail("TAINTED_NAV_FORBIDDEN");
    }
    const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
    let okHttp = false;
    try {
      const u = new URL(rawUrl);
      okHttp = u.protocol === "http:" || u.protocol === "https:";
    } catch {
      okHttp = false;
    }
    if (!okHttp) return fail("TAINTED_NAV_FORBIDDEN");
    return { allowed: true };
  }
  if (toolName === "press_key") {
    const parsed = parseKeySequence(String(args.keys ?? ""));
    if (!parsed.ok || parsed.keys.length === 0) return fail("TAINTED_KEY_FORBIDDEN");
    for (const k of parsed.keys) {
      if (FORBIDDEN_MODIFIER_KEY_RE.test(k) || !BLIND_MODE_SAFE_KEYS.has(k)) {
        return fail("TAINTED_KEY_FORBIDDEN");
      }
    }
    return { allowed: true };
  }
  return { allowed: true };
}

/** 从工具结果或错误提取纯错误码枚举（绝不外泄页面文本/标题/URL/原始报错）。 */
export function extractSanitizedErrorCode(resultOrError: PageToolResult | string | undefined): string {
  if (!resultOrError) return "ACTION_FAILED";
  const text =
    typeof resultOrError === "string"
      ? resultOrError
      : resultOrError.content[0]?.type === "text"
        ? resultOrError.content[0].text
        : "";
  try {
    const parsed = JSON.parse(text) as { errorCode?: unknown };
    if (typeof parsed?.errorCode === "string" && /^[A-Z0-9_]{2,64}$/.test(parsed.errorCode)) {
      return parsed.errorCode;
    }
  } catch {
    /* not JSON */
  }
  const codeMatch = text.match(/\b([A-Z][A-Z0-9_]{2,48})\b/);
  return codeMatch?.[1] ?? "ACTION_FAILED";
}

/** 通道 A 盲态回执净化：仅输出 `{ ok, errorCode?, pageId? }`，抑制快照/标题/URL/DOM/[delta]/[env]。 */
export function sanitizeTaintedToolResult(
  result: PageToolResult,
  pageId?: string,
): { result: PageToolResult; errorCode?: string } {
  if (!result.isError) {
    return {
      result: markSkipErrorEnvProbe(
        textResult(
          JSON.stringify({
            ok: true,
            ...(pageId ? { pageId } : {}),
          }),
          false,
        ),
      ),
    };
  }
  const errorCode = extractSanitizedErrorCode(result);
  return {
    errorCode,
    result: markSkipErrorEnvProbe(
      textResult(
        JSON.stringify({
          ok: false,
          errorCode,
          ...(pageId ? { pageId } : {}),
        }),
        true,
      ),
    ),
  };
}

// ------------------------------------------------------------ 唯一 prepare/executeSecretFill 原子写入协议

export interface PreparedSecretFill {
  readonly leaseId: string;
  readonly secretContextId: SecretContextId;
  readonly expectedOrigin: string;
  readonly page: Page;
  readonly webContentsId: number;
  readonly targetSessionId?: string;
}

/**
 * Step 1：`prepareSecretFill`（在 `beginInFlightAction`、`buildPreview`、`requestApproval` 之前执行）：
 * 1) 校验宿主/调试器/协议日志/safeStorage/preload-error；
 * 2) 校验目标页属合法隔离上下文且携带 `secretContextId`；
 * 3) 校验租约归属/有效期/精确 origin（此时绝不解密、绝不消费 one-shot）；
 * 4) 同步调用 `secretRegistry.markTainted(secretContextId, ...)` 抢在一切页面交互与审批构卡前封口全部通道。
 */
export function prepareSecretFill(opts: {
  sessionId: string;
  args: Record<string, unknown>;
  host: BrowserHostLike;
  pages: ReadonlyMap<string, SessionBucket>;
  page: Page | undefined;
  secretRegistry: SecretContextRegistry | undefined;
  store: SecretCredentialStore | undefined;
  leaseManager: ScopedTestLeaseManager | undefined;
  probe?: SecretGuardEnvProbe;
}):
  | { ok: true; prepared: PreparedSecretFill }
  | { ok: false; errorCode: string; result: PageToolResult } {
  const fail = (errorCode: string, message: string): { ok: false; errorCode: string; result: PageToolResult } => ({
    ok: false,
    errorCode,
    result: markSkipErrorEnvProbe(
      textResult(JSON.stringify({ ok: false, errorCode, error: message }), true),
    ),
  });

  const parsed = parseSecretLeaseRef(opts.args.value);
  if (parsed.kind !== "valid") {
    return fail("SECRET_LEASE_INVALID", L("无效的测试凭据占位符", "Invalid test credential placeholder"));
  }
  if (!opts.secretRegistry || !opts.store || !opts.leaseManager) {
    return fail(
      "SECRET_SERVICE_UNAVAILABLE",
      L("测试凭据服务未就绪", "Secret credential service is unavailable"),
    );
  }
  if (typeof opts.args.selector === "string" && isTaintedOracleSelector(opts.args.selector)) {
    return fail(
      "TAINTED_SELECTOR_FORBIDDEN",
      L("秘密填充禁止使用属性/文本匹配选择器", "Secret fill forbids attribute/text matching selectors"),
    );
  }

  // 先做宿主级基础准入（零 TCP builtin / 无 inspector / 无 Chromium 调试 / 无 Playwright 协议日志 / safeStorage 可用）
  try {
    assertSecretHostEligible({
      host: opts.host,
      secretRegistry: opts.secretRegistry,
      store: opts.store,
      probe: opts.probe,
    });
  } catch (err) {
    const ge = err instanceof SecretGuardError ? err : undefined;
    return fail(ge?.errorCode ?? "SECRET_HOST_INELIGIBLE", ge?.reason ?? "ineligible");
  }

  const page = opts.page;
  if (!page || page.isClosed()) {
    return fail(
      "SECRET_TARGET_UNAVAILABLE",
      L("秘密填充需要已就绪的隔离上下文页面", "Secret fill requires a live isolated context page"),
    );
  }
  const driver = resolvePageDriver(opts.host);
  const bucket = opts.pages.get(opts.sessionId);
  const secretContextId = resolvePageSecretContextId(bucket, page, driver, opts.sessionId);
  if (!secretContextId) {
    return fail(
      "SECRET_REQUIRES_ISOLATED_CONTEXT",
      L(
        "秘密测试凭据仅允许填充到 isolatedContext 隔离上下文页签中",
        "Secret test credentials may only be filled into an isolatedContext tab",
      ),
    );
  }

  // 带上具体 secretContextId 复核 preload-error 失活集合
  try {
    assertSecretHostEligible({
      host: opts.host,
      secretRegistry: opts.secretRegistry,
      secretContextId,
      store: opts.store,
      probe: opts.probe,
    });
  } catch (err) {
    const ge = err instanceof SecretGuardError ? err : undefined;
    return fail(ge?.errorCode ?? "SECRET_HOST_INELIGIBLE", ge?.reason ?? "ineligible");
  }

  const currentOrigin = normalizeExactSecretOrigin(originKeyOfUrl(page.url()));
  if (!currentOrigin) {
    return fail(
      "SECRET_ORIGIN_MISMATCH",
      L("当前页面不是精确 http(s) 源，拒绝秘密填充", "Current page is not a valid http(s) origin"),
    );
  }
  const verdict = opts.leaseManager.validateLease(parsed.leaseId, opts.sessionId, currentOrigin);
  if (!verdict.ok) {
    return fail(verdict.code, verdict.code);
  }

  const bMeta = bucket?.builtinPageMeta.get(page);
  const liveTab = bMeta
    ? driver
        .listTabs(opts.sessionId, { includeFrozen: true })
        .find((t) => t.epoch === bMeta.epoch && t.tabId === bMeta.tabId)
    : driver
        .listTabs(opts.sessionId, { includeFrozen: true })
        .find((t) => t.secretContextId === secretContextId);
  if (!liveTab || typeof liveTab.webContentsId !== "number") {
    return fail(
      "SECRET_TARGET_UNAVAILABLE",
      L("无法解析隔离页签原生 webContentsId，拒绝秘密填充", "Could not resolve native webContentsId for isolated tab"),
    );
  }
  if (driver.isDebuggerAttached && !driver.isDebuggerAttached(liveTab.webContentsId)) {
    return fail(
      "SECRET_DEBUGGER_NOT_ATTACHED",
      L(
        "隔离页签调试器或剪贴板守卫尚未就绪，拒绝秘密填充",
        "Isolated tab debugger or clipboard guard is not ready",
      ),
    );
  }

  // 原子前置 taint：抢在 buildPreview / requestApproval / 任何页面交互前同步通知全进程封口！
  opts.secretRegistry.markTainted(secretContextId, {
    sessionId: opts.sessionId,
    origin: verdict.lease.origin,
    reason: "secret-fill-prepare",
  });

  return {
    ok: true,
    prepared: {
      leaseId: parsed.leaseId,
      secretContextId,
      expectedOrigin: verdict.lease.origin,
      page,
      webContentsId: liveTab.webContentsId,
    },
  };
}

/**
 * 静态纯函数声明（零源码拼接明文）：明文仅经 CDP `arguments[0]` 传入，在单次 renderer JS 执行轮内
 * 原子校验本帧/顶帧/全部 `ancestorOrigins` 与 `HTMLInputElement[type=password]`，再经原型 setter 写入。
 */
export const ATOMIC_SECRET_FILL_FN_DECL = `function(secretValue, expectedOrigin) {
  try {
    var checkOrigin = function() {
      var proto = window.location.protocol;
      if (proto !== "http:" && proto !== "https:") return false;
      if (!expectedOrigin || window.location.origin !== expectedOrigin) return false;
      if (window.top !== window) {
        try {
          if (window.top.location.origin !== expectedOrigin) return false;
        } catch (e) {
          return false;
        }
        var ancestors = window.location.ancestorOrigins;
        if (!ancestors || typeof ancestors.length !== "number") return false;
        for (var i = 0; i < ancestors.length; i++) {
          if (ancestors[i] !== expectedOrigin) return false;
        }
      }
      return true;
    };
    if (!checkOrigin()) return "ORIGIN_MISMATCH";
    var typeDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "type");
    var getType = typeDesc && typeDesc.get;
    if (typeof getType !== "function") return "NOT_PASSWORD_INPUT";
    if (!(this instanceof HTMLInputElement) || getType.call(this) !== "password" || !this.isConnected || this.disabled || this.readOnly) {
      return "NOT_PASSWORD_INPUT";
    }
    this.focus({ preventScroll: true });
    if (!checkOrigin()) return "ORIGIN_MISMATCH";
    if (!this.isConnected || getType.call(this) !== "password" || this.disabled || this.readOnly) {
      return "TARGET_DETACHED";
    }
    var desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    var setter = desc && desc.set;
    if (typeof setter !== "function") return "NOT_PASSWORD_INPUT";
    setter.call(this, secretValue);
    this.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
    return "OK";
  } catch (e) {
    return "ORIGIN_MISMATCH";
  }
}`;

export type SecretFillStatusEnum = "OK" | "ORIGIN_MISMATCH" | "NOT_PASSWORD_INPUT" | "TARGET_DETACHED";

/**
 * Step 2：`executeSecretFill`（严格 4 步原子写入）：
 * 1) 解密前异步解析 `objectId`（`uid` 走 `resolveUidObjectId`，`selector` 走无源码拼接 `callObjectFn`）并确认原生 `tab.dbg` 已附着；
 * 2) 零 `await` 同步连调 `assertSecretHostEligible` → `safeStorage.decryptString()`；
 * 3) 经原生 `tab.dbg.sendCommand`（`directCdpSend`）直发单次 `Runtime.callFunctionOn`（物理绕过 Playwright `CRConnection`）；
 * 4) `finally` 释放全部中间与目标 `objectId`。
 */
export async function executeSecretFill(opts: {
  sessionId: string;
  prepared: PreparedSecretFill;
  args: Record<string, unknown>;
  ps: PageRuntimeSession;
  pageId?: string;
  host: BrowserHostLike;
  secretRegistry: SecretContextRegistry;
  store: SecretCredentialStore;
  leaseManager: ScopedTestLeaseManager;
  getPageCdp: (ps: PageRuntimeSession, page: Page) => Promise<CDPSession>;
  resolveUidObjectId: (ps: PageRuntimeSession, cdp: CDPSession, uid: number) => Promise<string>;
  probe?: SecretGuardEnvProbe;
}): Promise<PageToolResult> {
  const { prepared, pageId } = opts;
  const fail = (errorCode: string): PageToolResult =>
    markSkipErrorEnvProbe(
      textResult(
        JSON.stringify({
          ok: false,
          errorCode,
          ...(pageId ? { pageId } : {}),
        }),
        true,
      ),
    );

  if (!opts.secretRegistry.isContextTainted(prepared.secretContextId)) {
    return fail("SECRET_CONTEXT_NOT_TAINTED");
  }
  if (prepared.page.isClosed()) {
    return fail("TARGET_DETACHED");
  }
  const driver = resolvePageDriver(opts.host);
  if (!driver.isBuiltin || !driver.directCdpSend || !driver.isDebuggerAttached) {
    return fail("SECRET_HOST_INELIGIBLE");
  }
  if (!driver.isDebuggerAttached(prepared.webContentsId)) {
    return fail("SECRET_DEBUGGER_NOT_ATTACHED");
  }

  const objectsToRelease: string[] = [];
  let cdp: CDPSession | undefined;
  try {
    // 1) 解密前先异步解析目标元素 objectId（不涉及任何明文！）
    cdp = await opts.getPageCdp(opts.ps, prepared.page);
    const uid = typeof opts.args.uid === "number" ? opts.args.uid : undefined;
    const selector = typeof opts.args.selector === "string" ? opts.args.selector.trim() : "";
    let targetObjectId: string | undefined;

    if (uid !== undefined) {
      targetObjectId = await opts.resolveUidObjectId(opts.ps, cdp, uid);
      objectsToRelease.push(targetObjectId);
    } else if (selector) {
      if (isTaintedOracleSelector(selector)) {
        return fail("TAINTED_SELECTOR_FORBIDDEN");
      }
      const docRes = (await cdp.send("Runtime.evaluate", {
        expression: "document",
        returnByValue: false,
      })) as { result?: { objectId?: string } } | undefined;
      const docObjId = docRes?.result?.objectId;
      if (!docObjId) return fail("TARGET_DETACHED");
      objectsToRelease.push(docObjId);
      const queryRes = await callObjectFn(
        cdp,
        docObjId,
        "function(sel) { return this.querySelector(sel); }",
        [selector],
        { returnByValue: false },
      );
      if (queryRes.exceptionText || !queryRes.objectId) {
        return fail("TARGET_DETACHED");
      }
      targetObjectId = queryRes.objectId;
      objectsToRelease.push(targetObjectId);
    } else {
      return fail("TARGET_DETACHED");
    }

    if (prepared.page.isClosed()) return fail("TARGET_DETACHED");
    if (!driver.isDebuggerAttached(prepared.webContentsId)) {
      return fail("SECRET_DEBUGGER_NOT_ATTACHED");
    }
    const liveOrigin = normalizeExactSecretOrigin(originKeyOfUrl(prepared.page.url()));
    if (!liveOrigin || liveOrigin !== prepared.expectedOrigin) {
      return fail("ORIGIN_MISMATCH");
    }

    // 2) 零 `await` 同步连调最终准入复核 + `safeStorage.decryptString()`
    const { secret, origin } = opts.leaseManager.consumeAndDecryptSync(
      prepared.leaseId,
      opts.sessionId,
      liveOrigin,
      () => {
        assertSecretHostEligible({
          host: opts.host,
          secretRegistry: opts.secretRegistry,
          secretContextId: prepared.secretContextId,
          store: opts.store,
          probe: opts.probe,
        });
        if (!driver.isDebuggerAttached!(prepared.webContentsId)) {
          throw new SecretGuardError(
            "SECRET_DEBUGGER_NOT_ATTACHED",
            "debugger-not-attached",
            "Native debugger detached before decrypt",
          );
        }
      },
    );

    // 3) 经原生 `tab.dbg.sendCommand` 直发单次原子 `Runtime.callFunctionOn`（物理绕过 Playwright CRConnection）
    const evalRes = (await driver.directCdpSend(
      prepared.webContentsId,
      "Runtime.callFunctionOn",
      {
        objectId: targetObjectId,
        functionDeclaration: ATOMIC_SECRET_FILL_FN_DECL,
        arguments: [{ value: secret }, { value: origin }],
        returnByValue: true,
      },
      prepared.targetSessionId,
    )) as { result?: { value?: unknown }; exceptionDetails?: unknown } | undefined;

    if (evalRes?.exceptionDetails) {
      return fail("TARGET_DETACHED");
    }
    const status = evalRes?.result?.value;
    if (status === "OK") {
      return markSkipErrorEnvProbe(
        textResult(
          JSON.stringify({
            ok: true,
            ...(pageId ? { pageId } : {}),
          }),
          false,
        ),
      );
    }
    if (
      status === "ORIGIN_MISMATCH" ||
      status === "NOT_PASSWORD_INPUT" ||
      status === "TARGET_DETACHED"
    ) {
      return fail(status);
    }
    return fail("ORIGIN_MISMATCH");
  } catch (err) {
    if (err instanceof SecretGuardError) return fail(err.errorCode);
    const msg = err instanceof Error ? err.message : "";
    if (/^[A-Z0-9_]{3,64}$/.test(msg)) return fail(msg);
    return fail("SECRET_FILL_FAILED");
  } finally {
    // 4) 释放全部中间与目标 objectId
    for (const objId of objectsToRelease) {
      if (driver.directCdpSend) {
        await driver
          .directCdpSend(
            prepared.webContentsId,
            "Runtime.releaseObject",
            { objectId: objId },
            prepared.targetSessionId,
          )
          .catch(() => undefined);
      } else if (cdp) {
        await cdp.send("Runtime.releaseObject", { objectId: objId }).catch(() => undefined);
      }
    }
  }
}

// ------------------------------------------------------------ 通道 B：受保护审批预览净化

/** 构造 tainted 上下文固定枚举审批预览（零截图、零 selector、零 dataAccess、零页面标题/URL）。 */
export function buildTaintedApprovalPreview(
  def: BrowserToolDef,
  args: Record<string, unknown>,
  summary: string,
  engine?: EngineId,
): BrowserActionPreview {
  const tier = effectiveTier(def, args);
  return {
    tool: def.name,
    tier,
    summary,
    sensitive: true,
    outbound: {
      captures: L(
        "受保护测试凭据上下文的盲态操作（不采集截图、标题、URL、DOM 或页面正文）",
        "Blind-mode action in protected test credential context (no screenshot, title, URL, DOM, or page content captured)",
      ),
      endpoint: engine
        ? L(`${engine} 引擎的模型端点`, `Model endpoint of ${engine} engine`)
        : L("当前会话引擎的模型端点", "Model endpoint of current session engine"),
    },
  };
}

// ------------------------------------------------------------ 通道 C：主面板净化、托管隔离上下文生命周期与 onTainted 清场

/** 净化 BrowserService.buildState 的焦点页投影字段（tainted 时仅留 pageId + tainted:true，省略 title/url/screenshot）。 */
export function buildSanitizedFocusPanelFields(
  focus: SessionBucket | undefined,
  focusPs: PageRuntimeSession | undefined,
  ledger: PageLedger,
  secretRegistry: SecretContextRegistry | undefined,
  host: BrowserHostLike,
  focusSessionId: string | undefined,
): Pick<BrowserPanelState, "tainted" | "pageId" | "pageTitle" | "pageUrl" | "screenshot"> {
  if (!focus || !focusPs) return {};
  const page = focus.activePage();
  const pageId = page ? ledger.idOf(page) : focusPs.pageId;
  const ctxId = resolvePageSecretContextId(
    focus,
    page,
    resolvePageDriver(host),
    focusSessionId,
  );
  if (ctxId && secretRegistry?.isContextTainted(ctxId)) {
    return {
      tainted: true,
      ...(pageId ? { pageId } : {}),
    };
  }
  return {
    ...(pageId ? { pageId } : {}),
    pageTitle: focusPs.pageTitle,
    pageUrl: focusPs.pageUrl,
    screenshot: focusPs.screenshot,
  };
}

/** 采集器 stop 发布前复核：tainted 或期间发生过 taint 变更即阻断发布落盘/回执。 */
export function isCollectorTaintInterrupted(
  secretRegistry: SecretContextRegistry | undefined,
  secretContextId: SecretContextId | undefined,
  genBefore: number,
): boolean {
  if (!secretRegistry) return false;
  if (secretContextId && secretRegistry.isContextTainted(secretContextId)) return true;
  if (secretContextId && secretRegistry.taintedGeneration() !== genBefore) return true;
  return false;
}

export interface BrowserTaintCleanupHost {
  readonly pages: ReadonlyMap<string, SessionBucket>;
  readonly host: BrowserHostLike;
  rejectBrokerContext(ctxId: SecretContextId): number;
  purgeActionHistoryContext(ctxId: SecretContextId): void;
  sanitizeInFlightForSession(sessionId: string): void;
  stopScreencastForSession(sessionId: string): Promise<void>;
  disposeCollectorsForPage(ps: PageRuntimeSession): void;
  pushState(): void;
}

/**
 * `SecretContextRegistry.onTainted` 在 BrowserService 侧的同步清场协调器：
 * 撤销在途审批卡 → 清扫 actionHistory 历史条目 → 抹净在途/页级缓存与采集器 → 停播推流 → 刷新状态投影。
 */
export function handleBrowserContextTainted(
  h: BrowserTaintCleanupHost,
  ctxId: SecretContextId,
): void {
  h.rejectBrokerContext(ctxId);
  h.purgeActionHistoryContext(ctxId);
  const driver = resolvePageDriver(h.host);
  for (const [sid, bucket] of h.pages) {
    let sessionAffected = false;
    for (const ps of bucket.allPageSessions()) {
      const pageCtx = resolvePageSecretContextId(bucket, ps.page, driver, sid);
      if (pageCtx !== ctxId) continue;
      sessionAffected = true;
      ps.screenshot = undefined;
      ps.screenshotUrl = undefined;
      ps.screenshotAt = 0;
      ps.lastSnapshotText = undefined;
      ps.lastSnapshotFullText = undefined;
      ps.pageTitle = undefined;
      ps.pageUrl = undefined;
      h.disposeCollectorsForPage(ps);
    }
    if (sessionAffected) {
      h.sanitizeInFlightForSession(sid);
      const activeCtx = resolvePageSecretContextId(bucket, bucket.activePage(), driver, sid);
      if (activeCtx === ctxId) {
        void h.stopScreencastForSession(sid).catch(() => undefined);
      }
    }
  }
  h.pushState();
}

/**
 * Managed 隔离上下文（`BrowserContext`）生命周期协调器（防重建竞态与吞错误释放 taint）：
 * - 维护 `closingContexts` 与 `isolatedContextGen`；
 * - 同名重建前必须 `await closingContexts.get(secretContextId)` 并递增代次；
 * - 仅在 `await ctx.close()` resolve、代次未变且 `ctx.pages().length === 0` 时调用 `secretRegistry.releaseContext`。
 */
export class ManagedIsolatedContextTracker {
  private readonly closingContexts = new Map<SecretContextId, Promise<void>>();
  private readonly contextGen = new Map<SecretContextId, number>();
  /** 独立于页面映射的受管隔离上下文权威元数据真源（`BrowserContext -> 完整 meta`，含 `secretContextId`）。 */
  private readonly metaByContext = new WeakMap<BrowserContext, IsolatedContextPageMeta>();
  /** 关闭失败墓碑：保留可重试句柄直至真正关闭成功并释放 taint，杜绝瞬时失败导致永久锁定。 */
  private readonly failedCloseTombstones = new Map<
    SecretContextId,
    { ref: SessionBucket; meta: IsolatedContextPageMeta }
  >();

  constructor(private readonly secretRegistry?: SecretContextRegistry) {}

  async createOrReuse(opts: {
    sessionId: string;
    ref: SessionBucket;
    isolatedSpec: boolean | string;
    browser: { newContext?: () => Promise<BrowserContext> } | undefined;
    isBucketCurrent: () => boolean;
    staleSessionError: () => Error;
  }): Promise<IsolatedContextPageMeta> {
    const { sessionId, ref, isolatedSpec, browser } = opts;
    if (!browser || typeof browser.newContext !== "function") {
      throw new Error(
        L(
          "当前宿主不支持 isolatedContext（Browser.newContext 不可用）",
          "Current host does not support isolatedContext (Browser.newContext unavailable)",
        ),
      );
    }
    const ephemeral = isolatedSpec === true;
    const trimmedName = ephemeral ? "" : String(isolatedSpec).trim();
    const key = ephemeral
      ? `ephemeral:${(ref.isolatedSeq = (ref.isolatedSeq ?? 0) + 1)}`
      : `name:${trimmedName}`;
    const secretContextId = formatManagedSecretContextId(sessionId, key);

    if (!ephemeral && this.secretRegistry?.isContextTainted(secretContextId)) {
      throw new SecretGuardError(
        "TAINTED_CONTEXT_BLOCKED",
        "tainted-isolated-context",
        L("目标隔离上下文已进入受保护盲态，禁止复用新建页签", "Target isolated context is tainted; creating new tabs in it is blocked"),
      );
    }

    if (!ephemeral) {
      const pendingClose = this.closingContexts.get(secretContextId);
      if (pendingClose) {
        await pendingClose.catch(() => undefined);
        if (!opts.isBucketCurrent()) throw opts.staleSessionError();
        if (this.secretRegistry?.isContextTainted(secretContextId)) {
          throw new SecretGuardError(
            "TAINTED_CONTEXT_BLOCKED",
            "tainted-isolated-context",
            L("目标隔离上下文已进入受保护盲态，禁止复用新建页签", "Target isolated context is tainted; creating new tabs in it is blocked"),
          );
        }
      }
      const existing = ref.isolatedContexts?.get(key);
      if (existing) {
        const cached = this.metaByContext.get(existing);
        if (cached) return cached;
        const rebuilt: IsolatedContextPageMeta = { context: existing, key, ephemeral, secretContextId };
        this.metaByContext.set(existing, rebuilt);
        return rebuilt;
      }
    }

    this.contextGen.set(secretContextId, (this.contextGen.get(secretContextId) ?? 0) + 1);
    const ctx = await browser.newContext();
    if (!opts.isBucketCurrent()) {
      await ctx.close().catch(() => undefined);
      throw opts.staleSessionError();
    }
    if (!ephemeral && this.secretRegistry?.isContextTainted(secretContextId)) {
      await ctx.close().catch(() => undefined);
      throw new SecretGuardError(
        "TAINTED_CONTEXT_BLOCKED",
        "tainted-isolated-context",
        L("目标隔离上下文已进入受保护盲态，禁止复用新建页签", "Target isolated context is tainted; creating new tabs in it is blocked"),
      );
    }
    (ref.isolatedContexts ??= new Map()).set(key, ctx);
    const meta: IsolatedContextPageMeta = { context: ctx, key, ephemeral, secretContextId };
    this.metaByContext.set(ctx, meta);
    // 出生期挂 `ctx.on('page')`：同步或延迟弹出子页立即继承隔离上下文；已 taint 则立即关闭。
    ctx.on?.("page", (child: Page) => {
      if (!opts.isBucketCurrent()) return;
      if (this.secretRegistry?.isContextTainted(secretContextId)) {
        void child.close().catch(() => undefined);
        return;
      }
      (ref.isolatedContextOfPage ??= new Map()).set(child, meta);
      const childPs = ref.ensurePageSession(child);
      childPs.secretContextId = secretContextId;
    });
    return meta;
  }

  /** 解析 popup 的隔离上下文归属（优先动作开始时快照的 `openerIsoMeta`，次查独立 `metaByContext` 真源，永不丢 `secretContextId`）。 */
  resolvePopupIsoMeta(
    ref: SessionBucket,
    popup: Page,
    openerIsoMeta?: IsolatedContextPageMeta,
  ): IsolatedContextPageMeta | undefined {
    if (openerIsoMeta) {
      return openerIsoMeta.secretContextId
        ? openerIsoMeta
        : (this.metaByContext.get(openerIsoMeta.context) ?? openerIsoMeta);
    }
    const direct = ref.isolatedContextOfPage?.get(popup);
    if (direct) {
      return direct.secretContextId ? direct : (this.metaByContext.get(direct.context) ?? direct);
    }
    const popupCtx = typeof popup.context === "function" ? popup.context() : undefined;
    if (!popupCtx) return undefined;
    const canonical = this.metaByContext.get(popupCtx);
    if (canonical) return canonical;
    if (!ref.isolatedContexts) return undefined;
    for (const [key, ctx] of ref.isolatedContexts) {
      if (ctx !== popupCtx) continue;
      for (const meta of ref.isolatedContextOfPage?.values() ?? []) {
        if (meta.key === key) return meta;
      }
      return {
        key,
        context: ctx,
        ephemeral: key.startsWith("ephemeral:"),
      };
    }
    return undefined;
  }

  /**
   * 在 `claimActionPopup` 顶部（`if (activate)` 之前）执行隔离继承或 tainted 立即关闭。
   * 返回 `true` 表示 popup 因已 tainted 被拦截关闭，调用方必须立刻 return。
   */
  applyToClaimedPopup(
    ref: SessionBucket,
    popup: Page,
    openerIsoMeta?: IsolatedContextPageMeta,
  ): boolean {
    const isoMeta = this.resolvePopupIsoMeta(ref, popup, openerIsoMeta);
    if (!isoMeta) return false;
    if (isoMeta.secretContextId && this.secretRegistry?.isContextTainted(isoMeta.secretContextId)) {
      void popup.close().catch(() => undefined);
      return true;
    }
    (ref.isolatedContextOfPage ??= new Map()).set(popup, isoMeta);
    if (isoMeta.secretContextId) {
      ref.ensurePageSession(popup).secretContextId = isoMeta.secretContextId;
    }
    return false;
  }

  /** 重试此前关闭失败的墓碑上下文（在关页/会话回收/stop 路径自动触发）。 */
  async retryFailedCloses(targetRef?: SessionBucket): Promise<void> {
    const entries = [...this.failedCloseTombstones.entries()].filter(
      ([, item]) => !targetRef || item.ref === targetRef,
    );
    if (entries.length === 0) return;
    await Promise.all(
      entries.map(([, item]) => this.closeContextAndRelease(item.ref, item.meta, true)),
    );
  }

  /** 关页后按需关闭空隔离上下文并在确认清理成功后释放 taint；关闭失败保留墓碑供后续重试。 */
  async closeContextAndRelease(
    ref: SessionBucket,
    meta: IsolatedContextPageMeta,
    forceClose = false,
  ): Promise<void> {
    const canonical = this.metaByContext.get(meta.context) ?? meta;
    const alivePages = canonical.context.pages().filter((p) => !p.isClosed());
    if (!forceClose && (!canonical.ephemeral || alivePages.length > 0)) return;
    ref.isolatedContexts?.delete(canonical.key);
    const ctxId = canonical.secretContextId;
    const genBefore = ctxId ? (this.contextGen.get(ctxId) ?? 0) : 0;
    const closeTask = (async () => {
      await canonical.context.close();
      const remaining = canonical.context.pages().filter((p) => !p.isClosed()).length;
      if (ctxId) {
        this.failedCloseTombstones.delete(ctxId);
        if (remaining === 0 && (this.contextGen.get(ctxId) ?? 0) === genBefore) {
          this.contextGen.delete(ctxId);
          this.secretRegistry?.releaseContext(ctxId);
        }
      }
    })();
    if (ctxId) {
      this.closingContexts.set(ctxId, closeTask);
    }
    try {
      await closeTask;
    } catch {
      /* 严禁在 close reject 时误调用 releaseContext！保留墓碑供后续重试销毁。 */
      if (ctxId) {
        this.failedCloseTombstones.set(ctxId, { ref, meta: canonical });
      }
    } finally {
      if (ctxId && this.closingContexts.get(ctxId) === closeTask) {
        this.closingContexts.delete(ctxId);
      }
    }
  }

  /** 会话回收时关闭并安全释放桶内全部隔离上下文（同时重试历史关闭失败墓碑）。 */
  async closeAllInBucket(ref: SessionBucket): Promise<void> {
    const metas = new Map<string, IsolatedContextPageMeta>();
    for (const meta of ref.isolatedContextOfPage?.values() ?? []) {
      metas.set(meta.key, this.metaByContext.get(meta.context) ?? meta);
    }
    for (const [key, context] of ref.isolatedContexts ?? []) {
      if (!metas.has(key)) {
        metas.set(
          key,
          this.metaByContext.get(context) ?? {
            key,
            context,
            ephemeral: key.startsWith("ephemeral:"),
          },
        );
      }
    }
    for (const [ctxId, tomb] of this.failedCloseTombstones) {
      if (tomb.ref === ref && !metas.has(tomb.meta.key)) {
        metas.set(tomb.meta.key, tomb.meta);
        this.failedCloseTombstones.delete(ctxId);
      }
    }
    ref.isolatedContexts?.clear();
    ref.isolatedContextOfPage?.clear();
    if (metas.size === 0) return;
    await Promise.all([...metas.values()].map((m) => this.closeContextAndRelease(ref, m, true)));
  }
}

// ------------------------------------------------------------ 管线 / 审批 / 推流低分支编排助手

export interface TaintedApprovalPayload {
  readonly approvalText: string;
  readonly reason: string;
  readonly preview: BrowserActionPreview;
  readonly secretContextId?: SecretContextId;
  readonly tainted: boolean;
}

/**
 * 通道 B 审批构卡三重锁（供 BrowserService.requestApproval 单行委托，零净增热文件分支）：
 * 1) 入口命中 tainted 直接短路返回固定枚举摘要/预览（零 captureJpeg / probeActionSensitive / selector / URL）；
 * 2) 否则构建预览并在 await 返回后以 `taintedGeneration()` + `isContextTainted` 二次复核，构卡期间并发 taint 自动洗净；
 * 3) 输出 `secretContextId` 透传给 `ApprovalBroker.request` 支持 `rejectContext` 同步撤卡。
 */
export async function buildApprovalPayloadWithTaintGuard(opts: {
  sessionId: string;
  def: BrowserToolDef;
  args: Record<string, unknown>;
  defaultApprovalText: string;
  reason: string;
  host: BrowserHostLike;
  pages: ReadonlyMap<string, SessionBucket>;
  ledger: PageLedger;
  secretRegistry: SecretContextRegistry | undefined;
  engine?: EngineId;
  buildNormalPreview: (summary: string) => Promise<BrowserActionPreview>;
}): Promise<TaintedApprovalPayload> {
  const { sessionId, def, args, secretRegistry } = opts;
  const ctxId = resolveToolSecretContextId(
    opts.host,
    opts.pages,
    opts.ledger,
    sessionId,
    args,
    undefined,
    def.name,
    secretRegistry,
  );
  const genBefore = secretRegistry?.taintedGeneration() ?? 0;
  const isSecretFill = def.name === "fill" && parseSecretLeaseRef(args.value).kind === "valid";
  const taintedBefore = isSecretFill || Boolean(ctxId && secretRegistry?.isContextTainted(ctxId));

  if (taintedBefore) {
    const fixedSummary = taintedActionSummary(def.name);
    return {
      approvalText: fixedSummary,
      reason: taintedApprovalReason(def.name),
      preview: buildTaintedApprovalPreview(def, args, fixedSummary, opts.engine),
      secretContextId: ctxId,
      tainted: true,
    };
  }

  const preview = await opts.buildNormalPreview(opts.defaultApprovalText);
  const ctxAfter =
    ctxId ??
    resolveToolSecretContextId(
      opts.host,
      opts.pages,
      opts.ledger,
      sessionId,
      args,
      undefined,
      def.name,
      secretRegistry,
    );
  const taintedAfter =
    Boolean(ctxAfter && secretRegistry?.isContextTainted(ctxAfter)) ||
    (Boolean(ctxAfter) && (secretRegistry?.taintedGeneration() ?? 0) !== genBefore);
  if (taintedAfter) {
    const fixedSummary = taintedActionSummary(def.name);
    return {
      approvalText: fixedSummary,
      reason: taintedApprovalReason(def.name),
      preview: buildTaintedApprovalPreview(def, args, fixedSummary, opts.engine),
      secretContextId: ctxAfter,
      tainted: true,
    };
  }
  return {
    approvalText: opts.defaultApprovalText,
    reason: opts.reason,
    preview,
    secretContextId: ctxAfter,
    tainted: false,
  };
}

/** 通道 E（BrowserService 活动上下文查询）：供 ScreencastHub 无分支判定目标会话活动页是否已 tainted。 */
export function resolveSessionActiveSecretContextId(
  pages: ReadonlyMap<string, SessionBucket>,
  host: BrowserHostLike,
  sessionId: string,
): SecretContextId | undefined {
  const bucket = pages.get(sessionId);
  if (!bucket) return undefined;
  return resolvePageSecretContextId(bucket, bucket.activePage(), resolvePageDriver(host), sessionId);
}

export function isSessionActiveTargetTainted(
  pages: ReadonlyMap<string, SessionBucket>,
  host: BrowserHostLike,
  secretRegistry: SecretContextRegistry | undefined,
  sessionId: string,
): boolean {
  if (!secretRegistry) return false;
  const ctxId = resolveSessionActiveSecretContextId(pages, host, sessionId);
  return Boolean(ctxId && secretRegistry.isContextTainted(ctxId));
}

/** 通道 E（BrowserService.captureNow 侧）：入口、sessionPage 后、captureJpeg 后三重复核 taint 与 `taintedGeneration()`。 */
export async function captureNowWithTaintGuard(opts: {
  sessionId: string;
  host: BrowserHostLike;
  secretRegistry: SecretContextRegistry | undefined;
  ensure: () => Promise<unknown>;
  refFor: (sessionId: string) => SessionBucket;
  sessionPage: (sessionId: string, ref: SessionBucket) => Promise<Page>;
  isReuseNoPageError: (err: unknown) => boolean;
  pageIdOf: (page: Page) => string | undefined;
  captureJpeg: (ps: PageRuntimeSession, page: Page) => Promise<string | undefined>;
}): Promise<{ data: string; width: number; height: number } | undefined> {
  const { sessionId, host, secretRegistry } = opts;
  const driver = resolvePageDriver(host);
  const genBefore = secretRegistry?.taintedGeneration() ?? 0;
  const preRef = opts.refFor(sessionId);
  const preCtx = resolvePageSecretContextId(preRef, preRef.activePage(), driver, sessionId);
  if (preCtx && secretRegistry?.isContextTainted(preCtx)) return undefined;

  await opts.ensure();
  const ref = opts.refFor(sessionId);
  let page: Page;
  try {
    page = await opts.sessionPage(sessionId, ref);
  } catch (err) {
    if (!driver.isBuiltin && opts.isReuseNoPageError(err)) return undefined;
    throw err;
  }
  const pageCtx = resolvePageSecretContextId(ref, page, driver, sessionId);
  if (
    (pageCtx && secretRegistry?.isContextTainted(pageCtx)) ||
    (secretRegistry && secretRegistry.taintedGeneration() !== genBefore)
  ) {
    return undefined;
  }
  const b64 = await opts.captureJpeg(ref.ensurePageSession(page, opts.pageIdOf(page)), page);
  if (!b64) return undefined;
  const afterCtx = resolvePageSecretContextId(ref, page, driver, sessionId) ?? pageCtx;
  if (
    (afterCtx && secretRegistry?.isContextTainted(afterCtx)) ||
    (secretRegistry && secretRegistry.taintedGeneration() !== genBefore)
  ) {
    return undefined;
  }
  const size = jpegSize(Buffer.from(b64, "base64"));
  return { data: b64, width: size?.width ?? 0, height: size?.height ?? 0 };
}

/** 通道 E（BrowserService.startScreencast 侧）：为 getMeta 与 onFrame 包装 taint 拦截 + 主动停流 + 帧上下文标注。 */
export function wrapScreencastCallbacksForTaint(opts: {
  sessionId: string;
  ref: SessionBucket;
  host: BrowserHostLike;
  secretRegistry: SecretContextRegistry | undefined;
  onFrame: (f: ScreencastFrameOut) => void;
  stopCast: () => Promise<void>;
}): {
  assertNotTainted: (page?: Page) => void;
  getMeta: () => { title?: string; url?: string };
  onFrame: (f: ScreencastFrameOut) => void;
} {
  const driver = resolvePageDriver(opts.host);
  const currentCtx = (page?: Page): SecretContextId | undefined =>
    resolvePageSecretContextId(opts.ref, page ?? opts.ref.activePage(), driver, opts.sessionId);

  return {
    assertNotTainted: (page?: Page) => {
      const ctxId = currentCtx(page);
      if (ctxId && opts.secretRegistry?.isContextTainted(ctxId)) {
        throw new Error("TAINTED_CONTEXT_BLOCKED");
      }
    },
    getMeta: () => {
      const ctxId = currentCtx();
      if (ctxId && opts.secretRegistry?.isContextTainted(ctxId)) return {};
      const activePs = opts.ref.activePageSession();
      return { title: activePs?.pageTitle, url: redactUrlForMeta(activePs?.pageUrl) };
    },
    onFrame: (frame: ScreencastFrameOut) => {
      const ctxId = currentCtx();
      if (ctxId && opts.secretRegistry?.isContextTainted(ctxId)) {
        void opts.stopCast().catch(() => undefined);
        return;
      }
      opts.onFrame(ctxId ? { ...frame, secretContextId: ctxId } : frame);
    },
  };
}

/** 管线结束态 taint 判定与结果净化（同时覆盖调用前已 tainted 与执行期并发 taint）。 */
export function resolveEndedTaintState(opts: {
  host: BrowserHostLike;
  pages: ReadonlyMap<string, SessionBucket>;
  secretRegistry: SecretContextRegistry | undefined;
  sessionId: string;
  initialSecretCtx: SecretContextId | undefined;
  startedTainted: boolean;
  resultPage: Page | undefined;
}): { tainted: boolean; secretContextId?: SecretContextId } {
  const pageCtx = opts.resultPage
    ? resolvePageSecretContextId(
        opts.pages.get(opts.sessionId),
        opts.resultPage,
        resolvePageDriver(opts.host),
        opts.sessionId,
      )
    : undefined;
  const ctxId = pageCtx ?? opts.initialSecretCtx;
  const tainted =
    opts.startedTainted || Boolean(ctxId && opts.secretRegistry?.isContextTainted(ctxId));
  return { tainted, ...(ctxId ? { secretContextId: ctxId } : {}) };
}

/**
 * 审批后 `retryTarget.kind === "none"` 复核叶子（从 `toolPipeline.ts` 下沉以控制分支预算）：
 * - 若显式传入内置休眠/未绑定 `pageId` 且工具为 `close_page` / `select_page` / `show_page`，
 *   直接按 `(epoch, tabId)` + 归属复核该休眠页签仍存活（不被同会话其他活动页的 http(s) URL 误杀）；
 * - 其余情形沿用原有未绑定空白页安全复核（防审批等待期间突然冒出非空白页或用户页）。
 */
export async function verifyRetryNoneTargetClean(params: {
  host: BrowserHostLike;
  pages: ReadonlyMap<string, SessionBucket>;
  ledger: PageLedger;
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
  isSessionStale: () => boolean;
  isCallAborted: () => boolean;
  inspectContextSnapshot?: (
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<
    { hadPage: boolean; origin: string; builtinTarget?: { epoch: number; tabId: string; owner?: string } } | undefined
  >;
}): Promise<boolean> {
  if (params.isSessionStale() || params.isCallAborted()) return false;
  const driver = resolvePageDriver(params.host);
  const explicitPageId = typeof params.args.pageId === "string" ? params.args.pageId.trim() : "";
  if (
    explicitPageId &&
    driver.isBuiltin &&
    (params.toolName === "close_page" || params.toolName === "select_page" || params.toolName === "show_page")
  ) {
    const dormantKey = !params.ledger.get(explicitPageId) ? params.ledger.builtinKeyOf(explicitPageId) : undefined;
    if (dormantKey) {
      const owner = params.ledger.ownerOfId(explicitPageId);
      if (owner !== undefined && owner !== params.sessionId) return false;
      const target = driver
        .listTabs(params.sessionId, { includeFrozen: true })
        .find((t) => t.epoch === dormantKey.epoch && t.tabId === dormantKey.tabId);
      return Boolean(target && (params.toolName !== "close_page" || target.owner === "agent"));
    }
  }
  const bound = params.pages.get(params.sessionId)?.activePage();
  if (bound && !bound.isClosed() && /^https?:/i.test(bound.url())) {
    return false;
  }
  if (driver.isBuiltin && params.inspectContextSnapshot) {
    const liveSnap = await params
      .inspectContextSnapshot(params.sessionId, params.toolName, params.args)
      .catch(() => undefined);
    if (liveSnap?.hadPage && (/^https?:/i.test(liveSnap.origin) || liveSnap.builtinTarget?.owner === "user")) {
      return false;
    }
  }
  return true;
}

/**
 * 锁内派发前污点二次复核（与 `TaskRunner` 秘密上下文写者优先读写锁协同）：
 * 若同上下文他页在本调用排队期间刚完成 `prepareSecretFill` 标记 tainted，
 * 在调用 `handlers.dispatch` 之前即刻 fail-closed 阻断，零页面脚本执行、零外发网络请求、零落盘产物。
 */
export function recheckTaintBeforeDispatch(opts: {
  secretCtxId: SecretContextId | undefined;
  secretRegistry: SecretContextRegistry | undefined;
  toolName: string;
  args: Record<string, unknown>;
  pageId: string | undefined;
}): { blocked: boolean; result?: PageToolResult; errorCode?: string } {
  if (!opts.secretCtxId || !opts.secretRegistry?.isContextTainted(opts.secretCtxId)) {
    return { blocked: false };
  }
  const verdict = evaluateTaintedToolPolicy(opts.toolName, opts.args, opts.pageId);
  if (verdict.allowed) return { blocked: false };
  return { blocked: true, result: verdict.result, errorCode: verdict.errorCode };
}

/**
 * 锁内目标页污点复核与跨上下文漂移阻断（同时收口 K-P1-3 与 K-P1-4，零新增 `toolPipeline.ts` 分支）：
 * 1. 当调用显式传入 `args.pageId` 但跳过 `explicitTarget`（`select_page`/`show_page`/`close_page`）时，
 *    按 `args.pageId` 独立查账本，绝不回落至活动 tainted 页借用污点身份；
 * 2. 当无显式 `pageId` 的页操作工具在入锁排队期间因活动页切变落入未持读锁且未走 tainted 审批的新隔离/tainted 上下文时，
 *    fail-closed 拒绝（零嵌套取锁、零死锁、零绕过 P0-2 互斥与逐次审批）。
 */
export function evaluateInLockTaintTransition(opts: {
  host: BrowserHostLike;
  pages: ReadonlyMap<string, SessionBucket>;
  ledger: PageLedger;
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
  explicitTargetPage?: Page;
  explicitTargetPageId?: string;
  targetPage?: Page;
  preLockSecretCtx: SecretContextId | undefined;
  hasPreparedSecretFill: boolean;
  secretRegistry: SecretContextRegistry | undefined;
}): {
  secretCtxId: SecretContextId | undefined;
  tainted: boolean;
  blockedResult?: PageToolResult;
} {
  const { toolName, args, preLockSecretCtx, secretRegistry } = opts;
  const explicitPageId =
    opts.explicitTargetPageId ??
    (typeof args.pageId === "string" && args.pageId.trim() ? args.pageId.trim() : undefined);
  // 若显式传了 pageId 但未走 explicitTarget（如 select_page/show_page/close_page），传 resolvedPage=undefined
  // 交由 resolveToolSecretContextId 按 args.pageId 解析，绝不借用活动页 targetPage 的污点身份！
  const resolvedPageForCtx = opts.explicitTargetPage
    ? opts.explicitTargetPage
    : explicitPageId
      ? undefined
      : opts.targetPage;
  const lockSecretCtx =
    toolName === "new_page"
      ? preLockSecretCtx
      : resolveToolSecretContextId(
          opts.host,
          opts.pages,
          opts.ledger,
          opts.sessionId,
          args,
          resolvedPageForCtx,
          toolName,
          secretRegistry,
        );
  const pageIdForErr = explicitPageId ?? (opts.targetPage ? opts.ledger.idOf(opts.targetPage) : undefined);

  // 锁内目标漂移到未持 secretContext 读锁或未走 tainted 审批的新隔离/tainted 上下文
  // （排除 session 级列表/能力/新建与已 prepareSecretFill 的秘密填充；handle_dialog 若审批期按干净页构卡、
  // 锁内漂移至后台 tainted 弹窗页，同样必须 fail-closed 阻断，防拿普通页审批跨页放行受保护页弹窗）。
  const driftedToUnheldIsolated =
    Boolean(lockSecretCtx) &&
    lockSecretCtx !== preLockSecretCtx &&
    !opts.hasPreparedSecretFill &&
    toolName !== "list_pages" &&
    toolName !== "get_capabilities" &&
    toolName !== "new_page";
  if (driftedToUnheldIsolated) {
    return {
      secretCtxId: lockSecretCtx,
      tainted: Boolean(secretRegistry?.isContextTainted(lockSecretCtx)),
      blockedResult: markSkipErrorEnvProbe(
        textResult(
          JSON.stringify({
            ok: false,
            errorCode: "TAINTED_CONTEXT_BLOCKED",
            ...(pageIdForErr ? { pageId: pageIdForErr } : {}),
          }),
          true,
        ),
      ),
    };
  }

  const effectiveCtx = lockSecretCtx ?? preLockSecretCtx;
  if (effectiveCtx && secretRegistry?.isContextTainted(effectiveCtx)) {
    const verdict = evaluateTaintedToolPolicy(toolName, args, pageIdForErr);
    if (!verdict.allowed) {
      return { secretCtxId: effectiveCtx, tainted: true, blockedResult: verdict.result };
    }
    return { secretCtxId: effectiveCtx, tainted: true };
  }
  return { secretCtxId: effectiveCtx, tainted: opts.hasPreparedSecretFill };
}

/**
 * 管线收口目标页解析（避免 `close_page`/`select_page`/`show_page` 传显式 `pageId` 或无 `pageId` 的 `handle_dialog`
 * 回落至不相关的活动页，防止正常关页被活动 tainted 页误脱敏或 `handle_dialog` 错报 `pageId`）。
 */
export function resolveToolResultContext(opts: {
  explicitTargetPage?: Page;
  explicitTargetPageId?: string;
  executedTargetPage?: Page;
  toolName: string;
  args: Record<string, unknown>;
  bucket?: SessionBucket;
  ledger: PageLedger;
  retryTargetPage?: Page;
  inspectSnapPage?: Page;
}): { page: Page | undefined; pageId: string | undefined } {
  if (opts.explicitTargetPage) {
    return {
      page: opts.explicitTargetPage,
      pageId: opts.explicitTargetPageId ?? opts.ledger.idOf(opts.explicitTargetPage),
    };
  }
  if (opts.toolName === "handle_dialog" && opts.executedTargetPage) {
    return {
      page: opts.executedTargetPage,
      pageId: opts.ledger.idOf(opts.executedTargetPage),
    };
  }
  const explicitArgsPageId =
    typeof opts.args.pageId === "string" && opts.args.pageId.trim() ? opts.args.pageId.trim() : undefined;
  if (
    explicitArgsPageId &&
    (opts.toolName === "close_page" || opts.toolName === "select_page" || opts.toolName === "show_page")
  ) {
    const rec = opts.ledger.get(explicitArgsPageId);
    return {
      page: rec?.page as Page | undefined,
      pageId: explicitArgsPageId,
    };
  }
  const fallbackPage = opts.bucket?.activePage() ?? opts.retryTargetPage ?? opts.inspectSnapPage;
  return {
    page: fallbackPage,
    pageId: fallbackPage ? opts.ledger.idOf(fallbackPage) : undefined,
  };
}
