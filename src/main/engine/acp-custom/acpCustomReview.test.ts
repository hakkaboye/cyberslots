import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { CustomAcpProfileStore, type SafeStoragePort } from '../../config/customAcpProfileStore';
import { CustomAcpAdapter, type CustomAcpAdapterOptions } from './CustomAcpAdapter';
import { ACP_CUSTOM_WIRE_DECODER } from './acpWireDecoder';

type RpcHandler = (params: Record<string, unknown>, msg: { id: number; method: string }) => void | 'hold';

class FakeAcp {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly requests: Array<{ id: number; method: string; params: Record<string, unknown> }> = [];
  readonly handlers = new Map<string, RpcHandler>();
  configOptions: Array<Record<string, unknown>> = [];
  models: Record<string, unknown> | undefined;
  modes: Record<string, unknown> = { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'yolo' }, { id: 'plan' }] };
  private carry = '';

  constructor() {
    this.stdin.on('data', (chunk: Buffer) => {
      this.carry += chunk.toString('utf8');
      const lines = this.carry.split('\n');
      this.carry = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
        const params = msg.params ?? {};
        this.requests.push({ id: msg.id, method: msg.method, params });
        const handler = this.handlers.get(msg.method);
        if (handler) {
          if (handler(params, { id: msg.id, method: msg.method }) === 'hold') continue;
        } else {
          this.respondDefault(msg.id, msg.method, params);
        }
      }
    });
  }

  send(value: unknown): void {
    this.stdout.write(`${JSON.stringify(value)}\n`);
  }

  result(id: number, result: unknown): void {
    this.send({ jsonrpc: '2.0', id, result });
  }

  error(id: number, code: number, message: string): void {
    this.send({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private respondDefault(id: number, method: string, params: Record<string, unknown>): void {
    if (method === 'initialize') {
      this.result(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, fork: {}, close: {} },
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
        },
      });
      return;
    }
    if (method === 'session/new') {
      this.result(id, { sessionId: 'session-1', configOptions: this.configOptions, models: this.models, modes: this.modes });
      return;
    }
    if (method === 'session/load' || method === 'session/resume') {
      this.result(id, { sessionId: params.sessionId, configOptions: this.configOptions, models: this.models, modes: this.modes });
      return;
    }
    if (method === 'session/prompt') {
      this.result(id, { stopReason: 'end_turn' });
      return;
    }
    if (method === 'session/fork') {
      this.result(id, { sessionId: 'fork-2' });
      return;
    }
    if (method === 'session/set_model' || method === 'session/set_mode' || method === 'session/close') {
      this.result(id, {});
      return;
    }
    if (method === 'session/set_config_option') {
      const configId = String(params.configId ?? '');
      const value = String(params.value ?? '');
      this.configOptions = this.configOptions.map((opt) => opt.id === configId ? { ...opt, currentValue: value } : opt);
      this.result(id, { configOptions: this.configOptions });
      return;
    }
    this.error(id, -32601, 'Method not found');
  }
}

