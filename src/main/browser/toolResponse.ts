/**
 * toolResponse —— 浏览器 MCP 响应累加器、统一 pendingDialog 守卫与终态收口（L1）。
 *
 * 职责边界：
 * - 单一收口点：将文本/图片结果、只读错误诊断摘要（diagnostics）、写操作证据差量头（[delta]）
 *   以及 `[env]` 跳过标记统一收敛到 `BrowserToolResponse.finalize()`；
 * - 零 `./policy*` / `./toolPipeline` 依赖（守 `browser-arch-guard` B4，可由 `toolPipeline.ts`
 *   与 `browserToolRunner.ts` 共同消费，消除双份 `pendingDialog` 拦截实现，契约 202）；
 * - 保留 `OUTCOME_UNKNOWN`（契约 879）、`evaluate_script` 业务错误与纯文本错误边界。
 */

import type { Page } from "playwright-core";

import { L } from "../i18n";
import { appendEvidenceDeltaToResult, type ActionEvidenceDiff } from "./actionDeltaHeader";
import { isOutcomeUnknownResult } from "./actionReceipt";
import {
  buildErrorEnvelope,
  isArgOrPolicyErrorEnvelope,
  type BrowserErrorEnvelopeInput,
  type ErrorEnvelopeDiagnostics,
} from "./errorEnvelope";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import {
  hasSkipErrorEnvProbe,
  markSkipErrorEnvProbe,
  type PageToolResult,
} from "./toolResult";
import {
  isDialogBlockedToolSpec,
  isDialogGuardBypassToolSpec,
  supportsInlineDialogActionSpec,
} from "./toolSpec";

function parseStructuredErrorEnvelope(
  result: PageToolResult,
): Record<string, unknown> | undefined {
  if (!result.isError || isOutcomeUnknownResult(result)) return undefined;
  const firstText = result.content.find((item) => item.type === "text");
  if (!firstText || firstText.type !== "text") return undefined;
  const trimmed = firstText.text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const rec = parsed as Record<string, unknown>;
    if (rec.ok !== false || typeof rec.errorCode !== "string") return undefined;
    return rec;
  } catch {
    return undefined;
  }
}

/**
 * 判断错误回执是否适合由 `ToolPipeline` 附着只读诊断摘要：
 * 仅对结构化 `ErrorEnvelope`（非 `OUTCOME_UNKNOWN`、非参数/策略拒、且尚无 `diagnostics`）生效，
 * 绝不侵入纯文本错误或 `evaluate_script` 业务错误。
 */
export function canAttachDiagnosticsToErrorResult(result: PageToolResult): boolean {
  const rec = parseStructuredErrorEnvelope(result);
  if (!rec) return false;
  if ("diagnostics" in rec && rec.diagnostics !== undefined) return false;
  if (isArgOrPolicyErrorEnvelope(rec)) return false;
  return true;
}

function attachDiagnosticsToErrorEnvelope(
  result: PageToolResult,
  diagnostics: ErrorEnvelopeDiagnostics,
): PageToolResult {
  if (!canAttachDiagnosticsToErrorResult(result)) return result;
  let attached = false;
  const content = result.content.map((item) => {
    if (attached || item.type !== "text") return item;
    attached = true;
    const trimmed = item.text.trim();
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    return {
      ...item,
      text: JSON.stringify({ ...parsed, diagnostics }),
    };
  });
  return { ...result, content };
}

/** 判断调用是否显式传入了内联 `dialogAction: "accept" | "dismiss"`。 */
export function hasInlineDialogAction(args: Record<string, unknown>): boolean {
  return args.dialogAction === "accept" || args.dialogAction === "dismiss";
}

function attachThawNoticeToResult(
  result: PageToolResult,
  thaw: { wasThawed: boolean; initScriptReplayed?: boolean; replayPartialNote?: string },
): PageToolResult {
  if (!thaw.wasThawed || result.isError) return result;
  const firstIdx = result.content.findIndex((item) => item.type === "text");
  if (firstIdx < 0) return result;
  const first = result.content[firstIdx]!;
  if (first.type !== "text") return result;
  const trimmed = first.text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const nextObj: Record<string, unknown> = {
          ...(parsed as Record<string, unknown>),
          thawed: true,
          statePreserved: false,
          ...(thaw.initScriptReplayed ? { initScriptReplayed: true } : {}),
          ...(thaw.replayPartialNote ? { replayPartialNote: thaw.replayPartialNote.trim() } : {}),
        };
        const content = result.content.slice();
        content[firstIdx] = { ...first, text: JSON.stringify(nextObj) };
        return { ...result, content };
      }
    } catch {
      /* fallback to plain text suffix */
    }
  }
  const suffix = ` [thawed=true, statePreserved=false${thaw.initScriptReplayed ? ", initScriptReplayed=true" : ""}]${thaw.replayPartialNote ?? ""}`;
  const content = result.content.slice();
  content[firstIdx] = { ...first, text: `${first.text}${suffix}` };
  return { ...result, content };
}

