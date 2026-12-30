/**
 * 审批未通过出口文案（S3-WA，spec §5.4「断连结算文案」）。
 *
 * broker 只负责 resolve(false)（`rejectSession` 是既有 API，C-1 不改）；断连与
 * 用户拒绝的区分留在出口侧按「当前连接是否仍活着」判定：断连给可重试文案且
 * **不含**「用户拒绝」，避免把连接故障误报成用户决定。
 */

import { L } from "../i18n";
import { effectiveTier, toolDefFromSpec } from "./toolSpec";

export function approvalDisconnectedText(): string {
  return L(
    "浏览器连接已断开，审批未作答（可重试）",
    "Browser disconnected before approval was answered (retryable)",
  );
}

export function approvalDeniedText(): string {
  return L("用户拒绝或审批超时", "User denied or approval timed out");
}

export function inspectOriginChangedText(): string {
  return L(
    "审批后页面或源站已变化，未读取数据；请重新核对后再试",
    "Page or origin changed after approval; data was not read. Please re-verify and try again",
  );
}

/** 审批后页面或落盘目标身份失配的统一文案（L0 单一真源，供 ToolPipeline 与 browserToolRunner 共用）。 */
export function approvalPageChangedText(
  tool: string,
  args?: Record<string, unknown>,
): string {
  if (tool === "mock_route") {
    return L(
      "审批后页面已变化，未注册 Mock 规则；请重新核对后再试",
      "Page changed after approval; mock route was not registered. Please re-verify and retry",
    );
  }
  const def = toolDefFromSpec(tool);
  if (def && effectiveTier(def, args) === "inspect") {
    return inspectOriginChangedText();
  }
  return L(
    "敏感审批后页面已变化，未执行写入；请重新核对后再试",
    "Page changed after sensitive approval; write was not executed. Please re-verify and retry",
  );
}

export interface ApprovalDenial {
  error: string;
  /** 工具回执正文（断连时附固定原因，便于 agent 判断可重试）。 */
  text: string;
}

export function approvalDenial(
  summary: string,
  connected: boolean,
  hint?: string,
): ApprovalDenial {
  if (connected) {
    return {
      error: approvalDeniedText(),
      text: L(
        hint ? `动作被拒绝：${summary}（${hint}）` : `动作被拒绝：${summary}`,
        hint ? `Action denied: ${summary} (${hint})` : `Action denied: ${summary}`,
      ),
    };
  }
  const disconnected = approvalDisconnectedText();
  return {
    error: disconnected,
    text: L(
      `动作被拒绝：${summary}（${disconnected}）`,
      `Action denied: ${summary} (${disconnected})`,
    ),
  };
}
