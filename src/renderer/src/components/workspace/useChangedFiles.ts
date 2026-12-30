/**
 * useChangedFiles — 会话文件变更清单的桌面取数 hook（唯一真源）。
 *
 * 变更清单来自主进程台账（ChangeTracker）：真实基线 diff + 可回退。
 * 编辑/写文件类工具「新增」与「终态」都会触发重取——AI 自己改完又回退时，
 * 工具卡先出现（in_progress）再完成（completed），仅按数量计算会漏掉后者，
 * 面板可能停留在回退前的旧清单。接受/回退后由 chatStore 刷新 nonce 触发重取，
 * 所有实例（右侧面板 / Composer 变更栏）同步刷新。
 * 返回 { entries, loading }：首次拉取完成前 loading=true，面板可
 * 据此展示加载指示器而非误导性的"无文件变更"。
 */

import { useEffect, useRef, useState } from 'react';

import type { SessionChangeEntry } from '@shared/ipc';
import { CHANGES_SETTLE_DELAYS_MS, type ChangesListMode } from '@shared/changesVisibility';
import { externalRefreshBus } from '../../lib/externalRefreshBus';
import { useChatStore } from '../../store/chatStore';
import { changesFlights, fetchChangesDeduped } from '../../store/changesFlightCoordinator';
import { useFileToolTick } from '../../store/fileToolTick';
import {
  clearAllCachedChangesForTest,
  deleteCachedChanges,
  ensureSessionCoordination,
  getCachedChanges,
  isSessionMemoryDeleted,
  onRightPanelSessionDisposed,
  peekSessionCoordination,
  setCachedChanges,
} from '../../store/rightPanelMemoryStore';

export { fetchChangesDeduped };

changesFlights.configure({ isDeleted: isSessionMemoryDeleted });
onRightPanelSessionDisposed((sessionId) => {
  if (sessionId === null) changesFlights.clearAll();
  else changesFlights.clearSession(sessionId);
});

/** Tier B 兼容门面（由 rightPanelMemoryStore 持有 LRU + 墓碑拦截；EditCard 与测试同步读写）。 */
export const changesCache = {
  get(sessionId: string): SessionChangeEntry[] | undefined {
    return getCachedChanges(sessionId)?.changes;
  },
  has(sessionId: string): boolean {
    return getCachedChanges(sessionId) !== undefined;
  },
  set(sessionId: string, entries: SessionChangeEntry[]): void {
    const curGen = peekSessionCoordination(sessionId)?.changes.settledGen ?? 0;
    setCachedChanges(sessionId, { changes: entries, settledGen: curGen });
  },
  delete(sessionId: string): boolean {
    const existed = getCachedChanges(sessionId) !== undefined;
    deleteCachedChanges(sessionId);
    return existed;
  },
  clear(): void {
    clearAllCachedChangesForTest();
  },
};

const EXTERNAL_REFRESH_COOLDOWN_MS = 400;

function fetchChangesShared(
  sessionId: string,
  inflightKey = sessionId,
  mode: ChangesListMode = 'cached',
): Promise<SessionChangeEntry[]> {
  return fetchChangesDeduped(sessionId, inflightKey, () =>
    mode === 'cached'
      ? window.cyberslots.sessionChangesList(sessionId)
      : window.cyberslots.sessionChangesList(sessionId, {
          mode,
          ...(mode === 'safetyGate' ? { fresh: true } : {}),
        }),
  );
}

function triggerExternalRefresh(sessionId: string): void {
  const coord = ensureSessionCoordination(sessionId);
  if (!coord) return;
  const now = Date.now();
  if (now - coord.changes.lastExternalRefreshAt < EXTERNAL_REFRESH_COOLDOWN_MS) return;
  coord.changes.lastExternalRefreshAt = now;
  useChatStore.getState().refreshSessionChanges(sessionId);
}

export interface ChangedFilesResult {
  entries: SessionChangeEntry[];
  loading: boolean;
  /** 单调递增的刷新就绪代次：每次清单请求落地（成功或失败）均 +1，供外部编辑卡打开门禁判断本次刷新是否已返回。 */
  settledSeq: number;
}