/**
 * 浏览器工具统一响应累加器：
 * - `appendText` / `setImage` 组装内容段；
 * - `withDiagnostics` 为结构化错误信封附着预采的只读诊断摘要；
 * - `withEvidenceDelta` 为写操作非错误回执附着 `[delta]` 差量头；
 * - `skipEnvProbe` 保持 `SKIP_ERROR_ENV_PROBE` 标记在封装后不丢失。
 */
export class BrowserToolResponse {
  private content: PageToolResult["content"];
  private isError: boolean;
  private evidenceDiff?: ActionEvidenceDiff;
  private isWrite = false;
  private diagnostics?: ErrorEnvelopeDiagnostics;
  private thawNotice?: { wasThawed: boolean; initScriptReplayed?: boolean; replayPartialNote?: string };
  private skipEnvProbeFlag = false;

  private constructor(
    content: PageToolResult["content"],
    isError: boolean,
    skipEnvProbe = false,
  ) {
    this.content = content.map((item) => ({ ...item }));
    this.isError = isError;
    this.skipEnvProbeFlag = skipEnvProbe;
  }

  static fromResult(result: PageToolResult): BrowserToolResponse {
    return new BrowserToolResponse(
      result.content,
      Boolean(result.isError),
      hasSkipErrorEnvProbe(result),
    );
  }

  static text(text: string, isError = false): BrowserToolResponse {
    return new BrowserToolResponse([{ type: "text", text }], isError);
  }

  static error(input: BrowserErrorEnvelopeInput): BrowserToolResponse {
    return new BrowserToolResponse(
      [{ type: "text", text: JSON.stringify(buildErrorEnvelope(input)) }],
      true,
    );
  }

  appendText(line: string): this {
    if (!line) return this;
    const firstTextIdx = this.content.findIndex((item) => item.type === "text");
    if (firstTextIdx >= 0) {
      const cur = this.content[firstTextIdx]!;
      if (cur.type === "text") {
        this.content[firstTextIdx] = {
          ...cur,
          text: cur.text ? `${cur.text}\n${line}` : line,
        };
      }
    } else {
      this.content.unshift({ type: "text", text: line });
    }
    return this;
  }

  setImage(data: string, mimeType = "image/jpeg"): this {
    const idx = this.content.findIndex((item) => item.type === "image");
    const entry = { type: "image" as const, data, mimeType };
    if (idx >= 0) this.content[idx] = entry;
    else this.content.push(entry);
    return this;
  }

  withEvidenceDelta(
    diff: ActionEvidenceDiff | undefined,
    isWrite: boolean,
  ): this {
    this.evidenceDiff = diff;
    this.isWrite = isWrite;
    return this;
  }

  withDiagnostics(diagnostics: ErrorEnvelopeDiagnostics | undefined): this {
    if (
      diagnostics &&
      (diagnostics.recentConsoleErrors?.length ||
        diagnostics.recentNetworkErrors?.length)
    ) {
      this.diagnostics = diagnostics;
    }
    return this;
  }

  withThawNotice(
    thaw: { wasThawed: boolean; initScriptReplayed?: boolean; replayPartialNote?: string } | undefined,
  ): this {
    if (thaw?.wasThawed) this.thawNotice = thaw;
    return this;
  }

  skipEnvProbe(skip = true): this {
    this.skipEnvProbeFlag = skip;
    return this;
  }

  finalize(): PageToolResult {
    let result: PageToolResult = this.isError
      ? { content: this.content, isError: true }
      : { content: this.content };

    if (this.isError && this.diagnostics) {
      result = attachDiagnosticsToErrorEnvelope(result, this.diagnostics);
    }
    if (!this.isError && this.thawNotice) {
      result = attachThawNoticeToResult(result, this.thawNotice);
    }
    if (!this.isError) {
      result = appendEvidenceDeltaToResult(result, this.evidenceDiff, this.isWrite);
    }
    if (this.skipEnvProbeFlag) {
      markSkipErrorEnvProbe(result);
    }
    return result;
  }
}

/**
 * 统一 pendingDialog 阻断守卫（ToolPipeline 与 browserToolRunner 共享唯一真源）：
 * - 放行 dialogSafe 工具（handle_dialog / list_pages / get_console / ...）；
 * - 放行无 DOM 阻塞的新建/停采动作（由 ToolSpec `isDialogGuardBypassToolSpec` 声明）；
 * - 仅对实际支持内联 `dialogOpts` 的工具（`supportsInlineDialogActionSpec`）在显式传 `dialogAction` 时豁免；
 * - 命中时返回结构化 `PENDING_DIALOG` ErrorEnvelope 且标记跳过 `[env]`（防暂停页挂起）。
 */
