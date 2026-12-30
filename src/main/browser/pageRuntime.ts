/**
 * 页面级 CDP 缓存与页面信息刷新（契约 448 叶子，Step 2.1 迁至 SessionBucket / PageRuntimeSession）：
 * 所有异步结果在写回前复核「会话桶 + 代次 + Page + pageId」，旧代 session 立即 detach。
 */

import type { CDPSession, Page } from "playwright-core";

import { L } from "../i18n";
import { withTimeout } from "../util/async";
import type { PageLedger } from "./pageIdentity";
import type { EmulationState } from "./emulateTool";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import type { SessionBucket } from "./sessionBucket";
import type { SessionGate } from "./sessionGate";
import { invalidateSnapshotJournal } from "./snapshotJournal";

/** BrowserService 的页面运行时宿主面（只读状态 + 面板推送）。 */
export interface PageRuntimeHost {
  readonly pages: Map<string, SessionBucket>;
  readonly ledger: PageLedger;
  readonly sessionGate: SessionGate;
  readonly focusSessionId: string | undefined;
  notePageTitle?(page: Page, title: string): boolean | void;
  pushState(): void;
}

interface PageSessionIdentity {
  id: string;
  epoch: number;
}

function sessionOf(host: PageRuntimeHost, bucket: SessionBucket): PageSessionIdentity | undefined {
  for (const [id, candidate] of host.pages) {
    if (candidate === bucket) return { id, epoch: host.sessionGate.epochOf(id) };
  }
  return undefined;
}

function current(
  host: PageRuntimeHost,
  ps: PageRuntimeSession,
  page: Page,
  session: PageSessionIdentity | undefined,
  expectedId: string | undefined,
): boolean {
  return (
    !!session &&
    host.pages.get(session.id) === ps.bucket &&
    host.sessionGate.epochOf(session.id) === session.epoch &&
    ps.page === page &&
    !page.isClosed() &&
    host.ledger.idOf(page) === expectedId &&
    (ps.bucket.activePage() === page || ps.bucket.sessionFor(page) === ps)
  );
}

function trackedNonActive(
  host: PageRuntimeHost,
  ps: PageRuntimeSession,
  page: Page,
  session: PageSessionIdentity | undefined,
  expectedId: string | undefined,
): boolean {
  if (
    !session ||
    host.pages.get(session.id) !== ps.bucket ||
    host.sessionGate.epochOf(session.id) !== session.epoch ||
    page.isClosed() ||
    !expectedId ||
    host.ledger.idOf(page) !== expectedId
  ) {
    return false;
  }
  const rec = host.ledger.recordOf(page);
  return Boolean(rec && rec.owner === session.id);
}

function staleError(): Error {
  return new Error(
    L(
      "页面已切换、关闭或会话已回收，CDP 结果已丢弃",
      "Page switched, closed, or session recycled; CDP result discarded",
    ),
  );
}

/** 清理单页运行时会话中与快照/UID/DOM 绑定的缓存（切页、重置、清桶共用单一真源）。 */
export function clearSnapshotCaches(ps: PageRuntimeSession | undefined): void {
  if (!ps) return;
  invalidateSnapshotJournal(ps);
  ps.uidRegistry.clear();
  ps.snapPage = undefined;
  ps.lastSnapshotText = undefined;
  ps.lastSnapshotFullText = undefined;
  ps.lastSnapshotFullTruncated = undefined;
  ps.lastSnapshotBoxes = undefined;
  ps.domInfo = undefined;
  ps.domInfoLoaders = undefined;
  ps.sensitiveUids.clear();
}

/** 仅丢弃 `lastSnapshotFullText`（内存压力回收专用），不递增 `snapshotCaptureSeq`、不破坏 uid/meta。 */
export function dropSnapshotFullTextOnly(ps: PageRuntimeSession): boolean {
  if (ps.lastSnapshotFullText === undefined) return false;
  if (ps.lastSnapshotText && ps.lastSnapshotFullText.length > ps.lastSnapshotText.length) {
    ps.lastSnapshotFullTruncated = true;
  }
  ps.lastSnapshotFullText = undefined;
  return true;
}

/** 仅清框选坐标（视口变化后旧 boxes 失效，不影响快照正文与 UID 注册表）。 */
export function clearSnapshotBoxes(ps: PageRuntimeSession): void {
  ps.lastSnapshotBoxes = undefined;
}

