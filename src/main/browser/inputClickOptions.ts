/**
 * inputClickOptions —— click / click_at 的鼠标按键与双击参数归一化、校验、文案与派发辅助。
 *
 * 保持 MCP schema 精简（仅暴露 `button` 枚举，不暴露 `count`），内部统一收敛
 * `clickCount: 1 | 2` 与 `isPlainLeftSingleClick` 守卫（禁止对右键/双击走 `<option>` 或零尺寸 `el.click()` 快捷路径）。
 */

import type { Page } from "playwright-core";

import { sleep } from "../util/async";
import { optionalEnumArg, optionalIntRangeArg } from "./argValidation";
import { L } from "../i18n";

export type MouseButton = "left" | "right" | "middle";

export const VALID_MOUSE_BUTTONS: readonly MouseButton[] = ["left", "right", "middle"];
export const MAX_CLICK_REPEAT = 20;
export const MAX_CLICK_INTERVAL_MS = 2_000;
export const DEFAULT_CLICK_INTERVAL_MS = 50;
export const MAX_CLICK_REPEAT_TOTAL_MS = 10_000;

export interface NormalizedClickOptions {
  button: MouseButton;
  dblClick: boolean;
  clickCount: 1 | 2;
  force: boolean;
  repeat: number;
  intervalMs: number;
}

export function validateClickButtonArg(
  toolName: "click" | "click_at",
  args: Record<string, unknown>,
): string | undefined {
  const btnErr = optionalEnumArg(toolName, "button", args.button, VALID_MOUSE_BUTTONS);
  if (btnErr) return btnErr;
  if (toolName === "click") {
    const repErr = optionalIntRangeArg("click", "repeat", args.repeat, 1, MAX_CLICK_REPEAT);
    if (repErr) return repErr;
    const intErr = optionalIntRangeArg("click", "intervalMs", args.intervalMs, 0, MAX_CLICK_INTERVAL_MS);
    if (intErr) return intErr;
    const rep = typeof args.repeat === "number" ? args.repeat : 1;
    const iv = typeof args.intervalMs === "number" ? args.intervalMs : DEFAULT_CLICK_INTERVAL_MS;
    if (rep > 1 && (rep - 1) * iv > MAX_CLICK_REPEAT_TOTAL_MS) {
      return L(
        `click 连续点击总等待时间不能超过 ${MAX_CLICK_REPEAT_TOTAL_MS}ms（(repeat-1)*intervalMs）`,
        `click total repeat delay ((repeat-1)*intervalMs) must not exceed ${MAX_CLICK_REPEAT_TOTAL_MS}ms`,
      );
    }
  }
  return undefined;
}

export function normalizeClickOptions(opts?: {
  button?: unknown;
  dblClick?: unknown;
  force?: unknown;
  repeat?: unknown;
  intervalMs?: unknown;
}): NormalizedClickOptions {
  const rawBtn = opts?.button;
  const button: MouseButton =
    rawBtn === "right" || rawBtn === "middle" ? rawBtn : "left";
  const dblClick = opts?.dblClick === true;
  const force = opts?.force === true;
  const repeat =
    typeof opts?.repeat === "number" && Number.isInteger(opts.repeat) && opts.repeat >= 1
      ? Math.min(MAX_CLICK_REPEAT, opts.repeat)
      : 1;
  const intervalMs =
    typeof opts?.intervalMs === "number" && Number.isInteger(opts.intervalMs) && opts.intervalMs >= 0
      ? Math.min(MAX_CLICK_INTERVAL_MS, opts.intervalMs)
      : DEFAULT_CLICK_INTERVAL_MS;
  return {
    button,
    dblClick,
    clickCount: dblClick ? 2 : 1,
    force,
    repeat,
    intervalMs,
  };
}

