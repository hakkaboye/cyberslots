import {
  mergeSessionListTitles,
  upsertSessionSummary,
  type PendingSessionTitle,
  type SessionTitleVersion,
} from '@shared/sessionTitle';
import {
  forgetStreamExpansionForSession,
  getStreamExpansionResetGen,
} from '@shared-ui/hooks/streamExpansionStore';

import type { SessionSummary } from '../rpc/protocol';
import { isSessionBuried } from './remoteStoreHelpers';

/** 旧桌面（`session.rename` 只回 `{}`）的本地改名账（纯内存，不持久化）：
 *  服务端不提供标题版本号，随后到达的无版本 session.list / session.updated 会把
 *  乐观标题当成旧值合并回去。这笔账在被带版本的回执/同标题回声结算前，顶住
 *  无版本旧数据；2 分钟过期放行（见 @shared/sessionTitle）。 */
export const pendingSessionTitles = new Map<string, PendingSessionTitle>();

/** 仅供单测：清空 pending 改名账（模块级状态会跨用例保留）。 */
export function __resetPendingSessionTitlesForTest(): void {
  pendingSessionTitles.clear();
  resetSessionListReconcileState();
}

/** 已通过成对权威全量对账（`resolveRefreshAllPatch` 中 `session.list` + `session.listArchived` 同轮均成功）
 *  观测到的受管会话集合：
 *  - 天然不包含赛马角色会话与 Sidechat，绝不误清；
 *  - 单列表刷新（归档页单独拉 `listArchived` / 独立 `refreshSessions`）、`!aR.ok` 失败回退、
 *    过期 `superseded` 回包与 5s 归档墓碑窗口期均不触发清理，彻底杜绝归档/还原/抖动误清。 */
let observedManagedSessionIds = new Set<string>();
let observedResetGen = -1;
let pairedArchivedSeq = 0;
let pendingPairedArchived: { seq: number; epoch: number; ids: Set<string> } | null = null;

function syncObservedResetGen(): void {
  const gen = getStreamExpansionResetGen();
  if (observedResetGen !== gen) {
    observedResetGen = gen;
    observedManagedSessionIds.clear();
    pendingPairedArchived = null;
  }
}

/** 切宿主/解绑/吊销时清空列表对账快照。 */
export function resetSessionListReconcileState(): void {
  observedManagedSessionIds.clear();
  pendingPairedArchived = null;
  observedResetGen = getStreamExpansionResetGen();
}

function reconcileObservedSessionsWithUnion(visibleIds: Iterable<string>, archivedIds: Iterable<string>): void {
  const liveUnion = new Set<string>(archivedIds);
  for (const id of visibleIds) liveUnion.add(id);
  const nextObserved = new Set<string>(liveUnion);
  for (const id of observedManagedSessionIds) {
    if (liveUnion.has(id)) continue;
    // 单次采样 5s 墓碑态，消除两次轮询跨过到期边界的窗口撕裂。
    if (isSessionBuried(id)) {
      nextObserved.add(id);
    } else {
      forgetStreamExpansionForSession(id);
    }
  }
  observedManagedSessionIds = nextObserved;
}

/** 仅供单测：读取 pending 改名账当前标题。 */
export function __peekPendingSessionTitleForTest(sessionId: string): string | undefined {
  return pendingSessionTitles.get(sessionId)?.title;
}

/** 归档列表请求代次（与 remoteStore 的 sessionListEpoch 同构但独立计数）：
 *  refreshAll 与 refreshArchivedSessions 共用，旧回包不覆盖新回包。 */
let archivedListEpoch = 0;

export function nextArchivedListEpoch(): number {
  return ++archivedListEpoch;
}

export function isCurrentArchivedListEpoch(epoch: number): boolean {
  return epoch === archivedListEpoch;
}

export function mergeVisibleSessions<T extends SessionTitleVersion & { id: string }>(
  current: readonly T[],
  incoming: readonly T[],
): T[] {
  const merged = mergeSessionListTitles(current, incoming, pendingSessionTitles);
  syncObservedResetGen();
  const paired = pendingPairedArchived;
  pendingPairedArchived = null;
  if (paired && isCurrentArchivedListEpoch(paired.epoch)) {
    reconcileObservedSessionsWithUnion(
      merged.map((s) => s.id),
      paired.ids,
    );
  }
  return merged;
}

export function mergeArchivedSessions<T extends SessionTitleVersion & { id: string }>(
  current: readonly T[],
  incoming: readonly T[],
): T[] {
  return mergeSessionListTitles(current, incoming, pendingSessionTitles);
}

export function upsertSession<T extends SessionTitleVersion & { id: string }>(
  current: readonly T[],
  incoming: T | undefined,
): T[] {
  return upsertSessionSummary(current, incoming, pendingSessionTitles);
}

