/**
 * SessionBucket & MockRegistry —— 跨页会话持久态、同步聚合 Mock 预算注册表与多页弹窗注册表（Step 2.1）。
 *
 * 严格边界（契约 202 / 596 / 767）：
 * - 零双写兼容壳：逐页易失态（cdp / uidRegistry / screenshot / pageMocks / mockRuntime /
 *   recording / perfTrace / coverage / emulation 等）独占归属 `PageRuntimeSession`，本类绝不冗余存储；
 * - `MockRegistry` 全同步无 `await` 执行 `reserve / commit / rollback`，在异步 `installRuntime` 之前
 *   即刻锁死全会话 `≤ 50` 条、`≤ 8 MiB` UTF-8 预算、全局 `ruleId` 唯一归属与共享单调 `createdSeq`；
 * - `resolveEffectiveUnmatchedPolicy` 严守「页显式 → 会话显式 → 规则隐式默认 → passthrough」公式。
 */

import type { BrowserContext, Dialog, Page } from "playwright-core";

import { L } from "../i18n";
import type { EmulationState } from "./emulateTool";
import { MOCK_ROUTE_LIMITS, type MockRouteEntry } from "./mockRouteSpec";
import type { MockUnmatchedPolicy } from "./mockSafety";
import type { BuiltinPageMeta } from "./pageRef";
import { PageRuntimeSession } from "./pageRuntimeSession";

export type MockRuleOwner =
  | { scope: "session" }
  | { scope: "page"; page: Page; pageId?: string };

export interface MockReserveRequest {
  ruleId?: string;
  owner: MockRuleOwner;
  bodyBytes: number;
  /** 同归属覆盖更新已存在 ruleId 时为 true；跨页/跨作用域同名仍强制拒绝。 */
  allowSameOwnerReplace?: boolean;
}

export interface ReservedMockItem {
  readonly ruleId: string;
  readonly owner: MockRuleOwner;
  readonly bodyBytes: number;
  readonly createdSeq: number;
  readonly replacedExisting: boolean;
}

export interface MockReservation {
  readonly items: readonly ReservedMockItem[];
  commit(): void;
  rollback(): void;
}

interface RegistryRecord {
  owner: MockRuleOwner;
  bodyBytes: number;
  createdSeq: number;
}

function sameMockOwner(a: MockRuleOwner, b: MockRuleOwner): boolean {
  if (a.scope !== b.scope) return false;
  if (a.scope === "session") return true;
  return b.scope === "page" && a.page === b.page;
}

/**
 * 会话级同步 Mock 预算与唯一性注册表（零 `await` 竞态窗口）：
 * 统一追踪全会话 `sessionMocks ∪ ∀P.pageMocks` 及所有在途 `pending` 预留。
 */
export class MockRegistry {
  private readonly committed = new Map<string, RegistryRecord>();
  private readonly pending = new Map<string, RegistryRecord>();
  private nextAutoSeq = 0;
  private nextCreatedSeq = 0;

  /** 分配不与已提交或预留规则冲突的自增 ruleId（`mock-<n>`）。 */
  allocateAutoId(extraUsed?: ReadonlySet<string>): string {
    let id = "";
    do {
      id = `mock-${++this.nextAutoSeq}`;
    } while (this.committed.has(id) || this.pending.has(id) || extraUsed?.has(id));
    return id;
  }

  /** 分配全会话共享单调递增序号（确保跨 pageMocks/sessionMocks 的 LIFO 排序完全确定）。 */
  allocateCreatedSeq(): number {
    return ++this.nextCreatedSeq;
  }

  ownerOf(ruleId: string): MockRuleOwner | undefined {
    return this.committed.get(ruleId)?.owner ?? this.pending.get(ruleId)?.owner;
  }

  totalCommittedRules(): number {
    return this.committed.size;
  }

  totalCommittedBytes(): number {
    let total = 0;
    for (const rec of this.committed.values()) total += rec.bodyBytes;
    return total;
  }

