import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { ToolCardController } from '../lifecycle/toolCardController';
import { OpencodeToolEvents } from './opencodeToolEvents';
import { TODO_TOOL } from './opencodeProtocol';
import { SUBAGENT_TOOL } from './opencodeFrames';
import { decodeOpencodeInboundSse } from './opencodeWireDecoder';

function feedTool(toolEvents: OpencodeToolEvents, type: string, data: Record<string, unknown>): void {
  const decoded = decodeOpencodeInboundSse({ type, data });
  if (decoded.event.kind === 'tool') toolEvents.onDecodedToolEvent(decoded.event.event);
}
function createHarness(
  opts: {
    bgSettled?: boolean;
    turnActive?: boolean;
    cwd?: string;
    cleanTitle?: 'always' | 'execute-only' | 'never';
  } = {},
) {
  const events: EngineEvent[] = [];
  const held: string[] = [];
  const released: string[] = [];
  const subProgress: string[] = [];
  const subCalled: Array<{ callId: string; prompt?: string; agentType?: string }> = [];
  const subSettled: Array<{ callId: string; failed: boolean; fallbackTitle?: string }> = [];

  const toolCards = new ToolCardController({
    emit: (ev) => events.push(ev),
    ...(opts.cwd ? { getCwd: () => opts.cwd } : {}),
    cleanTitle: opts.cleanTitle ?? 'never',
    settledGuard: true,
  });

  const toolEvents = new OpencodeToolEvents({
    getSessionId: () => 'sess_main',
    getTurnId: () => 2,
    isTurnActive: () => opts.turnActive ?? true,
    toolCards,
    holdTool: (id) => held.push(id),
    releaseTool: (id) => released.push(id),
    emitPlanUpdate: (turnId, entries) => events.push({ type: 'plan.update', turnId, entries }),
    captureSubagentPrompt: (prompt) => captureTaskPrompt(prompt),
    isBgSettled: () => opts.bgSettled ?? false,
    onSubagentProgress: (callId, _name, childId) => subProgress.push(`${callId}:${childId}`),
    onSubagentCalled: (callId, _turnId, _name, input, content) => {
      subCalled.push({ callId, prompt: content?.taskPrompt, agentType: content?.subagent?.agentType });
      return input.background === true;
    },
    onSubagentSettled: (callId, _turnId, _name, settled, _output, failed, fallbackTitle) => {
      subSettled.push({ callId, failed: failed || settled.subagentStatus === 'failed', fallbackTitle });
    },
  });

  return { events, held, released, subProgress, subCalled, subSettled, toolEvents };
}

