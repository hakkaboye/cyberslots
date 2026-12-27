/**
 * RemoteSessionResume 定向测试：1-RTT 游标增量恢复 + 高频流折叠 + 后台连接流式抑制。
 */
import { describe, expect, it } from 'vitest';

import {
  MAX_RESUME_AGE_MS,
  MAX_RESUME_BYTES,
  MAX_RESUME_EVENTS,
  MAX_SINGLE_EVENT_BYTES,
  RemoteSessionResume,
} from './remoteSessionResume';

describe('RemoteSessionResume 游标协商与环形缓冲', () => {
  it('首次连接 / 非法游标 / hostEpoch 失配 / resetEpoch → 一律 stale', () => {
    const resume = new RemoteSessionResume();
    const c0 = resume.currentCursor();
    expect(c0.seq).toBe(0);

    expect(resume.negotiate(undefined)).toEqual({ status: 'stale', hostEpoch: c0.hostEpoch, seq: 0 });
    expect(resume.negotiate({ hostEpoch: 'wrong-epoch', seq: 0 })).toEqual({ status: 'stale', hostEpoch: c0.hostEpoch, seq: 0 });
    expect(resume.negotiate({ hostEpoch: c0.hostEpoch, seq: -1 })).toEqual({ status: 'stale', hostEpoch: c0.hostEpoch, seq: 0 });
    expect(resume.negotiate({ hostEpoch: c0.hostEpoch, seq: 1.5 })).toEqual({ status: 'stale', hostEpoch: c0.hostEpoch, seq: 0 });
    expect(resume.negotiate({ hostEpoch: c0.hostEpoch, seq: 99 })).toEqual({ status: 'stale', hostEpoch: c0.hostEpoch, seq: 0 });

    resume.recordBroadcast('session.updated', { id: 's1', status: 'running' });
    const c1 = resume.currentCursor();
    expect(c1.seq).toBe(1);

    resume.resetEpoch();
    const c2 = resume.currentCursor();
    expect(c2.hostEpoch).not.toBe(c1.hostEpoch);
    expect(c2.seq).toBe(0);
    expect(resume.negotiate(c1)).toEqual({ status: 'stale', hostEpoch: c2.hostEpoch, seq: 0 });
  });

  it('seq 一致时返回 up-to-date；纯瞬态帧（terminal/screencast/metrics）不推进 seq', () => {
    const resume = new RemoteSessionResume();
    const c0 = resume.currentCursor();
    expect(resume.negotiate(c0)).toEqual({ status: 'up-to-date', hostEpoch: c0.hostEpoch, seq: 0 });

    resume.recordBroadcast('terminal.data', { sessionId: 's1', data: 'abc' });
    resume.recordBroadcast('screencast.frame', { data: '...' });
    resume.recordBroadcast('screencast.state', { active: true });
    resume.recordBroadcast('device.metrics', { cpu: 10 });
    resume.recordBroadcast('device.revoked', {});
    expect(resume.currentCursor()).toEqual(c0);
    expect(resume.negotiate(c0)).toEqual({ status: 'up-to-date', hostEpoch: c0.hostEpoch, seq: 0 });
  });

  it('replayed 按因果序返回增量，并对全局与逐会话幂等快照做尾部去重（不合并 undo 与跨会话）', () => {
    const resume = new RemoteSessionResume();
    const start = resume.currentCursor();

    resume.recordBroadcast('settings.updated', { ver: 1 });
    resume.recordBroadcast('session.updated', { id: 's1', status: 'running' });
    resume.recordBroadcast('session.invalidate', { sessionId: 's1' });
    resume.recordBroadcast('approval.new', { sessionId: 's1', requestId: 'r1' });
    resume.recordBroadcast('session.invalidate', { sessionId: 's1', reason: 'undo' });
    resume.recordBroadcast('session.updated', { id: 's2', status: 'idle' });
    resume.recordBroadcast('session.updated', { id: 's1', status: 'idle' });
    resume.recordBroadcast('session.invalidate', { sessionId: 's1' });
    resume.recordBroadcast('settings.updated', { ver: 2 });
    resume.recordBroadcast('session.turnEnded', { sessionId: 's1', turnId: 1 });

    const res = resume.negotiate(start);
    expect(res.status).toBe('replayed');
    expect(res.seq).toBe(10);
    expect(res.events).toEqual([
      { method: 'approval.new', params: { sessionId: 's1', requestId: 'r1' } },
      { method: 'session.invalidate', params: { sessionId: 's1', reason: 'undo' } },
      { method: 'session.updated', params: { id: 's2', status: 'idle' } },
      { method: 'session.updated', params: { id: 's1', status: 'idle' } },
      { method: 'session.invalidate', params: { sessionId: 's1' } },
      { method: 'settings.updated', params: { ver: 2 } },
      { method: 'session.turnEnded', params: { sessionId: 's1', turnId: 1 } },
    ]);
  });

  it('xagent.tasksChanged 按 parentSessionId 去重、race.updated 按 raceId 去重，多实体交错互不吞噬', () => {
    const resume = new RemoteSessionResume();
    const start = resume.currentCursor();

    resume.recordBroadcast('xagent.tasksChanged', {
      parentSessionId: 'p1',
      tasks: [{ taskId: 't1', status: 'running' }],
    });
    resume.recordBroadcast('xagent.tasksChanged', {
      parentSessionId: 'p2',
      tasks: [{ taskId: 't2', status: 'running' }],
    });
    resume.recordBroadcast('race.updated', { raceId: 'r1', seq: 1 });
    resume.recordBroadcast('race.updated', { raceId: 'r2', seq: 1 });
    resume.recordBroadcast('xagent.tasksChanged', {
      parentSessionId: 'p1',
      tasks: [{ taskId: 't1', status: 'completed' }],
    });
    resume.recordBroadcast('race.updated', { raceId: 'r1', seq: 2 });

    const res = resume.negotiate(start);
    expect(res.status).toBe('replayed');
    expect(res.events).toEqual([
      { method: 'xagent.tasksChanged', params: { parentSessionId: 'p2', tasks: [{ taskId: 't2', status: 'running' }] } },
      { method: 'race.updated', params: { raceId: 'r2', seq: 1 } },
      { method: 'xagent.tasksChanged', params: { parentSessionId: 'p1', tasks: [{ taskId: 't1', status: 'completed' }] } },
      { method: 'race.updated', params: { raceId: 'r1', seq: 2 } },
    ]);
  });

  it('高频 session.stream / session.taskProgress 折叠为单条 session.invalidate 且推进 seq，不挤爆 256 槽环', () => {
    const resume = new RemoteSessionResume();
    resume.recordBroadcast('approval.new', { sessionId: 'other', requestId: 'r0' });
    const atOne = resume.currentCursor();

    for (let i = 0; i < 400; i += 1) {
      resume.recordBroadcast('session.stream', { sessionId: 's1', turnId: 1, append: `chunk-${i}` });
      resume.recordBroadcast('session.taskProgress', { sessionId: 's1', messageId: 'm1', step: i });
    }
    const afterStream = resume.currentCursor();
    expect(afterStream.seq).toBeGreaterThan(atOne.seq);

    // 环没被 400 次流推进挤爆：atOne 仍可回放且只收到 1 条轻量 session.invalidate
    const r1 = resume.negotiate(atOne);
    expect(r1.status).toBe('replayed');
    expect(r1.events).toEqual([{ method: 'session.invalidate', params: { sessionId: 's1' } }]);

    // 即便客户端已持有上一次 invalidate 时的游标，后续 stream 推进 seq 后仍能感知新进展
    const prevSeq = resume.currentCursor();
    resume.recordBroadcast('session.stream', { sessionId: 's1', turnId: 1, append: 'tail' });
    const r2 = resume.negotiate(prevSeq);
    expect(r2.status).toBe('replayed');
    expect(r2.events).toEqual([{ method: 'session.invalidate', params: { sessionId: 's1' } }]);

    // turnEnded 之后新一轮 stream 会新追加 invalidate，不抹掉 turnEnded
    resume.recordBroadcast('session.turnEnded', { sessionId: 's1', turnId: 1 });
    resume.recordBroadcast('session.stream', { sessionId: 's1', turnId: 2, append: 'next-turn' });
    const r3 = resume.negotiate(prevSeq);
    expect(r3.status).toBe('replayed');
    expect(r3.events).toEqual([
      { method: 'session.turnEnded', params: { sessionId: 's1', turnId: 1 } },
      { method: 'session.invalidate', params: { sessionId: 's1' } },
    ]);
  });

  it('超过 256 条 / 总字节上限 / 单条上限 / 10 分钟年龄淘汰时推进 floorSeq，越界游标返回 stale', () => {
    // 1) 条数上限
    let clock = 1_000_000;
    const rCount = new RemoteSessionResume(() => clock);
    const early = rCount.currentCursor(); // seq=0
    for (let i = 0; i < MAX_RESUME_EVENTS; i += 1) {
      rCount.recordBroadcast('approval.new', { requestId: `r-${i}` });
    }
    expect(rCount.negotiate(early).status).toBe('replayed'); // 恰好 256 条仍可回放
    rCount.recordBroadcast('approval.new', { requestId: 'overflow' });
    // 第 1 条 (seq=1) 被淘汰，floorSeq=1；early (seq=0) 变 stale，seq=1 仍可回放 seq>1
    expect(rCount.negotiate(early).status).toBe('stale');
    expect(rCount.negotiate({ hostEpoch: early.hostEpoch, seq: 1 }).status).toBe('replayed');

    // 2) 超大单帧清空缓冲
    const rHuge = new RemoteSessionResume(() => clock);
    const beforeHuge = rHuge.currentCursor();
    rHuge.recordBroadcast('session.updated', { id: 's1', blob: 'x'.repeat(MAX_SINGLE_EVENT_BYTES + 100) });
    expect(rHuge.negotiate(beforeHuge).status).toBe('stale');
    expect(rHuge.negotiate(rHuge.currentCursor()).status).toBe('up-to-date');

    // 3) 总字节上限
    const rBytes = new RemoteSessionResume(() => clock);
    const b0 = rBytes.currentCursor();
    const chunk = 'a'.repeat(40_000);
    const need = Math.ceil(MAX_RESUME_BYTES / 40_000) + 1;
    for (let i = 0; i < need; i += 1) {
      rBytes.recordBroadcast('approval.new', { requestId: `b-${i}`, chunk });
    }
    expect(rBytes.negotiate(b0).status).toBe('stale');

    // 4) 年龄淘汰
    const rAge = new RemoteSessionResume(() => clock);
    const a0 = rAge.currentCursor();
    rAge.recordBroadcast('approval.new', { requestId: 'old' });
    clock += MAX_RESUME_AGE_MS + 1;
    rAge.recordBroadcast('approval.new', { requestId: 'new' });
    expect(rAge.negotiate(a0).status).toBe('stale');
    expect(rAge.negotiate({ hostEpoch: a0.hostEpoch, seq: 1 }).status).toBe('replayed');
  });
});