  totalActiveRules(): number {
    return this.committed.size + this.pending.size;
  }

  totalActiveBytes(): number {
    let total = 0;
    for (const rec of this.committed.values()) total += rec.bodyBytes;
    for (const rec of this.pending.values()) total += rec.bodyBytes;
    return total;
  }

  /**
   * 同步预留一条或多条 Mock 规则的配额与 ruleId 归属（无 `await`）：
   * - 拒绝与在途 `pending` 冲突的 `ruleId`；
   * - 拒绝跨页或跨作用域复用同一自定义 `ruleId`；
   * - 强制全会话（含在途预留）规则总数 `≤ 50` 与正文总额 `≤ 8 MiB`。
   */
  reserve(
    requests: readonly MockReserveRequest[],
  ): { ok: true; reservation: MockReservation } | { ok: false; error: string } {
    if (requests.length === 0) {
      return {
        ok: true,
        reservation: {
          items: [],
          commit: () => undefined,
          rollback: () => undefined,
        },
      };
    }

    const batchIds = new Set<string>();
    const replacedIds = new Set<string>();
    let replacedBytes = 0;
    let addedBytes = 0;
    const resolved: Array<{
      ruleId: string;
      owner: MockRuleOwner;
      bodyBytes: number;
      replacedExisting: boolean;
    }> = [];

    for (const req of requests) {
      const ruleId =
        req.ruleId && req.ruleId.trim().length > 0
          ? req.ruleId.trim()
          : this.allocateAutoId(batchIds);

      if (batchIds.has(ruleId)) {
        return {
          ok: false,
          error: L(
            `同一批 Mock 规则包含重复 ruleId：${ruleId}`,
            `Duplicate ruleId in mock batch: ${ruleId}`,
          ),
        };
      }
      if (this.pending.has(ruleId)) {
        return {
          ok: false,
          error: L(
            `Mock 规则 ${ruleId} 正在并发注册中，请使用不同 ruleId 或稍后重试`,
            `Mock ruleId ${ruleId} is already being registered concurrently; use a distinct ruleId or retry`,
          ),
        };
      }

      const existing = this.committed.get(ruleId);
      let replacedExisting = false;
      if (existing) {
        if (req.allowSameOwnerReplace === false || !sameMockOwner(existing.owner, req.owner)) {
          return {
            ok: false,
            error: L(
              `Mock 规则 ID "${ruleId}" 已被其他页面或作用域占用，请使用唯一 ruleId 或先 clear_mocks({ ruleId })`,
              `Mock ruleId "${ruleId}" is already owned by another page or scope; use a unique ruleId or clear_mocks({ ruleId }) first`,
            ),
          };
        }
        replacedExisting = true;
        replacedIds.add(ruleId);
        replacedBytes += existing.bodyBytes;
      }

      batchIds.add(ruleId);
      addedBytes += req.bodyBytes;
      resolved.push({
        ruleId,
        owner: req.owner,
        bodyBytes: req.bodyBytes,
        replacedExisting,
      });
    }

    const projectedRules =
      this.committed.size - replacedIds.size + this.pending.size + resolved.length;
    if (projectedRules > MOCK_ROUTE_LIMITS.maxPerSession) {
      return {
        ok: false,
        error: L(
          `每个会话最多注册 ${MOCK_ROUTE_LIMITS.maxPerSession} 个 Mock 路由`,
          `At most ${MOCK_ROUTE_LIMITS.maxPerSession} mock routes per session`,
        ),
      };
    }

    const currentBytes = this.totalActiveBytes();
    const retainedBytes = currentBytes - replacedBytes;
    if (retainedBytes + addedBytes > MOCK_ROUTE_LIMITS.sessionBodyMaxBytes) {
      return {
        ok: false,
        error: L(
          `Mock 正文总量超过 ${MOCK_ROUTE_LIMITS.sessionBodyMaxBytes} 字节：当前 ${retainedBytes}，新增 ${addedBytes}；请先 clear_mocks 或减小响应体`,
          `Total mock body bytes exceed ${MOCK_ROUTE_LIMITS.sessionBodyMaxBytes}: current ${retainedBytes}, added ${addedBytes}; run clear_mocks or reduce response size`,
        ),
      };
    }

    const items: ReservedMockItem[] = resolved.map((r) => {
      const createdSeq = this.allocateCreatedSeq();
      this.pending.set(r.ruleId, {
        owner: r.owner,
        bodyBytes: r.bodyBytes,
        createdSeq,
      });
      return {
        ruleId: r.ruleId,
        owner: r.owner,
        bodyBytes: r.bodyBytes,
        createdSeq,
        replacedExisting: r.replacedExisting,
      };
    });

    let finalized = false;
    return {
      ok: true,
      reservation: {
        items,
        commit: () => {
          if (finalized) return;
          finalized = true;
          for (const item of items) {
            this.pending.delete(item.ruleId);
            this.committed.set(item.ruleId, {
              owner: item.owner,
              bodyBytes: item.bodyBytes,
              createdSeq: item.createdSeq,
            });
          }
        },
        rollback: () => {
          if (finalized) return;
          finalized = true;
          for (const item of items) {
            this.pending.delete(item.ruleId);
          }
        },
      },
    };
  }

