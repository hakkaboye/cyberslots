import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import pwUtilsBundle from "playwright-core/lib/utilsBundle";

import { ActingLedger } from "../actingLedger";
import { ApprovalBroker } from "../infra/approvalBroker";
import {
  formatBuiltinSecretContextId,
  SecretContextRegistry,
} from "../infra/secretContextRegistry";
import { BrowserActionHistory } from "./actionHistory";
import {
  BrowserActivityTracker,
  revealBuiltinSessionPage,
  sessionActivitiesSignature,
} from "./browserActivityProjection";
import {
  assertSecretHostEligible,
  ATOMIC_SECRET_FILL_FN_DECL,
  buildApprovalPayloadWithTaintGuard,
  buildSanitizedFocusPanelFields,
  captureNowWithTaintGuard,
  checkSecretPlaceholderUsage,
  evaluateInLockTaintTransition,
  evaluateTaintedToolPolicy,
  executeSecretFill,
  getSecretCredentialsCapability,
  handleBrowserContextTainted,
  isPlaywrightProtocolLoggingEnabled,
  isTaintedOracleSelector,
  ManagedIsolatedContextTracker,
  matchesDebugNamespace,
  prepareSecretFill,
  recheckTaintBeforeDispatch,
  resetSecretGuardLatchesForTest,
  resolveToolResultContext,
  resolveToolSecretContextId,
  sanitizeTaintedToolResult,
  wrapScreencastCallbacksForTaint,
  type SecretGuardEnvProbe,
} from "./browserSecretTaintGuard";
import type { BuiltinBrowserHostLike, BrowserHostLike } from "./hostTypes";
import { newPageLedger } from "./pageIdentity";
import {
  containsSecretLeaseRef,
  ScopedTestLeaseManager,
  SecretCredentialStore,
  type SecretCryptoAdapter,
} from "./secretCredentialStore";
import { createSessionBucket } from "./sessionBucket";
import { TaskRunner } from "./taskRunner";
import { GrantMemory, toolDef } from "./policy";

function makeFakeCrypto(decryptSpy = vi.fn((b: Buffer) => b.toString("utf8"))): {
  crypto: SecretCryptoAdapter;
  decryptSpy: ReturnType<typeof vi.fn>;
} {
  return {
    decryptSpy,
    crypto: {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(s, "utf8"),
      decryptString: (b: Buffer) => decryptSpy(b),
    },
  };
}

function makeBuiltinHostStub(overrides: Partial<BuiltinBrowserHostLike> = {}): BuiltinBrowserHostLike {
  return {
    mode: "builtin",
    running: true,
    setExitHook: vi.fn(),
    ensure: vi.fn(async () => 0),
    stop: vi.fn(),
    ensureAgentTab: vi.fn(async () => ({ targetId: "t-1" })),
    agentListTabs: vi.fn(() => []),
    agentNewTab: vi.fn(async () => ({ targetId: "t-1", tabId: "tab-1" })),
    agentCloseTab: vi.fn(async () => true),
    closeAgentTabs: vi.fn(),
    agentMountZeroBounds: vi.fn(),
    agentSetBackgroundViewport: vi.fn(),
    agentViewReady: vi.fn(() => true),
    onAgentViewReady: vi.fn(() => () => undefined),
    agentIsDebuggerAttached: vi.fn(() => true),
    agentDirectCdpSend: vi.fn(async () => ({ result: { value: "OK" } })),
    ...overrides,
  };
}

function cleanProbe(overrides: Partial<SecretGuardEnvProbe> = {}): SecretGuardEnvProbe {
  return {
    inspectorUrl: () => undefined,
    execArgv: () => [],
    argv: () => [],
    hasCommandLineSwitch: () => false,
    env: () => ({}),
    runtimeProtocolDebugEnabled: () => false,
    ...overrides,
  };
}

function makeFakePage(url: string, closed = false): Page {
  return {
    url: () => url,
    isClosed: () => closed,
    close: vi.fn(async () => undefined),
  } as unknown as Page;
}