export function evaluatePendingDialogGuard(
  ref: Pick<PageRuntimeSession, "pendingDialog"> | undefined,
  page: Page | undefined,
  toolName: string,
  args: Record<string, unknown>,
): PageToolResult | undefined {
  const pending = ref?.pendingDialog;
  if (!pending) return undefined;
  if (page && pending.page !== page) return undefined;
  if (!isDialogBlockedToolSpec(toolName)) return undefined;
  if (isDialogGuardBypassToolSpec(toolName, args)) return undefined;
  if (supportsInlineDialogActionSpec(toolName) && hasInlineDialogAction(args)) return undefined;
  return BrowserToolResponse.error({
    errorCode: "PENDING_DIALOG",
    category: "runtime",
    recoverable: true,
    error: L(
      `当前页面有未处理的 JavaScript 对话框（dialog:${pending.type}），页面已暂停；请先调用 handle_dialog({ action: "accept" | "dismiss" }) 处理`,
      `Page is paused by an unhandled JavaScript dialog (dialog:${pending.type}); call handle_dialog({ action: "accept" | "dismiss" }) first`,
    ),
    extra: { dialogType: pending.type },
  })
    .skipEnvProbe()
    .finalize();
}

/** 仅对 `ToolSpec` 声明支持内联 `dialogAction` 的工具提取 `dialogOpts`（零旁路防伪造）。 */
export function extractInlineDialogOpts(
  toolName: string,
  args: Record<string, unknown>,
): { action: "accept" | "dismiss"; promptText?: string } | undefined {
  if (!supportsInlineDialogActionSpec(toolName)) return undefined;
  if (args.dialogAction !== "accept" && args.dialogAction !== "dismiss") return undefined;
  return {
    action: args.dialogAction,
    ...(typeof args.dialogPromptText === "string"
      ? { promptText: args.dialogPromptText }
      : {}),
  };
}

/**
 * 若调用方携带内联 `dialogOpts`（且已通过守卫豁免），在进入 `sessionPage` / 动作前先摘除并处理已挂起的旧对话框，
 * 随后等待上一轮 `dialogHeld` 屏障真实收口，并检测是否连续触发第二个未处理对话框。
 */
export async function resolvePreexistingPendingDialog(
  ref: Pick<PageRuntimeSession, "pendingDialog"> & {
    bucket?: {
      pendingDialogForPage?(p: Page): unknown;
      clearPendingDialog(p: Page, d?: unknown): boolean;
      restorePendingDialog?(entry: unknown): void;
    };
  },
  page: Page | undefined,
  dialogOpts: { action: "accept" | "dismiss"; promptText?: string } | undefined,
  awaitSettle?: () => Promise<void> | undefined,
): Promise<PageToolResult | undefined> {
  if (!dialogOpts) return undefined;
  const pending = ref.pendingDialog;
  if (!pending) return undefined;
  if (page && pending.page !== page) return undefined;
  const targetPage = pending.page;
  const regEntry = ref.bucket?.pendingDialogForPage?.(targetPage);
  ref.pendingDialog = undefined;
  ref.bucket?.clearPendingDialog(targetPage, pending.dialog);
  try {
    if (dialogOpts.action === "accept") {
      await pending.dialog.accept(dialogOpts.promptText);
    } else {
      await pending.dialog.dismiss();
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const alreadyGone = /already handled|no dialog is showing/i.test(msg);
    if (!alreadyGone && !targetPage.isClosed() && !ref.pendingDialog) {
      if (regEntry && ref.bucket?.restorePendingDialog) {
        ref.bucket.restorePendingDialog(regEntry);
      } else {
        ref.pendingDialog = pending;
      }
    }
    return BrowserToolResponse.error({
      errorCode: "PENDING_DIALOG",
      category: "runtime",
      recoverable: true,
      error: L(
        `处理已挂起对话框失败（dialog:${pending.type}）：${msg}`,
        `Failed to resolve preexisting dialog (dialog:${pending.type}): ${msg}`,
      ),
      extra: { dialogType: pending.type },
    })
      .skipEnvProbe()
      .finalize();
  }
  await awaitSettle?.();
  const chained = (ref as { pendingDialog?: PageRuntimeSession["pendingDialog"] }).pendingDialog;
  if (chained && chained.page === targetPage) {
    return BrowserToolResponse.error({
      errorCode: "PENDING_DIALOG",
      category: "runtime",
      recoverable: true,
      error: L(
        `处理上一个对话框后立即弹出了新的连续对话框（dialog:${chained.type}），页面仍处于暂停态；请先调用 handle_dialog 处理`,
        `A chained JavaScript dialog (dialog:${chained.type}) appeared immediately after resolving the previous dialog; call handle_dialog first`,
      ),
      extra: { dialogType: chained.type, chained: true },
    })
      .skipEnvProbe()
      .finalize();
  }
  return undefined;
}
