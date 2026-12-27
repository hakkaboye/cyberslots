import {
  consumeClientSessionDirtyCutoff,
  readClientSessionDirtyCutoff,
  readClientStaleResumeAt,
  type RpcClient,
} from '../rpc/client';
import type { RaceViewModel, RemoteMessage, RemoteRaceGroup, RemoteRaceRole, RemoteStreamSnapshot } from '../rpc/protocol';
import {
  applyOlderSlice,
  canApplyOlderSlice,
  hasOlderMessages,
  mergeTailWithRefreshed,
  olderPageAnchorId,
  patchWindowMessages,
  windowFromTail,
  type MessageWindow,
} from '../pages/messageWindow';
import {
  OLDER_PAGE_MAX_WITH_ANCHOR,
  adaptivePageLimit,
  fetchOlderRacePage,
  learnPageBytes,
  loadRaceTailWindow,
} from '../services/remoteRpc';
import {
  reconcileThinkingEndedWithItems,
  seedStreamEntry,
  type SeedStreamOptions,
  type StreamBufferEntry,
} from './streamBuffer';
import type { TaskProgressMap } from './taskProgressOverlay';
import {
  buildTailRefreshRequest,
  computeProtectedPrefixIds,
  drainTailRefreshBatches,
  guardTailAgainstFresherItems,
  isDocumentHidden,
  reconcileOverlayMapAfterTailFetch,
  staleCutoffForAuthoritativeFetch,
} from './tailWindowSync';

const RACE_TAIL_LIMIT = 120;
const RACE_OLDER_CHUNK = 80;
const RACE_OLDER_MAX_RETRIES = 2;

export type RaceOlderLoadResult = 'applied' | 'satisfied' | 'failed';

export interface LoadOlderRaceOptions {
  beforeApply?: (hasGap: boolean) => void;
  waitForIdle?: (shouldAbort: () => boolean) => Promise<boolean>;
}

export interface RaceMessageSliceState {
  races: RemoteRaceGroup[];
  raceViewModels?: Record<string, RaceViewModel<string>>;
  raceMessages: Record<string, RemoteMessage[]>;
  raceMessageWindows: Record<string, MessageWindow>;
  streamBySession?: Record<string, StreamBufferEntry>;
  thinkingBySession?: Record<string, StreamBufferEntry>;
  taskProgressByKey?: TaskProgressMap;
}

type SetRaceSlice = (
  partial:
    | Partial<RaceMessageSliceState>
    | ((state: RaceMessageSliceState) => Partial<RaceMessageSliceState> | RaceMessageSliceState),
) => void;

type GetRaceSlice = () => RaceMessageSliceState;

let raceWindowEpoch = 0;
/** 按泳道单调递增的请求序号（首包与拆批续拉共用，建立全序防乱序倒覆）。 */
const laneTailSeq = new Map<string, number>();
/** 按泳道最近一次已提交首包/常规请求的序号（仅已提交的新包可淘汰旧包，避免先成后败丢数据）。 */
const laneCommittedTailSeq = new Map<string, number>();
/** 按泳道最近一次已提交 `fullRefresh` 首包的序号（区分被新 fullRefresh 淘汰 vs 仅被常规包抢先）。 */
const laneCommittedFullSeq = new Map<string, number>();
/** 仅由 fullRefresh / epoch 复位推进的拆批续拉序号：常规节流刷新不掐断在途 fullRefresh 续拉。 */
const laneDrainSeq = new Map<string, number>();
/** 在途 fullRefresh 首包 Promise：防 150ms dirtySessionIds 常规刷新抢跑作废更强的 fullRefresh 响应。 */
const laneFullHeadInFlight = new Map<string, Promise<boolean>>();
/** 当前在途最新 fullRefresh 已覆盖的 dirtyCutoff / globalStaleAt 水位，防同水位轮询/invalidate 反复自升级掐断续拉。 */
const laneCovering = new Map<string, { drainSeq: number; dirtyCutoff: number; staleAt: number }>();
/** 泳道活跃拆批续拉计数与按 ID 的最新落地序号表：防慢回包把新终态倒覆回旧运行态。 */
const laneDrainActive = new Map<string, number>();
const laneItemUpdatedSeq = new Map<string, Map<string, number>>();
/** 泳道最近一次权威全量对账时刻：重开缓存抽屉若经历过全局 stale 重连则自动升级一次全量对账。 */
const laneLastAuthSyncAt = new Map<string, number>();
/** 当前仍有在途尾窗拉取的泳道计数：兜底定时轮询据此跳过重叠请求，同时保护多请求并发期间的 itemUpdatedSeq。 */
const laneTailInFlight = new Map<string, number>();
/** 活跃赛马泳道流式订阅引用计数（按 sessionId）：防快关快开 / StrictMode 双挂载误发退订。 */
const activeLaneSubs = new Map<string, number>();
/** 赛马泳道角色会话工作目录（独立于已达预算上限的 remoteStore.ts；供泳道命令卡严格隐藏冗余 cd 前缀）。 */
const laneCwdByKey = new Map<string, string>();
const laneCwdListeners = new Set<() => void>();

