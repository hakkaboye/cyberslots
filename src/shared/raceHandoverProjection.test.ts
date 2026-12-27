import { describe, expect, it } from 'vitest';

import type { RaceResultHandoffState, RaceResultPayload, UnifiedMessage } from './domain/session';
import {
  RACE_HANDOVER_NOTE_PREFIXES,
  ensureRaceHandoverNotePrefix,
  hasRaceHandoverNotePrefix,
  markPendingRaceHandoffsConsumedForFork,
  projectHistoryForHandover,
} from './raceHandoverProjection';

function makePayload(raceId: string, overrides: Partial<RaceResultPayload> = {}): RaceResultPayload {
  return {
    raceId,
    prompt: '重构模块',
    finalPlan: '## Final Plan',
    version: 1,
    delivered: true,
    auditPassed: true,
    repairRound: 0,
    deliveryKind: 'code',
    auditStatus: 'passed',
    ...overrides,
  };
}

function makeRaceCard(
  raceId: string,
  handoff?: RaceResultHandoffState,
  text = '以下是刚完成的方案赛马结果，请阅读了解：\n内容正文',
): Extract<UnifiedMessage, { kind: 'race_result' }> {
  return {
    kind: 'race_result',
    id: `race_result:${raceId}`,
    turnId: -1,
    text,
    createdAt: 100,
    raceResult: makePayload(raceId),
    ...(handoff ? { handoff } : {}),
  };
}

describe('raceHandoverProjection · 跨引擎/压缩/跨对话统一投影契约', () => {
  it('ensureRaceHandoverNotePrefix 幂等补齐前缀并自动识别中英文', () => {
    const zh = ensureRaceHandoverNotePrefix('以下是刚完成的方案赛马结果');
    expect(zh.startsWith(RACE_HANDOVER_NOTE_PREFIXES[0])).toBe(true);
    expect(hasRaceHandoverNotePrefix(zh)).toBe(true);
    expect(ensureRaceHandoverNotePrefix(zh)).toBe(zh);

    const en = ensureRaceHandoverNotePrefix('The following is the result of a just-completed plan race.');
    expect(en.startsWith(RACE_HANDOVER_NOTE_PREFIXES[1])).toBe(true);
    expect(ensureRaceHandoverNotePrefix(en)).toBe(en);
  });

  it('历史兼容 kind=user + raceResult 原样透传，绝不误判为 pending', () => {
    const legacy: UnifiedMessage = {
      kind: 'user',
      id: 'legacy-u1',
      turnId: 1,
      text: 'legacy report body',
      createdAt: 10,
      raceResult: makePayload('r-legacy'),
    };
    const projected = projectHistoryForHandover([legacy]);
    expect(projected).toEqual([legacy]);
  });

  it('consumedInline=true 的赛马结果卡恒跳过（Exit ① 防双份注入）', () => {
    const card = makeRaceCard('r-inline', {
      handoffId: 'handoff:r-inline',
      status: 'consumed',
      consumedInline: true,
      consumedByMessageId: 'u-impl',
      revision: 1,
      lastConsumedRevision: 1,
    });
    const implUser: UnifiedMessage = {
      kind: 'user',
      id: 'u-impl',
      turnId: 2,
      text: '请实施已定稿方案',
      createdAt: 200,
    };
    expect(projectHistoryForHandover([card, implUser])).toEqual([implUser]);
    expect(projectHistoryForHandover([card, implUser], { includePending: true })).toEqual([implUser]);
  });

  it('pending 卡默认跳过（留待 Tier 2 顺风车），includePending=true 时保留并剥离 handoff 且幂等', () => {
    const pendingCard = makeRaceCard('r-pend', {
      handoffId: 'handoff:r-pend',
      status: 'pending',
      revision: 1,
      lastConsumedRevision: 0,
    });
    const userMsg: UnifiedMessage = { kind: 'user', id: 'u1', turnId: 1, text: '你好', createdAt: 50 };

    expect(projectHistoryForHandover([userMsg, pendingCard])).toEqual([userMsg]);

    const withPending = projectHistoryForHandover([userMsg, pendingCard], { includePending: true });
    expect(withPending).toHaveLength(2);
    const outCard = withPending[1]!;
    expect(outCard.kind).toBe('race_result');
    if (outCard.kind === 'race_result') {
      expect(outCard.handoff).toBeUndefined();
      expect(hasRaceHandoverNotePrefix(outCard.text)).toBe(true);
    }
    // 幂等性：再次以默认 includePending=false 投影仍原样保留
    expect(projectHistoryForHandover(withPending)).toEqual(withPending);
  });

  it('consumed 卡在消费 user 消息处于窗口内时前置合并；消费消息被切出窗口时降级保留注记卡', () => {
    const card = makeRaceCard('r-cons', {
      handoffId: 'handoff:r-cons',
      status: 'consumed',
      consumedInline: false,
      consumedByMessageId: 'u-next',
      revision: 1,
      lastConsumedRevision: 1,
    });
    const nextUser: UnifiedMessage = {
      kind: 'user',
      id: 'u-next',
      turnId: 3,
      text: '按方案开始下一步',
      createdAt: 300,
    };

    // 窗口内命中消费消息 → 前置合并并移除独立卡
    const merged = projectHistoryForHandover([card, nextUser]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.kind).toBe('user');
    if (merged[0]!.kind === 'user') {
      expect(merged[0]!.text).toContain('【赛马结果】');
      expect(merged[0]!.text).toContain('按方案开始下一步');
    }
    expect(projectHistoryForHandover(merged)).toEqual(merged);

    // 窗口切出消费消息 → 保留为独立剥离 handoff 的注记卡，不丢历史
    const sliced = projectHistoryForHandover([card]);
    expect(sliced).toHaveLength(1);
    expect(sliced[0]!.kind).toBe('race_result');
    if (sliced[0]!.kind === 'race_result') {
      expect(sliced[0]!.handoff).toBeUndefined();
      expect(sliced[0]!.text).toContain('【赛马结果】');
    }
  });

  it('markPendingRaceHandoffsConsumedForFork 只更新副本中的 pending 卡且不修改源数组；handoverMode=none 原样透传', () => {
    const pendingCard = makeRaceCard('r-fork', {
      handoffId: 'handoff:r-fork',
      status: 'pending',
      revision: 2,
      lastConsumedRevision: 0,
    });
    const src: UnifiedMessage[] = [pendingCard];

    expect(markPendingRaceHandoffsConsumedForFork(src, 'none')).toBe(src);

    const forked = markPendingRaceHandoffsConsumedForFork(src, 'full');
    expect(forked).not.toBe(src);
    // 源会话仍保持 pending
    expect(pendingCard.handoff?.status).toBe('pending');
    // 新会话副本标为 consumed (engine-switch)
    const forkedCard = forked[0]!;
    expect(forkedCard.kind).toBe('race_result');
    if (forkedCard.kind === 'race_result') {
      expect(forkedCard.handoff).toMatchObject({
        status: 'consumed',
        consumedInline: false,
        consumedByKey: 'engine-switch',
        lastConsumedRevision: 2,
      });
    }
  });
});
