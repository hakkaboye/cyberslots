/**
 * toolArgSpecs/index —— 全部浏览器 MCP 工具纯校验与审计摘要聚合入口（L0：零 L3 / electron / playwright）。
 */

export * from "./coreArgs";
export * from "./inputArgs";
export * from "./inspectArgs";
export * from "./mediaPerfArgs";
export * from "./verifyArgs";
export * from "./visualArgs";
export {
  summarizeEmulateArgs,
  validateEmulateArgs,
} from "../emulateArgs";
export {
  summarizeTakeScreenshotArgs,
  validateTakeScreenshotArgs,
} from "../screenshotArgs";