describe('RemoteSessionResume 后台连接流式抑制与 dirtySessionIds', () => {
  it('hidden=true 仅抑制 session.stream 与 session.taskProgress，并准确累计/清空 dirtySessionIds', () => {
    const resume = new RemoteSessionResume();
    resume.recordBroadcast('session.updated', { id: 's0', status: 'idle' });

    const enter = resume.setConnHidden('r0:c1', true);
    expect(enter).toEqual({
      ok: true,
      hostEpoch: resume.currentCursor().hostEpoch,
      seq: 1,
      dirtySessionIds: [],
    });

    // 关键生命周期事件不被抑制
    expect(resume.shouldSuppressForHiddenConn('r0:c1', 'session.updated', { id: 's1' })).toBe(false);
    expect(resume.shouldSuppressForHiddenConn('r0:c1', 'session.turnEnded', { sessionId: 's1' })).toBe(false);
    expect(resume.shouldSuppressForHiddenConn('r0:c1', 'approval.new', { sessionId: 's1' })).toBe(false);
    expect(resume.shouldSuppressForHiddenConn('r0:c1', 'session.invalidate', { sessionId: 's1' })).toBe(false);

    // 未隐藏连接不被抑制
    expect(resume.shouldSuppressForHiddenConn('r0:c2', 'session.stream', { sessionId: 's1' })).toBe(false);

    // 隐藏连接的高频流式与子代理进度被抑制并去重记录 dirtySessionIds
    expect(resume.shouldSuppressForHiddenConn('r0:c1', 'session.stream', { sessionId: 's1', append: 'a' })).toBe(true);
    expect(resume.shouldSuppressForHiddenConn('r0:c1', 'session.stream', { sessionId: 's1', append: 'b' })).toBe(true);
    expect(resume.shouldSuppressForHiddenConn('r0:c1', 'session.taskProgress', { sessionId: 's2' })).toBe(true);

    const exit = resume.setConnHidden('r0:c1', false);
    expect(exit.ok).toBe(true);
    expect(exit.dirtySessionIds.sort()).toEqual(['s1', 's2']);

    // 恢复可见后不再抑制且 dirtySessionIds 已清空
    expect(resume.shouldSuppressForHiddenConn('r0:c1', 'session.stream', { sessionId: 's1' })).toBe(false);
    expect(resume.setConnHidden('r0:c1', false).dirtySessionIds).toEqual([]);
  });

  it('clearConn 释放断开连接的隐藏标记', () => {
    const resume = new RemoteSessionResume();
    resume.setConnHidden('r0:c1', true);
    expect(resume.shouldSuppressForHiddenConn('r0:c1', 'session.stream', { sessionId: 's1' })).toBe(true);
    resume.clearConn('r0:c1');
    expect(resume.shouldSuppressForHiddenConn('r0:c1', 'session.stream', { sessionId: 's1' })).toBe(false);
  });
});