/** 清理页面级快照 / UID / DOM / 截图缓存（主文档导航、reload 或换页时共用）。 */
export function invalidatePageCaches(ps: PageRuntimeSession | undefined): void {
  if (!ps) return;
  ps.screenshot = undefined;
  ps.screenshotUrl = undefined;
  ps.screenshotAt = 0;
  ps.shotScale = undefined;
  ps.shotClipMap = undefined;
  clearSnapshotCaches(ps);
}

export type PinnedPageViewport = NonNullable<EmulationState["viewport"]>;

function builtinTabViewportKey(bucket: SessionBucket, page: Page): string | undefined {
  const meta = bucket.builtinPageMeta.get(page);
  return meta ? `${meta.epoch}:${meta.tabId}` : undefined;
}

/** 读取指定 Page 独立记录的自定义视口（`emulation.viewport` 单一真源，支持 builtin 跨进程导航续接）。 */
export function getPinnedPageViewport(
  target: PageRuntimeSession | SessionBucket,
  page: Page,
): PinnedPageViewport | undefined {
  const bucket = "pageSessions" in target ? target : target.bucket;
  const ps = "pageSessions" in target ? target.sessionFor(page) : target;
  const direct = ps?.emulation?.viewport;
  if (direct) return direct;
  const tabKey = builtinTabViewportKey(bucket, page);
  const byTab = tabKey ? bucket.builtinTabViewports?.get(tabKey) : undefined;
  if (byTab && ps) {
    (ps.emulation ??= {}).viewport = byTab;
  }
  return byTab;
}

/** 写入或清除指定 Page 的自定义视口（直接归位 `ps.emulation.viewport`，并同步 builtin 跨进程表）。 */
export function setPinnedPageViewport(
  target: PageRuntimeSession | SessionBucket,
  page: Page,
  vp: PinnedPageViewport | undefined,
): void {
  const bucket = "pageSessions" in target ? target : target.bucket;
  const ps = "pageSessions" in target ? target.ensurePageSession(page) : target;
  const tabKey = builtinTabViewportKey(bucket, page);
  if (vp) {
    (ps.emulation ??= {}).viewport = vp;
    if (tabKey) (bucket.builtinTabViewports ??= new Map()).set(tabKey, vp);
    return;
  }
  if (ps.emulation?.viewport) {
    delete ps.emulation.viewport;
  }
  if (tabKey) bucket.builtinTabViewports?.delete(tabKey);
}

/** 切页后按目标 Page 同步 `builtinTabViewports` 至 `ps.emulation.viewport`（绝不把旧页视口带到新页）。 */
export function syncEmulationViewportForPage(
  target: PageRuntimeSession | SessionBucket,
  page: Page,
): void {
  const bucket = "pageSessions" in target ? target : target.bucket;
  const ps = "pageSessions" in target ? target.ensurePageSession(page) : target;
  if (ps.emulation?.viewport) return;
  const tabKey = builtinTabViewportKey(bucket, page);
  const byTab = tabKey ? bucket.builtinTabViewports?.get(tabKey) : undefined;
  if (byTab) {
    (ps.emulation ??= {}).viewport = byTab;
  }
}

/** 页面级 CDP 清理串行登记（按单页会话隔离）。 */
const cdpDropping = new WeakMap<
  PageRuntimeSession,
  { page: Page | undefined; promise: Promise<void> }
>();

/** detach 并失效缓存会话（幂等；捕获同步时刻旧 CDP 引用，确保跨 await 后绝不误 detach 新页 CDP）。 */
export function dropPageCdp(
  ps: PageRuntimeSession | undefined,
  startDispose?: () => Array<Promise<unknown>>,
): Promise<void> {
  if (!ps) {
    const disposePromises = startDispose ? startDispose() : [];
    return disposePromises.length > 0
      ? Promise.all(disposePromises).then(() => undefined)
      : Promise.resolve();
  }
  const oldCdp = ps.cdp;
  const oldPage = ps.cdpForPage;
  ps.cdp = undefined;
  ps.cdpForPage = undefined;
  // CDP 会话级 addScriptToEvaluateOnNewDocument 随 detach 失效，必须清空以便下次重装
  ps.managedInitScriptCdpIds = undefined;
  const disposePromises = startDispose ? startDispose() : [];
  const prevEntry = cdpDropping.get(ps);
  const next =
    !prevEntry && disposePromises.length === 0
      ? oldCdp
        ? withTimeout(oldCdp.detach(), 3_000, "CDP detach timed out").catch(
            () => undefined,
          )
        : Promise.resolve()
      : (prevEntry?.promise ?? Promise.resolve())
          .catch(() => undefined)
          .then(async () => {
            if (disposePromises.length > 0) await Promise.all(disposePromises);
            if (oldCdp) {
              await withTimeout(oldCdp.detach(), 3_000, "CDP detach timed out").catch(
                () => undefined,
              );
            }
          });
  const tracked = next.finally(() => {
    if (cdpDropping.get(ps)?.promise === tracked) cdpDropping.delete(ps);
  });
  cdpDropping.set(ps, { page: oldPage, promise: tracked });
  return tracked;
}