function notifyLaneCwdListeners(): void {
  for (const listener of laneCwdListeners) listener();
}

export function raceLaneCwdKey(
  raceId: string,
  role: RemoteRaceRole | '',
  sessionId: string | undefined,
): string {
  if (!raceId || !role) return '';
  return sessionId ? `${raceId}:${role}:${sessionId}` : `${raceId}:${role}`;
}

export function recordRaceLaneCwd(
  raceId: string,
  role: RemoteRaceRole,
  sessionId: string | undefined,
  cwd: string | undefined,
): void {
  if (!cwd) return;
  const key = raceLaneCwdKey(raceId, role, sessionId);
  if (!key || laneCwdByKey.get(key) === cwd) return;
  laneCwdByKey.set(key, cwd);
  notifyLaneCwdListeners();
}

export function getRaceLaneCwd(laneKey: string): string | undefined {
  return laneKey ? laneCwdByKey.get(laneKey) : undefined;
}

export function subscribeRaceLaneCwd(listener: () => void): () => void {
  laneCwdListeners.add(listener);
  return () => {
    laneCwdListeners.delete(listener);
  };
}

function nextLaneSeq(key: string): number {
  const next = (laneTailSeq.get(key) ?? 0) + 1;
  laneTailSeq.set(key, next);
  return next;
}

function recordLaneFreshItems(
  key: string,
  seq: number,
  items: readonly RemoteMessage[],
  refreshed?: readonly RemoteMessage[],
): void {
  if ((laneTailInFlight.get(key) ?? 0) <= 1 && (laneDrainActive.get(key) ?? 0) === 0) return;
  let map = laneItemUpdatedSeq.get(key);
  if (!map) {
    map = new Map<string, number>();
    laneItemUpdatedSeq.set(key, map);
  }
  for (let i = 0; i < items.length; i += 1) {
    const id = items[i]!.id;
    if (seq > (map.get(id) ?? 0)) map.set(id, seq);
  }
  if (!refreshed) return;
  for (let i = 0; i < refreshed.length; i += 1) {
    const id = refreshed[i]!.id;
    if (seq > (map.get(id) ?? 0)) map.set(id, seq);
  }
}

function maybeClearLaneFreshItems(key: string): void {
  if ((laneTailInFlight.get(key) ?? 0) === 0 && (laneDrainActive.get(key) ?? 0) === 0) {
    laneItemUpdatedSeq.delete(key);
  }
}

/** 断连/unpair 时推进代次，确保在途的 race.messages 响应不回写已清空的 store。 */
export function bumpRaceWindowEpoch(): void {
  raceWindowEpoch += 1;
  laneTailSeq.clear();
  laneCommittedTailSeq.clear();
  laneCommittedFullSeq.clear();
  laneDrainSeq.clear();
  laneFullHeadInFlight.clear();
  laneCovering.clear();
  laneDrainActive.clear();
  laneItemUpdatedSeq.clear();
  laneLastAuthSyncAt.clear();
  laneTailInFlight.clear();
  activeLaneSubs.clear();
  if (laneCwdByKey.size > 0) {
    laneCwdByKey.clear();
    notifyLaneCwdListeners();
  }
}