  /** 手动登记已有规则（用于页面重绑或测试直接构造后的注册表同步）。 */
  registerCommitted(ruleId: string, owner: MockRuleOwner, bodyBytes: number, createdSeq?: number): number {
    const seq = createdSeq ?? this.allocateCreatedSeq();
    this.committed.set(ruleId, { owner, bodyBytes, createdSeq: seq });
    return seq;
  }

  /** 同源跨进程重建时将旧页归属迁至新页，保持 ruleId 与 createdSeq 不变。 */
  rebindPageOwner(oldPage: Page, newPage: Page, pageId?: string): void {
    for (const rec of this.committed.values()) {
      if (rec.owner.scope === "page" && rec.owner.page === oldPage) {
        rec.owner = { scope: "page", page: newPage, ...(pageId ? { pageId } : {}) };
      }
    }
    for (const rec of this.pending.values()) {
      if (rec.owner.scope === "page" && rec.owner.page === oldPage) {
        rec.owner = { scope: "page", page: newPage, ...(pageId ? { pageId } : {}) };
      }
    }
  }

  release(ruleId: string): boolean {
    const removedCommitted = this.committed.delete(ruleId);
    const removedPending = this.pending.delete(ruleId);
    return removedCommitted || removedPending;
  }

  releasePage(page: Page): number {
    let removed = 0;
    for (const [id, rec] of [...this.committed]) {
      if (rec.owner.scope === "page" && rec.owner.page === page) {
        this.committed.delete(id);
        removed++;
      }
    }
    return removed;
  }

  releaseSessionScope(): number {
    let removed = 0;
    for (const [id, rec] of [...this.committed]) {
      if (rec.owner.scope === "session") {
        this.committed.delete(id);
        removed++;
      }
    }
    return removed;
  }

  clearAll(): void {
    this.committed.clear();
    this.pending.clear();
  }
}

export interface PendingDialogRegistryEntry {
  readonly pageId?: string;
  readonly page: Page;
  readonly dialog: Dialog;
  readonly type: string;
  readonly openedAt: number;
  readonly dialogEpoch: number;
  owningActionId?: string;
  owningBarrierId?: string;
}

export interface IsolatedContextPageMeta {
  key: string;
  context: BrowserContext;
  ephemeral: boolean;
  secretContextId?: string;
}

export interface ReconnectNotice {
  at: number;
  reason: string;
  droppedMocks?: string[];
}

export interface ManagedInitScriptEntry {
  readonly id: string;
  readonly scope: "page" | "session";
  readonly source: string;
  readonly bytes: number;
  readonly createdAt: number;
  readonly page?: Page;
  readonly pageId?: string;
}

