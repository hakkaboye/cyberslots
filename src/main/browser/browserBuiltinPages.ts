/**
 * browserBuiltinPages —— BrowserService 内置浏览器（builtin）多页桶解析、
 * 视口覆盖、CDP 目标探测与页面绑定叶子模块。
 *
 * 从 BrowserService.ts 拆出（契约 452），通过 BrowserBuiltinPagesHost 端口接收
 * 宿主状态与晚绑定回调（含 syncBuiltinPage / setBuiltinActionPage 等可测接缝）。
 */

import type { BrowserContext, CDPSession, Page } from "playwright-core";

import { WEB_AGENT_DEFAULT_VIEWPORT } from "@shared/webBrowser";
import { L } from "../i18n";
import { log } from "../log/logger";
import { sleep, withTimeout } from "../util/async";
import { BUILTIN_CDP_PROBE_TIMEOUT_MS } from "./browserDomTools";
import {
  clearAgentTabClosed,
  filterUnclaimedBuiltinTargets,
  formatBuiltinNewPageError,
  isAgentTabClosed,
  isBuiltinTabClaimedByOther,
  isHistoryNavTool,
  prefersAgentTabOnFirstBind,
} from "./builtinTargetPlan";
import type { BrowserHostLike } from "./hostTypes";
import { resolvePageDriver } from "./pageDriver";
import { recordCoverageLost, resumePendingCoverageIfSameOrigin } from "./coverageMigration";
import { dropPageScopedMocks, rebindMockStateOnPageChange, syncSessionMockRoutesToPage } from "./mockTools";
import type { PageLedger, PageTargetCache } from "./pageIdentity";
import type { BuiltinPageMeta } from "./pageRef";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import type { SessionBucket } from "./sessionBucket";
import { clearSnapshotBoxes, clearSnapshotCaches } from "./pageRuntime";
import { originKeyOfUrl } from "./snapshotWire";
import {
  getPinnedPageViewport,
  setPinnedPageViewport,
  syncEmulationViewportForPage,
} from "./pageRuntime";
import type { SessionGate } from "./sessionGate";

const APP_ATTACH_WAIT_MS = 5_000;
const APP_ATTACH_POLL_MS = 250;
const BUILTIN_CDP_DETACH_TIMEOUT_MS = 250;

/** 内置连接级单飞协调器：按 targetCache 维度串行化 syncBuiltinPage / findBuiltinPage 与 targetCache 读写。 */
const builtinConnLocks = new WeakMap<PageTargetCache, Promise<void>>();

async function withBuiltinConnCoord<T>(
  cache: PageTargetCache,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = builtinConnLocks.get(cache) ?? Promise.resolve();
  const task = prev.then(fn);
  const tail = task.then(
    () => undefined,
    () => undefined,
  );
  builtinConnLocks.set(cache, tail);
  void tail.then(() => {
    if (builtinConnLocks.get(cache) === tail) builtinConnLocks.delete(cache);
  });
  return task;
}

/** 内置模式页面解析策略：create = 工具动作可静默建后台页；reuse = 观测旁路只复用已有页。 */
export type BuiltinBackgroundMode = "create" | "reuse";

export interface BuiltinSessionIntent {
  toolName?: string;
  args?: Record<string, unknown>;
  carryUrl?: string;
}

export interface BrowserBuiltinPagesHost {
  readonly host: BrowserHostLike;
  readonly pages: Map<string, SessionBucket>;
  readonly ledger: PageLedger;
  readonly targetCache: PageTargetCache;
  readonly sessionGate: SessionGate;
  readonly agentTabs: boolean;
  readonly builtinTabEnsureTimeoutMs: number;
  readonly toolTimeoutMs: number;
  getSessionRoot: (sessionId: string) => string;
  context: () => BrowserContext;
  sessionCurrent: (sessionId: string, ref: SessionBucket, epoch: number) => boolean;
  staleSessionError: () => Error;
  syncBuiltinPage: (
    sessionId: string,
    ref: SessionBucket,
    targetId: string,
  ) => Promise<Page | undefined>;
  setBuiltinActionPage: (sessionId: string, ref: SessionBucket, page: Page) => void;
  dropPageCdp: (ps: PageRuntimeSession | undefined) => Promise<void>;
  getPageCdp: (ps: PageRuntimeSession, page: Page) => Promise<CDPSession>;
  refreshPageInfo: (ps: PageRuntimeSession, page: Page) => Promise<void>;
  gotoResolvingLostLifecycle: (
    page: Page,
    url: string,
    timeout: number,
  ) => Promise<void>;
  settleDomQuiet: (page: Page) => Promise<void>;
  onPageGone: (sessionId: string, ref: SessionBucket, page: Page) => void;
}