export function isRaceTailInFlight(raceId: string, role: RemoteRaceRole): boolean {
  return (laneTailInFlight.get(`${raceId}:${role}`) ?? 0) > 0;
}

export function acquireLaneSub(sessionId: string): number {
  const next = (activeLaneSubs.get(sessionId) ?? 0) + 1;
  activeLaneSubs.set(sessionId, next);
  return next;
}

export function releaseLaneSub(sessionId: string): boolean {
  const left = (activeLaneSubs.get(sessionId) ?? 1) - 1;
  if (left <= 0) {
    activeLaneSubs.delete(sessionId);
    return true;
  }
  activeLaneSubs.set(sessionId, left);
  return false;
}

export function isLaneSubActive(sessionId: string): boolean {
  return (activeLaneSubs.get(sessionId) ?? 0) > 0;
}

function resolveRaceRoleSessionId(
  races: readonly RemoteRaceGroup[],
  raceId: string,
  role: RemoteRaceRole,
  raceViewModels?: Record<string, RaceViewModel<string>>,
): string | undefined {
  return raceViewModels?.[raceId]?.sessions?.[role] ?? races.find((r) => r.id === raceId)?.sessions?.[role];
}

export function raceWindowSessionId(
  races: readonly RemoteRaceGroup[],
  raceId: string,
  role: RemoteRaceRole,
  raceViewModels?: Record<string, RaceViewModel<string>>,
): string {
  const sid = resolveRaceRoleSessionId(races, raceId, role, raceViewModels);
  return sid ? `${raceId}:${role}:${sid}` : `${raceId}:${role}`;
}

function buildLiveSeedPatch(
  state: RaceMessageSliceState,
  sessionId: string | undefined,
  items: readonly RemoteMessage[],
  stream?: RemoteStreamSnapshot,
  thinking?: RemoteStreamSnapshot,
  opts?: SeedStreamOptions,
): Partial<Pick<RaceMessageSliceState, 'streamBySession' | 'thinkingBySession'>> {
  if (!sessionId) return {};
  const patch: Partial<Pick<RaceMessageSliceState, 'streamBySession' | 'thinkingBySession'>> = {};
  if (stream && state.streamBySession) {
    const cur = state.streamBySession[sessionId];
    const next = seedStreamEntry(cur, stream, opts);
    if (next && next !== cur) {
      patch.streamBySession = { ...state.streamBySession, [sessionId]: next };
    }
  }
  if (state.thinkingBySession) {
    const cur = state.thinkingBySession[sessionId];
    const next = thinking?.text
      ? seedStreamEntry(cur, thinking, opts)
      : reconcileThinkingEndedWithItems(cur, items);
    if (next && next !== cur) {
      patch.thinkingBySession = { ...state.thinkingBySession, [sessionId]: next };
    }
  }
  return patch;
}

/** 赛马泳道尾部窗口拉取与前缀融合：已向上翻开的前缀在轮询/刷新期间保留，
 *  不因尾部刷新丢顶；带按泳道请求序号护栏防乱序覆盖，并顺带种子化活跃流基线。 */
