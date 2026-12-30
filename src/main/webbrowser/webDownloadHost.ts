/**
 * 内置浏览器下载管理宿主（从 WebBrowserService 拆出）：
 *  - will-download 接线（Electron DownloadItem → WebDownloadStore 状态机）
 *  - 进度节流与计数缓存推送
 *  - 打开/显示/暂停/继续/取消/断点重试动作执行
 */
import { app, shell, type BrowserWindow } from 'electron';
import { existsSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { IPC } from '../../shared/ipc';
import type { WebDownloadCmd, WebDownloadEvent, WebDownloadItem, WebDownloadState, WebShortcutEvent } from '../../shared/webBrowser';
import type { SecretContextRegistry } from '../infra/secretContextRegistry';
import { log } from '../log/logger';
import { noteRecordSignal } from './recordEvidence';
import { WebDownloadStore, isTerminal, uniqueTargetPath, type DownloadRecord } from './downloadStore';
import {
  WebAgentDownloadReader,
  type AgentDownloadReadResult,
  type AgentDownloadSnapshotItem,
  type AgentDownloadVerifyResult,
} from './downloadAgent';
import { tabOwnerSessionId } from './webAgentGroupScope';
import { DOWNLOAD_PUSH_MS, type WebGroup, type WebTab } from './webBrowserTypes';
import { resolveDownloadTaintDecision } from './webSecretTaintGuard';

export interface WebDownloadEnv {
  groups: Map<string, WebGroup>;
  activeTab: (g: WebGroup) => WebTab;
  send: (channel: string, payload: unknown) => void;
  pushState: (g: WebGroup) => void;
  findTabByWc: (webContentsId: number) => { g: WebGroup; tab: WebTab } | null;
  resolveGroupSessionId: (sessionId: string) => string;
  sessionFor?: (partition: string) => Electron.Session;
  secretRegistry?: SecretContextRegistry;
  getSecretRegistry?: () => SecretContextRegistry | undefined;
  focusMainWindow?: () => void;
  sendPopupShortcut?: (popup: BrowserWindow, evt: WebShortcutEvent) => void;
}

function safeHost(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}

export class WebDownloadHost {
  private readonly downloads = new WebDownloadStore();
  private readonly agentDownloads: WebAgentDownloadReader;
  private readonly liveDownloads = new Map<string, Electron.DownloadItem>();
  private readonly dlTick = new Map<string, number>();
  private readonly dlCountsCache = new Map<string, string>();
  /** tainted 清场已移除的下载 id 集合（clearAll 保留至 done 事件消费，确保二次异步删盘且零路径日志）。 */
  private readonly purgedTaintedIds = new Set<string>();

  constructor(private readonly env: WebDownloadEnv) {
    this.agentDownloads = new WebAgentDownloadReader({
      store: this.downloads,
      resolveGroupSessionId: env.resolveGroupSessionId,
      downloadDir: () => this.downloadDir(),
      isContextTainted: (ctxId) => Boolean(this.registry()?.isContextTainted(ctxId)),
      taintedGeneration: () => this.registry()?.taintedGeneration() ?? 0,
    });
  }

  private registry(): SecretContextRegistry | undefined {
    return this.env.secretRegistry ?? this.env.getSecretRegistry?.();
  }

  private downloadDir(): string {
    return join(app.getPath('downloads'), 'CyberSlots');
  }

  counts(sessionId: string): { active: number; unread: number; failed: number } {
    return this.downloads.counts(sessionId);
  }

  clearCountsCache(sessionId: string): void {
    this.dlCountsCache.delete(sessionId);
  }

  clearAll(): void {
    this.liveDownloads.clear();
    this.dlTick.clear();
    this.dlCountsCache.clear();
  }

  /** 上下文进入 tainted 态时全表扫描清理（不依赖 sessionId 非空）：取消在途项、删盘、清账并广播 removed。 */
  purgeContext(secretContextId: string): void {
    const matched = this.downloads.listBySecretContext(secretContextId);
    if (matched.length === 0) return;
    const removedBySession = new Map<string, string[]>();
    for (const rec of matched) {
      const live = this.liveDownloads.get(rec.id);
      // 仅仍在途的下载才会再次触发 done 事件；已终态条目直接删盘清账，避免 purgedTaintedIds 无界增长
      if (live) {
        this.purgedTaintedIds.add(rec.id);
      }
      this.liveDownloads.delete(rec.id);
      this.dlTick.delete(rec.id);
      if (live) {
        try { live.cancel(); } catch { /* ignore */ }
      }
      void rm(rec.savePath, { force: true }).catch(() => undefined);
      this.downloads.forceRemove(rec.id);
      if (rec.sessionId) {
        let list = removedBySession.get(rec.sessionId);
        if (!list) {
          list = [];
          removedBySession.set(rec.sessionId, list);
        }
        list.push(rec.id);
      }
    }
    for (const [sid, ids] of removedBySession) {
      this.emitDownloadRemoved(sid, ids);
      this.syncDownloadCounts(sid);
    }
  }

  private isRecordTainted(rec: DownloadRecord): boolean {
    return Boolean(rec.secretContextId && this.registry()?.isContextTainted(rec.secretContextId));
  }

  /** will-download 接线：`(partition, wc)` 双路污点闸门 → 登记记录 → 钉死落盘路径 → 节流推进度 → 终态收口。 */
  trackDownload(item: Electron.DownloadItem, wc: Electron.WebContents | undefined, partition?: string): void {
    const gate = resolveDownloadTaintDecision({
      wc,
      partition,
      groups: this.env.groups.values(),
      sessionFor: this.env.sessionFor,
      registry: this.registry(),
    });
    if (!gate.allow) {
      try { item.cancel(); } catch { /* ignore */ }
      return;
    }
    const dlHit = wc ? this.env.findTabByWc(wc.id) : null;
    if (dlHit && !gate.isIsolated) {
      noteRecordSignal(dlHit.tab, 'download', String(item.getFilename() || 'download').slice(0, 60));
    }
    const g = gate.hit?.g ?? this.ownerGroupOfWc(wc);
    const sessionId = g?.sessionId ?? '';
    const url = item.getURL();
    const dir = this.downloadDir();
    try { mkdirSync(dir, { recursive: true }); } catch { /* 目录不可写时让 Electron 走默认路径 */ }
    const name = item.getFilename() || `download-${Date.now()}`;
    const target = uniqueTargetPath(dir, name, existsSync);
    item.setSavePath(target);
    const rec = this.downloads.add({
      sessionId,
      filename: name,
      host: safeHost(url),
      url,
      savePath: target,
      totalBytes: item.getTotalBytes(),
      wcId: wc && !wc.isDestroyed() ? wc.id : 0,
      startedAt: Date.now(),
      ...(dlHit?.tab.owner === 'agent'
        ? {
            agentOwnerSessionId: tabOwnerSessionId(dlHit.g, dlHit.tab),
            originTabKey: `${dlHit.g.epoch}:${dlHit.tab.id}`,
          }
        : {}),
      ...(gate.secretContextId ? { secretContextId: gate.secretContextId } : {}),
    });
    this.liveDownloads.set(rec.id, item);
    // 进度：updated 触发极频 → 节流推送；状态流转（暂停 / 可续传能力变化）恒推。
    item.on('updated', () => {
      if (this.purgedTaintedIds.has(rec.id) || this.isRecordTainted(rec)) return;
      const cur = this.downloads.get(rec.id);
      // 终态守卫：done 之后迟到的 updated 不得把终态改回在途（否则该行永远不可移除、
      // downloadActive 永远 +1，且不可自愈）。
      if (!cur || isTerminal(cur.state)) return;
      const total = item.getTotalBytes();
      // 状态取值以 Electron 为准（getState 给 progressing/interrupted），
      // 暂停态由 isPaused 叠加 —— 不用布尔硬算，否则「暂停中被中断」会闪回 progressing。
      const state: WebDownloadState = item.getState() === 'interrupted'
        ? 'interrupted'
        : item.isPaused() ? 'paused' : 'progressing';
      const resumable = item.canResume();
      const changed = state !== cur.state || resumable !== cur.resumable;
      this.downloads.patch(rec.id, {
        receivedBytes: item.getReceivedBytes(),
        totalBytes: total > 0 ? total : cur.totalBytes,
        state,
        resumable,
      });
      const now = Date.now();
      if (!changed && now - (this.dlTick.get(rec.id) ?? 0) < DOWNLOAD_PUSH_MS) return;
      this.dlTick.set(rec.id, now);
      const next = this.downloads.get(rec.id);
      if (next) this.emitDownload(sessionId, next);
      if (changed) this.syncDownloadCounts(sessionId);
    });
    item.once('done', (_e, state) => {
      this.liveDownloads.delete(rec.id);
      this.dlTick.delete(rec.id);
      const terminal = state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted';
      const done = this.downloads.finish(rec.id, terminal, Date.now());
      if (this.purgedTaintedIds.delete(rec.id)) {
        void rm(target, { force: true }).catch(() => undefined);
        return;
      }
      if (!done) return;
      log.info('web.download', 'download finished', { ...(gate.isIsolated ? {} : { path: target }), state });
      this.emitDownload(sessionId, done);
      this.syncDownloadCounts(sessionId);
    });
    this.emitDownload(sessionId, rec);
    this.syncDownloadCounts(sessionId);
    log.info('web.download', 'download started', {
      sessionId,
      ...(gate.isIsolated ? {} : { host: rec.host }),
      totalBytes: rec.totalBytes,
    });
  }

  /** 下载发起方 → 所属组：先查组内 tab 的 view，再查原生客窗（都找不到 = 无归属）。 */
  private ownerGroupOfWc(wc: Electron.WebContents | undefined): WebGroup | null {
    if (!wc || wc.isDestroyed()) return null;
    const id = wc.id;
    for (const g of this.env.groups.values()) {
      const tab = g.tabs.find((t) => t.view && !t.view.webContents.isDestroyed() && t.view.webContents.id === id);
      if (tab) return g;
      for (const guest of g.popupGuests) {
        if (!guest.isDestroyed() && guest.webContents.id === id) return g;
      }
    }
    return null;
  }

  /** 下载明细推送（主窗 + 弹出窗同源，与 pushState 同一扇出口径）。 */
  private emitDownload(sessionId: string, rec: DownloadRecord): void {
    if (!sessionId) return;
    this.emitDownloadEvent(sessionId, { sessionId, item: this.downloads.toView(rec) });
  }

  private emitDownloadRemoved(sessionId: string, ids: string[]): void {
    if (!sessionId || ids.length === 0) return;
    this.emitDownloadEvent(sessionId, { sessionId, removed: ids });
  }

  private emitDownloadEvent(sessionId: string, evt: WebDownloadEvent): void {
    this.env.send(IPC.webDownloadEvent, evt);
    const g = this.env.groups.get(sessionId);
    if (g?.popup && !g.popup.isDestroyed()) g.popup.webContents.send(IPC.webDownloadEvent, evt);
  }

  /** 计数变化才 pushState：进度事件只走明细通道，避免逐帧全量广播。 */
  private syncDownloadCounts(sessionId: string): void {
    if (!sessionId) return;
    const g = this.env.groups.get(sessionId);
    if (!g) return;
    const c = this.downloads.counts(sessionId);
    const sig = `${c.active}|${c.unread}|${c.failed}`;
    if (this.dlCountsCache.get(sessionId) === sig) return;
    this.dlCountsCache.set(sessionId, sig);
    this.env.pushState(g);
  }

  /** 下载明细快照（新的在前；过滤已 tainted 条目）。 */
  downloadSnapshot(sessionId: string): WebDownloadItem[] {
    return this.downloads
      .list(sessionId)
      .filter((r) => !this.isRecordTainted(r))
      .map((r) => this.downloads.toView(r));
  }

  /** Agent 专用：只读调用方自己 agent 页签产生的下载，不带绝对路径/wcId/originTabKey。 */
  agentDownloadSnapshot(sessionId: string, originTabKey?: string): Promise<AgentDownloadSnapshotItem[]> {
    return this.agentDownloads.snapshot(sessionId, originTabKey);
  }

  /** Agent 专用：仅 completed 且安全落盘时流式计算 SHA-256。 */
  agentDownloadVerify(sessionId: string, id: string, originTabKey?: string): Promise<AgentDownloadVerifyResult> {
    return this.agentDownloads.verify(sessionId, id, originTabKey);
  }

  /** Agent 专用：仅 completed、普通文本文件且 <= 8 KB 脱敏读取，严禁回传路径。 */
  agentDownloadRead(sessionId: string, id: string, originTabKey?: string): Promise<AgentDownloadReadResult> {
    return this.agentDownloads.read(sessionId, id, originTabKey);
  }

  /** 打开下载抽屉 = 已读（清零工具条徽标未读计数）。 */
  downloadMarkRead(sessionId: string): void {
    if (this.downloads.markRead(sessionId)) this.syncDownloadCounts(sessionId);
  }

  /** 清空该会话的终态下载记录（在途保留）；返回清空后的列表。 */
  downloadClear(sessionId: string): WebDownloadItem[] {
    this.emitDownloadRemoved(sessionId, this.downloads.clearTerminal(sessionId));
    this.syncDownloadCounts(sessionId);
    return this.downloadSnapshot(sessionId);
  }

  /** 单条下载动作（渲染层只给 id）。 */
  downloadCmd(sessionId: string, id: string, cmd: WebDownloadCmd): boolean {
    const rec = this.downloads.get(id);
    if (!rec || rec.sessionId !== sessionId || this.isRecordTainted(rec)) return false;
    switch (cmd) {
      case 'open': return this.openDownloaded(rec);
      case 'reveal': return this.revealDownloaded(rec);
      case 'pause': return this.pauseDownload(rec);
      case 'resume': return this.resumeDownload(rec);
      case 'cancel': {
        const live = this.liveDownloads.get(id);
        if (!live || isTerminal(rec.state)) return false;
        live.cancel();
        return true;
      }
      case 'retry': return this.retryDownload(rec);
      case 'remove': {
        if (!this.downloads.remove(id)) return false;
        this.emitDownloadRemoved(sessionId, [id]);
        this.syncDownloadCounts(sessionId);
        return true;
      }
      default: return false;
    }
  }

  /** 「打开」：仅已完成的存活文件。 */
  private openDownloaded(rec: DownloadRecord): boolean {
    if (rec.state !== 'completed' || !existsSync(rec.savePath)) return false;
    void shell.openPath(rec.savePath);
    return true;
  }

  /** 「在文件夹中显示」：中断/取消的记录也允许。 */
  private revealDownloaded(rec: DownloadRecord): boolean {
    if (!existsSync(rec.savePath)) return false;
    shell.showItemInFolder(rec.savePath);
    return true;
  }

  private pauseDownload(rec: DownloadRecord): boolean {
    const live = this.liveDownloads.get(rec.id);
    if (!live || isTerminal(rec.state) || live.isPaused() || !live.canResume()) return false;
    live.pause();
    this.applyLiveDownload(rec, 'paused');
    return true;
  }

  private resumeDownload(rec: DownloadRecord): boolean {
    const live = this.liveDownloads.get(rec.id);
    if (!live || isTerminal(rec.state) || !live.isPaused()) return false;
    live.resume();
    this.applyLiveDownload(rec, 'progressing');
    return true;
  }

  /** 暂停/继续立刻改状态并推送（updated 事件随后会再确认一次，幂等）。 */
  private applyLiveDownload(rec: DownloadRecord, state: WebDownloadState): void {
    const next = this.downloads.patch(rec.id, { state });
    if (!next) return;
    this.emitDownload(rec.sessionId, next);
    this.syncDownloadCounts(rec.sessionId);
  }

  /** 断点重试：回到原页面重新发起。 */
  private retryDownload(rec: DownloadRecord): boolean {
    if (!isTerminal(rec.state) || !rec.url) return false;
    const g = this.env.groups.get(rec.sessionId);
    const wc = this.retryWebContents(rec, g);
    if (!wc) return false;
    try {
      wc.downloadURL(rec.url);
    } catch {
      return false;
    }
    this.downloads.remove(rec.id);
    this.emitDownloadRemoved(rec.sessionId, [rec.id]);
    this.syncDownloadCounts(rec.sessionId);
    return true;
  }

  private retryWebContents(rec: DownloadRecord, g: WebGroup | undefined): Electron.WebContents | null {
    if (!g) return null;
    const origin = rec.wcId
      ? g.tabs.find((t) => t.view && !t.view.webContents.isDestroyed() && t.view.webContents.id === rec.wcId)
      : undefined;
    const tab = origin ?? this.env.activeTab(g);
    if (tab?.view && !tab.view.webContents.isDestroyed()) return tab.view.webContents;
    for (const guest of g.popupGuests) if (!guest.isDestroyed()) return guest.webContents;
    return null;
  }

  /** 工具条「下载」：弹出态原地展开下载页签，内嵌态唤回并转发主窗面板。 */
  downloadDrawerToggle(sessionId: string): void {
    const g = this.env.groups.get(sessionId);
    const evt: WebShortcutEvent = { sessionId, key: 'downloaddrawer' };
    if (g?.popped && g.popup && !g.popup.isDestroyed() && this.env.sendPopupShortcut) {
      this.env.sendPopupShortcut(g.popup, evt);
      return;
    }
    this.env.focusMainWindow?.();
    this.env.send(IPC.webShortcut, evt);
  }

  /** 打开浏览器默认下载目录（Downloads/CyberSlots；路径不出主进程）。 */
  downloadOpenFolder(): boolean {
    const dir = this.downloadDir();
    try { mkdirSync(dir, { recursive: true }); } catch { /* noop */ }
    void shell.openPath(dir);
    return true;
  }
}