/** builtin 目标解析与绑定：统一消费 planBuiltinTarget，支持后台 1080p agent tab 与可见用户 tab 分流。
 *  reuse 只复用已有页，create 才允许新建 agent tab。 */
export function builtinSessionPageImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: SessionBucket,
  backgroundMode: BuiltinBackgroundMode,
  intent?: BuiltinSessionIntent,
): Promise<Page> {
  if (!ref.creatingInitialPage) {
    const epoch = h.sessionGate.epochOf(sessionId);
    ref.creatingInitialPage = (async () => {
      const driver = resolvePageDriver(h.host);
      if (!driver.isBuiltin) throw new Error(L("宿主非内置浏览器模式", "Host is not in built-in browser mode"));
      const curActive = ref.activePage();
      const live = curActive && !curActive.isClosed() ? curActive : undefined;
      const boundMeta = live ? ref.builtinPageMeta.get(live) : undefined;
      const rawTargets = driver.listTabs(sessionId);
      // 宿主未暴露任何目标集（CDP 桥未就绪 / 单页模式）且桶内已有活页、无 meta 时沿用该页：
      // 此时没有任何 (epoch, tabId, targetId) 身份可复核，任何规划（含 createAgent）都会
      // 丢掉「面板可见时复用当前活动页」的既有语义 → 保持旧单页兼容路径。
      if (rawTargets.length === 0 && live && !boundMeta) return live;

      const { targets, claimedOtherUser } = filterUnclaimedBuiltinTargets(rawTargets, (t) =>
        isBuiltinTabClaimedByOther(h.ledger, h.pages, sessionId, t),
      );
      const viewReady = driver.viewReady(sessionId);
      const plan = driver.planTarget({
        agentTabs: h.agentTabs,
        toolName: intent?.toolName,
        args: intent?.args,
        viewReady,
        targets,
        boundMeta,
        boundUrl: live ? live.url() : undefined,
        userTabExplicit: ref.userTabExplicit,
        agentTabClosed: isAgentTabClosed(ref),
        backgroundMode,
      });

      if (plan.kind === "none") {
        if (isHistoryNavTool(intent?.toolName)) {
          const msg = L(
            "PAGE_RESET: 当前会话没有可刷新或导航的活动标签页（原页面可能已关闭、断连或因回合结束被回收）；请先调用 list_pages / select_page，或使用 navigate_page / new_page 打开页面",
            "PAGE_RESET: No active tab is available for reload/history navigation (the previous page may have been closed, disconnected, or recycled after a turn reset); call list_pages / select_page or open a page with navigate_page / new_page first",
          );
          throw new Error(
            JSON.stringify({
              ok: false,
              errorCode: "PAGE_RESET",
              lifecycleState: "recycled-or-closed",
              statePreserved: false,
              reason: isAgentTabClosed(ref) ? "turn-ended-or-closed" : "no-active-page",
              error: msg,
              hint: L(
                "如需跨回合保留后台页签与注入状态，请在 new_page 传入 keepAlive:true，或用 navigate_page / new_page 重建后重放 initScript。",
                "To preserve background agent tabs across turns, pass keepAlive:true to new_page, or rebuild with navigate_page / new_page.",
              ),
            }),
          );
        }
        throw new Error(
          L(
            "内置浏览器面板未展开，且该会话没有后台页面可观测",
            "Built-in browser panel is collapsed and no background page is observable for this session",
          ),
        );
      }

      const root = h.getSessionRoot(sessionId);
      const carryUrl =
        (plan.kind === "existing" || plan.kind === "createAgent" ? plan.carryUrl : undefined) ??
        intent?.carryUrl ??
        (plan.kind === "createAgent" &&
        claimedOtherUser?.url &&
        !prefersAgentTabOnFirstBind(intent?.toolName, intent?.args)
          ? claimedOtherUser.url
          : undefined);
      let page: Page | undefined;
      let createdTabId: string | undefined;

      if (plan.kind === "existing") {
        if (plan.reuseBound && live) {
          if (!viewReady && boundMeta?.owner === "user" && ref.userTabExplicit && !getPinnedPageViewport(ref, live)) {
            const lastVp = driver.lastKnownViewport(sessionId);
            applyBuiltinBackgroundViewportImpl(h, sessionId, ref, live, {
              width: lastVp?.width ?? WEB_AGENT_DEFAULT_VIEWPORT.width,
              height: lastVp?.height ?? WEB_AGENT_DEFAULT_VIEWPORT.height,
              pinned: true,
            });
          }
          page = live;
        } else {
          page = await h.syncBuiltinPage(sessionId, ref, plan.target.targetId);
          if (!page) {
            if (backgroundMode === "reuse" || plan.target.owner === "user") {
              throw new Error(
                plan.target.owner === "agent"
                  ? L(
                      "内置浏览器后台页面接入超时（CDP 桥未暴露该目标）",
                      "Timed out attaching to built-in browser background page (target not exposed by CDP bridge)",
                    )
                  : L(
                      "内置浏览器标签页接入超时（CDP 桥未暴露该目标）",
                      "Timed out attaching to built-in browser tab (target not exposed by CDP bridge)",
                    ),
              );
            }
          } else {
            if (ref.activePage() !== page) h.setBuiltinActionPage(sessionId, ref, page);
            await syncSessionMockRoutesToPage(ref, page);
            const meta = ref.builtinPageMeta.get(page);
            if (meta?.owner === "agent") {
              const pinnedVp = getPinnedPageViewport(ref, page);
              applyBuiltinBackgroundViewportImpl(
                h,
                sessionId,
                ref,
                page,
                pinnedVp ? { ...pinnedVp, pinned: true } : undefined,
              );
              await carryBuiltinBackgroundUrlImpl(h, sessionId, ref, page, carryUrl);
            }
          }
        }
      } else if (plan.kind === "legacyVisible") {
        page = await ensureBuiltinVisiblePageImpl(h, sessionId, ref, root);
        if (ref.activePage() !== page) h.setBuiltinActionPage(sessionId, ref, page);
        await syncSessionMockRoutesToPage(ref, page);
      }

      if (!page) {
        const created = await driver.newTabWithCleanup(
          sessionId,
          root,
          h.builtinTabEnsureTimeoutMs,
          L(
            "内置浏览器后台标签页创建超时（agentNewTab 未在预算内返回）",
            "Timed out creating built-in browser background tab (agentNewTab did not return in time)",
          ),
        );
        if (!created) {
          throw new Error(formatBuiltinNewPageError(driver.tabQuota(sessionId)));
        }
        createdTabId = created.tabId;
        page = await h.syncBuiltinPage(sessionId, ref, created.targetId);
        if (!page) {
          await driver.closeTab(sessionId, created.tabId);
          throw new Error(
            L(
              "内置浏览器后台标签页接入超时（CDP 桥未暴露该目标）",
              "Timed out attaching to built-in browser background tab (target not exposed by CDP bridge)",
            ),
          );
        }
        if (ref.activePage() !== page) h.setBuiltinActionPage(sessionId, ref, page);
        await syncSessionMockRoutesToPage(ref, page);
        applyBuiltinBackgroundViewportImpl(h, sessionId, ref, page);
        await carryBuiltinBackgroundUrlImpl(h, sessionId, ref, page, carryUrl);
        log.info("browser", "builtin background page ready", { sessionId, reused: false });
      } else if (plan.kind === "existing" && !plan.reuseBound && ref.builtinPageMeta.get(page)?.owner === "agent") {
        log.info("browser", "builtin background page ready", { sessionId, reused: true });
      }

      if (!h.sessionCurrent(sessionId, ref, epoch)) {
        // 只回收本 attempt 新建的 tab，绝不清掉新回合已经接管的 tab。
        if (createdTabId) await driver.closeTab(sessionId, createdTabId);
        throw h.staleSessionError();
      }
      return page;
    })().finally(() => {
      ref.creatingInitialPage = undefined;
    });
  }
  return ref.creatingInitialPage;
}

