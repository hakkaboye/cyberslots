import { describe, expect, it } from 'vitest';
import {
  bubbleFamilyRanks,
  classifySessionRelationToHost,
  computeFamilyTimestamps,
  computeSameFamilyIds,
  effectiveSessionRank,
  SESSION_STATUS_RANK,
  statusRank,
  type SessionFamilyNode,
} from './sessionFamily';

describe('computeFamilyTimestamps', () => {
  it('正确计算父子孙层级中的最大时间戳，父节点不被物理修改', () => {
    const p: SessionFamilyNode = { id: 'P', updatedAt: 1000 };
    const c: SessionFamilyNode = { id: 'C', parentId: 'P', updatedAt: 5000 };
    const gc: SessionFamilyNode = { id: 'GC', parentId: 'C', updatedAt: 8000 };
    const other: SessionFamilyNode = { id: 'O', updatedAt: 2000 };

    const map = computeFamilyTimestamps([p, c, gc, other]);

    // 原始节点不被改写
    expect(p.updatedAt).toBe(1000);
    expect(c.updatedAt).toBe(5000);
    expect(gc.updatedAt).toBe(8000);

    // 冒泡计算出的时间戳
    expect(map.get('P')).toBe(8000);
    expect(map.get('C')).toBe(8000);
    expect(map.get('GC')).toBe(8000);
    expect(map.get('O')).toBe(2000);
  });

  it('父节点时间较新时，保持父节点自身的时间', () => {
    const p: SessionFamilyNode = { id: 'P', updatedAt: 9000 };
    const c: SessionFamilyNode = { id: 'C', parentId: 'P', updatedAt: 5000 };

    const map = computeFamilyTimestamps([p, c]);
    expect(map.get('P')).toBe(9000);
    expect(map.get('C')).toBe(5000);
  });

  it('具备防环保护', () => {
    const a: SessionFamilyNode = { id: 'A', parentId: 'B', updatedAt: 3000 };
    const b: SessionFamilyNode = { id: 'B', parentId: 'A', updatedAt: 6000 };

    const map = computeFamilyTimestamps([a, b]);
    expect(map.get('A')).toBe(6000);
    expect(map.get('B')).toBe(6000);
  });

  it('丢失父节点时安全降级', () => {
    const c: SessionFamilyNode = { id: 'C', parentId: 'missing', updatedAt: 5000 };
    const map = computeFamilyTimestamps([c]);
    expect(map.get('C')).toBe(5000);
  });
});

describe('SESSION_STATUS_RANK', () => {
  it('状态权重梯队：running > awaiting > error；starting 不算对话进行中', () => {
    expect(SESSION_STATUS_RANK.running).toBeLessThan(SESSION_STATUS_RANK.awaiting);
    expect(SESSION_STATUS_RANK.awaiting).toBeLessThan(SESSION_STATUS_RANK.error);
    expect(SESSION_STATUS_RANK.starting).toBe(SESSION_STATUS_RANK.idle);
    expect(SESSION_STATUS_RANK.starting).toBe(SESSION_STATUS_RANK.closed);
  });
});

describe('statusRank & effectiveSessionRank', () => {
  it('dispatching 强制归入 running；后台任务/赛马仅在自身空闲时接管，不越权覆盖 awaiting/error', () => {
    expect(statusRank('starting', false)).toBe(SESSION_STATUS_RANK.idle);
    expect(statusRank('starting', true)).toBe(SESSION_STATUS_RANK.running);
    expect(effectiveSessionRank('idle', { bgRunning: true })).toBe(SESSION_STATUS_RANK.running);
    expect(effectiveSessionRank('starting', { raceHint: 'awaiting' })).toBe(SESSION_STATUS_RANK.awaiting);
    expect(effectiveSessionRank('awaiting', { bgRunning: true, raceHint: 'running' })).toBe(SESSION_STATUS_RANK.awaiting);
    expect(effectiveSessionRank('error', { bgRunning: true, raceHint: 'running' })).toBe(SESSION_STATUS_RANK.error);
  });
});

