/**
 * toolArgSpecs/visualArgs —— visual_compare 参数校验与摘要纯叶子（L0）。
 */

import { pathBaseName } from "@shared/remote";
import { VISUAL_COMPARE_MAX_PIXELS } from "@shared/visualDiffCore";

import { L } from "../../i18n";
import { validateClipArg, validateTakeScreenshotArgs } from "../screenshotArgs";

const MAX_MASK_ITEMS = 20;

const VISUAL_COMPARE_ARG_KEYS = new Set([
  "pageId",
  "baselinePath",
  "filePath",
  "threshold",
  "maxDiffRatio",
  "fullPage",
  "clip",
  "uid",
  "selector",
  "ignoreAntialiasing",
  "mask",
  "stabilize",
  "captureBeyondViewport",
  "fromSurface",
]);

const MASK_ITEM_KEYS = new Set(["uid", "selector", "clip"]);

export function validateMaskItem(raw: unknown, index: number): string | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return L(`visual_compare 的 mask[${index}] 需为对象`, `visual_compare mask[${index}] must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  const unknown = Object.keys(obj).find((key) => !MASK_ITEM_KEYS.has(key));
  if (unknown) {
    return L(`visual_compare 的 mask[${index}] 不支持字段：${unknown}`, `visual_compare mask[${index}] unsupported field: ${unknown}`);
  }

  let kinds = 0;
  if (obj.uid !== undefined) {
    kinds++;
    if (typeof obj.uid !== "number" || !Number.isInteger(obj.uid) || obj.uid < 1) {
      return L(`visual_compare 的 mask[${index}].uid 需为正整数`, `visual_compare mask[${index}].uid must be a positive integer`);
    }
  }
  if (obj.selector !== undefined) {
    kinds++;
    if (typeof obj.selector !== "string" || !obj.selector.trim()) {
      return L(`visual_compare 的 mask[${index}].selector 需为非空字符串`, `visual_compare mask[${index}].selector must be a non-empty string`);
    }
  }
  if (obj.clip !== undefined) {
    kinds++;
    const clipErr = validateClipArg(obj.clip);
    if (clipErr) return `mask[${index}]: ${clipErr}`;
  }
  if (kinds !== 1) {
    return L(
      `visual_compare 的 mask[${index}] 需且仅需指定 uid / selector / clip 之一`,
      `visual_compare mask[${index}] must specify exactly one of uid, selector, or clip`,
    );
  }
  return undefined;
}

export function validateVisualCompareArgs(args: Record<string, unknown>): string | undefined {
  const unknown = Object.keys(args).find((key) => !VISUAL_COMPARE_ARG_KEYS.has(key));
  if (unknown) return L(`visual_compare 不支持参数：${unknown}`, `visual_compare unsupported parameter: ${unknown}`);
  if (typeof args.baselinePath !== "string" || !args.baselinePath.trim()) {
    return L("visual_compare 需要非空 baselinePath", "visual_compare requires non-empty baselinePath");
  }
  if (typeof args.filePath === "string" && args.filePath.trim() && !args.filePath.toLowerCase().endsWith(".png")) {
    return L("visual_compare 的 diff filePath 必须使用 .png 后缀", "visual_compare diff filePath must end with .png");
  }
  for (const key of ["threshold", "maxDiffRatio"] as const) {
    const value = args[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1)) {
      return L(`visual_compare 的 ${key} 需为 0-1 之间的数字`, `visual_compare ${key} must be a number between 0 and 1`);
    }
  }
  if (args.selector !== undefined && (typeof args.selector !== "string" || !args.selector.trim())) {
    return L("visual_compare 的 selector 需为非空字符串", "visual_compare selector must be a non-empty string");
  }
  if (args.selector !== undefined && args.uid !== undefined) {
    return L("selector 与 uid 不能同时使用", "selector and uid cannot be used together");
  }
  if (args.selector !== undefined && args.fullPage === true) {
    return L("selector 与 fullPage 不能同时使用", "selector and fullPage cannot be used together");
  }
  if (args.selector !== undefined && args.clip !== undefined) {
    return L("selector 与 clip 不能同时使用", "selector and clip cannot be used together");
  }
  if (args.ignoreAntialiasing !== undefined && typeof args.ignoreAntialiasing !== "boolean") {
    return L("ignoreAntialiasing 需为布尔值", "ignoreAntialiasing must be a boolean");
  }
  if (args.stabilize !== undefined && typeof args.stabilize !== "boolean") {
    return L("stabilize 需为布尔值", "stabilize must be a boolean");
  }
  if (args.mask !== undefined) {
    if (!Array.isArray(args.mask)) return L("visual_compare 的 mask 需为数组", "visual_compare mask must be an array");
    if (args.mask.length > MAX_MASK_ITEMS) {
      return L(`visual_compare 的 mask 最多支持 ${MAX_MASK_ITEMS} 项`, `visual_compare mask supports at most ${MAX_MASK_ITEMS} items`);
    }
    for (let i = 0; i < args.mask.length; i++) {
      const err = validateMaskItem(args.mask[i], i);
      if (err) return err;
    }
  }

  const basicError = validateTakeScreenshotArgs({ ...args, format: "png" });
  if (basicError) return basicError;
  if (args.clip && typeof args.clip === "object" && !Array.isArray(args.clip)) {
    const clip = args.clip as Record<string, unknown>;
    const scale = typeof clip.scale === "number" ? clip.scale : 1;
    const pixels = Number(clip.width) * Number(clip.height) * scale * scale;
    if (Number.isFinite(pixels) && pixels > VISUAL_COMPARE_MAX_PIXELS) {
      return L(
        `visual_compare 的 clip 像素 ${pixels} 超出 ${VISUAL_COMPARE_MAX_PIXELS} 上限`,
        `visual_compare clip pixels (${pixels}) exceed limit ${VISUAL_COMPARE_MAX_PIXELS}`,
      );
    }
  }
  return undefined;
}

export function summarizeVisualCompareArgs(args: Record<string, unknown>): string {
  const baseline = typeof args.baselinePath === "string" ? pathBaseName(args.baselinePath) : L("(无基线)", "(no baseline)");
  const diff = typeof args.filePath === "string" && args.filePath.trim() ? `, diff=${pathBaseName(args.filePath)}` : "";
  const diffZh = typeof args.filePath === "string" && args.filePath.trim() ? `，diff=${pathBaseName(args.filePath)}` : "";
  return L(`视觉基线比较（${baseline}${diffZh}）`, `Visual compare (${baseline}${diff})`);
}
