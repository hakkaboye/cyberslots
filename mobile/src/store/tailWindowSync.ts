/**
 * tailWindowSync — 手机端尾窗定向刷新、溢出续拉与 overlay 收敛的共享编排模块。
 *
 * 高内聚低耦合边界：
 *  - 统一服务 `SessionPage`（`useSessionMessages` / `useSessionActions`）、`SideChatOverlay`
 *    与 `RaceLaneSheet`（`raceMessageWindow`），避免各消费端重复拼装 `refreshIds` / 批续拉 /
 *    乱序护栏 / `taskProgressByKey` 收敛逻辑；
 *  - 严禁 import `remoteStore.ts`（防环，同时守住祖父基线 `remoteStore.ts` 零增量）。
 */

import type { RemoteMessage } from '../rpc/protocol';
import {
  consumeClientSessionDirtyCutoff,
  readClientSessionDirtyCutoff,
  readClientStaleResumeAt,
  type RpcClient,
} from '../rpc/client';
import {
  collectMutableWindowIds,
  mergeTailWithRefreshed,
  patchWindowMessages,
  sliceMessagesAfterSeed,
  type MessageWindow,
} from '../pages/messageWindow';
import {
  drainRemainingRefreshIds,
  loadTailWindow as rpcLoadTailWindow,
  type TailRefreshOptions,
  type TailWindowResult,
} from '../services/remoteRpc';
import {
  collectOverlayActiveMessageIds,
  reconcileTaskProgressAfterFetch,
  type TaskProgressMap,
} from './taskProgressOverlay';

/** 判定当前文档是否处于隐藏态（锁屏/切后台）。 */
export function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

/** `messagesInvalidated` 驱动的后台防空跑闸门：无失效、已阻断或页面隐藏时直接跳过。 */
export function canRunInvalidatedRefetch(invalidated: number, blocked = false): boolean {
  return invalidated > 0 && !blocked && !isDocumentHidden();
}

/** 首屏初拉提交守卫：已由更新的 refetch 落地或已有不小于来包 total 的窗口时跳过，防慢初拉倒压新窗口。 */
export function shouldApplyInitialTail(
  tailLoaded: boolean,
  cur: MessageWindow,
  incomingTotal: number,
): boolean {
  return !tailLoaded && !(cur.items.length > 0 && cur.total >= incomingTotal);
}

export interface TailSyncControlState {
  /** 切会话 / 卸载复位代次：隔离旧会话在途请求的 finally 清理，防错减新会话计数。 */
  resetGen: number;
  /** 拆批续拉代次：仅由 fullRefresh / 切会话 / 卸载推进，常规节流刷新不掐断在途续拉。 */
  drainSeq: number;
  /** 单调递增的尾窗请求序号：慢响应晚于新响应到达时不覆写已提交的新窗口。 */
  nextReqSeq: number;
  /** 最近一次已提交窗口的请求序号。 */
  committedReqSeq: number;
  /** 最近一次已提交 `fullRefresh` 的请求序号（区分被新 fullRefresh 淘汰 vs 仅被 expectId 常规刷新抢先）。 */
  committedFullReqSeq: number;
  /** 在途 fullRefresh 首包 Promise：常规无 expectId 刷新直接复用，避免 150ms invalidate 抢跑覆盖。 */
  fullHeadPromise: Promise<boolean> | null;
  /** 在途 fullRefresh 完整周期（含 drainTailRefreshBatches）Promise：供并发 fullRefresh 复用防吞 drainFailed。 */
  fullSyncPromise: Promise<boolean> | null;
  fullHeadStaleBeforeMs: number | undefined;
  fullSyncAllowsDrain: boolean;
  /** 当前在途尾窗首包/常规请求计数：与 activeDrains 协同维护 itemUpdatedSeq，双归零后清空。 */
  activeRequests: number;
  /** 当前在途拆批续拉计数：>0 或多请求并发期间按消息 ID 记录最新落地序号。 */
  activeDrains: number;
  /** 并发请求 / drain 期间各消息 ID 最近一次已落地的请求序号，防慢回包把新终态倒覆回旧运行态。 */
  itemUpdatedSeq: Map<string, number>;
  /** 当前在途最新 fullRefresh 的 drainSeq 与其覆盖的 dirtyCutoff 水位，防同水位常规刷新自升级掐断在途续拉。 */
  coveringDrainSeq: number;
  coveringDirtyCutoff: number;
}

