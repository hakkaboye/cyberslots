import { describe, expect, it, vi } from 'vitest';
import type { RemoteEngineSettingsCatalog } from '@shared/remote';
import type { SettingsStore } from '../config/settings';
import type { listAvailableEngines } from '../engine/engineCatalogFacade';

type EngineAvailability = Awaited<ReturnType<typeof listAvailableEngines>>[number];

const mockedCatalog = vi.hoisted(() => ({
  avail: [] as EngineAvailability[],
  catalog: undefined as RemoteEngineSettingsCatalog | undefined,
}));

vi.mock('../engine/engineCatalogFacade', () => ({
  listAvailableEngines: vi.fn(async () => mockedCatalog.avail),
  getEngineSettingsCatalog: vi.fn(async () => mockedCatalog.catalog),
}));

import { createXAgentCatalogPort, createXAgentSessionPort } from './sessionPortImpl';

function makeSettings(engineDefaults: Record<string, { modelId?: string; effort?: string }> = {}): SettingsStore {
  return {
    get: () => ({ engineDefaults }),
  } as unknown as SettingsStore;
}

describe('createXAgentCatalogPort', () => {
  it('propagates per-model defaultEffort, prioritizes engineDefaults, clamps narrow models, and obeys fallbackToMaxEffort=false', async () => {
    mockedCatalog.avail = [
      { id: 'codex', available: true },
      { id: 'kimi', available: true },
      { id: 'claude', available: true },
    ] as unknown as EngineAvailability[];
    mockedCatalog.catalog = {
      codex: {
        models: [
          { value: 'gpt-5.4', label: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
          { value: 'o3', label: 'o3', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
          { value: 'plain', label: 'Plain', efforts: [] },
        ],
        defaultEfforts: ['low', 'medium', 'high'],
        defaultModelId: 'gpt-5.4',
        defaultEffort: 'medium',
      },
      kimi: {
        models: [
          { value: 'kimi/k3', label: 'K3', efforts: ['off', 'low', 'high', 'max'] },
        ],
        defaultEfforts: ['off', 'low', 'high', 'max'],
        defaultModelId: 'kimi/k3',
      },
      claude: {
        models: [
          { value: 'haiku', label: 'Claude Haiku', efforts: [] },
        ],
        defaultEfforts: [],
        defaultModelId: 'haiku',
      },
    };

    const port = createXAgentCatalogPort(
      makeSettings({
        // Narrow model o3 clamps xhigh -> high
        codex: { modelId: 'o3', effort: 'xhigh' },
        // Claude Haiku is in catalog with efforts:[] -> stale configured effort is cleared
        claude: { modelId: 'haiku', effort: 'max' },
        // Kimi has no engineDefaults & no catalog defaultEffort -> fallbackToMaxEffort=false keeps defaultEffort undefined
      }),
    );

    const snapshot = await port.getCatalog();
    const byId = Object.fromEntries(snapshot.map((entry) => [entry.id, entry]));

    expect(byId.codex).toMatchObject({
      id: 'codex',
      available: true,
      defaultModelId: 'o3',
      defaultEffort: 'high',
    });
    expect(byId.codex!.models).toEqual([
      { id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
      { id: 'o3', label: 'o3', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { id: 'plain', label: 'Plain', efforts: [] },
    ]);

    expect(byId.kimi).toMatchObject({
      id: 'kimi',
      defaultModelId: 'kimi/k3',
    });
    expect(byId.kimi!.defaultEffort).toBeUndefined();

    expect(byId.claude).toMatchObject({
      id: 'claude',
      defaultModelId: 'haiku',
    });
    expect(byId.claude!.defaultEffort).toBeUndefined();
  });

  it('preserves configured engineDefaults when catalog is unavailable or configured model is absent', async () => {
    mockedCatalog.avail = [{ id: 'codex', available: true }] as unknown as EngineAvailability[];
    mockedCatalog.catalog = undefined;

    const port = createXAgentCatalogPort(makeSettings({ codex: { modelId: 'custom-slug', effort: 'medium' } }));
    const [codex] = await port.getCatalog();
    expect(codex).toEqual({
      id: 'codex',
      available: true,
      defaultModelId: 'custom-slug',
      defaultEffort: 'medium',
      models: undefined,
    });
  });

  it('createDerivedSession passes effort=null when resolved effort is undefined to avoid engineDefaults re-injection', async () => {
    const createMock = vi.fn(async () => ({ id: 'child-1' }));
    const port = createXAgentSessionPort(
      { create: createMock } as never,
      makeSettings({ codex: { modelId: 'plain', effort: 'high' } }),
      (x) => x,
      () => 0,
    );
    await port.createDerivedSession({
      engine: 'codex',
      cwd: '/repo',
      modelId: 'plain',
      effort: undefined,
      permissionMode: 'default',
      planMode: false,
      title: 'Subagent',
      parentSessionId: 'p-1',
      derivedKind: 'xagent',
    });
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'plain', effort: null }));
  });

  it('configureDerivedForReuse rehomes Antigravity slot before setModel and clamps effort to target slot', async () => {
    const order: string[] = [];
    const rehome = vi.fn(async () => {
      order.push('rehome');
      return true;
    });
    const setModel = vi.fn(async () => {
      order.push('setModel');
    });
    const clamp = vi.fn((_sid: string, _effort: string | undefined) => {
      order.push('clamp');
      return 'high';
    });
    const setEffort = vi.fn((_sid: string, effort: string | null) => {
      order.push(`setEffort:${effort}`);
    });
    const port = createXAgentSessionPort(
      {
        metaOf: () => ({ id: 'child-agy', engine: 'antigravity', modelId: 'gemini-3-flash', permissionMode: 'default' }),
        rehomeAntigravitySlotForModel: rehome,
        setModel,
        setMode: vi.fn(),
        clampAntigravityEffortForSession: clamp,
        setEffort,
      } as never,
      makeSettings({}),
      (x) => x,
      () => 0,
    );
    await port.configureDerivedForReuse('child-agy', {
      modelId: 'claude-opus-4-6',
      effort: 'xhigh',
      permissionMode: 'default',
    });
    expect(rehome).toHaveBeenCalledWith('child-agy', 'claude-opus-4-6', 'xhigh');
    expect(setModel).toHaveBeenCalledWith('child-agy', 'claude-opus-4-6');
    expect(clamp).toHaveBeenCalledWith('child-agy', 'xhigh', 'claude-opus-4-6');
    expect(setEffort).toHaveBeenCalledWith('child-agy', 'high');
    expect(order).toEqual(['rehome', 'setModel', 'clamp', 'setEffort:high']);
  });

  it('prompt 透传 userMessageId 到 SessionManager.prompt 第 5 参，且 ChildRunner 仅对 resumed 复用旧会话传 undefined，initial/retask/restarted_with_handover/sendFollowUp 均生成 UUID', async () => {
    const promptMock = vi.fn(async () => ({ delivered: true }));
    const port = createXAgentSessionPort(
      { prompt: promptMock } as never,
      makeSettings({}),
      (x) => x,
      () => 0,
    );
    await port.prompt('child-1', 'task body', ['a.png'], 'high', 'auto', undefined, undefined, 'msg-uuid-1');
    expect(promptMock).toHaveBeenCalledWith(
      'child-1',
      'task body',
      ['a.png'],
      'high',
      'msg-uuid-1',
      'auto',
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
    );
    await port.prompt('child-1', 'resume body', undefined, undefined, 'auto');
    expect(promptMock).toHaveBeenLastCalledWith(
      'child-1',
      'resume body',
      undefined,
      undefined,
      undefined,
      'auto',
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
    );

    // 验证 ChildRunner 三个派发点：initial 与 retask 传 UUID、opts.resume 传 undefined、sendFollowUp  idle 回退传 UUID
    const { ChildRunner } = await import('./ChildRunner');
    const seenUserIds: Array<string | undefined> = [];
    const childMeta = {
      id: 'c-runner',
      engine: 'codex',
      cwd: '/repo',
      modelId: 'gpt-5.4',
      permissionMode: 'default',
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
    };
    const sessionsPort = {
      createDerivedSession: vi.fn(async () => childMeta),
      metaOf: vi.fn(() => childMeta),
      statusOf: vi.fn(() => 'idle'),
      transcript: vi.fn(() => ''),
      subscribe: vi.fn(() => () => undefined),
      steer: vi.fn(async () => false),
      cancel: vi.fn(async () => undefined),
      closeDerived: vi.fn(async () => undefined),
      configureDerivedForReuse: vi.fn(async () => undefined),
      injectHostEvent: vi.fn(() => true),
      hasSession: vi.fn(() => true),
      settleWindowMs: vi.fn(() => 10),
      automatedPromptBlockingStatus: vi.fn(() => undefined),
      pendingAccountRecovery: vi.fn(() => undefined),
      createSubagentStream: vi.fn(() => ({
        setLine: vi.fn(),
        pushText: vi.fn(),
        pushThink: vi.fn(),
        close: vi.fn(),
        cancel: vi.fn(),
        transcript: '',
      })),
      prompt: vi.fn(async (_sid, _text, _atts, _eff, _origin, _extras, _cmdId, userMessageId) => {
        seenUserIds.push(userMessageId);
        return { delivered: true };
      }),
    };
    const makeRec = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      parentSessionId: 'p-1',
      childSessionId: 'c-runner',
      engine: 'codex' as const,
      role: 'reviewer',
      prompt: 'check code',
      status: 'interrupted' as const,
      interruptedByRestart: true,
      createdAt: 1,
      updatedAt: 1,
      access: 'shared' as const,
      depth: 0,
      timeoutMin: 5,
      ...extra,
    });
    const records = new Map<string, ReturnType<typeof makeRec>>([
      ['t-init', makeRec('t-init', { status: 'spawning', childSessionId: undefined, interruptedByRestart: undefined })],
      ['t-retask', makeRec('t-retask', { status: 'spawning', childSessionId: undefined, interruptedByRestart: undefined })],
      ['t-resumed', makeRec('t-resumed', { status: 'failed', closeReason: 'failed', initialPrompt: 'orig' })],
      ['t-handover', makeRec('t-handover', { status: 'failed', closeReason: 'failed', initialPrompt: 'orig', childSessionId: undefined })],
      ['t-follow', makeRec('t-follow', { status: 'running', interruptedByRestart: undefined })],
    ]);
    const storePort = {
      get: vi.fn((id: string) => records.get(id)),
      listByParent: vi.fn(() => []),
      update: vi.fn((id: string, patch: Record<string, unknown>) => {
        const next = { ...(records.get(id) ?? makeRec(id)), ...patch };
        records.set(id, next);
        return next;
      }),
      flushNow: vi.fn(),
      touchActivity: vi.fn(),
    };
    const hooksPort = {
      onTaskChanged: vi.fn(),
      onTerminal: vi.fn(),
      emitParent: vi.fn(),
      emitHostBg: vi.fn(),
      clearPermission: vi.fn(),
      recordPeakConcurrency: vi.fn(),
    };
    const relayPort = { cancelForTask: vi.fn() };
    const runner = new ChildRunner(sessionsPort as never, storePort as never, relayPort as never, hooksPort as never);

    // 1) initial → 生成 UUID
    await runner.start(records.get('t-init') as never, 'initial body', undefined, 5);
    expect(seenUserIds).toHaveLength(1);
    expect(typeof seenUserIds[0]).toBe('string');

    // 2) retask → 生成 UUID
    await runner.start(records.get('t-retask') as never, 'retask body', undefined, 5, {
      retask: { mode: 'retasked', reuseChildSessionId: 'c-runner', executionPrompt: 'retask exec' },
    } as never);
    expect(seenUserIds).toHaveLength(2);
    expect(typeof seenUserIds[1]).toBe('string');

    // 3) resume('resumed') 复用原会话 → 必须传 undefined
    await runner.start(records.get('t-resumed') as never, 'resume body', undefined, 5, {
      resume: { mode: 'resumed', reuseChildSessionId: 'c-runner', executionPrompt: 'continue' },
    } as never);
    expect(seenUserIds).toHaveLength(3);
    expect(seenUserIds[2]).toBeUndefined();

    // 4) resume('restarted_with_handover') 新建空会话 → 必须生成 UUID
    await runner.start(records.get('t-handover') as never, 'handover body', undefined, 5, {
      resume: { mode: 'restarted_with_handover', executionPrompt: 'handover exec' },
    } as never);
    expect(seenUserIds).toHaveLength(4);
    expect(typeof seenUserIds[3]).toBe('string');

    // 5) sendFollowUp idle 回退 → 生成 UUID
    const runCtx = {
      task: makeRec('t-follow', { status: 'running' }),
      childSessionId: 'c-runner',
      turnId: 1,
      live: { phase: 'starting', updatedAt: 1, thinkingChars: 0, outputChars: 0, toolCallCount: 0 },
      settled: false,
      cancelled: false,
      timedOut: false,
      stopGate: false,
      preserveForRestart: false,
      unsubs: [],
      output: '',
      thinking: '',
      transcript: '',
      toolCount: 0,
      initialTranscriptBaseline: '',
    };
    (runner as unknown as { runs: Map<string, typeof runCtx> }).runs.set('t-follow', runCtx);
    const follow = await runner.sendFollowUp('t-follow', 'follow up');
    expect(follow).toEqual({ ok: true, steered: false });
    expect(seenUserIds).toHaveLength(5);
    expect(typeof seenUserIds[4]).toBe('string');

    for (const id of ['t-init', 't-retask', 't-resumed', 't-handover', 't-follow']) {
      await runner.cancel(id).catch(() => undefined);
    }
  });
});