function safeStorage(): SafeStoragePort {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${plain}`),
    decryptString: (buf) => {
      const value = buf.toString();
      if (!value.startsWith('enc:')) throw new Error('bad ciphertext');
      return value.slice(4);
    },
  };
}

function options(model = 'alpha', effort = 'medium'): Array<Record<string, unknown>> {
  return [
    { id: 'model', category: 'model', currentValue: model, options: [{ value: 'alpha' }, { value: 'beta' }] },
    { id: 'thought_level', category: 'thought_level', currentValue: effort, options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
  ];
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Custom ACP review regressions', () => {
  let rootDir: string;
  let store: CustomAcpProfileStore;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'acp-review-'));
    store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: safeStorage() });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  async function makeAdapter(
    agent: FakeAcp,
    events: EngineEvent[],
    extra: Partial<CustomAcpAdapterOptions> = {},
  ): Promise<CustomAcpAdapter> {
    await store.upsert({ id: 'review', label: 'Review', enabled: true, command: process.execPath, args: [] });
    return new CustomAcpAdapter({
      profileId: 'review',
      cwd: rootDir,
      store,
      createTransport: () => ({
        stdin: agent.stdin,
        stdout: agent.stdout,
        dispose: async () => {
          agent.stdin.end();
          agent.stdout.end();
        },
      }),
      ...extra,
    }, (event) => events.push(event));
  }

  it('看门狗尊重 0=关闭，且待答权限不会被误判为僵死', async () => {
    vi.useFakeTimers();
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events, { turnTimeoutMin: 0 });
    const cancel = vi.spyOn(adapter, 'cancel');
    try {
      await adapter.start();
      agent.handlers.set('session/prompt', () => 'hold');
      const pending = adapter.prompt('held');
      await vi.advanceTimersByTimeAsync(0);
      vi.advanceTimersByTime(60 * 60_000);
      expect(cancel).not.toHaveBeenCalled();
      const req = agent.requests.find((r) => r.method === 'session/prompt')!;
      agent.result(req.id, { stopReason: 'end_turn' });
      await pending;
    } finally {
      await adapter.dispose();
    }

    const permissionAgent = new FakeAcp();
    const permissionEvents: EngineEvent[] = [];
    const permissionAdapter = await makeAdapter(permissionAgent, permissionEvents, { turnTimeoutMin: 1 });
    const permissionCancel = vi.spyOn(permissionAdapter, 'cancel');
    try {
      await permissionAdapter.start();
      permissionAgent.handlers.set('session/prompt', () => {
        permissionAgent.send({
          jsonrpc: '2.0', id: 801, method: 'session/request_permission',
          params: {
            sessionId: 'session-1',
            toolCall: { toolCallId: 'tc-1', title: 'Run command' },
            options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }],
          },
        });
        return 'hold';
      });
      const pending = permissionAdapter.prompt('needs approval');
      await vi.advanceTimersByTimeAsync(0);
      expect(permissionEvents.some((e) => e.type === 'permission.request')).toBe(true);
      vi.advanceTimersByTime(120_000);
      expect(permissionCancel).not.toHaveBeenCalled();
      const question = permissionEvents.find((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request')!;
      permissionAdapter.answerPermission(question.requestId, 'once');
      const req = permissionAgent.requests.find((r) => r.method === 'session/prompt')!;
      permissionAgent.result(req.id, { stopReason: 'end_turn' });
      await pending;
      expect(permissionCancel).not.toHaveBeenCalled();
    } finally {
      await permissionAdapter.dispose();
    }
  });

  it('next-turn 模型会在下一 prompt 前真实重试；控制请求超时后写链可继续', async () => {
    const agent = new FakeAcp();
    agent.configOptions = options();
    const events: EngineEvent[] = [];
    let modelCalls = 0;
    agent.handlers.set('session/set_config_option', (params, msg) => {
      if (params.configId !== 'model') return;
      modelCalls += 1;
      if (modelCalls === 1) {
        agent.result(msg.id, { configOptions: options('alpha', 'medium') });
        return;
      }
      agent.configOptions = options('beta', 'high');
      agent.result(msg.id, { configOptions: agent.configOptions });
    });
    const adapter = await makeAdapter(agent, events);
    try {
      await adapter.start();
      expect(await adapter.setModel('beta')).toBe('next-turn');
      await adapter.prompt('retry model');
      expect(modelCalls).toBe(2);
      expect(events.some((e) => e.type === 'models.update' && e.current === 'beta')).toBe(true);

      agent.handlers.set('session/set_mode', (_params, msg) => {
        agent.error(msg.id, -32603, 'mode write rejected');
      });
      await expect(adapter.setMode('yolo')).rejects.toThrow('mode write rejected');

      agent.handlers.delete('session/set_mode');
      let hold = true;
      agent.handlers.set('session/set_config_option', (params, msg) => {
        if (params.configId !== 'model') return;
        if (hold) {
          hold = false;
          return 'hold';
        }
        agent.configOptions = options('beta', 'high');
        agent.result(msg.id, { configOptions: agent.configOptions });
      });
      const shortTimeout = await makeAdapter(agent, [], { controlTimeoutMs: 10 });
      await shortTimeout.start();
      await expect(shortTimeout.setModel('beta')).rejects.toThrow(/timed out/);
      expect(await shortTimeout.setModel('beta')).toBe('hot');
      await shortTimeout.dispose();
    } finally {
      await adapter.dispose();
    }
  });

  it('resume 仅对明确不可用降级，内部错误与身份失配均 fail-closed', async () => {
    const internal = new FakeAcp();
    const adapter = await makeAdapter(internal, [], { resumeSessionId: 'old-session' });
    internal.handlers.set('session/resume', (_params, msg) => {
      internal.error(msg.id, -32603, 'internal failure');
    });
    await expect(adapter.start()).rejects.toThrow('internal failure');
    expect(internal.requests.some((r) => r.method === 'session/new')).toBe(false);
    await adapter.dispose();

    const mismatch = new FakeAcp();
    const mismatchAdapter = await makeAdapter(mismatch, [], { resumeSessionId: 'expected-old' });
    mismatch.handlers.set('session/resume', (_params, msg) => {
      mismatch.result(msg.id, { sessionId: 'different-new' });
    });
    await expect(mismatchAdapter.start()).rejects.toThrow(/identity mismatch/);
    expect(mismatch.requests.some((r) => r.method === 'session/new')).toBe(false);
    await mismatchAdapter.dispose();

    const unavailable = new FakeAcp();
    const events: EngineEvent[] = [];
    const fallbackAdapter = await makeAdapter(unavailable, events, { resumeSessionId: 'gone' });
    unavailable.handlers.set('session/resume', (_params, msg) => {
      unavailable.error(msg.id, -32004, 'Session not found');
    });
    await fallbackAdapter.start();
    expect(unavailable.requests.map((r) => r.method)).toEqual(['initialize', 'session/resume', 'session/load', 'session/set_mode']);
    expect(unavailable.requests.some((r) => r.method === 'session/new')).toBe(false);
    expect(events.some((e) => e.type === 'session.contextLost')).toBe(false);
    await fallbackAdapter.dispose();

    const loadFailure = new FakeAcp();
    const newEvents: EngineEvent[] = [];
    const newAdapter = await makeAdapter(loadFailure, newEvents, { resumeSessionId: 'gone-too' });
    loadFailure.handlers.set('session/resume', (_params, msg) => {
      loadFailure.error(msg.id, -32004, 'Session not found');
    });
    loadFailure.handlers.set('session/load', (_params, msg) => {
      loadFailure.error(msg.id, -32004, 'Session not found');
    });
    await newAdapter.start();
    expect(loadFailure.requests.map((r) => r.method)).toEqual(['initialize', 'session/resume', 'session/load', 'session/new', 'session/set_mode']);
    expect(newEvents.some((e) => e.type === 'session.contextLost')).toBe(true);
    await newAdapter.dispose();
  });

  it('fork 关闭失败不记成功，超时迟到分支也会关闭', async () => {
    const closeFailure = new FakeAcp();
    const adapter = await makeAdapter(closeFailure, []);
    closeFailure.handlers.set('session/close', (_params, msg) => {
      closeFailure.error(msg.id, -32603, 'close failed');
    });
    await adapter.start();
    expect(await adapter.fork()).toBeNull();
    await adapter.dispose();

    const late = new FakeAcp();
    const lateAdapter = await makeAdapter(late, []);
    late.handlers.set('session/fork', () => 'hold');
    await lateAdapter.start();
    vi.useFakeTimers();
    const pending = lateAdapter.fork();
    await vi.advanceTimersByTimeAsync(30_010);
    expect(await pending).toBeNull();
    const forkReq = late.requests.find((r) => r.method === 'session/fork')!;
    late.result(forkReq.id, { sessionId: 'late-fork' });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.requests.some((r) => r.method === 'session/close' && r.params.sessionId === 'late-fork')).toBe(true);
    await lateAdapter.dispose();
  });

  it('启动与运行期 current_mode_update 均同步 Plan 状态', async () => {
    const agent = new FakeAcp();
    agent.modes = { currentModeId: 'plan', availableModes: [{ id: 'default' }, { id: 'plan' }] };
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events);
    try {
      await adapter.start();
      expect(events.some((e) => e.type === 'modes.update' && e.planMode === true && e.planSupported === true)).toBe(true);
      agent.send({
        jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: 'session-1', update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' } },
      });
      await flush();
      expect(events.filter((e) => e.type === 'modes.update').at(-1)).toMatchObject({ planMode: false });
    } finally {
      await adapter.dispose();
    }
  });

  it('elicitation 保留自由文本且非法数值保持待答', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events);
    try {
      await adapter.start();
      agent.handlers.set('session/prompt', () => {
        agent.send({
          jsonrpc: '2.0', id: 811, method: 'elicitation/create',
          params: {
            sessionId: 'session-1', mode: 'form', message: 'Answer',
            requestedSchema: {
              type: 'object',
              properties: {
                note: { type: 'string', title: 'Note' },
                count: { type: 'integer', title: 'Count' },
              },
              required: ['note', 'count'],
            },
          },
        });
        return 'hold';
      });
      const pending = adapter.prompt('questions');
      await flush();
      const questions = events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');
      const textQuestion = questions.find((q) => q.title === 'Note')!;
      adapter.answerPermission(textQuestion.requestId, undefined, '  keep me\n');
      await flush();
      const numberQuestion = events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request').find((q) => q.title === 'Count')!;
      expect(adapter.answerPermission(numberQuestion.requestId, undefined, 'not-a-number')).toBe(false);
      expect(agent.requests.some((r) => r.method === 'elicitation/create')).toBe(false);
      expect(adapter.answerPermission(numberQuestion.requestId, undefined, '42')).toBe(true);
      agent.result(agent.requests.find((r) => r.method === 'session/prompt')!.id, { stopReason: 'end_turn' });
      await pending;
    } finally {
      await adapter.dispose();
    }
  });

  it('首次 prompt 失败会重种 systemPrompt，异 session 权限直接取消', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events, { systemPrompt: 'SYS-RULE', permissionMode: 'yolo' });
    try {
      await adapter.start();
      let calls = 0;
      agent.handlers.set('session/prompt', (_params, msg) => {
        calls += 1;
        if (calls === 1) agent.error(msg.id, -32603, 'first failed');
        else agent.result(msg.id, { stopReason: 'end_turn' });
      });
      await adapter.prompt('first');
      await adapter.prompt('retry');
      const promptCalls = agent.requests.filter((r) => r.method === 'session/prompt');
      expect(promptCalls).toHaveLength(2);
      for (const call of promptCalls) {
        expect(JSON.stringify(call.params.prompt)).toContain('SYS-RULE');
      }

      agent.handlers.set('session/prompt', () => {
        agent.send({
          jsonrpc: '2.0', id: 812, method: 'session/request_permission',
          params: {
            sessionId: 'other-session',
            toolCall: { toolCallId: 'other', title: 'Other session' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          },
        });
        return 'hold';
      });
      const pending = adapter.prompt('wrong session permission');
      await flush();
      expect(events.some((e) => e.type === 'permission.request' && e.title === 'Other session')).toBe(false);
      agent.result(agent.requests.filter((r) => r.method === 'session/prompt').at(-1)!.id, { stopReason: 'end_turn' });
      await pending;
    } finally {
      await adapter.dispose();
    }
  });

  it('工具正文全量保留，命令回显只剥精确前缀', () => {
    const large = `😀${'x'.repeat(40_000)}`;
    const decoded = ACP_CUSTOM_WIRE_DECODER({
      jsonrpc: '2.0', method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call_update', toolCallId: 'tc-large', status: 'completed',
          rawInput: { command: 'ls' },
          rawOutput: `ls\n${large}`,
        },
      },
    }, {});
    expect(decoded.intents[0]).toMatchObject({ content: { text: large } });

    const preview = ACP_CUSTOM_WIRE_DECODER({
      jsonrpc: '2.0', method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call_update', toolCallId: 'tc-preview', status: 'completed',
          rawInput: { value: '😀'.repeat(5_000) },
        },
      },
    }, {});
    expect(JSON.stringify(preview.intents[0])).not.toContain('\n…');
  });

  it('resume 累计水位按帧差分；无可靠基线时只建基线不重复入账', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events, {
      resumeSessionId: 'session-1',
      initialPromptUsageBaseline: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 50 },
    });
    try {
      await adapter.start();
      agent.handlers.set('session/prompt', (_params, msg) => {
        agent.result(msg.id, {
          stopReason: 'end_turn',
          usage: { inputTokens: 105, cachedReadTokens: 15, outputTokens: 60 },
        });
      });
      await adapter.prompt('delta');
      const ended = events.find((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended')!;
      expect(ended.usage).toMatchObject({ inputTokens: 20, cachedInputTokens: 5, outputTokens: 10 });
      expect(events.some((e) => e.type === 'session.meta' && e.patch.customAcpPromptUsageBaseline)).toBe(true);
    } finally {
      await adapter.dispose();
    }

    const noBaselineAgent = new FakeAcp();
    const noBaselineEvents: EngineEvent[] = [];
    const noBaselineAdapter = await makeAdapter(noBaselineAgent, noBaselineEvents, { resumeSessionId: 'session-1' });
    try {
      await noBaselineAdapter.start();
      noBaselineAgent.handlers.set('session/prompt', (_params, msg) => {
        noBaselineAgent.result(msg.id, {
          stopReason: 'end_turn',
          usage: { inputTokens: 200, cachedReadTokens: 20, outputTokens: 100 },
        });
      });
      await noBaselineAdapter.prompt('baseline only');
      const ended = noBaselineEvents.find((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended')!;
      expect(ended.usage?.inputTokens ?? 0).toBe(0);
      expect(ended.usage?.outputTokens ?? 0).toBe(0);
      expect(noBaselineEvents.some((e) => e.type === 'session.meta' && e.patch.customAcpPromptUsageBaseline)).toBe(true);
    } finally {
      await noBaselineAdapter.dispose();
    }
  });

  it('无模型元数据时默认值明确回退，不展示幽灵当前值', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events, { initialModel: 'ghost', initialEffort: 'ultra' });
    try {
      await adapter.start();
      expect(events.some((e) => e.type === 'models.update' && e.current === '' && e.available.length === 0)).toBe(true);
      expect(events.some((e) => e.type === 'thinking.update' && e.current === '' && e.available.length === 0)).toBe(true);
      expect(events.filter((e) => e.type === 'system.notice').length).toBeGreaterThanOrEqual(2);
    } finally {
      await adapter.dispose();
    }
  });

  it('取消宽限后旧 prompt 未结算时拒绝新回合，避免串用量', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events, { cancelGraceMs: 1 });
    try {
      await adapter.start();
      agent.handlers.set('session/prompt', () => 'hold');
      const first = adapter.prompt('first');
      await flush();
      await adapter.cancel();
      await first;
      await expect(adapter.prompt('second')).rejects.toThrow(/still settling/);
      expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
      agent.result(agent.requests.find((r) => r.method === 'session/prompt')!.id, {
        stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 50 },
      });
      await flush();
      expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
    } finally {
      await adapter.dispose();
    }
  });

  it('计数器复位按新周期入账，空 usage 不覆盖既有基线', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events);
    try {
      await adapter.start();
      const responses = [
        { inputTokens: 100, cachedReadTokens: 10, outputTokens: 50 },
        { inputTokens: 10, cachedReadTokens: 2, outputTokens: 5 },
        {},
        { inputTokens: 12, cachedReadTokens: 3, outputTokens: 6 },
      ];
      let index = 0;
      agent.handlers.set('session/prompt', (_params, msg) => {
        agent.result(msg.id, { stopReason: 'end_turn', usage: responses[index++] });
      });
      for (let i = 0; i < responses.length; i += 1) await adapter.prompt(`turn-${i}`);
      const usages = events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended').map((e) => e.usage);
      expect(usages[0]).toMatchObject({ inputTokens: 110, cachedInputTokens: 10, outputTokens: 50 });
      expect(usages[1]).toMatchObject({ inputTokens: 12, cachedInputTokens: 2, outputTokens: 5 });
      expect(usages[2]?.inputTokens ?? 0).toBe(0);
      expect(usages[3]).toMatchObject({ inputTokens: 3, cachedInputTokens: 1, outputTokens: 1 });
    } finally {
      await adapter.dispose();
    }
  });

  it('启动前选择的权限与 Plan 在 session open 后先于 prompt 应用', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events);
    try {
      await adapter.setMode('yolo');
      await adapter.setPlanMode(true);
      await adapter.start();
      await adapter.prompt('after offline controls');
      const methods = agent.requests.map((r) => r.method);
      expect(methods.indexOf('session/set_mode')).toBeGreaterThanOrEqual(0);
      expect(methods.indexOf('session/prompt')).toBeGreaterThan(methods.indexOf('session/set_mode'));
      const modeCalls = agent.requests.filter((r) => r.method === 'session/set_mode');
      expect(modeCalls.map((r) => r.params.modeId)).toEqual(['yolo', 'plan']);
      expect(events.some((e) => e.type === 'modes.update' && e.planMode === true)).toBe(true);
    } finally {
      await adapter.dispose();
    }
  });

  it('deferred effort 失败时 session.meta 回写真实档位', async () => {
    const agent = new FakeAcp();
    agent.configOptions = options('alpha', 'medium');
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events);
    try {
      await adapter.start();
      agent.handlers.set('session/set_config_option', (_params, msg) => {
        agent.error(msg.id, -32601, 'Method not found');
      });
      expect(await adapter.setEffort('high')).toEqual({ effect: 'next-turn', effective: 'high' });
      await adapter.prompt('effort fallback');
      expect(events.some((e) => e.type === 'session.meta' && e.patch.effort === 'medium')).toBe(true);
    } finally {
      await adapter.dispose();
    }
  });
});
