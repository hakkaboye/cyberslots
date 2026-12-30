/**
 * changeTrackerLedgerQueue — ChangeTracker 异步台账落盘队列与按根单飞异步兄弟加载器。
 *
 * 解决主线程同步磁盘 I/O 阻塞（Phase 1B）：
 *  1. 按会话串行异步写/删队列：入队瞬间同步定格 JSON 快照（防后续并发改写撕裂），
 *     同会话高频 `noteEdit`/`persist` 自动合并为最新一次 `writeFileAtomic`，
 *     并在写前/写后双检专用 `resetGen`（仅 clear/clearState 递增）与 `deleted` 墓碑彻底杜绝删后/换根复活；
 *  2. 关键生命周期边界（`onTurnStart`/`scanTurnEnd`/`revert`/`undoRevert`/`accept`/`rebindRoot`/`disposeAll`）
 *     通过 `flush(sessionId?)` 保证落盘落定；
 *  3. 按规范化根单飞异步预加载同根兄弟会话台账（`ensureSiblingsLoadedForRoot`），
 *     走 `fs/promises.readFile` 并在所有异步读/写/仲裁入口建 `PathIndex` 前 await 完毕，
 *     绝不返回半加载的 `PathIndex` 也不在主线程触发批量 `readFileSync`。
 */

import { mkdir, readFile, rm } from 'node:fs/promises';

import { canonicalPathKey } from '../util/pathIdentity';
import { reportPersistError, writeFileAtomic } from '../util/atomicFile';
import {
  applyParsedSessionLedger,
  serializeSessionLedger,
  type LedgerCodecHost,
  type SerializedLedgerSnapshot,
} from './changeTrackerLedgerCodec';
import { generateTraceId, shadowEventBus } from './shadowGitObserver';

interface QueuedLedgerTask {
  readonly gen: number;
  readonly snapshot: SerializedLedgerSnapshot;
}

export class ChangeTrackerLedgerQueue {
  private readonly activeChains = new Map<string, Promise<void>>();
  private readonly pendingTasks = new Map<string, QueuedLedgerTask>();
  private readonly siblingLoads = new Map<string, Promise<void>>();

  /** 入队一次异步台账写/删（同步定格 JSON 快照，同会话自动合批为最新状态）。 */
  enqueuePersist(
    host: LedgerCodecHost,
    sessionId: string,
    gen: number,
    getCurrentGen: (id: string) => number,
  ): void {
    host.markLedgerDirty();
    let snapshot: SerializedLedgerSnapshot | null;
    try {
      snapshot = serializeSessionLedger(host, sessionId);
    } catch (err) {
      this.reportError(sessionId, host.file(sessionId), err);
      return;
    }
    if (!snapshot) return;
    this.scheduleTask(host, sessionId, { gen, snapshot }, getCurrentGen);
  }

  /** 入队一次删盘（串行排在同会话在途写之后，彻底封闭 rename 竞态复活窗口）。 */
  enqueueDelete(
    host: LedgerCodecHost,
    sessionId: string,
    gen: number,
    getCurrentGen: (id: string) => number,
  ): void {
    this.scheduleTask(
      host,
      sessionId,
      { gen, snapshot: { kind: 'delete', file: host.file(sessionId) } },
      getCurrentGen,
    );
  }

  private scheduleTask(
    host: LedgerCodecHost,
    sessionId: string,
    task: QueuedLedgerTask,
    getCurrentGen: (id: string) => number,
  ): void {
    this.pendingTasks.set(sessionId, task);
    if (this.activeChains.has(sessionId)) return;

    const drain = async (): Promise<void> => {
      try {
        while (this.pendingTasks.has(sessionId)) {
          const next = this.pendingTasks.get(sessionId)!;
          this.pendingTasks.delete(sessionId);
          await this.executeTask(host, sessionId, next, getCurrentGen);
        }
      } finally {
        if (this.activeChains.get(sessionId) === chain) {
          this.activeChains.delete(sessionId);
        }
        // 防极罕见竞态：若 finally 瞬间又有新任务入队，继续排空。
        if (this.pendingTasks.has(sessionId) && !this.activeChains.has(sessionId)) {
          const retry = this.pendingTasks.get(sessionId)!;
          this.pendingTasks.delete(sessionId);
          this.scheduleTask(host, sessionId, retry, getCurrentGen);
        }
      }
    };

    const chain = drain();
    this.activeChains.set(sessionId, chain);
  }