/** 面板可见路径：确保该会话的活动（用户正在看的）tab 就位后接入。 */
async function ensureBuiltinVisiblePageImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: SessionBucket,
  root: string,
): Promise<Page> {
  const driver = resolvePageDriver(h.host);
  if (!driver.isBuiltin) throw new Error(L("宿主非内置浏览器模式", "Host is not in built-in browser mode"));
  const ensured = await withTimeout(
    driver.ensureAgentTab(sessionId, root),
    h.builtinTabEnsureTimeoutMs,
    L(
      "内置浏览器标签页接入超时（ensureAgentTab 未在预算内返回）",
      "Timed out attaching to built-in browser tab (ensureAgentTab did not return in time)",
    ),
  );
  if (!ensured) throw new Error(L("内置浏览器没有可用标签页（建组失败）", "No built-in browser tab available (failed to create tab group)"));
  const page = await h.syncBuiltinPage(sessionId, ref, ensured.targetId);
  if (page) return page;
  throw new Error(
    L(
      "内置浏览器标签页接入超时（CDP 桥未暴露该目标）",
      "Timed out attaching to built-in browser tab (target not exposed by CDP bridge)",
    ),
  );
}

/** 后台 agent 页判定：内置模式下动作页是 agent tab 且当前不在可视活动位。 */
export function isBackgroundAgentPageImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: SessionBucket | PageRuntimeSession,
  page: Page,
): boolean {
  const driver = resolvePageDriver(h.host);
  if (!driver.isBuiltin) return false;
  const bucket = "pageSessions" in ref ? ref : ref.bucket;
  const meta = bucket.builtinPageMeta.get(page);
  if (!meta || meta.owner !== "agent") return false;
  const live = driver
    .listTabs(sessionId)
    .find((t) => t.targetId === meta.targetId);
  const isVisible = live ? (live.visible ?? (live.active && driver.viewReady(sessionId))) : false;
  return !isVisible;
}