export async function loadRaceMessagesAction(
  client: RpcClient,
  set: SetRaceSlice,
  get: GetRaceSlice,
  raceId: string,
  role: RemoteRaceRole,
  opts?: SeedStreamOptions,
): Promise<boolean> {
  const epoch = raceWindowEpoch;
  const key = `${raceId}:${role}`;
  const before = get();
  const beforeWinSid = raceWindowSessionId(before.races, raceId, role, before.raceViewModels);
  const beforeRoleSid = resolveRaceRoleSessionId(before.races, raceId, role, before.raceViewModels);
  const beforeWin = before.raceMessageWindows[key];
  const hasCachedWin =
    beforeWin != null && beforeWin.sessionId === beforeWinSid && beforeWin.items.length > 0;
  const pendingDirtyCutoff = readClientSessionDirtyCutoff(client, beforeRoleSid);
  const globalStaleAt = readClientStaleResumeAt(client);
  const staleSinceLastSync =
    hasCachedWin && globalStaleAt !== undefined && globalStaleAt > (laneLastAuthSyncAt.get(key) ?? 0);
  const curDrainSeq = laneDrainSeq.get(key) ?? 0;
  const covering = laneCovering.get(key);
  const coverActive = covering !== undefined && covering.drainSeq === curDrainSeq;
  const dirtyNeedsUpgrade =
    pendingDirtyCutoff !== undefined && !(coverActive && covering.dirtyCutoff >= pendingDirtyCutoff);
  const staleNeedsUpgrade =
    staleSinceLastSync && !(coverActive && covering.staleAt >= (globalStaleAt ?? 0));
  const fullRefresh = opts?.snapFloor === true || dirtyNeedsUpgrade || staleNeedsUpgrade;
  if (!fullRefresh) {
    const activeFull = laneFullHeadInFlight.get(key);
    if (activeFull) return activeFull;
  }
  // 发起 RPC 前快照时刻与已知水位：在途发生的唤醒/重连绝不被较早快照误剪或误消费。
  const syncStartedAt = Date.now();
  const staleBeforeMs = staleCutoffForAuthoritativeFetch(client, fullRefresh, beforeRoleSid);
  const reqSeq = nextLaneSeq(key);
  const drainSeq = fullRefresh ? curDrainSeq + 1 : curDrainSeq;
  if (fullRefresh) {
    laneDrainSeq.set(key, drainSeq);
    laneCovering.set(key, {
      drainSeq,
      dirtyCutoff: pendingDirtyCutoff ?? 0,
      staleAt: globalStaleAt ?? 0,
    });
  }
  laneTailInFlight.set(key, (laneTailInFlight.get(key) ?? 0) + 1);

  let resolveHead: ((ok: boolean) => void) | undefined;
  let headPromise: Promise<boolean> | undefined;
  if (fullRefresh) {
    headPromise = new Promise<boolean>((resolve) => {
      resolveHead = resolve;
    });
    laneFullHeadInFlight.set(key, headPromise);
  }
  const releaseHead = (ok: boolean): void => {
    if (!headPromise) return;
    if (epoch === raceWindowEpoch && laneFullHeadInFlight.get(key) === headPromise) {
      laneFullHeadInFlight.delete(key);
    }
    resolveHead?.(ok);
    headPromise = undefined;
  };
  let drainHeld = false;
  const releaseDrain = (): void => {
    if (!drainHeld) return;
    drainHeld = false;
    if (epoch === raceWindowEpoch) {
      const left = (laneDrainActive.get(key) ?? 1) - 1;
      if (left <= 0) laneDrainActive.delete(key);
      else laneDrainActive.set(key, left);
      maybeClearLaneFreshItems(key);
    }
  };

  try {
    const refreshReq = hasCachedWin
      ? buildTailRefreshRequest(beforeWin, before.taskProgressByKey, beforeRoleSid, fullRefresh, {
          tailHint: RACE_TAIL_LIMIT,
        })
      : {};
    const result = await loadRaceTailWindow(client, raceId, role, RACE_TAIL_LIMIT, refreshReq);
    if (epoch !== raceWindowEpoch) {
      releaseHead(false);
      return false;
    }
    // 仅当更新的尾窗请求已成功提交时才判定为 superseded；先于更新请求到达的回包照常提交，
    // 避免并发后发请求失败时把抽屉永久打成空态 ready 或漏掉全量对账。
    const supersededByNewerReq = reqSeq < (laneCommittedTailSeq.get(key) ?? 0);
    if (supersededByNewerReq && (!fullRefresh || reqSeq < (laneCommittedFullSeq.get(key) ?? 0))) {
      releaseHead(fullRefresh);
      return true;
    }
    const latestRoleSid = resolveRaceRoleSessionId(get().races, raceId, role, get().raceViewModels);
    const cwdTargetSid = result.sessionId ?? beforeRoleSid;
    if (!supersededByNewerReq && result.cwd && cwdTargetSid && cwdTargetSid === latestRoleSid) {
      recordRaceLaneCwd(raceId, role, cwdTargetSid, result.cwd);
    }
    const willDrain = fullRefresh && Boolean(result.remainingRefreshIds?.length);
    if (willDrain) {
      laneDrainActive.set(key, (laneDrainActive.get(key) ?? 0) + 1);
      drainHeld = true;
    }
    const seedOpts: SeedStreamOptions | undefined = fullRefresh ? { ...opts, snapFloor: true } : opts;
    if (supersededByNewerReq) {
      laneCommittedFullSeq.set(key, reqSeq);
      set((state) => {
        const winSid = raceWindowSessionId(state.races, raceId, role, state.raceViewModels);
        const roleSessionId = resolveRaceRoleSessionId(state.races, raceId, role, state.raceViewModels);
        const cur = state.raceMessageWindows[key];
        if (!cur || cur.sessionId !== beforeWinSid || cur.sessionId !== winSid) return state;
        const itemMap = laneItemUpdatedSeq.get(key);
        const freshTailItems = itemMap
          ? result.items.filter((m) => (itemMap.get(m.id) ?? 0) <= reqSeq)
          : result.items;
        const freshRefreshed = itemMap
          ? (result.refreshed ?? []).filter((m) => (itemMap.get(m.id) ?? 0) <= reqSeq)
          : (result.refreshed ?? []);
        recordLaneFreshItems(key, reqSeq, freshTailItems, freshRefreshed);
        const freshPatches =
          freshTailItems.length > 0 && freshRefreshed.length > 0
            ? [...freshTailItems, ...freshRefreshed]
            : freshTailItems.length > 0
              ? freshTailItems
              : freshRefreshed;
        const patched = freshPatches.length > 0 ? patchWindowMessages(cur, freshPatches) : cur;
        const excludeMessageIds = staleBeforeMs
          ? computeProtectedPrefixIds({
              window: patched,
              items: result.items,
              refreshed: result.refreshed,
              remainingRefreshIds: result.remainingRefreshIds,
              requestedRefreshIds: refreshReq.refreshIds,
            })
          : undefined;
        const nextTaskProgress =
          roleSessionId && state.taskProgressByKey
            ? reconcileOverlayMapAfterTailFetch(
                state.taskProgressByKey,
                roleSessionId,
                freshTailItems,
                freshRefreshed,
                { staleBeforeMs, excludeMessageIds },
              )
            : state.taskProgressByKey;
        if (patched === cur && nextTaskProgress === state.taskProgressByKey) return state;
        return {
          ...(patched !== cur
            ? {
                raceMessageWindows: { ...state.raceMessageWindows, [key]: patched },
                raceMessages: { ...state.raceMessages, [key]: patched.items },
              }
            : {}),
          ...(nextTaskProgress !== state.taskProgressByKey ? { taskProgressByKey: nextTaskProgress } : {}),
        };
      });
    } else {
      laneCommittedTailSeq.set(key, reqSeq);
      if (fullRefresh) laneCommittedFullSeq.set(key, reqSeq);
      set((state) => {
        const winSid = raceWindowSessionId(state.races, raceId, role, state.raceViewModels);
        const roleSessionId = resolveRaceRoleSessionId(state.races, raceId, role, state.raceViewModels);
        const prev = state.raceMessageWindows[key];
        const guarded = guardTailAgainstFresherItems(
          prev && prev.sessionId === winSid ? prev.items : [],
          result.items,
          result.refreshed,
          laneItemUpdatedSeq.get(key),
          reqSeq,
        );
        recordLaneFreshItems(key, reqSeq, guarded.freshTail, guarded.freshRefreshed);
        // 同一次会话且已有前部/尾部缓存、且 total 未退到当前窗口起点之前时融合保留前缀；
        // 重跑/换角色会话或首次加载则以 tail 为起点重建窗口。
        const canMerge =
          prev != null &&
          prev.sessionId === winSid &&
          prev.items.length > 0 &&
          result.total >= prev.start;
        const nextWin = canMerge
          ? mergeTailWithRefreshed(prev, result.total, guarded.mergedTail, guarded.freshRefreshed)
          : windowFromTail(winSid, result.total, guarded.mergedTail);
        const excludeMessageIds = staleBeforeMs
          ? computeProtectedPrefixIds({
              window: nextWin,
              items: result.items,
              refreshed: result.refreshed,
              remainingRefreshIds: result.remainingRefreshIds,
              requestedRefreshIds: refreshReq.refreshIds,
            })
          : undefined;
        const nextTaskProgress =
          roleSessionId && state.taskProgressByKey
            ? reconcileOverlayMapAfterTailFetch(
                state.taskProgressByKey,
                roleSessionId,
                guarded.freshTail,
                guarded.freshRefreshed,
                { staleBeforeMs, excludeMessageIds },
              )
            : state.taskProgressByKey;
        return {
          raceMessageWindows: { ...state.raceMessageWindows, [key]: nextWin },
          raceMessages: { ...state.raceMessages, [key]: nextWin.items },
          ...(nextTaskProgress !== state.taskProgressByKey ? { taskProgressByKey: nextTaskProgress } : {}),
          ...buildLiveSeedPatch(state, roleSessionId, nextWin.items, result.stream, result.thinking, seedOpts),
        };
      });
    }
    releaseHead(true);
    let curBatchSeq = 0;
    const drainedAll = await drainTailRefreshBatches({
      enabled: willDrain,
      remainingRefreshIds: result.remainingRefreshIds,
      fetchBatch: (ids) => {
        curBatchSeq = nextLaneSeq(key);
        return loadRaceTailWindow(client, raceId, role, 1, { refreshIds: ids });
      },
      onBatch: (batch, handledIds) => {
        set((state) => {
          if (epoch !== raceWindowEpoch || laneDrainSeq.get(key) !== drainSeq) return state;
          const cur = state.raceMessageWindows[key];
          const winSid = raceWindowSessionId(state.races, raceId, role, state.raceViewModels);
          if (!cur || cur.sessionId !== beforeWinSid || cur.sessionId !== winSid) return state;
          const itemMap = laneItemUpdatedSeq.get(key);
          const freshBatch = itemMap
            ? batch.filter((m) => (itemMap.get(m.id) ?? 0) <= curBatchSeq)
            : batch;
          const freshHandledIds = itemMap
            ? handledIds.filter((id) => (itemMap.get(id) ?? 0) <= curBatchSeq)
            : handledIds;
          recordLaneFreshItems(key, curBatchSeq, [], freshBatch);
          const patched = freshBatch.length > 0 ? patchWindowMessages(cur, freshBatch) : cur;
          const roleSessionId = resolveRaceRoleSessionId(state.races, raceId, role, state.raceViewModels);
          const batchOpts =
            staleBeforeMs && freshHandledIds.length > 0
              ? { staleBeforeMs, onlyMessageIds: new Set(freshHandledIds) }
              : undefined;
          const nextTaskProgress =
            roleSessionId && state.taskProgressByKey
              ? reconcileOverlayMapAfterTailFetch(state.taskProgressByKey, roleSessionId, [], freshBatch, batchOpts)
              : state.taskProgressByKey;
          if (patched === cur && nextTaskProgress === state.taskProgressByKey) return state;
          return {
            ...(patched !== cur
              ? {
                  raceMessageWindows: { ...state.raceMessageWindows, [key]: patched },
                  raceMessages: { ...state.raceMessages, [key]: patched.items },
                }
              : {}),
            ...(nextTaskProgress !== state.taskProgressByKey ? { taskProgressByKey: nextTaskProgress } : {}),
          };
        });
      },
      shouldAbort: () => epoch !== raceWindowEpoch || laneDrainSeq.get(key) !== drainSeq || isDocumentHidden(),
    });
    const fullyCovered = !result.remainingRefreshIds?.length || (willDrain && drainedAll);
    if (fullRefresh && fullyCovered && epoch === raceWindowEpoch) {
      if (pendingDirtyCutoff !== undefined) {
        consumeClientSessionDirtyCutoff(client, beforeRoleSid, pendingDirtyCutoff);
      }
      laneLastAuthSyncAt.set(
        key,
        Math.max(laneLastAuthSyncAt.get(key) ?? 0, syncStartedAt, globalStaleAt ?? 0),
      );
    }
    return true;
  } catch {
    releaseDrain();
    releaseHead(false);
    // 仅当更新请求已成功提交时才将旧失败折算为 true；若更新请求仍在途，交由调用方
    // 凭 isRaceTailInFlight 维持 loading，防止双双失败时把抽屉误置为 ready 空态。
    if (epoch === raceWindowEpoch && reqSeq < (laneCommittedTailSeq.get(key) ?? 0)) return true;
    // 失败保留旧缓存：lane Sheet 据此区分「仍在加载/加载失败」与「真的没有输出」。
    return false;
  } finally {
    releaseDrain();
    releaseHead(false);
    if (epoch === raceWindowEpoch) {
      if (fullRefresh && laneCovering.get(key)?.drainSeq === drainSeq) {
        laneCovering.delete(key);
      }
      const left = (laneTailInFlight.get(key) ?? 1) - 1;
      if (left <= 0) laneTailInFlight.delete(key);
      else laneTailInFlight.set(key, left);
      maybeClearLaneFreshItems(key);
    }
  }
}