describe('RemoteSessionResume 跨端契约统一真源与 sync 元数据保留', () => {
  it('按 parentSessionId / raceId / (sessionId,kind) 保真多实体最新帧，approval.resolved 覆盖配对 approval.new', () => {
    const resume = new RemoteSessionResume();
    const c0 = resume.currentCursor();

    resume.recordBroadcast(
      'xagent.tasksChanged',
      { parentSessionId: 'p1', tasks: [{ taskId: 't1', status: 'running' }] },
      { lane: 'xagent', producerEpoch: c0.hostEpoch, revision: 1, key: 'p1' },
    );
    resume.recordBroadcast(
      'xagent.tasksChanged',
      { parentSessionId: 'p2', tasks: [{ taskId: 't2', status: 'completed' }] },
      { lane: 'xagent', producerEpoch: c0.hostEpoch, revision: 2, key: 'p2' },
    );
    resume.recordBroadcast('race.updated', { raceId: 'r1', revision: 1 });
    resume.recordBroadcast('race.updated', { raceId: 'r2', revision: 1 });
    resume.recordBroadcast('approval.new', { sessionId: 's1', requestId: 'req-1' });
    resume.recordBroadcast(
      'approval.resolved',
      { sessionId: 's1', requestId: 'req-1', decision: 'allow' },
      { lane: 'approvals', producerEpoch: c0.hostEpoch, revision: 3, key: 's1\nreq-1' },
    );
    resume.recordBroadcast('session.toolActivity', { sessionId: 's1', kind: 'browser', acting: true, running: 1 });
    resume.recordBroadcast('session.toolActivity', { sessionId: 's1', kind: 'computer', acting: true, running: 1 });

    const res = resume.negotiate(c0);
    expect(res.status).toBe('replayed');
    if (res.status !== 'replayed' || !res.events) return;

    expect(res.events).toHaveLength(7);
    const xagents = res.events.filter((e) => e.method === 'xagent.tasksChanged');
    expect(xagents.map((e) => (e.params as { parentSessionId: string }).parentSessionId)).toEqual(['p1', 'p2']);
    expect(xagents[1]?.sync).toEqual({ lane: 'xagent', producerEpoch: c0.hostEpoch, revision: 2, key: 'p2' });

    const races = res.events.filter((e) => e.method === 'race.updated');
    expect(races.map((e) => (e.params as { raceId: string }).raceId)).toEqual(['r1', 'r2']);

    const approvals = res.events.filter((e) => e.method.startsWith('approval.'));
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.method).toBe('approval.resolved');
    expect(approvals[0]?.sync?.revision).toBe(3);

    const tools = res.events.filter((e) => e.method === 'session.toolActivity');
    expect(tools.map((e) => (e.params as { kind: string }).kind)).toEqual(['browser', 'computer']);
  });

  it('终态 session.taskProgress 剥离大 transcript 入回放环（不触发 128KiB 清环）、同卡去重且保留 session.invalidate', () => {
    const resume = new RemoteSessionResume();
    const start = resume.currentCursor();

    // 非终态（含 running）仍只折叠为 session.invalidate
    resume.recordBroadcast('session.taskProgress', { sessionId: 's1', messageId: 'm1', status: 'in_progress', line: 'step 1' });
    resume.recordBroadcast('session.taskProgress', { sessionId: 's1', messageId: 'm1', status: 'running', line: 'step 2' });
    // 终态携带 200 KiB 大 transcript：整字段剥离后轻量入环，绝不清空回放环
    resume.recordBroadcast('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm1',
      status: 'completed',
      durationMs: 1000,
      transcript: [{ seq: 1, kind: 'text', text: 'x'.repeat(200_000), ts: 1 }],
    });
    // 同卡二次终态更新 + 第二张独立卡终态
    resume.recordBroadcast('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm1',
      status: 'completed',
      durationMs: 2000,
      subagent: { stats: { totalToolUseCount: 115 } },
    });
    resume.recordBroadcast('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm2',
      status: 'failed',
      durationMs: 500,
    });

    const res = resume.negotiate(start);
    expect(res.status).toBe('replayed');
    if (res.status !== 'replayed' || !res.events) return;
    expect(res.events).toEqual([
      {
        method: 'session.taskProgress',
        params: {
          sessionId: 's1',
          messageId: 'm1',
          status: 'completed',
          durationMs: 2000,
          subagent: { stats: { totalToolUseCount: 115 } },
        },
      },
      { method: 'session.invalidate', params: { sessionId: 's1' } },
      {
        method: 'session.taskProgress',
        params: {
          sessionId: 's1',
          messageId: 'm2',
          status: 'failed',
          durationMs: 500,
        },
      },
    ]);
  });

  it('hidden 连接放行轻量终态 session.taskProgress 但仍登记 dirtySessionIds；超 16KiB 重型终态与运行态继续抑制', () => {
    const resume = new RemoteSessionResume();
    resume.setConnHidden('r0:c1', true);

    // 轻量终态：放行（return false），但必须记录 dirtySessionIds 保证回前台拉权威快照
    expect(
      resume.shouldSuppressForHiddenConn('r0:c1', 'session.taskProgress', {
        sessionId: 's-compact',
        messageId: 'm1',
        status: 'completed',
        durationMs: 900,
      }),
    ).toBe(false);
    // 重型终态（>16 KiB transcript）：仍抑制防慢消费者积压，同时记 dirty
    expect(
      resume.shouldSuppressForHiddenConn('r0:c1', 'session.taskProgress', {
        sessionId: 's-heavy',
        messageId: 'm2',
        status: 'completed',
        transcript: [{ seq: 1, kind: 'text', text: 'y'.repeat(20_000), ts: 1 }],
      }),
    ).toBe(true);
    // 非终态 running / in_progress：继续抑制
    expect(
      resume.shouldSuppressForHiddenConn('r0:c1', 'session.taskProgress', {
        sessionId: 's-running',
        messageId: 'm3',
        status: 'running',
      }),
    ).toBe(true);

    const exit = resume.setConnHidden('r0:c1', false);
    expect(exit.dirtySessionIds.sort()).toEqual(['s-compact', 's-heavy', 's-running']);
  });

  it('同卡重开（Wave 2 / runEpoch 重试）驱逐回放环内已过时的 Wave 1 终态条目，不影响其他卡片', () => {
    const resume = new RemoteSessionResume();
    const start = resume.currentCursor();

    resume.recordBroadcast('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm-reopen',
      status: 'completed',
      wave: 1,
    });
    const afterWave1 = resume.currentCursor();
    resume.recordBroadcast('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm-other',
      status: 'completed',
    });
    // m-reopen 进入 Wave 2 运行态：必须从环中驱逐较早的 Wave 1 completed
    resume.recordBroadcast('session.taskProgress', {
      sessionId: 's1',
      messageId: 'm-reopen',
      status: 'in_progress',
      wave: 2,
    });

    const res = resume.negotiate(start);
    expect(res.status).toBe('replayed');
    if (res.status !== 'replayed' || !res.events) return;
    expect(res.events).toEqual([
      { method: 'session.taskProgress', params: { sessionId: 's1', messageId: 'm-other', status: 'completed' } },
      { method: 'session.invalidate', params: { sessionId: 's1' } },
    ]);

    // 从 Wave 1 完成瞬间游标断线重连：环内 seq 存在被驱逐空洞时仍必须连续返回 replayed 而非 stale
    const resAfterW1 = resume.negotiate(afterWave1);
    expect(resAfterW1.status).toBe('replayed');
    if (resAfterW1.status !== 'replayed' || !resAfterW1.events) return;
    expect(resAfterW1.events).toEqual([
      { method: 'session.taskProgress', params: { sessionId: 's1', messageId: 'm-other', status: 'completed' } },
      { method: 'session.invalidate', params: { sessionId: 's1' } },
    ]);
  });
});
