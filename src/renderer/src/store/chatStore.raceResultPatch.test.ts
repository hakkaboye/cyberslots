// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。
//
// applyRaceResultPatched —— 主进程赛马结果卡翻案回声在渲染层原位对齐。

import { beforeEach, describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import { useChatStore, applyRaceResultPatched } from './chatStore';

const SID = 'host-1';

const RESULT = {
  raceId: 'race-1',
  prompt: '把闪烁修掉',
  finalPlan: '# 方案\n步骤一',
  version: 1,
  delivered: true,
  overridden: true,
  auditPassed: false,
  repairRound: 3,
};

beforeEach(() => {
  useChatStore.setState({
    ui: { [SID]: { messages: [], hydrated: true } as never },
    sessions: [{ id: SID, status: 'idle' } as never],
    sending: {},
    settings: { language: 'zh' } as never,
  });
});

describe('applyRaceResultPatched（主进程翻案回声）', () => {
  const card = (id: string, text: string): UnifiedMessage => ({
    kind: 'user',
    id,
    turnId: 1,
    createdAt: 1,
    text,
    raceResult: { ...RESULT, delivered: false, overridden: undefined },
  });
  const patched = (id: string): UnifiedMessage => ({
    kind: 'user',
    id,
    turnId: 1,
    createdAt: 1,
    text: '【执行结果】审计未通过 · 修复 3 轮 · 已交付（人工放行）',
    raceResult: { ...RESULT },
  });
  const set = useChatStore.setState.bind(useChatStore) as unknown as Parameters<typeof applyRaceResultPatched>[0];
  const get = useChatStore.getState as unknown as Parameters<typeof applyRaceResultPatched>[1];

  it('★ 按 id 原位替换为权威版本（视图不再停留在旧交付态）', () => {
    useChatStore.setState({ ui: { [SID]: { messages: [card('c1', '旧正文')], hydrated: true } as never } });
    applyRaceResultPatched(set, get, { sessionId: SID, message: patched('c1') });
    const msgs = get().ui[SID]!.messages as Extract<UnifiedMessage, { kind: 'user' }>[];
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.text).toContain('已交付（人工放行）');
    expect(msgs[0]!.raceResult?.delivered).toBe(true);
  });

  it('★ 按 removedIds 删除被去重的旧卡', () => {
    useChatStore.setState({
      ui: { [SID]: { messages: [card('old-1', '旧卡'), patched('new-1')], hydrated: true } as never },
    });
    applyRaceResultPatched(set, get, { sessionId: SID, message: patched('new-1'), removedIds: ['old-1'] });
    const ids = (get().ui[SID]!.messages as UnifiedMessage[]).map((m) => m.id);
    expect(ids).toEqual(['new-1']);
  });

  it('★ 未水合视图是 no-op（交给后续水合带上权威版本）', () => {
    useChatStore.setState({ ui: { [SID]: { messages: [], hydrated: false } as never } });
    applyRaceResultPatched(set, get, { sessionId: SID, message: patched('c1') });
    expect(get().ui[SID]!.messages).toHaveLength(0);
  });

  it('视图里既无目标卡也无待删卡 ⇒ 不动（不凭空插卡）', () => {
    useChatStore.setState({ ui: { [SID]: { messages: [], hydrated: true } as never } });
    applyRaceResultPatched(set, get, { sessionId: SID, message: patched('c1') });
    expect(get().ui[SID]!.messages).toHaveLength(0);
  });
});
