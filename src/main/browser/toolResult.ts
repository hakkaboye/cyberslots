/**
 * 工具结果叶子（toolResult）—— 浏览器工具统一回执形状的**唯一真源**（L0 纯叶子，契约 448）。
 *
 * 抽出的动机（契约 202）：`PageToolResult` / `textResult` 此前定义在 pageTools.ts（28KB
 * 编排模块）里，而数据类叶子（consoleTool / networkTool / storageTool / mockTools）
 * 只是为了拿这一个形状与一个工厂函数就得反向 import 编排模块。BrowserService 里还并存
 * 一份同形的本地 `ToolResult` 定义。本模块把它们收成一处：
 *
 * - 零运行时平台/FS 依赖（不 import electron / playwright / node:fs / ArtifactBroker / policy / logger）；
 * - 严禁 re-export L1 模块（物理断 D7 环，由 scripts/browser-arch-guard.mjs 静态守卫）；
 * - 只导出 MCP content 形状与基础工厂，任何工具叶子都可以安全依赖。
 *
 * 依赖方向：ArtifactBroker / pageTools / BrowserService / 各工具叶子 → toolResult（禁止反向）。
 */

import { L } from "../i18n";

/** MCP 工具调用结果（MCP content 数组形状，脚本侧原样透传）。 */
export interface PageToolResult {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
}

export function textResult(text: string, isError = false): PageToolResult {
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

/** 会话已回收或回合已结束时的统一提示文案（唯一真源）。 */
export function staleSessionText(): string {
  return L(
    "会话已回收或回合已结束，动作未执行",
    "Session recycled or turn ended; action not executed",
  );
}

/** 会话已回收或回合已结束时的统一工具错误回执。 */
export function staleSessionResult(): PageToolResult {
  return textResult(staleSessionText(), true);
}

/** 动作等待被中断时的统一 AbortError 工厂。 */
export function actionAbortedError(): Error {
  const err = new Error(
    L(
      "动作已被中断（回合结束/会话回收/连接断开）",
      "Action was aborted (turn ended, session recycled, or connection closed)",
    ),
  );
  err.name = "AbortError";
  return err;
}
