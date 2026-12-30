/**
 * screenshotOverlayDismiss 独立叶子单测（Step 3.1）：
 * 覆盖：非隔离用户页签未显式审批时硬拒、agent 页签 / isolatedContext / 显式审批放行、
 * 以及 apply + restore 可逆还原行内样式。
 */

import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright-core";

import { createTestPageSession } from "./pageSessionTestHelpers";
import {
  applyDismissOverlays,
  checkDismissOverlaysAllowed,
  restoreDismissedOverlays,
} from "./screenshotOverlayDismiss";

describe("screenshotOverlayDismiss", () => {
  it("非隔离 owner='user' 页签未显式审批时拒绝修改 DOM；agent / isolatedContext / 显式审批放行", () => {
    const page = { url: () => "https://app.example.com", isClosed: () => false } as unknown as Page;
    const { bucket, session } = createTestPageSession(page);

    bucket.builtinPageMeta.set(page, {
      tabId: "t-user",
      targetId: "tgt-user",
      epoch: 1,
      owner: "user",
      active: true,
      visible: true,
      url: "https://app.example.com",
      title: "App",
    });
    expect(checkDismissOverlaysAllowed(session, page)).toContain("FORBIDDEN_USER_TAB_DISMISS_OVERLAYS");
    expect(checkDismissOverlaysAllowed(session, page, { explicitlyApproved: true })).toBeUndefined();

    // 隔离分区放行
    bucket.builtinPageMeta.set(page, {
      tabId: "t-iso",
      targetId: "tgt-iso",
      epoch: 1,
      owner: "user",
      active: true,
      visible: true,
      url: "https://app.example.com",
      title: "App",
      partitionOverride: "iso-agent-n:s1:auth",
    });
    expect(checkDismissOverlaysAllowed(session, page)).toBeUndefined();

    // agent 页签放行
    bucket.builtinPageMeta.set(page, {
      tabId: "t-agent",
      targetId: "tgt-agent",
      epoch: 1,
      owner: "agent",
      active: false,
      visible: false,
      url: "https://app.example.com",
      title: "App",
    });
    expect(checkDismissOverlaysAllowed(session, page)).toBeUndefined();

    // managed isolatedContext 放行
    const page2 = { url: () => "https://app.example.com", isClosed: () => false } as unknown as Page;
    bucket.builtinPageMeta.set(page2, {
      tabId: "t-user-2",
      targetId: "tgt-user-2",
      epoch: 1,
      owner: "user",
      active: true,
      visible: true,
      url: "https://app.example.com",
      title: "App",
    });
    (bucket.isolatedContextOfPage ??= new Map()).set(page2, {
      context: {} as never,
      key: "iso-1",
      ephemeral: true,
    });
    expect(checkDismissOverlaysAllowed(session, page2)).toBeUndefined();
  });

  it("applyDismissOverlays 与 restoreDismissedOverlays 成对传递同一 token", async () => {
    const evalScripts: string[] = [];
    const page = {
      isClosed: () => false,
      evaluate: vi.fn(async (expr: string) => {
        evalScripts.push(expr);
        return evalScripts.length === 1 ? { dismissedCount: 2 } : 2;
      }),
    } as unknown as Page;

    const handle = await applyDismissOverlays(page);
    expect(handle?.dismissedCount).toBe(2);
    expect(handle?.token).toMatch(/^ov_/);

    await restoreDismissedOverlays(page, handle);
    expect(evalScripts).toHaveLength(2);
    expect(evalScripts[0]).toContain(handle!.token);
    expect(evalScripts[1]).toContain(handle!.token);
  });
});
