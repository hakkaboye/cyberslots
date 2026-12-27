import { describe, expect, it, vi } from 'vitest';

vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { RaceResultHandoffState, RaceResultPayload, UnifiedMessage } from '@shared/types';
import {
  applyTier2RaceHandoffToPromptExtras,
  buildRecoveryReplayExtras,
  clearRaceHandoffSettlement,
  settleRaceHandoffOnTurnEnd,
  type PromptUserMsgExtrasLike,
  type Tier2RaceHandoffHost,
} from './sessionRaceHandoffHelper';
import type { RaceHandoffTurnSettlementEntry } from './sessionManagerState';

function makeRaceCard(
  raceId: string,
  handoff: RaceResultHandoffState,
  payloadOverrides: Partial<RaceResultPayload> = {},
  text = '以下是刚完成的方案赛马结果，请阅读了解：\n方案正文内容',
): Extract<UnifiedMessage, { kind: 'race_result' }> {
  return {
    kind: 'race_result',
    id: `race_result:${raceId}`,
    turnId: -1,
    text,
    createdAt: 100,
    raceResult: {
      raceId,
      prompt: '实现某功能',
      finalPlan: '## 最终方案',
      version: 1,
      delivered: true,
      auditPassed: true,
      repairRound: 0,
      deliveryKind: 'code',
      auditStatus: 'passed',
      ...payloadOverrides,
    },
    handoff,
  };
}

function makeHost(initialCards: Extract<UnifiedMessage, { kind: 'race_result' }>[]) {
  const messages: UnifiedMessage[] = [...initialCards];
  const settlement = new Map<string, RaceHandoffTurnSettlementEntry>();
  const flushPendingRaceDoneMsgs = vi.fn(async () => undefined);
  const patchRaceResultCardHandoff = vi.fn(
    async (
      _sid: string,
      raceId: string,
      updater: (prev: RaceResultHandoffState | undefined) => RaceResultHandoffState | undefined,
    ) => {
      const idx = messages.findIndex((m) => m.kind === 'race_result' && m.raceResult.raceId === raceId);
      if (idx < 0) return false;
      const cur = messages[idx]! as Extract<UnifiedMessage, { kind: 'race_result' }>;
      messages[idx] = { ...cur, handoff: updater(cur.handoff) };
      return true;
    },
  );
  const host: Tier2RaceHandoffHost = {
    raceHandoffTurnSettlement: settlement,
    flushPendingRaceDoneMsgs,
    getMessages: () => messages,
    patchRaceResultCardHandoff,
  };
  return { host, messages, settlement, flushPendingRaceDoneMsgs, patchRaceResultCardHandoff };
}