export function createTailSyncControlState(): TailSyncControlState {
  return {
    resetGen: 0,
    drainSeq: 0,
    nextReqSeq: 0,
    committedReqSeq: 0,
    committedFullReqSeq: 0,
    fullHeadPromise: null,
    fullSyncPromise: null,
    fullHeadStaleBeforeMs: undefined,
    fullSyncAllowsDrain: false,
    activeRequests: 0,
    activeDrains: 0,
    itemUpdatedSeq: new Map(),
    coveringDrainSeq: 0,
    coveringDirtyCutoff: 0,
  };
}

/** 切会话 / 关闭抽屉 / 卸载时统一作废在途续拉与乱序基线。 */
export function resetTailSyncControlState(state: TailSyncControlState): void {
  state.resetGen += 1;
  state.drainSeq += 1;
  state.nextReqSeq += 1;
  state.committedReqSeq = state.nextReqSeq;
  state.committedFullReqSeq = state.nextReqSeq;
  state.fullHeadPromise = null;
  state.fullSyncPromise = null;
  state.fullHeadStaleBeforeMs = undefined;
  state.fullSyncAllowsDrain = false;
  state.activeRequests = 0;
  state.activeDrains = 0;
  state.itemUpdatedSeq.clear();
  state.coveringDrainSeq = 0;
  state.coveringDirtyCutoff = 0;
}

function recordFreshItems(
  control: TailSyncControlState,
  seq: number,
  items: readonly RemoteMessage[],
  refreshed?: readonly RemoteMessage[],
): void {
  if (control.activeRequests <= 1 && control.activeDrains === 0) return;
  for (let i = 0; i < items.length; i += 1) {
    const id = items[i]!.id;
    if (seq > (control.itemUpdatedSeq.get(id) ?? 0)) control.itemUpdatedSeq.set(id, seq);
  }
  if (!refreshed) return;
  for (let i = 0; i < refreshed.length; i += 1) {
    const id = refreshed[i]!.id;
    if (seq > (control.itemUpdatedSeq.get(id) ?? 0)) control.itemUpdatedSeq.set(id, seq);
  }
}

function maybeClearFreshItems(control: TailSyncControlState): void {
  if (control.activeRequests === 0 && control.activeDrains === 0 && control.itemUpdatedSeq.size > 0) {
    control.itemUpdatedSeq.clear();
  }
}

/**
 * 并发多请求 / 拆批续拉期间的尾窗合并护栏（会话与赛马泳道共用）：
 *  - 若 `itemUpdatedSeq` 已记录更高序号（`> seq`），用 `curItems` 中已有新版本替换本次较老尾窗项，
 *    保持 `mergedTail` 长度与位置下标严格不变（不破坏 `mergeTailWindow` 起止切片）；
 *  - 从 `freshTail` 与 `freshRefreshed` 剔除被更高序号领先的 ID，避免旧回包倒覆窗口或误收敛 overlay。
 */
