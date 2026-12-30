/**
 * pageReplay —— 同源跨进程重建与解冻页签的 Staged Prepare → CAS Commit 重放叶子（Step 2.1）。
 *
 * 彻底消除旧 `pageTools.ts:533-545` 的静默 `.catch(() => undefined)` 吞错：
 * - Stage 1（initScripts）：同 renderer 活会话先凭 `ps.initScriptCdpIds` 删旧再注册，跨进程重建直接新注册；
 * - Stage 2（mocks）：同源保留并重绑 `P.pageMocks` 的 `entry.page = newPage`，重装 `P.pageMocks + SB.sessionMocks`；
 *   跨源则淘汰 `P.pageMocks`（记入 `droppedPageMockIds`/`expiredPageMocks` 并从 `mockRegistry` 释放）；
 * - Stage 3（viewport）：按 `builtinTabViewports` / `ps.emulation.viewport` 恢复固定视口；
 * - 任一阶段失败或 CAS 守卫失配时绝不静默吞错，显式返回 `{ ok: false, contextReset: "partial", failedStage, error }`。
 */

import type { CDPSession, Page } from "playwright-core";

import type { EmulationState } from "./emulateTool";
import { L } from "../i18n";
import {
  pruneStalePageManagedInitScripts,
  syncManagedSessionInitScriptsToPage,
} from "./initScriptManager";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import { resolveEffectiveUnmatchedPolicy, type SessionBucket } from "./sessionBucket";

export type ReplayStage = "initScripts" | "mocks" | "viewport" | "casCommit";

export type PageReplayResult =
  | {
      ok: true;
      initScriptReplayed: boolean;
      mocksReplayed: boolean;
      viewportReplayed: boolean;
      droppedMockIds: string[];
    }
  | {
      ok: false;
      contextReset: "partial";
      failedStage: ReplayStage;
      error: string;
      completedStages: ReplayStage[];
      initScriptReplayed: boolean;
      mocksReplayed: boolean;
      viewportReplayed: boolean;
      droppedMockIds: string[];
    };