function isHiddenBuiltinTab(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  meta: BuiltinPageMeta,
): boolean {
  const driver = resolvePageDriver(h.host);
  if (!driver.isBuiltin) return false;
  const live = driver.listTabs(sessionId).find((t) => t.targetId === meta.targetId);
  const isVisible = live ? (live.visible ?? (live.active && driver.viewReady(sessionId))) : false;
  return !isVisible;
}

/** 后台隐藏页聚焦仿真确保完成（500ms 有界，绝不调用 Page.bringToFront / focus: true）。 */
export async function awaitBuiltinFocusEmulationImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: SessionBucket | PageRuntimeSession,
  page: Page,
): Promise<void> {
  if (!resolvePageDriver(h.host).isBuiltin) return;
  const bucket = "pageSessions" in ref ? ref : ref.bucket;
  const ps = "pageSessions" in ref ? ref.ensurePageSession(page) : ref;
  const meta = bucket.builtinPageMeta.get(page);
  if (!meta || ps.emulation?.emulateFocus === false) return;
  if (meta.owner !== "agent" && !bucket.userTabExplicit) return;
  if (!isHiddenBuiltinTab(h, sessionId, meta)) return;
  await withTimeout(
    h
      .getPageCdp(ps, page)
      .then((cdp) => cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true })),
    500,
    "",
  ).catch(() => undefined);
}

/** 后台 agent 页虚拟视口：0×0 WCV 下给页面正常布局视口；meta 缺失时静默跳过。 */
export function applyBuiltinBackgroundViewportImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: SessionBucket | PageRuntimeSession,
  page: Page,
  opts?: {
    width?: number;
    height?: number;
    deviceScaleFactor?: number;
    mobile?: boolean;
    pinned?: boolean;
  },
): void {
  const driver = resolvePageDriver(h.host);
  if (!driver.isBuiltin) return;
  const bucket = "pageSessions" in ref ? ref : ref.bucket;
  const ps = "pageSessions" in ref ? ref.ensurePageSession(page) : ref;
  const meta = bucket.builtinPageMeta.get(page);
  if (!meta) return;
  const width = opts?.width ?? WEB_AGENT_DEFAULT_VIEWPORT.width;
  const height = opts?.height ?? WEB_AGENT_DEFAULT_VIEWPORT.height;
  const hasExtra =
    opts?.deviceScaleFactor !== undefined ||
    opts?.mobile !== undefined ||
    opts?.pinned !== undefined;
  if (hasExtra) {
    driver.setBackgroundViewport(sessionId, meta.tabId, width, height, {
      ...(opts?.deviceScaleFactor !== undefined ? { deviceScaleFactor: opts.deviceScaleFactor } : {}),
      ...(opts?.mobile !== undefined ? { mobile: opts.mobile } : {}),
      ...(opts?.pinned !== undefined ? { pinned: opts.pinned } : {}),
    });
  } else {
    driver.setBackgroundViewport(sessionId, meta.tabId, width, height);
  }
  if (
    (meta.owner === "agent" || (bucket.userTabExplicit && isHiddenBuiltinTab(h, sessionId, meta))) &&
    ps.emulation?.emulateFocus !== false
  ) {
    void h.getPageCdp(ps, page)
      .then((cdp) =>
        withTimeout(cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }), 500, ""),
      )
      .catch(() => undefined);
  }
}

