/**
 * screenshotOverlayDismiss —— `take_screenshot({ dismissOverlays: true })` 独立叶子模块（Step 3.1）。
 *
 * 严格约束（Plan v16 Step 3.1 + 契约 607）：
 * - 仅允许 `owner === "agent"`、隔离上下文（`isolatedContext`）或经显式审批授权时执行，
 *   禁止在非隔离用户正在浏览的标签页静默修改 DOM；
 * - 仅隐藏高层级遮罩/弹窗/Cookie 横幅/悬浮浮层，记录原始行内样式并在 `finally` 完整无损还原；
 * - 绝不启用 CDP Virtual Time，绝不依赖 `eval()`（全部经 `invokePageFn` IIFE 执行，守契约 766）。
 */

import type { Page } from "playwright-core";

import { L } from "../i18n";
import { invokePageFn } from "./pageEval";
import type { PageRuntimeSession } from "./pageRuntimeSession";

export interface OverlayDismissHandle {
  readonly token: string;
  readonly dismissedCount: number;
}

let overlayDismissSeq = 0;

/**
 * 契约 607 / Step 3.1 守卫：在非隔离的 `owner === "user"` 内置页签上，除非用户已显式审批，
 * 否则拒绝修改 DOM 隐藏浮层。
 */
export function checkDismissOverlaysAllowed(
  ref: PageRuntimeSession,
  page: Page,
  opts?: { explicitlyApproved?: boolean },
): string | undefined {
  if (opts?.explicitlyApproved === true) return undefined;
  if (ref.bucket.isolatedContextOfPage?.has(page)) return undefined;
  const builtinMeta = ref.bucket.builtinPageMeta.get(page);
  if (builtinMeta && builtinMeta.owner === "user" && !builtinMeta.partitionOverride) {
    return L(
      "FORBIDDEN_USER_TAB_DISMISS_OVERLAYS: 禁止在用户正在浏览的标签页静默隐藏浮层（dismissOverlays 仅允许用于 agent 页、isolatedContext 隔离页或显式审批后的页面）",
      "FORBIDDEN_USER_TAB_DISMISS_OVERLAYS: Refusing to mutate DOM overlays on a user-owned tab without explicit approval (allowed on agent tabs, isolatedContext tabs, or explicitly approved pages)",
    );
  }
  return undefined;
}

const DISMISS_OVERLAYS_FN = `function(token) {
  const vw = window.innerWidth || 0;
  const vh = window.innerHeight || 0;
  if (vw <= 0 || vh <= 0) return { dismissedCount: 0 };
  const stash = globalThis.__csOverlayDismissStash || (globalThis.__csOverlayDismissStash = {});
  const saved = [];
  const seen = new Set();
  const LANDMARKS = new Set(["HEADER", "NAV", "MAIN", "FOOTER"]);
  const OVERLAY_SEL = [
    "[role='dialog']",
    "[role='alertdialog']",
    "[aria-modal='true']",
    ".el-overlay",
    ".el-dialog__wrapper",
    ".el-message-box__wrapper",
    ".el-drawer__wrapper",
    ".el-tooltip__popper",
    ".el-popper",
    ".ant-modal-root",
    ".ant-modal-mask",
    ".ant-drawer-mask",
    ".ant-tooltip",
    ".modal-backdrop",
    "[data-testid*='cookie' i]",
    "[id*='cookie' i]",
    "[class*='cookie-banner' i]",
    "[class*='consent' i]",
  ].join(",");

  const isOverlayCandidate = (el, explicitHit) => {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    if (el === document.documentElement || el === document.body) return false;
    const st = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
    if (!st || st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
    const pos = st.position;
    if (pos !== "fixed" && pos !== "sticky" && pos !== "absolute") return false;
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (!r || r.width <= 0 || r.height <= 0) return false;
    const ariaModal = el.getAttribute && el.getAttribute("aria-modal") === "true";
    if (!ariaModal && LANDMARKS.has(el.tagName)) return false;
    const z = Number.parseInt(st.zIndex, 10);
    if (explicitHit) {
      return pos === "fixed" || ariaModal || (Number.isFinite(z) && z >= 10);
    }
    if (pos !== "fixed" || !Number.isFinite(z) || z < 100) return false;
    const areaRatio = (r.width * r.height) / (vw * vh);
    return areaRatio >= 0.05;
  };

  const tryHide = (el, explicitHit) => {
    if (seen.has(el) || !isOverlayCandidate(el, explicitHit)) return;
    seen.add(el);
    saved.push({
      el,
      visVal: el.style.getPropertyValue("visibility"),
      visPri: el.style.getPropertyPriority("visibility"),
      peVal: el.style.getPropertyValue("pointer-events"),
      pePri: el.style.getPropertyPriority("pointer-events"),
    });
    el.style.setProperty("visibility", "hidden", "important");
    el.style.setProperty("pointer-events", "none", "important");
  };

  try {
    document.querySelectorAll(OVERLAY_SEL).forEach((el) => tryHide(el, true));
  } catch {}
  try {
    const bodyChildren = document.body ? Array.from(document.body.children) : [];
    for (let i = 0; i < bodyChildren.length && saved.length < 40; i++) {
      tryHide(bodyChildren[i], false);
    }
  } catch {}

  if (saved.length > 0) {
    stash[token] = saved;
  }
  return { dismissedCount: saved.length };
}`;

const RESTORE_OVERLAYS_FN = `function(token) {
  const stash = globalThis.__csOverlayDismissStash;
  if (!stash || !Array.isArray(stash[token])) return 0;
  const saved = stash[token];
  delete stash[token];
  let restored = 0;
  for (const item of saved) {
    const el = item && item.el;
    if (!el || !el.style) continue;
    try {
      if (item.visVal) el.style.setProperty("visibility", item.visVal, item.visPri || "");
      else el.style.removeProperty("visibility");
      if (item.peVal) el.style.setProperty("pointer-events", item.peVal, item.pePri || "");
      else el.style.removeProperty("pointer-events");
      restored++;
    } catch {}
  }
  return restored;
}`;

export async function applyDismissOverlays(page: Page): Promise<OverlayDismissHandle | undefined> {
  const token = `ov_${Date.now()}_${++overlayDismissSeq}`;
  try {
    const res = await invokePageFn<{ dismissedCount?: number }>(page, DISMISS_OVERLAYS_FN, token);
    const dismissedCount = typeof res?.dismissedCount === "number" ? res.dismissedCount : 0;
    return { token, dismissedCount };
  } catch {
    return undefined;
  }
}

export async function restoreDismissedOverlays(
  page: Page,
  handle: OverlayDismissHandle | undefined,
): Promise<{ ok: boolean; restoredCount: number }> {
  if (!handle || handle.dismissedCount === 0 || page.isClosed()) {
    return { ok: true, restoredCount: 0 };
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    if (page.isClosed()) return { ok: true, restoredCount: 0 };
    try {
      const restoredCount = await invokePageFn<number>(page, RESTORE_OVERLAYS_FN, handle.token);
      return { ok: true, restoredCount: typeof restoredCount === "number" ? restoredCount : 0 };
    } catch {
      if (attempt === 0 && !page.isClosed()) {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }
  return { ok: false, restoredCount: 0 };
}
