/**
 * toolArgSpecs/verifyArgs —— verify_page 参数校验与摘要纯叶子（L0）。
 */

import { isPlainRecord } from "@shared/jsonNarrow";

import { L } from "../../i18n";
import {
  firstValidationError,
  optionalBooleanArg,
  optionalFiniteRangeArg,
  optionalIntRangeArg,
  optionalNonEmptyStringArg,
  optionalStringArg,
  requireIntRangeArg,
} from "../argValidation";
import {
  VERIFY_CHECK_KINDS,
  VERIFY_MAX_CHECKS,
  VERIFY_MAX_MATRIX_VIEWPORTS,
  VERIFY_MAX_POLL_MS,
  VERIFY_MAX_TIMEOUT_MS,
  VERIFY_MIN_POLL_MS,
} from "../toolDefs/extendedToolDefs";

export type VerifyCheckKind = (typeof VERIFY_CHECK_KINDS)[number];

const VALID_KINDS: ReadonlySet<string> = new Set(VERIFY_CHECK_KINDS);
const TOP_ARG_KEYS = new Set(["pageId", "checks", "timeoutMs", "pollMs", "matrix"]);
const CHECK_ITEM_KEYS = new Set([
  "kind",
  "selector",
  "uid",
  "text",
  "pattern",
  "value",
  "attribute",
  "count",
  "property",
  "tolerancePx",
  "message",
]);
const MATRIX_ITEM_KEYS = new Set(["width", "height", "deviceScaleFactor", "mobile", "name"]);

function hasTarget(item: Record<string, unknown>): boolean {
  return (
    (typeof item.selector === "string" && item.selector.trim().length > 0) ||
    (typeof item.uid === "number" && Number.isInteger(item.uid) && item.uid >= 1)
  );
}

export function validateCheckItem(raw: unknown, index: number): string | undefined {
  if (!isPlainRecord(raw)) return L(`verify_page checks[${index}] 需为对象`, `verify_page checks[${index}] must be an object`);
  const unknown = Object.keys(raw).find((k) => !CHECK_ITEM_KEYS.has(k));
  if (unknown) return L(`verify_page checks[${index}] 不支持字段：${unknown}`, `verify_page checks[${index}] unsupported field: ${unknown}`);

  if (typeof raw.kind !== "string" || !VALID_KINDS.has(raw.kind)) {
    return L(`verify_page checks[${index}].kind 非法`, `verify_page checks[${index}].kind is invalid`);
  }
  const kind = raw.kind as VerifyCheckKind;
  return firstValidationError(
    raw.uid !== undefined && (typeof raw.uid !== "number" || !Number.isInteger(raw.uid) || raw.uid < 1)
      ? L(`verify_page checks[${index}].uid 需为正整数`, `verify_page checks[${index}].uid must be a positive integer`)
      : undefined,
    optionalNonEmptyStringArg(`verify_page checks[${index}]`, "selector", raw.selector),
    raw.selector !== undefined && raw.uid !== undefined
      ? L(`verify_page checks[${index}] 的 selector 与 uid 不能同时指定`, `verify_page checks[${index}] cannot specify both selector and uid`)
      : undefined,
    optionalStringArg(`verify_page checks[${index}]`, "message", raw.message),
    (() => {
      switch (kind) {
        case "element_visible":
        case "element_hidden":
        case "box_in_viewport":
          return !hasTarget(raw)
            ? L(`verify_page checks[${index}] (${kind}) 需要 selector 或 uid`, `verify_page checks[${index}] (${kind}) requires selector or uid`)
            : undefined;
        case "text_present":
        case "text_absent":
          return typeof raw.text !== "string" || raw.text.length === 0
            ? L(`verify_page checks[${index}] (${kind}) 需要非空 text`, `verify_page checks[${index}] (${kind}) requires non-empty text`)
            : undefined;
        case "url_matches":
          return typeof raw.pattern !== "string" || !raw.pattern.trim()
            ? L(`verify_page checks[${index}] (url_matches) 需要非空 pattern`, `verify_page checks[${index}] (url_matches) requires non-empty pattern`)
            : undefined;
        case "value_equals":
          if (!hasTarget(raw)) return L(`verify_page checks[${index}] (value_equals) 需要 selector 或 uid`, `verify_page checks[${index}] (value_equals) requires selector or uid`);
          if (typeof raw.value !== "string" && typeof raw.value !== "boolean") {
            return L(`verify_page checks[${index}] (value_equals) 需要字符串或布尔 value`, `verify_page checks[${index}] (value_equals) requires string or boolean value`);
          }
          return undefined;
        case "attribute_equals":
          if (!hasTarget(raw)) return L(`verify_page checks[${index}] (attribute_equals) 需要 selector 或 uid`, `verify_page checks[${index}] (attribute_equals) requires selector or uid`);
          if (typeof raw.attribute !== "string" || !raw.attribute.trim()) {
            return L(`verify_page checks[${index}] (attribute_equals) 需要非空 attribute`, `verify_page checks[${index}] (attribute_equals) requires non-empty attribute`);
          }
          if (raw.value !== undefined && typeof raw.value !== "string" && typeof raw.value !== "boolean" && raw.value !== null) {
            return L(
              `verify_page checks[${index}] (attribute_equals) 的 value 需为 string | boolean | null`,
              `verify_page checks[${index}] (attribute_equals) value must be string | boolean | null`,
            );
          }
          return undefined;
        case "count_equals":
          if (typeof raw.selector !== "string" || !raw.selector.trim()) {
            return L(`verify_page checks[${index}] (count_equals) 需要非空 selector`, `verify_page checks[${index}] (count_equals) requires non-empty selector`);
          }
          return requireIntRangeArg(`verify_page checks[${index}] (count_equals)`, "count", raw.count, 0);
        case "css_equals":
          if (!hasTarget(raw)) return L(`verify_page checks[${index}] (css_equals) 需要 selector 或 uid`, `verify_page checks[${index}] (css_equals) requires selector or uid`);
          if (typeof raw.property !== "string" || !raw.property.trim()) {
            return L(`verify_page checks[${index}] (css_equals) 需要非空 property`, `verify_page checks[${index}] (css_equals) requires non-empty property`);
          }
          if (typeof raw.value !== "string") {
            return L(`verify_page checks[${index}] (css_equals) 需要字符串 value`, `verify_page checks[${index}] (css_equals) requires string value`);
          }
          return undefined;
        case "no_horizontal_overflow":
          return raw.tolerancePx !== undefined && (typeof raw.tolerancePx !== "number" || !Number.isFinite(raw.tolerancePx) || raw.tolerancePx < 0)
            ? L(`verify_page checks[${index}].tolerancePx 需为非负数字`, `verify_page checks[${index}].tolerancePx must be a non-negative number`)
            : undefined;
        case "console_clean":
        case "network_clean":
          return undefined;
      }
    })(),
  );
}