/** 显式设置当前页逻辑视口（builtin 走 enableDeviceEmulation + CDP；browser 走 setViewportSize + CDP）。 */
export async function setPageViewportImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: SessionBucket | PageRuntimeSession,
  page: Page,
  opts: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean },
): Promise<void> {
  const bucket = "pageSessions" in ref ? ref : ref.bucket;
  const ps = "pageSessions" in ref ? ref.ensurePageSession(page) : ref;
  const width = Math.max(1, Math.min(4096, Math.round(opts.width)));
  const height = Math.max(1, Math.min(4096, Math.round(opts.height)));
  const dsf = opts.deviceScaleFactor ?? 1;
  const mobile = opts.mobile ?? false;
  // 视口/DPR 改变使既有截图像素→CSS 缩放基准失效；清空以防后续 space:"shot" 错算。
  ps.shotScale = undefined;
  ps.shotClipMap = undefined;
  ps.lastScreenshotProvenanceRecord = undefined;
  ps.screenshot = undefined;
  ps.screenshotUrl = undefined;
  ps.screenshotAt = 0;
  clearSnapshotBoxes(ps);
  let applied = false;
  if (resolvePageDriver(h.host).isBuiltin && bucket.builtinPageMeta.get(page)) {
    applyBuiltinBackgroundViewportImpl(h, sessionId, ps, page, {
      width,
      height,
      deviceScaleFactor: dsf,
      mobile,
      pinned: true,
    });
    applied = true;
  } else {
    try {
      await page.setViewportSize({ width, height });
      applied = true;
    } catch {
      /* 继续尝试 CDP 覆盖 */
    }
  }
  const cdp = await h.getPageCdp(ps, page).catch(() => undefined);
  if (cdp) {
    const cdpOk = await cdp
      .send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: dsf,
        mobile,
        screenWidth: width,
        screenHeight: height,
      })
      .then(() => true)
      .catch(() => false);
    if (cdpOk) applied = true;
  }
  if (!applied) {
    throw new Error(
      L(
        "设置视口失败（页面可能正处于导航或 CDP 未就绪）",
        "Failed to set viewport (page may be navigating or CDP not ready)",
      ),
    );
  }
}

/** 面板中途收起的后台交接：仅当后台页仍是空白页时把原 URL 带过去续跑。 */
async function carryBuiltinBackgroundUrlImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: SessionBucket,
  page: Page,
  carryUrl: string | undefined,
): Promise<void> {
  if (!carryUrl || !/^https?:\/\//i.test(carryUrl)) return;
  const current = page.url();
  if (current && current !== "about:blank") return;
  try {
    await h.gotoResolvingLostLifecycle(page, carryUrl, h.toolTimeoutMs);
    await h.settleDomQuiet(page);
    await h.refreshPageInfo(ref.ensurePageSession(page), page);
  } catch {
    log.warn("browser", "builtin background handoff navigation failed", {
      sessionId,
    });
  }
}

const replayedInitScriptPages = new WeakSet<Page>();

/** 若该 builtin 标签页登记了持久化 initScript，则在跨进程重建的全新 Page 上自动重装。 */
export async function replayPersistedInitScriptForPage(
  h: Pick<BrowserBuiltinPagesHost, "getPageCdp">,
  ref: SessionBucket,
  page: Page,
): Promise<boolean> {
  const meta = ref.builtinPageMeta.get(page);
  const key = meta ? `${meta.epoch}:${meta.tabId}` : "page";
  const script = ref.tabInitScripts?.get(key);
  if (!script || replayedInitScriptPages.has(page)) return false;
  replayedInitScriptPages.add(page);
  try {
    const ps = ref.ensurePageSession(page);
    const cdp = await h.getPageCdp(ps, page);
    await cdp.send("Page.enable").catch(() => undefined);
    const added = (await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `${script}\n//# sourceURL=cyberslots-init.js`,
    })) as { identifier?: string } | undefined;
    if (added?.identifier) {
      (ps.initScriptCdpIds ??= new Map()).set(key, added.identifier);
    }
    return true;
  } catch {
    replayedInitScriptPages.delete(page);
    return false;
  }
}

/** 同步桥目标到 builtin 多页桶，并返回目标 Page（找不到时可 mount zero-bounds 降级后重试一次）。 */
export async function syncBuiltinPageImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: SessionBucket,
  targetId: string,
  opts?: { bindActiveIfEmpty?: boolean },
): Promise<Page | undefined> {
  return withBuiltinConnCoord(h.targetCache, () =>
    syncBuiltinPageUnlocked(h, sessionId, ref, targetId, opts),
  );
}

