/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineEventEnvelope, SessionMeta, UnifiedMessage } from '@shared/types';
import { applyDesktopEnvelopeBatch, type DesktopProjectorHost } from './desktopEventProjector';
import { applyOpsWithFileToolTick, resetFileToolTicksForTest, useFileToolTickStore } from './fileToolTick';
import { emptyUi } from './chatStoreHelpers';
import type { ChatState } from './chatStoreTypes';

function makeHost(): DesktopProjectorHost & {
  activityLatestTurn: Map<string, number>;
  activityTerminalSessions: Set<string>;
  eventsLog: string[];
} {
  const activityLatestTurn = new Map<string, number>();
  const activityTerminalSessions = new Set<string>();
  const eventsLog: string[] = [];
  return {
    activityLatestTurn,
    activityTerminalSessions,
    eventsLog,
    towerDismissKey: 'towerDismissed',
    persistDismissMap: vi.fn(),
    mutateUi: (set, sid, fn) => {
      set((s) => {
        const prev = s.ui[sid] ?? emptyUi();
        const next = fn(prev);
        return next === prev ? s : { ui: { ...s.ui, [sid]: next } };
      });
    },
    mutateUiBatch: (set, updaters) => {
      set((s) => {
        const ui = { ...s.ui };
        for (const [sid, fn] of updaters) ui[sid] = fn(ui[sid] ?? emptyUi());
        return { ui };
      });
    },
    removePendingMessage: vi.fn(),
    sessionTurnBusy: (get, sid) => get().sessions.find((m) => m.id === sid)?.status === 'running',
    isBusyStatus: (status) => status === 'running' || status === 'starting' || status === 'awaiting',
    bumpSessionUpdatedAt: (sessions) => sessions,
    stampTurnStart: vi.fn(),
    clearActivity: (_set, _get, sid) => {
      eventsLog.push(`clearActivity:${sid}`);
    },
    clearCancelling: vi.fn(),
    noteActivity: (_set, _get, sid, event) => {
      eventsLog.push(`note:${event.type}`);
      if (event.type === 'turn.started') {
        activityLatestTurn.set(sid, event.turnId);
        activityTerminalSessions.delete(sid);
      } else if (event.type === 'user.echo') {
        activityTerminalSessions.delete(sid);
      }
    },
    touchHistory: vi.fn(),
    turnErrorRetryInFlight: () => false,
  };
}

function makeHarness(initial: Partial<ChatState>) {
  let state = {
    sessions: [] as SessionMeta[],
    ui: {},
    pendingMessages: {},
    dispatching: {},
    dispatchAcked: {},
    efforts: {},
    planPreview: {},
    turnRetry: {},
    hydrateSession: vi.fn(),
    setPlanPreview: vi.fn(),
    refreshWorktreePending: vi.fn(async () => undefined),
    ...initial,
  } as unknown as ChatState;
  const setCalls: number[] = [];
  const set = (updater: Partial<ChatState> | ((s: ChatState) => Partial<ChatState>)) => {
    setCalls.push(1);
    const patch = typeof updater === 'function' ? updater(state) : updater;
    state = { ...state, ...patch };
  };
  const get = () => state;
  return { get, set, setCalls };
}

afterEach(() => {
  resetFileToolTicksForTest();
});

describe('desktopProjectionTx & fileToolTick', () => {
  it('applies mixed batch in a single set() and preserves arrival-ordered activity state', () => {
    const meta: SessionMeta = {
      id: 's1',
      engine: 'codex',
      title: 't',
      cwd: '/repo',
      status: 'running',
      chatMode: 'work',
      modelId: 'm1',
      permissionMode: 'default',
      planMode: false,
      pinned: false,
      createdAt: 1,
      updatedAt: 1,
    } as SessionMeta;
    const h = makeHarness({
      sessions: [meta],
      ui: { s1: { ...emptyUi(), hydrated: true, messages: [] } },
      pendingMessages: { s1: [{ kind: 'user', id: 'u1', turnId: -1, text: 'hi', createdAt: 1 }] },
    });
    const host = makeHost();
    const envs: EngineEventEnvelope[] = [
      {
        sessionId: 's1',
        ts: 1,
        event: { type: 'user.echo', turnId: 2, messageId: 'u1', text: 'hi' } as never,
      },
      {
        sessionId: 's1',
        ts: 2,
        event: { type: 'modes.update', current: 'bypassPermissions', available: [], planMode: true } as never,
      },
      {
        sessionId: 's1',
        ts: 3,
        event: { type: 'turn.started', turnId: 2 } as never,
      },
      {
        sessionId: 's1',
        ts: 4,
        event: { type: 'text.delta', turnId: 2, text: 'ok' } as never,
      },
      {
        sessionId: 's1',
        ts: 5,
        event: { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' } as never,
      },
    ];

    applyDesktopEnvelopeBatch(h.set as never, h.get, host, envs);

    // 全部 Zustand 草稿合为单次 set()
    expect(h.setCalls.length).toBe(1);
    expect(h.get().pendingMessages.s1).toEqual([]);
    expect(h.get().sessions[0]?.permissionMode).toBe('bypassPermissions');
    // 迟到的旧 turn.ended(1) 不得将 turn.started(2) 锁进终态
    expect(host.activityLatestTurn.get('s1')).toBe(2);
    expect(host.activityTerminalSessions.has('s1')).toBe(false);
    expect(useFileToolTickStore.getState().ticks.s1).toBeUndefined();
  });

  it('fileToolTick ignores progress.transcript updates and handles multiple truncates', () => {
    const initial: UnifiedMessage[] = [
      {
        kind: 'tool_call',
        id: 't1',
        turnId: 1,
        toolCallId: 'tc1',
        title: 'subagent',
        toolKind: 'task',
        status: 'in_progress',
        createdAt: 1,
      },
      {
        kind: 'tool_call',
        id: 'e1',
        turnId: 1,
        toolCallId: 'tc2',
        title: 'Edit a.ts',
        toolKind: 'edit',
        status: 'completed',
        createdAt: 2,
      },
      { kind: 'text', id: 'x1', turnId: 1, text: 'tail', streaming: false, createdAt: 3 },
    ];

    const noop = applyOpsWithFileToolTick(initial, [
      {
        op: 'patchTool',
        id: 't1',
        patch: { progress: { transcriptAppend: [{ seq: 1, kind: 'text', text: 'chunk', ts: 1 }] } },
      } as never,
    ]);
    expect(noop.fileToolChanged).toBe(false);

    const settled = applyOpsWithFileToolTick(initial, [
      { op: 'patchTool', id: 't1', patch: { status: 'completed' } } as never,
    ]);
    expect(settled.fileToolChanged).toBe(true);

    const multiTrunc = applyOpsWithFileToolTick(initial, [
      { op: 'truncate', afterId: 't1' },
      { op: 'truncate', afterId: 'missing-anchor' },
    ]);
    expect(multiTrunc.fileToolChanged).toBe(true);
  });
});
