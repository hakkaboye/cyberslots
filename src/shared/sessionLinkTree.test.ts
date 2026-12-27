import { describe, expect, it } from 'vitest';

import type { SessionLinkCandidate } from './sessionLink';
import {
  partitionAndPromoteSessionLinkGroups,
  prepareSessionLinkTreeMetas,
  promoteCurrentWorkspaceGroups,
  resolveCandidateFallbackFields,
  SESSION_LINK_SAME_FAMILY_GROUP_KEY,
  type SessionLinkTreeMeta,
} from './sessionLinkTree';
import { groupSessionsByPosition } from './sessionTree';

interface TestMeta extends SessionLinkTreeMeta {
  title: string;
  workspaceId?: string;
}

describe('sessionLinkTree', () => {
  it('orders sameWorkspace candidates first, bubbles family timestamps, and promotes host workspace group to front', () => {
    const storeSessions: TestMeta[] = [
      { id: 'host', chatMode: 'work', cwd: '/repo/a', workspaceId: 'ws-a', updatedAt: 1000, title: 'Host' },
      { id: 'ws-a-parent', chatMode: 'work', cwd: '/repo/a', workspaceId: 'ws-a', updatedAt: 200, title: 'A Parent' },
      { id: 'ws-a-child', parentId: 'ws-a-parent', chatMode: 'work', cwd: '/repo/a', workspaceId: 'ws-a', updatedAt: 900, title: 'A Child' },
      { id: 'ws-a-other', chatMode: 'work', cwd: '/repo/a', workspaceId: 'ws-a', updatedAt: 500, title: 'A Other' },
      { id: 'ws-b-hot', chatMode: 'work', cwd: '/repo/b', workspaceId: 'ws-b', updatedAt: 9999, title: 'B Hot' },
    ];

    const candidates: SessionLinkCandidate[] = [
      {
        sessionId: 'ws-b-hot',
        title: 'B Hot',
        engine: 'codex',
        kind: 'workspace',
        workspaceKey: 'ws:ws-b',
        turnCount: 8,
        updatedAt: 9999,
        sameWorkspace: false,
      },
      {
        sessionId: 'ws-a-other',
        title: 'A Other',
        engine: 'claude',
        kind: 'workspace',
        workspaceKey: 'ws:ws-a',
        turnCount: 2,
        updatedAt: 500,
        sameWorkspace: true,
      },
      {
        sessionId: 'ws-a-parent',
        title: 'A Parent',
        engine: 'claude',
        kind: 'workspace',
        workspaceKey: 'ws:ws-a',
        turnCount: 3,
        updatedAt: 200,
        sameWorkspace: true,
      },
      {
        sessionId: 'ws-a-child',
        title: 'A Child',
        engine: 'codex',
        kind: 'workspace',
        workspaceKey: 'ws:ws-a',
        turnCount: 1,
        updatedAt: 900,
        sameWorkspace: true,
      },
    ];

    const prepared = prepareSessionLinkTreeMetas<TestMeta>({
      candidates,
      storeSessions,
      toFallbackMeta: (c) => ({
        id: c.sessionId,
        title: c.title,
        updatedAt: c.updatedAt,
        ...resolveCandidateFallbackFields(c),
      }),
    });

    // sameWorkspace 全部在跨工作区之前；同组内 ws-a-parent 因 ws-a-child(900) 冒泡排在 ws-a-other(500) 前
    expect(prepared.sortedSessions.map((s) => s.id)).toEqual([
      'ws-a-child',
      'ws-a-parent',
      'ws-a-other',
      'ws-b-hot',
    ]);

    const rawGroups = groupSessionsByPosition(
      prepared.sortedSessions,
      [
        { id: 'ws-a', name: 'Workspace A', folders: ['/repo/a'] },
        { id: 'ws-b', name: 'Workspace B', folders: ['/repo/b'] },
      ],
      { chatLabel: 'Chats' },
    );

    const reversedForPromotionTest = [rawGroups[1]!, rawGroups[0]!];
    const promoted = promoteCurrentWorkspaceGroups(
      reversedForPromotionTest,
      prepared.candidateById,
      {
        hostGroupKey: 'ws:ws-a',
        sameWorkspaceLabel: '当前工作区',
        otherWorkspaceLabel: '其他工作区',
      },
    );

    expect(promoted.map((g) => g.label)).toEqual(['Workspace A', 'Workspace B']);
    expect(promoted[0]?.isCurrentWorkspace).toBe(true);
    expect(promoted[1]?.isCurrentWorkspace).toBe(false);
  });

  it('replaces opaque hash fallback group labels with localized workspace labels', () => {
    const candidate: SessionLinkCandidate = {
      sessionId: 'cross-1',
      title: 'Cross Session',
      engine: 'claude',
      kind: 'project',
      workspaceKey: 'h:12ab34cd',
      turnCount: 1,
      updatedAt: 500,
      sameWorkspace: false,
    };
    const prepared = prepareSessionLinkTreeMetas<TestMeta>({
      candidates: [candidate],
      storeSessions: [],
      toFallbackMeta: (c) => ({
        id: c.sessionId,
        title: c.title,
        updatedAt: c.updatedAt,
        ...resolveCandidateFallbackFields(c),
      }),
    });
    const rawGroups = groupSessionsByPosition(prepared.sortedSessions, [], { chatLabel: 'Chats' });
    const promoted = promoteCurrentWorkspaceGroups(rawGroups, prepared.candidateById, {
      sameWorkspaceLabel: '当前工作区',
      otherWorkspaceLabel: '其他工作区',
    });
    expect(promoted[0]?.label).toBe('其他工作区');
  });

  it('pins same-family candidates into a single top group (via local lineage or backend sameFamily flag) including cross-workspace forks', () => {
    const storeSessions: TestMeta[] = [
      { id: 'host', parentId: 'root', chatMode: 'work', cwd: '/repo/a', workspaceId: 'ws-a', updatedAt: 500, title: 'Host' },
      { id: 'root', chatMode: 'work', cwd: '/repo/a', workspaceId: 'ws-a', updatedAt: 100, title: 'Root Edit' },
      { id: 'sib-cross', parentId: 'root', chatMode: 'work', cwd: '/repo/b', workspaceId: 'ws-b', updatedAt: 150, title: 'Fork Test Cross' },
      { id: 'hot-a', chatMode: 'work', cwd: '/repo/a', workspaceId: 'ws-a', updatedAt: 9999, title: 'Hot Unrelated A' },
      { id: 'hot-b', chatMode: 'work', cwd: '/repo/b', workspaceId: 'ws-b', updatedAt: 9998, title: 'Hot Unrelated B' },
    ];
    const candidates: SessionLinkCandidate[] = [
      { sessionId: 'hot-a', title: 'Hot Unrelated A', engine: 'claude', kind: 'workspace', workspaceKey: 'ws:ws-a', turnCount: 4, updatedAt: 9999, sameWorkspace: true },
      { sessionId: 'hot-b', title: 'Hot Unrelated B', engine: 'codex', kind: 'workspace', workspaceKey: 'ws:ws-b', turnCount: 4, updatedAt: 9998, sameWorkspace: false },
      { sessionId: 'root', title: 'Root Edit', engine: 'claude', kind: 'workspace', workspaceKey: 'ws:ws-a', turnCount: 3, updatedAt: 100, sameWorkspace: true },
      { sessionId: 'sib-cross', title: 'Fork Test Cross', engine: 'codex', kind: 'workspace', workspaceKey: 'ws:ws-b', turnCount: 2, updatedAt: 150, sameWorkspace: false },
      { sessionId: 'backend-fam', title: 'Backend Tagged Family', engine: 'kimi', kind: 'workspace', workspaceKey: 'ws:ws-b', turnCount: 1, updatedAt: 50, sameWorkspace: false, sameFamily: true },
    ];

    const prepared = prepareSessionLinkTreeMetas<TestMeta>({
      hostSessionId: 'host',
      candidates,
      storeSessions,
      toFallbackMeta: (c) => ({
        id: c.sessionId,
        title: c.title,
        updatedAt: c.updatedAt,
        ...resolveCandidateFallbackFields(c),
      }),
    });

    expect([...prepared.sameFamilyIds].sort()).toEqual(['backend-fam', 'root', 'sib-cross']);
    expect(prepared.sortedSessions.map((s) => s.id)).toEqual([
      'root',
      'sib-cross',
      'backend-fam',
      'hot-a',
      'hot-b',
    ]);

    const grouped = partitionAndPromoteSessionLinkGroups({
      sortedSessions: prepared.sortedSessions,
      sameFamilyIds: prepared.sameFamilyIds,
      candidateById: prepared.candidateById,
      buildPositionGroups: (rest) =>
        groupSessionsByPosition(
          rest,
          [
            { id: 'ws-a', name: 'Workspace A', folders: ['/repo/a'] },
            { id: 'ws-b', name: 'Workspace B', folders: ['/repo/b'] },
          ],
          { chatLabel: 'Chats' },
        ),
      buildSameFamilyGroup: (sessions, label, key) => ({ key, kind: 'project', label, sessions }),
      options: {
        hostGroupKey: 'ws:ws-a',
        sameFamilyLabel: '同族对话',
        sameWorkspaceLabel: '当前工作区',
        otherWorkspaceLabel: '其他工作区',
      },
    });

    expect(grouped.map((g) => g.key)).toEqual([SESSION_LINK_SAME_FAMILY_GROUP_KEY, 'ws:ws-a', 'ws:ws-b']);
    expect(grouped[0]?.label).toBe('同族对话');
    expect(grouped[0]?.isSameFamily).toBe(true);
    expect(grouped[0]?.isCurrentWorkspace).toBe(false);
    expect(grouped[0]?.sessions.map((s) => s.id)).toEqual(['root', 'sib-cross', 'backend-fam']);
    expect(grouped[1]?.isSameFamily).toBe(false);
    expect(grouped[1]?.isCurrentWorkspace).toBe(true);
    expect(grouped[1]?.sessions.map((s) => s.id)).toEqual(['hot-a']);

    // 防御：即使异常候选携带宿主自身且 sameFamily=true，也不得计入 sameFamilyIds
    const withSelf = prepareSessionLinkTreeMetas<TestMeta>({
      hostSessionId: 'host',
      candidates: [
        { sessionId: 'host', title: 'Host', engine: 'claude', kind: 'workspace', workspaceKey: 'ws:ws-a', turnCount: 1, updatedAt: 500, sameWorkspace: true, sameFamily: true },
        { sessionId: 'hot-a', title: 'Hot Unrelated A', engine: 'claude', kind: 'workspace', workspaceKey: 'ws:ws-a', turnCount: 4, updatedAt: 9999, sameWorkspace: true },
      ],
      storeSessions,
      toFallbackMeta: (c) => ({ id: c.sessionId, title: c.title, updatedAt: c.updatedAt, ...resolveCandidateFallbackFields(c) }),
    });
    expect(withSelf.sameFamilyIds.size).toBe(0);

    // 无同族候选时不产生 __same_family__ 分组
    const noFamilyGroups = partitionAndPromoteSessionLinkGroups({
      sortedSessions: withSelf.sortedSessions.filter((s) => s.id !== 'host'),
      sameFamilyIds: withSelf.sameFamilyIds,
      candidateById: withSelf.candidateById,
      buildPositionGroups: (rest) =>
        groupSessionsByPosition(rest, [{ id: 'ws-a', name: 'Workspace A', folders: ['/repo/a'] }], { chatLabel: 'Chats' }),
      buildSameFamilyGroup: (sessions, label, key) => ({ key, kind: 'project', label, sessions }),
      options: { hostGroupKey: 'ws:ws-a', sameFamilyLabel: '同族对话' },
    });
    expect(noFamilyGroups.map((g) => g.key)).toEqual(['ws:ws-a']);
    expect(noFamilyGroups[0]?.isSameFamily).toBe(false);
  });
});
