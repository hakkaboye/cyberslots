/**
 * sessionLinkTree — `@@` 与关联对话选择器共用的位置分组、同族置顶、层级排序与「本工作区优先」纯函数（SSOT）。
 *
 * 职责：
 * - 将 `SessionLinkCandidate[]` 结合本地全量会话快照装配为位置分组 + `arrangeSessionTree` 所需输入；
 * - 统一排序优先级：同族对话（`sameFamily` / `parentId` 血统连通分量）最前 → 本工作区（`sameWorkspace`）→ 家族最近活动时间（`computeFamilyTimestamps`）→ `updatedAt`；
 * - 将同族候选单独聚合为置顶家族组，并置顶匹配宿主所在位置分组或含 `sameWorkspace` 成员的位置组；
 * - 避免在 cross-workspace 缺失 `cwd` 的回退场景下把内部哈希键（如 `h:...` / `ws:...`）直接暴露为分组标题。
 */

import { computeFamilyTimestamps, computeSameFamilyIds } from './sessionFamily';
import type { SessionLinkCandidate } from './sessionLink';
import { mergeSessionUniverse, type PositionSessionInput } from './sessionTree';

export const SESSION_LINK_SAME_FAMILY_GROUP_KEY = '__same_family__';

export interface SessionLinkTreeMeta extends PositionSessionInput {
  id: string;
  parentId?: string;
  updatedAt: number;
}

export interface PreparedSessionLinkTreeInput<T extends SessionLinkTreeMeta> {
  sortedSessions: T[];
  universe: T[];
  candidateById: Map<string, SessionLinkCandidate>;
  sameFamilyIds: Set<string>;
}

/**
 * 合并实时 store 会话与后端候选列表，并按「同族对话优先 → 本工作区优先 → 家族最近活动 → updatedAt」排序。
 */
export function prepareSessionLinkTreeMetas<T extends SessionLinkTreeMeta>({
  hostSessionId,
  candidates,
  storeSessions,
  toFallbackMeta,
}: {
  hostSessionId?: string;
  candidates: readonly SessionLinkCandidate[];
  storeSessions: readonly T[];
  toFallbackMeta: (candidate: SessionLinkCandidate) => T;
}): PreparedSessionLinkTreeInput<T> {
  const candidateById = new Map<string, SessionLinkCandidate>();
  const storeById = new Map(storeSessions.map((s) => [s.id, s] as const));
  const orderIndex = new Map<string, number>();
  const resolved: T[] = [];

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    if (candidateById.has(candidate.sessionId)) continue;
    candidateById.set(candidate.sessionId, candidate);
    orderIndex.set(candidate.sessionId, i);
    const candidateUpdatedAt = candidate.updatedAt || 0;
    const existing = storeById.get(candidate.sessionId);
    if (existing) {
      resolved.push(
        candidateUpdatedAt > (existing.updatedAt || 0)
          ? { ...existing, updatedAt: candidateUpdatedAt }
          : existing,
      );
    } else {
      resolved.push(toFallbackMeta(candidate));
    }
  }

  const universe = mergeSessionUniverse(resolved, storeSessions);
  const familyTimes = computeFamilyTimestamps(universe);
  const localFamilyIds = computeSameFamilyIds(universe, hostSessionId);
  const sameFamilyIds = new Set<string>();
  for (const s of resolved) {
    if (
      s.id !== hostSessionId &&
      (candidateById.get(s.id)?.sameFamily === true || localFamilyIds.has(s.id))
    ) {
      sameFamilyIds.add(s.id);
    }
  }
  const sameFamilyRank = (id: string): number => (sameFamilyIds.has(id) ? 0 : 1);
  const sameWsRank = (id: string): number => (candidateById.get(id)?.sameWorkspace ? 0 : 1);

  const sortedSessions = resolved.slice().sort((a, b) => {
    const famDiff = sameFamilyRank(a.id) - sameFamilyRank(b.id);
    if (famDiff !== 0) return famDiff;
    const wsDiff = sameWsRank(a.id) - sameWsRank(b.id);
    if (wsDiff !== 0) return wsDiff;
    const ftDiff = (familyTimes.get(b.id) ?? b.updatedAt) - (familyTimes.get(a.id) ?? a.updatedAt);
    if (ftDiff !== 0) return ftDiff;
    const uDiff = b.updatedAt - a.updatedAt;
    if (uDiff !== 0) return uDiff;
    return (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0);
  });

  return { sortedSessions, universe, candidateById, sameFamilyIds };
}

/**
 * 为候选生成位置分组回退所需的 `chatMode` / `cwd` / `workspaceId`（当 store 尚未收录该会话时生效）。
 */