async function syncBuiltinPageUnlocked(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: SessionBucket,
  targetId: string,
  opts?: { bindActiveIfEmpty?: boolean },
): Promise<Page | undefined> {
  const driver = resolvePageDriver(h.host);
  if (!driver.isBuiltin) return undefined;
  const bindActiveIfEmpty = opts?.bindActiveIfEmpty !== false;
  await syncBuiltinPagesImpl(h, sessionId, ref);
  const byId = new Map(
    [...ref.builtinPageMeta.entries()].map(([p, m]) => [m.targetId, p]),
  );
  const existing = byId.get(targetId);
  if (existing && !existing.isClosed()) {
    const curActive = ref.activePage();
    if (bindActiveIfEmpty && (!curActive || curActive.isClosed()))
      h.setBuiltinActionPage(sessionId, ref, existing);
    await syncSessionMockRoutesToPage(ref, existing);
    await replayPersistedInitScriptForPage(h, ref, existing);
    const ps = ref.ensurePageSession(existing);
    if (ps.pendingCoverageMigration && ref.activePage() === existing) {
      await resumePendingCoverageIfSameOrigin(
        { cdpSession: h.getPageCdp, refreshPageInfo: h.refreshPageInfo },
        ps,
        existing,
      );
    }
    return existing;
  }
  const deadline = Date.now() + APP_ATTACH_WAIT_MS;
  for (;;) {
    let page = await findBuiltinPageImpl(h, targetId, ref);
    if (!page) {
      const target = driver
        .listTabs(sessionId)
        .find((t) => t.targetId === targetId);
      if (target) {
        driver.mountZeroBounds(sessionId, target.tabId);
        await sleep(APP_ATTACH_POLL_MS);
        page = await findBuiltinPageImpl(h, targetId, ref);
      }
    }
    if (page) {
      adoptBuiltinPageImpl(h, sessionId, ref, page, targetId);
      const curActive = ref.activePage();
      if (bindActiveIfEmpty && (!curActive || curActive.isClosed()))
        h.setBuiltinActionPage(sessionId, ref, page);
      await syncSessionMockRoutesToPage(ref, page);
      await replayPersistedInitScriptForPage(h, ref, page);
      const ps = ref.ensurePageSession(page);
      if (ps.pendingCoverageMigration && ref.activePage() === page) {
        await resumePendingCoverageIfSameOrigin(
          { cdpSession: h.getPageCdp, refreshPageInfo: h.refreshPageInfo },
          ps,
          page,
        );
      }
      return page;
    }
    if (Date.now() > deadline) return undefined;
    await sleep(APP_ATTACH_POLL_MS);
  }
}

/** 把桥当前暴露的本会话目标全量纳入 builtin 多页桶。 */
async function syncBuiltinPagesImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: SessionBucket,
): Promise<void> {
  const driver = resolvePageDriver(h.host);
  if (!driver.isBuiltin) return;
  for (const target of driver.listTabs(sessionId)) {
    const existing = [...ref.builtinPageMeta.entries()].find(
      ([, m]) => m.targetId === target.targetId,
    )?.[0];
    let page =
      existing && !existing.isClosed()
        ? existing
        : await findBuiltinPageImpl(h, target.targetId, ref);
    if (!page) {
      driver.mountZeroBounds(sessionId, target.tabId);
      await sleep(APP_ATTACH_POLL_MS);
      page = await findBuiltinPageImpl(h, target.targetId, ref);
    }
    if (page)
      adoptBuiltinPageImpl(h, sessionId, ref, page, target.targetId, target);
  }
}

/** 单页入 builtin 多页桶：挂 close/crash 监听 + 记录桥元数据（owner/tabId/targetId）。 */
function adoptBuiltinPageImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: SessionBucket,
  page: Page,
  targetId: string,
  target?: BuiltinPageMeta,
): void {
  if (h.pages.get(sessionId) !== ref || page.isClosed()) return;
  const meta = target ?? builtinMetaForTargetImpl(h.host, sessionId, targetId);
  if (!meta) return;
  const rec = h.ledger.bind(page, {
    origin: "builtin",
    ownsPage: meta.owner === "agent",
    owner: sessionId,
    builtin: { epoch: meta.epoch, tabId: meta.tabId },
  });
  if (rec.owner !== undefined && rec.owner !== sessionId) return;
  if (rec.owner === undefined) h.ledger.claim(rec.id, sessionId);
  let ps = ref.sessionFor(page);
  if (!ps) {
    const staleSameId = ref
      .allPageSessions()
      .find((candidate) => candidate.page !== page && candidate.pageId === rec.id && candidate.page.isClosed());
    if (staleSameId) {
      const prevOrigin = originKeyOfUrl(staleSameId.pageUrl ?? "");
      let nextUrl = "";
      try {
        nextUrl = page.url();
      } catch {
        nextUrl = meta.url;
      }
      const nextOrigin = originKeyOfUrl(nextUrl || meta.url);
      ps = ref.rebindPageSession(staleSameId.page, page, rec.id);
      let droppedMocks: string[] | undefined;
      if (prevOrigin && nextOrigin && prevOrigin !== nextOrigin && ps.pageMocks.length > 0) {
        droppedMocks = dropPageScopedMocks(ref, ps, "cross-origin");
      }
      ref.lastReconnectNotice = {
        at: Date.now(),
        reason: prevOrigin && nextOrigin && prevOrigin !== nextOrigin ? "renderer-rebound-cross-origin" : "renderer-rebound",
        ...(droppedMocks?.length ? { droppedMocks } : {}),
      };
    } else {
      ps = ref.ensurePageSession(page, rec.id);
    }
  } else if (ps.pageId !== rec.id) {
    ps.pageId = rec.id;
  }
  if (ref.appPages.has(page)) {
    ref.builtinPageMeta.set(page, { ...meta });
    if (meta.secretContextId) ps.secretContextId = meta.secretContextId;
    const persistedVp = ref.builtinTabViewports?.get(`${meta.epoch}:${meta.tabId}`);
    if (persistedVp && !ps.emulation?.viewport) {
      setPinnedPageViewport(ps, page, persistedVp);
    }
    void syncSessionMockRoutesToPage(ref, page);
    return;
  }
  ref.appPages.add(page);
  ref.builtinPageMeta.set(page, { ...meta });
  if (meta.secretContextId) ps.secretContextId = meta.secretContextId;
  const persistedVp = ref.builtinTabViewports?.get(`${meta.epoch}:${meta.tabId}`);
  if (persistedVp && !ps.emulation?.viewport) {
    setPinnedPageViewport(ps, page, persistedVp);
  }
  if (!ref.origin || ref.origin !== "builtin") ref.origin = "builtin";
  void syncSessionMockRoutesToPage(ref, page);
  if (!ref.appPageOff?.has(page)) {
    const onGone = (): void => h.onPageGone(sessionId, ref, page);
    page.on("close", onGone);
    page.on("crash", onGone);
    (ref.appPageOff ??= new Map()).set(page, () => {
      page.off?.("close", onGone);
      page.off?.("crash", onGone);
      ref.appPageOff?.delete(page);
    });
  }
}

