/**
 * toolArgSpecs/inputArgs —— drag / handle_dialog / upload_file 参数校验与摘要（纯 L0）。
 */

import { L } from "../../i18n";
import { decodeInlineUploadBase64, validateInlineFileName } from "../inlineUploadArgs";

export function validateDragArgs(args: Record<string, unknown>): string | undefined {
  const hasFromUid = typeof args.from_uid === "number";
  const hasFromSel = typeof args.from_selector === "string" && args.from_selector.length > 0;
  if (!hasFromUid && !hasFromSel)
    return L("drag 需要 from_uid 或 from_selector 参数", "drag requires from_uid or from_selector");
  if (hasFromUid && hasFromSel)
    return L("drag 的 from_uid 与 from_selector 请勿同时传入", "Do not pass both from_uid and from_selector to drag");
  if (hasFromUid && (!Number.isInteger(args.from_uid) || (args.from_uid as number) < 1)) {
    return L("drag 的 from_uid 需为正整数", "drag from_uid must be a positive integer");
  }

  const hasToUid = typeof args.to_uid === "number";
  const hasToSel = typeof args.to_selector === "string" && args.to_selector.length > 0;
  const hasToX = typeof args.toX === "number" && Number.isFinite(args.toX);
  const hasToY = typeof args.toY === "number" && Number.isFinite(args.toY);
  const hasToCoords = args.toX !== undefined || args.toY !== undefined;
  if (hasToCoords && (!hasToX || !hasToY))
    return L("drag 的 toX 与 toY 需成对传入有限数字", "drag toX and toY must be provided together as finite numbers");
  const targetCount = Number(hasToUid) + Number(hasToSel) + Number(hasToCoords);
  if (targetCount === 0)
    return L("drag 需要 to_uid、to_selector 或 toX/toY 参数", "drag requires to_uid, to_selector, or toX/toY");
  if (targetCount > 1)
    return L("drag 的落点目标（to_uid / to_selector / toX,toY）请只传一种", "Specify only one drop target (to_uid, to_selector, or toX/toY)");
  if (hasToUid && (!Number.isInteger(args.to_uid) || (args.to_uid as number) < 1)) {
    return L("drag 的 to_uid 需为正整数", "drag to_uid must be a positive integer");
  }
  if (
    args.steps !== undefined &&
    (typeof args.steps !== "number" ||
      !Number.isInteger(args.steps) ||
      args.steps < 1 ||
      args.steps > 50)
  ) {
    return L("drag 的 steps 需为 1-50 的整数", "drag steps must be an integer between 1 and 50");
  }
  if (args.space !== undefined && args.space !== "css" && args.space !== "shot") {
    return L("drag 的 space 需为 css 或 shot", "drag space must be 'css' or 'shot'");
  }
  return undefined;
}

export function summarizeDragArgs(args: Record<string, unknown>): string {
  const from =
    typeof args.from_uid === "number"
      ? `uid=${args.from_uid}`
      : String(args.from_selector ?? "");
  const to =
    typeof args.to_uid === "number"
      ? `uid=${args.to_uid}`
      : typeof args.to_selector === "string" && args.to_selector
        ? args.to_selector
        : `(${String(args.toX)},${String(args.toY)})`;
  return `${from} -> ${to}`;
}

export function validateHandleDialogArgs(args: Record<string, unknown>): string | undefined {
  if (args.action !== "accept" && args.action !== "dismiss") {
    return L("handle_dialog 需要 action='accept' 或 'dismiss'", "handle_dialog requires action='accept' or 'dismiss'");
  }
  if (args.promptText !== undefined && typeof args.promptText !== "string") {
    return L("handle_dialog 的 promptText 需为字符串", "handle_dialog promptText must be a string");
  }
  return undefined;
}

export function summarizeHandleDialogArgs(args: Record<string, unknown>): string {
  const action = String(args.action ?? "");
  const hasPrompt = typeof args.promptText === "string" && args.promptText.length > 0;
  return hasPrompt ? `action=${action} promptText=len:${args.promptText?.toString().length}` : `action=${action}`;
}

export function validateUploadFileArgs(args: Record<string, unknown>): string | undefined {
  const hasUid = typeof args.uid === "number";
  const hasSel = typeof args.selector === "string" && args.selector.length > 0;
  if (!hasUid && !hasSel) return L("upload_file 需要 uid 或 selector 参数", "upload_file requires uid or selector");
  if (hasUid && hasSel)
    return L("upload_file 的 uid 与 selector 请勿同时传入", "Do not pass both uid and selector to upload_file");
  if (hasUid && (!Number.isInteger(args.uid) || (args.uid as number) < 1)) {
    return L("upload_file 的 uid 需为正整数", "upload_file uid must be a positive integer");
  }
  if (args.clear !== undefined && typeof args.clear !== "boolean") {
    return L("upload_file 的 clear 需为布尔值", "upload_file clear must be a boolean");
  }
  const hasPath = args.path !== undefined;
  const hasInline = args.contentBase64 !== undefined || args.fileName !== undefined;
  const isClear = args.clear === true;
  const modeCount = Number(hasPath) + Number(hasInline) + Number(isClear);
  if (modeCount === 0) {
    return L(
      "upload_file 需要 path、（contentBase64 与 fileName）或 clear=true",
      "upload_file requires path, (contentBase64 and fileName), or clear=true",
    );
  }
  if (modeCount > 1) {
    return L(
      "upload_file 的 path、contentBase64/fileName 与 clear=true 请只选一种传入",
      "Specify only one input mode for upload_file: path, contentBase64/fileName, or clear=true",
    );
  }
  if (hasPath) {
    if (typeof args.path !== "string" || !args.path) {
      return L("upload_file 的 path 需为非空字符串", "upload_file path must be a non-empty string");
    }
    return undefined;
  }
  if (hasInline) {
    const nameVerdict = validateInlineFileName(args.fileName);
    if (!nameVerdict.ok) return nameVerdict.error;
    const b64Verdict = decodeInlineUploadBase64(args.contentBase64);
    if (!b64Verdict.ok) return b64Verdict.error;
  }
  return undefined;
}