export function useChangedFiles(sessionId: string): ChangedFilesResult {
  const fileToolTick = useFileToolTick(sessionId);
  // 初始值优先用 Tier B 缓存 + Tier C settledGen，避免面板切换 / 重挂载闪空。
  const [entries, setEntries] = useState<SessionChangeEntry[]>(() => getCachedChanges(sessionId)?.changes ?? []);
  const [loading, setLoading] = useState(() => !getCachedChanges(sessionId));
  const [settledSeq, setSettledSeq] = useState(() => peekSessionCoordination(sessionId)?.changes.settledGen ?? 0);
  const lastSessionRef = useRef(sessionId);
  if (lastSessionRef.current !== sessionId) {
    lastSessionRef.current = sessionId;
    const cached = getCachedChanges(sessionId);
    setEntries(cached?.changes ?? []);
    setLoading(!cached);
    setSettledSeq(peekSessionCoordination(sessionId)?.changes.settledGen ?? 0);
  }
  // 回合结束（status 变化）也要重取：shell 命令改动由主进程在 turn.ended
  // 后异步 git 扫尾登记，大仓库可能超过 900ms，故延迟两拍兜底。
  const status = useChatStore((s) => s.sessions.find((x) => x.id === sessionId)?.status);
  // 手动刷新 nonce（接受/回退由右侧面板触发）：提升到 chatStore，
  // 本 hook 所有挂载实例（RightDock / Composer 变更栏）同步重取。
  const refreshTick = useChatStore((s) => s.changesRefreshTick[sessionId] ?? 0);
  // 隔离工作区程序化快速提交 / 合流动作完成后也同步重取，及时切入已提交态。
  const worktreeDirtyNonce = useChatStore((s) => s.worktreeDirtyNonce);
  // 切到右侧「变更」tab 时触发一次新鲜查询，及时感知外部 git commit / reset（离开不重复拉取）。
  const changesTabActive = useChatStore((s) => {
    const rp = s.rightPanels[sessionId];
    return !!rp?.open && rp.activeTab === 'changes';
  });
  const prevChangesTabRef = useRef({ sessionId, active: changesTabActive });
  useEffect(() => {
    const prev = prevChangesTabRef.current;
    prevChangesTabRef.current = { sessionId, active: changesTabActive };
    if (prev.sessionId === sessionId && !prev.active && changesTabActive) {
      triggerExternalRefresh(sessionId);
    }
  }, [sessionId, changesTabActive]);

  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;
  // 双 effect 共享单调请求序号，防止旧慢请求（如 settle 补拉）晚于新外部刷新 resolve 时倒灌覆写。
  const reqSeqRef = useRef(0);
  const refreshKeyRef = useRef(`${sessionId}|${refreshTick}|${worktreeDirtyNonce}`);
  refreshKeyRef.current = `${sessionId}|${refreshTick}|${worktreeDirtyNonce}`;

  const prevMainTriggerRef = useRef<{ sessionId: string; status: typeof status; fileToolTick: number } | null>(null);

  useEffect(() => {
    const prev = prevMainTriggerRef.current;
    prevMainTriggerRef.current = { sessionId, status, fileToolTick };
    const sameSession = prev !== null && prev.sessionId === sessionId;
    const isBusy = status === 'running' || status === 'awaiting';
    const wasBusy =
      prev !== null && (prev.status === 'running' || prev.status === 'awaiting' || prev.status === 'starting');
    // 仅在回合由忙转闲（shell 扫尾异步落账）或闲态同会话文件工具计数递增时追加 [900, 1800]ms 扫尾重试；
    // 运行中每次 fileToolTick 变更已直发一次单飞查询，不再在活跃回合内叠加 3 倍 timer 风暴；
    // 切入早已 idle/closed/starting 的历史会话只拉 1 次。
    const shouldSettleRetry =
      sameSession && !isBusy && (wasBusy || (prev !== null && prev.fileToolTick !== fileToolTick));
    let alive = true;
    // 依赖变化时仅在无缓存时标记 loading（有缓存则静默刷新，不闪屏）。
    if (!getCachedChanges(sessionId)) setLoading(true);
    const fetchNow = (): void => {
      const seq = ++reqSeqRef.current;
      const coord = ensureSessionCoordination(sessionId);
      if (coord) coord.changes.fetchGen += 1;
      void fetchChangesShared(sessionId, refreshKeyRef.current)
        .then((e) => {
          if (
            alive &&
            aliveRef.current &&
            activeSessionRef.current === sessionId &&
            seq === reqSeqRef.current &&
            !isSessionMemoryDeleted(sessionId)
          ) {
            const c = ensureSessionCoordination(sessionId);
            const nextGen = c ? ++c.changes.settledGen : settledSeq + 1;
            setCachedChanges(sessionId, { changes: e, settledGen: nextGen });
            setEntries(e);
            setLoading(false);
            setSettledSeq(nextGen);
          }
        })
        .catch(() => {
          if (
            alive &&
            aliveRef.current &&
            activeSessionRef.current === sessionId &&
            seq === reqSeqRef.current &&
            !isSessionMemoryDeleted(sessionId)
          ) {
            const c = ensureSessionCoordination(sessionId);
            const nextGen = c ? ++c.changes.settledGen : settledSeq + 1;
            setLoading(false);
            setSettledSeq(nextGen);
          }
        });
    };
    fetchNow();
    const timers = shouldSettleRetry ? CHANGES_SETTLE_DELAYS_MS.map((delay) => setTimeout(fetchNow, delay)) : [];
    return () => {
      alive = false;
      reqSeqRef.current += 1;
      timers.forEach(clearTimeout);
    };
  }, [sessionId, fileToolTick, status]);

  // 外部刷新（接受/回退、窗口 focus、终端离焦、切进变更 Tab、Worktree 快捷提交）：
  // 磁盘与台账均已落定，按新代次 key 发起单拍现查（不复用操作前的旧 inflight，同代次多实例仍共享一次 IPC）。
  const prevExternalRef = useRef({ sessionId, refreshTick, worktreeDirtyNonce });
  useEffect(() => {
    const prev = prevExternalRef.current;
    prevExternalRef.current = { sessionId, refreshTick, worktreeDirtyNonce };
    if (
      prev.sessionId !== sessionId ||
      (prev.refreshTick === refreshTick && prev.worktreeDirtyNonce === worktreeDirtyNonce)
    ) {
      return;
    }
    let alive = true;
    const seq = ++reqSeqRef.current;
    const inflightKey = `${sessionId}|${refreshTick}|${worktreeDirtyNonce}`;
    void fetchChangesShared(sessionId, inflightKey, 'revalidate')
      .then((e) => {
        if (
          alive &&
          aliveRef.current &&
          activeSessionRef.current === sessionId &&
          seq === reqSeqRef.current &&
          !isSessionMemoryDeleted(sessionId)
        ) {
          const c = ensureSessionCoordination(sessionId);
          const nextGen = c ? ++c.changes.settledGen : settledSeq + 1;
          setCachedChanges(sessionId, { changes: e, settledGen: nextGen });
          setEntries(e);
          setLoading(false);
          setSettledSeq(nextGen);
        }
      })
      .catch(() => {
        if (
          alive &&
          aliveRef.current &&
          activeSessionRef.current === sessionId &&
          seq === reqSeqRef.current &&
          !isSessionMemoryDeleted(sessionId)
        ) {
          const c = ensureSessionCoordination(sessionId);
          const nextGen = c ? ++c.changes.settledGen : settledSeq + 1;
          setLoading(false);
          setSettledSeq(nextGen);
        }
      });
    return () => {
      alive = false;
    };
  }, [sessionId, refreshTick, worktreeDirtyNonce]);

  // 仅在当前会话确有变更条目时订阅单一外部刷新总线（window focus / .xterm focusout），及时同步外部 git commit / reset。
  const hasEntries = entries.length > 0;
  useEffect(() => {
    if (!hasEntries) return;
    return externalRefreshBus.subscribe(
      () => triggerExternalRefresh(sessionId),
      { attachDom: true },
    );
  }, [hasEntries, sessionId]);

  return { entries, loading, settledSeq };
}

export { isEditishTool, isFileCapableTool } from '../../store/fileToolTick';