export function builtinMetaForTargetImpl(
  host: BrowserHostLike,
  sessionId: string,
  targetId: string,
): BuiltinPageMeta | undefined {
  const driver = resolvePageDriver(host);
  if (!driver.isBuiltin) return undefined;
  const t = driver
    .listTabs(sessionId)
    .find((x) => x.targetId === targetId);
  return t
    ? {
        targetId: t.targetId,
        tabId: t.tabId,
        epoch: t.epoch,
        owner: t.owner,
        active: t.active,
        ...(typeof t.visible === "boolean" ? { visible: t.visible } : {}),
        url: t.url,
        title: t.title,
        ...(t.lastValidUrl ? { lastValidUrl: t.lastValidUrl } : {}),
        ...(t.pendingUrl ? { pendingUrl: t.pendingUrl } : {}),
        ...(t.secretContextId ? { secretContextId: t.secretContextId } : {}),
        ...(t.partitionOverride ? { partitionOverride: t.partitionOverride } : {}),
      }
    : undefined;
}

/** 清 builtin 动作页绑定与页级缓存（不关任何 tab；换页/转后台页共用）。 */
export function clearBuiltinActionBindingImpl(
  h: BrowserBuiltinPagesHost,
  ref: SessionBucket,
  opts?: { preserveUserTabExplicit?: boolean },
): void {
  const curPs = ref.activePageSession();
  if (curPs?.coverage && !curPs.coverage.stopping && !curPs.pendingCoverageMigration && !curPs.lastCoverageLost) {
    recordCoverageLost(
      curPs,
      "page-switched",
      curPs.coverage.expectedOrigin ?? originKeyOfUrl(curPs.pageUrl ?? ""),
    );
  }
  void h.dropPageCdp(curPs);
  if (curPs) {
    curPs.screenshot = undefined;
    curPs.screenshotUrl = undefined;
    curPs.screenshotAt = 0;
    curPs.shotScale = undefined;
    curPs.shotClipMap = undefined;
    curPs.lastScreenshotProvenanceRecord = undefined;
    clearSnapshotCaches(curPs);
  }
  ref.setActivePage(undefined);
  ref.origin = "builtin";
  if (!opts?.preserveUserTabExplicit) {
    ref.userTabExplicit = undefined;
  }
}

/** 切换 builtin 动作目标页：只换活动页指针 + 清 uid/domInfo/快照缓存，并同步该页自身固定视口，绝不切用户可视 tab。 */
export function setBuiltinActionPageImpl(
  h: BrowserBuiltinPagesHost,
  ref: SessionBucket,
  page: Page,
): void {
  const prevPage = ref.activePage();
  if (prevPage !== page) {
    const prevPs = prevPage ? ref.sessionFor(prevPage) : undefined;
    if (prevPage && prevPs?.coverage && !prevPs.coverage.stopping && !prevPs.pendingCoverageMigration && !prevPs.lastCoverageLost) {
      let toOrigin = "";
      try {
        toOrigin = originKeyOfUrl(page.url());
      } catch {
        toOrigin = "";
      }
      recordCoverageLost(
        prevPs,
        "page-switched",
        prevPs.coverage.expectedOrigin ?? originKeyOfUrl(prevPs.pageUrl ?? ""),
        toOrigin || undefined,
      );
    }
    void rebindMockStateOnPageChange(ref, page);
  }
  clearBuiltinActionBindingImpl(h, ref);
  clearAgentTabClosed(ref);
  const ps = ref.setActivePage(page, h.ledger.idOf(page))!;
  syncEmulationViewportForPage(ps, page);
  ps.pageUrl = page.url();
  void h.refreshPageInfo(ps, page);
}