export interface RenameSessionDeps {
  sessions: () => SessionSummary[];
  setSessions: (updater: (sessions: SessionSummary[]) => SessionSummary[]) => void;
  call: <T>(method: string, params: unknown) => Promise<T>;
  isBuried: (sessionId: string) => boolean;
  refresh: () => Promise<void>;
}

/** 重命名：乐观更新 + 版本化回执合并。返回 false = RPC 失败（调用方据此决定关层/提示）。
 *  旧桌面只回 `{}` 时记 pending 标题，随后到达的无版本旧列表不得把乐观标题盖回去。 */
export async function renameSessionAction(
  deps: RenameSessionDeps,
  sessionId: string,
  title: string,
): Promise<boolean> {
  const before = deps.sessions().find((s) => s.id === sessionId);
  if (before) deps.setSessions((sessions) => sessions.map((s) => (s.id === sessionId ? { ...s, title } : s)));
  // 先记账再发 RPC：旧桌面在位时，回包前到达的旧列表就可能把乐观标题冲掉。
  pendingSessionTitles.set(sessionId, { title, at: Date.now() });
  try {
    const receipt = await deps.call<SessionSummary | undefined>('session.rename', { sessionId, title });
    const echoed = !!receipt && typeof receipt.id === 'string' && receipt.id === sessionId;
    if (echoed) {
      // 版本化回执 = 服务端已确认这次改名；只结算本次改名的账，期间的新改名保留。
      if (typeof receipt.titleUpdatedAt === 'number' && pendingSessionTitles.get(sessionId)?.title === title) {
        pendingSessionTitles.delete(sessionId);
      }
      // 迟到回执不复活已归档/已删除会话：墓碑在拦，或列表已无该会话时只丢弃回执本体。
      if (!deps.isBuried(sessionId) && deps.sessions().some((s) => s.id === sessionId)) {
        deps.setSessions((sessions) => upsertSessionSummary(sessions, receipt, pendingSessionTitles));
      }
    }
    return true;
  } catch {
    // 失败回滚：仅当本地仍是本次乐观值才还原；pending 同理只结算本次的。
    if (pendingSessionTitles.get(sessionId)?.title === title) pendingSessionTitles.delete(sessionId);
    const cur = deps.sessions().find((s) => s.id === sessionId);
    if (before && cur && cur.title === title && cur.titleUpdatedAt === before.titleUpdatedAt) {
      deps.setSessions((sessions) =>
        sessions.map((s) => (s.id === sessionId ? { ...s, title: before.title, titleUpdatedAt: before.titleUpdatedAt } : s)),
      );
    }
    void deps.refresh();
    return false;
  }
}


/** 归档切片：只有仍是最新归档代次的回包才落地（旧回包整份让位）。 */
export function archivedPatchFor(
  epoch: number,
  current: SessionSummary[],
  incoming: SessionSummary[],
): { archivedSessions?: SessionSummary[]; archivedLoaded?: true } {
  syncObservedResetGen();
  pendingPairedArchived = null;
  if (!isCurrentArchivedListEpoch(epoch)) return {};
  const merged = mergeArchivedSessions(current, incoming);
  // 仅当入参为新拉取的权威归档快照（`incoming !== current`；`!aR.ok` 失败回退时二者同引用）时，
  // 暂存本轮归档集合供同轮 `resolveRefreshAllPatch` 内的 `mergeVisibleSessions` 成对对账；
  // 若本轮被 superseded / `!sR.ok` / `!sessionsApplied` 短路，微任务自动清空暂存。
  if (incoming !== current) {
    const seq = ++pairedArchivedSeq;
    pendingPairedArchived = { seq, epoch, ids: new Set(merged.map((s) => s.id)) };
    queueMicrotask(() => {
      if (pendingPairedArchived?.seq === seq) pendingPairedArchived = null;
    });
  }
  return { archivedSessions: merged, archivedLoaded: true };
}

export interface RefreshArchivedDeps {
  call: <T>(method: string) => Promise<T>;
  current: () => SessionSummary[];
  set: (patch: { archivedSessions: SessionSummary[]; archivedLoaded: true }) => void;
}

/** 归档列表刷新：乱序让位 + 形状守卫 + 版本/pending 合并。 */
export async function refreshArchivedSessionsAction(deps: RefreshArchivedDeps): Promise<void> {
  const epoch = nextArchivedListEpoch();
  try {
    const archivedSessions = await deps.call<SessionSummary[]>('session.listArchived');
    if (!isCurrentArchivedListEpoch(epoch)) return;
    if (!Array.isArray(archivedSessions)) {
      const prev = deps.current();
      deps.set({ archivedSessions: Array.isArray(prev) ? prev : [], archivedLoaded: true });
      return;
    }
    deps.set({ archivedSessions: mergeArchivedSessions(deps.current(), archivedSessions), archivedLoaded: true });
  } catch {
    if (!isCurrentArchivedListEpoch(epoch)) return;
    const prev = deps.current();
    deps.set({ archivedSessions: Array.isArray(prev) ? prev : [], archivedLoaded: true });
  }
}
