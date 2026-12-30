/**
 * policyCoreSchemas —— 兼容导出层（实际静态声明已下沉至 toolDefs/，摘要已下沉至 toolArgSpecs/coreArgs.ts）。
 */

export {
  CORE_INLINE_TOOL_DEFS,
  DIALOG_ACTION_PROPS,
  INCLUDE_PREVIOUS_DOCUMENT_PROP,
  INCLUDE_SNAPSHOT_PROP,
  PAGE_ID_GUARD_PROP,
  UID_PROP,
  type BrowserToolDef,
} from "./toolDefs";
export { formatTarget, summarizeCoreToolArgs } from "./toolArgSpecs/coreArgs";