export function guardTailAgainstFresherItems(
  curItems: readonly RemoteMessage[],
  tail: readonly RemoteMessage[],
  refreshed: readonly RemoteMessage[] | undefined,
  itemUpdatedSeq: ReadonlyMap<string, number> | undefined,
  seq: number,
): {
  mergedTail: RemoteMessage[];
  freshTail: RemoteMessage[];
  freshRefreshed: RemoteMessage[] | undefined;
} {
  if (!itemUpdatedSeq || itemUpdatedSeq.size === 0) {
    return {
      mergedTail: tail as RemoteMessage[],
      freshTail: tail as RemoteMessage[],
      freshRefreshed: refreshed ? [...refreshed] : undefined,
    };
  }
  let hasTailStale = false;
  for (let i = 0; i < tail.length; i += 1) {
    if ((itemUpdatedSeq.get(tail[i]!.id) ?? 0) > seq) {
      hasTailStale = true;
      break;
    }
  }
  let mergedTail: RemoteMessage[];
  let freshTail: RemoteMessage[];
  if (!hasTailStale) {
    mergedTail = tail as RemoteMessage[];
    freshTail = tail as RemoteMessage[];
  } else {
    const curById = new Map<string, RemoteMessage>();
    for (let i = 0; i < curItems.length; i += 1) curById.set(curItems[i]!.id, curItems[i]!);
    mergedTail = new Array<RemoteMessage>(tail.length);
    freshTail = [];
    for (let i = 0; i < tail.length; i += 1) {
      const m = tail[i]!;
      if ((itemUpdatedSeq.get(m.id) ?? 0) > seq) {
        mergedTail[i] = curById.get(m.id) ?? m;
      } else {
        mergedTail[i] = m;
        freshTail.push(m);
      }
    }
  }
  const freshRefreshed = refreshed
    ? refreshed.filter((m) => (itemUpdatedSeq.get(m.id) ?? 0) <= seq)
    : undefined;
  return { mergedTail, freshTail, freshRefreshed };
}

export interface BuildTailRefreshOptions {
  /** Sidechat 跳过 `forkSeedCount` 个父会话种子消息，避免冻结种子卡占用 `refreshIds` 配额。 */
  minStart?: number;
  /** 本次预期尾窗条数：优先采集落在其之前的 `prefix` 卡，防尾窗突发可变项饿死前缀卡。 */
  tailHint?: number;
}

/**
 * 基于当前消息窗口与实时叠加层构造尾窗请求的 `refreshIds` / `refreshSettledOnly` 参数：
 *  - 窗口内无可变消息且无活跃/领先 overlay 时返回空对象 `{}`（零额外线网字段）；
 *  - 常规节流刷新传 `refreshSettledOnly: true`（跳过仍在途大卡、转终态当拍即回）；
 *  - 前台恢复 / 手动刷新（`fullRefresh: true`）传 `refreshSettledOnly: false` 拉齐最新进展。
 */
export function buildTailRefreshRequest(
  window: MessageWindow | undefined,
  overlays: TaskProgressMap | undefined,
  sessionId: string | undefined,
  fullRefresh: boolean,
  opts?: BuildTailRefreshOptions,
): TailRefreshOptions {
  if (!window || window.items.length === 0) return {};
  const minStart = opts?.minStart ?? 0;
  const visibleItems = minStart > 0 ? sliceMessagesAfterSeed(window, minStart) : window.items;
  const overlayIds =
    overlays && sessionId ? collectOverlayActiveMessageIds(overlays, sessionId, visibleItems) : undefined;
  const refreshIds = collectMutableWindowIds(window, overlayIds, undefined, opts);
  if (refreshIds.length === 0) return {};
  return fullRefresh ? { refreshIds } : { refreshIds, refreshSettledOnly: true };
}

/**
 * 计算本次拉取后仍应免受 `staleBeforeMs` 水位裁剪保护的 `prefix` 消息 ID 集合：
 *  - 旧桌面不支持 `refreshIds`（`refreshed === undefined`）时保护全部不在 `items` 内的前缀消息；
 *  - 新桌面 2 MiB 拆批尚未拉回的 `remainingRefreshIds` 保留保护直至对应续拉批次落地；
 *  - 超出 32 条配额未纳入 `requestedRefreshIds` 的前缀消息同样保护，避免未刷新先清 overlay。
 */