/** 同 Page 创建单飞：调用方可并发截图/快照，但只允许一个 newCDPSession 在途。 */
const cdpCreating = new WeakMap<
  PageRuntimeSession,
  { page: Page; promise: Promise<CDPSession> }
>();

/** 页面级 CDP 会话缓存：复用当前 Page；任何迟到创建都不能覆盖新页缓存。 */
export async function getPageCdp(
  host: PageRuntimeHost,
  ps: PageRuntimeSession,
  page: Page,
): Promise<CDPSession> {
  const session = sessionOf(host, ps.bucket);
  const expectedId = host.ledger.idOf(page);
  if (ps.cdp && ps.cdpForPage === page) {
    if (current(host, ps, page, session, expectedId)) return ps.cdp;
    await dropPageCdp(ps);
    throw staleError();
  }
  if (!current(host, ps, page, session, expectedId)) throw staleError();
  const pending = cdpCreating.get(ps);
  if (pending) {
    if (pending.page !== page) throw staleError();
    const shared = await pending.promise;
    if (ps.cdp !== shared || !current(host, ps, page, session, expectedId))
      throw staleError();
    return shared;
  }
  const creating = (async (): Promise<CDPSession> => {
    const dropping = cdpDropping.get(ps);
    if (dropping && (!dropping.page || dropping.page === page)) {
      await dropping.promise;
      if (!current(host, ps, page, session, expectedId)) throw staleError();
    }
    if (ps.cdp && ps.cdpForPage !== page) {
      await dropPageCdp(ps);
      if (!current(host, ps, page, session, expectedId)) throw staleError();
    }
    const cdp = await page.context().newCDPSession(page);
    if (!current(host, ps, page, session, expectedId)) {
      await cdp.detach().catch(() => undefined);
      throw staleError();
    }
    ps.cdp = cdp;
    ps.cdpForPage = page;
    return cdp;
  })();
  cdpCreating.set(ps, { page, promise: creating });
  try {
    const cdp = await creating;
    if (ps.cdp !== cdp || !current(host, ps, page, session, expectedId))
      throw staleError();
    return cdp;
  } finally {
    if (cdpCreating.get(ps)?.promise === creating) cdpCreating.delete(ps);
  }
}

/** 完整刷新：title await 后仍属同一代才写回；非活动纳管页只更新对应 PageRuntimeSession 与标题缓存。 */
export async function refreshPageInfo(
  host: PageRuntimeHost,
  ps: PageRuntimeSession,
  page: Page,
): Promise<boolean> {
  const session = sessionOf(host, ps.bucket);
  const expectedId = host.ledger.idOf(page);
  const title = await page.title().catch(() => "");
  if (current(host, ps, page, session, expectedId)) {
    ps.pageUrl = page.url();
    ps.pageTitle = title;
    const isActive = ps.bucket.activePage() === page;
    const changed = host.notePageTitle?.(page, title) === true;
    if (!isActive && changed) {
      host.pushState();
      return true;
    }
    return false;
  }
  if (trackedNonActive(host, ps, page, session, expectedId)) {
    if (host.notePageTitle?.(page, title) === true) {
      host.pushState();
      return true;
    }
  }
  return false;
}

/** 快速路径只同步 URL，标题异步补；旧标题不得覆盖换页后的桶。 */
export function refreshPageInfoAsync(
  host: PageRuntimeHost,
  ps: PageRuntimeSession,
  page: Page,
  sessionId: string,
): void {
  if (host.pages.get(sessionId) !== ps.bucket) return;
  const session = { id: sessionId, epoch: host.sessionGate.epochOf(sessionId) };
  const expectedId = host.ledger.idOf(page);
  if (!current(host, ps, page, session, expectedId)) return;
  const prevUrl = ps.pageUrl;
  const nextUrl = page.url();
  ps.pageUrl = nextUrl;
  void page
    .title()
    .then((title) => {
      if (!current(host, ps, page, session, expectedId)) return;
      const changed = prevUrl !== nextUrl || ps.pageTitle !== title;
      ps.pageTitle = title;
      host.notePageTitle?.(page, title);
      if (host.focusSessionId === sessionId || changed) host.pushState();
    })
    .catch(() => undefined);
}