describe('bubbleFamilyRanks', () => {
  it('仅向上冒泡子树最优梯队，防环且断链安全，空闲子孙不被在跑祖先拉起', () => {
    const nodes = [
      { id: 'R', rank: SESSION_STATUS_RANK.idle },
      { id: 'M', parentId: 'R', rank: SESSION_STATUS_RANK.idle },
      { id: 'L', parentId: 'M', rank: SESSION_STATUS_RANK.running },
      { id: 'R2', rank: SESSION_STATUS_RANK.running },
      { id: 'W2', parentId: 'R2', rank: SESSION_STATUS_RANK.idle },
      { id: 'CY1', parentId: 'CY2', rank: SESSION_STATUS_RANK.idle },
      { id: 'CY2', parentId: 'CY1', rank: SESSION_STATUS_RANK.awaiting },
      { id: 'ORPHAN', parentId: 'missing', rank: SESSION_STATUS_RANK.error },
    ];
    const ranks = bubbleFamilyRanks(nodes, (n) => n.rank);
    expect(ranks.get('R')).toBe(SESSION_STATUS_RANK.running);
    expect(ranks.get('M')).toBe(SESSION_STATUS_RANK.running);
    expect(ranks.get('L')).toBe(SESSION_STATUS_RANK.running);
    expect(ranks.get('W2')).toBe(SESSION_STATUS_RANK.idle);
    expect(ranks.get('CY1')).toBe(SESSION_STATUS_RANK.awaiting);
    expect(ranks.get('CY2')).toBe(SESSION_STATUS_RANK.awaiting);
    expect(ranks.get('ORPHAN')).toBe(SESSION_STATUS_RANK.error);
  });
});

describe('computeSameFamilyIds', () => {
  it('覆盖祖先/后代/兄弟，穿透已归档中间节点与已删除共同父节点，并防环', () => {
    const nodes = [
      { id: 'root', parentId: undefined },
      { id: 'mid-arch', parentId: 'root' },
      { id: 'host', parentId: 'mid-arch' },
      { id: 'child', parentId: 'host' },
      { id: 'sibling', parentId: 'mid-arch' },
      { id: 'uncle', parentId: 'root' },
      { id: 'other', parentId: undefined },
      { id: 'orphan-a', parentId: 'deleted-root' },
      { id: 'orphan-b', parentId: 'deleted-root' },
      { id: 'cyc-a', parentId: 'cyc-b' },
      { id: 'cyc-b', parentId: 'cyc-a' },
      { id: 'self-cyc', parentId: 'self-cyc' },
    ];
    expect([...computeSameFamilyIds(nodes, 'host')].sort()).toEqual([
      'child',
      'host',
      'mid-arch',
      'root',
      'sibling',
      'uncle',
    ]);
    // 共同父节点已删除时仍能聚合同源兄弟，且返回集不含悬空 id
    expect([...computeSameFamilyIds(nodes, 'orphan-a')].sort()).toEqual([
      'orphan-a',
      'orphan-b',
    ]);
    expect([...computeSameFamilyIds(nodes, 'cyc-a')].sort()).toEqual(['cyc-a', 'cyc-b']);
    expect([...computeSameFamilyIds(nodes, 'self-cyc')]).toEqual(['self-cyc']);
    expect(computeSameFamilyIds(nodes, undefined).size).toBe(0);
    expect(computeSameFamilyIds(nodes, '   ').size).toBe(0);
    expect(computeSameFamilyIds(nodes, 'nonexistent').size).toBe(0);
    expect(computeSameFamilyIds([], 'host').size).toBe(0);
  });
});

describe('classifySessionRelationToHost', () => {
  it('区分 parent / child / sibling（含共同父节点已删除）/ same-family / 无关与自身', () => {
    const nodes = [
      { id: 'grand', parentId: undefined },
      { id: 'parent', parentId: 'grand' },
      { id: 'host', parentId: 'parent' },
      { id: 'child', parentId: 'host' },
      { id: 'sibling', parentId: 'parent' },
      { id: 'uncle', parentId: 'grand' },
      { id: 'other', parentId: undefined },
      { id: 'orp-host', parentId: 'gone-parent' },
      { id: 'orp-sib', parentId: 'gone-parent' },
      { id: 'cyc-a', parentId: 'cyc-b' },
      { id: 'cyc-b', parentId: 'cyc-a' },
    ];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const rel = (hostId: string, targetId: string) =>
      classifySessionRelationToHost(
        byId.get(hostId)!,
        byId.get(targetId)!,
        computeSameFamilyIds(nodes, hostId),
      );

    expect(rel('host', 'parent')).toBe('parent');
    expect(rel('host', 'child')).toBe('child');
    expect(rel('host', 'sibling')).toBe('sibling');
    expect(rel('host', 'grand')).toBe('same-family');
    expect(rel('host', 'uncle')).toBe('same-family');
    expect(rel('host', 'other')).toBeUndefined();
    expect(rel('host', 'host')).toBeUndefined();
    expect(rel('orp-host', 'orp-sib')).toBe('sibling');
    expect(rel('cyc-a', 'cyc-b')).toBe('parent');
  });
});