/**
 * 逐页有效 unmatchedPolicy 唯一公式（Plan v16 §5.3，闭合契约 767 降级旁路）：
 * `P.pageUnmatchedPolicyExplicit ? P : SB.sessionUnmatchedPolicyExplicit ? SB : (anyActiveMocks ? "block-writes" : "passthrough")`
 */
export function resolveEffectiveUnmatchedPolicy(
  bucket: SessionBucket,
  ps?: PageRuntimeSession,
): MockUnmatchedPolicy {
  if (ps?.pageUnmatchedPolicyExplicit) {
    return ps.pageUnmatchedPolicyOverride ?? "passthrough";
  }
  if (bucket.sessionUnmatchedPolicyExplicit) {
    return bucket.sessionUnmatchedPolicy ?? "passthrough";
  }
  const hasPageMocks = Boolean(ps?.pageMocks.some((e) => e.active));
  const hasSessionMocks = bucket.sessionMocks.some((e) => e.active);
  return hasPageMocks || hasSessionMocks ? "block-writes" : "passthrough";
}

/** 判断逐页有效策略的来源标签（供回执与摘要使用）。 */
export function resolveUnmatchedPolicySource(
  bucket: SessionBucket,
  ps?: PageRuntimeSession,
): { policy: MockUnmatchedPolicy; source: "explicit" | "implicit" | "default" } {
  if (ps?.pageUnmatchedPolicyExplicit) {
    return { policy: ps.pageUnmatchedPolicyOverride ?? "passthrough", source: "explicit" };
  }
  if (bucket.sessionUnmatchedPolicyExplicit) {
    return { policy: bucket.sessionUnmatchedPolicy ?? "passthrough", source: "explicit" };
  }
  const hasAny =
    Boolean(ps?.pageMocks.some((e) => e.active)) ||
    bucket.sessionMocks.some((e) => e.active);
  return hasAny
    ? { policy: "block-writes", source: "implicit" }
    : { policy: "passthrough", source: "default" };
}

/** 会话级跨页持久桶（sessionId → SessionBucket）：严禁存放逐页易失态。 */
export class SessionBucket {
  // ---- 宿主 / 引导 / 连接（15） ----
  creatingInitialPage?: Promise<Page>;
  origin?: "browser" | "app" | "builtin";
  appLabel?: string;
  appConnId?: number;
  readonly appPages = new Set<Page>();
  appPageOff?: Map<Page, () => void>;
  readonly builtinPageMeta = new Map<Page, BuiltinPageMeta>();
  isolatedContexts?: Map<string, BrowserContext>;
  isolatedContextOfPage?: Map<Page, IsolatedContextPageMeta>;
  isolatedSeq?: number;
  userTabExplicit?: boolean;
  keepAliveTabs?: Set<string>;
  /** `evaluate_script({ initScriptAction })` 托管的页面/会话级 initScript 账本。 */
  managedInitScripts?: Map<string, ManagedInitScriptEntry>;
  builtinTabViewports?: Map<string, NonNullable<EmulationState["viewport"]>>;
  tabInitScripts?: Map<string, string>;
  stagedUploadDirs?: Set<string>;

  // ---- 会话级 Mock 真源（3 + mockRegistry） ----
  sessionMocks: MockRouteEntry[] = [];
  sessionMockResetEpoch = 0;
  sessionUnmatchedPolicy?: MockUnmatchedPolicy;
  sessionUnmatchedPolicyExplicit?: boolean;
  readonly mockRegistry = new MockRegistry();

  // ---- 多页弹窗索引 ----
  readonly pendingDialogRegistry = new Map<Page, PendingDialogRegistryEntry>();
  private dialogEpochSeq = 0;

  // ---- 活动页指针与逐页运行时表 ----
  selectedPageId?: string;
  private _activePage?: Page;
  readonly pageSessions = new Map<Page, PageRuntimeSession>();
  /** 最近一次断连/跨进程重建通告（list_pages 附带给模型，消费后可保留至下次 reset）。 */
  lastReconnectNotice?: ReconnectNotice;

