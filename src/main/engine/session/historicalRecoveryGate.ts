/**
 * historicalRecoveryGate — 空闲会话历史补账水位双窗口核验与安全落盘 helper。
 *
 * 严格约束（v7.0 Final §C.1）：
 *   - `getHydratedAsync` 调用前捕获 `unsettledBeforeLoad` / `stampBeforeLoad` / `revBeforeLoad`；
 *   - 完成后复核双窗口全合取（无 `revAfterLoad === undefined ||` 短路）；
 *   - 仅在完全落定且无并发新写入时推进 `historicalRecoveryWatermark`。
 */

import type { UnifiedMessage } from '@shared/types';
import { log } from '../../log/logger';
import { pathKeyOf } from '../../util/pathFlavor';
import { recoverHistoricalChangeEvidence, type HistoricalChangeSink } from '../changeTrackerHistorical';
import type { HistoricalRecoveryWatermark } from '../changeTrackerTypes';

export const HISTORICAL_RECOVERY_WATERMARK_VERSION = 1;

/** 按宿主会话 id 跟踪在途历史补账 Promise，供 `awaitChangeRecovery` 主动调度并等待。 */
const inflightRecoveryByHost = new Map<string, Promise<void>>();

/**
 * 主动调度并等待指定宿主会话的历史补账落定（若已在飞则直接复用同 Promise）。
 * 彻底消除首次直发 `audit_repair` 且从未调用 `changesList` 时的空等隐患。
 */
export async function ensureAndAwaitHistoricalRecovery(
  hostSessionId: string,
  trigger: () => Promise<void>,
): Promise<void> {
  const existing = inflightRecoveryByHost.get(hostSessionId);
  if (existing) {
    await existing;
    return;
  }
  const task = Promise.resolve()
    .then(() => trigger())
    .catch((err) => {
      log.warn('changes', 'awaited historical recovery failed', { sessionId: hostSessionId }, err instanceof Error ? err : undefined);
      throw err;
    })
    .finally(() => {
      if (inflightRecoveryByHost.get(hostSessionId) === task) {
        inflightRecoveryByHost.delete(hostSessionId);
      }
    });
  inflightRecoveryByHost.set(hostSessionId, task);
  await task;
}

/** 零分支协调入口：供 `SessionLifecycleOpsCoordinator` 委托，避免新增 AST 分支。
 *  若后台 `scheduleHistoricalRecovery` 已在飞，必须真实 await 宿主及其全部同工作区 linked 子会话的在途任务与恢复标记落定。 */
export interface LinkedRecoveryScope<TMeta extends { cwd: string }> {
  getSession: (id: string) => { meta: TMeta } | undefined;
  effectiveWorkspaceRoots: (meta: TMeta) => readonly string[];
  sameWorkspacePath: (a: string, b: string) => boolean;
}

export function awaitIdleHostHistoricalRecovery<TMeta extends { cwd: string }>(
  sessionId: string,
  getIdle: (sessionId: string) => { meta: TMeta } | undefined,
  runSelf: (sessionId: string, cwd: string) => Promise<boolean>,
  runLinked: (sessionId: string, meta: TMeta) => Promise<void>,
  getInflight?: (id: string) => Promise<boolean> | undefined,
  getLinkedIds?: (hostId: string) => string[],
  isRecovered?: (id: string) => boolean,
  linkedScope?: LinkedRecoveryScope<TMeta>,
): Promise<void> {
  const drainInflight = async (id: string): Promise<void> => {
    while (getInflight) {
      const pending = getInflight(id);
      if (!pending) break;
      await pending;
    }
  };
  const isChildInScope = (childId: string, hostMeta: TMeta | undefined): boolean => {
    if (!linkedScope || !hostMeta) return true;
    const childMeta = linkedScope.getSession(childId)?.meta;
    if (!childMeta || !childMeta.cwd) return false;
    const roots = linkedScope.effectiveWorkspaceRoots(hostMeta);
    return roots.some((r) => linkedScope.sameWorkspacePath(r, childMeta.cwd));
  };
  return ensureAndAwaitHistoricalRecovery(sessionId, async () => {
    const assertLinkedSettled = async (hostMeta: TMeta | undefined): Promise<void> => {
      if (!getLinkedIds) return;
      for (const childId of getLinkedIds(sessionId)) {
        await drainInflight(childId);
        if (!isChildInScope(childId, hostMeta)) continue;
        if (!isRecovered?.(childId)) {
          throw new Error('host_recovery_busy');
        }
      }
    };
    await drainInflight(sessionId);
    const live = getIdle(sessionId);
    if (!live) {
      if (!isRecovered?.(sessionId)) {
        throw new Error('host_recovery_busy');
      }
      await assertLinkedSettled(linkedScope?.getSession(sessionId)?.meta);
      return;
    }
    await runSelf(sessionId, live.meta.cwd);
    await drainInflight(sessionId);
    if (getLinkedIds) {
      for (const childId of getLinkedIds(sessionId)) {
        await drainInflight(childId);
      }
    }
    await runLinked(sessionId, live.meta);
    await assertLinkedSettled(live.meta);
  });
}

export interface HistoricalRecoveryStoreView {
  getHydratedAsync?(sessionId: string): Promise<UnifiedMessage[]>;
  getHydratedSync?(sessionId: string): UnifiedMessage[];
  isResident?(sessionId: string): boolean;
  hasUnsettledDiskWrites?(sessionId: string): boolean;
  diskFullStamp?(sessionId: string): string | undefined;
  revOfIfResident?(sessionId: string): number | undefined;
}