describe('OpencodeToolEvents', () => {
  it('holds and releases watchdog around tool calls and preserves subject title and locations on settle', () => {
    const h = createHarness();

    feedTool(h.toolEvents, 'session.tool.input.started', { id: 'call_grep', name: 'grep' });
    feedTool(h.toolEvents, 'session.tool.called', {
      id: 'call_grep',
      input: { pattern: 'handleSse', path: 'src/foo.ts' },
    });
    feedTool(h.toolEvents, 'session.tool.success', {
      id: 'call_grep',
      content: 'matched 2 lines',
    });
    expect(h.held).toEqual(['call_grep']);
    expect(h.released).toEqual(['call_grep']);
    expect(h.toolEvents.toolTitles.get('call_grep')).toBe('handleSse');

    const last = h.events.at(-1);
    expect(last?.type).toBe('tool.upsert');
    if (last?.type === 'tool.upsert') {
      expect(last).toMatchObject({
        toolCallId: 'call_grep',
        title: 'handleSse',
        status: 'completed',
        locations: ['src/foo.ts'],
        content: { text: 'matched 2 lines' },
      });
    }
  });

  it('routes subagent events with captured taskPrompt and skips settled background cards', () => {
    const h = createHarness();
    feedTool(h.toolEvents, 'session.tool.progress', {
      id: 'call_sub',
      name: SUBAGENT_TOOL,
      metadata: { sessionID: 'child_1', description: 'inspect code', agent: 'explore' },
    });
    expect(h.subProgress).toEqual(['call_sub:child_1']);

    feedTool(h.toolEvents, 'session.tool.called', {
      id: 'call_sub',
      name: SUBAGENT_TOOL,
      input: { prompt: 'Check module A', agent: 'explore', background: true },
    });
    expect(h.subCalled).toEqual([{ callId: 'call_sub', prompt: 'Check module A', agentType: 'explore' }]);
    expect(h.toolEvents.toolTitles.has('call_sub')).toBe(false);

    const hSettled = createHarness({ bgSettled: true });
    feedTool(hSettled.toolEvents, 'session.tool.success', { id: 'call_bg', name: SUBAGENT_TOOL, output: 'late' });
    expect(hSettled.subSettled).toHaveLength(0);
  });

  it('emits plan.update only on valid active-session todowrite success', () => {
    const h = createHarness({ turnActive: true });
    feedTool(h.toolEvents, 'session.tool.success', {
      id: 'call_todo',
      name: TODO_TOOL,
      sessionID: 'sess_main',
      metadata: { todos: [{ content: 'Step 1', status: 'in_progress', priority: 'high' }] },
    });
    expect(h.events).toEqual([
      {
        type: 'plan.update',
        turnId: 2,
        entries: [{ content: 'Step 1', status: 'in_progress' }],
      },
    ]);

    const hInactive = createHarness({ turnActive: false });
    feedTool(hInactive.toolEvents, 'session.tool.success', {
      id: 'call_todo2',
      name: TODO_TOOL,
      sessionID: 'sess_main',
      metadata: { todos: [{ content: 'Step 1', status: 'pending' }] },
    });
  });

  it('marks shell/tool success with non-zero metadata.exit, timeout, killed, or signal as failed', () => {
    const h = createHarness();
    feedTool(h.toolEvents, 'session.tool.input.started', { id: 'call_ok', name: 'shell' });
    feedTool(h.toolEvents, 'session.tool.success', {
      id: 'call_ok',
      content: [{ type: 'text', text: 'ok' }],
      metadata: { status: 'completed', exit: 0 },
    });
    expect(h.events.at(-1)).toMatchObject({ toolCallId: 'call_ok', status: 'completed' });

    for (const [id, metadata] of [
      ['call_exit', { status: 'completed', exit: 1 }],
      ['call_timeout', { status: 'completed', timeout: true }],
      ['call_killed', { status: 'completed', killed: true }],
      ['call_signal', { status: 'completed', signal: 'SIGTERM' }],
    ] as const) {
      feedTool(h.toolEvents, 'session.tool.input.started', { id, name: 'shell' });
      feedTool(h.toolEvents, 'session.tool.success', {
        id,
        content: [{ type: 'text', text: 'stderr output' }],
        metadata,
      });
      expect(h.events.at(-1)).toMatchObject({
        toolCallId: id,
        status: 'failed',
        content: { text: 'stderr output' },
      });
    }

    // subagent carry-on status does not get misclassified by non-zero metadata
    feedTool(h.toolEvents, 'session.tool.success', {
      id: 'call_sub_ok',
      name: SUBAGENT_TOOL,
      content: [{ type: 'text', text: 'ok' }],
      metadata: { sessionID: 'child_ok', status: 'completed', exit: 1 },
    });
    expect(h.subSettled.at(-1)).toMatchObject({ callId: 'call_sub_ok', failed: false });
  });

  it('strips leading cd <cwd> only on execute cards when configured with getCwd and execute-only policy', () => {
    const h = createHarness({ cwd: '/repo', cleanTitle: 'execute-only' });
    feedTool(h.toolEvents, 'session.tool.called', {
      id: 'call_same_cwd',
      name: 'bash',
      input: { command: 'cd /repo && npm test' },
    });
    expect(h.events.at(-1)).toMatchObject({
      toolCallId: 'call_same_cwd',
      title: 'npm test',
      content: { command: 'cd /repo && npm test' },
    });

    // shell 终态 output 写入 content.text，开卡 content.command 原文必须保留
    feedTool(h.toolEvents, 'session.tool.success', {
      id: 'call_same_cwd',
      content: [{ type: 'text', text: 'ALL PASSED' }],
      metadata: { exit: 0 },
    });
    expect(h.events.at(-1)).toMatchObject({
      toolCallId: 'call_same_cwd',
      title: 'npm test',
      status: 'completed',
      content: { command: 'cd /repo && npm test', text: 'ALL PASSED' },
    });

    // shell 同时带 description + command（即使 session.tool.called 省略 name）仍优先取 command
    feedTool(h.toolEvents, 'session.tool.input.started', {
      id: 'call_desc_cmd',
      name: 'shell',
    });
    feedTool(h.toolEvents, 'session.tool.called', {
      id: 'call_desc_cmd',
      input: { description: 'cd /repo && 描述文本', command: 'cd /repo && git status' },
    });
    expect(h.events.at(-1)).toMatchObject({
      toolCallId: 'call_desc_cmd',
      title: 'git status',
      content: { command: 'cd /repo && git status' },
    });

    // 代码沙盒 execute 工具（input.code）仍归 toolKind: 'other'，不被误认作 shell
    feedTool(h.toolEvents, 'session.tool.called', {
      id: 'call_exec_sandbox',
      name: 'execute',
      input: { code: 'return 1;' },
    });
    expect(h.events.at(-1)).toMatchObject({
      toolCallId: 'call_exec_sandbox',
      toolKind: 'other',
      title: 'execute',
    });

    feedTool(h.toolEvents, 'session.tool.called', {
      id: 'call_other_cwd',
      name: 'bash',
      input: { command: 'cd /tmp && npm test' },
    });
    expect(h.events.at(-1)).toMatchObject({
      toolCallId: 'call_other_cwd',
      title: 'cd /tmp && npm test',
    });

    feedTool(h.toolEvents, 'session.tool.called', {
      id: 'call_read',
      name: 'read',
      input: { path: 'cd /repo && file.txt' },
    });
    expect(h.events.at(-1)).toMatchObject({
      toolCallId: 'call_read',
      title: 'cd /repo && file.txt',
    });

    // 仅含空白 command 时回落 description，且无有效 command 的人写 description 不被当命令清洗
    feedTool(h.toolEvents, 'session.tool.called', {
      id: 'call_desc_only',
      name: 'shell',
      input: { command: '   ', description: 'cd /repo && 人工描述' },
    });
    expect(h.events.at(-1)).toMatchObject({
      toolCallId: 'call_desc_only',
      title: 'cd /repo && 人工描述',
    });
    const descOnlyEv = h.events.at(-1);
    if (descOnlyEv?.type === 'tool.upsert') {
      expect(descOnlyEv.content?.command).toBeUndefined();
    }

    // 空字符串 command 不得写入 content.command: ''
    feedTool(h.toolEvents, 'session.tool.called', {
      id: 'call_empty_cmd',
      name: 'shell',
      input: { command: '', description: '空命令描述' },
    });
    const emptyCmdEv = h.events.at(-1);
    expect(emptyCmdEv?.type).toBe('tool.upsert');
    if (emptyCmdEv?.type === 'tool.upsert') {
      expect(emptyCmdEv.content?.command).toBeUndefined();
      expect(emptyCmdEv.title).toBe('空命令描述');
    }

    // session.moved 更新 cwd 后终态 settle 不重洗已开卡标题
    let dynamicCwd = '/repo';
    const movedEvents: EngineEvent[] = [];
    const movedCards = new ToolCardController({
      emit: (ev) => movedEvents.push(ev),
      getCwd: () => dynamicCwd,
      cleanTitle: 'execute-only',
      settledGuard: true,
    });
    const movedToolEvents = new OpencodeToolEvents({
      getSessionId: () => 'ses_1',
      getTurnId: () => 1,
      isTurnActive: () => true,
      toolCards: movedCards,
      holdTool: () => undefined,
      releaseTool: () => undefined,
      emitPlanUpdate: () => undefined,
      captureSubagentPrompt: () => undefined,
      isBgSettled: () => false,
      onSubagentProgress: () => undefined,
      onSubagentCalled: () => false,
      onSubagentSettled: () => undefined,
    });
    feedTool(movedToolEvents, 'session.tool.called', {
      id: 'call_moved',
      name: 'shell',
      input: { command: 'cd /repo && echo hi' },
    });
    dynamicCwd = '/other';
    feedTool(movedToolEvents, 'session.tool.success', {
      id: 'call_moved',
      content: [{ type: 'text', text: 'hi' }],
      metadata: { exit: 0 },
    });
    const movedEndEv = movedEvents.at(-1);
    expect(movedEndEv?.type).toBe('tool.upsert');
    if (movedEndEv?.type === 'tool.upsert') {
      expect(movedEndEv.title).toBe('echo hi');
    }
  });
});