/** 在 playwright 默认上下文中找桥 targetId 对应的 Page。 */
async function findBuiltinPageImpl(
  h: BrowserBuiltinPagesHost,
  targetId: string,
  excludeRef?: SessionBucket,
): Promise<Page | undefined> {
  const claimed = new Set<Page>();
  for (const r of h.pages.values()) {
    if (r === excludeRef) continue;
    const active = r.activePage();
    if (active) claimed.add(active);
  }
  const cached = h.targetCache.get(targetId) as Page | undefined;
  if (cached) {
    if (!cached.isClosed() && !claimed.has(cached) && (await isPageOperationalImpl(cached))) {
      return cached;
    }
    h.targetCache.deletePage(cached);
  }
  for (const p of [...h.context().pages()].reverse()) {
    const mapped = h.targetCache.targetOf(p);
    if (p.isClosed() || claimed.has(p) || (mapped !== undefined && mapped !== targetId)) continue;
    let cdp: CDPSession | undefined;
    try {
      cdp = await withTimeout(
        h.context().newCDPSession(p),
        BUILTIN_CDP_PROBE_TIMEOUT_MS,
        L("CDP attach 超时（候选页面未在预算内就绪）", "Timed out attaching CDP (candidate page not ready in time)"),
      );
      const info = (await withTimeout(
        cdp.send("Target.getTargetInfo"),
        BUILTIN_CDP_PROBE_TIMEOUT_MS,
        L("Target.getTargetInfo 超时（候选页面未在预算内就绪）", "Target.getTargetInfo timed out (candidate page not ready in time)"),
      )) as { targetInfo?: { targetId?: string } };
      const discoveredId = info.targetInfo?.targetId;
      if (discoveredId) h.targetCache.bind(discoveredId, p);
      if (
        discoveredId === targetId &&
        (await isPageOperationalImpl(p))
      )
        return p;
    } catch {
      /* 页面正在关闭/桥目标切换的竞态：跳过该候选 */
    } finally {
      if (cdp) {
        await withTimeout(
          cdp.detach(),
          BUILTIN_CDP_DETACH_TIMEOUT_MS,
          L("CDP detach 超时", "Timed out detaching CDP"),
        ).catch(() => undefined);
      }
    }
  }
  return undefined;
}

/** 页面可用性探测：CRPage 初始化失败时 frame 是 dummy，evaluate 不会返回。 */
async function isPageOperationalImpl(page: Page): Promise<boolean> {
  try {
    return (
      (await withTimeout(
        page.evaluate("true"),
        BUILTIN_CDP_PROBE_TIMEOUT_MS,
        L("页面可用性探测超时", "Page readiness probe timed out"),
      )) === true
    );
  } catch {
    return false;
  }
}

export async function builtinTabIdForPageImpl(
  h: BrowserBuiltinPagesHost,
  sessionId: string,
  ref: SessionBucket | PageRuntimeSession,
  page: Page,
): Promise<string | undefined> {
  const bucket = "pageSessions" in ref ? ref : ref.bucket;
  const cached = bucket.builtinPageMeta.get(page);
  if (cached) return cached.tabId;
  const targetId = await builtinTargetIdForPageImpl(h, bucket, page);
  if (!targetId) return undefined;
  return builtinMetaForTargetImpl(h.host, sessionId, targetId)?.tabId;
}

export async function builtinTargetIdForPageImpl(
  h: BrowserBuiltinPagesHost,
  ref: SessionBucket | PageRuntimeSession,
  page: Page,
): Promise<string | undefined> {
  const bucket = "pageSessions" in ref ? ref : ref.bucket;
  for (const [p, meta] of bucket.builtinPageMeta) {
    if (p === page) return meta.targetId;
  }
  try {
    const cdp = await h.getPageCdp(bucket.ensurePageSession(page), page);
    const info = (await cdp.send("Target.getTargetInfo")) as {
      targetInfo?: { targetId?: string };
    };
    return info.targetInfo?.targetId;
  } catch {
    return undefined;
  }
}