/** 连续重复点击执行循环（受单一 deadline 总时间硬上限与早退条件约束，失败或弹窗/导航时立即收口）。 */
export async function runRepeatedClick(
  repeat: number,
  intervalMs: number,
  runOnce: (attemptIndex: number, remainingMs: number) => Promise<string | undefined>,
  shouldStop?: () => boolean,
  totalBudgetMs: number = MAX_CLICK_REPEAT_TOTAL_MS,
): Promise<{ completed: number; error?: string; stoppedByTimeCap?: boolean }> {
  const deadline = Date.now() + Math.max(1, totalBudgetMs);
  let completed = 0;
  for (let i = 0; i < repeat; i++) {
    if (i > 0) {
      if (shouldStop?.()) break;
      const beforeSleepRem = deadline - Date.now();
      if (beforeSleepRem <= 0) return { completed, stoppedByTimeCap: true };
      const waitMs = Math.min(intervalMs, beforeSleepRem);
      if (waitMs > 0) await sleep(waitMs);
      if (shouldStop?.()) break;
      if (deadline - Date.now() <= 0) return { completed, stoppedByTimeCap: true };
    }
    const remainingMs = Math.max(1, deadline - Date.now());
    const err = await runOnce(i, remainingMs);
    if (err) return { completed, error: err };
    completed++;
  }
  return { completed };
}

export function isPlainLeftSingleClick(
  opts: Pick<NormalizedClickOptions, "button" | "clickCount">,
): boolean {
  return opts.button === "left" && opts.clickCount === 1;
}

export function formatClickActionVerb(
  opts: Pick<NormalizedClickOptions, "button" | "dblClick">,
): string {
  if (opts.button === "right") {
    return opts.dblClick
      ? L("已右键双击", "Right double-clicked")
      : L("已右键点击", "Right-clicked");
  }
  if (opts.button === "middle") {
    return opts.dblClick
      ? L("已中键双击", "Middle double-clicked")
      : L("已中键点击", "Middle-clicked");
  }
  return opts.dblClick
    ? L("已双击", "Double-clicked")
    : L("已点击", "Clicked");
}

export function formatClickSummaryPrefix(
  tool: "click" | "click_at",
  args: Record<string, unknown>,
  selector?: string,
): string {
  const opts = normalizeClickOptions(args);
  const btnZh = opts.button === "right" ? "右键" : opts.button === "middle" ? "中键" : "";
  const btnEn = opts.button === "right" ? "Right-" : opts.button === "middle" ? "Middle-" : "";
  const dblZh = opts.dblClick ? "双击" : "点击";
  const dblEn = opts.button === "left"
    ? (opts.dblClick ? "Double-click" : "Click")
    : (opts.dblClick ? "double-click" : "click");
  if (tool === "click_at") {
    if (selector) {
      return L(`元素坐标${btnZh}${dblZh}`, `${btnEn}${dblEn} at element`);
    }
    return L(`坐标${btnZh}${dblZh}`, `${btnEn}${dblEn} at`);
  }
  if (!btnZh && !opts.dblClick) {
    return L("点击", "Click");
  }
  return L(`${btnZh}${dblZh}`, `${btnEn}${dblEn}`);
}

export function dispatchTargetClick(
  target: Pick<Page, "click" | "dblclick">,
  selector: string,
  opts: { button?: MouseButton; dblClick?: boolean; force?: boolean; timeout?: number },
): Promise<void> {
  const norm = normalizeClickOptions(opts);
  if (norm.button === "left") {
    return norm.dblClick
      ? target.dblclick(selector, { force: opts.force, timeout: opts.timeout })
      : target.click(selector, { force: opts.force, timeout: opts.timeout });
  }
  return target.click(selector, {
    force: opts.force,
    timeout: opts.timeout,
    button: norm.button,
    ...(norm.dblClick ? { clickCount: 2 } : {}),
  });
}

export function dispatchMouseClick(
  mouse: Pick<Page["mouse"], "click" | "dblclick">,
  x: number,
  y: number,
  opts?: { button?: MouseButton; dblClick?: boolean },
): Promise<void> {
  const norm = normalizeClickOptions(opts);
  if (norm.button === "left") {
    return norm.dblClick ? mouse.dblclick(x, y) : mouse.click(x, y);
  }
  return mouse.click(x, y, {
    button: norm.button,
    ...(norm.dblClick ? { clickCount: 2 } : {}),
  });
}

export function clickButtonBadge(
  opts: Pick<NormalizedClickOptions, "button" | "dblClick"> & { repeat?: number },
): string {
  const parts: string[] = [];
  if (opts.button !== "left") parts.push(`button=${opts.button}`);
  if (opts.dblClick) parts.push("dblClick");
  if (typeof opts.repeat === "number" && opts.repeat > 1) parts.push(`repeat=${opts.repeat}`);
  return parts.length ? ` [${parts.join(" ")}]` : "";
}