export function validateVerifyPageArgs(args: Record<string, unknown>): string | undefined {
  const unknown = Object.keys(args).find((k) => !TOP_ARG_KEYS.has(k));
  if (unknown) return L(`verify_page 不支持参数：${unknown}`, `verify_page unsupported parameter: ${unknown}`);

  if (!Array.isArray(args.checks) || args.checks.length === 0) {
    return L("verify_page 需要非空 checks 数组", "verify_page requires a non-empty checks array");
  }
  if (args.checks.length > VERIFY_MAX_CHECKS) {
    return L(`verify_page checks 最多支持 ${VERIFY_MAX_CHECKS} 项`, `verify_page checks supports at most ${VERIFY_MAX_CHECKS} items`);
  }
  for (let i = 0; i < args.checks.length; i++) {
    const err = validateCheckItem(args.checks[i], i);
    if (err) return err;
  }

  const timingErr = firstValidationError(
    optionalIntRangeArg("verify_page", "timeoutMs", args.timeoutMs, 0, VERIFY_MAX_TIMEOUT_MS),
    optionalIntRangeArg("verify_page", "pollMs", args.pollMs, VERIFY_MIN_POLL_MS, VERIFY_MAX_POLL_MS),
  );
  if (timingErr) return timingErr;

  if (args.matrix !== undefined) {
    if (!Array.isArray(args.matrix) || args.matrix.length === 0) {
      return L("verify_page matrix 需为非空数组", "verify_page matrix must be a non-empty array");
    }
    if (args.matrix.length > VERIFY_MAX_MATRIX_VIEWPORTS) {
      return L(`verify_page matrix 最多支持 ${VERIFY_MAX_MATRIX_VIEWPORTS} 个视口`, `verify_page matrix supports at most ${VERIFY_MAX_MATRIX_VIEWPORTS} viewports`);
    }
    for (let i = 0; i < args.matrix.length; i++) {
      const vp = args.matrix[i];
      if (!isPlainRecord(vp)) return L(`verify_page matrix[${i}] 需为对象`, `verify_page matrix[${i}] must be an object`);
      const unk = Object.keys(vp).find((k) => !MATRIX_ITEM_KEYS.has(k));
      if (unk) return L(`verify_page matrix[${i}] 不支持字段：${unk}`, `verify_page matrix[${i}] unsupported field: ${unk}`);
      const vpPrefix = `verify_page matrix[${i}]`;
      const vpErr = firstValidationError(
        requireIntRangeArg(vpPrefix, "width", vp.width, 200, 4096),
        requireIntRangeArg(vpPrefix, "height", vp.height, 200, 4096),
        optionalFiniteRangeArg(vpPrefix, "deviceScaleFactor", vp.deviceScaleFactor, 0.5, 4),
        optionalBooleanArg(vpPrefix, "mobile", vp.mobile),
        optionalStringArg(vpPrefix, "name", vp.name),
      );
      if (vpErr) return vpErr;
    }
  }
  return undefined;
}

export function summarizeVerifyPageArgs(args: Record<string, unknown>): string {
  const checks = Array.isArray(args.checks) ? args.checks : [];
  const kinds = [...new Set(checks.map((c) => (isPlainRecord(c) && typeof c.kind === "string" ? c.kind : "")).filter(Boolean))];
  const matrixLen = Array.isArray(args.matrix) ? args.matrix.length : 0;
  const suffix = matrixLen > 0 ? L(`，matrix=${matrixLen}`, `, matrix=${matrixLen}`) : "";
  return L(
    `断言验证（${checks.length} 项：${kinds.slice(0, 4).join(", ")}${kinds.length > 4 ? "…" : ""}${suffix}）`,
    `Verify page (${checks.length} check(s): ${kinds.slice(0, 4).join(", ")}${kinds.length > 4 ? "..." : ""}${suffix})`,
  );
}