  private async executeTask(
    host: LedgerCodecHost,
    sessionId: string,
    task: QueuedLedgerTask,
    getCurrentGen: (id: string) => number,
  ): Promise<void> {
    const { snapshot, gen } = task;
    if (snapshot.kind === 'delete') {
      if (getCurrentGen(sessionId) !== gen) return;
      try {
        await rm(snapshot.file, { force: true });
      } catch (err) {
        this.reportError(sessionId, snapshot.file, err);
      }
      return;
    }

    // 写前代次 + 墓碑复核：已删/已清空/已换根的旧快照直接丢弃。
    if (host.deleted?.has(sessionId) || getCurrentGen(sessionId) !== gen) return;
    try {
      await mkdir(snapshot.dir, { recursive: true });
      if (host.deleted?.has(sessionId) || getCurrentGen(sessionId) !== gen) return;
      await writeFileAtomic(snapshot.file, snapshot.payload);
      // 写后防复活复核：若 writeFileAtomic rename 窗口期间被删/清空且无新写入，则立即清理残片。
      if (
        (host.deleted?.has(sessionId) || getCurrentGen(sessionId) !== gen) &&
        !this.pendingTasks.has(sessionId)
      ) {
        await rm(snapshot.file, { force: true }).catch(() => undefined);
      }
    } catch (err) {
      this.reportError(sessionId, snapshot.file, err);
    }
  }

  private reportError(sessionId: string, file: string, err: unknown): void {
    reportPersistError('changes', file, err);
    shadowEventBus.emitEvent({
      timestamp: Date.now(),
      traceId: generateTraceId(),
      root: '',
      scope: 'ledger',
      phase: 'persist',
      status: 'error',
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  /** 等待指定会话（或省略时全部会话）在途与待落盘台账完全写入磁盘。 */
  async flush(sessionId?: string): Promise<void> {
    if (sessionId !== undefined) {
      for (let guard = 0; guard < 16; guard += 1) {
        const chain = this.activeChains.get(sessionId);
        if (!chain) break;
        await chain.catch(() => undefined);
      }
      return;
    }
    for (let guard = 0; guard < 16; guard += 1) {
      const chains = [...this.activeChains.values()];
      if (chains.length === 0) break;
      await Promise.allSettled(chains);
    }
  }

  /** 按根单飞异步预加载同根未载入兄弟会话台账，确保后续 `pathIndexFor(root)` 零同步读盘且索引完整。 */
  async ensureSiblingsLoadedForRoot(
    host: LedgerCodecHost,
    root: string,
    siblingSessionsForRoot: ((root: string) => Iterable<string>) | undefined,
  ): Promise<void> {
    if (!root || !siblingSessionsForRoot) return;
    const missing: string[] = [];
    for (const sid of siblingSessionsForRoot(root)) {
      if (sid && !host.loaded.has(sid) && !host.deleted?.has(sid)) {
        missing.push(sid);
      }
    }
    if (missing.length === 0) return;

    const rootKey = canonicalPathKey(root);
    const existing = this.siblingLoads.get(rootKey);
    if (existing) {
      await existing;
      // 并发期间可能有新会话加入该根，递归补检一次（无缺失即 O(1) 返回）。
      const stillMissing = [...siblingSessionsForRoot(root)].some(
        (sid) => sid && !host.loaded.has(sid) && !host.deleted?.has(sid),
      );
      if (!stillMissing) return;
    }

    const loadBatch = async (): Promise<void> => {
      const targets = [...new Set([...siblingSessionsForRoot(root)])].filter(
        (sid) => sid && !host.loaded.has(sid) && !host.deleted?.has(sid),
      );
      if (targets.length === 0) return;
      await Promise.all(
        targets.map(async (sid) => {
          if (host.loaded.has(sid) || host.deleted?.has(sid)) return;
          const file = host.file(sid);
          let rawText: string;
          try {
            rawText = await readFile(file, 'utf8');
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
              if (!host.deleted?.has(sid)) host.loaded.add(sid);
              return;
            }
            // 非 ENOENT 异常交由同步路径留证与报错
            return;
          }
          if (host.loaded.has(sid) || host.deleted?.has(sid)) return;
          host.loaded.add(sid);
          host.corruptLedgers.delete(sid);
          applyParsedSessionLedger(host, sid, rawText);
        }),
      );
    };

    const p = loadBatch().finally(() => {
      if (this.siblingLoads.get(rootKey) === p) this.siblingLoads.delete(rootKey);
    });
    this.siblingLoads.set(rootKey, p);
    await p;
  }
}
