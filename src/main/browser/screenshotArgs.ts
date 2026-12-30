/**
 * screenshotArgs —— `take_screenshot` 参数校验、格式推断与摘要纯叶子（L0：零 electron / playwright / fs）。
 */

import { pathBaseName } from "@shared/remote";

import { L } from "../i18n";

export type ScreenshotFormat = "png" | "jpeg" | "webp";

export function inferFormatFromFilePath(filePath: string | undefined): ScreenshotFormat | undefined {
  if (!filePath) return undefined;
  const lower = filePath.trim().toLowerCase();
  if (lower.endsWith(".png")) return "png";
  if (lower.endsWith(".webp")) return "webp";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "jpeg";
  return undefined;
}

export function resolveScreenshotFormat(args: Record<string, unknown>): ScreenshotFormat {
  if (args.format === "png" || args.format === "jpeg" || args.format === "webp") {
    return args.format;
  }
  const fromPath =
    typeof args.filePath === "string" ? inferFormatFromFilePath(args.filePath) : undefined;
  return fromPath ?? "jpeg";
}

export function validateClipArg(clip: unknown): string | undefined {
  if (typeof clip !== "object" || clip === null || Array.isArray(clip)) {
    return L("INVALID_CLIP: clip 需为纯对象", "INVALID_CLIP: clip must be a plain object");
  }
  const c = clip as Record<string, unknown>;
  if (
    typeof c.x !== "number" ||
    !Number.isFinite(c.x) ||
    typeof c.y !== "number" ||
    !Number.isFinite(c.y) ||
    typeof c.width !== "number" ||
    !Number.isFinite(c.width) ||
    c.width <= 0 ||
    typeof c.height !== "number" ||
    !Number.isFinite(c.height) ||
    c.height <= 0 ||
    (c.scale !== undefined &&
      (typeof c.scale !== "number" || !Number.isFinite(c.scale) || c.scale <= 0))
  ) {
    return L(
      "INVALID_CLIP: clip.x/y/width/height/scale 需为合法数字且宽高与缩放大于 0",
      "INVALID_CLIP: clip.x/y/width/height/scale must be finite numbers with width, height, and scale > 0",
    );
  }
  return undefined;
}

