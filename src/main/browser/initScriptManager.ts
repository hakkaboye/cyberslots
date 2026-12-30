/**
 * initScriptManager —— `evaluate_script` 会话/页面级 `initScript` 增删查独立叶子（Step 3.2）。
 *
 * 纪律：
 * - `scope === "session"` 写操作由 `toolSpec.ts` 路由到 `session-exclusive` 锁，保证跨页安装与删除无竞态；
 * - 严格执行 `INIT_SCRIPT_MAX_BYTES` 字节硬上限与每会话最多 20 条上限；
 * - `list` 只返回元数据摘要（id/scope/pageId/bytes/createdAt），不回吐大段源码；
 * - 新建页面与跨进程重载通过 `syncManagedSessionInitScriptsToPage` 自动重放已登记的会话级脚本。
 */

import type { CDPSession, Page } from "playwright-core";

import { L } from "../i18n";
import { INIT_SCRIPT_MAX_BYTES } from "./budget";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import type { ManagedInitScriptEntry, SessionBucket } from "./sessionBucket";
import { textResult, type PageToolResult } from "./toolResult";

export type { ManagedInitScriptEntry };

export const MAX_MANAGED_INIT_SCRIPTS = 20;

let initScriptSeq = 0;

function collectLivePages(ref: SessionBucket): Page[] {
  const seen = new Set<Page>();
  const add = (p: Page | undefined): void => {
    if (p && !seen.has(p) && !p.isClosed()) seen.add(p);
  };
  add(ref.activePage());
  for (const ps of ref.allPageSessions()) add(ps.page);
  for (const p of ref.appPages) add(p);
  for (const p of ref.builtinPageMeta.keys()) add(p);
  return [...seen];
}

function formatTaggedSource(id: string, source: string): string {
  return `${source}\n//# sourceURL=cyberslots-init-${id.replace(/[^A-Za-z0-9_-]/g, "_")}.js`;
}

async function installOnPage(
  getCdp: (ps: PageRuntimeSession, page: Page) => Promise<CDPSession>,
  ps: PageRuntimeSession,
  page: Page,
  entry: ManagedInitScriptEntry,
): Promise<boolean> {
  if (page.isClosed()) return false;
  const cdp = await getCdp(ps, page);
  // 若同 id 已注册在当前页，先卸载旧标识符避免重复注入
  const prevCdpId = ps.managedInitScriptCdpIds?.get(entry.id);
  if (prevCdpId) {
    await cdp
      .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: prevCdpId })
      .catch(() => undefined);
    ps.managedInitScriptCdpIds?.delete(entry.id);
  }
  await cdp.send("Page.enable").catch(() => undefined);
  const reg = (await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: formatTaggedSource(entry.id, entry.source),
  })) as { identifier?: string } | undefined;
  const cdpId = typeof reg?.identifier === "string" ? reg.identifier : undefined;
  if (cdpId) {
    (ps.managedInitScriptCdpIds ??= new Map()).set(entry.id, cdpId);
  }
  return true;
}

async function removeFromPage(
  getCdp: (ps: PageRuntimeSession, page: Page) => Promise<CDPSession>,
  ps: PageRuntimeSession,
  page: Page,
  id: string,
): Promise<void> {
  const cdpId = ps.managedInitScriptCdpIds?.get(id);
  ps.managedInitScriptCdpIds?.delete(id);
  if (!cdpId || page.isClosed()) return;
  try {
    const cdp = await getCdp(ps, page);
    await cdp
      .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: cdpId })
      .catch(() => undefined);
  } catch {
    /* 页面已关闭时不阻断 */
  }
}

/** 在新页面创建或重放时同步当前会话所有 `scope === "session"` 的托管 initScript。 */
export async function syncManagedSessionInitScriptsToPage(
  ref: SessionBucket,
  page: Page,
  getCdp: (ps: PageRuntimeSession, page: Page) => Promise<CDPSession>,
  pageId?: string,
  opts?: { strict?: boolean },
): Promise<void> {
  const store = ref.managedInitScripts;
  if (!store || store.size === 0 || page.isClosed()) return;
  const ps = ref.ensurePageSession(page, pageId);
  for (const entry of store.values()) {
    if (entry.scope !== "session") continue;
    if (ps.managedInitScriptCdpIds?.has(entry.id)) continue;
    if (opts?.strict) {
      await installOnPage(getCdp, ps, page, entry);
    } else {
      await installOnPage(getCdp, ps, page, entry).catch(() => undefined);
    }
  }
}

/** 页面跨进程重建或解冻时，清掉绑定在失效页实例上的 page 级 initScript 账本条目。 */
export function pruneStalePageManagedInitScripts(
  ref: SessionBucket,
  rebuiltPage: Page,
  rebuiltPageId?: string,
): void {
  const store = ref.managedInitScripts;
  if (!store || store.size === 0) return;
  for (const [id, entry] of [...store.entries()]) {
    if (entry.scope !== "page") continue;
    if (
      (entry.page && entry.page.isClosed()) ||
      (rebuiltPageId && entry.pageId === rebuiltPageId && entry.page !== rebuiltPage)
    ) {
      store.delete(id);
    }
  }
}