  activePage(): Page | undefined {
    return this._activePage;
  }

  sessionFor(page: Page | undefined): PageRuntimeSession | undefined {
    return page ? this.pageSessions.get(page) : undefined;
  }

  ensurePageSession(page: Page, pageId?: string): PageRuntimeSession {
    let ps = this.pageSessions.get(page);
    if (!ps) {
      ps = new PageRuntimeSession(this, page, pageId);
      this.pageSessions.set(page, ps);
    } else if (pageId && ps.pageId !== pageId) {
      ps.pageId = pageId;
    }
    return ps;
  }

  activePageSession(): PageRuntimeSession | undefined {
    return this._activePage ? this.ensurePageSession(this._activePage, this.selectedPageId) : undefined;
  }

  setActivePage(page: Page | undefined, pageId?: string): PageRuntimeSession | undefined {
    this._activePage = page;
    if (!page) {
      this.selectedPageId = undefined;
      return undefined;
    }
    const ps = this.ensurePageSession(page, pageId);
    this.selectedPageId = pageId ?? ps.pageId;
    return ps;
  }

  deletePageSession(page: Page): PageRuntimeSession | undefined {
    const ps = this.pageSessions.get(page);
    if (!ps) return undefined;
    if (ps.pageMocks.length > 0) {
      for (const entry of ps.pageMocks) {
        entry.active = false;
        if (entry.hitWaiters?.size) {
          for (const wake of [...entry.hitWaiters]) wake("closed");
          entry.hitWaiters.clear();
        }
        this.mockRegistry.release(entry.id);
      }
      ps.pageMocks = [];
    }
    if (ps.mockRuntime) {
      const rt = ps.mockRuntime;
      ps.mockRuntime = undefined;
      if (!ps.page.isClosed()) {
        void ps.page.unroute(rt.target, rt.handler).catch(() => undefined);
      }
    }
    this.pageSessions.delete(page);
    this.pendingDialogRegistry.delete(page);
    if (this._activePage === page) {
      this._activePage = undefined;
      this.selectedPageId = undefined;
    }
    return ps;
  }

  /** 同源跨进程重建：将 `oldPage` 的 `PageRuntimeSession` 与 `mockRegistry` 归属迁移到 `newPage`。 */
  rebindPageSession(oldPage: Page, newPage: Page, pageId?: string): PageRuntimeSession {
    const existingNew = this.pageSessions.get(newPage);
    if (existingNew && oldPage === newPage) {
      if (pageId) existingNew.pageId = pageId;
      return existingNew;
    }
    const ps = this.pageSessions.get(oldPage);
    this.pendingDialogRegistry.delete(oldPage);
    if (ps) {
      this.pageSessions.delete(oldPage);
      ps.rebindPage(newPage, pageId);
      this.pageSessions.set(newPage, ps);
      this.mockRegistry.rebindPageOwner(oldPage, newPage, pageId);
      if (this._activePage === oldPage) {
        this._activePage = newPage;
        if (pageId) this.selectedPageId = pageId;
      }
      return ps;
    }
    const created = this.ensurePageSession(newPage, pageId);
    if (this._activePage === oldPage) {
      this._activePage = newPage;
      if (pageId) this.selectedPageId = pageId;
    }
    return created;
  }

  allPageSessions(): PageRuntimeSession[] {
    return [...this.pageSessions.values()];
  }

  /** 优先取活动页运行时，否则按谓词扫描其余页（用于早分发工具查 recording/perfTrace/coverage）。 */
  findPageSession(
    predicate: (ps: PageRuntimeSession) => boolean,
  ): PageRuntimeSession | undefined {
    const active = this.activePageSession();
    if (active && predicate(active)) return active;
    for (const ps of this.pageSessions.values()) {
      if (predicate(ps)) return ps;
    }
    return active;
  }

