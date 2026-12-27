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