export function resolveCandidateFallbackFields(
  candidate: SessionLinkCandidate,
  validWorkspaceIds?: ReadonlySet<string>,
): { chatMode: 'chat' | 'work'; cwd: string; workspaceId?: string } {
  const wsKey = typeof candidate.workspaceKey === 'string' ? candidate.workspaceKey : '';
  const wsId = wsKey.startsWith('ws:') ? wsKey.slice(3) : undefined;
  const matchedWs = Boolean(wsId && validWorkspaceIds?.has(wsId));
  const isChat = candidate.kind === 'chat';
  return {
    chatMode: isChat ? 'chat' : 'work',
    cwd: isChat
      ? (candidate.cwd ?? '')
      : (candidate.cwd || (wsKey && wsKey !== 'chat' ? wsKey : '')),
    ...(matchedWs && wsId ? { workspaceId: wsId } : {}),
  };
}

/**
 * 将宿主当前工作区 / 含 `sameWorkspace` 候选的位置组稳定提至最前，并规范化内部哈希分组标签。
 */
export function promoteCurrentWorkspaceGroups<
  T extends { id: string },
  G extends { key: string; label: string; sessions: readonly T[] },
>(
  groups: readonly G[],
  candidateById: ReadonlyMap<string, SessionLinkCandidate>,
  options?: {
    hostGroupKey?: string;
    sameWorkspaceLabel?: string;
    otherWorkspaceLabel?: string;
  },
): Array<G & { isCurrentWorkspace: boolean }> {
  const hostGroupKey = options?.hostGroupKey;
  const tagged = groups.map((g, idx) => {
    const isCurrentWorkspace = Boolean(
      (hostGroupKey !== undefined && g.key === hostGroupKey) ||
        g.sessions.some((s) => candidateById.get(s.id)?.sameWorkspace === true),
    );
    const opaqueLabel = /^(?:ws:|h:)/i.test(g.label);
    const label =
      opaqueLabel && (options?.sameWorkspaceLabel || options?.otherWorkspaceLabel)
        ? (isCurrentWorkspace ? options.sameWorkspaceLabel : options.otherWorkspaceLabel) ?? g.label
        : g.label;
    return {
      group: label === g.label ? g : { ...g, label },
      idx,
      isCurrentWorkspace,
    };
  });

  tagged.sort((a, b) => {
    if (a.isCurrentWorkspace !== b.isCurrentWorkspace) {
      return a.isCurrentWorkspace ? -1 : 1;
    }
    return a.idx - b.idx;
  });

  return tagged.map(({ group, isCurrentWorkspace }) => ({
    ...group,
    isCurrentWorkspace,
  }));
}

/**
 * 将同族会话抽离为单一置顶家族分组（跨工作区 fork 亦保持同树），其余会话按位置分组并置顶当前工作区。
 */
export function partitionAndPromoteSessionLinkGroups<
  T extends { id: string },
  G extends { key: string; label: string; sessions: readonly T[] },
>({
  sortedSessions,
  sameFamilyIds,
  candidateById,
  buildPositionGroups,
  buildSameFamilyGroup,
  options,
}: {
  sortedSessions: readonly T[];
  sameFamilyIds: ReadonlySet<string>;
  candidateById: ReadonlyMap<string, SessionLinkCandidate>;
  buildPositionGroups: (sessions: T[]) => G[];
  buildSameFamilyGroup: (sessions: T[], label: string, key: string) => G;
  options: {
    hostGroupKey?: string;
    sameFamilyLabel: string;
    sameWorkspaceLabel?: string;
    otherWorkspaceLabel?: string;
  };
}): Array<G & { isCurrentWorkspace: boolean; isSameFamily: boolean }> {
  const familySessions: T[] = [];
  const otherSessions: T[] = [];
  for (const s of sortedSessions) {
    if (sameFamilyIds.has(s.id)) familySessions.push(s);
    else otherSessions.push(s);
  }

  const out: Array<G & { isCurrentWorkspace: boolean; isSameFamily: boolean }> = [];
  if (familySessions.length > 0) {
    out.push({
      ...buildSameFamilyGroup(
        familySessions,
        options.sameFamilyLabel,
        SESSION_LINK_SAME_FAMILY_GROUP_KEY,
      ),
      isCurrentWorkspace: false,
      isSameFamily: true,
    });
  }
  if (otherSessions.length > 0) {
    const promoted = promoteCurrentWorkspaceGroups(
      buildPositionGroups(otherSessions),
      candidateById,
      {
        hostGroupKey: options.hostGroupKey,
        sameWorkspaceLabel: options.sameWorkspaceLabel,
        otherWorkspaceLabel: options.otherWorkspaceLabel,
      },
    );
    for (const g of promoted) {
      out.push({ ...g, isSameFamily: false });
    }
  }
  return out;
}