describe('sessionRaceHandoffHelper · Tier 2 顺风车注入与回合终态结算', () => {
  it('严格白名单 fail-closed：未显式 raceHandoffEligible=true 或斜杠命令绝不注入，但必先冲刷暂存卡', async () => {
    const card = makeRaceCard('r1', { handoffId: 'handoff:r1', status: 'pending', revision: 1, lastConsumedRevision: 0 });
    const { host, settlement, flushPendingRaceDoneMsgs } = makeHost([card]);

    const untouched = await applyTier2RaceHandoffToPromptExtras<PromptUserMsgExtrasLike>(
      host,
      's1',
      'hello',
      { displayText: 'hello' },
      'u1',
      'cmd-1',
    );
    expect(flushPendingRaceDoneMsgs).toHaveBeenCalledWith('s1');
    expect(untouched?.dispatchContext).toBeUndefined();
    expect(settlement.size).toBe(0);

    const slashRes = await applyTier2RaceHandoffToPromptExtras<PromptUserMsgExtrasLike>(
      host,
      's1',
      '/compact',
      { raceHandoffEligible: true, displayText: '/compact' },
      'u2',
      'cmd-2',
    );
    expect(slashRes?.dispatchContext).toBeUndefined();
    expect(settlement.size).toBe(0);
  });

  it('跳过 Exit ② 显式引用 finalPlan 的同 raceId 卡与未消费 reopened 卡，对其余 pending 卡精确注入一次', async () => {
    const quotedCard = makeRaceCard('r-quoted', {
      handoffId: 'handoff:r-quoted',
      status: 'pending',
      revision: 1,
      lastConsumedRevision: 0,
    });
    const reopenedCard = makeRaceCard(
      'r-reopen',
      { handoffId: 'handoff:r-reopen', status: 'pending', revision: 1, lastConsumedRevision: 0 },
      { reopened: true, delivered: false },
    );
    const activeCard = makeRaceCard('r-active', {
      handoffId: 'handoff:r-active',
      status: 'pending',
      revision: 1,
      lastConsumedRevision: 0,
    });
    const { host, settlement } = makeHost([quotedCard, reopenedCard, activeCard]);

    const extras: PromptUserMsgExtrasLike = {
      raceHandoffEligible: true,
      dispatchContext: '[Prior Context]',
      selections: [
        {
          id: 'sel-1',
          kind: 'race_artifact',
          raceId: 'r-quoted',
          artifactKind: 'finalPlan',
          title: '最终方案 v1',
          roleLabel: '裁判',
          text: '## 最终方案',
        },
      ],
    };
    const out = await applyTier2RaceHandoffToPromptExtras(host, 's1', '继续讨论', extras, 'u3', 'cmd-3');
    expect(out?.raceHandoffRefs).toEqual([{ raceId: 'r-active', handoffId: 'handoff:r-active', revision: 1 }]);
    expect(out?.dispatchContext).toContain('【赛马结果】');
    expect(out?.dispatchContext).toContain('[Prior Context]');
    expect(settlement.get('s1')).toEqual({
      handoffRefs: [{ raceId: 'r-active', handoffId: 'handoff:r-active', revision: 1 }],
      commandId: 'cmd-3',
      userMessageId: 'u3',
    });

    // 跨账号恢复重放（已带 raceHandoffRefs）：不二次拼 dispatchContext，仅重挂结算台账
    clearRaceHandoffSettlement(host, 's1');
    expect(settlement.has('s1')).toBe(false);
    const replayExtras = buildRecoveryReplayExtras(out);
    expect(replayExtras?.raceHandoffRefs).toHaveLength(1);
    const replayed = await applyTier2RaceHandoffToPromptExtras(host, 's1', '继续讨论', replayExtras, 'u3', 'cmd-3-retry');
    expect(replayed?.dispatchContext).toBe(out?.dispatchContext);
    expect(settlement.get('s1')?.commandId).toBe('cmd-3-retry');
  });

  it('曾消费过的卡修订号推进时仅注入紧凑增量 delta；回合终态结算正确处理干净完成、版本超越与失败中止', async () => {
    const deltaCard = makeRaceCard(
      'r-delta',
      {
        handoffId: 'handoff:r-delta',
        status: 'pending',
        revision: 2,
        lastConsumedRevision: 1,
        deltaReason: 'override',
      },
      { overridden: true, delivered: true, auditPassed: false, auditSummary: '已人工放行交付' },
    );
    const { host, messages } = makeHost([deltaCard]);

    const injected = await applyTier2RaceHandoffToPromptExtras<PromptUserMsgExtrasLike>(
      host,
      's1',
      '现在状态怎样',
      { raceHandoffEligible: true },
      'u4',
      'cmd-4',
    );
    expect(injected?.dispatchContext).toContain('【赛马结果状态更新】');
    expect(injected?.dispatchContext).toContain('已人工放行交付');

    // 1. 失败/用户停止回合：卡片保持 pending
    settleRaceHandoffOnTurnEnd(host, 's1', { type: 'turn.ended', turnId: 4, stopReason: 'error' }, 'cmd-4');
    await Promise.resolve();
    expect((messages[0] as Extract<UnifiedMessage, { kind: 'race_result' }>).handoff?.status).toBe('pending');

    // 2. 重挂后干净结束且期间 revision 被推进到 3：前推 lastConsumedRevision=2 但保持 pending
    await applyTier2RaceHandoffToPromptExtras(host, 's1', '再问一次', { raceHandoffEligible: true }, 'u5', 'cmd-5');
    (messages[0] as Extract<UnifiedMessage, { kind: 'race_result' }>).handoff!.revision = 3;
    settleRaceHandoffOnTurnEnd(host, 's1', { type: 'turn.ended', turnId: 5, stopReason: 'end_turn' }, 'cmd-5');
    await Promise.resolve();
    expect((messages[0] as Extract<UnifiedMessage, { kind: 'race_result' }>).handoff).toMatchObject({
      status: 'pending',
      revision: 3,
      lastConsumedRevision: 2,
    });

    // 3. 消费最新 revision=3 并干净结束 → 标为 consumed
    await applyTier2RaceHandoffToPromptExtras(host, 's1', '确认收口', { raceHandoffEligible: true }, 'u6', 'cmd-6');
    settleRaceHandoffOnTurnEnd(host, 's1', { type: 'turn.ended', turnId: 6, stopReason: 'end_turn' }, 'cmd-6');
    await Promise.resolve();
    expect((messages[0] as Extract<UnifiedMessage, { kind: 'race_result' }>).handoff).toMatchObject({
      status: 'consumed',
      consumedInline: false,
      consumedByMessageId: 'u6',
      lastConsumedRevision: 3,
    });
  });
});