export interface HistoricalRecoveryTrackerView extends HistoricalChangeSink {
  getHistoricalRecoveryWatermark?(sessionId: string): HistoricalRecoveryWatermark | undefined;
  getHistoricalRecoveryBaseline?(sessionId: string): { baselineHash: string | null; nextTurnSeq: number } | undefined;
  setHistoricalRecoveryWatermark?(sessionId: string, watermark: HistoricalRecoveryWatermark): void;
}

export async function runGuardedHistoricalRecovery(opts: {
  sessionId: string;
  root: string;
  store: HistoricalRecoveryStoreView | undefined;
  getMessagesFallback: (sessionId: string) => UnifiedMessage[];
  changes: HistoricalRecoveryTrackerView;
  isCurrent: () => boolean;
}): Promise<{ added: number; aborted: boolean; skippedByWatermark: boolean }> {
  const { sessionId, root, store, changes, isCurrent } = opts;
  const rootKey = pathKeyOf(root);
  const startedAt = Date.now();

  const wasResident = store?.isResident?.(sessionId) === true;
  const unsettledBeforeLoad = store?.hasUnsettledDiskWrites?.(sessionId) === true;
  const stampBeforeLoad = store?.diskFullStamp?.(sessionId);
  const revBeforeLoad = store?.revOfIfResident?.(sessionId);

  const existingWm = changes.getHistoricalRecoveryWatermark?.(sessionId);
  const baselineBefore = changes.getHistoricalRecoveryBaseline?.(sessionId);
  const baselineMatches =
    !baselineBefore ||
    (existingWm?.baselineHash === baselineBefore.baselineHash && existingWm?.nextTurnSeq === baselineBefore.nextTurnSeq);
  if (
    existingWm &&
    existingWm.version === HISTORICAL_RECOVERY_WATERMARK_VERSION &&
    existingWm.rootKey === rootKey &&
    !unsettledBeforeLoad &&
    stampBeforeLoad !== undefined &&
    stampBeforeLoad !== '0' &&
    existingWm.stamp === stampBeforeLoad &&
    baselineMatches &&
    (!wasResident || (revBeforeLoad !== undefined && existingWm.rev === revBeforeLoad))
  ) {
    return { added: 0, aborted: false, skippedByWatermark: true };
  }

  const msgs =
    typeof store?.getHydratedAsync === 'function'
      ? await store.getHydratedAsync(sessionId)
      : typeof store?.getHydratedSync === 'function'
        ? store.getHydratedSync(sessionId)
        : opts.getMessagesFallback(sessionId);
  if (!isCurrent()) return { added: 0, aborted: false, skippedByWatermark: false };

  const unsettledAfterLoad = store?.hasUnsettledDiskWrites?.(sessionId) === true;
  const stampAfterLoad = store?.diskFullStamp?.(sessionId);
  const revAfterLoad = store?.revOfIfResident?.(sessionId);

  log.info('changes', 'historical recovery started', {
    sessionId,
    root,
    messages: msgs.length,
  });
  const summary = await recoverHistoricalChangeEvidence(changes, sessionId, root, msgs, {
    shouldAbort: () => !isCurrent(),
  });
  log.info('changes', 'historical recovery completed', {
    sessionId,
    root,
    candidates: summary.candidates,
    added: summary.added,
    skipped: summary.skipped,
    alreadyPresent: summary.alreadyPresent,
    ms: Date.now() - startedAt,
    ...(summary.aborted ? { aborted: true } : {}),
  });
  if (summary.aborted) {
    return { added: 0, aborted: true, skippedByWatermark: false };
  }
  if (!isCurrent()) {
    return { added: 0, aborted: false, skippedByWatermark: false };
  }

  const revEnd = store?.revOfIfResident?.(sessionId);
  const stampEnd = store?.diskFullStamp?.(sessionId);
  const unsettledEnd = store?.hasUnsettledDiskWrites?.(sessionId) === true;
  const baselineEnd = changes.getHistoricalRecoveryBaseline?.(sessionId);
  const revStable =
    revBeforeLoad === undefined
      ? revAfterLoad === revEnd
      : revAfterLoad === revBeforeLoad && revEnd === revBeforeLoad;
  const baselineEndStable =
    !baselineBefore ||
    (baselineEnd !== undefined &&
      baselineEnd.baselineHash === baselineBefore.baselineHash &&
      baselineEnd.nextTurnSeq === baselineBefore.nextTurnSeq);
  const canPersistBaseline = Boolean(baselineEnd && baselineEnd.baselineHash !== null && baselineEndStable);
  const lastMsgId = msgs.length > 0 ? msgs[msgs.length - 1]!.id : undefined;
  if (
    changes.setHistoricalRecoveryWatermark &&
    canPersistBaseline &&
    !unsettledBeforeLoad &&
    !unsettledAfterLoad &&
    !unsettledEnd &&
    stampBeforeLoad !== undefined &&
    stampBeforeLoad !== '0' &&
    stampAfterLoad === stampBeforeLoad &&
    stampEnd === stampBeforeLoad &&
    revStable &&
    (revEnd !== undefined || (revBeforeLoad === undefined && revAfterLoad === undefined))
  ) {
    changes.setHistoricalRecoveryWatermark(sessionId, {
      stamp: stampEnd,
      ...(revEnd !== undefined ? { rev: revEnd } : {}),
      version: HISTORICAL_RECOVERY_WATERMARK_VERSION,
      rootKey,
      ...(baselineEnd
        ? { baselineHash: baselineEnd.baselineHash, nextTurnSeq: baselineEnd.nextTurnSeq }
        : {}),
      msgCount: msgs.length,
      ...(lastMsgId !== undefined ? { lastMessageId: lastMsgId } : {}),
    });
  }
  return { added: summary.added, aborted: false, skippedByWatermark: false };
}
