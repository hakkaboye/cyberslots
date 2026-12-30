/**
 * webSecretTaintGuard —— Wave 4 Step 4.1d 内置浏览器宿主层（WebBrowserService /
 * webSessionPartition / webDownloadHost / webAgentBridgeHost / webAnnotationRecorder /
 * webTabLifecycle / webBookmarkHost / webBrowserIpc）的独立污点守卫与出生期硬隔离叶子模块。
 *
 * 架构红线（守 check-deps D7/D8/D17 与 arch-budget-guard 400 分支上限）：
 * - 零循环依赖：不导入 `webSessionPartition.ts` / `WebBrowserService.ts` / `src/main/browser/*`，
 *   跨层状态唯一经 D17 叶子 `src/main/infra/secretContextRegistry.ts` 共享；
 * - 承接 `WebBrowserService.ts`（396/400）与 `webAgentBridgeHost.ts`（392/400）全部新增污点判定与
 *   部分既有辅助函数，保证上述热文件净分支零增长甚至下降。
 */

import type { BrowserWindow } from 'electron';
import { rm, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { IPC } from '@shared/ipc';
import type {
  WebTabInfo,
  WebTabInfoNormal,
  WebViewState,
  WebViewStateNormal,
  WebViewStateTainted,
} from '@shared/webBrowser';

import {
  formatBuiltinIsolatedPartition,
  formatBuiltinSecretContextId,
  isIsolatedAgentPartition,
  type SecretContextRegistry,
} from '../infra/secretContextRegistry';
import { log } from '../log/logger';
import { withTimeout } from '../util/async';
import { redactUrlForTool } from '../util/urlRedact';
import { clearNetBuffers } from './netCapture';
import { resetRecordState } from './recordArtifacts';
import { noteRecordSignal } from './recordEvidence';
import { OFF, type IsolatedGuestMeta, type WebGroup, type WebTab } from './webBrowserTypes';

// ---------------------------------------------------------------------------
// 1. 隔离分区会话索引 & 上下文身份推导
// ---------------------------------------------------------------------------

/** Electron.Session -> 隔离 partition 名（仅登记 `iso-agent-*` 非持久分区，O(1) 反查防未知 wc 绕过）。 */
const isolatedSessionPartitions = new WeakMap<Electron.Session, string>();

export function registerIsolatedSession(ses: Electron.Session, partition: string): void {
  if (isIsolatedAgentPartition(partition)) {
    isolatedSessionPartitions.set(ses, partition);
  }
}

export function partitionOfIsolatedSession(ses: Electron.Session | undefined | null): string | undefined {
  if (!ses) return undefined;
  return isolatedSessionPartitions.get(ses);
}

export function isClipboardPermissionName(perm: string): boolean {
  return (
    perm === 'clipboard-read' ||
    perm === 'clipboard-sanitized-write' ||
    perm === 'deprecated-sync-clipboard-read'
  );
}

export function secretContextIdOfTab(
  tab: Pick<WebTab, 'secretContextId' | 'partitionOverride'> | undefined | null,
): string | undefined {
  if (!tab) return undefined;
  if (tab.secretContextId) return tab.secretContextId;
  if (tab.partitionOverride && isIsolatedAgentPartition(tab.partitionOverride)) {
    return formatBuiltinSecretContextId(tab.partitionOverride);
  }
  return undefined;
}

export function isTabIsolated(
  tab: Pick<WebTab, 'secretContextId' | 'partitionOverride'> | undefined | null,
): boolean {
  return Boolean(tab && (tab.partitionOverride || tab.secretContextId));
}

export function isTabTainted(
  tab: Pick<WebTab, 'secretContextId' | 'partitionOverride'> | undefined | null,
  registry?: SecretContextRegistry,
): boolean {
  const ctxId = secretContextIdOfTab(tab);
  return Boolean(ctxId && registry?.isContextTainted(ctxId));
}

export function isPartitionTainted(
  partition: string | undefined | null,
  registry?: SecretContextRegistry,
): boolean {
  if (!partition || !isIsolatedAgentPartition(partition) || !registry) return false;
  return registry.isContextTainted(formatBuiltinSecretContextId(partition));
}

export function isTabReadStillClean(
  tab: Pick<WebTab, 'secretContextId' | 'partitionOverride'> | undefined | null,
  genBefore: number,
  registry?: SecretContextRegistry,
): boolean {
  if (isTabTainted(tab, registry)) return false;
  if (registry && registry.taintedGeneration() !== genBefore) return false;
  return true;
}

export function resolveIsolatedPartitionSpec(
  sessionId: string,
  isolatedContext: boolean | string | undefined,
  nextSeq: () => number,
): { partitionOverride?: string; ephemeralPartition: boolean; secretContextId?: string } {
  if (typeof isolatedContext === 'string' && isolatedContext.trim()) {
    const partitionOverride = formatBuiltinIsolatedPartition(sessionId, { kind: 'named', name: isolatedContext.trim() });
    return {
      partitionOverride,
      ephemeralPartition: false,
      secretContextId: formatBuiltinSecretContextId(partitionOverride),
    };
  }
  if (isolatedContext === true) {
    const partitionOverride = formatBuiltinIsolatedPartition(sessionId, { kind: 'ephemeral', seq: nextSeq() });
    return {
      partitionOverride,
      ephemeralPartition: true,
      secretContextId: formatBuiltinSecretContextId(partitionOverride),
    };
  }
  return { ephemeralPartition: false };
}

export function resolveOpenerIsolatedMeta(
  _g: WebGroup,
  tab?: WebTab,
  guestWin?: BrowserWindow,
): IsolatedGuestMeta | undefined {
  if (tab) {
    if (!tab.partitionOverride && !tab.secretContextId) return undefined;
    const partitionOverride = tab.partitionOverride ?? '';
    const secretContextId =
      secretContextIdOfTab(tab) ?? (partitionOverride ? formatBuiltinSecretContextId(partitionOverride) : '');
    if (!partitionOverride || !secretContextId) return undefined;
    return {
      secretContextId,
      partitionOverride,
      ephemeralPartition: tab.ephemeralPartition === true,
      callerSessionId: tab.sessionId,
    };
  }
  if (guestWin) {
    return _g.popupGuestMeta?.get(guestWin);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 2. 统一 WebContents 归属解析器（覆盖 tab + popupGuest + 缺表会话比对 fail-closed）
// ---------------------------------------------------------------------------

export interface WebContentsOwnerHit {
  g: WebGroup;
  guest: boolean;
  tab?: WebTab;
  guestWin?: BrowserWindow;
  guestMeta?: IsolatedGuestMeta;
  isolated: boolean;
  secretContextId?: string;
}

export function findTabOrGuestByWc(
  groups: Iterable<WebGroup>,
  webContentsId: number,
  sessionFor?: (partition: string) => Electron.Session,
): WebContentsOwnerHit | null {
  for (const g of groups) {
    for (const t of g.tabs) {
      if (t.view && !t.view.webContents.isDestroyed() && t.view.webContents.id === webContentsId) {
        return {
          g,
          guest: false,
          tab: t,
          isolated: isTabIsolated(t),
          secretContextId: secretContextIdOfTab(t),
        };
      }
    }
    for (const win of g.popupGuests) {
      if (!win.isDestroyed() && win.webContents.id === webContentsId) {
        const guestMeta = g.popupGuestMeta?.get(win);
        if (guestMeta) {
          return {
            g,
            guest: true,
            guestWin: win,
            guestMeta,
            isolated: true,
            secretContextId: guestMeta.secretContextId,
          };
        }
        // 纵深兜底：命中 popupGuests 但缺 popupGuestMeta 时比对 session 是否偏离组默认分区
        let isolated = false;
        let secretContextId: string | undefined;
        try {
          const ses = win.webContents.session;
          const isoPart = partitionOfIsolatedSession(ses);
          if (isoPart) {
            isolated = true;
            secretContextId = formatBuiltinSecretContextId(isoPart);
          } else if (sessionFor && ses && ses !== sessionFor(g.partition)) {
            isolated = true;
          }
        } catch {
          isolated = true;
        }
        return { g, guest: true, guestWin: win, isolated, secretContextId };
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 3. 全局跨组隔离分区清理与 releaseContext 生命周期追踪器
// ---------------------------------------------------------------------------

export class IsolatedPartitionLifecycleTracker {
  private readonly clearingPartitions = new Map<string, Promise<boolean>>();
  private readonly partitionGen = new Map<string, number>();
  /** 清理失败墓碑集合：防止瞬时 clearPartitionData 失败导致上下文句柄丢失而永久锁定。 */
  private readonly failedClearPartitions = new Set<string>();

  /** 复用具名隔离分区前等待在途清理并递增代次，阻断旧清理误调 releaseContext。 */
  async awaitBeforePartitionReuse(partition: string | undefined): Promise<void> {
    if (!partition || partition.startsWith('persist:')) return;
    while (this.clearingPartitions.has(partition)) {
      const pending = this.clearingPartitions.get(partition);
      if (!pending) break;
      await pending.catch(() => undefined);
    }
    this.partitionGen.set(partition, (this.partitionGen.get(partition) ?? 0) + 1);
  }

  /** 同步递增代次（供同步建页/新客窗路径防在途清理误释放）。 */
  bumpPartitionGen(partition: string | undefined): void {
    if (!partition || partition.startsWith('persist:')) return;
    this.partitionGen.set(partition, (this.partitionGen.get(partition) ?? 0) + 1);
  }

  private resolveGroups(
    groups: ReadonlyMap<string, WebGroup> | readonly WebGroup[] | (() => Iterable<WebGroup>),
  ): Iterable<WebGroup> {
    if (typeof groups === 'function') return groups();
    if (Array.isArray(groups)) return groups;
    return (groups as ReadonlyMap<string, WebGroup>).values();
  }

  /** 全局扫描所有存活 WebGroup，确认没有任何页签或客窗仍引用该分区。 */
  hasAnyLiveReference(
    groups: ReadonlyMap<string, WebGroup> | readonly WebGroup[] | (() => Iterable<WebGroup>),
    partition: string,
  ): boolean {
    for (const g of this.resolveGroups(groups)) {
      if (g.tabs.some((t) => t.partitionOverride === partition)) return true;
      if (g.popupGuestMeta) {
        for (const meta of g.popupGuestMeta.values()) {
          if (meta.partitionOverride === partition) return true;
        }
      }
    }
    return false;
  }

  /** 收集单个 WebGroup 中全部非持久隔离分区（页签与客窗元数据并集）。 */
  collectGroupIsolatedPartitions(g: WebGroup): Set<string> {
    const out = new Set<string>();
    for (const tab of g.tabs) {
      if (tab.partitionOverride && !tab.partitionOverride.startsWith('persist:')) {
        out.add(tab.partitionOverride);
      }
    }
    if (g.popupGuestMeta) {
      for (const meta of g.popupGuestMeta.values()) {
        if (meta.partitionOverride && !meta.partitionOverride.startsWith('persist:')) {
          out.add(meta.partitionOverride);
        }
      }
    }
    return out;
  }

  /** 重试此前清理失败的隔离分区墓碑。 */
  async retryFailedClears(opts: {
    groups: ReadonlyMap<string, WebGroup> | readonly WebGroup[] | (() => Iterable<WebGroup>);
    clearData: (partition: string) => Promise<void>;
    registry?: SecretContextRegistry;
  }): Promise<void> {
    const pending = [...this.failedClearPartitions];
    if (pending.length === 0) return;
    await Promise.all(
      pending.map((partition) =>
        this.tryClearAndReleasePartition({
          partition,
          groups: opts.groups,
          clearData: opts.clearData,
          registry: opts.registry,
        }),
      ),
    );
  }

  /**
   * 尝试清空并释放隔离分区上下文：
   * 1. 全局确认零存活引用（每次枚举全新迭代器，严禁复用已耗尽的一次性迭代器）；
   * 2. 记录 `genBefore` 并 `await clearData(partition)`（reject 时记入墓碑供后续重试，绝不调用 `releaseContext`！）；
   * 3. 清理 resolve 后全局二次复核零引用且代次未变，清理 `partitionGen` 并调用 `registry.releaseContext(...)`。
   */
  tryClearAndReleasePartition(opts: {
    partition: string;
    groups: ReadonlyMap<string, WebGroup> | readonly WebGroup[] | (() => Iterable<WebGroup>);
    clearData: (partition: string) => Promise<void>;
    registry?: SecretContextRegistry;
  }): Promise<boolean> {
    const { partition, groups, clearData, registry } = opts;
    if (!partition || partition.startsWith('persist:')) return Promise.resolve(false);
    if (this.hasAnyLiveReference(groups, partition)) return Promise.resolve(false);
    const existing = this.clearingPartitions.get(partition);
    if (existing) return existing;

    const genBefore = this.partitionGen.get(partition) ?? 0;
    const job = (async (): Promise<boolean> => {
      try {
        await clearData(partition);
      } catch (err) {
        this.failedClearPartitions.add(partition);
        log.warn('web.secret', 'isolated partition clear failed; keeping secret context tainted', {
          partitionPrefix: partition.slice(0, 12),
        }, err);
        return false;
      }
      if (this.hasAnyLiveReference(groups, partition)) return false;
      if ((this.partitionGen.get(partition) ?? 0) !== genBefore) return false;
      this.failedClearPartitions.delete(partition);
      this.partitionGen.delete(partition);
      if (registry && isIsolatedAgentPartition(partition)) {
        registry.releaseContext(formatBuiltinSecretContextId(partition));
      }
      return true;
    })();
    this.clearingPartitions.set(partition, job);
    void job.finally(() => {
      if (this.clearingPartitions.get(partition) === job) {
        this.clearingPartitions.delete(partition);
      }
    });
    return job;
  }
}

// ---------------------------------------------------------------------------
// 4. WebPreferences、剪贴板/快捷键拦截、权限与密码 IPC 闸门
// ---------------------------------------------------------------------------

export function buildIsolatedViewWebPreferences(
  ses: Electron.Session,
  preloadDir: string,
  isolated: boolean,
): Electron.WebPreferences {
  return {
    session: ses,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    ...(isolated ? { nodeIntegrationInSubFrames: true } : {}),
    spellcheck: false,
    backgroundThrottling: true,
    focusOnNavigation: false,
    preload: join(preloadDir, isolated ? '../preload/isolatedGuard.cjs' : '../preload/webview.cjs'),
  };
}

export function buildPopupGuestWebPreferences(
  ses: Electron.Session,
  preloadDir: string,
  isolated: boolean,
): Electron.WebPreferences {
  return {
    session: ses,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    ...(isolated ? { nodeIntegrationInSubFrames: true } : {}),
    focusOnNavigation: false,
    preload: join(preloadDir, isolated ? '../preload/isolatedGuard.cjs' : '../preload/webview.cjs'),
  };
}

/**
 * 隔离页签出生期主世界不可旁路剪贴板引擎守卫脚本（经 `Page.addScriptToEvaluateOnNewDocument`
 * 在主帧、同源/跨源 OOPIF、`about:blank`、`srcdoc`、`blob:`、`javascript:`、`sandbox`、`<object>`
 * 全帧首条页面脚本之前同步注入）：
 *
 * 根治 Electron 44.5.1 / Blink `Document::open()` 擦除 `window` 事件监听（含隔离世界 preload 监听）
 * 的实测绕过漏洞：
 * 1. 预捕获全部原生内建方法（抗 `String.prototype` / `Function.prototype` 篡改），单次原始字符串强转
 *    （抗有状态 `{ toString }` TOCTOU），以 `writable:false, configurable:false` 锁死
 *    `Document.prototype.execCommand` 拦截 `copy`/`cut`（其余编辑命令零回归）；
 * 2. 以 `writable:false, configurable:false` 包装 `Document.prototype.open`/`write`/`writeln`，
 *    每次调用后立即在目标文档 `defaultView` 补挂原始布尔 `true`（捕获阶段）`copy`/`cut` 监听；
 * 3. 全程 `'use strict'` 且通过 `configurable !== false` 判定保持幂等，不向全局暴露任何可探测标志。
 */
export const ISOLATED_CLIPBOARD_GUARD_SCRIPT = `(() => {
  'use strict';
  try {
    const docProto = Document.prototype;
    const callFn = Function.prototype.call;
    const applyFn = Function.prototype.apply;
    const defineProp = Object.defineProperty;
    const getOwnPropDesc = Object.getOwnPropertyDescriptor;
    const strToLower = String.prototype.toLowerCase;
    const strTrim = String.prototype.trim;
    const strCtor = String;
    const addEvt = EventTarget.prototype.addEventListener;
    const preventDef = Event.prototype.preventDefault;
    const stopImm = Event.prototype.stopImmediatePropagation;
    const defaultViewDesc = getOwnPropDesc(docProto, 'defaultView');
    const getDefaultView = defaultViewDesc && typeof defaultViewDesc.get === 'function' ? defaultViewDesc.get : null;
    const winRef = window;
    const blockCopy = function (e) {
      try { callFn.call(preventDef, e); } catch {}
      try { callFn.call(stopImm, e); } catch {}
    };
    const armTargetWindow = function (doc) {
      let targetWin = winRef;
      if (doc && getDefaultView) {
        try {
          const dv = callFn.call(getDefaultView, doc);
          if (dv) targetWin = dv;
        } catch {}
      }
      // 传原始布尔 true 启用捕获阶段，物理免疫页面篡改 Object.prototype.signal / Object.prototype.once
      try { callFn.call(addEvt, targetWin, 'copy', blockCopy, true); } catch {}
      try { callFn.call(addEvt, targetWin, 'cut', blockCopy, true); } catch {}
    };
    armTargetWindow(null);
    const execDesc = getOwnPropDesc(docProto, 'execCommand');
    if (execDesc && execDesc.configurable !== false && typeof execDesc.value === 'function') {
      const origExec = execDesc.value;
      defineProp(docProto, 'execCommand', {
        value: function execCommand(commandId, showUI, value) {
          if (typeof commandId === 'symbol') return false;
          const cmd = strCtor(commandId);
          const norm = callFn.call(strTrim, callFn.call(strToLower, cmd));
          if (norm === 'copy' || norm === 'cut') return false;
          return callFn.call(origExec, this, cmd, showUI, value);
        },
        writable: false,
        configurable: false,
        enumerable: true,
      });
    }
    const wrapDocReset = function (methodName) {
      const desc = getOwnPropDesc(docProto, methodName);
      if (!desc || desc.configurable === false || typeof desc.value !== 'function') return;
      const orig = desc.value;
      defineProp(docProto, methodName, {
        value: function () {
          try {
            return applyFn.call(orig, this, arguments);
          } finally {
            armTargetWindow(this);
          }
        },
        writable: false,
        configurable: false,
        enumerable: true,
      });
    };
    wrapDocReset('open');
    wrapDocReset('write');
    wrapDocReset('writeln');
  } catch {}
})();`;

const ISOLATED_GUARD_CDP_TIMEOUT_MS = 3_000;

/**
 * 为隔离页签安装 CDP `Page.addScriptToEvaluateOnNewDocument` 剪贴板守卫（普通页签零开销跳过）。
 * 若安装失败，fail-closed 标记 `secretRegistry.markPreloadError(ctxId)`、重置采集就绪标志（防僵尸页绕过清理或继续 loadURL）并抛出。
 */
export async function armIsolatedClipboardGuard(
  tab: Pick<WebTab, 'id' | 'secretContextId' | 'partitionOverride' | 'url' | 'frameReady' | 'captureReady' | 'clipboardGuardReady'>,
  dbg: Pick<Electron.Debugger, 'sendCommand'>,
  registry?: SecretContextRegistry,
  isCurrent?: () => boolean,
): Promise<void> {
  if (!isTabIsolated(tab)) return;
  if (isCurrent && !isCurrent()) return;
  tab.clipboardGuardReady = false;
  try {
    // 隔离页签硬性要求开启 `Target.setAutoAttach(waitForDebuggerOnStart: true)`，
    // 严禁接受普通页签的静默降级，确保任意跨站 OOPIF 均在首脚本前暂停并注入剪贴板守卫。
    await withTimeout(
      dbg.sendCommand('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      }),
      ISOLATED_GUARD_CDP_TIMEOUT_MS,
      'ISOLATED_AUTOATTACH_TIMEOUT',
    );
    await withTimeout(
      dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
        source: ISOLATED_CLIPBOARD_GUARD_SCRIPT,
      }),
      ISOLATED_GUARD_CDP_TIMEOUT_MS,
      'ISOLATED_CLIPBOARD_GUARD_TIMEOUT',
    );
    const hasLoadedDoc = Boolean(tab.url && tab.url !== 'about:blank');
    const evalPromise = withTimeout(
      dbg.sendCommand('Runtime.evaluate', {
        expression: ISOLATED_CLIPBOARD_GUARD_SCRIPT,
        silent: true,
      }),
      ISOLATED_GUARD_CDP_TIMEOUT_MS,
      'ISOLATED_CLIPBOARD_GUARD_EVAL_TIMEOUT',
    );
    if (hasLoadedDoc) {
      await evalPromise;
    } else {
      await evalPromise.catch(() => undefined);
    }
    if (!isCurrent || isCurrent()) {
      tab.clipboardGuardReady = true;
    }
  } catch (err) {
    tab.clipboardGuardReady = false;
    tab.frameReady = false;
    tab.captureReady = false;
    const ctxId = secretContextIdOfTab(tab);
    if (ctxId) registry?.markPreloadError(ctxId);
    log.error('web.preload', 'isolated tab CDP clipboard guard install failed', { tabId: tab.id }, err);
    throw err;
  }
}

/**
 * 为跨站 OOPIF 子 `iframe` CDP target 在 `Runtime.runIfWaitingForDebugger` 放行前注入
 * `ISOLATED_CLIPBOARD_GUARD_SCRIPT`（根治跨站 OOPIF 独立 target 绕过 `document.open()` 剪贴板防线）。
 * 失败时 fail-closed 标记 `markPreloadError(ctxId)` 并返回 `false`。
 */
export async function armIsolatedSubtargetClipboardGuard(
  tab: Pick<WebTab, 'id' | 'secretContextId' | 'partitionOverride'>,
  dbg: Pick<Electron.Debugger, 'sendCommand'> | null | undefined,
  sessionId: string,
  registry?: SecretContextRegistry,
  targetUrl?: string,
  waitingForDebugger?: boolean,
): Promise<boolean> {
  if (!isTabIsolated(tab)) return true;
  if (!dbg || !sessionId) {
    const ctxId = secretContextIdOfTab(tab);
    if (ctxId) registry?.markPreloadError(ctxId);
    return false;
  }
  try {
    await withTimeout(
      dbg.sendCommand('Page.enable', {}, sessionId),
      ISOLATED_GUARD_CDP_TIMEOUT_MS,
      'ISOLATED_OOPIF_PAGE_ENABLE_TIMEOUT',
    );
    await withTimeout(
      dbg.sendCommand(
        'Page.addScriptToEvaluateOnNewDocument',
        { source: ISOLATED_CLIPBOARD_GUARD_SCRIPT },
        sessionId,
      ),
      ISOLATED_GUARD_CDP_TIMEOUT_MS,
      'ISOLATED_OOPIF_GUARD_TIMEOUT',
    );
    // 递归自动挂载跨站孙级 OOPIF（A -> B -> C），失败/超时绝不静默吞错（fail-closed）
    await withTimeout(
      dbg.sendCommand(
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
        sessionId,
      ),
      ISOLATED_GUARD_CDP_TIMEOUT_MS,
      'ISOLATED_OOPIF_AUTOATTACH_TIMEOUT',
    );
    // 仅在非暂停态 reattach（`waitingForDebugger === false`，含已提交的 `about:blank` 帧）或旧调用省略
    // `waitingForDebugger` 且带非空 URL 时补跑 `Runtime.evaluate`；新建暂停态 OOPIF（`waitingForDebugger === true`）
    // 严格跳过，防即使 Chromium 预填 `targetInfo.url` 时在暂停态求值超时误锁死 `preloadError`。
    const shouldEvalExistingDoc =
      waitingForDebugger === false ||
      (waitingForDebugger === undefined && Boolean(targetUrl && targetUrl !== 'about:blank'));
    if (shouldEvalExistingDoc) {
      await withTimeout(
        dbg.sendCommand(
          'Runtime.evaluate',
          { expression: ISOLATED_CLIPBOARD_GUARD_SCRIPT, silent: true },
          sessionId,
        ),
        ISOLATED_GUARD_CDP_TIMEOUT_MS,
        'ISOLATED_OOPIF_EVAL_TIMEOUT',
      );
    }
    return true;
  } catch (err) {
    const ctxId = secretContextIdOfTab(tab);
    if (ctxId) registry?.markPreloadError(ctxId);
    log.error('web.preload', 'isolated OOPIF CDP clipboard guard install failed', { tabId: tab.id }, err);
    return false;
  }
}

/** 隔离页签必须待 `clipboardGuardReady === true` 才算采集就绪（防 `ensureDebugger` / `agentCdpSend` 提前放行）。 */
export function isTabGuardReadyForCapture(
  tab: Pick<WebTab, 'secretContextId' | 'partitionOverride' | 'clipboardGuardReady'>,
): boolean {
  return !isTabIsolated(tab) || tab.clipboardGuardReady === true;
}

/** 桥侧目标暴露统一门控：除常规 `isTargetExposed` 外，隔离页签必须已布防 `clipboardGuardReady` 才对外暴露。 */
export function isTargetExposedForBridge(
  tab: Pick<WebTab, 'secretContextId' | 'partitionOverride' | 'clipboardGuardReady'>,
  exposed: boolean,
): boolean {
  return exposed && isTabGuardReadyForCapture(tab);
}

/** 清理被拒/超时 OOPIF 子会话的 `execCtxCache` 与可能残留的 `oopifs` 登记（零新增 `webAgentBridgeHost` 分支）。 */
export function evictRejectedOopifSession<T>(
  wcId: number | undefined,
  sid: string,
  execCtxCache: { clear(wcId: number, sessionId?: string): void },
  oopifs: { onDetached(wcId: number, params: Record<string, unknown>): T | undefined },
  emitOopif: (wcId: number, ev: { kind: 'detached'; target: T }) => void,
): void {
  if (wcId === undefined) return;
  execCtxCache.clear(wcId, sid);
  const removed = oopifs.onDetached(wcId, { sessionId: sid });
  if (removed) emitOopif(wcId, { kind: 'detached', target: removed });
}

/** 秘密填充前复核原生 debugger 已附着且隔离页签剪贴板守卫已布防。 */
export function isTabDebuggerReadyForSecretFill(
  tab: Pick<WebTab, 'dbg' | 'secretContextId' | 'partitionOverride' | 'clipboardGuardReady'> | undefined | null,
): boolean {
  return Boolean(tab?.dbg?.isAttached() && isTabGuardReadyForCapture(tab));
}

/** 纵深拦截：禁止向已 tainted 的具名隔离分区新建页签。 */
export function isIsolatedSpecTainted(
  iso: { secretContextId?: string },
  registry?: SecretContextRegistry,
): boolean {
  return Boolean(iso.secretContextId && registry?.isContextTainted(iso.secretContextId));
}

/** 批注 await 期间切为 tainted 时，最佳努力异步清理已落盘的粘贴图与元素裁图临时目录。 */
export async function cleanupAnnotationTempFiles(
  pastedPaths?: readonly string[],
  attachmentPath?: string,
): Promise<void> {
  if (pastedPaths) {
    for (const p of pastedPaths) {
      await unlink(p).catch(() => undefined);
    }
  }
  if (attachmentPath) {
    await rm(dirname(attachmentPath), { recursive: true, force: true }).catch(() => undefined);
  }
}

/** 隔离页签未布防剪贴板守卫或已触发 preloadError 时，阻断 `loadTabUrl` 继续加载不可信页面。 */
export function isIsolatedTabLoadBlocked(
  tab: Pick<WebTab, 'id' | 'secretContextId' | 'partitionOverride' | 'clipboardGuardReady'>,
  registry?: SecretContextRegistry,
): boolean {
  if (!isTabIsolated(tab)) return false;
  const ctxId = secretContextIdOfTab(tab);
  if (ctxId && registry?.hasPreloadError(ctxId)) return true;
  return tab.clipboardGuardReady !== true;
}

export function isTabIsolatedOrTainted(
  tab: Pick<WebTab, 'secretContextId' | 'partitionOverride'> | undefined | null,
  registry?: SecretContextRegistry,
): boolean {
  return isTabIsolated(tab) || isTabTainted(tab, registry);
}

export function isTabWebContentsLive(
  tab: Pick<WebTab, 'view'>,
  wcId: number | undefined,
): wcId is number {
  if (wcId === undefined) return false;
  const wc = tab.view?.webContents;
  return Boolean(wc && !wc.isDestroyed() && wc.id === wcId);
}

/** 判定是否应把当前 CDP 事件计入 `ExecutionContextCache`（含尚未 `onResumed` 的跨站 OOPIF `iframe` 子会话，防漏采 `isDefault: true` 主执行上下文）。 */
export function shouldCacheExecContextForSession(
  tab: Pick<WebTab, 'netSessions'>,
  wcId: number | undefined,
  sessionId: string | undefined,
  hasOopifSession: (id: number, sid: string) => boolean,
): wcId is number {
  if (wcId === undefined) return false;
  if (!sessionId) return true;
  return hasOopifSession(wcId, sessionId) || tab.netSessions.get(sessionId) === 'iframe';
}

/** 仅当页签存在且未处于 tainted 态时返回其 `view`（供 `fitPopup` / `attachAndShow` 统一防重挂）。 */
export function viewIfTabNotTainted(
  tab: WebTab | undefined | null,
  registry?: SecretContextRegistry,
): WebTab['view'] {
  if (!tab || isTabTainted(tab, registry)) return null;
  return tab.view;
}

/** 批注组入口污点守卫（下沉自 `webAnnotationRecorder.ts` 保持分支余量）。 */
export function resolveCleanAnnotationGroup(
  groups: ReadonlyMap<string, WebGroup>,
  sessionId: string,
  activeTab: (g: WebGroup) => WebTab,
  registry?: SecretContextRegistry,
): WebGroup | null {
  const g = groups.get(sessionId);
  if (!g || isTabTainted(activeTab(g), registry)) return null;
  return g;
}

/** 录制单步变更入口污点守卫（下沉自 `webAnnotationRecorder.ts` 保持分支余量）。 */
export function resolveCleanRecordEntry(
  groups: ReadonlyMap<string, WebGroup>,
  sessionId: string,
  resolveTab: (g: WebGroup) => WebTab | null,
  registry?: SecretContextRegistry,
): { g: WebGroup; tab: WebTab } | null {
  const g = groups.get(sessionId);
  if (!g) return null;
  const tab = resolveTab(g);
  if (!tab || isTabTainted(tab, registry)) return null;
  return { g, tab };
}

/**
 * 隔离/tainted 页签及客窗的 `before-input-event` 拦截判定：
 * - 出生期隔离即拦截全部 OS 剪贴板复制/剪切快捷键（含非拉丁键盘物理键码 `KeyC`/`KeyX`）；
 * - tainted 态额外抑制 DevTools / 批注 / 录制 / 书签 / 查找 / 地址栏 / 重载快捷键。
 */
export function isBlockedIsolatedOrTaintedInput(
  input: Electron.Input,
  isolated: boolean,
  tainted: boolean,
): boolean {
  if (input.type !== 'keyDown') return false;
  if (!isolated && !tainted) return false;
  const mod = Boolean(input.control || input.meta);
  const key = (input.key ?? '').toLowerCase();
  const code = input.code ?? '';
  // 剪贴板快捷键：全隔离与 tainted 一律阻断
  if (mod && !input.alt && (key === 'c' || key === 'x' || code === 'KeyC' || code === 'KeyX')) return true;
  if (input.control && key === 'insert') return true;
  if (input.shift && key === 'delete') return true;
  if (key === 'copy' || key === 'cut') return true;
  if (!tainted) return false;
  // tainted 态额外抑制观测/导航/工具条快捷键
  if (key === 'f5' || key === 'f12') return true;
  if (mod && (key === 'r' || code === 'KeyR')) return true;
  if (mod && input.shift && (key === 'i' || key === 'a' || key === 'e' || code === 'KeyI' || code === 'KeyA' || code === 'KeyE')) {
    return true;
  }
  if (mod && !input.alt && (key === 'd' || key === 'f' || key === 'l' || code === 'KeyD' || code === 'KeyF' || code === 'KeyL')) {
    return true;
  }
  return false;
}

export function shouldDenyPermissionCheck(
  partition: string,
  perm: string,
  registry?: SecretContextRegistry,
): boolean {
  if (isPartitionTainted(partition, registry)) return true;
  if (isIsolatedAgentPartition(partition) && isClipboardPermissionName(perm)) return true;
  return false;
}

export function shouldDenyDevicePermission(
  partition: string,
  registry?: SecretContextRegistry,
): boolean {
  return isPartitionTainted(partition, registry);
}

/**
 * `gatePermission` 最顶部拦截（早于全局 `policy === 'allow'`、`confirmFallbackPermission` 与日志）：
 * - 命中 tainted 上下文一律拒绝；
 * - 命中隔离分区剪贴板权限自出生即拒绝；
 * - 未知 `wc` 但其 `session` 属隔离分区时 fail-closed 拒绝。
 */
export function shouldDenyGatePermission(
  wc: Electron.WebContents,
  perm: string,
  hit: WebContentsOwnerHit | null,
  registry?: SecretContextRegistry,
): boolean {
  if (hit?.secretContextId && registry?.isContextTainted(hit.secretContextId)) return true;
  if (hit?.isolated && isClipboardPermissionName(perm)) return true;
  let ses: Electron.Session | undefined;
  try {
    ses = wc && !wc.isDestroyed() ? wc.session : undefined;
  } catch {
    ses = undefined;
  }
  const isoPart = partitionOfIsolatedSession(ses);
  if (isoPart) {
    if (isPartitionTainted(isoPart, registry)) return true;
    if (isClipboardPermissionName(perm)) return true;
    if (!hit) return true;
  }
  return false;
}

export function secretContextIdForPermissionHit(
  wc: Electron.WebContents,
  hit: WebContentsOwnerHit | null,
): string | undefined {
  if (hit?.secretContextId) return hit.secretContextId;
  try {
    const isoPart = wc && !wc.isDestroyed() ? partitionOfIsolatedSession(wc.session) : undefined;
    if (isoPart) return formatBuiltinSecretContextId(isoPart);
  } catch {
    /* ignore */
  }
  return undefined;
}

/** 密码 IPC（webPasswordCapture / webPasswordFill）统一纵深鉴权：放行普通用户页与普通 SSO 客窗，硬拒隔离/tainted/未知 sender。 */
export function resolveAllowedPasswordSender(
  groups: Iterable<WebGroup>,
  sender: Electron.WebContents,
  sessionFor: (partition: string) => Electron.Session,
  registry?: SecretContextRegistry,
): { sessionId: string; tabId?: string; secretContextId?: string } | null {
  if (!sender || sender.isDestroyed()) return null;
  try {
    if (partitionOfIsolatedSession(sender.session)) return null;
  } catch {
    return null;
  }
  const hit = findTabOrGuestByWc(groups, sender.id, sessionFor);
  if (!hit) return null;
  if (hit.isolated) return null;
  if (hit.secretContextId && registry?.isContextTainted(hit.secretContextId)) return null;
  return { sessionId: hit.g.sessionId, tabId: hit.tab?.id, secretContextId: hit.secretContextId };
}

/** 下载 `will-download` 的 `(partition, wc)` 双路 fail-closed 判定。 */
export function resolveDownloadTaintDecision(params: {
  wc: Electron.WebContents | undefined;
  partition?: string;
  groups: Iterable<WebGroup>;
  sessionFor?: (partition: string) => Electron.Session;
  registry?: SecretContextRegistry;
}):
  | { allow: false }
  | { allow: true; hit: WebContentsOwnerHit | null; isIsolated: boolean; secretContextId?: string } {
  const { wc, partition, groups, sessionFor, registry } = params;
  const wcAlive = Boolean(wc && !wc.isDestroyed());
  let sesIsoPart: string | undefined;
  if (wcAlive) {
    try {
      sesIsoPart = partitionOfIsolatedSession(wc!.session);
    } catch {
      sesIsoPart = undefined;
    }
  }
  const effectivePart = partition || sesIsoPart;
  const hit = wcAlive ? findTabOrGuestByWc(groups, wc!.id, sessionFor) : null;
  const isIso = Boolean(
    hit?.isolated || (effectivePart && isIsolatedAgentPartition(effectivePart)),
  );
  const secretContextId =
    hit?.secretContextId ??
    (effectivePart && isIsolatedAgentPartition(effectivePart)
      ? formatBuiltinSecretContextId(effectivePart)
      : undefined);

  if (secretContextId && registry?.isContextTainted(secretContextId)) {
    return { allow: false };
  }
  if (isIso && (!wcAlive || !hit)) {
    return { allow: false };
  }
  return { allow: true, hit, isIsolated: isIso, secretContextId };
}

// ---------------------------------------------------------------------------
// 5. 状态投影、弹出窗标题、操作守卫与日志脱敏
// ---------------------------------------------------------------------------

export function buildGuardedWebViewState(
  g: WebGroup,
  tab: WebTab,
  raw: Omit<WebViewStateNormal, 'tainted' | 'tabs'>,
  registry?: SecretContextRegistry,
): WebViewState {
  const tabs: WebTabInfo[] = g.tabs.map((t): WebTabInfo => {
    if (isTabTainted(t, registry)) {
      return {
        id: t.id,
        tainted: true,
        frozen: t.frozen,
        keepAlive: t.keepAlive,
        owner: t.owner,
        sessionId: t.sessionId,
      };
    }
    const normal: WebTabInfoNormal = {
      id: t.id,
      tainted: false,
      title: t.title,
      url: t.url,
      frozen: t.frozen,
      keepAlive: t.keepAlive,
      owner: t.owner,
      sessionId: t.sessionId,
    };
    return normal;
  });

  if (isTabTainted(tab, registry)) {
    const taintedState: WebViewStateTainted = {
      sessionId: raw.sessionId,
      epoch: raw.epoch,
      status: raw.status,
      tainted: true,
      canBack: false,
      canForward: false,
      annotating: false,
      annotationCount: 0,
      recording: { active: false, paused: false, stepCount: 0 },
      consoleErrorCount: 0,
      netErrorCount: 0,
      downloadActive: raw.downloadActive,
      downloadUnread: raw.downloadUnread,
      downloadFailed: raw.downloadFailed,
      narrowViewport: raw.narrowViewport,
      viewportPreset: raw.viewportPreset,
      visible: false,
      popped: raw.popped,
      ownership: raw.ownership,
      annotateSupported: false,
      tabs,
      activeTabId: raw.activeTabId,
      tabLimit: raw.tabLimit,
      devtoolsOpen: false,
      devtoolsMode: raw.devtoolsMode,
    };
    return taintedState;
  }

  return {
    ...raw,
    tainted: false,
    tabs,
  };
}

export function buildGuardedPopupTitle(
  g: WebGroup,
  tab: WebTab,
  registry?: SecretContextRegistry,
): string {
  const session = (g.sessionTitle ?? '').split(' · ')[0]?.trim() ?? '';
  if (isTabTainted(tab, registry)) {
    return session ? `${session} · Protected tab` : 'CyberSlots Browser · Protected tab';
  }
  const parts: string[] = [];
  if (session) parts.push(session);
  const page = tab.title.trim();
  if (page && page !== session) parts.push(page);
  else if (!page && tab.url) {
    try {
      parts.push(new URL(tab.url).host);
    } catch {
      /* about:blank 等非 URL：跳过 */
    }
  }
  return parts.join(' · ') || 'CyberSlots Browser';
}

export function canTrustCertOnTab(tab: WebTab, registry?: SecretContextRegistry): boolean {
  return Boolean(tab.certError && !isTabIsolated(tab) && !isTabTainted(tab, registry));
}

export function trustableCertOfTab(
  tab: WebTab,
  registry?: SecretContextRegistry,
): WebTab['certError'] {
  return canTrustCertOnTab(tab, registry) ? tab.certError : undefined;
}

export function isTabActionAllowed(
  tab: WebTab | undefined | null,
  registry?: SecretContextRegistry,
): boolean {
  return Boolean(tab && !tab.dead && !isTabTainted(tab, registry));
}

export function isTabViewOpAllowed(
  tab: WebTab | undefined | null,
  registry?: SecretContextRegistry,
): tab is WebTab & { view: NonNullable<WebTab['view']> } {
  return Boolean(tab && !tab.dead && tab.view && !isTabTainted(tab, registry));
}

export function isTabAnnotateAllowed(
  tab: WebTab | undefined | null,
  registry?: SecretContextRegistry,
): boolean {
  return Boolean(tab && /^https?:/.test(tab.url) && !tab.dead && !tab.frozen && !isTabTainted(tab, registry));
}

export function isActiveTabIsolatedOrTainted(
  g: WebGroup | undefined,
  activeTab: (g: WebGroup) => WebTab,
  registry?: SecretContextRegistry,
  allGroups?: Iterable<WebGroup>,
): boolean {
  if (g) {
    if (g.tabs.length === 0) return false;
    const tab = activeTab(g);
    return isTabIsolated(tab) || isTabTainted(tab, registry);
  }
  // 缺 sessionId 的全局 noteUrl 入口 fail-closed：任一活跃组存在隔离/tainted 页签或全局存在 tainted 上下文时均跳过写入 urlPool
  if (registry?.hasAnyTaintedContext()) return true;
  if (allGroups) {
    for (const grp of allGroups) {
      if (grp.tabs.length === 0) continue;
      const tab = activeTab(grp);
      if (isTabIsolated(tab) || isTabTainted(tab, registry)) return true;
    }
  }
  return false;
}

export function redactLogUrlForTab(
  tab: Pick<WebTab, 'partitionOverride' | 'secretContextId'> | undefined | null,
  url: string,
  registry?: SecretContextRegistry,
): string | undefined {
  if (isTabIsolated(tab) || isTabTainted(tab, registry)) return undefined;
  return redactUrlForTool(url);
}

export function redactFailLoadDescForTab(
  tab: Pick<WebTab, 'partitionOverride' | 'secretContextId'> | undefined | null,
  desc: string,
  registry?: SecretContextRegistry,
): string | undefined {
  if (isTabIsolated(tab) || isTabTainted(tab, registry)) return undefined;
  return desc;
}

/**
 * mTLS 客户端证书出生期隔离处理器（供 `src/main/index.ts` `app.on('select-client-certificate')` 无分支委托）：
 * - 在检查 `list.length` 之前先按 `findTabOrGuestByWc(wc.id)` 解析归属；
 * - 非本内置浏览器所属 `wc` 直接 `callback()` 放行；
 * - 任何隔离分区（自出生起）或 tainted 上下文（含 `ownsWebContents` 为真但未命中非隔离页签/客窗的 fail-closed 兜底）
 *   一律 `event.preventDefault(); callback();`，且日志同时省略 `url` 与 `subject`；
 * - 普通用户页签 / 普通 SSO 客窗保留唯一证书自动选择行为并将 `url` 经 `redactUrlForTool` 脱敏。
 */
export function handleSelectClientCertificate(opts: {
  event: { preventDefault(): void };
  wc: { id: number } | null | undefined;
  url: string;
  list: ReadonlyArray<{ subjectName?: string }>;
  callback: (cert?: unknown) => void;
  webBrowser?: {
    ownsWebContents(webContentsId: number): boolean;
    findTabOrGuestByWc(webContentsId: number): WebContentsOwnerHit | null;
  };
  secretRegistry?: SecretContextRegistry;
  logger: {
    info(scope: string, msg: string, data?: Record<string, unknown>): void;
    warn(scope: string, msg: string, data?: Record<string, unknown>): void;
  };
}): void {
  const { event, wc, url, list, callback, webBrowser, secretRegistry, logger } = opts;
  if (!wc || !webBrowser) {
    callback();
    return;
  }
  const hit = webBrowser.findTabOrGuestByWc(wc.id);
  const owned = Boolean(hit) || webBrowser.ownsWebContents(wc.id);
  if (!owned) {
    callback();
    return;
  }
  const isBlocked =
    !hit ||
    hit.isolated ||
    Boolean(hit.secretContextId && secretRegistry?.isContextTainted(hit.secretContextId));
  if (isBlocked) {
    event.preventDefault();
    logger.info('web.cert', 'mTLS client certificate auto-selection blocked for isolated/tainted context', {
      count: list.length,
    });
    callback();
    return;
  }
  const safeUrl = redactUrlForTool(url);
  if (list.length === 1 && list[0]) {
    event.preventDefault();
    logger.info('web.cert', 'mTLS client certificate auto-selected', {
      url: safeUrl,
      subject: list[0].subjectName,
    });
    callback(list[0]);
  } else {
    logger.warn('web.cert', 'mTLS client certificate selection skipped', {
      url: safeUrl,
      count: list.length,
    });
    callback();
  }
}

export function markTabPreloadError(
  tab: Pick<WebTab, 'partitionOverride' | 'secretContextId'> | undefined | null,
  registry?: SecretContextRegistry,
): void {
  const ctxId = secretContextIdOfTab(tab);
  if (ctxId) registry?.markPreloadError(ctxId);
}

export function isRecorderTabBlocked(
  tab: WebTab | undefined | null,
  registry?: SecretContextRegistry,
): boolean {
  return !tab || tab.dead || isTabTainted(tab, registry);
}

export function isRecorderTabViewBlocked(
  tab: WebTab | undefined | null,
  registry?: SecretContextRegistry,
): boolean {
  return !tab || tab.dead || !tab.view || isTabTainted(tab, registry);
}

export function isNotifyTabBlocked(
  tab: WebTab | undefined | null,
  registry?: SecretContextRegistry,
): boolean {
  return (
    !tab ||
    tab.dead ||
    !tab.view ||
    tab.view.webContents.isDestroyed() ||
    isTabIsolated(tab) ||
    isTabTainted(tab, registry)
  );
}

export function isPasswordPendingEntryBlocked(
  pending: { sessionId?: string; tabId?: string; secretContextId?: string } | undefined,
  groups: Map<string, WebGroup>,
  registry?: SecretContextRegistry,
): boolean {
  if (!pending) return false;
  if (pending.secretContextId) return true;
  if (pending.sessionId && pending.tabId) {
    const tab = groups.get(pending.sessionId)?.tabs.find((t) => t.id === pending.tabId);
    if (tab && (isTabIsolated(tab) || isTabTainted(tab, registry))) return true;
  }
  return false;
}

export function buildTabIsolationFields(iso: {
  partitionOverride?: string;
  ephemeralPartition?: boolean;
  secretContextId?: string;
}): Pick<WebTab, 'partitionOverride' | 'ephemeralPartition' | 'secretContextId'> {
  return {
    ...(iso.partitionOverride ? { partitionOverride: iso.partitionOverride } : {}),
    ...(iso.ephemeralPartition ? { ephemeralPartition: true } : {}),
    ...(iso.secretContextId ? { secretContextId: iso.secretContextId } : {}),
  };
}

export function buildAgentNewTabResult(
  targetId: string,
  tabId: string,
  iso: { partitionOverride?: string; secretContextId?: string },
): { targetId: string; tabId: string; partitionOverride?: string; secretContextId?: string } {
  return {
    targetId,
    tabId,
    ...(iso.partitionOverride ? { partitionOverride: iso.partitionOverride } : {}),
    ...(iso.secretContextId ? { secretContextId: iso.secretContextId } : {}),
  };
}

export function noteDialogSignalIfClean(
  tab: WebTab,
  d: { type?: string; message?: string },
  registry?: SecretContextRegistry,
): void {
  if (isTabIsolated(tab) || isTabTainted(tab, registry)) return;
  noteRecordSignal(
    tab,
    'dialog',
    String(d.type || 'dialog') + (d.message ? ' "' + String(d.message).slice(0, 60) + '"' : ''),
  );
}

export function isTabEligibleForAgentStorage(
  tab: WebTab | undefined | null,
  registry?: SecretContextRegistry,
): tab is WebTab {
  return Boolean(tab && !tab.dead && tab.view && /^https?:/.test(tab.url) && !isTabTainted(tab, registry));
}

export function filterTabDebugSnapshot(tab: WebTab): {
  console: WebTab['consoleLog'];
  network: WebTab['netLog'];
} {
  const current = tab.debugDocumentSeq;
  if (tab.debugPreserve) {
    return { console: [...tab.consoleLog], network: tab.netLog.map((e) => ({ ...e })) };
  }
  return {
    console: tab.consoleLog.filter((entry) => entry.navigationId === current || entry.navigationId === undefined),
    network: tab.netLog
      .filter((entry) => entry.navigationId === current || entry.navigationId === undefined)
      .map((e) => ({ ...e })),
  };
}

export function canKeepRecordedStep(params: {
  groups: Map<string, WebGroup>;
  g: WebGroup;
  tab: WebTab;
  startEpoch: number;
  startTabId: string;
  startRecGen: number;
  genBefore: number;
  registry?: SecretContextRegistry;
}): boolean {
  const { groups, g, tab, startEpoch, startTabId, startRecGen, genBefore, registry } = params;
  return (
    isTabReadStillClean(tab, genBefore, registry) &&
    groups.get(g.sessionId) === g &&
    g.epoch === startEpoch &&
    tab.id === startTabId &&
    (tab.recordGeneration ?? 0) === startRecGen &&
    g.tabs.includes(tab)
  );
}

// ---------------------------------------------------------------------------
// 6. `onTainted(secretContextId)` 同步清场
// ---------------------------------------------------------------------------

export interface WebTaintCleanupHost {
  groups: Map<string, WebGroup>;
  activeTab: (g: WebGroup) => WebTab;
  unmountOffscreen: (g: WebGroup, tab: WebTab) => void;
  activateTab: (sessionId: string, tabId: string) => void;
  settlePermPendingForContext: (secretContextId: string) => void;
  dropPendingPasswordForContext: (secretContextId: string) => void;
  purgeDownloadsForContext: (secretContextId: string) => void;
  sweepRecordCrops: (tab: WebTab) => void;
  pushState: (g: WebGroup) => void;
  send: (channel: string, payload: unknown) => void;
  sendDebugAware: (channel: string, payload: unknown) => void;
  bumpFreezeSeq: (g: WebGroup) => void;
  registry: SecretContextRegistry;
}

export function handleWebContextTainted(host: WebTaintCleanupHost, secretContextId: string): void {
  host.settlePermPendingForContext(secretContextId);
  host.dropPendingPasswordForContext(secretContextId);
  host.purgeDownloadsForContext(secretContextId);

  for (const g of host.groups.values()) {
    let groupTouched = false;
    let activeTainted = false;

    // 1. 销毁归属该 secretContextId 的全部隔离客窗
    if (g.popupGuestMeta) {
      for (const [guestWin, meta] of [...g.popupGuestMeta.entries()]) {
        if (meta.secretContextId !== secretContextId) continue;
        groupTouched = true;
        g.popupGuestMeta.delete(guestWin);
        g.popupGuests.delete(guestWin);
        try {
          if (!guestWin.isDestroyed()) guestWin.destroy();
        } catch {
          /* ignore */
        }
      }
    }

    // 2. 强制离屏、关 DevTools、停录/停批注并清空全部缓冲
    for (const tab of g.tabs) {
      if (secretContextIdOfTab(tab) !== secretContextId) continue;
      groupTouched = true;
      if (tab.id === g.activeTabId) activeTainted = true;

      try {
        const wc = tab.view?.webContents;
        if (wc && !wc.isDestroyed() && wc.isDevToolsOpened()) wc.closeDevTools();
      } catch {
        /* ignore */
      }
      tab.devtoolsOpen = false;
      tab.annotating = false;
      tab.recording = false;
      tab.recordPaused = false;
      host.sweepRecordCrops(tab);
      resetRecordState(tab);

      tab.consoleLog = [];
      tab.consoleErrors = [];
      tab.consoleErrorEntries = [];
      tab.netErrors = [];
      tab.netErrorEntries = [];
      tab.recentConsoleFingerprints?.clear();
      clearNetBuffers(tab);
      tab.debugPending = { console: [], network: [] };
      if (tab.debugFlushTimer) {
        clearTimeout(tab.debugFlushTimer);
        tab.debugFlushTimer = null;
      }
      tab.debugWatch = false;
      tab.errorCode = undefined;
      tab.errorText = undefined;
      tab.certError = undefined;

      host.unmountOffscreen(g, tab);
    }

    if (!groupTouched) continue;
    host.bumpFreezeSeq(g);

    if (activeTainted) {
      g.annotations = [];
      host.send(IPC.webAnnotationsSync, { sessionId: g.sessionId, items: [] });
      host.sendDebugAware(IPC.webDebugEvent, {
        sessionId: g.sessionId,
        epoch: g.epoch,
        tabId: g.activeTabId,
        console: [],
        network: [],
      });
      const safeTab = g.tabs.find((t) => !isTabTainted(t, host.registry));
      if (safeTab) {
        host.activateTab(g.sessionId, safeTab.id);
        continue;
      }
      g.visible = false;
      const active = host.activeTab(g);
      if (active.view && !active.view.webContents.isDestroyed()) {
        try {
          active.view.setBounds(OFF);
        } catch {
          /* ignore */
        }
      }
    }

    host.pushState(g);
  }
}