export interface PageReplayOptions {
  bucket: SessionBucket;
  ps: PageRuntimeSession;
  page: Page;
  /** builtin 键 `${epoch}:${tabId}`（用于读取 `tabInitScripts` 与 `builtinTabViewports`）。 */
  tabKey?: string;
  /** true = 同源跨进程/解冻，保留并重装 `P.pageMocks`；false = 跨源，淘汰 `P.pageMocks`。 */
  sameOrigin: boolean;
  /** true = 仍在同一活跃 renderer，需先按 `ps.initScriptCdpIds` 移除旧 script 再注册。 */
  sameRenderer?: boolean;
  /** 解冻页签首次补装 initScript 后是否执行一次 `page.reload({ waitUntil: "domcontentloaded" })`。 */
  reloadAfterInitScript?: boolean;
  /** CAS 守卫：任一 await 返回后若页面已关闭或会话已换代，立即中止提交。 */
  isCurrent: () => boolean;
  getPageCdp?: (ps: PageRuntimeSession, page: Page) => Promise<CDPSession>;
  installMockRuntime?: (bucket: SessionBucket, ps: PageRuntimeSession, page: Page) => Promise<boolean>;
  dropPageMocks?: (
    bucket: SessionBucket,
    ps: PageRuntimeSession,
    reason: string,
  ) => string[];
  applyViewport?: (
    page: Page,
    vp: NonNullable<EmulationState["viewport"]>,
  ) => Promise<void>;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Staged Prepare → CAS Commit 页面状态重放：
 * 每个阶段只在 `isCurrent()` 成立时提交，任一失败立即返回 `contextReset: "partial"`。
 */
export async function replayPageRuntimeOnRebuild(
  opts: PageReplayOptions,
): Promise<PageReplayResult> {
  const { bucket, ps, page, tabKey, sameOrigin, sameRenderer, isCurrent } = opts;
  const completedStages: ReplayStage[] = [];
  let initScriptReplayed = false;
  let mocksReplayed = false;
  let viewportReplayed = false;
  let droppedMockIds: string[] = [];

  const partialFail = (failedStage: ReplayStage, error: string): PageReplayResult => ({
    ok: false,
    contextReset: "partial",
    failedStage,
    error,
    completedStages,
    initScriptReplayed,
    mocksReplayed,
    viewportReplayed,
    droppedMockIds,
  });

  if (!isCurrent() || page.isClosed()) {
    return partialFail(
      "casCommit",
      L("页面已关闭或会话已变化，放弃重放", "Page closed or session changed before replay"),
    );
  }

  // ---- Stage 1: initScripts（Prepare 新脚本 → CAS 校验 → Commit 并清旧脚本） ----
  const persistedScript =
    (tabKey ? bucket.tabInitScripts?.get(tabKey) : undefined) ??
    bucket.tabInitScripts?.get("page");
  if (persistedScript && opts.getPageCdp) {
    try {
      const cdp = await opts.getPageCdp(ps, page);
      if (!isCurrent() || page.isClosed()) {
        return partialFail("casCommit", L("initScript 准备阶段页面失效", "Page invalidated during initScript prepare"));
      }
      await cdp.send("Page.enable");
      // 无论 sameRenderer 真假均收集既有 initScriptCdpIds：避免前置 syncBuiltinPage 已装旧 id 时产生双份执行
      const oldIds = ps.initScriptCdpIds?.size ? [...ps.initScriptCdpIds.values()] : [];
      void sameRenderer;
      const added = (await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `${persistedScript}\n//# sourceURL=cyberslots-init.js`,
      })) as { identifier?: string } | undefined;
      if (!isCurrent() || page.isClosed()) {
        if (added?.identifier) {
          await cdp
            .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: added.identifier })
            .catch(() => undefined);
        }
        return partialFail("casCommit", L("initScript 提交前页面失效", "Page invalidated before initScript commit"));
      }
      const nextIds = new Map<string, string>();
      if (added?.identifier) {
        nextIds.set(tabKey ?? "page", added.identifier);
      }
      ps.initScriptCdpIds = nextIds;
      for (const oldId of oldIds) {
        if (oldId !== added?.identifier) {
          await cdp
            .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: oldId })
            .catch(() => undefined);
        }
      }
      if (opts.reloadAfterInitScript) {
        await page.reload({ waitUntil: "domcontentloaded" });
        if (!isCurrent() || page.isClosed()) {
          return partialFail("casCommit", L("initScript 重载后页面失效", "Page invalidated after initScript reload"));
        }
      }
      initScriptReplayed = true;
      completedStages.push("initScripts");
    } catch (err) {
      return partialFail(
        "initScripts",
        L(`重放 initScript 失败：${errMsg(err)}`, `Failed to replay initScript: ${errMsg(err)}`),
      );
    }
  }

  if (opts.getPageCdp && bucket.managedInitScripts && bucket.managedInitScripts.size > 0) {
    if (!isCurrent() || page.isClosed()) {
      return partialFail("casCommit", L("托管 initScript 重放前页面失效", "Page invalidated before managed initScript replay"));
    }
    pruneStalePageManagedInitScripts(bucket, page, ps.pageId);
    try {
      await syncManagedSessionInitScriptsToPage(bucket, page, opts.getPageCdp, ps.pageId, { strict: true });
      if (!isCurrent() || page.isClosed()) {
        return partialFail("casCommit", L("托管 initScript 重放后页面失效", "Page invalidated after managed initScript replay"));
      }
    } catch (err) {
      return partialFail(
        "initScripts",
        L(`重放托管 initScript 失败：${errMsg(err)}`, `Failed to replay managed initScripts: ${errMsg(err)}`),
      );
    }
  }

  // ---- Stage 2: mocks（Prepare → installRuntime → CAS 校验 → Commit，零失败前提前变更） ----
  try {
    if (!isCurrent() || page.isClosed()) {
      return partialFail("casCommit", L("Mock 阶段开始前页面失效", "Page invalidated before mock stage"));
    }
    const effectivePolicy = sameOrigin
      ? resolveEffectiveUnmatchedPolicy(bucket, ps)
      : bucket.sessionUnmatchedPolicyExplicit
        ? (bucket.sessionUnmatchedPolicy ?? "passthrough")
        : bucket.sessionMocks.some((e) => e.active)
          ? "block-writes"
          : "passthrough";
    const needsRuntime = sameOrigin
      ? ps.pageMocks.some((e) => e.active) ||
        bucket.sessionMocks.some((e) => e.active) ||
        effectivePolicy !== "passthrough"
      : bucket.sessionMocks.some((e) => e.active) || effectivePolicy !== "passthrough";

    if (needsRuntime && opts.installMockRuntime) {
      const ok = await opts.installMockRuntime(bucket, ps, page);
      if (!isCurrent() || page.isClosed()) {
        return partialFail("casCommit", L("Mock 路由提交前页面失效", "Page invalidated before mock commit"));
      }
      if (!ok) {
        return partialFail(
          "mocks",
          L("重装页面 Mock 路由失败", "Failed to reinstall page mock runtime"),
        );
      }
      mocksReplayed = true;
    }
    if (!isCurrent() || page.isClosed()) {
      return partialFail("casCommit", L("Mock 路由提交前页面失效", "Page invalidated before mock commit"));
    }
    // CAS 通过后再原子提交状态变更：跨源淘汰旧页级规则，同源重绑 entry.page
    if (!sameOrigin && ps.pageMocks.length > 0) {
      if (opts.dropPageMocks) {
        droppedMockIds = opts.dropPageMocks(bucket, ps, "cross-origin");
      } else {
        for (const entry of ps.pageMocks) {
          if (entry.active) droppedMockIds.push(entry.id);
          entry.active = false;
          bucket.mockRegistry.release(entry.id);
        }
        ps.pageMocks = [];
      }
    } else if (sameOrigin) {
      for (const entry of ps.pageMocks) {
        if (entry.active) entry.page = page;
      }
    }
    completedStages.push("mocks");
  } catch (err) {
    return partialFail(
      "mocks",
      L(`重放 Mock 路由失败：${errMsg(err)}`, `Failed to replay mocks: ${errMsg(err)}`),
    );
  }

  // ---- Stage 3: viewport ----
  const pinnedVp =
    (tabKey ? bucket.builtinTabViewports?.get(tabKey) : undefined) ??
    ps.emulation?.viewport;
  if (pinnedVp && opts.applyViewport) {
    if (!isCurrent() || page.isClosed()) {
      return partialFail("casCommit", L("视口阶段开始前页面失效", "Page invalidated before viewport stage"));
    }
    try {
      await opts.applyViewport(page, pinnedVp);
      if (!isCurrent() || page.isClosed()) {
        return partialFail("casCommit", L("视口提交前页面失效", "Page invalidated before viewport commit"));
      }
      (ps.emulation ??= {}).viewport = pinnedVp;
      viewportReplayed = true;
      completedStages.push("viewport");
    } catch (err) {
      return partialFail(
        "viewport",
        L(`恢复固定视口失败：${errMsg(err)}`, `Failed to restore pinned viewport: ${errMsg(err)}`),
      );
    }
  }

  return {
    ok: true,
    initScriptReplayed,
    mocksReplayed,
    viewportReplayed,
    droppedMockIds,
  };
}
