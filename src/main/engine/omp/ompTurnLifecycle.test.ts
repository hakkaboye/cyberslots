import { describe, expect, it, vi } from 'vitest';

import { foldMessages } from '@shared/messageFold';
import { toolLabel } from '@shared/turnFold';
import type { EngineEvent, UnifiedMessage } from '@shared/types';
import { BackgroundLedger } from '../backgroundLedger';
import { compatAudit } from '../compatAudit';
import { QuestionKernelController, TurnLifecycleKernel } from '../ir';
import { addProtocolIssueListener } from '../ir/protocolIssue';
import { SettledTools } from '../toolCard';
import { TurnUsageAccumulator } from '../turnUsage';
import { TurnWatchdog } from '../turnWatchdog';
import { OmpApprovalMode } from './approvalMode';
import { OmpBackgroundJobs } from './ompBackgroundJobs';
import { OmpControlPlane } from './ompControlPlane';
import { OmpSubagentBatch } from './ompSubagentBatch';
import { OmpSubagentCoordinator } from './ompSubagentCoordinator';
import { OmpTurnLifecycle } from './ompTurnLifecycle';
import { decodeOmpTaskToolCardFrame } from './ompWireDecoder';

function setup() {
  const events: EngineEvent[] = [];
  const settledTools = new SettledTools();
  const kernel = new TurnLifecycleKernel({
    sessionId: 'omp-tl-test',
    engine: 'omp',
    emit: (e) => events.push(e),
    toolCardOptions: { getCwd: () => '/tmp/project', settled: settledTools },
  });
  const turnUsage = new TurnUsageAccumulator({
    emit: (frame) => kernel.applyIntent(frame),
  });
  const bgLedger = new BackgroundLedger({ emit: () => {}, log: () => {} }, { pendingChannel: false });
  const turnWatchdog = new TurnWatchdog(() => 5, () => {}, () => {});
  const approvalMode = new OmpApprovalMode('default', {
    hasActiveTurn: () => false,
    hasSession: () => true,
    isDisposed: () => false,
    emitModes: () => {},
    pendingApprovalIds: () => [],
    approve: () => {},
    respawn: async () => 'default',
    reportError: () => {},
    reportStatus: () => {},
    logError: () => {},
  });

  let coord!: OmpSubagentCoordinator;
  const batch = new OmpSubagentBatch({
    settledTools,
    turnUsage,
    getTurnId: () => 1,
    getActiveTurnId: () => 1,
    isSessionSettled: () => false,
    emitSubagentStream: (k, f) => coord.onSubagentStream(k, f),
    emitSubagentCard: (v, x) => coord.emitSubagentCard(v, x),
  });
  const background = new OmpBackgroundJobs({
    bgLedger,
    emitFrame: (f) => kernel.applyIntent(f),
    getSpawnGen: () => 1,
    getToolTitle: () => undefined,
    findViewByEngineId: (id) => batch.findViewByEngineId(id),
    getSubagents: () => batch.subagents.values(),
    isAmbiguousId: (id) => batch.ambiguousIds.has(id),
    backfillSubagentResults: (t, at) => batch.backfillSubagentResults(t, at),
    emitSubagentCard: (v, x) => coord.emitSubagentCard(v, x),
    harvestSubagentUsage: () => batch.harvestSubagentUsage(),
  });
  coord = new OmpSubagentCoordinator({
    batch,
    background,
    settledTools,
    getCwd: () => '/tmp/project',
    getTurnId: () => 1,
    getActiveTurnId: () => 1,
    isSessionSettled: () => false,
    requireTransport: () => ({ request: vi.fn().mockResolvedValue({ success: true }) }),
    emitTaskToolCard: (input) => kernel.ingest(decodeOmpTaskToolCardFrame(input)),
  });
  const questionKernel = new QuestionKernelController(
    { flow: 'multi-step-form', settleOpenOnTurnEnd: true, supportsBackNavigation: true, defaultSkipOptionId: 'skip' },
    kernel,
  );
  const controlPlane = new OmpControlPlane({
    kernel,
    applyDecodeResult: (result) => kernel.applyDecodeResult(result),
    questionKernel,
    settleQuestionsOnTurnEnd: (opts) =>
      questionKernel.submit({
        kind: 'question.control',
        op: 'turn-ended',
        reason: opts?.reason ?? 'turn-end',
        ...(opts?.turnId === undefined ? {} : { turnId: opts.turnId }),
        forceSettle: true,
        emitResolved: opts?.emitResolved !== false,
      }),
    turnWatchdog,
    approvalMode,
    getCwd: () => '/tmp/project',
    getUnattended: () => false,
    getHostMcpServers: () => undefined,
    getTurnId: () => 1,
    hasActiveTurn: () => false,
    getTransport: () => undefined,
    requireTransport: () => ({ request: vi.fn().mockResolvedValue({ success: true }) }),
    emitError: (source, message, code) => events.push({ type: 'error', source, message, ...(code ? { code } : {}) }),
    emitQuestionRequest: (req) => kernel.ingest({ kind: 'permission.request', ...req, isQuestion: true }),
  });

  const tl = new OmpTurnLifecycle({
    kernel,
    turnWatchdog,
    turnUsage,
    bgLedger,
    approvalMode,
    background,
    batch,
    subagentCoord: coord,
    controlPlane,
    getCwd: () => '/tmp/project',
    getLastUsageUsed: () => undefined,
    getEffectiveContextWindow: () => undefined,
    requireTransport: () => ({ request: vi.fn().mockResolvedValue({ success: true }) }),
    emitError: (source, message, code, status, transient, retry) =>
      events.push({
        type: 'error',
        source,
        message,
        ...(code ? { code } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(transient !== undefined ? { transient } : {}),
        ...(retry?.text ? { retryText: retry.text } : {}),
      }),
    refreshContextUsage: async () => undefined,
  });

  return { tl, kernel, events, bgLedger, turnUsage, batch };
}

describe('OmpTurnLifecycle', () => {
  it('opens turn, promotes narration blocks, and settles with idle status', () => {
    const { tl, events } = setup();
    const id = tl.openTurn(true);
    expect(id).toBe(1);
    tl.onMessageEnd({
      type: 'message_end',
      messageId: 'm1',
      message: {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'narration reply', narration: true }],
      },
    });
    expect(events).toContainEqual({ type: 'thinking.promote', turnId: 1, text: 'narration reply', messageId: 'm1' });

    tl.settleTurn('end_turn', { backgroundPending: false });
    expect(events.some((e) => e.type === 'turn.ended' && e.turnId === 1 && e.stopReason === 'end_turn')).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'session.status', status: 'idle' });
  });

  it('tracks auto retry lifecycle and recovers cleanly', () => {
    const { tl, events } = setup();
    tl.openTurn(false);
    tl.onAutoRetryStart({ type: 'auto_retry_start', errorId: 42, attempt: 1, maxAttempts: 3, delayMs: 500 });
    tl.onAutoRetryEnd({ type: 'auto_retry_end', attempt: 1, success: true });
    expect(events.some((e) => e.type === 'turn.retry.scheduled' && e.retryId === 'omp-retry-42')).toBe(true);
    expect(events.some((e) => e.type === 'turn.retry.recovered' && e.retryId === 'omp-retry-42')).toBe(true);
  });

  it('routes prompt settlement through TurnLifecycleKernel and isolates stale epochs', async () => {
    const { tl, kernel, events } = setup();
    const pending = tl.beginPrompt('p-1');
    expect(kernel.key()).toEqual({ sessionId: 'omp-tl-test', adapterEpoch: 1 });
    expect(kernel.state()).toBe('running');

    const waitPromise = tl.waitPromptSettled(pending);
    tl.settleTurn('end_turn', { backgroundPending: false });
    await expect(waitPromise).resolves.toBeUndefined();
    expect(kernel.state()).toBe('idle');

    // Advancing epoch isolates any in-flight prompt opened in the previous epoch.
    const stale = tl.beginPrompt('p-2');
    const staleWait = tl.waitPromptSettled(stale);
    expect(kernel.advanceEpoch()).toBe(2);
    await expect(staleWait).rejects.toThrow('adapter-epoch-advanced');
    // Previous epoch turn.ended emitted only once (no duplicate on stale rejection).
    expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
  });

  it('stop 后紧跟 todo_reminder 发出精确 text.continued，重复提醒不重复发且支持 narration 提升与缺省 messageId 回落', () => {
    const { tl, events } = setup();
    tl.openTurn(true);
    tl.onMessageFrame({
      type: 'message_update',
      messageId: 'm-stop',
      assistantMessageEvent: { type: 'text_delta', delta: '完整方案' },
    });
    tl.onMessageEnd({
      type: 'message_end',
      messageId: 'm-stop',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: '完整方案' }],
      },
    });
    // OMP 真实线序：turn_end 夹在 message_end(stop) 与 todo_reminder 之间，不得清空暂存。
    tl.onTurnEnd({
      type: 'turn_end',
      message: { role: 'assistant', stopReason: 'stop', duration: 120 },
    });
    tl.onTodoReminder({
      type: 'todo_reminder',
      todos: [{ content: '收尾项', status: 'pending' }],
    });
    const continued = events.filter((e) => e.type === 'text.continued');
    expect(continued).toEqual([
      { type: 'text.continued', turnId: 1, messageId: 'm-stop', reason: 'todo_reminder' },
    ]);

    // 同一消息已消费，紧接第二条 todo_reminder 不重复补发。
    tl.onTodoReminder({
      type: 'todo_reminder',
      todos: [{ content: '收尾项', status: 'pending' }],
    });
    expect(events.filter((e) => e.type === 'text.continued')).toHaveLength(1);

    // narration:true 提升的正文且 message_end 缺省顶层 messageId → 回落 currentMessageId。
    tl.onMessageFrame({
      type: 'message_update',
      messageId: 'm-narr',
      assistantMessageEvent: { type: 'thinking_delta', delta: '直接交付的正文' },
    });
    tl.onMessageEnd({
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'thinking', thinking: '直接交付的正文', narration: true }],
      },
    });
    tl.onTodoReminder({
      type: 'todo_reminder',
      todos: [{ content: '另一待办', status: 'in_progress' }],
    });
    expect(events.filter((e) => e.type === 'text.continued')).toEqual([
      { type: 'text.continued', turnId: 1, messageId: 'm-stop', reason: 'todo_reminder' },
      { type: 'text.continued', turnId: 1, messageId: 'm-narr', reason: 'todo_reminder' },
    ]);
  });

  it('toolUse / error / aborted / length / 空白 / 在途重试 / 后续工具或消息打断 / 空 todos / 无活跃回合均不发 text.continued', () => {
    const reminder = { type: 'todo_reminder', todos: [{ content: 't', status: 'pending' }] };

    // 1) 无活跃回合
    {
      const { tl, events } = setup();
      tl.onMessageEnd({
        type: 'message_end',
        messageId: 'm0',
        message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'body' }] },
      });
      tl.onTodoReminder(reminder);
      expect(events.some((e) => e.type === 'text.continued')).toBe(false);
    }

    // 2) 非 stop 收尾 / errorStatus / 空白正文
    for (const msg of [
      { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: '先调工具' }] },
      { role: 'assistant', stopReason: 'error', content: [{ type: 'text', text: 'err' }] },
      { role: 'assistant', stopReason: 'stop', errorStatus: 500, content: [{ type: 'text', text: 'http err' }] },
      { role: 'assistant', stopReason: 'aborted', content: [{ type: 'text', text: 'abort' }] },
      { role: 'assistant', stopReason: 'length', content: [{ type: 'text', text: 'cut' }] },
      { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '   \n  ' }] },
      {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'text' }, { type: 'toolCall', id: 'tc1', name: 'bash', arguments: {} }],
      },
    ]) {
      const { tl, events } = setup();
      tl.openTurn(true);
      tl.onMessageEnd({ type: 'message_end', messageId: 'm-neg', message: msg });
      tl.onTodoReminder(reminder);
      expect(events.some((e) => e.type === 'text.continued')).toBe(false);
    }

    // 3) 在途 auto_retry
    {
      const { tl, events } = setup();
      tl.openTurn(true);
      tl.onAutoRetryStart({ type: 'auto_retry_start', errorId: 7, attempt: 1, maxAttempts: 3, delayMs: 100 });
      tl.onMessageEnd({
        type: 'message_end',
        messageId: 'm-retry',
        message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'retry' }] },
      });
      tl.onTodoReminder(reminder);
      expect(events.some((e) => e.type === 'text.continued')).toBe(false);
    }

    // 4) message_end(stop) 后遇新 message_update / onToolStart / role:'user' steer / 空 todos
    const emitStop = (tl: OmpTurnLifecycle) => {
      tl.openTurn(true);
      tl.onMessageEnd({
        type: 'message_end',
        messageId: 'm-ok',
        message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '完整方案' }] },
      });
    };
    {
      const { tl, events } = setup();
      emitStop(tl);
      tl.onMessageFrame({ type: 'message_update', messageId: 'm-next', assistantMessageEvent: { type: 'text_delta', delta: 'x' } });
      tl.onTodoReminder(reminder);
      expect(events.some((e) => e.type === 'text.continued')).toBe(false);
    }
    {
      const { tl, events } = setup();
      emitStop(tl);
      tl.onToolStart({ type: 'tool_execution_start', toolCallId: 'tc-2', toolName: 'bash', args: { command: 'ls' } });
      tl.onTodoReminder(reminder);
      expect(events.some((e) => e.type === 'text.continued')).toBe(false);
    }
    {
      const { tl, events } = setup();
      emitStop(tl);
      tl.onMessageEnd({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'steer' }] } });
      tl.onTodoReminder(reminder);
      expect(events.some((e) => e.type === 'text.continued')).toBe(false);
    }
    {
      const { tl, events } = setup();
      emitStop(tl);
      tl.onTodoReminder({ type: 'todo_reminder', todos: [] });
      expect(events.some((e) => e.type === 'text.continued')).toBe(false);
    }
  });

  it('accumulates per-call message_end.duration across steps, deduplicates replays, and ignores onTurnEnd duration', () => {
    const { tl, events } = setup();
    tl.openTurn(true);

    // Step 1 assistant message_end
    tl.onMessageEnd({
      type: 'message_end',
      messageId: 'm1',
      message: {
        role: 'assistant',
        responseId: 'resp-1',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        duration: 1_200,
        usage: { input: 100, output: 40, cacheRead: 20, cacheWrite: 0 },
      },
    });

    // Duplicate replay with same responseId should NOT double-count tokens or duration
    tl.onMessageEnd({
      type: 'message_end',
      messageId: 'm1-dup',
      message: {
        role: 'assistant',
        responseId: 'resp-1',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        duration: 1_200,
        usage: { input: 100, output: 40, cacheRead: 20, cacheWrite: 0 },
      },
    });

    // toolResult duration must be ignored
    tl.onMessageEnd({
      type: 'message_end',
      messageId: 'tool-1',
      message: {
        role: 'toolResult',
        duration: 9_999,
      },
    });

    // Step 2 assistant message_end (different responseId)
    tl.onMessageEnd({
      type: 'message_end',
      messageId: 'm2',
      message: {
        role: 'assistant',
        responseId: 'resp-2',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        duration: 800,
        usage: { input: 150, output: 60, cacheRead: 0, cacheWrite: 0 },
      },
    });

    // onTurnEnd with last message duration must NOT overwrite accumulated mainGenMs (1200 + 800 = 2000)
    tl.onTurnEnd({
      type: 'turn_end',
      message: { role: 'assistant', duration: 800 },
    });

    tl.settleTurn('end_turn', { backgroundPending: false });
    const ended = events.find((e) => e.type === 'turn.ended');
    expect(ended).toMatchObject({
      type: 'turn.ended',
      turnId: 1,
      apiDurationMs: 2_000,
      usage: {
        inputTokens: 270,
        outputTokens: 100,
        apiCalls: 2,
        mainGenMs: 2_000,
        genMs: 2_000,
      },
    });
  });

  it('credits zero-token aborted message_end duration and separates subagentGenMs from apiDurationMs', () => {
    const { tl, events, batch } = setup();
    tl.openTurn(true);

    // Zero-token aborted call with measured duration
    tl.onMessageEnd({
      type: 'message_end',
      messageId: 'm-abort',
      message: {
        role: 'assistant',
        responseId: 'resp-abort',
        stopReason: 'aborted',
        duration: 650,
      },
    });

    // Subagent batch harvested during open turn 1
    vi.spyOn(batch.subagentUsage, 'harvestByTurn').mockReturnValueOnce([
      {
        turnId: 1,
        samples: [{ model: 'anthropic/claude-haiku', breakdown: { inputTokens: 50, outputTokens: 25, cachedInputTokens: 0 }, calls: 1 }],
        durationMs: 1_500,
      },
    ]);
    batch.harvestSubagentUsage();

    expect(events).toContainEqual({ type: 'usage.subagent-duration', turnId: 1, durationMs: 1_500 });

    tl.settleTurn('aborted', { backgroundPending: false });
    const ended = events.find((e) => e.type === 'turn.ended') as Extract<EngineEvent, { type: 'turn.ended' }> | undefined;
    expect(ended).toMatchObject({
      type: 'turn.ended',
      turnId: 1,
      apiDurationMs: 650,
      subagentDurationMs: 1_500,
      usage: {
        inputTokens: 50,
        outputTokens: 25,
        apiCalls: 2,
        mainGenMs: 650,
        subagentGenMs: 1_500,
        genMs: 2_150,
      },
    });
  });

  it('routes late message_end with no activeTurn into background pool instead of root slot', () => {
    const { tl, turnUsage } = setup();
    tl.onMessageEnd({
      type: 'message_end',
      messageId: 'late-msg-1',
      message: {
        role: 'assistant',
        responseId: 'resp-late',
        duration: 900,
        usage: { input: 40, output: 15, cacheRead: 10, cacheWrite: 0 },
      },
    });
    expect(turnUsage.takeBackground()).toMatchObject({
      inputTokens: 50,
      cachedInputTokens: 10,
      outputTokens: 15,
      apiCalls: 1,
      genMs: 900,
    });
  });

  it('demotes upstream retryable:true to transient:false when prompt_result carries hard quota 429 message', async () => {
    const { tl, events } = setup();
    const pending = tl.beginPrompt('p-quota-429');
    tl.onPromptResult({
      type: 'prompt_result',
      id: 'p-quota-429',
      agentInvoked: true,
      status: 'error',
      sessionSettled: true,
      error: {
        message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。(2056) (type=rate_limit_error)',
        code: 'rate_limit_error',
        httpStatus: 429,
        retryable: true,
      },
    });
    await tl.waitPromptSettled(pending);
    const err = events.filter((e) => e.type === 'error').at(-1);
    expect(err).toMatchObject({
      type: 'error',
      source: 'provider',
      code: 'rate_limit_error',
      status: 429,
      transient: false,
    });
  });

  it('preserves transient:true for ordinary 429 rate-limit errors in prompt_result', async () => {
    const { tl, events } = setup();
    const pending = tl.beginPrompt('p-rl-429');
    tl.onPromptResult({
      type: 'prompt_result',
      id: 'p-rl-429',
      agentInvoked: true,
      status: 'error',
      sessionSettled: true,
      error: {
        message: 'HTTP 429 Too Many Requests, please retry after 30s',
        code: 'rate_limit_error',
        httpStatus: 429,
        retryable: true,
      },
    });
    await tl.waitPromptSettled(pending);
    const err = events.filter((e) => e.type === 'error').at(-1);
    expect(err).toMatchObject({
      type: 'error',
      source: 'provider',
      code: 'rate_limit_error',
      status: 429,
      transient: true,
    });
  });

  it('drops inter-turn tool_execution_update without protocol-mismatch while background ledger is alive', async () => {
    const { tl, bgLedger } = setup();
    const pending = tl.beginPrompt('p-inter-turn');
    tl.onPromptResult({
      type: 'prompt_result',
      id: 'p-inter-turn',
      agentInvoked: true,
      status: 'completed',
      sessionSettled: false,
    });
    await tl.waitPromptSettled(pending);

    bgLedger.register('bg-1', { title: 'bg task', taskKind: 'task' });
    const issues: Array<{ kind: string; detail: string }> = [];
    const removeListener = addProtocolIssueListener((issue) => issues.push(issue));
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    try {
      expect(tl.dropLateAfterSettle('tool_execution_update')).toBe(true);
      expect(issues.at(-1)).toMatchObject({ kind: 'safe-ignore', detail: 'inter-turn-tool-update' });
      expect(record).not.toHaveBeenCalled();
      bgLedger.settle({ key: 'bg-1', onUnderflow: 'ignore' });
      tl.onSessionSettled();
      expect(tl.dropLateAfterSettle('tool_execution_update')).toBe(true);
      expect(record).toHaveBeenLastCalledWith(
        'omp',
        'protocol-mismatch',
        'frame-after-settle',
        expect.anything(),
      );
    } finally {
      removeListener();
      record.mockRestore();
    }
  });

  it('locks host/MCP tool titles to toolName (or explicit intent) instead of pulling result text into title', () => {
    const { tl, events } = setup();
    tl.openTurn(false);

    const receipt =
      '[screenshot] 主屏图 1568x882（图坐标 0–1567, 0–881，传 space:"shot" 自动换算；桌面坐标 1920x1080，默认直传）\n第二行详情';

    // 1. cs__* host tool without intent: start locks title=toolName, update/end never overwrite with result text
    tl.onToolStart({
      type: 'tool_execution_start',
      toolCallId: 'tc-shot-1',
      toolName: 'cs__cyberslots-computer__screenshot',
      args: {},
    });
    tl.onToolUpdate({
      type: 'tool_execution_update',
      toolCallId: 'tc-shot-1',
      toolName: 'cs__cyberslots-computer__screenshot',
      partialResult: { content: [{ type: 'text', text: 'capturing...' }] },
    });
    tl.onToolEnd({
      type: 'tool_execution_end',
      toolCallId: 'tc-shot-1',
      toolName: 'cs__cyberslots-computer__screenshot',
      result: { content: [{ type: 'text', text: receipt }] },
      isError: false,
    });

    const shotUpserts = events.filter(
      (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
        e.type === 'tool.upsert' && e.toolCallId === 'tc-shot-1',
    );
    expect(shotUpserts).toHaveLength(3);
    expect(shotUpserts[0]).toMatchObject({ title: 'cs__cyberslots-computer__screenshot', status: 'in_progress' });
    expect(shotUpserts[1]?.title).toBeUndefined();
    expect(shotUpserts[2]).toMatchObject({
      title: 'cs__cyberslots-computer__screenshot',
      status: 'completed',
      content: { text: receipt },
    });

    // 2. mcp__* tool with explicit intent keeps intent across end; whitespace-only intent falls back to toolName
    tl.onToolStart({
      type: 'tool_execution_start',
      toolCallId: 'tc-mcp-intent',
      toolName: 'mcp__cyberslots-browser__take_screenshot',
      intent: '检查登录页布局\n附加行',
      args: {},
    });
    tl.onToolEnd({
      type: 'tool_execution_end',
      toolCallId: 'tc-mcp-intent',
      toolName: 'mcp__cyberslots-browser__take_screenshot',
      result: { content: [{ type: 'text', text: '[take_screenshot] 截图像素 1568x882' }] },
      isError: false,
    });
    const intentEnd = events.filter((e) => e.type === 'tool.upsert' && e.toolCallId === 'tc-mcp-intent').at(-1);
    expect(intentEnd).toMatchObject({
      title: '检查登录页布局',
      content: { text: '[take_screenshot] 截图像素 1568x882' },
    });

    tl.onToolStart({
      type: 'tool_execution_start',
      toolCallId: 'tc-mcp-blank-intent',
      toolName: 'cs__cyberslots-computer__tree',
      intent: '   \n  ',
      args: {},
    });
    tl.onToolEnd({
      type: 'tool_execution_end',
      toolCallId: 'tc-mcp-blank-intent',
      toolName: 'cs__cyberslots-computer__tree',
      result: { content: [{ type: 'text', text: '1|Chrome|Button|OK|10,20,30,40' }] },
      isError: false,
    });
    const blankEnd = events.filter((e) => e.type === 'tool.upsert' && e.toolCallId === 'tc-mcp-blank-intent').at(-1);
    expect(blankEnd).toMatchObject({
      title: 'cs__cyberslots-computer__tree',
      content: { text: '1|Chrome|Button|OK|10,20,30,40' },
    });

    // 3. Orphan tool_execution_end without start still falls back to toolName, never result text
    tl.onToolEnd({
      type: 'tool_execution_end',
      toolCallId: 'tc-shot-orphan',
      toolName: 'cs__cyberslots-computer__screenshot',
      result: { content: [{ type: 'text', text: receipt }] },
      isError: false,
    });
    const orphanEnd = events.filter((e) => e.type === 'tool.upsert' && e.toolCallId === 'tc-shot-orphan').at(-1);
    expect(orphanEnd).toMatchObject({
      title: 'cs__cyberslots-computer__screenshot',
      content: { text: receipt },
    });

    // 4. Orphan tool_execution_update without start (including mcp: colon form + async job railTitle)
    tl.onToolUpdate({
      type: 'tool_execution_update',
      toolCallId: 'tc-orphan-upd',
      toolName: 'mcp:demo:long_op',
      partialResult: {
        content: [{ type: 'text', text: 'raw progress output line 1' }],
        details: { async: { jobId: 'job-mcp-1', state: 'running', type: 'mcp' } },
      },
    });
    const orphanUpd = events.filter(
      (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
        e.type === 'tool.upsert' && e.toolCallId === 'tc-orphan-upd',
    );
    expect(orphanUpd.at(-1)).toMatchObject({
      title: 'mcp:demo:long_op',
      content: { text: 'raw progress output line 1' },
    });
    const bgTaskEv = events.find(
      (e): e is Extract<EngineEvent, { type: 'background.task.upsert' }> =>
        e.type === 'background.task.upsert' && e.task.link?.toolCallId === 'tc-orphan-upd',
    );
    expect(bgTaskEv?.task.title).toBe('mcp:demo:long_op');
    tl.onToolEnd({
      type: 'tool_execution_end',
      toolCallId: 'tc-orphan-upd',
      toolName: 'mcp:demo:long_op',
      result: { content: [{ type: 'text', text: 'done' }] },
      isError: false,
    });

    // 5. Late tool_execution_update AFTER tool_execution_end must NOT overwrite locked intent or leak toolTitles
    expect(tl.toolTitles.has('tc-mcp-intent')).toBe(false);
    tl.onToolUpdate({
      type: 'tool_execution_update',
      toolCallId: 'tc-mcp-intent',
      toolName: 'mcp__cyberslots-browser__take_screenshot',
      partialResult: { content: [{ type: 'text', text: 'late update chunk' }] },
    });
    const lateUpd = events
      .filter(
        (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
          e.type === 'tool.upsert' && e.toolCallId === 'tc-mcp-intent',
      )
      .at(-1);
    expect(lateUpd?.title).toBeUndefined();
    expect(tl.toolTitles.has('tc-mcp-intent')).toBe(false);

    // 6. Native tool (read) remains unaffected
    tl.onToolStart({
      type: 'tool_execution_start',
      toolCallId: 'tc-read-native',
      toolName: 'read',
      args: { path: 'src/index.ts' },
    });
    tl.onToolEnd({
      type: 'tool_execution_end',
      toolCallId: 'tc-read-native',
      toolName: 'read',
      result: { content: [{ type: 'text', text: 'file contents' }] },
      isError: false,
    });
    const nativeRead = events
      .filter(
        (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
          e.type === 'tool.upsert' && e.toolCallId === 'tc-read-native',
      )
      .at(-1);
    expect(nativeRead).toMatchObject({ title: 'src/index.ts', content: { text: 'file contents' } });

    // 7. End-to-end OmpTurnLifecycle -> foldEvent -> toolLabel across host MCP tools
    const e2eTools: Array<{ id: string; name: string; result: string; expected: { verb: string; object?: string } }> = [
      { id: 'e2e-shot', name: 'cs__cyberslots-computer__screenshot', result: receipt, expected: { verb: 'Screenshot' } },
      { id: 'e2e-list', name: 'cs__cyberslots-computer__list_windows', result: 'handle=1 title=Chrome', expected: { verb: 'List windows' } },
      { id: 'e2e-term', name: 'cs__cyberslots-terminal__terminal_read', result: '$ npm test', expected: { verb: 'Terminal read' } },
      { id: 'e2e-disp', name: 'cs__cyberslots-sessions__session_dispatch', result: '{"ok":true}', expected: { verb: 'Session dispatch' } },
      {
        id: 'e2e-xagent',
        name: 'cs__cyberslots-agents__agent_spawn',
        result: JSON.stringify({ ok: true, taskId: 'xt-42', engine: 'codex', role: 'auditor' }),
        expected: { verb: 'Delegated', object: 'auditor · codex' },
      },
    ];
    for (const item of e2eTools) {
      tl.onToolStart({ type: 'tool_execution_start', toolCallId: item.id, toolName: item.name, args: {} });
      tl.onToolEnd({
        type: 'tool_execution_end',
        toolCallId: item.id,
        toolName: item.name,
        result: { content: [{ type: 'text', text: item.result }] },
        isError: false,
      });
    }
    let folded: UnifiedMessage[] = [];
    for (const ev of events) {
      folded = foldMessages(folded, ev, { now: () => 1 });
    }
    for (const item of e2eTools) {
      const msg = folded.find(
        (m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.toolCallId === item.id,
      );
      expect(msg, item.id).toBeDefined();
      expect(toolLabel(msg!)).toEqual(item.expected);
      expect(msg!.content?.text).toBe(item.result);
    }
  });

  it('uses cleaned shell command as title when bash has no intent, keeps raw content.command, and locks against stdout overwrite', () => {
    const { tl, events } = setup();
    tl.openTurn(false);

    const rawSameCwd = 'cd /tmp/project && echo DIST_OK';
    tl.onToolStart({
      type: 'tool_execution_start',
      toolCallId: 'tc-bash-cwd',
      toolName: 'bash',
      args: { command: rawSameCwd },
    });
    tl.onToolEnd({
      type: 'tool_execution_end',
      toolCallId: 'tc-bash-cwd',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'DIST_OK' }] },
      isError: false,
    });

    const rawOtherCwd = 'cd /other/dir && ls -la';
    tl.onToolStart({
      type: 'tool_execution_start',
      toolCallId: 'tc-bash-other',
      toolName: 'bash',
      args: { command: rawOtherCwd },
    });

    tl.onToolStart({
      type: 'tool_execution_start',
      toolCallId: 'tc-bash-intent',
      toolName: 'bash',
      intent: '检查构建产物',
      args: { command: rawSameCwd },
    });

    const rawMultiline = 'pwsh -Command "cd /tmp/project\necho line2"';
    tl.onToolStart({
      type: 'tool_execution_start',
      toolCallId: 'tc-bash-multi',
      toolName: 'bash',
      args: { command: rawMultiline },
    });

    let folded: UnifiedMessage[] = [];
    for (const ev of events) {
      folded = foldMessages(folded, ev, { now: () => 1 });
    }
    const cardOf = (id: string) =>
      folded.find(
        (m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.toolCallId === id,
      );

    expect(cardOf('tc-bash-cwd')).toMatchObject({
      title: 'echo DIST_OK',
      content: { command: rawSameCwd, text: 'DIST_OK' },
    });
    expect(cardOf('tc-bash-other')).toMatchObject({
      title: rawOtherCwd,
      content: { command: rawOtherCwd },
    });
    expect(cardOf('tc-bash-intent')).toMatchObject({
      title: '检查构建产物',
      content: { command: rawSameCwd },
    });
    expect(cardOf('tc-bash-multi')).toMatchObject({
      title: 'echo line2',
      content: { command: rawMultiline },
    });

    // orphan shell update/end 不许拿 stdout 首行充当卡标题或后台 railTitle，回落工具名
    tl.onToolUpdate({
      type: 'tool_execution_update',
      toolCallId: 'tc-bash-orphan',
      toolName: 'bash',
      partialResult: {
        content: [{ type: 'text', text: 'secret stdout line\nmore' }],
        details: { async: { jobId: 'job-bash-orphan', state: 'running', type: 'shell' } },
      },
    });
    const orphanBg = events.find(
      (e): e is Extract<EngineEvent, { type: 'background.task.upsert' }> =>
        e.type === 'background.task.upsert' && e.task.link?.toolCallId === 'tc-bash-orphan',
    );
    expect(orphanBg?.task.title).toBe('bash');
    tl.onToolEnd({
      type: 'tool_execution_end',
      toolCallId: 'tc-bash-orphan',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'secret stdout end' }] },
      isError: false,
    });

    // end 之后迟到的 shell update 不得覆写锁定标题
    tl.onToolUpdate({
      type: 'tool_execution_update',
      toolCallId: 'tc-bash-cwd',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: 'late stdout chunk' }] },
    });

    // 大小写不敏感 pwsh / shell + args.cmd 原文不 trim
    const rawPadded = '  cd /tmp/project && echo PAD  ';
    tl.onToolStart({
      type: 'tool_execution_start',
      toolCallId: 'tc-pwsh-cmd',
      toolName: 'Pwsh',
      args: { cmd: rawPadded },
    });

    // 无 args/intent 开卡的 bash 在 update/end 省略 toolName 时仍按已登记卡 toolName 阻止 stdout 泄漏到 title
    tl.onToolStart({
      type: 'tool_execution_start',
      toolCallId: 'tc-bash-notoolname',
      toolName: 'bash',
    });
    tl.onToolUpdate({
      type: 'tool_execution_update',
      toolCallId: 'tc-bash-notoolname',
      partialResult: { content: [{ type: 'text', text: 'must not become title' }] },
    });

    let foldedAfter: UnifiedMessage[] = [];
    for (const ev of events) {
      foldedAfter = foldMessages(foldedAfter, ev, { now: () => 1 });
    }
    const cardAfter = (id: string) =>
      foldedAfter.find(
        (m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.toolCallId === id,
      );
    expect(cardAfter('tc-bash-orphan')).toMatchObject({
      title: 'bash',
      content: { text: 'secret stdout end' },
    });
    expect(cardAfter('tc-bash-cwd')).toMatchObject({
      title: 'echo DIST_OK',
      content: { command: rawSameCwd },
    });
    expect(cardAfter('tc-pwsh-cmd')).toMatchObject({
      title: 'echo PAD',
      content: { command: rawPadded },
    });
    expect(cardAfter('tc-bash-notoolname')?.title).toBe('bash');
  });

  it('batchTaskParents onToolEnd keeps early-return order without opening extra turn or emitting parent kernel card', () => {
    const { tl, events, batch } = setup();
    batch.batchTaskParents.add('tc-batch-parent');
    const syncSpy = vi.spyOn(batch, 'syncBatchMembersFromAck');
    tl.onToolEnd({
      type: 'tool_execution_end',
      toolCallId: 'tc-batch-parent',
      toolName: 'task',
      result: { content: [{ type: 'text', text: 'batch done' }] },
      isError: false,
    });
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'tool.upsert' && e.toolCallId === 'tc-batch-parent')).toBe(false);
    expect(events.some((e) => e.type === 'turn.started')).toBe(false);
  });
});
