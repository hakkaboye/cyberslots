/**
 * useSessionRaceRelay — 手机端会话页宿主赛马态、写锁与发令克隆接力聚合 Hook。
 *
 * 从 `mobile/src/pages/SessionPage.tsx` 抽出（S0 体量腾挪），后续 S3 的 `PlanDoc` 多模型审辩
 * 预填与宿主放行 bypass 键透传均收口于此。
 */

import { useMemo } from 'react';
import {
  partitionHostRaces,
  resolveEffectiveHostRaceLock,
  type RaceCloneSource,
} from '@shared/raceM3Ui';
import { useRemoteStore } from '../store/remoteStore';

/** 非 Hook 读取：供发送/排队/steer/goal 动作按当前会话取写锁单次放行键（与桌面同口径）。 */
export function activeMobileBypassRaceHostLockKey(sessionId: string): string | undefined {
  const { raceViewModels, raceHostUnlockedKeys } = useRemoteStore.getState();
  const lock = resolveEffectiveHostRaceLock(Object.values(raceViewModels ?? {}), sessionId, raceHostUnlockedKeys);
  if (!lock || lock.locked) return undefined;
  return raceHostUnlockedKeys[lock.lockKey] ? lock.lockKey : undefined;
}

export function useSessionRaceRelay(sessionId: string, effectiveArchivedView: boolean) {
  const raceViewModels = useRemoteStore((s) => s.raceViewModels);
  const raceFireClone = useRemoteStore((s) => s.raceFireClone);
  const setRaceFireClone = useRemoteStore((s) => s.setRaceFireClone);
  const raceFirePrefill = useRemoteStore((s) => s.raceFirePrefill);
  const setRaceFirePrefill = useRemoteStore((s) => s.setRaceFirePrefill);
  const raceHostUnlockedKeys = useRemoteStore((s) => s.raceHostUnlockedKeys);
  const unlockRaceHostOnce = useRemoteStore((s) => s.unlockRaceHostOnce);

  const { unfinished: unfinishedHostRaces, finished: finishedHostRaces } = useMemo(
    () => partitionHostRaces(Object.values(raceViewModels ?? {}), sessionId),
    [raceViewModels, sessionId],
  );
  const unfinishedRace = unfinishedHostRaces[0];
  const lastFinishedRace = finishedHostRaces[0];
  const hostRaceLock = useMemo(
    () => resolveEffectiveHostRaceLock(Object.values(raceViewModels ?? {}), sessionId, raceHostUnlockedKeys),
    [raceViewModels, sessionId, raceHostUnlockedKeys],
  );
  const hostRaceLocked = !effectiveArchivedView && Boolean(hostRaceLock?.locked);
  const bypassRaceHostLockKey =
    !effectiveArchivedView && hostRaceLock && !hostRaceLock.locked && raceHostUnlockedKeys[hostRaceLock.lockKey]
      ? hostRaceLock.lockKey
      : undefined;

  return {
    raceFireClone,
    setRaceFireClone,
    raceFirePrefill,
    setRaceFirePrefill,
    unlockRaceHostOnce,
    unfinishedHostRaces,
    finishedHostRaces,
    unfinishedRace,
    lastFinishedRace,
    hostRaceLock,
    hostRaceLocked,
    bypassRaceHostLockKey,
    openClone: (clone: RaceCloneSource, openSheet: () => void) => {
      setRaceFireClone(clone);
      openSheet();
    },
    openPlanCritique: (msgId: string, planText: string, openSheet: () => void) => {
      setRaceFireClone(null);
      setRaceFirePrefill({
        parentSessionId: sessionId,
        mode: 'plan_only',
        sourcePlan: planText,
        critiqueSourceMessageId: msgId,
      });
      openSheet();
    },
  };
}
