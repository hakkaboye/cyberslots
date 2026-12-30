import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';

import type { AdapterFactoryContext } from '../engine/session/sessionTypes';
import { clearRaceScripts, inferHarnessRaceRole, registerRaceScriptPayload } from './raceScript';
import { createScriptedHarnessAdapter } from './scriptedAdapter';

let cwd = '';
let events: EngineEvent[] = [];
let ctx: AdapterFactoryContext;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'cs-scripted-adapter-'));
  events = [];
  ctx = {
    meta: {
      id: 'session-1',
      engine: 'kimi',
      title: 'Harness',
      cwd,
      chatMode: 'work',
      modelId: 'synthetic',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
    },
    sink: (event) => events.push(event),
    adapterEpoch: 1,
  };
});

afterEach(() => {
  clearRaceScripts();
  rmSync(cwd, { recursive: true, force: true });
});

describe('ScriptedHarnessAdapter', () => {
  it('确定性完成 prompt 并显式声明统计行', async () => {
    const adapter = createScriptedHarnessAdapter(ctx);
    await expect(adapter.start()).resolves.toEqual({ engineSessionId: 'harness-kimi-session-1' });
    await adapter.prompt('hello');
    expect(events.map((event) => event.type)).toEqual(['turn.started', 'session.status', 'text.delta', 'turn.ended', 'session.status']);
    expect(events.find((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn', showStats: true });
  });

  it('WRITE 真实写入沙盒并拒绝路径逃逸', async () => {
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt('WRITE:notes/a.txt:payload');
    expect(readFileSync(join(cwd, 'notes', 'a.txt'), 'utf8')).toBe('payload');
    expect(events.some((event) => event.type === 'tool.upsert')).toBe(true);
    await adapter.prompt('WRITE:../escape.txt:no');
    expect(events.some((event) => event.type === 'error' && event.message.includes('escaped'))).toBe(true);
    expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
  });

  it('工作区事实前缀不会吞掉 WRITE 与 REPLAY 脚本指令', async () => {
    const adapter = createScriptedHarnessAdapter(ctx);
    const prefix = '【会话工作区事实】本会话绑定 2 个工作区根目录\n- /sandbox/a\n- /sandbox/b';
    await adapter.prompt(`${prefix}\n\nWRITE:prefixed.txt:payload`);
    expect(readFileSync(join(cwd, 'prefixed.txt'), 'utf8')).toBe('payload');
    expect(events.some((event) => event.type === 'tool.upsert' && event.toolName === 'write')).toBe(true);
    const fixture = join(cwd, 'prefixed-replay.json');
    writeFileSync(fixture, JSON.stringify({
      events: [
        { type: 'turn.started' },
        {
          type: 'permission.request',
          title: 'ExitPlanMode',
          body: '计划评审正文内容',
          planReview: true,
          planReviewIntent: true,
          options: [],
        },
        { type: 'turn.ended', stopReason: 'end_turn' },
      ],
    }));
    events = [];
    await adapter.prompt(`${prefix}\n\nREPLAY:${fixture}`);
    expect(events.some((event) => event.type === 'session.status' && event.status === 'awaiting')).toBe(true);
    expect(events.findIndex((event) => event.type === 'session.status' && event.status === 'awaiting')).toBeLessThan(
      events.findIndex((event) => event.type === 'permission.request'),
    );
    expect(
      events.some(
        (event) =>
          event.type === 'permission.request' &&
          event.planReview === true &&
          event.planReviewIntent === true &&
          event.body === '计划评审正文内容',
      ),
    ).toBe(true);
  });

  it('SideChat 具备只读证明且 WRITE 不产生磁盘写入', async () => {
    ctx.meta.sidechat = true;
    const adapter = createScriptedHarnessAdapter(ctx);
    await expect(adapter.assertReadOnlyEnforced?.()).resolves.toMatchObject({ active: false, detail: 'not-live' });
    await adapter.start();
    await expect(adapter.assertReadOnlyEnforced?.()).resolves.toMatchObject({
      enforcement: 'approval-veto',
      active: true,
      toolMode: 'tools-disabled',
    });
    await adapter.prompt('WRITE:forbidden.txt:no');
    expect(existsSync(join(cwd, 'forbidden.txt'))).toBe(false);
    expect(events.some((event) => event.type === 'error' && event.message.includes('read-only sidechat'))).toBe(true);
    expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
    await adapter.dispose();
    await expect(adapter.assertReadOnlyEnforced?.()).resolves.toMatchObject({ active: false, detail: 'not-live' });
  });

  it('specDistill 只读会话具备只读证明且 WRITE 不产生磁盘写入', async () => {
    ctx.meta.derivedKind = 'specDistill';
    const adapter = createScriptedHarnessAdapter(ctx);
    await expect(adapter.assertReadOnlyEnforced?.()).resolves.toMatchObject({ active: false, detail: 'not-live' });
    await adapter.start();
    await expect(adapter.assertReadOnlyEnforced?.()).resolves.toMatchObject({
      enforcement: 'approval-veto',
      active: true,
      toolMode: 'tools-disabled',
    });
    await adapter.prompt('WRITE:forbidden-distill.txt:no');
    expect(existsSync(join(cwd, 'forbidden-distill.txt'))).toBe(false);
    expect(events.some((event) => event.type === 'error' && event.message.includes('read-only session'))).toBe(true);
    expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
    await adapter.dispose();
  });

  it('HANG 不伪造 turn.ended，cancel 才按中断结算', async () => {
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt('HANG forever');
    expect(events.some((event) => event.type === 'turn.ended')).toBe(false);
    await adapter.cancel();
    expect(events.find((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'cancelled' });
  });

  it('REPLAY 拒绝沙盒外文件且不回显内容，失败回合仍收尾', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'cs-scripted-parent-'));
    try {
      const outside = join(parent, 'outside-secret.json');
      writeFileSync(outside, 'SENTINEL-NOT-JSON');
      const adapter = createScriptedHarnessAdapter(ctx);
      await adapter.prompt(`REPLAY:${outside}`);
      const error = events.find((event) => event.type === 'error');
      expect(error?.message).toContain('outside the session sandbox');
      expect(error?.message).not.toContain('SENTINEL');
      expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('REPLAY 校验形状与终止事件，归一当前 turnId 并过滤启动 status', async () => {
    const fixture = join(cwd, 'replay.json');
    writeFileSync(
      fixture,
      JSON.stringify({
        events: [
          { type: 'session.status', status: 'starting' },
          { type: 'turn.started', turnId: 9 },
          { type: 'text.delta', turnId: 9, text: 'replayed' },
          { type: 'turn.ended', turnId: 9, stopReason: 'end_turn' },
        ],
      }),
    );
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.start();
    await adapter.prompt(`REPLAY:${fixture}`);
    expect(events.map((event) => event.type)).toEqual([
      'turn.started',
      'session.status',
      'text.delta',
      'turn.ended',
      'session.status',
    ]);
    expect(events[2]).toMatchObject({ type: 'text.delta', turnId: 1, text: 'replayed' });
    expect(events[3]).toMatchObject({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });

    for (const invalid of [
      JSON.stringify({ events: [] }),
      JSON.stringify({ events: [{ type: 1 }] }),
      JSON.stringify({ events: [{ type: 'text.delta', turnId: 1, text: 'never ends' }] }),
      JSON.stringify({ nope: true }),
      '{not-json',
    ]) {
      events = [];
      writeFileSync(fixture, invalid);
      await adapter.prompt(`REPLAY:${fixture}`);
      expect(events.some((event) => event.type === 'error')).toBe(true);
      expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
    }
  });

  it('REPLAY 取消/新 prompt 清理旧回放，合成 ID 跨回合不复用', async () => {
    const fixture = join(cwd, 'question.json');
    writeFileSync(
      fixture,
      JSON.stringify({
        events: [
          { type: 'turn.started', turnId: 1 },
          { type: 'permission.request', optionIds: ['allow', 'deny'] },
          { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
        ],
      }),
    );
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt(`REPLAY:${fixture}`);
    const request = events.find((event) => event.type === 'permission.request');
    expect(request?.type === 'permission.request' && request.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    await adapter.cancel();
    expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'cancelled' });
    events = [];
    await adapter.prompt('WRITE:a.txt:one');
    await adapter.prompt('WRITE:b.txt:two');
    const ids = events.filter((event) => event.type === 'tool.upsert').map((event) => event.toolCallId);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => !id?.includes('session-1-1') || id.startsWith('harness-write-'))).toBe(true);
  });

  it('REPLAY 丢弃危险 session.meta 字段与嵌套路径，不接受未知事件类型', async () => {
    const fixture = join(cwd, 'unsafe.json');
    writeFileSync(
      fixture,
      JSON.stringify({
        events: [
          { type: 'turn.started', turnId: 1 },
          { type: 'session.meta', patch: { cwd: '/etc', worktree: { path: '/tmp' }, title: 'safe' } },
          { type: 'session.meta', patch: { cwd: '/etc' } },
          {
            type: 'tool.upsert',
            turnId: 1,
            toolName: 'workflow',
            status: 'completed',
            content: { workflow: { transcriptDir: '/etc', nested: { transcriptDir: '/root' } } },
          },
          { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
        ],
      }),
    );
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt(`REPLAY:${fixture}`);
    const metaEvents = events.filter((event) => event.type === 'session.meta');
    expect(metaEvents).toHaveLength(1);
    expect(metaEvents[0]).toMatchObject({ type: 'session.meta', patch: { title: 'safe' } });
    const tool = events.find((event) => event.type === 'tool.upsert');
    expect(tool?.type === 'tool.upsert' && JSON.stringify(tool.content)).not.toContain('/etc');
    expect(tool?.type === 'tool.upsert' && JSON.stringify(tool.content)).not.toContain('/root');

    for (const invalid of [
      JSON.stringify({ events: [{ type: 'turn.started' }, { type: 'evil.event' }, { type: 'turn.ended' }] }),
      JSON.stringify({ events: [{ type: 'turn.started' }, { type: 'text.delta', text: 1 }, { type: 'turn.ended' }] }),
      JSON.stringify({ events: [{ type: 'turn.started' }, { type: 'session.status' }, { type: 'turn.ended' }] }),
    ]) {
      events = [];
      writeFileSync(fixture, invalid);
      await adapter.prompt(`REPLAY:${fixture}`);
      expect(events.some((event) => event.type === 'error')).toBe(true);
      expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'error' });
    }
  });

  it('REPLAY 保留 permission options 的 kind，并顺序回放多个 turn 与 permission', async () => {
    const fixture = join(cwd, 'multi.json');
    writeFileSync(
      fixture,
      JSON.stringify({
        events: [
          { type: 'turn.started', turnId: 1 },
          {
            type: 'permission.request',
            isQuestion: true,
            multiSelect: true,
            options: [
              { optionId: 'a', kind: 'allow_always', name: 'Always' },
              { optionId: 'b', kind: 'reject_once' },
            ],
          },
          { type: 'permission.resolved', optionId: 'a' },
          { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
          { type: 'session.status', status: 'idle' },
          { type: 'turn.started', turnId: 2 },
          { type: 'text.delta', turnId: 2, text: 'second' },
          { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' },
          { type: 'session.status', status: 'idle' },
        ],
      }),
    );
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt(`REPLAY:${fixture}`);
    const request = events.find((event) => event.type === 'permission.request');
    expect(request?.type === 'permission.request' && request.options).toMatchObject([
      { optionId: 'a', kind: 'allow_always', name: 'Always' },
      { optionId: 'b', kind: 'reject_once', name: 'b' },
    ]);
    expect(request?.type === 'permission.request' && request.multiSelect).toBe(true);
    const requestId = request?.type === 'permission.request' ? request.requestId : '';
    await adapter.answerPermission(requestId, 'a');
    expect(events.filter((event) => event.type === 'turn.ended')).toMatchObject([
      { turnId: 1, stopReason: 'end_turn' },
      { turnId: 2, stopReason: 'end_turn' },
    ]);
    expect(events.filter((event) => event.type === 'text.delta')).toMatchObject([{ turnId: 2, text: 'second' }]);
  });

  it('REPLAY 跳过归一化摘要里不完整的 background 事件，避免破坏台账', async () => {
    const fixture = join(cwd, 'bg.json');
    writeFileSync(
      fixture,
      JSON.stringify({
        events: [
          { type: 'turn.started', turnId: 1 },
          { type: 'background.status' },
          { type: 'background.task.upsert' },
          { type: 'text.delta', turnId: 1, text: 'ok' },
          { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
        ],
      }),
    );
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt(`REPLAY:${fixture}`);
    expect(events.some((event) => event.type === 'background.status')).toBe(false);
    expect(events.some((event) => event.type === 'background.task.upsert')).toBe(false);
    expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
  });

  it('重启后局部序号从 1 起，由 SessionManager 的 turnIdBase 续号', async () => {
    ctx.startupFacts = { hasHistory: true, maxTurnId: 41 };
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt('next');
    expect(events[0]).toMatchObject({ type: 'turn.started', turnId: 1 });
  });

  it('inferHarnessRaceRole 准确识别中英文与多路审计角色标题', () => {
    expect(inferHarnessRaceRole('🏇A · task')).toBe('racerA');
    expect(inferHarnessRaceRole('⚖裁判 · task')).toBe('judge');
    expect(inferHarnessRaceRole('🔨Build · task')).toBe('builder');
    expect(inferHarnessRaceRole('🛡审计 · task')).toBe('auditor');
    expect(inferHarnessRaceRole('🛡审计2 · task')).toBe('auditor2');
    expect(inferHarnessRaceRole('🛡Audit 3 · task')).toBe('auditor3');
    expect(inferHarnessRaceRole('🔍初审 · task')).toBe('preJudge');
    expect(inferHarnessRaceRole('普通会话')).toBeUndefined();
  });

  it('raceScript 按 sessionId > raceId:role > role FIFO 消费，且不影响普通会话', async () => {
    registerRaceScriptPayload({
      rules: [
        { role: 'auditor2', steps: [{ kind: 'text', text: 'role-fallback' }] },
        { raceId: 'r-1', role: 'auditor2', steps: [{ kind: 'error', message: 'slot2-boom' }, { kind: 'text', text: 'VERDICT: PASS' }] },
        { sessionId: 'session-1', steps: [{ kind: 'write', path: 'impl.txt', content: 'done', text: 'wrote impl' }] },
      ],
    });

    // 非赛马会话忽略剧本队列。
    const normalAdapter = createScriptedHarnessAdapter(ctx);
    await normalAdapter.prompt('hello');
    expect(events.find((event) => event.type === 'text.delta')).toMatchObject({ text: 'Harness reply: hello' });
    expect(existsSync(join(cwd, 'impl.txt'))).toBe(false);

    // sessionId 优先于 raceId:role 与 role。
    events = [];
    ctx.meta.raceId = 'r-1';
    ctx.meta.title = '🛡审计2 · demo';
    const raceAdapter = createScriptedHarnessAdapter(ctx);
    await raceAdapter.prompt('turn 1');
    expect(readFileSync(join(cwd, 'impl.txt'), 'utf8')).toBe('done');
    expect(events.find((event) => event.type === 'text.delta')).toMatchObject({ text: 'wrote impl' });

    events = [];
    await raceAdapter.prompt('turn 2');
    expect(events.find((event) => event.type === 'error')).toMatchObject({ message: 'slot2-boom' });

    events = [];
    await raceAdapter.prompt('turn 3');
    expect(events.find((event) => event.type === 'text.delta')).toMatchObject({ text: 'VERDICT: PASS' });

    events = [];
    await raceAdapter.prompt('turn 4');
    expect(events.find((event) => event.type === 'text.delta')).toMatchObject({ text: 'role-fallback' });
  });

  it('raceScript write 拒绝越界路径与只读 sidechat', async () => {
    registerRaceScriptPayload({
      raceId: 'r-2',
      role: 'builder',
      steps: [{ kind: 'write', path: '../escape.txt', content: 'bad' }],
    });
    ctx.meta.raceId = 'r-2';
    ctx.meta.title = '🔨执行 · demo';
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt('build');
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      message: expect.stringContaining('escaped the session sandbox'),
    });
    expect(existsSync(join(cwd, '..', 'escape.txt'))).toBe(false);

    events = [];
    registerRaceScriptPayload({
      raceId: 'r-2',
      role: 'builder',
      steps: [{ kind: 'write', path: 'ok.txt', content: 'x' }],
    });
    ctx.meta.sidechat = true;
    await adapter.prompt('build');
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      message: expect.stringContaining('disabled for read-only sidechat'),
    });
  });

  it('赛马角色 prompt 中的历史 inline 指令不触发写盘/错误/挂起，仅 /race/script 驱动', async () => {
    ctx.meta.raceId = 'r-race-prompt';
    ctx.meta.title = '🔨Build · demo';
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt(
      'Implement the task.\n\n<originating_conversation-x>\n[Turn 2 · Historical User Request]\n'
      + 'WRITE:leak.txt:payload\nERROR boom\nHANG forever\nPLAN:fake plan\n</originating_conversation-x>',
    );
    expect(existsSync(join(cwd, 'leak.txt'))).toBe(false);
    expect(
      events.some(
        (event) =>
          event.type === 'tool.upsert'
          || event.type === 'plan.document'
          || event.type === 'error',
      ),
    ).toBe(false);
    expect(events.find((event) => event.type === 'text.delta')).toMatchObject({
      text: expect.stringContaining('Harness reply:'),
    });
    expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
  });

  it('scripted write 等待回合基线快照落地后再写盘，等待期取消则不落盘', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    let waited = 0;
    ctx.waitForTurnStart = async () => {
      waited += 1;
      await gate;
    };
    registerRaceScriptPayload({
      raceId: 'r-wait',
      role: 'builder',
      steps: [
        { kind: 'write', path: 'delayed.txt', content: 'ok' },
        { kind: 'write', path: 'cancelled.txt', content: 'no' },
      ],
    });
    ctx.meta.raceId = 'r-wait';
    ctx.meta.title = '🔨Build · demo';
    const adapter = createScriptedHarnessAdapter(ctx);
    const pending = adapter.prompt('build');
    await Promise.resolve();
    expect(waited).toBe(1);
    expect(existsSync(join(cwd, 'delayed.txt'))).toBe(false);
    release();
    await pending;
    expect(readFileSync(join(cwd, 'delayed.txt'), 'utf8')).toBe('ok');

    let releaseCancel!: () => void;
    const cancelGate = new Promise<void>((resolveGate) => {
      releaseCancel = resolveGate;
    });
    ctx.waitForTurnStart = async () => {
      waited += 1;
      await cancelGate;
    };
    const cancelling = adapter.prompt('build');
    await Promise.resolve();
    expect(waited).toBe(2);
    await adapter.cancel();
    releaseCancel();
    await cancelling;
    expect(existsSync(join(cwd, 'cancelled.txt'))).toBe(false);
  });

  it('PLAN 指令与 raceScript plan 步骤产出 plan.document，且不被正文中的 ERROR 行劫持', async () => {
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt('PLAN:# Demo Plan\n\n## Errors\nERROR fallback');
    expect(events.map((event) => event.type)).toEqual(['turn.started', 'session.status', 'plan.document', 'turn.ended', 'session.status']);
    expect(events.find((event) => event.type === 'plan.document')).toMatchObject({
      turnId: 1,
      text: '# Demo Plan\n\n## Errors\nERROR fallback',
    });
    expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });

    events = [];
    await adapter.prompt('PLAN:   ');
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      message: expect.stringContaining('non-empty plan text'),
    });

    events = [];
    await adapter.prompt('Plan: ordinary prose stays normal text');
    expect(events.some((event) => event.type === 'plan.document')).toBe(false);
    expect(events.find((event) => event.type === 'text.delta')).toMatchObject({
      text: 'Harness reply: Plan: ordinary prose stays normal text',
    });

    events = [];
    registerRaceScriptPayload({
      raceId: 'r-plan',
      role: 'racerA',
      steps: [{ kind: 'plan', text: '# Racer A Plan\n\n- Step 1' }],
    });
    ctx.meta.raceId = 'r-plan';
    ctx.meta.title = '🏇A · demo';
    const raceAdapter = createScriptedHarnessAdapter(ctx);
    await raceAdapter.prompt('draft a plan');
    expect(events.find((event) => event.type === 'plan.document')).toMatchObject({
      text: '# Racer A Plan\n\n- Step 1',
    });
    expect(events.findLast((event) => event.type === 'turn.ended')).toMatchObject({ stopReason: 'end_turn' });
  });

  it('REPLAY 支持 plan.document 事件（含可选 questionRequestId）并拒绝缺 text 的坏帧', async () => {
    const fixture = join(cwd, 'plan-replay.json');
    writeFileSync(
      fixture,
      JSON.stringify({
        events: [
          { type: 'turn.started', turnId: 1 },
          { type: 'plan.document', turnId: 1, text: '# Replay Plan', questionRequestId: 'q-plan-1' },
          { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
        ],
      }),
    );
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt(`REPLAY:${fixture}`);
    expect(events.find((event) => event.type === 'plan.document')).toMatchObject({
      turnId: 1,
      text: '# Replay Plan',
      questionRequestId: 'q-plan-1',
    });

    const badFixture = join(cwd, 'bad-plan-replay.json');
    writeFileSync(
      badFixture,
      JSON.stringify({
        events: [
          { type: 'turn.started', turnId: 1 },
          { type: 'plan.document', turnId: 1 },
          { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
        ],
      }),
    );
    events = [];
    await adapter.prompt(`REPLAY:${badFixture}`);
    expect(events.find((event) => event.type === 'error')).toMatchObject({
      message: expect.stringContaining('no text payload'),
    });
  });

  it('REPLAY 同回合按 toolName 复用 toolCallId，空补丁沿用上一张卡且跨回合隔离', async () => {
    const fixture = join(cwd, 'tool-reuse.json');
    writeFileSync(
      fixture,
      JSON.stringify({
        events: [
          { type: 'turn.started', turnId: 1 },
          { type: 'tool.upsert', turnId: 1 },
          { type: 'tool.upsert', turnId: 1, toolName: 'Write', status: 'in_progress' },
          { type: 'tool.upsert', turnId: 1 },
          { type: 'tool.upsert', turnId: 1, toolName: 'Bash', status: 'in_progress' },
          { type: 'tool.upsert', turnId: 1, toolName: 'Write', status: 'completed' },
          { type: 'tool.upsert', turnId: 1 },
          { type: 'tool.upsert', turnId: 1, toolName: 'Bash', status: 'failed' },
          { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
          { type: 'turn.started', turnId: 2 },
          { type: 'tool.upsert', turnId: 2, toolName: 'Write', status: 'completed' },
          { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' },
        ],
      }),
    );
    const adapter = createScriptedHarnessAdapter(ctx);
    await adapter.prompt(`REPLAY:${fixture}`);
    const tools = events.filter((event) => event.type === 'tool.upsert');
    expect(tools).toHaveLength(7);
    const turn1 = tools.filter((event) => event.turnId === 1);
    const turn2 = tools.filter((event) => event.turnId === 2);
    const write1Id = turn1[0]!.toolCallId;
    const bash1Id = turn1[2]!.toolCallId;
    expect(write1Id).toBeTruthy();
    expect(bash1Id).toBeTruthy();
    expect(write1Id).not.toBe(bash1Id);
    expect(turn1[1]!.toolCallId).toBe(write1Id);
    expect(turn1[3]!.toolCallId).toBe(write1Id);
    expect(turn1[4]!.toolCallId).toBe(write1Id);
    expect(turn1[5]!.toolCallId).toBe(bash1Id);
    expect(turn2).toHaveLength(1);
    expect(turn2[0]!.toolCallId).not.toBe(write1Id);
  });

  it('REPLAY 缺 toolCallId 的同工具连续 upsert 复用未终结卡片 ID，终结后可开新卡', async () => {
    const fixture = join(cwd, 'tool-reuse-open.json');
    writeFileSync(
      fixture,
      JSON.stringify({
        events: [
          { type: 'turn.started', turnId: 1 },
          { type: 'tool.upsert', toolName: 'AskUserQuestion', status: 'in_progress' },
          { type: 'tool.upsert', toolName: 'AskUserQuestion', status: 'in_progress' },
          { type: 'tool.upsert', toolName: 'AskUserQuestion', status: 'completed' },
          { type: 'tool.upsert', toolName: 'AskUserQuestion', status: 'in_progress' },
          { type: 'tool.upsert', toolName: 'AskUserQuestion', status: 'completed' },
          { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
        ],
      }),
    );
    const adapter = createScriptedHarnessAdapter(ctx);
    expect(Reflect.get(adapter as object, Symbol.for('cyberslots.syntheticHarnessAdapter'))).toBe(true);
    await adapter.prompt(`REPLAY:${fixture}`);
    const upserts = events.filter((event) => event.type === 'tool.upsert');
    expect(upserts).toHaveLength(5);
    expect(upserts[0]?.toolCallId).toBe(upserts[1]?.toolCallId);
    expect(upserts[1]?.toolCallId).toBe(upserts[2]?.toolCallId);
    expect(upserts[3]?.toolCallId).not.toBe(upserts[2]?.toolCallId);
    expect(upserts[3]?.toolCallId).toBe(upserts[4]?.toolCallId);
  });
});
