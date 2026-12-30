/**
 * errorEnvelope 单测（契约 203 变异验证）：
 * - 验证 L0 纯工厂构造统一扁平错误信封，保留 isError:true / ok:false / errorCode / category / diagnostics / extra；
 * - 验证 arg/policy 类错误信封可跳过盲挂 15 字段 [env]，而运行时超时错误仍允许附着 [env]；
 * - 验证 DEGRADED_PAGE 透出 netError 与 WAIT_TIMEOUT 透出 startUrl -> currentUrl。
 */

import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

import {
  buildErrorEnvelope,
  errorEnvelopeResult,
  isArgOrPolicyErrorEnvelope,
} from "./errorEnvelope";
import { degradedNavErrorResult, extractNetErrorCode } from "./navProbe";
import { appendEnvironmentToErrorResult } from "./pageEnvironment";

describe("ErrorEnvelope — 统一结构化错误信封", () => {
  it("buildErrorEnvelope 与 errorEnvelopeResult 构造统一结构并支持注入只读诊断摘要", () => {
    const res = errorEnvelopeResult({
      errorCode: "WAIT_TIMEOUT",
      category: "timeout",
      recoverable: true,
      pageId: "p-1",
      url: "https://app.example/after",
      error: "Wait timed out (https://app.example/start -> https://app.example/after)",
      hint: "Increase timeoutMs or inspect currentUrl",
      diagnostics: {
        recentConsoleErrors: [{ level: "error", text: "boom", ts: 100 }],
        recentNetworkErrors: [{ method: "GET", url: "https://api.example/x", status: 504 }],
      },
      extra: {
        startUrl: "https://app.example/start",
        currentUrl: "https://app.example/after",
        timeoutMs: 5000,
      },
    });
    expect(res.isError).toBe(true);
    const body = JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: false,
      errorCode: "WAIT_TIMEOUT",
      category: "timeout",
      recoverable: true,
      pageId: "p-1",
      url: "https://app.example/after",
      startUrl: "https://app.example/start",
      currentUrl: "https://app.example/after",
      timeoutMs: 5000,
    });
    expect(body.diagnostics).toEqual({
      recentConsoleErrors: [{ level: "error", text: "boom", ts: 100 }],
      recentNetworkErrors: [{ method: "GET", url: "https://api.example/x", status: 504 }],
    });
  });

  it("参数/策略类错误信封默认跳过盲挂 15 字段 [env]，运行时超时错误保留 [env] 探针", async () => {
    const evalSpy = vi.fn(async () => ({
      pageVisible: true,
      innerWidth: 1280,
      innerHeight: 800,
      devicePixelRatio: 2,
      readyState: "complete",
      url: "https://app.example/",
      title: "App",
    }));
    const page = {
      isClosed: () => false,
      url: () => "https://app.example/",
      evaluate: evalSpy,
    } as unknown as Page;

    const argErr = errorEnvelopeResult({
      errorCode: "INVALID_ARGS",
      category: "arg",
      error: "bad arg",
    });
    expect(isArgOrPolicyErrorEnvelope(buildErrorEnvelope({ errorCode: "INVALID_ARGS", category: "arg", error: "x" }))).toBe(true);
    const afterArg = await appendEnvironmentToErrorResult(argErr, page);
    expect(evalSpy).not.toHaveBeenCalled();
    expect(JSON.parse((afterArg.content[0] as { text: string }).text)).not.toHaveProperty("env");

    const policyErr = errorEnvelopeResult({
      errorCode: "POLICY_DENIED",
      category: "policy",
      error: "denied",
    });
    const afterPolicy = await appendEnvironmentToErrorResult(policyErr, page);
    expect(evalSpy).not.toHaveBeenCalled();
    expect(JSON.parse((afterPolicy.content[0] as { text: string }).text)).not.toHaveProperty("env");

    const timeoutErr = errorEnvelopeResult({
      errorCode: "WAIT_TIMEOUT",
      category: "timeout",
      error: "timed out",
    });
    const afterTimeout = await appendEnvironmentToErrorResult(timeoutErr, page);
    expect(evalSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse((afterTimeout.content[0] as { text: string }).text)).toHaveProperty("env");
  });

  it("DEGRADED_PAGE 切 ErrorEnvelope 并透出 Chromium netError", () => {
    expect(extractNetErrorCode(new Error("page.goto: net::ERR_NAME_NOT_RESOLVED at https://bad.local"))).toBe(
      "ERR_NAME_NOT_RESOLVED",
    );
    expect(extractNetErrorCode("This site can’t be reached ERR_CONNECTION_REFUSED")).toBe(
      "ERR_CONNECTION_REFUSED",
    );
    expect(extractNetErrorCode("plain error")).toBeUndefined();

    const degraded = degradedNavErrorResult(
      "p-1",
      "chrome-error://chromewebdata/",
      "https://bad.local/x?token=secret",
      "ERR_NAME_NOT_RESOLVED",
    );
    expect(degraded.isError).toBe(true);
    const parsed = JSON.parse((degraded.content[0] as { text: string }).text) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      ok: false,
      errorCode: "DEGRADED_PAGE",
      category: "navigation",
      degraded: true,
      recoverable: true,
      statePreserved: false,
      netError: "ERR_NAME_NOT_RESOLVED",
      pageId: "p-1",
    });
    expect(String(parsed.requestedUrl)).not.toContain("secret");
  });
});
