/**
 * streamItemsIncremental.test — Phase 1A 用户段边界增量构树差分等价性与 N→2N 复杂度回归测试。
 *
 * 完整保留基线 6 组回归场景（hideTurnStats 选项切换、allowTaskRunFold: undefined vs false、
 * undo 截断、空/单条数组、头部替换、单段工具态跃迁），并叠加 10k/20k 复杂度门禁、
 * 新回合追加 boundary 扩展、turnId===0 子代理碰撞、returned 通知删除/替换与 turnActive holdOpen 反例。
 */

import { describe, expect, it } from 'vitest';

import { applyOpsTolerant } from './messageOps';
import { buildRenderItems } from './streamItems';
import {
  buildRenderItemsIncremental,
  createStreamItemsIncrementalCache,
} from './streamItemsIncremental';
import type { UnifiedMessage } from './types';

const user = (id: string, turnId: number, text = `q-${turnId}`): UnifiedMessage => ({
  kind: 'user',
  id,
  turnId,
  text,
  createdAt: turnId * 10,
});
const textMsg = (id: string, turnId: number, value: string, streaming = false): UnifiedMessage => ({
  kind: 'text',
  id,
  turnId,
  text: value,
  streaming,
  createdAt: turnId * 10 + 1,
});
const endMsg = (id: string, turnId: number): UnifiedMessage => ({
  kind: 'turn_end',
  id,
  turnId,
  stopReason: 'end_turn',
  createdAt: turnId * 10 + 2,
});
const toolMsg = (id: string, turnId: number, status: 'in_progress' | 'completed'): UnifiedMessage => ({
  kind: 'tool_call',
  id,
  turnId,
  toolCallId: id,
  toolKind: 'execute',
  toolName: 'Bash',
  title: 'echo hi',
  status,
  createdAt: turnId * 10 + 1,
});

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