/** 赛马泳道向上翻页（先回填内部缺口，再加载紧邻窗口上方的历史页）。 */
export async function loadOlderRaceMessagesAction(
  client: RpcClient,
  set: SetRaceSlice,
  get: GetRaceSlice,
  raceId: string,
  role: RemoteRaceRole,
  opts?: LoadOlderRaceOptions,
): Promise<RaceOlderLoadResult> {
  const epoch = raceWindowEpoch;
  const key = `${raceId}:${role}`;
  const adaptiveKey = `race:${key}`;
  const initialSnap = get().raceMessageWindows[key];
  if (!initialSnap || !hasOlderMessages(initialSnap)) return 'satisfied';

  try {
    for (let attempt = 0; attempt <= RACE_OLDER_MAX_RETRIES; attempt++) {
      if (epoch !== raceWindowEpoch) return 'failed';
      const snap = get().raceMessageWindows[key];
      if (!snap || snap.sessionId !== initialSnap.sessionId) return 'failed';
      if (!hasOlderMessages(snap)) return 'satisfied';

      const gap = snap.gap;
      const chunk = Math.min(adaptivePageLimit(adaptiveKey, RACE_OLDER_CHUNK), OLDER_PAGE_MAX_WITH_ANCHOR);
      const fetchStart = gap ? Math.max(gap.start, gap.end - chunk) : Math.max(0, snap.start - chunk);
      const limit = gap ? gap.end - fetchStart : snap.start - fetchStart;
      if (limit <= 0) return 'satisfied';

      const anchorId = olderPageAnchorId(snap);
      const page = await fetchOlderRacePage(client, raceId, role, fetchStart, limit, anchorId, snap.total);
      if (!page || epoch !== raceWindowEpoch) return 'failed';
      learnPageBytes(adaptiveKey, page.items.length, page.items);

      if (opts?.waitForIdle) {
        const idleOk = await opts.waitForIdle(() => {
          if (epoch !== raceWindowEpoch) return true;
          const latest = get().raceMessageWindows[key];
          return !latest || latest.sessionId !== snap.sessionId || !canApplyOlderSlice(latest, snap, fetchStart, page.items);
        });
        if (!idleOk) {
          const latest = get().raceMessageWindows[key];
          if (epoch !== raceWindowEpoch || !latest || latest.sessionId !== initialSnap.sessionId) return 'failed';
          if (attempt < RACE_OLDER_MAX_RETRIES && hasOlderMessages(latest)) continue;
          return 'failed';
        }
      }

      const cur = get().raceMessageWindows[key];
      if (epoch !== raceWindowEpoch || !cur || cur.sessionId !== snap.sessionId) return 'failed';
      const preview = applyOlderSlice(cur, snap, fetchStart, page.items, page.total);
      if (!preview) {
        if (attempt < RACE_OLDER_MAX_RETRIES && hasOlderMessages(cur)) continue;
        return 'failed';
      }
      if (preview === 'satisfied') return 'satisfied';

      opts?.beforeApply?.(Boolean(cur.gap));
      let applied = false;
      set((state) => {
        const latest = state.raceMessageWindows[key];
        const res = latest ? applyOlderSlice(latest, snap, fetchStart, page.items, page.total) : null;
        if (!res || res === 'satisfied') return state;
        applied = true;
        return {
          raceMessageWindows: { ...state.raceMessageWindows, [key]: res.next },
          raceMessages: { ...state.raceMessages, [key]: res.next.items },
        };
      });
      if (applied) return 'applied';
    }
    return 'failed';
  } catch {
    return 'failed';
  }
}
