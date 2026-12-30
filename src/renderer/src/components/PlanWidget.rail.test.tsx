// @vitest-environment jsdom
/**
 * PlanWidget 组件级测试：输入框上方待办行条的关闭（snooze 键）与复活接线。
 * 防御契约（用户实测报障）：关闭待办条后 ——
 *  - 同回合待办真更新（增删改条目 / 状态翻转）→ 行条重新出现；
 *  - 新回合起跑（引擎不再重推 plan 的真实常见形态）→ 行条随新一轮工作复活；
 *  - 同回合内容不变 → 保持隐藏，不误伤。
 * 纯逻辑由 planVisibility.test.ts 覆盖；此处验证 chatStore 选择器 → dismissPlan →
 * resolveVisiblePlan 的完整组件链路。
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UnifiedMessage } from "@shared/types";

import PlanWidget from "./PlanWidget";
import { useChatStore } from "../store/chatStore";

// jsdom 无 matchMedia：HeightMorph（展开动画）需要，挂最小 stub。
if (typeof window !== "undefined" && !window.matchMedia) {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

type PlanMsg = Extract<UnifiedMessage, { kind: "plan" }>;

function seed(sessionId: string, messages: UnifiedMessage[], status: "running" | "idle"): void {
  useChatStore.setState({
    settings: { language: "zh" } as never,
    sessions: [{ id: sessionId, status, title: "t", cwd: "D:/demo", engine: "kimi" } as never],
    ui: { [sessionId]: { messages } } as never,
    planDismissed: {},
  });
}

function setMessages(messages: UnifiedMessage[]): void {
  const ui = useChatStore.getState().ui;
  const sid = Object.keys(ui)[0]!;
  useChatStore.setState({ ui: { ...ui, [sid]: { ...ui[sid]!, messages } } as never });
}

const plan1: PlanMsg = {
  kind: "plan",
  id: "p1",
  turnId: 1,
  createdAt: 200,
  entries: [
    { status: "completed", content: "任务一" },
    { status: "pending", content: "任务二" },
  ],
};

const msgsTurn1: UnifiedMessage[] = [
  { kind: "user", id: "u1", turnId: 1, text: "开始", createdAt: 100 },
  plan1,
];

describe("PlanWidget 待办行条关闭与复活接线", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  });

  it("关闭后同回合待办真更新（状态翻转）→ 行条自动重新出现", () => {
    seed("s-rail", msgsTurn1, "running");
    act(() => {
      root.render(<PlanWidget sessionId="s-rail" />);
    });
    expect(host.textContent).toContain("1/2");

    const closeBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      (b.getAttribute("aria-label") ?? "").includes("隐藏"),
    ) as HTMLButtonElement;
    expect(closeBtn).not.toBeNull();
    act(() => {
      closeBtn!.click();
    });
    expect(host.textContent ?? "").not.toContain("待办");
    expect(useChatStore.getState().planDismissed["s-rail"]).toBe("completed:任务一\npending:任务二@1");

    // 同回合待办真更新：pending → in_progress（引擎 plan 事件就地刷新 entries）
    const flipped: UnifiedMessage[] = [
      msgsTurn1[0]!,
      {
        ...plan1,
        entries: [
          { status: "completed", content: "任务一" },
          { status: "in_progress", content: "任务二" },
        ],
      },
    ];
    act(() => {
      setMessages(flipped);
    });
    expect(host.textContent).toContain("待办");
    expect(host.textContent).toContain("1/2");
  });

  it("关闭后新回合起跑（引擎未重推 plan）→ 行条随新一轮工作复活", () => {
    seed("s-rail", msgsTurn1, "running");
    act(() => {
      root.render(<PlanWidget sessionId="s-rail" />);
    });
    const closeBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      (b.getAttribute("aria-label") ?? "").includes("隐藏"),
    ) as HTMLButtonElement;
    act(() => {
      closeBtn!.click();
    });
    expect(host.textContent ?? "").not.toContain("待办");

    // 新回合用户消息落账（turn.began 回填真实回合号），引擎没再推 plan —— 也要复活
    act(() => {
      setMessages([...msgsTurn1, { kind: "user", id: "u2", turnId: 2, text: "继续", createdAt: 300 }]);
    });
    expect(host.textContent).toContain("待办");
    expect(host.textContent).toContain("1/2");

    // 同回合内容不变再次关闭 → 保持隐藏不误伤
    const closeBtn2 = Array.from(host.querySelectorAll("button")).find((b) =>
      (b.getAttribute("aria-label") ?? "").includes("隐藏"),
    ) as HTMLButtonElement;
    act(() => {
      closeBtn2!.click();
    });
    expect(useChatStore.getState().planDismissed["s-rail"]).toBe("completed:任务一\npending:任务二@2");
    expect(host.textContent ?? "").not.toContain("待办");
  });

  it("历史遗留裸签名键（无回合分量）不隐藏行条——旧数据最多一次性重现", () => {
    seed("s-rail", msgsTurn1, "running");
    act(() => {
      useChatStore.setState({ planDismissed: { "s-rail": "completed:任务一\npending:任务二" } });
    });
    act(() => {
      root.render(<PlanWidget sessionId="s-rail" />);
    });
    expect(host.textContent).toContain("待办");
  });

  it("Round-4 P1 回归：延迟 bodyRef 计划水合返回空数组 planEntries=[] 时清除占位并收起行条（绝不永久卡在加载中）", async () => {
    const prevCs = window.cyberslots;
    const deferredPlan: PlanMsg = {
      kind: "plan",
      id: "p-empty-def",
      turnId: 1,
      createdAt: 200,
      entries: [],
      bodyRef: { kind: "sidecar-blob", ref: "__inline__", bytes: 12_000 },
    };
    window.cyberslots = {
      ...(prevCs ?? {}),
      sessionMessageBodyGet: vi.fn(async () => ({
        sessionId: "s-rail-empty",
        messageId: "p-empty-def",
        kind: "plan" as const,
        storeRev: 3,
        body: { planEntries: [] },
      })),
    } as typeof window.cyberslots;
    seed("s-rail-empty", [{ kind: "user", id: "u1", turnId: 1, text: "hi", createdAt: 100 }, deferredPlan], "running");
    try {
      await act(async () => {
        root.render(<PlanWidget sessionId="s-rail-empty" />);
        await Promise.resolve();
        await Promise.resolve();
      });
      const updated = useChatStore.getState().ui["s-rail-empty"]?.messages.find((m) => m.id === "p-empty-def");
      expect(updated?.kind === "plan" ? updated.bodyRef : undefined).toBeUndefined();
      expect(host.textContent ?? "").toBe("");
    } finally {
      window.cyberslots = prevCs;
    }
  });

  it("Round-5 P1 回归：延迟 bodyRef 计划水合失败时呈现错误态与重试按钮，点击重试后成功水合", async () => {
    const prevCs = window.cyberslots;
    const deferredPlan: PlanMsg = {
      kind: "plan",
      id: "p-retry-def",
      turnId: 1,
      createdAt: 200,
      entries: [],
      bodyRef: { kind: "sidecar-blob", ref: "__inline__", bytes: 12_000 },
    };
    const fetchSpy = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({
        sessionId: "s-rail-retry",
        messageId: "p-retry-def",
        kind: "plan" as const,
        storeRev: 4,
        body: {
          planEntries: [
            { status: "completed" as const, content: "已完成" },
            { status: "in_progress" as const, content: "进行中" },
          ],
        },
      });
    window.cyberslots = {
      ...(prevCs ?? {}),
      sessionMessageBodyGet: fetchSpy,
    } as typeof window.cyberslots;
    seed("s-rail-retry", [{ kind: "user", id: "u1", turnId: 1, text: "hi", createdAt: 100 }, deferredPlan], "running");
    try {
      await act(async () => {
        root.render(<PlanWidget sessionId="s-rail-retry" />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(host.querySelector("[data-plan-hydrate-error]")).not.toBeNull();
      const retryBtn = host.querySelector("button[data-plan-hydrate-retry]") as HTMLButtonElement | null;
      expect(retryBtn).not.toBeNull();
      await act(async () => {
        retryBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(host.querySelector("[data-plan-hydrate-error]")).toBeNull();
      expect(host.textContent).toContain("1/2");
    } finally {
      window.cyberslots = prevCs;
    }
  });
});
