/**
 * TaskRunner 树形并发调度器单测（Step 2.3）。
 */

import { describe, expect, it, vi } from "vitest";

import { TaskRunner } from "./taskRunner";

describe("TaskRunner 树形并发调度器", () => {
  it("同会话不同 pageId 真正并行，同 pageId 严格 FIFO 串行", async () => {
    const runner = new TaskRunner();
    const events: string[] = [];
    let releaseA1!: () => void;
    let releaseB1!: () => void;

    const a1 = runner.runOnPage("s1", () => "pA", async () => {
      events.push("start:A1");
      await new Promise<void>((r) => { releaseA1 = r; });
      events.push("end:A1");
      return "A1";
    });
    const b1 = runner.runOnPage("s1", () => "pB", async () => {
      events.push("start:B1");
      await new Promise<void>((r) => { releaseB1 = r; });
      events.push("end:B1");
      return "B1";
    });
    const a2 = runner.runOnPage("s1", () => "pA", async () => {
      events.push("start:A2");
      events.push("end:A2");
      return "A2";
    });

    await vi.waitFor(() => expect(events).toContain("start:A1"));
    await vi.waitFor(() => expect(events).toContain("start:B1"));
    // A1 与 B1 同时在途，但 A2 必须排在 A1 后
    expect(events).not.toContain("start:A2");
    expect(runner.hasSessionLock("s1")).toBe(true);

    releaseB1();
    await expect(b1).resolves.toBe("B1");
    expect(events).not.toContain("start:A2");

    releaseA1();
    await expect(a1).resolves.toBe("A1");
    await expect(a2).resolves.toBe("A2");
    expect(events.indexOf("end:A1")).toBeLessThan(events.indexOf("start:A2"));
    await vi.waitFor(() => expect(runner.sessionLockCount()).toBe(0));
    expect(runner.activeSessionIds()).toEqual([]);
  });

  it("写者优先 + 省略 pageId 先取读锁再读最新 selectedPageId（消除 select_page 竞态）", async () => {
    const runner = new TaskRunner();
    let selectedPageId = "pA";
    const observed: string[] = [];
    let releaseSelect!: () => void;

    const selectTask = runner.runSessionExclusive("s1", async () => {
      observed.push("select:start");
      await new Promise<void>((r) => { releaseSelect = r; });
      selectedPageId = "pB";
      observed.push("select:end");
    });

    const pageTask = runner.runOnPage(
      "s1",
      () => selectedPageId,
      async () => {
        observed.push(`page:${selectedPageId}`);
        return selectedPageId;
      },
    );

    await vi.waitFor(() => expect(observed).toEqual(["select:start"]));
    releaseSelect();
    await selectTask;
    await expect(pageTask).resolves.toBe("pB");
    expect(observed).toEqual(["select:start", "select:end", "page:pB"]);
  });

  it("排他写等待活跃读者终态，且新普通读者不得饿死已排队写者", async () => {
    const runner = new TaskRunner();
    const log: string[] = [];
    let releaseReader1!: () => void;
    let releaseWriter!: () => void;

    const r1 = runner.runOnPage("s1", () => "pA", async () => {
      log.push("r1:start");
      await new Promise<void>((r) => { releaseReader1 = r; });
      log.push("r1:end");
    });
    await vi.waitFor(() => expect(log).toEqual(["r1:start"]));

    const w = runner.runSessionExclusive("s1", async () => {
      log.push("w:start");
      await new Promise<void>((r) => { releaseWriter = r; });
      log.push("w:end");
    });
    const r2 = runner.runOnPage("s1", () => "pB", async () => {
      log.push("r2:start");
      log.push("r2:end");
    });

    // 写者排队中，r2 即使在不同页也不得插队到写者前面
    await Promise.resolve();
    await Promise.resolve();
    expect(log).toEqual(["r1:start"]);

    releaseReader1();
    await r1;
    await vi.waitFor(() => expect(log).toContain("w:start"));
    expect(log).not.toContain("r2:start");

    releaseWriter();
    await w;
    await r2;
    expect(log).toEqual(["r1:start", "r1:end", "w:start", "w:end", "r2:start", "r2:end"]);
  });

  it("runDialogRescue 绕过 pendingWriters 与 pageQueues 立即执行，彻底消除 click->alert + queued close_page 死锁", async () => {
    const runner = new TaskRunner();
    const log: string[] = [];
    let unblockClick!: () => void;

    // 1. click 在 pA 上持读锁 + pA 队列，被 alert 阻塞
    const click = runner.runOnPage("s1", () => "pA", async () => {
      log.push("click:start");
      await new Promise<void>((r) => { unblockClick = r; });
      log.push("click:end");
    });
    await vi.waitFor(() => expect(log).toEqual(["click:start"]));

    // 2. close_page 排进 pendingWriters 等 click 结束
    const close = runner.runSessionExclusive("s1", async () => {
      log.push("close:run");
    });

    // 3. handle_dialog 走 runDialogRescue：绕过 close_page 与 pA 队列立即执行 Phase 1
    const rescue = runner.runDialogRescue("s1", async () => {
      log.push("rescue:phase1");
      return "dismissed";
    });
    await expect(rescue).resolves.toBe("dismissed");
    expect(log).toEqual(["click:start", "rescue:phase1"]);

    // 解除 click 后，close_page 顺利获锁执行
    unblockClick();
    await click;
    await close;
    expect(log).toEqual(["click:start", "rescue:phase1", "click:end", "close:run"]);
    await runner.waitForSessionIdle("s1");
    expect(runner.sessionLockCount()).toBe(0);
  });

  it("活跃写者释放后，排队的 pendingRescue 必须优先于 pendingWriters 唤醒", async () => {
    const runner = new TaskRunner();
    const order: string[] = [];
    let releaseW1!: () => void;

    const w1 = runner.runSessionExclusive("s1", async () => {
      order.push("w1:start");
      await new Promise<void>((r) => { releaseW1 = r; });
      order.push("w1:end");
    });
    await vi.waitFor(() => expect(order).toEqual(["w1:start"]));

    // w2 先入 pendingWriters，rescue 后入 pendingRescue
    const w2 = runner.runSessionExclusive("s1", async () => {
      order.push("w2:run");
    });
    const rescue = runner.runDialogRescue("s1", async () => {
      order.push("rescue:run");
    });

    releaseW1();
    await Promise.all([w1, w2, rescue]);
    expect(order).toEqual(["w1:start", "w1:end", "rescue:run", "w2:run"]);
  });

  it("排队期间 abort 立即拒绝且绝不执行 fn；actionSettled=true 后 abort 不覆写结果", async () => {
    const runner = new TaskRunner();
    let releaseFirst!: () => void;
    const first = runner.runSessionExclusive("s1", () => new Promise<void>((r) => { releaseFirst = r; }));

    const ctlQueued = new AbortController();
    const skipped = vi.fn(async () => "never");
    const queued = runner.runOnPage("s1", () => "pA", skipped, ctlQueued.signal);
    ctlQueued.abort();
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });
    releaseFirst();
    await first;
    expect(skipped).not.toHaveBeenCalled();

    const ctlSettled = new AbortController();
    const hook = { actionSettled: false };
    let finishAfter!: () => void;
    const settledWork = runner.runOnPage(
      "s1",
      () => "pA",
      async () => {
        hook.actionSettled = true;
        await new Promise<void>((r) => { finishAfter = r; });
        return "preserved";
      },
      ctlSettled.signal,
      hook,
    );
    await vi.waitFor(() => expect(finishAfter).toBeTypeOf("function"));
    ctlSettled.abort();
    finishAfter();
    await expect(settledWork).resolves.toBe("preserved");
    await runner.waitForSessionIdle("s1");
    expect(runner.sessionLockCount()).toBe(0);
  });

  it("runHostExclusive 与多会话任务互斥，且 runDialogRescue 可绕过排队的宿主写锁防死锁", async () => {
    const runner = new TaskRunner();
    const events: string[] = [];
    let releaseS1!: () => void;
    let releaseS2!: () => void;

    const t1 = runner.runOnPage("s1", () => "pA", async () => {
      events.push("s1:start");
      await new Promise<void>((r) => { releaseS1 = r; });
      events.push("s1:end");
    });
    const t2 = runner.runOnPage("s2", () => "pB", async () => {
      events.push("s2:start");
      await new Promise<void>((r) => { releaseS2 = r; });
      events.push("s2:end");
    });
    await vi.waitFor(() => expect(events).toEqual(["s1:start", "s2:start"]));

    let hostEntered = false;
    const hostSwitch = runner.runHostExclusive(async () => {
      hostEntered = true;
      events.push("host:run");
    });
    const t3 = runner.runOnPage("s3", () => "pC", async () => {
      events.push("s3:run");
    });
    await Promise.resolve();
    expect(hostEntered).toBe(false);

    // 宿主写锁排队期间，dialog rescue 仍必须立即绕过并放行
    const rescue = runner.runDialogRescue("s1", async () => {
      events.push("rescue:run");
      releaseS1();
    });
    await rescue;
    expect(events).toContain("rescue:run");
    expect(hostEntered).toBe(false);

    releaseS2();
    await Promise.all([t1, t2, hostSwitch, t3]);
    expect(events.indexOf("s1:end")).toBeLessThan(events.indexOf("host:run"));
    expect(events.indexOf("s2:end")).toBeLessThan(events.indexOf("host:run"));
    expect(events.indexOf("host:run")).toBeLessThan(events.indexOf("s3:run"));
  });

  it("runOnPage 的 resolvePageKey 抛错必须同时释放会话读锁与宿主读锁；clearSession 保留在途槽位直至归零", async () => {
    const runner = new TaskRunner();
    await expect(
      runner.runOnPage("s1", () => {
        throw new Error("boom");
      }, async () => "never"),
    ).rejects.toThrow("boom");
    expect(runner.sessionLockCount()).toBe(0);
    await expect(runner.runHostExclusive(async () => "host-ok")).resolves.toBe("host-ok");

    // clearSession 在任务在途时：立即拒绝排队等待者，但复用同 sessionId 的新任务必须串行等待旧任务结束
    const order: string[] = [];
    let releaseOld!: () => void;
    const oldTask = runner.runSessionExclusive("s-reuse", async () => {
      order.push("old:start");
      await new Promise<void>((r) => { releaseOld = r; });
      order.push("old:end");
    });
    await vi.waitFor(() => expect(order).toEqual(["old:start"]));

    const queuedTask = runner.runSessionExclusive("s-reuse", async () => {
      order.push("queued:should-not-run");
    });
    runner.clearSession("s-reuse");
    await expect(queuedTask).rejects.toMatchObject({ name: "AbortError" });

    const newTask = runner.runSessionExclusive("s-reuse", async () => {
      order.push("new:run");
    });
    await Promise.resolve();
    expect(order).toEqual(["old:start"]);

    releaseOld();
    await Promise.all([oldTask, newTask]);
    expect(order).toEqual(["old:start", "old:end", "new:run"]);
    expect(runner.sessionLockCount()).toBe(0);
  });
});