export async function runInitScriptCrudAction(params: {
  ref: SessionBucket;
  ps: PageRuntimeSession;
  page: Page;
  pageId?: string;
  args: Record<string, unknown>;
  getCdp: (ps: PageRuntimeSession, page: Page) => Promise<CDPSession>;
  pageIdOf: (page: Page) => string | undefined;
}): Promise<PageToolResult> {
  const { ref, ps, page, pageId, args, getCdp, pageIdOf } = params;
  const action = args.initScriptAction as "add" | "remove" | "list";
  const store = (ref.managedInitScripts ??= new Map());

  if (action === "list") {
    const scopeFilter = args.initScriptScope === "page" || args.initScriptScope === "session"
      ? args.initScriptScope
      : undefined;
    const items: Array<Record<string, unknown>> = [];
    for (const entry of store.values()) {
      if (scopeFilter && entry.scope !== scopeFilter) continue;
      if (entry.scope === "page" && entry.page && entry.page.isClosed()) continue;
      items.push({
        id: entry.id,
        scope: entry.scope,
        ...(entry.pageId ? { pageId: entry.pageId } : {}),
        bytes: entry.bytes,
        createdAt: entry.createdAt,
      });
    }
    return textResult(JSON.stringify({ ok: true, action: "list", count: items.length, scripts: items }));
  }

  if (action === "remove") {
    const id = typeof args.initScriptId === "string" ? args.initScriptId.trim() : "";
    if (!id) {
      return textResult(
        L("initScriptAction='remove' 需要非空 initScriptId", "initScriptAction='remove' requires a non-empty initScriptId"),
        true,
      );
    }
    const existing = store.get(id);
    if (!existing) {
      return textResult(JSON.stringify({ ok: true, action: "remove", id, removed: false }));
    }
    store.delete(id);
    const targets: Page[] =
      existing.scope === "session"
        ? collectLivePages(ref)
        : existing.page && !existing.page.isClosed()
          ? [existing.page]
          : !page.isClosed()
            ? [page]
            : [];
    let removedPages = 0;
    for (const p of targets) {
      const targetPs = ref.sessionFor(p);
      if (targetPs) {
        await removeFromPage(getCdp, targetPs, p, id);
        removedPages++;
      }
    }
    return textResult(
      JSON.stringify({
        ok: true,
        action: "remove",
        id,
        scope: existing.scope,
        removed: true,
        removedPages,
      }),
    );
  }

  // action === "add"
  const source = typeof args.initScriptSource === "string" ? args.initScriptSource : "";
  if (!source.trim()) {
    return textResult(
      L("initScriptAction='add' 需要非空 initScriptSource", "initScriptAction='add' requires non-empty initScriptSource"),
      true,
    );
  }
  const bytes = Buffer.byteLength(source, "utf8");
  if (bytes > INIT_SCRIPT_MAX_BYTES) {
    return textResult(
      L(
        `INIT_SCRIPT_TOO_LARGE: initScriptSource 体积为 ${bytes} 字节，超过上限 ${INIT_SCRIPT_MAX_BYTES} 字节`,
        `INIT_SCRIPT_TOO_LARGE: initScriptSource is ${bytes} bytes, exceeding the ${INIT_SCRIPT_MAX_BYTES}-byte limit`,
      ),
      true,
    );
  }
  const scope: "page" | "session" = args.initScriptScope === "session" ? "session" : "page";
  const requestedId =
    typeof args.initScriptId === "string" && args.initScriptId.trim()
      ? args.initScriptId.trim()
      : `init_${++initScriptSeq}`;
  if (!store.has(requestedId) && store.size >= MAX_MANAGED_INIT_SCRIPTS) {
    return textResult(
      L(
        `INIT_SCRIPT_LIMIT_EXCEEDED: 当前会话已达托管 initScript 上限（${MAX_MANAGED_INIT_SCRIPTS} 条），请先 remove 旧脚本`,
        `INIT_SCRIPT_LIMIT_EXCEEDED: Session reached the maximum of ${MAX_MANAGED_INIT_SCRIPTS} managed initScripts; remove unused scripts first`,
      ),
      true,
    );
  }
  const entry: ManagedInitScriptEntry = {
    id: requestedId,
    scope,
    source,
    bytes,
    createdAt: Date.now(),
    ...(scope === "page" ? { page, pageId } : {}),
  };
  const targets = scope === "session" ? collectLivePages(ref) : [page];
  if (targets.length === 0 && !page.isClosed()) targets.push(page);
  let appliedPages = 0;
  for (const p of targets) {
    const targetPs = p === page ? ps : ref.ensurePageSession(p, pageIdOf(p));
    if (await installOnPage(getCdp, targetPs, p, entry)) {
      appliedPages++;
    }
  }
  store.set(requestedId, entry);
  return textResult(
    JSON.stringify({
      ok: true,
      action: "add",
      id: requestedId,
      scope,
      ...(scope === "page" && pageId ? { pageId } : {}),
      bytes,
      appliedPages,
    }),
  );
}