  /** 清空全部逐页易失态（preserveCoverageLost 时保留携带 lastCoverageLost 的墓碑记录供后续 stop 上报）。 */
  resetPageSessions(
    onDispose: (ps: PageRuntimeSession) => void,
    preserveCoverageLost = false,
  ): void {
    const keepLost: Array<[Page, PageRuntimeSession]> = [];
    for (const [page, ps] of [...this.pageSessions]) {
      ps.offPage?.();
      ps.offPage = undefined;
      ps.emulation = undefined;
      onDispose(ps);
      ps.screenshot = undefined;
      ps.screenshotUrl = undefined;
      ps.screenshotAt = 0;
      ps.shotScale = undefined;
      ps.shotClipMap = undefined;
      ps.lastScreenshotProvenanceRecord = undefined;
      ps.pageUrl = undefined;
      ps.pageTitle = undefined;
      ps.pendingDialog = undefined;
      if (preserveCoverageLost && ps.lastCoverageLost) {
        keepLost.push([page, ps]);
      } else {
        ps.pendingCoverageMigration = undefined;
        ps.lastCoverageLost = undefined;
        ps.lastCoverageLostReason = undefined;
      }
    }
    this.pageSessions.clear();
    for (const [page, ps] of keepLost) {
      this.pageSessions.set(page, ps);
    }
    this.pendingDialogRegistry.clear();
    this.setActivePage(undefined);
  }

  /** 登记某页的挂起 JS 对话框，同步更新该页 `PageRuntimeSession.pendingDialog` 与 `pendingDialogRegistry`。 */
  registerPendingDialog(
    page: Page,
    dialog: Dialog,
    opts?: { pageId?: string; owningActionId?: string; owningBarrierId?: string },
  ): PendingDialogRegistryEntry {
    const ps = this.ensurePageSession(page, opts?.pageId);
    const dialogEpoch = ++this.dialogEpochSeq;
    const entry: PendingDialogRegistryEntry = {
      ...(opts?.pageId ?? ps.pageId ? { pageId: opts?.pageId ?? ps.pageId } : {}),
      page,
      dialog,
      type: dialog.type(),
      openedAt: Date.now(),
      dialogEpoch,
      ...(opts?.owningActionId ? { owningActionId: opts.owningActionId } : {}),
      ...(opts?.owningBarrierId ? { owningBarrierId: opts.owningBarrierId } : {}),
    };
    ps.pendingDialog = {
      page,
      dialog,
      type: entry.type,
      openedAt: entry.openedAt,
    };
    this.pendingDialogRegistry.set(page, entry);
    return entry;
  }

  /** 摘除某页的挂起 JS 对话框（可选按 dialog 引用精确比对，防误清后发连续弹窗）。 */
  clearPendingDialog(page: Page, dialog?: Dialog): boolean {
    const ps = this.pageSessions.get(page);
    const reg = this.pendingDialogRegistry.get(page);
    let cleared = false;
    if (reg && (!dialog || reg.dialog === dialog)) {
      this.pendingDialogRegistry.delete(page);
      cleared = true;
    }
    if (ps?.pendingDialog && (!dialog || ps.pendingDialog.dialog === dialog)) {
      ps.pendingDialog = undefined;
      cleared = true;
    }
    return cleared;
  }

  /** 失败回滚：按原 dialogEpoch 与 owningBarrierId 原子恢复双表（任一守卫未过则返回 false，绝不留下分裂态）。 */
  restorePendingDialog(entry: PendingDialogRegistryEntry | undefined): boolean {
    if (!entry || entry.page.isClosed()) return false;
    const existing = this.pendingDialogRegistry.get(entry.page);
    if (existing && existing.dialogEpoch > entry.dialogEpoch) return false;
    const ps = this.pageSessions.get(entry.page);
    if (!ps) return false;
    this.pendingDialogRegistry.set(entry.page, entry);
    ps.pendingDialog = {
      page: entry.page,
      dialog: entry.dialog,
      type: entry.type,
      openedAt: entry.openedAt,
    };
    return true;
  }

