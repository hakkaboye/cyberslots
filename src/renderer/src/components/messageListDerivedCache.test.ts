import { describe, expect, it } from 'vitest';

import { collectPreSwitchErrorIds } from '@shared/engineSwitch';
import { buildTurnConclusions } from '@shared/turnFold';
import type { UnifiedMessage } from '@shared/types';
import { summarizeTurnMetrics } from '@shared/usageSummary';

import {
  createEmptyMessageListDerivedCache,
  deriveMessageListClosedTurnState,
} from './messageListDerivedCache';

function userMsg(id: string, turnId: number, text: string, createdAt: number): UnifiedMessage {
  return { id, kind: 'user', turnId, text, createdAt };
}

function textMsg(
  id: string,
  turnId: number,
  text: string,
  createdAt: number,
  streaming = false,
): UnifiedMessage {
  return { id, kind: 'text', turnId, text, streaming, createdAt };
}

function toolMsg(id: string, turnId: number, createdAt: number): UnifiedMessage {
  return {
    id,
    kind: 'tool_call',
    turnId,
    toolCallId: `tc-${id}`,
    toolKind: 'read',
    toolName: 'read_file',
    title: 'Read a.ts',
    status: 'completed',
    createdAt,
    durationMs: 120,
  };
}

function turnEndMsg(id: string, turnId: number, createdAt: number): UnifiedMessage {
  return {
    id,
    kind: 'turn_end',
    turnId,
    stopReason: 'end_turn',
    usage: { inputTokens: 100, outputTokens: 50 },
    modelId: 'm-1',
    createdAt,
  };
}

describe('messageListDerivedCache', () => {
  it('reuses all closed-turn derived structures with zero rebuilds during active-turn streaming updates and appends', () => {
    const base: UnifiedMessage[] = [
      userMsg('u1', 1, 'hello', 1000),
      toolMsg('t1', 1, 1100),
      textMsg('a1', 1, 'done turn 1', 1500),
      turnEndMsg('te1', 1, 1600),
      userMsg('u2', 2, 'follow up', 2000),
      textMsg('a2', 2, 'stream', 2100, true),
    ];

    const c1 = deriveMessageListClosedTurnState(base, true, createEmptyMessageListDerivedCache());
    expect(c1.lastTurnEndIndex).toBe(3);
    expect(c1.lastTurnEndTurnId).toBe(1);
    expect(c1.turnCostState.requests).toHaveLength(1);
    expect(c1.turnConclusions).toEqual(buildTurnConclusions(base));
    expect(c1.turnMetrics).toEqual(summarizeTurnMetrics(base));
    expect(c1.preSwitchErrorIds).toEqual(collectPreSwitchErrorIds(base));

    // 1) In-place tail streaming delta on turn 2 → exact reference reuse across all 4 outputs.
    const nextDelta = [...base.slice(0, -1), textMsg('a2', 2, 'stream more tokens', 2100, true)];
    const c2 = deriveMessageListClosedTurnState(nextDelta, true, c1);
    expect(c2.turnCostState).toBe(c1.turnCostState);
    expect(c2.turnConclusions).toBe(c1.turnConclusions);
    expect(c2.turnMetrics).toBe(c1.turnMetrics);
    expect(c2.preSwitchErrorIds).toBe(c1.preSwitchErrorIds);
    expect(c2.turnConclusions).toEqual(buildTurnConclusions(nextDelta));
    expect(c2.turnMetrics).toEqual(summarizeTurnMetrics(nextDelta));

    // 2) Tail append of a new tool/text item in turn 2 → still exact reference reuse.
    const nextAppend = [...nextDelta, toolMsg('t2', 2, 2200)];
    const c3 = deriveMessageListClosedTurnState(nextAppend, true, c2);
    expect(c3.turnCostState).toBe(c1.turnCostState);
    expect(c3.turnConclusions).toBe(c1.turnConclusions);
    expect(c3.turnMetrics).toBe(c1.turnMetrics);
    expect(c3.preSwitchErrorIds).toBe(c1.preSwitchErrorIds);
  });

  it('invalidates and recomputes accurately on turn_end, error, engine-switch system, mid-array edit, late same-turnId, and fetchTurnCosts toggle', () => {
    const base: UnifiedMessage[] = [
      userMsg('u1', 1, 'q1', 1000),
      textMsg('a1', 1, 'ans1', 1200),
      turnEndMsg('te1', 1, 1300),
      userMsg('u2', 2, 'q2', 2000),
      textMsg('a2', 2, 'ans2', 2200, true),
    ];
    const c1 = deriveMessageListClosedTurnState(base, true, createEmptyMessageListDerivedCache());

    // (a) turn_end closes turn 2 → must recompute turnCostState + conclusions + metrics.
    const withTurnEnd = [...base, turnEndMsg('te2', 2, 2500)];
    const cTurnEnd = deriveMessageListClosedTurnState(withTurnEnd, true, c1);
    expect(cTurnEnd.turnCostState).not.toBe(c1.turnCostState);
    expect(cTurnEnd.turnCostState.requests).toHaveLength(2);
    expect(cTurnEnd.turnConclusions).toEqual(buildTurnConclusions(withTurnEnd));
    expect(cTurnEnd.turnMetrics).toEqual(summarizeTurnMetrics(withTurnEnd));

    // (b) error + system engine switch → must recompute preSwitchErrorIds.
    const withErr: UnifiedMessage[] = [
      ...base,
      { id: 'err1', kind: 'error', turnId: 2, message: 'boom', createdAt: 2300 },
    ];
    const cErr = deriveMessageListClosedTurnState(withErr, true, c1);
    const withSwitch: UnifiedMessage[] = [
      ...withErr,
      { id: 'sys1', kind: 'system', turnId: 2, text: '⇄ switched engine', createdAt: 2400 },
    ];
    const cSwitch = deriveMessageListClosedTurnState(withSwitch, true, cErr);
    expect(cSwitch.preSwitchErrorIds).toEqual(collectPreSwitchErrorIds(withSwitch));

    // (c) Late message carrying the already-closed turnId=1 → must not hit fast path.
    const withLateClosedTurn = [...base, textMsg('late-1', 1, 'late conclusion', 2450)];
    const cLate = deriveMessageListClosedTurnState(withLateClosedTurn, true, c1);
    expect(cLate.turnConclusions).toEqual(buildTurnConclusions(withLateClosedTurn));

    // (d) Mid-array message replacement → must invalidate.
    const midEdited = [...base];
    midEdited[1] = textMsg('a1', 1, 'edited ans1', 1200);
    const cMid = deriveMessageListClosedTurnState(midEdited, true, c1);
    expect(cMid.turnConclusions).toEqual(buildTurnConclusions(midEdited));

    // (e) fetchTurnCosts toggle false → clears turnCostState.
    const cNoCost = deriveMessageListClosedTurnState(base, false, c1);
    expect(cNoCost.turnCostState.requests).toHaveLength(0);
    expect(cNoCost.turnCostState.turnEnds).toHaveLength(0);
  });
});