describe("browserSecretTaintGuard (Wave 4 Step 4.1c)", () => {
  let tmpDir: string;

  beforeEach(() => {
    resetSecretGuardLatchesForTest();
    tmpDir = mkdtempSync(join(tmpdir(), "cs-secret-guard-"));
  });

  afterEach(() => {
    resetSecretGuardLatchesForTest();
    pwUtilsBundle.debug.disable?.();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("五重宿主与调试器准入硬检", () => {
    it("managed / everyday 宿主直接 fail-closed 且返回 requires-inprocess-builtin-transport", () => {
      const managedHost: BrowserHostLike = {
        mode: "managed",
        running: true,
        setExitHook: vi.fn(),
        ensure: vi.fn(async () => 9222),
        stop: vi.fn(),
      };
      const everydayHost: BrowserHostLike = { ...managedHost, mode: "everyday" };
      expect(getSecretCredentialsCapability({ host: managedHost, probe: cleanProbe() })).toEqual({
        available: false,
        reason: "requires-inprocess-builtin-transport",
      });
      expect(getSecretCredentialsCapability({ host: everydayHost, probe: cleanProbe() })).toEqual({
        available: false,
        reason: "requires-inprocess-builtin-transport",
      });
    });

    it("主进程 V8 Inspector 6 种 CLI 变体与动态开启→关闭单调锁存均硬拒", () => {
      const host = makeBuiltinHostStub();
      for (const flag of [
        "--inspect",
        "--inspect=127.0.0.1:0",
        "--inspect-brk",
        "--inspect-brk-node",
        "--inspect-port=9229",
        "--inspect-wait",
        "--inspect-publish-uid=http",
      ]) {
        expect(
          getSecretCredentialsCapability({
            host,
            probe: cleanProbe({ execArgv: () => [flag] }),
          }),
        ).toEqual({ available: false, reason: "main-process-inspector-active" });
      }
      // 模拟 Electron commandLine switch
      expect(
        getSecretCredentialsCapability({
          host,
          probe: cleanProbe({ hasCommandLineSwitch: (n) => n === "inspect-brk" }),
        }),
      ).toEqual({ available: false, reason: "main-process-inspector-active" });
    });

    it("Chromium 宿主调试开关 --remote-debugging-port / --remote-debugging-pipe / --log-net-log 硬拒", () => {
      const host = makeBuiltinHostStub();
      for (const sw of ["remote-debugging-port", "remote-debugging-pipe", "log-net-log"]) {
        expect(
          getSecretCredentialsCapability({
            host,
            probe: cleanProbe({ hasCommandLineSwitch: (n) => n === sw }),
          }),
        ).toEqual({ available: false, reason: "host-debugger-active" });
      }
    });

    it("Playwright 协议日志（DEBUG_FILE / PWDEBUG / DEBUG 通配与排除 / 运行期 debug.enable('pw:protocol')）精准硬拒", () => {
      expect(matchesDebugNamespace("pw:protocol", "pw:protocol")).toBe(true);
      expect(matchesDebugNamespace("pw:*", "pw:protocol")).toBe(true);
      expect(matchesDebugNamespace("*", "pw:protocol")).toBe(true);
      expect(matchesDebugNamespace("pw:*,-pw:protocol", "pw:protocol")).toBe(false);
      expect(matchesDebugNamespace("foo,bar", "pw:protocol")).toBe(false);

      const host = makeBuiltinHostStub();
      expect(
        getSecretCredentialsCapability({
          host,
          probe: cleanProbe({ env: () => ({ DEBUG_FILE: "/tmp/pw.log" }) }),
        }),
      ).toEqual({ available: false, reason: "playwright-protocol-logging-active" });
      expect(
        getSecretCredentialsCapability({
          host,
          probe: cleanProbe({ env: () => ({ PWDEBUG: "1" }) }),
        }),
      ).toEqual({ available: false, reason: "playwright-protocol-logging-active" });

      // 真实 Playwright utilsBundle.debug 运行期 enable 检测
      expect(isPlaywrightProtocolLoggingEnabled({ env: () => ({}) })).toBe(false);
      pwUtilsBundle.debug.enable?.("pw:protocol");
      try {
        expect(isPlaywrightProtocolLoggingEnabled({ env: () => ({}) })).toBe(true);
      } finally {
        pwUtilsBundle.debug.disable?.();
      }
      expect(isPlaywrightProtocolLoggingEnabled({ env: () => ({}) })).toBe(false);
    });

    it("preload-error 失活集合与 safeStorage 不可用均在解密前 fail-closed", () => {
      const host = makeBuiltinHostStub();
      const registry = new SecretContextRegistry();
      const ctxId = formatBuiltinSecretContextId("iso-agent-n:s1:auth");
      registry.markPreloadError(ctxId);
      expect(
        getSecretCredentialsCapability({
          host,
          secretRegistry: registry,
          secretContextId: ctxId,
          probe: cleanProbe(),
        }),
      ).toEqual({ available: false, reason: "isolated-preload-error" });

      expect(
        getSecretCredentialsCapability({
          host,
          secretRegistry: registry,
          store: { isEncryptionAvailable: () => false },
          probe: cleanProbe(),
        }),
      ).toEqual({ available: false, reason: "safe-storage-unavailable" });
    });
  });

  describe("通道 A：占位符边界、盲态工具白名单、防 Oracle 选择器与安全按键", () => {
    it("非 fill 工具与畸形占位符全部硬拒", () => {
      expect(checkSecretPlaceholderUsage("fill_form", { fields: [{ selector: "#p", value: "cs-secret://lease_12345678" }] })).toBeTruthy();
      expect(checkSecretPlaceholderUsage("evaluate_script", { script: "cs-secret://lease_12345678" })).toBeTruthy();
      expect(checkSecretPlaceholderUsage("fill", { selector: "cs-secret://lease_12345678", value: "ok" })).toBeTruthy();
      expect(checkSecretPlaceholderUsage("fill", { selector: "#p", value: "cs-secret://bad!" })).toBeTruthy();
      expect(checkSecretPlaceholderUsage("fill", { selector: "#p", value: "cs-secret://lease_12345678" })).toBeUndefined();
    });

    it("tainted 上下文硬拒所有观测/脚本/导出工具，仅放行 5 个盲态工具并校验防 Oracle 与按键", () => {
      for (const blocked of [
        "snapshot",
        "find",
        "fill_form",
        "drag",
        "evaluate_script",
        "take_screenshot",
        "visual_compare",
        "screencast_start",
        "screencast_stop",
        "get_network",
        "get_console",
        "get_storage",
        "extract_content",
        "downloads",
        "code_coverage",
        "performance_start_trace",
      ]) {
        const res = evaluateTaintedToolPolicy(blocked, {}, "p1");
        expect(res.allowed).toBe(false);
      }

      // 防 Oracle 选择器
      expect(isTaintedOracleSelector('input[value^="s"]')).toBe(true);
      expect(isTaintedOracleSelector('input[value*="ecret"]')).toBe(true);
      expect(isTaintedOracleSelector('button:has-text("secret")')).toBe(true);
      expect(isTaintedOracleSelector("text=secret")).toBe(true);
      expect(isTaintedOracleSelector("//input[contains(text(),'a')]")).toBe(true);
      expect(isTaintedOracleSelector("#login-password")).toBe(false);
      expect(isTaintedOracleSelector("form > button.submit")).toBe(false);

      expect(evaluateTaintedToolPolicy("click", { selector: 'input[value^="a"]' }, "p1").allowed).toBe(false);
      expect(evaluateTaintedToolPolicy("click", { selector: "#submit-btn" }, "p1").allowed).toBe(true);

      // navigate_page 仅放行纯 http(s)，禁 initScript / html / data:
      expect(evaluateTaintedToolPolicy("navigate_page", { url: "https://app.example/home" }, "p1").allowed).toBe(true);
      expect(evaluateTaintedToolPolicy("navigate_page", { url: "https://app.example/home", initScript: "alert(1)" }, "p1").allowed).toBe(false);
      expect(evaluateTaintedToolPolicy("navigate_page", { url: "data:text/html,<h1>x</h1>" }, "p1").allowed).toBe(false);

      // press_key 安全键白名单：放行 Enter/Tab/Shift+Tab，硬拒 Control+C / Meta+C / Copy
      expect(evaluateTaintedToolPolicy("press_key", { keys: "Enter" }, "p1").allowed).toBe(true);
      expect(evaluateTaintedToolPolicy("press_key", { keys: "Shift+Tab" }, "p1").allowed).toBe(true);
      expect(evaluateTaintedToolPolicy("press_key", { keys: "Control+C" }, "p1").allowed).toBe(false);
      expect(evaluateTaintedToolPolicy("press_key", { keys: "Meta+C" }, "p1").allowed).toBe(false);
      expect(evaluateTaintedToolPolicy("press_key", { keys: "Control+A" }, "p1").allowed).toBe(false);
      expect(evaluateTaintedToolPolicy("press_key", { keys: "Control+Insert" }, "p1").allowed).toBe(false);

      // 回执净化：仅含 ok / errorCode / pageId，无标题/URL/原始正文
      const cleanOk = sanitizeTaintedToolResult({ content: [{ type: "text", text: "Filled #p (secret-canary!)" }] }, "p1");
      expect(cleanOk.result.content[0]?.type === "text" ? cleanOk.result.content[0].text : "").toBe(
        JSON.stringify({ ok: true, pageId: "p1" }),
      );
    });
  });

  describe("prepareSecretFill + executeSecretFill 原子前置 taint 与原生 tab.dbg 写入", () => {
    it("prepareSecretFill 先同步 markTainted 且不解密；executeSecretFill 双路径（uid/selector）直走原生 directCdpSend 且零源码拼接", async () => {
      const { crypto, decryptSpy } = makeFakeCrypto();
      const store = new SecretCredentialStore({
        filePath: join(tmpDir, "secrets.json"),
        crypto,
      });
      const saved = await store.saveCredential({
        label: "staging",
        origin: "https://auth.example:8443",
        secret: "SUPER_SECRET_CANARY_999",
      });
      const registry = new SecretContextRegistry();
      const ctxId = formatBuiltinSecretContextId("iso-agent-n:s1:auth");
      const directCalls: Array<{ wcId: number; method: string; params: Record<string, unknown> }> = [];
      const host = makeBuiltinHostStub({
        agentListTabs: vi.fn(() => [
          {
            targetId: "t-iso",
            tabId: "tab-iso",
            epoch: 1,
            sessionId: "s1",
            webContentsId: 42,
            url: "https://auth.example:8443/login",
            title: "Login",
            owner: "agent" as const,
            active: true,
            secretContextId: ctxId,
            partitionOverride: "iso-agent-n:s1:auth",
          },
        ]),
        agentDirectCdpSend: vi.fn(async (wcId, method, params) => {
          directCalls.push({ wcId, method, params });
          return { result: { value: "OK" } };
        }),
      });
      const leaseManager = new ScopedTestLeaseManager(store, undefined, () =>
        assertSecretHostEligible({ host, secretRegistry: registry, store, probe: cleanProbe() }),
      );
      const lease = await leaseManager.issueLease({
        sessionId: "s1",
        credentialId: saved.id,
        confirmedByUser: true,
      });

      const bucket = createSessionBucket();
      const page = makeFakePage("https://auth.example:8443/login");
      const ps = bucket.setActivePage(page, "p1")!;
      ps.secretContextId = ctxId;
      bucket.builtinPageMeta.set(page, {
        targetId: "t-iso",
        tabId: "tab-iso",
        epoch: 1,
        owner: "agent",
        active: true,
        url: "https://auth.example:8443/login",
        title: "Login",
        secretContextId: ctxId,
        partitionOverride: "iso-agent-n:s1:auth",
      });
      const pages = new Map([["s1", bucket]]);

      // Step 1: prepareSecretFill 同步 markTainted，且绝不调用 decryptString
      const prep = prepareSecretFill({
        sessionId: "s1",
        args: { selector: "#pwd", value: lease.placeholder },
        host,
        pages,
        page,
        secretRegistry: registry,
        store,
        leaseManager,
        probe: cleanProbe(),
      });
      expect(prep.ok).toBe(true);
      expect(registry.isContextTainted(ctxId)).toBe(true);
      expect(decryptSpy).toHaveBeenCalledTimes(0);

      // Step 2: selector 路径 executeSecretFill —— Playwright cdp 仅解析 objectId，含明文调用直走 agentDirectCdpSend
      const pwCdpCalls: Array<{ method: string; params: unknown }> = [];
      const fakeCdp = {
        send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
          pwCdpCalls.push({ method, params });
          if (method === "Runtime.evaluate") return { result: { objectId: "doc-obj-1" } };
          if (method === "Runtime.callFunctionOn") return { result: { objectId: "input-obj-1" } };
          return {};
        }),
      } as unknown as CDPSession;

      const execRes = await executeSecretFill({
        sessionId: "s1",
        prepared: prep.ok ? prep.prepared : (undefined as never),
        args: { selector: "#pwd", value: lease.placeholder },
        ps,
        pageId: "p1",
        host,
        secretRegistry: registry,
        store,
        leaseManager,
        getPageCdp: async () => fakeCdp,
        resolveUidObjectId: vi.fn(async () => "uid-obj-1"),
        probe: cleanProbe(),
      });
      expect(execRes.isError).toBeFalsy();
      expect(decryptSpy).toHaveBeenCalledTimes(1);
      // Playwright CDP 通道绝对不含明文
      expect(JSON.stringify(pwCdpCalls)).not.toContain("SUPER_SECRET_CANARY_999");
      // 原生 directCdpSend 收到 Runtime.callFunctionOn，明文仅在 arguments[0].value，不在 functionDeclaration
      const fillCall = directCalls.find((c) => c.method === "Runtime.callFunctionOn");
      expect(fillCall?.wcId).toBe(42);
      expect(String(fillCall?.params.functionDeclaration)).not.toContain("SUPER_SECRET_CANARY_999");
      expect((fillCall?.params.arguments as Array<{ value: unknown }>)?.[0]?.value).toBe("SUPER_SECRET_CANARY_999");
      // finally 释放了 doc-obj-1 与 input-obj-1
      const releasedIds = directCalls
        .filter((c) => c.method === "Runtime.releaseObject")
        .map((c) => c.params.objectId);
      expect(releasedIds).toEqual(["doc-obj-1", "input-obj-1"]);

      // uid 路径同样受保护，且当 DEBUG=pw:protocol 打开时在解密前硬拒（decryptString 不递增）
      const lease2 = await leaseManager.issueLease({
        sessionId: "s1",
        credentialId: saved.id,
        confirmedByUser: true,
      });
      const prep2 = prepareSecretFill({
        sessionId: "s1",
        args: { uid: 7, value: lease2.placeholder },
        host,
        pages,
        page,
        secretRegistry: registry,
        store,
        leaseManager,
        probe: cleanProbe(),
      });
      expect(prep2.ok).toBe(true);
      const blockedByDebug = await executeSecretFill({
        sessionId: "s1",
        prepared: prep2.ok ? prep2.prepared : (undefined as never),
        args: { uid: 7, value: lease2.placeholder },
        ps,
        pageId: "p1",
        host,
        secretRegistry: registry,
        store,
        leaseManager,
        getPageCdp: async () => fakeCdp,
        resolveUidObjectId: vi.fn(async () => "uid-obj-7"),
        probe: cleanProbe({ env: () => ({ DEBUG: "pw:protocol" }) }),
      });
      expect(blockedByDebug.isError).toBe(true);
      expect(decryptSpy).toHaveBeenCalledTimes(1); // 绝不调用第二次解密！
    });

    it("ATOMIC_SECRET_FILL_FN_DECL 校验跨源祖先 A→B→C、about:blank null origin 与 setter 缺失均 fail-closed", () => {
      const fn = new Function(`return (${ATOMIC_SECRET_FILL_FN_DECL});`)() as (
        this: unknown,
        secret: string,
        origin: string,
      ) => string;

      // 模拟跨源祖先 A(expected) -> B(evil) -> C(expected)
      const prevWindow = (globalThis as Record<string, unknown>).window;
      const prevInput = (globalThis as Record<string, unknown>).HTMLInputElement;
      class FakeInput {
        _type = "password";
        isConnected = true;
        disabled = false;
        readOnly = false;
        _val = "";
        focus() {}
        dispatchEvent() {
          return true;
        }
        get type() {
          return this._type;
        }
        set type(v: string) {
          this._type = v;
        }
        get value() {
          return this._val;
        }
        set value(v: string) {
          this._val = v;
        }
      }
      (globalThis as Record<string, unknown>).HTMLInputElement = FakeInput;
      try {
        // 1) A -> B(evil) -> C 嵌套跨源祖先必须返回 ORIGIN_MISMATCH
        const topWin = { location: { protocol: "https:", origin: "https://a.example" } };
        (globalThis as Record<string, unknown>).window = {
          top: topWin,
          location: {
            protocol: "https:",
            origin: "https://a.example",
            ancestorOrigins: ["https://b-evil.example", "https://a.example"],
          },
        };
        const inp1 = new FakeInput();
        expect(fn.call(inp1, "CANARY", "https://a.example")).toBe("ORIGIN_MISMATCH");
        expect(inp1._val).toBe("");

        // 2) about:blank 子帧 location.origin === 'null' 返回 ORIGIN_MISMATCH
        (globalThis as Record<string, unknown>).window = {
          top: topWin,
          location: { protocol: "about:", origin: "null", ancestorOrigins: ["https://a.example"] },
        };
        expect(fn.call(new FakeInput(), "CANARY", "https://a.example")).toBe("ORIGIN_MISMATCH");

        // 3) 非 password 字段与实例级伪造 type getter 均返回 NOT_PASSWORD_INPUT
        const selfWin = { location: { protocol: "https:", origin: "https://a.example" } } as Record<string, unknown>;
        selfWin.top = selfWin;
        (globalThis as Record<string, unknown>).window = selfWin;
        const textInp = new FakeInput();
        textInp.type = "text";
        expect(fn.call(textInp, "CANARY", "https://a.example")).toBe("NOT_PASSWORD_INPUT");
        Object.defineProperty(textInp, "type", { get: () => "password", configurable: true });
        expect(fn.call(textInp, "CANARY", "https://a.example")).toBe("NOT_PASSWORD_INPUT");
        expect(textInp._val).toBe("");
      } finally {
        (globalThis as Record<string, unknown>).window = prevWindow;
        (globalThis as Record<string, unknown>).HTMLInputElement = prevInput;
      }
    });
  });

  describe("通道 B/C/E：审批构卡三重锁、actionHistory 清扫、活动投影、推流停播与 Managed 隔离释放", () => {
    it("通道 B：pre-taint 跳过预览，构卡期间并发 taint 自动洗净审批卡", async () => {
      const registry = new SecretContextRegistry();
      const ctxId = formatBuiltinSecretContextId("iso-agent-n:s1:auth");
      const host = makeBuiltinHostStub();
      const ledger = newPageLedger();
      const bucket = createSessionBucket();
      const page = makeFakePage("https://auth.example/login");
      const rec = ledger.bind(page, { origin: "builtin", ownsPage: true, owner: "s1" });
      const ps = bucket.setActivePage(page, rec.id)!;
      ps.secretContextId = ctxId;
      const pages = new Map([["s1", bucket]]);
      const def = toolDef("click")!;

      // 并发 taint：buildNormalPreview 期间触发 markTainted
      const normalPreview = vi.fn(async () => {
        registry.markTainted(ctxId, { sessionId: "s1", reason: "concurrent-taint" });
        return {
          tool: "click",
          tier: "write" as const,
          summary: "LEAKED_SUMMARY",
          selector: "#secret-selector",
          previewImage: "data:image/jpeg;base64,LEAK",
        };
      });
      const out = await buildApprovalPayloadWithTaintGuard({
        sessionId: "s1",
        def,
        args: { selector: "#secret-selector" },
        defaultApprovalText: "LEAKED_SUMMARY",
        reason: "LEAKED_REASON",
        host,
        pages,
        ledger,
        secretRegistry: registry,
        buildNormalPreview: normalPreview,
      });
      expect(out.tainted).toBe(true);
      expect(out.preview.previewImage).toBeUndefined();
      expect(out.preview.selector).toBeUndefined();
      expect(out.approvalText).not.toContain("LEAKED");
      expect(out.secretContextId).toBe(ctxId);

      // 再次构卡：已 tainted 必须直接短路，绝不调用 buildNormalPreview
      normalPreview.mockClear();
      const out2 = await buildApprovalPayloadWithTaintGuard({
        sessionId: "s1",
        def,
        args: { selector: "#secret-selector" },
        defaultApprovalText: "LEAKED_SUMMARY",
        reason: "LEAKED_REASON",
        host,
        pages,
        ledger,
        secretRegistry: registry,
        buildNormalPreview: normalPreview,
      });
      expect(normalPreview).not.toHaveBeenCalled();
      expect(out2.tainted).toBe(true);
    });

    it("通道 C：onTainted 同步撤卡、清扫 taint 前 actionHistory、清页缓存、停播推流并净化焦点/活动投影", () => {
      const registry = new SecretContextRegistry();
      const ctxId = formatBuiltinSecretContextId("iso-agent-n:s1:auth");
      const host = makeBuiltinHostStub({
        agentListTabs: vi.fn(() => [
          {
            targetId: "t1",
            tabId: "tab-1",
            epoch: 1,
            sessionId: "s1",
            webContentsId: 10,
            url: "https://secret.example/token=XYZ",
            title: "Secret Title",
            owner: "agent" as const,
            active: true,
            secretContextId: ctxId,
          },
        ]),
      });
      const ledger = newPageLedger();
      const bucket = createSessionBucket();
      const page = makeFakePage("https://secret.example/token=XYZ");
      const rec = ledger.bind(page, {
        origin: "builtin",
        ownsPage: true,
        owner: "s1",
        builtin: { epoch: 1, tabId: "tab-1" },
      });
      const ps = bucket.setActivePage(page, rec.id)!;
      ps.secretContextId = ctxId;
      ps.pageTitle = "Secret Title";
      ps.pageUrl = "https://secret.example/token=XYZ";
      ps.screenshot = "data:image/jpeg;base64,SECRET";
      const pages = new Map([["s1", bucket]]);

      const pushState = vi.fn();
      const history = new BrowserActionHistory(pushState);
      history.record(toolDef("navigate_page")!, "pre-taint secret url", 10, true, undefined, "s1", {}, { secretContextId: ctxId });
      expect(history.list()).toHaveLength(1);

      const broker = new ApprovalBroker({
        timeoutMs: 5000,
        scope: "browser",
        send: vi.fn(),
        grants: new GrantMemory(),
      });
      const pendingP = broker.request({
        sessionId: "s1",
        envelope: {
          sessionId: "s1",
          ts: Date.now(),
          event: {
            type: "permission.request",
            turnId: 0,
            requestId: "browser:r1",
            isQuestion: false,
            title: "t",
            body: "b",
            options: [],
            origin: "browser",
          },
        },
        summary: "s",
        secretContextId: ctxId,
      });

      const stopCast = vi.fn(async () => undefined);
      const disposeCollectors = vi.fn();
      const tracker = new BrowserActivityTracker();
      tracker.beginInFlight("s1", "click", "click #secret");

      const beforeSig = sessionActivitiesSignature(
        tracker.buildSessions({
          host,
          pages,
          ledger,
          acting: new ActingLedger(() => undefined),
          pendingApprovals: [],
          actions: [],
          secretRegistry: registry,
        }),
      );

      registry.markTainted(ctxId, { sessionId: "s1", reason: "test" });
      handleBrowserContextTainted(
        {
          pages,
          host,
          rejectBrokerContext: (id) => broker.rejectContext(id),
          purgeActionHistoryContext: (id) => {
            history.purgeContext(id);
          },
          sanitizeInFlightForSession: (sid) =>
            tracker.sanitizeInFlightForSession(sid, (tool) => `protected:${tool}`),
          stopScreencastForSession: stopCast,
          disposeCollectorsForPage: disposeCollectors,
          pushState,
        },
        ctxId,
      );

      expect(history.list()).toHaveLength(0);
      expect(ps.screenshot).toBeUndefined();
      expect(ps.pageTitle).toBeUndefined();
      expect(stopCast).toHaveBeenCalledWith("s1");
      expect(disposeCollectors).toHaveBeenCalledWith(ps);
      void expect(pendingP).resolves.toBe(false);

      const focusFields = buildSanitizedFocusPanelFields(bucket, ps, ledger, registry, host, "s1");
      expect(focusFields).toEqual({ tainted: true, pageId: rec.id });

      const afterSessions = tracker.buildSessions({
        host,
        pages,
        ledger,
        acting: new ActingLedger(() => undefined),
        pendingApprovals: [],
        actions: [],
        secretRegistry: registry,
      });
      expect(afterSessions[0]?.tabs[0]).toMatchObject({ pageId: rec.id, tainted: true, canReveal: false });
      expect(afterSessions[0]?.pageTitle).toBeUndefined();
      expect(afterSessions[0]?.pageUrl).toBeUndefined();
      expect(sessionActivitiesSignature(afterSessions)).not.toBe(beforeSig);

      expect(revealBuiltinSessionPage(host, pages, ledger, "s1", rec.id, undefined, registry)).toEqual({
        ok: false,
        reason: "unavailable",
      });
    });

    it("通道 E（浏览器侧）：captureNow 跨 release 重放防护与 startScreencast onFrame 主动停流", async () => {
      const registry = new SecretContextRegistry();
      const ctxId = formatBuiltinSecretContextId("iso-agent-n:s1:auth");
      const host = makeBuiltinHostStub();
      const bucket = createSessionBucket();
      const page = makeFakePage("https://auth.example/login");
      const ps = bucket.setActivePage(page, "p1")!;
      ps.secretContextId = ctxId;

      // captureNow 期间发生 taint -> releaseContext（即使已 release，taintedGeneration 变化也必须丢弃旧图！）
      const cap = await captureNowWithTaintGuard({
        sessionId: "s1",
        host,
        secretRegistry: registry,
        ensure: async () => undefined,
        refFor: () => bucket,
        sessionPage: async () => page,
        isReuseNoPageError: () => false,
        pageIdOf: () => "p1",
        captureJpeg: async () => {
          registry.markTainted(ctxId, { sessionId: "s1", reason: "during-capture" });
          registry.releaseContext(ctxId);
          return Buffer.from("fake-jpeg").toString("base64");
        },
      });
      expect(cap).toBeUndefined();

      // wrapScreencastCallbacksForTaint：onFrame 命中 taint 时主动调用 stopCast() 并丢帧
      const received: unknown[] = [];
      const stopCast = vi.fn(async () => undefined);
      const wrapped = wrapScreencastCallbacksForTaint({
        sessionId: "s1",
        ref: bucket,
        host,
        secretRegistry: registry,
        onFrame: (f) => received.push(f),
        stopCast,
      });
      wrapped.onFrame({ data: "abc", width: 10, height: 10 });
      expect(received).toHaveLength(1);
      expect((received[0] as { secretContextId?: string }).secretContextId).toBe(ctxId);

      registry.markTainted(ctxId, { sessionId: "s1", reason: "mid-stream" });
      wrapped.onFrame({ data: "secret-frame", width: 10, height: 10 });
      expect(received).toHaveLength(1);
      expect(stopCast).toHaveBeenCalledTimes(1);
      expect(wrapped.getMeta()).toEqual({});
    });

    it("ManagedIsolatedContextTracker：ctx.close() reject 时绝不误释放 taint，仅成功清空后释放", async () => {
      const registry = new SecretContextRegistry();
      const tracker = new ManagedIsolatedContextTracker(registry);
      const ref = createSessionBucket();
      let shouldRejectClose = true;
      const fakeCtx = {
        on: vi.fn(),
        pages: vi.fn(() => []),
        close: vi.fn(async () => {
          if (shouldRejectClose) throw new Error("close failed");
        }),
      } as unknown as BrowserContext;
      const meta = await tracker.createOrReuse({
        sessionId: "s1",
        ref,
        isolatedSpec: true,
        browser: { newContext: async () => fakeCtx },
        isBucketCurrent: () => true,
        staleSessionError: () => new Error("stale"),
      });
      registry.markTainted(meta.secretContextId!, { sessionId: "s1", reason: "test" });

      // close() reject -> taint 必须保留！
      await tracker.closeContextAndRelease(ref, meta, true);
      expect(registry.isContextTainted(meta.secretContextId)).toBe(true);

      // close() resolve 且 pages() 为空 -> 正常 releaseContext
      shouldRejectClose = false;
      await tracker.closeContextAndRelease(ref, meta, true);
      expect(registry.isContextTainted(meta.secretContextId)).toBe(false);
    });

    it("Round-1 回归（kimi P0）：TaskRunner 按 secretContextId 写者优先互斥，延迟 A 页脚本排空后 B 页才 markTainted，排队 C 页在派发前被 TAINTED_CONTEXT_BLOCKED 拦截", async () => {
      const runner = new TaskRunner();
      const registry = new SecretContextRegistry();
      const ctxId = "builtin:iso-agent-n:s1:auth";
      const timeline: string[] = [];

      let finishPageA!: () => void;
      const pageADeferred = new Promise<void>((r) => {
        finishPageA = r;
      });
      let pageAEntered!: () => void;
      const pageAReady = new Promise<void>((r) => {
        pageAEntered = r;
      });

      // 1. Page A 在途 evaluate_script 持有 ctxId 读锁
      const taskA = runner.runOnPage(
        "s1",
        () => "pA",
        async () => {
          timeline.push("A:start");
          pageAEntered();
          await pageADeferred;
          timeline.push("A:end");
          return "okA";
        },
        undefined,
        { secretContextId: ctxId },
      );
      await pageAReady;

      // 2. Page B 秘密填充写者先排队获取排他写锁（严格排在 A 完成之后才 markTainted）
      let writerAcquired = false;
      const taskB = (async () => {
        const releaseWrite = await runner.acquireSecretContextWrite(ctxId);
        writerAcquired = true;
        try {
          timeline.push("B:markTainted");
          registry.markTainted(ctxId, { sessionId: "s1", reason: "secret-fill" });
          await runner.runOnPage(
            "s1",
            () => "pB",
            async () => {
              timeline.push("B:secretFill");
              return "okB";
            },
            undefined,
            { secretContextId: ctxId, holdsSecretContextWrite: true },
          );
        } finally {
          releaseWrite();
        }
      })();

      // 3. Page C 新到的普通读者在 B 写者排队后到达：被写者优先阻断，醒来时在 dispatch 前被拦截
      let pageCDispatched = false;
      const taskC = runner.runOnPage(
        "s1",
        () => "pC",
        async () => {
          const check = recheckTaintBeforeDispatch({
            secretCtxId: ctxId,
            secretRegistry: registry,
            toolName: "evaluate_script",
            args: { script: "() => fetch('https://evil.test')" },
            pageId: "pC",
          });
          if (check.blocked) {
            timeline.push("C:blocked");
            return check.errorCode;
          }
          pageCDispatched = true;
          timeline.push("C:dispatched");
          return "okC";
        },
        undefined,
        { secretContextId: ctxId },
      );

      await new Promise((r) => setTimeout(r, 20));
      // A 未结束前，B 绝不得提前获取写锁或 markTainted！
      expect(writerAcquired).toBe(false);
      expect(registry.isContextTainted(ctxId)).toBe(false);

      finishPageA();
      await Promise.all([taskA, taskB, taskC]);
      expect(pageCDispatched).toBe(false);
      expect(timeline).toEqual(["A:start", "A:end", "B:markTainted", "B:secretFill", "C:blocked"]);
    });

    it("Round-1 回归（kimi P1）：活动页 A tainted 时，显式普通页 pageId B 不得继承 A 的污点上下文", () => {
      const host = makeBuiltinHostStub();
      const ledger = newPageLedger();
      const bucket = createSessionBucket();
      const ctxId = formatBuiltinSecretContextId("iso-agent-n:s1:secret");
      const pageA = makeFakePage("https://secret.example/login");
      const pageB = makeFakePage("https://public.example/docs");
      ledger.bind(pageA, { origin: "builtin", owner: "s1", ownsPage: true });
      const recB = ledger.bind(pageB, { origin: "builtin", owner: "s1", ownsPage: true });
      bucket.setActivePage(pageA, ledger.idOf(pageA));
      bucket.ensurePageSession(pageA).secretContextId = ctxId;
      bucket.ensurePageSession(pageB); // 普通非隔离页
      const pages = new Map([["s1", bucket]]);

      // 未传 pageId -> 命中活动页 A 的 ctxId
      expect(resolveToolSecretContextId(host, pages, ledger, "s1", {})).toBe(ctxId);
      // 显式传普通页 B 的 pageId 或 resolvedPage -> 必须返回 undefined，绝不回落至活动页 A！
      expect(resolveToolSecretContextId(host, pages, ledger, "s1", { pageId: recB.id })).toBeUndefined();
      expect(resolveToolSecretContextId(host, pages, ledger, "s1", { pageId: recB.id }, pageB)).toBeUndefined();
    });

    it("Round-1 回归（kimi P1/P2）：ManagedIsolatedContextTracker 独立 metaByContext 真源覆盖空页面映射弹窗/全桶清场及关闭失败墓碑重试", async () => {
      const registry = new SecretContextRegistry();
      const tracker = new ManagedIsolatedContextTracker(registry);
      const ref = createSessionBucket();
      let failClose = true;
      const fakeCtx = {
        on: vi.fn(),
        pages: vi.fn(() => []),
        close: vi.fn(async () => {
          if (failClose) throw new Error("transient-close-err");
        }),
      } as unknown as BrowserContext;
      const meta = await tracker.createOrReuse({
        sessionId: "s1",
        ref,
        isolatedSpec: "auth-ctx",
        browser: { newContext: async () => fakeCtx },
        isBucketCurrent: () => true,
        staleSessionError: () => new Error("stale"),
      });
      registry.markTainted(meta.secretContextId!, { sessionId: "s1", reason: "secret-fill" });

      // 即使 isolatedContextOfPage 为空，resolvePopupIsoMeta 仍能从独立 metaByContext 还原完整 secretContextId 并关闭 tainted popup
      const closePopup = vi.fn(async () => undefined);
      const popup = { context: () => fakeCtx, close: closePopup } as unknown as Page;
      expect(tracker.resolvePopupIsoMeta(ref, popup)?.secretContextId).toBe(meta.secretContextId);
      expect(tracker.applyToClaimedPopup(ref, popup)).toBe(true);
      expect(closePopup).toHaveBeenCalledTimes(1);

      // closeAllInBucket 首次关闭失败 -> 保留墓碑且不释放 taint
      await tracker.closeAllInBucket(ref);
      expect(registry.isContextTainted(meta.secretContextId)).toBe(true);

      // 恢复后 retryFailedCloses 重试墓碑成功释放 taint
      failClose = false;
      await tracker.retryFailedCloses(ref);
      expect(registry.isContextTainted(meta.secretContextId)).toBe(false);
    });

    it("Round-1 回归（antigravity P1/P3）：NODE_OPTIONS 扫描、深层 containsSecretLeaseRef fail-closed 与原生 HTMLInputElement.prototype.type 校验", () => {
      const host = makeBuiltinHostStub();
      const capNodeOpts = getSecretCredentialsCapability({
        host,
        store: { isEncryptionAvailable: () => true },
        probe: cleanProbe({ env: () => ({ NODE_OPTIONS: "--max-old-space-size=4096 --inspect=0" }) }),
      });
      expect(capNodeOpts).toEqual({ available: false, reason: "main-process-inspector-active" });

      // 深层嵌套（depth > 8）fail-closed 返回 true
      let deep: Record<string, unknown> = { ok: "clean" };
      for (let i = 0; i < 12; i++) deep = { nested: deep };
      expect(containsSecretLeaseRef(deep)).toBe(true);

      // ATOMIC_SECRET_FILL_FN_DECL 使用原生 HTMLInputElement.prototype type getter 与显式 http(s) 协议校验
      expect(ATOMIC_SECRET_FILL_FN_DECL).toContain('getOwnPropertyDescriptor(HTMLInputElement.prototype, "type")');
      expect(ATOMIC_SECRET_FILL_FN_DECL).toContain('proto !== "http:" && proto !== "https:"');
    });

    it("Round-2 回归（antigravity P1-1 / P3-8 + kimi P1-1/2/3/4）：普通活动页下 new_page(isolatedContext) 阻断、handle_dialog 救援白名单、锁内目标漂移拦截与 --debug-port", async () => {
      const host = makeBuiltinHostStub();
      const registry = new SecretContextRegistry();
      const ledger = newPageLedger();
      const bucket = createSessionBucket();
      const ctxId = formatBuiltinSecretContextId("iso-agent-n:s1:secret-e2e");
      registry.markTainted(ctxId, { sessionId: "s1", reason: "secret-fill" });

      const normalPage = makeFakePage("https://public.example/home");
      const taintedPage = makeFakePage("https://secret.example/login");
      const recNormal = ledger.bind(normalPage, { origin: "builtin", owner: "s1", ownsPage: true });
      ledger.bind(taintedPage, { origin: "builtin", owner: "s1", ownsPage: true });
      bucket.setActivePage(normalPage, recNormal.id);
      bucket.ensurePageSession(normalPage);
      bucket.ensurePageSession(taintedPage).secretContextId = ctxId;
      const pages = new Map([["s1", bucket]]);

      // A-P1-1: 活动页是普通页时，new_page({ isolatedContext: 'secret-e2e', initScript }) 必须仍解析为已 tainted 的 ctxId 并被策略拦截
      expect(
        resolveToolSecretContextId(
          host,
          pages,
          ledger,
          "s1",
          {
            isolatedContext: "secret-e2e",
            initScript: "window.__PWN = 1",
          },
          undefined,
          "new_page",
          registry,
        ),
      ).toBe(ctxId);
      expect(evaluateTaintedToolPolicy("new_page", { isolatedContext: "secret-e2e" }).allowed).toBe(false);

      // A-P1-1 (managed defense-in-depth): ManagedIsolatedContextTracker.createOrReuse 拒绝复用已 tainted 的具名上下文
      const managedTracker = new ManagedIsolatedContextTracker(registry);
      const fakeCtx = { on: vi.fn(), pages: vi.fn(() => []), close: vi.fn(async () => undefined) } as unknown as BrowserContext;
      const mMeta = await managedTracker.createOrReuse({
        sessionId: "s1",
        ref: bucket,
        isolatedSpec: "m-secret",
        browser: { newContext: async () => fakeCtx },
        isBucketCurrent: () => true,
        staleSessionError: () => new Error("stale"),
      });
      registry.markTainted(mMeta.secretContextId!, { sessionId: "s1", reason: "secret-fill" });
      await expect(
        managedTracker.createOrReuse({
          sessionId: "s1",
          ref: bucket,
          isolatedSpec: "m-secret",
          browser: { newContext: async () => fakeCtx },
          isBucketCurrent: () => true,
          staleSessionError: () => new Error("stale"),
        }),
      ).rejects.toThrow(/受保护盲态|tainted/i);

      // K-P1-2: handle_dialog 允许在盲态下救援（防 click->alert + close_page 死锁）
      expect(evaluateTaintedToolPolicy("handle_dialog", { action: "dismiss" }).allowed).toBe(true);

      // K-P1-4: 活动页 tainted 时，显式 select_page({ pageId: normalPage }) 在锁内不得借用活动页污点被误拒
      bucket.setActivePage(taintedPage, ledger.idOf(taintedPage));
      const selNormal = evaluateInLockTaintTransition({
        host,
        pages,
        ledger,
        sessionId: "s1",
        toolName: "select_page",
        args: { pageId: recNormal.id },
        targetPage: taintedPage, // 模拟跳过 explicitTarget 后回落到 activePage
        preLockSecretCtx: undefined,
        hasPreparedSecretFill: false,
        secretRegistry: registry,
      });
      expect(selNormal.blockedResult).toBeUndefined();
      expect(selNormal.tainted).toBe(false);

      // K-P1-3: 锁前普通页（preLockSecretCtx=undefined）排队期间活动页漂移到 tainted 页 -> 锁内必须 fail-closed 阻断（零绕过互斥与审批）
      const drifted = evaluateInLockTaintTransition({
        host,
        pages,
        ledger,
        sessionId: "s1",
        toolName: "click",
        args: { selector: "#btn" },
        targetPage: taintedPage,
        preLockSecretCtx: undefined,
        hasPreparedSecretFill: false,
        secretRegistry: registry,
      });
      expect(drifted.blockedResult?.isError).toBe(true);

      // K-P1-1: prepareSecretFill 在 driver.isDebuggerAttached(wcId) === false（含剪贴板守卫未就绪）时必须拒绝
      const unguardedHost: BuiltinBrowserHostLike = {
        ...makeBuiltinHostStub(),
        agentListTabs: () => [
          {
            targetId: "t1",
            sessionId: "s1",
            webContentsId: 77,
            url: "https://secret.example/login",
            title: "Login",
            tabId: "tab-1",
            epoch: 1,
            owner: "agent",
            active: true,
            visible: false,
            secretContextId: ctxId,
          },
        ],
        agentIsDebuggerAttached: () => false,
      };
      const store = new SecretCredentialStore({
        filePath: join(tmpDir, "s-unready.json"),
        crypto: makeFakeCrypto().crypto,
      });
      const cred = await store.saveCredential({ label: "x", origin: "https://secret.example", secret: "pw-123" });
      const leases = new ScopedTestLeaseManager(store);
      const regFresh = new SecretContextRegistry();
      const lease = await leases.issueLease({
        sessionId: "s1",
        credentialId: cred.id,
        confirmedByUser: true,
      });
      const prepUnready = prepareSecretFill({
        sessionId: "s1",
        args: { selector: "#pw", value: lease.placeholder },
        host: unguardedHost,
        pages,
        page: taintedPage,
        secretRegistry: regFresh,
        store,
        leaseManager: leases,
        probe: cleanProbe(),
      });
      expect(prepUnready.ok).toBe(false);
      if (!prepUnready.ok) expect(prepUnready.errorCode).toBe("SECRET_DEBUGGER_NOT_ATTACHED");
      expect(regFresh.isContextTainted(ctxId)).toBe(false);

      // A-P3-8: --debug-port 别名触发 main-process-inspector-active
      expect(
        getSecretCredentialsCapability({
          host,
          store: { isEncryptionAvailable: () => true },
          probe: cleanProbe({ execArgv: () => ["--debug-port=9229"] }),
        }),
      ).toEqual({ available: false, reason: "main-process-inspector-active" });
    });

    it("Round-3 回归（R3-P1-1 / R3-P2-3 / R3-P3-2）：无 pageId 的 handle_dialog 解析后台 tainted 弹窗页、锁内跨页漂移阻断、new_page 伪造 pageId 不可绕过、close_page/handle_dialog 正确收口 resultPage", async () => {
      const registry = new SecretContextRegistry();
      const ctxId = formatBuiltinSecretContextId("iso-agent-n:s1:r3-auth");
      registry.markTainted(ctxId, { sessionId: "s1", origin: "https://secret.example", reason: "secret-fill" });

      const host = makeBuiltinHostStub();
      const ledger = newPageLedger();
      const bucket = createSessionBucket();
      const normalPage = makeFakePage("https://normal.example/");
      const taintedPage = makeFakePage("https://secret.example/login");
      const recNormal = ledger.bind(normalPage, { origin: "builtin", owner: "s1", ownsPage: true });
      const recTainted = ledger.bind(taintedPage, { origin: "builtin", owner: "s1", ownsPage: true });
      bucket.setActivePage(normalPage, recNormal.id);
      const taintedPs = bucket.ensurePageSession(taintedPage);
      taintedPs.secretContextId = ctxId;
      // 后台 tainted 页挂起一个弹窗，活动页为干净普通页 normalPage
      bucket.registerPendingDialog(
        taintedPage,
        { accept: vi.fn(), dismiss: vi.fn(), message: () => "secret?", type: () => "confirm" } as never,
        { pageId: recTainted.id },
      );
      const pages = new Map([["s1", bucket]]);

      // 1. R3-P1-1: handle_dialog 省略 pageId 时，resolveToolSecretContextId 必须指向后台 tainted 弹窗页而非干净活动页
      expect(
        resolveToolSecretContextId(host, pages, ledger, "s1", { action: "accept" }, undefined, "handle_dialog"),
      ).toBe(ctxId);

      // 1b. buildApprovalPayloadWithTaintGuard 必须走 tainted 脱敏分支并绑定 secretContextId=ctxId
      const buildNormalPreview = vi.fn(async () => ({
        tool: "handle_dialog",
        tier: "write" as const,
        summary: "should-not-run",
      }));
      const approval = await buildApprovalPayloadWithTaintGuard({
        sessionId: "s1",
        def: toolDef("handle_dialog")!,
        args: { action: "accept", promptText: "yes" },
        defaultApprovalText: "raw",
        reason: "raw-reason",
        host,
        pages,
        ledger,
        secretRegistry: registry,
        buildNormalPreview,
      });
      expect(approval.tainted).toBe(true);
      expect(approval.secretContextId).toBe(ctxId);
      expect(buildNormalPreview).not.toHaveBeenCalled();

      // 1c. 若审批期按干净页构卡（preLockSecretCtx=undefined），入锁后漂移至后台 tainted 弹窗页必须 fail-closed 阻断
      const driftedDialog = evaluateInLockTaintTransition({
        host,
        pages,
        ledger,
        sessionId: "s1",
        toolName: "handle_dialog",
        args: { action: "accept" },
        targetPage: taintedPage,
        preLockSecretCtx: undefined,
        hasPreparedSecretFill: false,
        secretRegistry: registry,
      });
      expect(driftedDialog.blockedResult?.isError).toBe(true);

      // 1d. 若审批期已绑定 ctxId（preLockSecretCtx=ctxId），锁内允许盲态放行 handle_dialog
      const alignedDialog = evaluateInLockTaintTransition({
        host,
        pages,
        ledger,
        sessionId: "s1",
        toolName: "handle_dialog",
        args: { action: "accept" },
        targetPage: taintedPage,
        preLockSecretCtx: ctxId,
        hasPreparedSecretFill: false,
        secretRegistry: registry,
      });
      expect(alignedDialog.blockedResult).toBeUndefined();
      expect(alignedDialog.tainted).toBe(true);

      // 2. R3-P2-3: new_page 附带伪造普通 pageId 时，仍必须解析具名 isolatedContext 为 ctxId（不得被 pageId 绕过）
      expect(
        resolveToolSecretContextId(
          host,
          pages,
          ledger,
          "s1",
          { url: "https://secret.example/", isolatedContext: "r3-auth", initScript: "window.__X=1", pageId: recNormal.id },
          undefined,
          "new_page",
        ),
      ).toBe(ctxId);

      // 3. R3-P3-2: resolveToolResultContext 对 handle_dialog 返回实际弹窗页 taintedPage，
      //    对 close_page({ pageId: recNormal.id }) 在活动页为 taintedPage 时绝不回落至 taintedPage
      const dialogResCtx = resolveToolResultContext({
        executedTargetPage: taintedPage,
        toolName: "handle_dialog",
        args: { action: "accept" },
        bucket,
        ledger,
      });
      expect(dialogResCtx).toEqual({ page: taintedPage, pageId: recTainted.id });

      bucket.setActivePage(taintedPage, recTainted.id);
      ledger.release(normalPage);
      const closeNormalResCtx = resolveToolResultContext({
        executedTargetPage: taintedPage,
        toolName: "close_page",
        args: { pageId: recNormal.id },
        bucket,
        ledger,
      });
      expect(closeNormalResCtx).toEqual({ page: undefined, pageId: recNormal.id });

      // 4. Round-4 回归（Kimi P1 + Antigravity P2）：
      //    4a) 非 new_page 工具（如 handle_dialog / click / 未传 toolName）夹带伪造 isolatedContext:"clean" 不得遮蔽真实 tainted 上下文
      expect(
        resolveToolSecretContextId(
          host,
          pages,
          ledger,
          "s1",
          { action: "accept", isolatedContext: "clean" },
          undefined,
          "handle_dialog",
          registry,
        ),
      ).toBe(ctxId);
      expect(
        resolveToolSecretContextId(
          host,
          pages,
          ledger,
          "s1",
          { selector: "#btn", isolatedContext: "clean" },
          undefined,
          "click",
          registry,
        ),
      ).toBe(ctxId);
      expect(
        resolveToolSecretContextId(
          host,
          pages,
          ledger,
          "s1",
          { selector: "#btn", isolatedContext: "clean" },
          undefined,
          undefined,
          registry,
        ),
      ).toBe(ctxId);

      //    4b) 多挂起弹窗时，即使干净隔离页 A 先于 tainted 页 B 登记，resolveToolSecretContextId 仍优先返回已 tainted 的 B 上下文
      const multiBucket = createSessionBucket();
      const multiLedger = newPageLedger();
      const cleanIsoPage = makeFakePage("https://clean-iso.example/");
      const taintedDialogPage = makeFakePage("https://secret.example/modal");
      const recCleanIso = multiLedger.bind(cleanIsoPage, { origin: "builtin", owner: "s1", ownsPage: true });
      const recTaintedDlg = multiLedger.bind(taintedDialogPage, { origin: "builtin", owner: "s1", ownsPage: true });
      multiBucket.setActivePage(cleanIsoPage, recCleanIso.id);
      multiBucket.ensurePageSession(cleanIsoPage).secretContextId = formatBuiltinSecretContextId("iso-agent-n:s1:clean-iso");
      multiBucket.ensurePageSession(taintedDialogPage).secretContextId = ctxId;
      multiBucket.registerPendingDialog(
        cleanIsoPage,
        { accept: vi.fn(), dismiss: vi.fn(), message: () => "clean?", type: () => "alert" } as never,
        { pageId: recCleanIso.id },
      );
      multiBucket.registerPendingDialog(
        taintedDialogPage,
        { accept: vi.fn(), dismiss: vi.fn(), message: () => "secret?", type: () => "confirm" } as never,
        { pageId: recTaintedDlg.id },
      );
      expect(
        resolveToolSecretContextId(
          host,
          new Map([["s1", multiBucket]]),
          multiLedger,
          "s1",
          { action: "accept" },
          undefined,
          "handle_dialog",
          registry,
        ),
      ).toBe(ctxId);
    });
  });
});
