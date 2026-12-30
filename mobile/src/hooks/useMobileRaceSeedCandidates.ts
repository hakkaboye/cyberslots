/**
 * useMobileRaceSeedCandidates — 手机端赛马发令全会话上下文候选按需拉取。
 *
 * 背景：手机聊天页采用尾窗按需分页（契约 550），超长对话默认只持尾部 80 条消息。
 * 当 `RaceFireSheet` 打开且本地 `historyWindow` 未覆盖完整历史（`hasOlderMessages === true`）时，
 * 经轻量只读 RPC `race.seedCandidates` 由主进程直接对完整消息库执行 `@shared/raceSeed.buildSeedItems`：
 *  - 首开同步进入 `seedInitialLoading`，与 `race.defaults` / 引擎目录并行收口，零残缺闪烁；
 *  - 打开期间若宿主窗口出现新消息或流式收笔，以 350ms 防抖静默重拉并无损合并；
 *  - 若连旧桌面（`-32601`）或网络异常/非标响应，自动优雅降级回本地 `historyWindow` 并保留覆盖范围提示。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { RaceSeedItem, SeedLang } from '@shared/raceSeed';
import type { RemoteRaceSeedCandidatesResult } from '../rpc/protocol';
import type { MessageWindow } from '../pages/messageWindow';
import { client } from '../store/remoteStore';

const RESYNC_DEBOUNCE_MS = 350;
const SEED_CANDIDATES_TIMEOUT_MS = 15_000;

function isValidSeedCandidateItem(raw: unknown): raw is RaceSeedItem {
  if (!raw || typeof raw !== 'object') return false;
  const o = raw as Record<string, unknown>;
  return typeof o.id === 'string' && o.id.length > 0 && typeof o.text === 'string';
}

function seedWindowSyncSignature(w: MessageWindow | undefined): string {
  if (!w) return '';
  let streamingTexts = 0;
  let nonStreamingTexts = 0;
  let lastId = '';
  for (let i = 0; i < w.items.length; i += 1) {
    const m = w.items[i]!;
    lastId = m.id;
    if (m.kind === 'text') {
      if (m.streaming) streamingTexts += 1;
      else nonStreamingTexts += 1;
    }
  }
  return `${w.total}:${streamingTexts}:${nonStreamingTexts}:${lastId}`;
}

export interface UseMobileRaceSeedCandidatesOptions {
  readonly open: boolean;
  readonly sessionId: string;
  readonly incomplete: boolean;
  readonly historyWindow?: MessageWindow;
  readonly lang: SeedLang;
  readonly resyncToken?: number;
}

export interface UseMobileRaceSeedCandidatesResult {
  readonly prebuiltItems: readonly RaceSeedItem[] | undefined;
  readonly historyIncomplete: boolean;
  readonly seedInitialLoading: boolean;
}

export function useMobileRaceSeedCandidates({
  open,
  sessionId,
  incomplete,
  historyWindow,
  lang,
  resyncToken = 0,
}: UseMobileRaceSeedCandidatesOptions): UseMobileRaceSeedCandidatesResult {
  const needsRemote = open && Boolean(sessionId) && incomplete;
  const cycleKey = needsRemote ? `${sessionId}:${lang}` : null;
  const syncSig = useMemo(() => seedWindowSyncSignature(historyWindow), [historyWindow]);

  const [remoteState, setRemoteState] = useState<{ cycleKey: string; items: RaceSeedItem[] } | null>(null);
  const [settledCycleKey, setSettledCycleKey] = useState<string | null>(null);
  const lastFetchedCycleRef = useRef<string | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    if (!needsRemote || !cycleKey) {
      seqRef.current += 1;
      lastFetchedCycleRef.current = null;
      setRemoteState(null);
      setSettledCycleKey(null);
      return;
    }

    const isInitialForCycle = lastFetchedCycleRef.current !== cycleKey;
    const reqSeq = ++seqRef.current;
    let cancelled = false;

    const runFetch = (): void => {
      lastFetchedCycleRef.current = cycleKey;
      void client
        .call<RemoteRaceSeedCandidatesResult>(
          'race.seedCandidates',
          { sessionId, lang },
          SEED_CANDIDATES_TIMEOUT_MS,
        )
        .then((res) => {
          if (cancelled || seqRef.current !== reqSeq) return;
          if (res && Array.isArray(res.items) && res.items.every(isValidSeedCandidateItem)) {
            setRemoteState({ cycleKey, items: res.items });
          } else if (isInitialForCycle) {
            setRemoteState(null);
          }
          setSettledCycleKey(cycleKey);
        })
        .catch(() => {
          if (cancelled || seqRef.current !== reqSeq) return;
          if (isInitialForCycle) setRemoteState(null);
          setSettledCycleKey(cycleKey);
        });
    };

    if (isInitialForCycle) {
      runFetch();
      return () => {
        cancelled = true;
      };
    }

    const timer = setTimeout(runFetch, RESYNC_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [needsRemote, cycleKey, sessionId, lang, syncSig, resyncToken]);

  const activeItems = cycleKey && remoteState?.cycleKey === cycleKey ? remoteState.items : undefined;
  return {
    prebuiltItems: activeItems,
    historyIncomplete: incomplete && activeItems === undefined,
    seedInitialLoading: Boolean(cycleKey && settledCycleKey !== cycleKey),
  };
}
