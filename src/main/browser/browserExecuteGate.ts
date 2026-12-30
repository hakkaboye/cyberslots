/**
 * browserExecuteGate —— 兼容薄门面（实际执行管线已收口至 `toolPipeline.ts`，契约 202 / 879）。
 * 保持历史导出类型与 `executeBrowserToolImpl` 签名零破坏，严禁保留第二套执行实现。
 */

import {
  ToolPipeline,
  type ApprovalDenialDetails,
  type ApprovalDenialReason,
  type BrowserApprovalResult,
  type BrowserExecuteHost,
  type SessionInfoResolver,
  type ToolPipelineOptions,
} from "./toolPipeline";
import type { PageToolResult } from "./toolResult";

export type {
  ApprovalDenialDetails,
  ApprovalDenialReason,
  BrowserApprovalResult,
  BrowserExecuteHost,
  SessionInfoResolver,
  ToolPipelineOptions,
};

/** 兼容入口：转发至唯一真源 `ToolPipeline`。 */
export function executeBrowserToolImpl(
  h: BrowserExecuteHost,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
  externalSignal?: AbortSignal,
  opts?: ToolPipelineOptions,
): Promise<PageToolResult> {
  return new ToolPipeline(
    h,
    {
      dispatch: (call) =>
        h.run(
          call.sessionId,
          call.def,
          call.args,
          call.uploadRealPath,
          call.sensitiveApproved,
          call.sessionEpoch,
          call.signal,
          call.execution,
          call.expectedPage,
          call.saveTarget,
        ),
    },
    opts,
  ).execute(sessionId, name, args, externalSignal);
}
