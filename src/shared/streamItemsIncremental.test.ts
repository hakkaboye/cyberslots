/**
 * streamItemsIncremental.test — Phase 1A 用户段边界增量构树差分等价性与 N→2N 复杂度回归测试。
 *
 * 重点覆盖 R2 审核指出的 3 类跨段边界反例：
 *  1. 迟到 `plan` 归属已闭合旧回合；
 *  2. 历史后台 `tool_call` patch 改写前序折叠；
 *  3. 尾部新增 `sessionLink returned` 系统公告反向隐藏前文 `<session_link_return>` user 气泡。
 */

import { describe, expect, it } from 'vitest';

import { applyOpsTolerant } from './messageOps';
import { buildRenderItems } from './streamItems';
import {
  buildRenderItemsIncremental,
  createStreamItemsIncrementalCache,
} from './streamItemsIncremental';
import type { UnifiedMessage } from './types';

function makeMultiTurnMessages(turns: number): UnifiedMessage[] {
  const out: UnifiedMessage[] = [];
  let seq = 1;
  for (let t = 1; t <= turns; t += 1) {
    out.push(
      { id: `u-${t}`, kind: 'user', turnId: t, createdAt: seq++ * 1000, text: `Prompt ${t}` },
      { id: `th-${t}`, kind: 'thinking', turnId: t, createdAt: seq++ * 1000, text: `Think ${t}`, streaming: false },
      {
        id: `tc-${t}`,
        kind: 'tool_call',
        turnId: t,
        createdAt: seq++ * 1000,
        toolCallId: `call-${t}`,
        toolKind: 'read',
        title: `Read file-${t}.ts`,
        status: 'completed',
      },
      { id: `txt-${t}`, kind: 'text', turnId: t, createdAt: seq++ * 1000, text: `Reply ${t}`, streaming: false },
      { id: `te-${t}`, kind: 'turn_end', turnId: t, createdAt: seq++ * 1000, durationMs: 200, stopReason: 'end_turn' },
    );
  }
  return out;
}

describe('streamItemsIncremental · 段边界增量构树与差分等价性', () => {
  it('10k vs 20k 历史下 100 帧尾 delta 均只构末段切片（lastBuiltSliceLength 恒等于末段长度，与 N 无关）且与全量 buildRenderItems 严格等价', () => {
    const run = (turns: number) => {
      const base = makeMultiTurnMessages(turns);
      const liveUser: UnifiedMessage = { id: 'u-live', kind: 'user', turnId: turns + 1, createdAt: 9_000_000, text: 'live q' };
      const liveText: UnifiedMessage = { id: 'txt-live', kind: 'text', turnId: turns + 1, createdAt: 9_000_001, text: '', streaming: true };
      let msgs = [...base, liveUser, liveText];
      const opts = { turnActive: true };
      let res = buildRenderItemsIncremental(msgs, opts, createStreamItemsIncrementalCache<UnifiedMessage>());
      expect(res.nextCache.lastBuildMode).toBe('full');
      expect(res.items).toEqual(buildRenderItems(msgs, opts));

      const sliceLengths: number[] = [];
      const prefixRefBefore = res.items[0];
      for (let f = 0; f < 100; f += 1) {
        msgs = applyOpsTolerant(msgs, [{ op: 'appendText', id: 'txt-live', text: 'x' }]);
        res = buildRenderItemsIncremental(msgs, opts, res.nextCache);
        expect(res.nextCache.lastBuildMode).toBe('suffix');
        sliceLengths.push(res.nextCache.lastBuiltSliceLength);
      }
      expect(res.items[0]).toBe(prefixRefBefore);
      expect(res.items).toEqual(buildRenderItems(msgs, opts));
      return Math.max(...sliceLengths);
    };

    const maxSlice2k = run(2000); // 10,002 msgs
    const maxSlice4k = run(4000); // 20,002 msgs
    expect(maxSlice2k).toBe(2);
    expect(maxSlice4k).toBe(2);
  });

  it('跨段边界反例（迟到 plan / 历史工具 patch / 后置 returned sessionLink）全部安全回退全量并与 buildRenderItems 严格一致', () => {
    const opts = { turnActive: false, taskRunSettled: true };
    let msgs: UnifiedMessage[] = [
      { id: 'u-1', kind: 'user', turnId: 1, createdAt: 1, text: 'turn 1' },
      {
        id: 'tc-bg',
        kind: 'tool_call',
        turnId: 1,
        createdAt: 2,
        toolCallId: 'bg-1',
        toolKind: 'task',
        title: 'Subagent',
        status: 'in_progress',
      },
      { id: 'txt-1', kind: 'text', turnId: 1, createdAt: 3, text: 'ans 1', streaming: false },
      { id: 'te-1', kind: 'turn_end', turnId: 1, createdAt: 4, durationMs: 100, stopReason: 'end_turn' },
      {
        id: 'u-ret',
        kind: 'user',
        turnId: 2,
        createdAt: 5,
        text: '<session_link_return link_id="lnk-1" from="child">done</session_link_return>',
      },
      { id: 'txt-2', kind: 'text', turnId: 2, createdAt: 6, text: 'ans 2', streaming: false },
      { id: 'te-2', kind: 'turn_end', turnId: 2, createdAt: 7, durationMs: 100, stopReason: 'end_turn' },
      { id: 'u-3', kind: 'user', turnId: 3, createdAt: 8, text: 'turn 3' },
      { id: 'txt-3', kind: 'text', turnId: 3, createdAt: 9, text: 'ans 3', streaming: false },
    ];
    let res = buildRenderItemsIncremental(msgs, opts, createStreamItemsIncrementalCache<UnifiedMessage>());
    expect(res.items).toEqual(buildRenderItems(msgs, opts));

    // 反例 1：历史后台工具卡完成（中段 patchTool）→ 必须回退全量并重新折叠 turn 1
    msgs = applyOpsTolerant(msgs, [{ op: 'patchTool', id: 'tc-bg', patch: { status: 'completed' } }]);
    res = buildRenderItemsIncremental(msgs, opts, res.nextCache);
    expect(res.nextCache.lastBuildMode).toBe('full');
    expect(res.items).toEqual(buildRenderItems(msgs, opts));

    // 反例 2：迟到 plan 归属旧 turnId=1 → 撞前缀 turnId，回退全量
    msgs = applyOpsTolerant(msgs, [
      {
        op: 'put',
        id: 'late-plan',
        afterId: 'txt-3',
        msg: { id: 'late-plan', kind: 'plan', turnId: 1, createdAt: 10, entries: [{ content: 'a', status: 'completed' }] },
      },
    ]);
    res = buildRenderItemsIncremental(msgs, opts, res.nextCache);
    expect(res.nextCache.lastBuildMode).toBe('full');
    expect(res.items).toEqual(buildRenderItems(msgs, opts));

    // 反例 3：尾部新增 returned sessionLink 通知 → 反向隐藏前文 u-ret
    msgs = applyOpsTolerant(msgs, [
      {
        op: 'put',
        id: 'sys-ret',
        afterId: 'late-plan',
        msg: {
          id: 'sys-ret',
          kind: 'system',
          turnId: 3,
          createdAt: 11,
          text: 'returned',
          notice: { type: 'sessionLink', action: 'returned', linkId: 'lnk-1', targetSessionId: 'child', targetTitle: 'Child' },
        },
      },
    ]);
    res = buildRenderItemsIncremental(msgs, opts, res.nextCache);
    expect(res.nextCache.lastBuildMode).toBe('full');
    expect(res.items).toEqual(buildRenderItems(msgs, opts));
  });
});