  pendingDialogForPage(page: Page | undefined): PendingDialogRegistryEntry | undefined {
    if (!page) return undefined;
    return this.pendingDialogRegistry.get(page);
  }

  /** 返回当前全会话所有存活（页面未关闭）的挂起弹窗条目。 */
  livePendingDialogs(): PendingDialogRegistryEntry[] {
    const out: PendingDialogRegistryEntry[] = [];
    for (const [page, entry] of [...this.pendingDialogRegistry]) {
      if (page.isClosed()) {
        this.pendingDialogRegistry.delete(page);
        const ps = this.pageSessions.get(page);
        if (ps?.pendingDialog?.dialog === entry.dialog) ps.pendingDialog = undefined;
        continue;
      }
      out.push(entry);
    }
    return out;
  }

  /** 枚举本会话全部活跃 Mock 规则（按 `createdSeq` 升序，供 list_mocks / 诊断使用）。 */
  allMockEntries(targetPage?: Page): MockRouteEntry[] {
    const list: MockRouteEntry[] = [];
    for (const entry of this.sessionMocks) {
      if (entry.active) list.push(entry);
    }
    if (targetPage) {
      const ps = this.pageSessions.get(targetPage);
      if (ps) {
        for (const entry of ps.pageMocks) {
          if (entry.active && !entry.page.isClosed()) list.push(entry);
        }
      }
    } else {
      for (const ps of this.pageSessions.values()) {
        if (ps.page.isClosed()) continue;
        for (const entry of ps.pageMocks) {
          if (entry.active) list.push(entry);
        }
      }
    }
    list.sort((a, b) => (a.createdSeq ?? 0) - (b.createdSeq ?? 0));
    return list;
  }

  /** 查找某条 Mock 规则的归属桶（优先按 `mockRegistry` 精确路由，兼容单测手工插入）。 */
  findMockEntry(
    ruleId: string,
  ): { entry: MockRouteEntry; ownerScope: "session" } | { entry: MockRouteEntry; ownerScope: "page"; ps: PageRuntimeSession } | undefined {
    const owner = this.mockRegistry.ownerOf(ruleId);
    if (owner?.scope === "session") {
      const found = this.sessionMocks.find((e) => e.id === ruleId);
      if (found) return { entry: found, ownerScope: "session" };
    } else if (owner?.scope === "page") {
      const ps = this.pageSessions.get(owner.page);
      const found = ps?.pageMocks.find((e) => e.id === ruleId);
      if (found && ps) return { entry: found, ownerScope: "page", ps };
    }
    const inSession = this.sessionMocks.find((e) => e.id === ruleId);
    if (inSession) return { entry: inSession, ownerScope: "session" };
    for (const ps of this.pageSessions.values()) {
      const inPage = ps.pageMocks.find((e) => e.id === ruleId);
      if (inPage) return { entry: inPage, ownerScope: "page", ps };
    }
    return undefined;
  }
}

export function createSessionBucket(): SessionBucket {
  return new SessionBucket();
}

/** 将 `SessionBucket | PageRuntimeSession` 归一为所属 `SessionBucket`（无额外热文件分支）。 */
export function toSessionBucket(target: SessionBucket | PageRuntimeSession): SessionBucket {
  return "pageSessions" in target ? target : target.bucket;
}

/** 将 `SessionBucket | PageRuntimeSession` 归一为目标 `Page` 对应的 `PageRuntimeSession`。 */
export function toPageRuntimeSession(
  target: SessionBucket | PageRuntimeSession,
  page: Page,
  pageId?: string,
): PageRuntimeSession {
  if ("pageSessions" in target) return target.ensurePageSession(page, pageId);
  if (target.page === page) {
    if (pageId && target.pageId !== pageId) target.pageId = pageId;
    return target;
  }
  return target.bucket.ensurePageSession(page, pageId);
}