export function validateTakeScreenshotArgs(args: Record<string, unknown>): string | undefined {
  if (
    args.format !== undefined &&
    args.format !== "png" &&
    args.format !== "jpeg" &&
    args.format !== "webp"
  ) {
    return L("format 需为 png/jpeg/webp", "format must be png, jpeg, or webp");
  }
  const resolvedFormat = resolveScreenshotFormat(args);
  if (args.quality !== undefined) {
    if (
      typeof args.quality !== "number" ||
      !Number.isFinite(args.quality) ||
      args.quality < 0 ||
      args.quality > 100
    ) {
      return L("quality 需为 0-100 之间的数字", "quality must be a number between 0 and 100");
    }
    if (resolvedFormat === "png") {
      return L("png 格式不支持 quality 参数", "png format does not support quality");
    }
  }
  if (args.fullPage !== undefined && typeof args.fullPage !== "boolean") {
    return L("fullPage 需为布尔值", "fullPage must be a boolean");
  }
  if (args.uid !== undefined && (typeof args.uid !== "number" || !Number.isInteger(args.uid) || args.uid < 1)) {
    return L("uid 需为正整数", "uid must be a positive integer");
  }
  if (args.selector !== undefined && (typeof args.selector !== "string" || !args.selector.trim())) {
    return L("selector 需为非空字符串", "selector must be a non-empty string");
  }
  if (args.filePath !== undefined) {
    if (typeof args.filePath !== "string" || !args.filePath.trim() || args.filePath.includes("\0")) {
      return L("filePath 需为非空合法路径字符串", "filePath must be a valid non-empty string");
    }
  }
  if (args.uid !== undefined && args.selector !== undefined) {
    return L("uid 与 selector 不能同时使用", "uid and selector cannot be used together");
  }
  if (args.uid !== undefined && args.fullPage === true) {
    return L("uid 与 fullPage 不能同时使用", "uid and fullPage cannot be used together");
  }
  if (args.selector !== undefined && args.fullPage === true) {
    return L("selector 与 fullPage 不能同时使用", "selector and fullPage cannot be used together");
  }
  if (args.uid !== undefined && args.clip !== undefined) {
    return L("uid 与 clip 不能同时使用", "uid and clip cannot be used together");
  }
  if (args.selector !== undefined && args.clip !== undefined) {
    return L("selector 与 clip 不能同时使用", "selector and clip cannot be used together");
  }
  if (args.fullPage === true && args.clip !== undefined) {
    return L("fullPage 与 clip 不能同时使用", "fullPage and clip cannot be used together");
  }
  if (args.clip !== undefined) {
    const err = validateClipArg(args.clip);
    if (err) return err;
  }
  if (args.captureBeyondViewport !== undefined && typeof args.captureBeyondViewport !== "boolean") {
    return L("captureBeyondViewport 需为布尔值", "captureBeyondViewport must be a boolean");
  }
  if (args.fromSurface !== undefined && typeof args.fromSurface !== "boolean") {
    return L("fromSurface 需为布尔值", "fromSurface must be a boolean");
  }
  if (args.scale !== undefined) {
    if (typeof args.scale !== "number" || !Number.isFinite(args.scale) || args.scale <= 0 || args.scale > 1) {
      return L("scale 需为 (0, 1] 之间的数字", "scale must be a number in (0, 1]");
    }
  }
  if (args.scaleMode !== undefined && args.scaleMode !== "css" && args.scaleMode !== "device") {
    return L("scaleMode 需为 css 或 device", "scaleMode must be 'css' or 'device'");
  }
  const hasExplicitClipScale =
    args.clip !== undefined &&
    typeof args.clip === "object" &&
    args.clip !== null &&
    !Array.isArray(args.clip) &&
    (args.clip as Record<string, unknown>).scale !== undefined;
  if (args.scaleMode === "device" && (args.scale !== undefined || hasExplicitClipScale)) {
    return L(
      "SCALE_MODE_CONFLICT: scaleMode='device' 不能与显式 scale 或 clip.scale 同时提供",
      "SCALE_MODE_CONFLICT: scaleMode='device' cannot be combined with explicit scale or clip.scale",
    );
  }
  if (args.dismissOverlays !== undefined && typeof args.dismissOverlays !== "boolean") {
    return L("dismissOverlays 需为布尔值", "dismissOverlays must be a boolean");
  }
  if (args.waitForAnimations !== undefined && typeof args.waitForAnimations !== "boolean") {
    return L("waitForAnimations 需为布尔值", "waitForAnimations must be a boolean");
  }
  if (args.stabilize !== undefined && typeof args.stabilize !== "boolean") {
    return L("stabilize 需为布尔值", "stabilize must be a boolean");
  }
  if (args.samplePoints !== undefined) {
    if (!Array.isArray(args.samplePoints) || args.samplePoints.length === 0 || args.samplePoints.length > 20) {
      return L("samplePoints 需为 1-20 个 { x, y } 坐标数组", "samplePoints must be an array of 1-20 { x, y } points");
    }
    for (const pt of args.samplePoints) {
      if (
        !pt ||
        typeof pt !== "object" ||
        Array.isArray(pt) ||
        typeof (pt as { x?: unknown }).x !== "number" ||
        !Number.isFinite((pt as { x: number }).x) ||
        (pt as { x: number }).x < 0 ||
        typeof (pt as { y?: unknown }).y !== "number" ||
        !Number.isFinite((pt as { y: number }).y) ||
        (pt as { y: number }).y < 0
      ) {
        return L("samplePoints 每个元素需为非负有限数字 { x, y }", "Each samplePoints entry must have non-negative finite { x, y } numbers");
      }
    }
  }
  return undefined;
}

export function summarizeTakeScreenshotArgs(args: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof args.uid === "number") parts.push(`uid=${args.uid}`);
  if (typeof args.selector === "string" && args.selector.trim()) parts.push(`selector=${args.selector.trim()}`);
  if (args.fullPage === true) parts.push("fullPage");
  if (typeof args.format === "string") parts.push(args.format);
  if (typeof args.scale === "number") parts.push(`scale=${args.scale}`);
  if (args.scaleMode === "device" || args.scaleMode === "css") parts.push(`scaleMode=${args.scaleMode}`);
  if (args.dismissOverlays === true) parts.push("dismissOverlays");
  if (Array.isArray(args.samplePoints) && args.samplePoints.length > 0) {
    parts.push(`sample=${args.samplePoints.length}`);
  }
  if (typeof args.filePath === "string" && args.filePath.trim()) {
    parts.push(`file=${pathBaseName(args.filePath.trim())}`);
  }
  return parts.join(" ");
}
