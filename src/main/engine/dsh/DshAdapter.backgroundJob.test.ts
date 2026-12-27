/**
 * dsh 通用后台作业（`job/*`）生命周期回归 —— 帧形取自 0.4.0-rc.1 实机录制的
 * bash `run_in_background: true` 会话（`job/registered` kind:'bash' → tool/result 回执
 * `started background job <id>` → `job/settled` → `tool-jobs` 结算通知），经
 * `normalizeFollowItem` 归一化后直灌适配器（与 DshAdapter.workflow.test.ts 同设施）。
 *
 * 上游 0.4.0 移除 workflow 工具后，后台任务只能走这条通用 job 通道，钉住：
 *  ① bash 作业入账（kind=shell、标题取命令行）与计数账本同批；
 *  ② 终态词表 completed/killed/failed 的映射，重复结算幂等；
 *  ③ `kind === 'workflow'` 的历史 job 帧不重复入账（旧记录由 tool-workflow/* 权威驱动）；
 *  ④ `job/settled` 缺失时 `tool-jobs` 通知独立收卡；
 *  ⑤ 畸形帧（缺 jobId）归 unknown，不凭空入账。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import { dshJobTerminalStatus } from './DshJobRuntime';
import { normalizeFollowItem } from './protocol';
import { FakeDshHost, dshAdapterSeam } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

function wire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

const adapters: DshAdapter[] = [];

function makeAdapter(): { events: EngineEvent[]; feed: (frame: Record<string, unknown>) => void } {
  const events: EngineEvent[] = [];
  vi.stubGlobal('fetch', async () =>
    new Response(
      JSON.stringify({
        type: 'server-response',
        rpcId: 'x',
        result: { ok: false, error: { code: 'not-found', message: 'no such session' } },
      }),
      { status: 200 },
    ),
  );
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    new FakeDshHost(),
    (e) => events.push(e),
  );
  adapters.push(adapter);
  const seam = dshAdapterSeam(adapter);
  return {
    events,
    feed: (frame) => {
      const evt = normalizeFollowItem('ses1', frame);
      if (evt) seam.onEvent(evt);
    },
  };
}

const upserts = (events: EngineEvent[]) =>
  events.filter(
    (e): e is Extract<EngineEvent, { type: 'background.task.upsert' }> => e.type === 'background.task.upsert',
  );
const settles = (events: EngineEvent[]) =>
  events.filter(
    (e): e is Extract<EngineEvent, { type: 'background.task.settled' }> => e.type === 'background.task.settled',
  );
const statuses = (events: EngineEvent[]) =>
  events.filter(
    (e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status',
  );

const BG_LABEL = 'sleep 5; echo WIRE_BG_DONE';

function bashCall(seq: number, callId: string): Record<string, unknown> {
  return wire('tool/call', seq, {
    turn: 1, step: 1, callId, name: 'bash',
    arguments: JSON.stringify({ command: BG_LABEL, run_in_background: true }),
  });
}

function jobRegistered(seq: number, jobId: string, kind = 'bash', callId = 'call-bg'): Record<string, unknown> {
  return wire('job/registered', seq, {
    jobId, owner: 'ses1', kind, label: BG_LABEL, startedAt: seq,
    toolCall: { callId, rootCallId: callId },
  });
}

function jobSettled(seq: number, jobId: string, status: string, kind = 'bash'): Record<string, unknown> {
  return wire('job/settled', seq, {
    jobId, owner: 'ses1', kind, label: BG_LABEL, startedAt: 1,
    toolCall: { callId: 'call-bg', rootCallId: 'call-bg' },
    finishedAt: seq, status, cause: 'producer', producerReported: true, detail: 'exit code: 0',
  });
}

function resultFrame(seq: number, callId: string, text: string): Record<string, unknown> {
  return wire('tool/result', seq, {
    turn: 1, step: 1,
    message: {
      id: `res-${seq}`, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId,
      content: [{ type: 'text', text }], isError: false,
    },
  });
}

function jobsNotice(seq: number, jobId: string, status = 'completed'): Record<string, unknown> {
  return wire('user/message', seq, {
    content: [{
      type: 'text',
      text: `background job ${jobId} (bash: ${BG_LABEL}) finished [status: ${status}, exit code: 0]. Output:\nWIRE_BG_DONE`,
    }],
    source: { kind: 'tool-jobs', form: 'notice', summary: `bash ${BG_LABEL} [status: ${status}, exit code: 0]` },
    role: 'user',
    id: `notice-${seq}`,
  });
}

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
  vi.unstubAllGlobals();
});

describe('dsh 通用后台作业生命周期', () => {
  it('bash 作业：登记入账（kind=shell）→ 计数同批 → job/settled 收卡，通知重复结算幂等', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(bashCall(2, 'call-bg'));
    h.feed(jobRegistered(3, 'bash-j1'));
    expect(upserts(h.events).map((e) => e.task)).toMatchObject([
      { id: 'dsh:job:bash-j1', engine: 'dsh', kind: 'shell', status: 'running', title: BG_LABEL },
    ]);
    expect(statuses(h.events).map((e) => [e.change, e.alive])).toEqual([['started', 1]]);

    h.feed(resultFrame(4, 'call-bg', 'started background job bash-j1'));
    h.feed(wire('turn/end', 5, { turn: 1, reason: { kind: 'completed' } }));
    h.feed(jobSettled(6, 'bash-j1', 'completed'));
    expect(settles(h.events)).toMatchObject([{ taskId: 'dsh:job:bash-j1', status: 'completed' }]);
    expect(statuses(h.events).map((e) => [e.change, e.alive])).toEqual([
      ['started', 1],
      ['terminated', 0],
    ]);

    // 同一作业的 tool-jobs 通知随后到达：不得凭空补第二条终态。
    h.feed(jobsNotice(7, 'bash-j1'));
    expect(settles(h.events)).toHaveLength(1);
  });

  it('终态词表：killed → canceled，failed → failed；job/settled 缺失时通知独立收卡', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(jobRegistered(2, 'bash-k1'));
    h.feed(jobRegistered(3, 'bash-f1'));
    expect(upserts(h.events)).toHaveLength(2);

    h.feed(jobSettled(4, 'bash-k1', 'killed'));
    expect(settles(h.events)).toMatchObject([{ taskId: 'dsh:job:bash-k1', status: 'canceled' }]);

    h.feed(jobsNotice(5, 'bash-f1', 'failed'));
    expect(settles(h.events)).toMatchObject([
      { taskId: 'dsh:job:bash-k1', status: 'canceled' },
      { taskId: 'dsh:job:bash-f1', status: 'failed' },
    ]);
    expect(statuses(h.events).at(-1)).toMatchObject({ change: 'terminated', alive: 0 });
  });

  it("workflow / subagent 类 job 帧不重复入账（分别由 tool-workflow/* 与子代理运行时驱动）", () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(jobRegistered(2, 'workflow-r1', 'workflow'));
    h.feed(jobRegistered(3, 'subagent-j1', 'subagent'));
    expect(upserts(h.events)).toHaveLength(0);
    expect(statuses(h.events)).toHaveLength(0);
    h.feed(jobSettled(4, 'workflow-r1', 'completed', 'workflow'));
    h.feed(jobSettled(5, 'subagent-j1', 'completed', 'subagent'));
    expect(settles(h.events)).toHaveLength(0);
  });

  it('畸形 job/registered（缺 jobId）归 unknown，不凭空入账', () => {
    expect(normalizeFollowItem('ses1', wire('job/registered', 2, { kind: 'bash' }))).toMatchObject({
      kind: 'unknown',
      frameType: 'event:job/registered:no-jobId',
    });
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(wire('job/registered', 2, { kind: 'bash' }));
    expect(upserts(h.events)).toHaveLength(0);
    expect(statuses(h.events)).toHaveLength(0);
  });

  it('终态词表映射：completed/killed/failed 直译，未识别的未来词如实标 lost', () => {
    expect(dshJobTerminalStatus('completed')).toBe('completed');
    expect(dshJobTerminalStatus('killed')).toBe('canceled');
    expect(dshJobTerminalStatus('failed')).toBe('failed');
    expect(dshJobTerminalStatus('some-future-status')).toBe('lost');
    expect(dshJobTerminalStatus(undefined)).toBe('lost');
  });
});
