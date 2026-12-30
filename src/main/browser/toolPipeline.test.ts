import type { Dialog, Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

import { buildOutcomeUnknownResult } from "./actionReceipt";
import { executeBrowserToolImpl } from "./browserExecuteGate";
import { errorEnvelopeResult } from "./errorEnvelope";
import { hasSkipErrorEnvProbe, markSkipErrorEnvProbe } from "./pageEnvironment";
import { PageLedger } from "./pageIdentity";
import type { PageRef } from "./pageRef";
import { GrantMemory } from "./policy";
import { SessionGate } from "./sessionGate";
import {
  ToolPipeline,
  type BrowserExecuteHost,
  type ToolHandlerRegistry,
} from "./toolPipeline";
import {
  BrowserToolResponse,
  canAttachDiagnosticsToErrorResult,
  evaluatePendingDialogGuard,
} from "./toolResponse";
import { textResult } from "./toolResult";

function firstText(res: { content: Array<{ type: string; text?: string }> }): string {
  const hit = res.content.find((c) => c.type === "text");
  return hit?.type === "text" ? (hit.text ?? "") : "";
}

function fakePage(url = "https://app.example/"): Page {
  return {
    url: () => url,
    isClosed: () => false,
    evaluate: vi.fn(async () => ({
      pageVisible: true,
      innerWidth: 1280,
      innerHeight: 720,
      url,
      title: "App",
    })),
  } as unknown as Page;
}

function makeHost(overrides: Partial<BrowserExecuteHost> = {}): {
  host: BrowserExecuteHost;
  pages: Map<string, PageRef>;
  page: Page;
  recordAction: ReturnType<typeof vi.fn>;
} {
  const page = fakePage();
  const pages = new Map<string, PageRef>();
  pages.set("s1", {
    page,
    origin: "agent",
    builtinPageMeta: new Map(),
  } as unknown as PageRef);
  const ledger = new PageLedger();
  ledger.bind(page, { owner: "s1", origin: "browser", ownsPage: true });
  const recordAction = vi.fn();

  const host: BrowserExecuteHost = {
    settings: {
      get: () => ({
        browserUse: {
          enabled: true,
          mode: "managed",
          warmStart: true,
          navWhitelist: ["app.example"],
          devtoolsWhitelist: [],
          agentTabs: true,
          devtoolsReadPolicy: "ask",
        },
        fsGuard: {},
      }),
    } as unknown as BrowserExecuteHost["settings"],
    sessionGate: new SessionGate(),
    pages,
    uploadExecErrors: new WeakSet(),
    failedScopes: new WeakMap(),
    host: { kind: "managed" } as unknown as BrowserExecuteHost["host"],
    ledger,
    grants: new GrantMemory(),
    getStatus: () => "running",
    getError: () => undefined,
    isConnected: () => true,
    getSessionInfo: () => ({ engine: "claude", permissionMode: "yolo" }),
    setFocusSessionId: vi.fn(),
    uploadRoots: () => [],
    payloadDir: () => "/tmp/cs-test-payloads/s1",
    onChromeGone: vi.fn(),
    ensure: vi.fn(async () => ({ status: "running" }) as never),
    beginActing: () => 1,
    endActing: vi.fn(),
    inspectContextHost: async () => "app.example",
    probeActionSensitive: async () => false,
    resolveProbePage: async () => page,
    requestApproval: vi.fn(async () => ({ approved: true })),
    deniedByApproval: (summary) => ({
      error: `denied:${summary}`,
      result: textResult(`denied:${summary}`, true),
    }),
    recordAction,
    run: vi.fn(async () => textResult("fallback-run")),
    ...overrides,
  };
  return { host, pages, page, recordAction };
}

describe("BrowserToolResponse", () => {
  it("组装文本/图片并在写操作成功时附着 [delta]，错误/JSON/只读回执不污染", () => {
    const diff = { consoleErrorsDelta: 1, netErrorsDelta: 2, complete: true, gaps: [] as const };
    const writeOk = BrowserToolResponse.text("已点击 #go")
      .appendText("pageId=p1")
      .setImage("base64data", "image/png")
      .withEvidenceDelta(diff, true)
      .finalize();
    expect(writeOk.isError).toBeUndefined();
    expect(firstText(writeOk)).toContain("已点击 #go\npageId=p1");
    expect(firstText(writeOk)).toContain("[delta]");
    expect(writeOk.content.find((c) => c.type === "image")).toEqual({
      type: "image",
      data: "base64data",
      mimeType: "image/png",
    });

    const readOk = BrowserToolResponse.text("只读结果").withEvidenceDelta(diff, false).finalize();
    expect(firstText(readOk)).not.toContain("[delta]");

    const jsonOk = BrowserToolResponse.text(JSON.stringify({ ok: true }))
      .withEvidenceDelta(diff, true)
      .finalize();
    expect(JSON.parse(firstText(jsonOk))).toEqual({ ok: true });
  });

  it("仅向结构化运行期 ErrorEnvelope 附着 diagnostics，保护 OUTCOME_UNKNOWN / arg-policy / 纯文本", () => {
    const diag = {
      recentConsoleErrors: [{ level: "error", text: "TypeError: boom", ts: 100 }],
    };

    const runtimeErr = BrowserToolResponse.error({
      errorCode: "WAIT_TIMEOUT",
      category: "timeout",
      recoverable: true,
      error: "wait timed out",
    })
      .withDiagnostics(diag)
      .finalize();
    expect(runtimeErr.isError).toBe(true);
    expect(JSON.parse(firstText(runtimeErr))).toMatchObject({
      ok: false,
      errorCode: "WAIT_TIMEOUT",
      diagnostics: diag,
    });

    const unknown = buildOutcomeUnknownResult({ reason: "closed", action: "click", pageId: "p1" });
    expect(canAttachDiagnosticsToErrorResult(unknown)).toBe(false);
    const unknownOut = BrowserToolResponse.fromResult(unknown).withDiagnostics(diag).finalize();
    expect(JSON.parse(firstText(unknownOut)).diagnostics).toBeUndefined();

    const policyErr = errorEnvelopeResult({
      errorCode: "POLICY_DENIED",
      category: "policy",
      error: "blocked",
    });
    expect(canAttachDiagnosticsToErrorResult(policyErr)).toBe(false);

    const plainErr = textResult("eval threw ReferenceError: foo", true);
    expect(canAttachDiagnosticsToErrorResult(plainErr)).toBe(false);
    expect(firstText(BrowserToolResponse.fromResult(plainErr).withDiagnostics(diag).finalize())).toBe(
      "eval threw ReferenceError: foo",
    );
  });

  it("fromResult 保真透传 markSkipErrorEnvProbe 标记（变异点：丢 WeakSet 标记 → 红）", () => {
    const marked = markSkipErrorEnvProbe(textResult("drift error", true));
    expect(hasSkipErrorEnvProbe(marked)).toBe(true);
    const finalized = BrowserToolResponse.fromResult(marked).finalize();
    expect(hasSkipErrorEnvProbe(finalized)).toBe(true);
  });
});

describe("evaluatePendingDialogGuard", () => {
  it("阻断非 dialogSafe 工具返回 PENDING_DIALOG，放行 dialogSafe/非 DOM 停采及内联 dialogAction", () => {
    const page1 = fakePage("https://a.example/");
    const page2 = fakePage("https://b.example/");
    const ref = {
      pendingDialog: {
        page: page1,
        dialog: {} as Dialog,
        type: "confirm",
        openedAt: Date.now(),
      },
    };

    const blocked = evaluatePendingDialogGuard(ref, page1, "click", { selector: "#ok" });
    expect(blocked?.isError).toBe(true);
    expect(hasSkipErrorEnvProbe(blocked!)).toBe(true);
    expect(JSON.parse(firstText(blocked!))).toMatchObject({
      ok: false,
      errorCode: "PENDING_DIALOG",
      category: "runtime",
      recoverable: true,
      dialogType: "confirm",
    });

    // dialogSafe & 非 DOM 停采/新建放行
    expect(evaluatePendingDialogGuard(ref, page1, "handle_dialog", { action: "accept" })).toBeUndefined();
    expect(evaluatePendingDialogGuard(ref, page1, "list_pages", {})).toBeUndefined();
    expect(evaluatePendingDialogGuard(ref, page1, "performance_analyze_insight", {})).toBeUndefined();
    expect(evaluatePendingDialogGuard(ref, page1, "new_page", { url: "https://c.example/" })).toBeUndefined();
    expect(evaluatePendingDialogGuard(ref, page1, "screencast_stop", {})).toBeUndefined();
    expect(evaluatePendingDialogGuard(ref, page1, "performance_stop_trace", {})).toBeUndefined();
    expect(evaluatePendingDialogGuard(ref, page1, "code_coverage", { action: "stop" })).toBeUndefined();

    // 变异点：删去内联 dialogAction 豁免 → 以下两处必红
    expect(
      evaluatePendingDialogGuard(ref, page1, "navigate_page", {
        url: "https://next.example/",
        dialogAction: "accept",
      }),
    ).toBeUndefined();
    expect(
      evaluatePendingDialogGuard(ref, page1, "reload", { dialogAction: "dismiss" }),
    ).toBeUndefined();

    // 其他页面的动作不受 page1 的 pendingDialog 阻断
    expect(evaluatePendingDialogGuard(ref, page2, "click", { selector: "#ok" })).toBeUndefined();
  });
});

describe("ToolPipeline", () => {
  it("参数/开关错误直接短路并标记跳过 [env]，绝不触发 HandlerRegistry.dispatch", async () => {
    const { host } = makeHost();
    const dispatch = vi.fn(async () => textResult("should-not-run"));
    const pipeline = new ToolPipeline(host, { dispatch });

    const unknown = await pipeline.execute("s1", "not_a_real_tool", {});
    expect(unknown.isError).toBe(true);
    expect(hasSkipErrorEnvProbe(unknown)).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();

    const badArg = await pipeline.execute("s1", "wait_for", { selector: "#x", timeoutMs: 0 });
    expect(badArg.isError).toBe(true);
    expect(hasSkipErrorEnvProbe(badArg)).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("串行锁内统一拦截 pendingDialog，豁免内联 dialogAction 透传给 HandlerRegistry", async () => {
    const { host, pages, page } = makeHost();
    pages.get("s1")!.pendingDialog = {
      page,
      dialog: {} as Dialog,
      type: "beforeunload",
      openedAt: Date.now(),
    };
    const dispatch = vi.fn(async () => textResult("navigated ok"));
    const pipeline = new ToolPipeline(host, { dispatch });

    const blocked = await pipeline.execute("s1", "click", { selector: "#submit" });
    expect(blocked.isError).toBe(true);
    expect(JSON.parse(firstText(blocked))).toMatchObject({
      ok: false,
      errorCode: "PENDING_DIALOG",
      dialogType: "beforeunload",
    });
    expect(dispatch).not.toHaveBeenCalled();

    const exempted = await pipeline.execute("s1", "navigate_page", {
      url: "https://app.example/next",
      dialogAction: "accept",
    });
    expect(exempted.isError).toBeUndefined();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(firstText(exempted)).toBe("navigated ok");
  });

  it("运行期结构化 ErrorEnvelope 经 DiagnosticSampler 附着只读诊断，普通文本与 OUTCOME_UNKNOWN 不触发采样", async () => {
    const { host } = makeHost();
    const sampleDiagnostics = vi.fn(async () => ({
      recentConsoleErrors: [{ level: "error", text: "Uncaught Error: dead", ts: 42 }],
    }));
    const handlers: ToolHandlerRegistry = {
      dispatch: vi.fn(async (call) => {
        if (call.args.selector === "#timeout") {
          return errorEnvelopeResult({
            errorCode: "WAIT_TIMEOUT",
            category: "timeout",
            recoverable: true,
            error: "wait timed out",
          });
        }
        return textResult("plain runtime failure", true);
      }),
    };
    const pipeline = new ToolPipeline(host, handlers, { sampleDiagnostics });

    const timeoutRes = await pipeline.execute("s1", "wait_for", { selector: "#timeout" });
    expect(timeoutRes.isError).toBe(true);
    expect(sampleDiagnostics).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(firstText(timeoutRes));
    expect(parsed.errorCode).toBe("WAIT_TIMEOUT");
    expect(parsed.diagnostics).toEqual({
      recentConsoleErrors: [{ level: "error", text: "Uncaught Error: dead", ts: 42 }],
    });

    const plainRes = await pipeline.execute("s1", "wait_for", { selector: "#plain" });
    expect(plainRes.isError).toBe(true);
    expect(sampleDiagnostics).toHaveBeenCalledTimes(1);
    expect(firstText(plainRes)).toContain("plain runtime failure");
  });

  it("写操作成功经 BrowserToolResponse 附着 [delta]，且 browserExecuteGate 兼容门面委托同一管线", async () => {
    const { host } = makeHost({
      run: vi.fn(async (_sid, _def, _args, _up, _sens, _epoch, _sig, execution) => {
        if (execution) {
          execution.evidenceDiff = {
            consoleErrorsDelta: 2,
            netErrorsDelta: 0,
            complete: true,
            gaps: [],
          };
        }
        return textResult("已点击 #save");
      }),
    });

    const res = await executeBrowserToolImpl(host, "s1", "click", { selector: "#save" });
    expect(res.isError).toBeUndefined();
    expect(firstText(res)).toContain("已点击 #save");
    expect(firstText(res)).toContain("[delta]");
    expect(firstText(res)).toContain("consoleErrors=+2");
  });
});
