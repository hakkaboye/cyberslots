/**
 * get_capabilities —— 在执行前暴露当前宿主、配额与审批策略，避免到调用时才发现硬阻断。
 */
import type { PermissionMode } from "@shared/types";
import {
  getSecretCredentialsCapability,
  type SecretCredentialsCapability,
} from "./browserSecretTaintGuard";
import type { BrowserHostLike } from "./hostTypes";
import { resolvePageDriver } from "./pageDriver";
import { textResult, type PageToolResult } from "./toolResult";
export { GET_CAPABILITIES_TOOL_DEF } from "./toolDefs";

export interface CapabilitiesToolInput {
  sessionId: string;
  host: BrowserHostLike;
  browserUse: {
    agentTabs?: boolean;
    devtoolsReadPolicy?: "off" | "ask" | "session";
    devtoolsWhitelist?: string[];
    navWhitelist?: string[];
  };
  permissionMode?: PermissionMode;
  planMode?: boolean;
  appTakeover?: boolean;
  approvalChannelAvailable: boolean;
  secretCredentials?: SecretCredentialsCapability;
}

export function runGetCapabilitiesTool(input: CapabilitiesToolInput): PageToolResult {
  const { host, browserUse } = input;
  const driver = resolvePageDriver(host);
  const builtin = driver.isBuiltin;
  const devtoolsEnabled = browserUse.devtoolsReadPolicy !== "off";
  const downloadsAvailable = driver.hasDownloadsCapability();
  const downloadReadAvailable = driver.hasDownloadReadCapability() && devtoolsEnabled;
  const secretCredentials =
    input.secretCredentials ?? getSecretCredentialsCapability({ host });
  return textResult(JSON.stringify({
    ok: true,
    hostMode: driver.mode,
    multiTab: builtin ? browserUse.agentTabs === true : input.appTakeover !== true,
    permissionMode: input.permissionMode ?? "default",
    planMode: input.planMode === true,
    approvalChannelAvailable: input.approvalChannelAvailable,
    devtoolsReadPolicy: browserUse.devtoolsReadPolicy ?? "ask",
    devtoolsWhitelist: browserUse.devtoolsWhitelist ?? [],
    navWhitelist: browserUse.navWhitelist ?? [],
    tabQuota: driver.tabQuota(input.sessionId) ?? null,
    secretCredentials,
    capabilities: {
      networkMetadata: devtoolsEnabled,
      networkResponseShape: devtoolsEnabled,
      networkResponseBody: devtoolsEnabled,
      downloads: downloadsAvailable,
      downloadRead: downloadReadAvailable,
      historyInitScript: true,
      pageIdDirectTarget: true,
      sessionCertificateTrust: driver.supportsSessionCertTrust,
    },
    actions: [
      {
        action: "readResponseBody",
        available: devtoolsEnabled,
        policy: "approval, session grant, or devtoolsWhitelist",
        unattendedResult: "POLICY_DENIED",
        fallback: "get_network({ includeBody: false, includeShape: true })",
      },
      {
        action: "fillSensitiveField",
        available: true,
        policy: "per-call approval, including auto/yolo",
        unattendedResult: "POLICY_DENIED",
      },
      {
        action: "downloadVerify",
        available: downloadsAvailable,
        policy: "read-only, current agent tabs only; no absolute path",
        unattendedResult: downloadsAvailable ? "allowed" : "CAPABILITY_UNSUPPORTED",
      },
      {
        action: "downloadRead",
        available: downloadReadAvailable,
        policy: "per-call approval; no session grant; no absolute path",
        unattendedResult: downloadReadAvailable ? "POLICY_DENIED" : "CAPABILITY_UNSUPPORTED",
      },
      {
        action: "trustCertificate",
        available: builtin,
        policy: "per-call approval; current agent tab + exact https origin + exact fingerprint; never global/persistent",
        unattendedResult: builtin ? "POLICY_DENIED" : "CAPABILITY_UNSUPPORTED",
      },
    ],
  }));
}