describe('streamItemsIncremental · 基线回归与段边界增量构树差分等价性', () => {
  it('matches buildRenderItems across tail deltas, hideTurnStats toggle, and undo truncation while reusing unchanged prefix refs', () => {
    let cache = createStreamItemsIncrementalCache<UnifiedMessage>();
    const opts = { taskRunSettled: true, turnActive: false };

    const m1 = [user('u1', 1), textMsg('a1', 1, 'done'), endMsg('e1', 1), user('u2', 2), textMsg('a2', 2, 'hel', true)];
    const r1 = buildRenderItemsIncremental(m1, opts, cache);
    cache = r1.nextCache;
    expect(r1.items).toEqual(buildRenderItems(m1, opts));

    // 纯尾部流式更新：前序已收尾项必须保持同引用
    const m2 = [...m1.slice(0, -1), textMsg('a2', 2, 'hello', true)];
    const r2 = buildRenderItemsIncremental(m2, opts, cache);
    cache = r2.nextCache;
    expect(r2.items).toEqual(buildRenderItems(m2, opts));
    expect(r2.items[0]).toBe(r1.items[0]);
    expect(r2.items[1]).toBe(r1.items[1]);

    // 选项位切换：hideTurnStats 必须立即重算，不复用陈旧缓存
    const hideOpts = { ...opts, hideTurnStats: true };
    const r3 = buildRenderItemsIncremental(m2, hideOpts, cache);
    cache = r3.nextCache;
    expect(r3.items).toEqual(buildRenderItems(m2, hideOpts));

    // 截断（undo 形态）：必须精确对齐 buildRenderItems
    const m4 = m1.slice(0, 3);
    const r4 = buildRenderItemsIncremental(m4, opts, cache);
    expect(r4.items).toEqual(buildRenderItems(m4, opts));
  });

  it('distinguishes allowTaskRunFold undefined vs false and matches buildRenderItems on tool updates, head replace, and empty/single arrays', () => {
    let cache = createStreamItemsIncrementalCache<UnifiedMessage>();
    // 空数组与单条消息
    for (const sample of [[], [user('u0', 1)]]) {
      const r = buildRenderItemsIncremental(sample, undefined, cache);
      cache = r.nextCache;
      expect(r.items).toEqual(buildRenderItems(sample, undefined));
    }

    // allowTaskRunFold: undefined vs false 必须区分键位
    const chain = [
      user('u1', 1),
      toolMsg('tc1', 1, 'completed'),
      textMsg('a1', 1, 'step1'),
      endMsg('e1', 1),
      toolMsg('tc2', 2, 'completed'),
      textMsg('a2', 2, 'step2'),
      endMsg('e2', 2),
    ];
    const rUndef = buildRenderItemsIncremental(chain, { taskRunSettled: true }, cache);
    cache = rUndef.nextCache;
    expect(rUndef.items).toEqual(buildRenderItems(chain, { taskRunSettled: true }));

    const rFalse = buildRenderItemsIncremental(chain, { taskRunSettled: true, allowTaskRunFold: false }, cache);
    cache = rFalse.nextCache;
    expect(rFalse.items).toEqual(buildRenderItems(chain, { taskRunSettled: true, allowTaskRunFold: false }));

    // 工具卡状态变更 + 头部替换
    const live = [user('u1', 1), toolMsg('tc1', 1, 'in_progress')];
    const rLive = buildRenderItemsIncremental(live, { turnActive: true }, cache);
    cache = rLive.nextCache;
    expect(rLive.items).toEqual(buildRenderItems(live, { turnActive: true }));

    const done = [user('u1', 1), toolMsg('tc1', 1, 'completed')];
    const rDone = buildRenderItemsIncremental(done, { turnActive: true }, cache);
    cache = rDone.nextCache;
    expect(rDone.items).toEqual(buildRenderItems(done, { turnActive: true }));

    const replacedHead = [user('u-head', 1), toolMsg('tc1', 1, 'completed')];
    const rHead = buildRenderItemsIncremental(replacedHead, { turnActive: true }, cache);
    expect(rHead.items).toEqual(buildRenderItems(replacedHead, { turnActive: true }));
  });

  it('10k vs 20k 历史下 100 帧尾 delta 均只构末段切片且追加新用户回合后持续扩展边界复用快路径', () => {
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

      // 追加全新一轮 user + text：命中 addedBoundaries 扩展，后续 delta 仍保持 suffix O(2)
      const prevBoundaryCount = res.nextCache.boundaries.length;
      msgs = applyOpsTolerant(msgs, [
        { op: 'put', id: 'te-live', afterId: 'txt-live', msg: endMsg('te-live', turns + 1) },
        { op: 'put', id: 'u-next', afterId: 'te-live', msg: user('u-next', turns + 2, 'next turn') },
        { op: 'put', id: 'txt-next', afterId: 'u-next', msg: textMsg('txt-next', turns + 2, 'hi', true) },
      ]);
      res = buildRenderItemsIncremental(msgs, opts, res.nextCache);
      expect(res.nextCache.lastBuildMode).toBe('suffix');
      expect(res.nextCache.boundaries.length).toBe(prevBoundaryCount + 1);
      expect(res.items).toEqual(buildRenderItems(msgs, opts));

      msgs = applyOpsTolerant(msgs, [{ op: 'appendText', id: 'txt-next', text: '!' }]);
      res = buildRenderItemsIncremental(msgs, opts, res.nextCache);
      expect(res.nextCache.lastBuildMode).toBe('suffix');
      expect(res.nextCache.lastBuiltSliceLength).toBe(2);
      expect(res.items).toEqual(buildRenderItems(msgs, opts));

      return Math.max(...sliceLengths);
    };

    const maxSlice2k = run(2000); // 10,002 msgs
    const maxSlice4k = run(4000); // 20,002 msgs
    expect(maxSlice2k).toBe(2);
    expect(maxSlice4k).toBe(2);
  });

  it('跨段边界反例（迟到 plan / 历史工具 patch / returned 增删 / turnId=0 / turnActive holdOpen）全部与 buildRenderItems 严格一致', () => {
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

    // 反例 4：returnedLinkIds 非空时，后缀新增 <session_link_return> user 气泡必须回退全量并被隐藏
    const msgsWithReturnUser = applyOpsTolerant(msgs, [
      {
        op: 'put',
        id: 'u-ret-tail',
        afterId: 'sys-ret',
        msg: user('u-ret-tail', 4, '<session_link_return link_id="lnk-1" from="child">again</session_link_return>'),
      },
    ]);
    const resRetUser = buildRenderItemsIncremental(msgsWithReturnUser, opts, res.nextCache);
    expect(resRetUser.nextCache.lastBuildMode).toBe('full');
    expect(resRetUser.items).toEqual(buildRenderItems(msgsWithReturnUser, opts));

    // 反例 5：移除尾部 returned 通知 → 必须回退全量重新显现前缀 u-ret
    const msgsRemovedRet = applyOpsTolerant(msgs, [{ op: 'remove', id: 'sys-ret' }]);
    const resRemovedRet = buildRenderItemsIncremental(msgsRemovedRet, opts, res.nextCache);
    expect(resRemovedRet.nextCache.lastBuildMode).toBe('full');
    expect(resRemovedRet.items).toEqual(buildRenderItems(msgsRemovedRet, opts));

    // 反例 6：turnId === 0（子代理/历史消息）跨段撞号不得产出重复 worked-0#0 键
    let zeroMsgs: UnifiedMessage[] = [
      user('z-u1', 0),
      toolMsg('z-t1', 0, 'completed'),
      textMsg('z-a1', 0, 'done 1'),
      endMsg('z-e1', 0),
      user('z-u2', 0),
      toolMsg('z-t2', 0, 'completed'),
      textMsg('z-a2', 0, 'stream', true),
    ];
    let zRes = buildRenderItemsIncremental(zeroMsgs, opts, createStreamItemsIncrementalCache<UnifiedMessage>());
    expect(zRes.items).toEqual(buildRenderItems(zeroMsgs, opts));
    zeroMsgs = applyOpsTolerant(zeroMsgs, [
      { op: 'put', id: 'z-e2', afterId: 'z-a2', msg: endMsg('z-e2', 0) },
    ]);
    zRes = buildRenderItemsIncremental(zeroMsgs, opts, zRes.nextCache);
    expect(zRes.nextCache.lastBuildMode).toBe('full');
    expect(zRes.items).toEqual(buildRenderItems(zeroMsgs, opts));

    // 反例 7：turnActive=true 下前缀存在未闭合 tools 组，后缀闭合 turn_end 时回退全量保 holdOpen 一致
    const activeOpts = { turnActive: true };
    let holdMsgs: UnifiedMessage[] = [
      user('h-u1', 1),
      toolMsg('h-t1', 1, 'completed'),
      user('h-u2', 2),
      textMsg('h-a2', 2, 'working', true),
    ];
    let hRes = buildRenderItemsIncremental(holdMsgs, activeOpts, createStreamItemsIncrementalCache<UnifiedMessage>());
    expect(hRes.items).toEqual(buildRenderItems(holdMsgs, activeOpts));
    holdMsgs = applyOpsTolerant(holdMsgs, [
      { op: 'put', id: 'h-e2', afterId: 'h-a2', msg: endMsg('h-e2', 2) },
    ]);
    hRes = buildRenderItemsIncremental(holdMsgs, activeOpts, hRes.nextCache);
    expect(hRes.nextCache.lastBuildMode).toBe('full');
    expect(hRes.items).toEqual(buildRenderItems(holdMsgs, activeOpts));
  });
});