export function computeProtectedPrefixIds(params: {
  window: MessageWindow | undefined;
  items: readonly RemoteMessage[];
  refreshed: readonly RemoteMessage[] | undefined;
  remainingRefreshIds: readonly string[] | undefined;
  requestedRefreshIds: readonly string[] | undefined;
}): Set<string> | undefined {
  const winItems = params.window?.items;
  if (!winItems?.length) return undefined;
  const freshIds = new Set<string>();
  for (let i = 0; i < params.items.length; i += 1) freshIds.add(params.items[i]!.id);
  if (params.refreshed) {
    for (let i = 0; i < params.refreshed.length; i += 1) freshIds.add(params.refreshed[i]!.id);
  }
  const supportsRefresh = params.refreshed !== undefined;
  const requestedSet = new Set(params.requestedRefreshIds ?? []);
  const remainingSet = new Set(params.remainingRefreshIds ?? []);

  let protectedIds: Set<string> | undefined;
  for (let i = 0; i < winItems.length; i += 1) {
    const id = winItems[i]!.id;
    if (freshIds.has(id)) continue;
    if (supportsRefresh && requestedSet.has(id) && !remainingSet.has(id)) continue;
    if (!protectedIds) protectedIds = new Set<string>();
    protectedIds.add(id);
  }
  return protectedIds;
}

export interface ReconcileTailOverlayOptions {
  staleBeforeMs?: number;
  excludeMessageIds?: ReadonlySet<string>;
  onlyMessageIds?: ReadonlySet<string>;
}

/** 合并尾窗与定向刷新项后收敛该会话 `taskProgressByKey`（全量对账时同步清 `stale` 重连前残留）。 */
export function reconcileOverlayMapAfterTailFetch(
  curMap: TaskProgressMap,
  sessionId: string | undefined,
  items: readonly RemoteMessage[],
  refreshed: readonly RemoteMessage[] | undefined,
  opts?: ReconcileTailOverlayOptions | number,
): TaskProgressMap {
  if (!sessionId) return curMap;
  const combined = refreshed?.length ? [...items, ...refreshed] : items;
  const norm = typeof opts === 'number' ? { staleBeforeMs: opts } : opts;
  return reconcileTaskProgressAfterFetch(curMap, sessionId, combined, norm);
}

/** 读取本客户端针对该会话最近一次 `stale` 重连或隐藏抑制/折叠回放水位（仅在权威全量对账时启用）。 */
export function staleCutoffForAuthoritativeFetch(
  client: RpcClient,
  authoritative: boolean,
  sessionId?: string,
): number | undefined {
  if (!authoritative) return undefined;
  const globalStale = readClientStaleResumeAt(client) ?? 0;
  const sessionDirty = sessionId ? (readClientSessionDirtyCutoff(client, sessionId) ?? 0) : 0;
  const cutoff = Math.max(globalStale, sessionDirty);
  return cutoff > 0 ? cutoff : undefined;
}

/** 对 zustand store 执行按引用去重的 `taskProgressByKey` 收敛写回（零多余通知、消费端零额外分支）。 */
export function applyStoreTaskProgressReconcile<S extends { taskProgressByKey: TaskProgressMap }>(
  setState: (updater: (s: S) => S | { taskProgressByKey: TaskProgressMap }) => void,
  sessionId: string | undefined,
  items: readonly RemoteMessage[],
  refreshed?: readonly RemoteMessage[],
  opts?: ReconcileTailOverlayOptions | number,
): void {
  if (!sessionId) return;
  setState((s) => {
    const next = reconcileOverlayMapAfterTailFetch(
      s.taskProgressByKey,
      sessionId,
      items,
      refreshed,
      opts,
    );
    return next === s.taskProgressByKey ? s : { taskProgressByKey: next };
  });
}

/**
 * 尾窗溢出拆批续拉公共入口：
 * 仅在 `enabled && remainingRefreshIds?.length` 时启动串行分批续拉，每批回写窗口并收敛 overlay。
 */
export async function drainTailRefreshBatches(params: {
  enabled: boolean;
  remainingRefreshIds: readonly string[] | undefined;
  fetchBatch: (
    ids: readonly string[],
  ) => Promise<Pick<TailWindowResult, 'refreshed' | 'remainingRefreshIds'> | null | undefined>;
  onBatch: (refreshed: RemoteMessage[], handledIds: readonly string[]) => Promise<void> | void;
  shouldAbort: () => boolean;
  maxRounds?: number;
}): Promise<boolean> {
  if (!params.enabled || !params.remainingRefreshIds?.length) return true;
  return drainRemainingRefreshIds({
    initialRemaining: params.remainingRefreshIds,
    fetchBatch: params.fetchBatch,
    onBatch: params.onBatch,
    shouldAbort: params.shouldAbort,
    maxRounds: params.maxRounds,
  });
}

export interface SessionTailRefreshSyncParams<S extends { taskProgressByKey: TaskProgressMap }> {
  client: RpcClient;
  sessionId: string;
  limit: number;
  adaptive?: boolean;
  fullRefresh: boolean;
  /** 是否允许与在途 `fullRefresh` 首包合并（常规无 `expectId` 刷新开启，避免 150ms invalidate 抢跑）。 */
  coalesceWithFullHead?: boolean;
  allowDrain?: boolean;
  minStart?: number;
  tailHint?: number;
  control: TailSyncControlState;
  getWindow: () => MessageWindow;
  getState: () => S;
  setState: (updater: (s: S) => S | { taskProgressByKey: TaskProgressMap }) => void;
  isAlive: () => boolean;
  onPrimaryResult: (result: TailWindowResult, safeItems: RemoteMessage[], fullRefresh: boolean) => boolean | void;
  enqueueWindowUpdate: (mutate: (cur: MessageWindow) => MessageWindow | null) => Promise<boolean>;
  beforeWindowMerge?: () => void;
}

/**
 * 会话/分支共用的尾窗对账与溢出拆批续拉执行器：
 *  - 若该会话存在 `dirtySessionIds` / `replayed` 脏水位，自动升级单次全量对账并在完整收口后消费水位；
 *  - 常规节流刷新复用在途 `fullRefresh` 首包，且绝不递增 `drainSeq` 掐断在途拆批续拉；
 *  - 单调 `reqSeq` / `committedFullReqSeq` 与按 ID 的 `itemUpdatedSeq` 护栏协同防止：
 *    ① 旧常规回包覆写新窗口；② 并发 `expectId` 抢跑吞掉 `fullRefresh` 前缀刷新与续拉；
 *    ③ 慢拆批续拉把常规刷新刚落地的终态卡倒覆回 `in_progress`；
 *  - 首包提交后按 `computeProtectedPrefixIds` 精准保护尚未刷到的 prefix overlay；
 *  - 拆批续拉逐批原地 patch 窗口，仅在 `handledIds` 非空时针对本批新鲜 ID 执行水位收口。
 */
export async function runSessionTailRefreshSync<S extends { taskProgressByKey: TaskProgressMap }>(
  p: SessionTailRefreshSyncParams<S>,
): Promise<boolean> {
  if (!p.isAlive()) return false;
  const ctrlGen = p.control.resetGen;
  const pendingDirtyCutoff = readClientSessionDirtyCutoff(p.client, p.sessionId);
  const coverActive =
    p.control.coveringDrainSeq > 0 && p.control.coveringDrainSeq === p.control.drainSeq;
  const dirtyNeedsUpgrade =
    p.allowDrain !== false &&
    pendingDirtyCutoff !== undefined &&
    !(coverActive && p.control.coveringDirtyCutoff >= pendingDirtyCutoff);
  const effectiveFullRefresh = p.fullRefresh || dirtyNeedsUpgrade;
  const wantsDrain = p.allowDrain !== false;
  // 发起 RPC 前快照已知水位：在途发生的唤醒/新脏水位不得被较早快照误剪或误消费。
  const staleBeforeMs = staleCutoffForAuthoritativeFetch(p.client, effectiveFullRefresh, p.sessionId);
  if (!effectiveFullRefresh && p.coalesceWithFullHead && p.control.fullHeadPromise) {
    return p.control.fullHeadPromise;
  }
  if (
    effectiveFullRefresh &&
    p.coalesceWithFullHead !== false &&
    !dirtyNeedsUpgrade &&
    p.control.fullHeadPromise !== null &&
    p.control.fullSyncPromise !== null &&
    (p.control.fullHeadStaleBeforeMs ?? 0) >= (staleBeforeMs ?? 0) &&
    (p.control.fullSyncAllowsDrain || !wantsDrain)
  ) {
    return p.control.fullSyncPromise;
  }

  const reqSeq = ++p.control.nextReqSeq;
  const drainSeq = effectiveFullRefresh ? ++p.control.drainSeq : p.control.drainSeq;
  p.control.activeRequests += 1;
  let reqHeld = true;
  const releaseReq = (): void => {
    if (!reqHeld) return;
    reqHeld = false;
    if (p.control.resetGen !== ctrlGen) return;
    p.control.activeRequests = Math.max(0, p.control.activeRequests - 1);
    maybeClearFreshItems(p.control);
  };

  let coverHeld = false;
  if (effectiveFullRefresh) {
    p.control.coveringDrainSeq = drainSeq;
    p.control.coveringDirtyCutoff = wantsDrain ? (pendingDirtyCutoff ?? 0) : 0;
    coverHeld = true;
  }
  const releaseCover = (): void => {
    if (!coverHeld) return;
    coverHeld = false;
    if (p.control.resetGen !== ctrlGen) return;
    if (p.control.coveringDrainSeq === drainSeq) {
      p.control.coveringDrainSeq = 0;
      p.control.coveringDirtyCutoff = 0;
    }
  };

  let resolveHead: ((ok: boolean) => void) | undefined;
  let headPromise: Promise<boolean> | undefined;
  let resolveFullSync: ((ok: boolean) => void) | undefined;
  let syncPromise: Promise<boolean> | undefined;
  if (effectiveFullRefresh) {
    headPromise = new Promise<boolean>((resolve) => {
      resolveHead = resolve;
    });
    syncPromise = new Promise<boolean>((resolve) => {
      resolveFullSync = resolve;
    });
    p.control.fullHeadPromise = headPromise;
    p.control.fullSyncPromise = syncPromise;
    p.control.fullHeadStaleBeforeMs = staleBeforeMs;
    p.control.fullSyncAllowsDrain = p.allowDrain !== false;
  }
  const releaseHead = (ok: boolean): void => {
    if (!headPromise) return;
    if (p.control.resetGen === ctrlGen && p.control.fullHeadPromise === headPromise) {
      p.control.fullHeadPromise = null;
      p.control.fullHeadStaleBeforeMs = undefined;
    }
    resolveHead?.(ok);
    headPromise = undefined;
    if (p.control.resetGen === ctrlGen) maybeClearFreshItems(p.control);
  };
  const releaseFullSync = (ok: boolean): void => {
    if (!syncPromise) return;
    if (p.control.resetGen === ctrlGen && p.control.fullSyncPromise === syncPromise) {
      p.control.fullSyncPromise = null;
      p.control.fullSyncAllowsDrain = false;
    }
    resolveFullSync?.(ok);
    syncPromise = undefined;
  };

  let drainHeld = false;
  const releaseDrain = (): void => {
    if (!drainHeld) return;
    drainHeld = false;
    if (p.control.resetGen !== ctrlGen) return;
    p.control.activeDrains = Math.max(0, p.control.activeDrains - 1);
    maybeClearFreshItems(p.control);
  };

  try {
    const refreshReq = buildTailRefreshRequest(
      p.getWindow(),
      p.getState().taskProgressByKey,
      p.sessionId,
      effectiveFullRefresh,
      { minStart: p.minStart, tailHint: p.tailHint },
    );
    const result = await rpcLoadTailWindow(p.client, p.sessionId, p.limit, {
      ...(p.adaptive ? { adaptive: true } : {}),
      ...refreshReq,
    });
    if (!p.isAlive()) {
      releaseHead(false);
      releaseFullSync(false);
      return false;
    }

    const safeItems = Array.isArray(result.items) ? result.items : [];
    const supersededByNewerReq = reqSeq < p.control.committedReqSeq;
    // 较晚发出的更新回包已先提交：
    //  - 常规刷新或已被更新 fullRefresh 淘汰的旧包直接丢弃；
    //  - 仅被非 fullRefresh（如 expectId 发送对账）抢先的 fullRefresh 不得覆写新尾窗，但仍安全
    //    原地合入未被抢先包更新的 `safeItems` 与 prefix `refreshed`、执行水位清理并继续拆批续拉。
    if (supersededByNewerReq && (!effectiveFullRefresh || reqSeq < p.control.committedFullReqSeq)) {
      const syncResult = p.allowDrain !== false;
      releaseHead(effectiveFullRefresh);
      releaseFullSync(syncResult);
      return syncResult;
    }

    let primaryOk = true;
    const willDrain =
      effectiveFullRefresh && p.allowDrain !== false && Boolean(result.remainingRefreshIds?.length);
    if (willDrain) {
      // 在释放 fullHeadPromise 与 activeRequests 前无缝接力 activeDrains，消除 itemUpdatedSeq 记账空窗。
      p.control.activeDrains += 1;
      drainHeld = true;
    }

    if (supersededByNewerReq) {
      p.control.committedFullReqSeq = reqSeq;
      let freshTailItems: RemoteMessage[] = [];
      let freshRefreshed: RemoteMessage[] = [];
      if (safeItems.length > 0 || (result.refreshed?.length ?? 0) > 0) {
        await p.enqueueWindowUpdate((cur) => {
          if (!p.isAlive() || cur.sessionId !== p.sessionId) return null;
          freshTailItems = safeItems.filter(
            (m) => (p.control.itemUpdatedSeq.get(m.id) ?? 0) <= reqSeq,
          );
          freshRefreshed = (result.refreshed ?? []).filter(
            (m) => (p.control.itemUpdatedSeq.get(m.id) ?? 0) <= reqSeq,
          );
          recordFreshItems(p.control, reqSeq, freshTailItems, freshRefreshed);
          const freshPatches =
            freshTailItems.length > 0 && freshRefreshed.length > 0
              ? [...freshTailItems, ...freshRefreshed]
              : freshTailItems.length > 0
                ? freshTailItems
                : freshRefreshed;
          return freshPatches.length > 0 ? patchWindowMessages(cur, freshPatches) : null;
        });
      }
      if (!p.isAlive()) {
        releaseDrain();
        releaseReq();
        releaseHead(false);
        releaseFullSync(false);
        return false;
      }
      const excludeMessageIds = staleBeforeMs
        ? computeProtectedPrefixIds({
            window: p.getWindow(),
            items: safeItems,
            refreshed: result.refreshed,
            remainingRefreshIds: result.remainingRefreshIds,
            requestedRefreshIds: refreshReq.refreshIds,
          })
        : undefined;
      applyStoreTaskProgressReconcile(p.setState, p.sessionId, freshTailItems, freshRefreshed, {
        staleBeforeMs,
        excludeMessageIds,
      });
    } else {
      p.control.committedReqSeq = reqSeq;
      if (effectiveFullRefresh) p.control.committedFullReqSeq = reqSeq;
      let freshTail: RemoteMessage[] = safeItems;
      let freshRefreshed: RemoteMessage[] | undefined = result.refreshed;
      await p.enqueueWindowUpdate((cur) => {
        if (!p.isAlive() || cur.sessionId !== p.sessionId) return null;
        p.beforeWindowMerge?.();
        const guarded = guardTailAgainstFresherItems(
          cur.items,
          safeItems,
          result.refreshed,
          p.control.itemUpdatedSeq,
          reqSeq,
        );
        freshTail = guarded.freshTail;
        freshRefreshed = guarded.freshRefreshed;
        recordFreshItems(p.control, reqSeq, freshTail, freshRefreshed);
        return mergeTailWithRefreshed(cur, result.total ?? 0, guarded.mergedTail, freshRefreshed);
      });
      if (!p.isAlive()) {
        releaseDrain();
        releaseReq();
        releaseHead(false);
        releaseFullSync(false);
        return false;
      }
      const excludeMessageIds = staleBeforeMs
        ? computeProtectedPrefixIds({
            window: p.getWindow(),
            items: safeItems,
            refreshed: result.refreshed,
            remainingRefreshIds: result.remainingRefreshIds,
            requestedRefreshIds: refreshReq.refreshIds,
          })
        : undefined;
      applyStoreTaskProgressReconcile(p.setState, p.sessionId, freshTail, freshRefreshed, {
        staleBeforeMs,
        excludeMessageIds,
      });
      primaryOk = p.onPrimaryResult(result, safeItems, effectiveFullRefresh) ?? true;
    }

    releaseReq();
    releaseHead(primaryOk);
    if (!p.isAlive()) {
      releaseDrain();
      releaseFullSync(false);
      return false;
    }

    let curBatchSeq = 0;
    let drainErrored = false;
    const drainedAll = await drainTailRefreshBatches({
      enabled: willDrain,
      remainingRefreshIds: result.remainingRefreshIds,
      fetchBatch: (ids) => {
        curBatchSeq = ++p.control.nextReqSeq;
        return rpcLoadTailWindow(p.client, p.sessionId, 1, {
          adaptive: false,
          skipLearn: true,
          refreshIds: ids,
        }).catch((err) => {
          drainErrored = true;
          throw err;
        });
      },
      onBatch: async (batch, handledIds) => {
        let freshBatch: RemoteMessage[] = [];
        let freshHandledIds: string[] = [];
        await p.enqueueWindowUpdate((cur) => {
          if (!p.isAlive() || drainSeq !== p.control.drainSeq || cur.sessionId !== p.sessionId) {
            return null;
          }
          freshBatch = batch.filter((m) => (p.control.itemUpdatedSeq.get(m.id) ?? 0) <= curBatchSeq);
          freshHandledIds = handledIds.filter(
            (id) => (p.control.itemUpdatedSeq.get(id) ?? 0) <= curBatchSeq,
          );
          recordFreshItems(p.control, curBatchSeq, [], freshBatch);
          return freshBatch.length > 0 ? patchWindowMessages(cur, freshBatch) : null;
        });
        if (!p.isAlive() || drainSeq !== p.control.drainSeq) return;
        const batchOpts =
          staleBeforeMs && freshHandledIds.length > 0
            ? { staleBeforeMs, onlyMessageIds: new Set(freshHandledIds) }
            : undefined;
        applyStoreTaskProgressReconcile(p.setState, p.sessionId, [], freshBatch, batchOpts);
      },
      shouldAbort: () => !p.isAlive() || drainSeq !== p.control.drainSeq || isDocumentHidden(),
    });
    const fullyCovered = !result.remainingRefreshIds?.length || (willDrain && drainedAll);
    if (effectiveFullRefresh && fullyCovered && pendingDirtyCutoff !== undefined) {
      consumeClientSessionDirtyCutoff(p.client, p.sessionId, pendingDirtyCutoff);
    }
    const drainFailed =
      drainErrored &&
      p.isAlive() &&
      !isDocumentHidden() &&
      drainSeq === p.control.drainSeq;
    const okResult = primaryOk && !drainFailed;
    releaseFullSync(okResult);
    return okResult;
  } catch {
    releaseDrain();
    releaseReq();
    releaseHead(false);
    releaseFullSync(false);
    return false;
  } finally {
    releaseDrain();
    releaseReq();
    releaseHead(false);
    releaseFullSync(false);
    releaseCover();
  }
}
