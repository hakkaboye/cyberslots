import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import type { EngineEvent } from '@shared/types';
import { readOnlySpecOf } from '@shared/engines/readOnlySpec';
import { sessionPolicyFor } from '@shared/sessionPolicy';

import type { FacetedEngineAdapter } from '../engine/EngineAdapter';
import type { AdapterFactoryContext } from '../engine/session/sessionTypes';
import { syntheticCardId } from '../engine/toolCard';
import { isPathWithinPhysical } from '../util/pathIdentity';
import { consumeRaceScriptStep } from './raceScript';

interface ReplayPending {
  events: SafeReplayEvent[];
  index: number;
  requestId: string;
  turnId: number;
  lastToolCallId?: string;
}

interface SafeReplayEvent {
  type: string;
  data: Record<string, unknown>;
}

const REPLAY_ALLOWED_TYPES = new Set([
  'session.status',
  'models.update',
  'modes.update',
  'commands.update',
  'thinking.update',
  'usage.update',
  'thinking.delta',
  'text.delta',
  'plan.document',
  'tool.upsert',
  'permission.request',
  'permission.resolved',
  'turn.started',
  'turn.ended',
  'session.meta',
  'background.status',
  'background.task.upsert',
  'background.task.settled',
  'background.task.reset',
  'goal.update',
  'system.notice',
  'steer.confirmed',
]);
const REPLAY_TURN_EVENT_TYPES = new Set(['text.delta', 'thinking.delta', 'plan.document', 'tool.upsert']);
const REPLAY_FORBIDDEN_KEYS = new Set([
  'cwd',
  'workspaceRoots',
  'worktree',
  'transcriptDir',
  'repoRoot',
  'rootDir',
  'gitRoot',
  'engineSessionCwd',
  'workflowRoot',
]);
const REPLAY_MAX_EVENTS = 5000;
const REPLAY_MAX_FIXTURE_BYTES = 16 * 1024 * 1024;
const REPLAY_ALLOWED_META_KEYS = new Set(['title', 'agentPreset']);

function cloneReplayValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return value.length > 200_000 ? value.slice(0, 200_000) : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return undefined;
  if (depth >= 6) return undefined;
  if (Array.isArray(value)) {
    return value.slice(0, 500).map((item) => cloneReplayValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (REPLAY_FORBIDDEN_KEYS.has(key)) continue;
    const cloned = cloneReplayValue(item, depth + 1);
    if (cloned !== undefined) out[key] = cloned;
  }
  return out;
}

function cloneReplayObject(value: Record<string, unknown>): Record<string, unknown> {
  const cloned = cloneReplayValue(value);
  return cloned && typeof cloned === 'object' && !Array.isArray(cloned) ? (cloned as Record<string, unknown>) : {};
}

function parseReplayOptions(raw: Record<string, unknown>): Array<{ optionId: string; name: string; kind: string; description?: string }> {
  const out: Array<{ optionId: string; name: string; kind: string; description?: string }> = [];
  if (Array.isArray(raw.options)) {
    for (const option of raw.options.slice(0, 32)) {
      if (!option || typeof option !== 'object' || Array.isArray(option)) continue;
      const value = option as Record<string, unknown>;
      if (typeof value.optionId !== 'string' || !value.optionId) continue;
      const kind = typeof value.kind === 'string' && value.kind ? value.kind : 'allow_once';
      out.push({
        optionId: value.optionId,
        name: typeof value.name === 'string' && value.name ? value.name : value.optionId,
        kind,
        ...(typeof value.description === 'string' ? { description: value.description } : {}),
      });
    }
  }
  if (out.length === 0 && Array.isArray(raw.optionIds)) {
    for (const id of raw.optionIds.slice(0, 32)) {
      if (typeof id !== 'string' || !id) continue;
      out.push({ optionId: id, name: id, kind: id === 'skip' ? 'reject_once' : 'allow_once' });
    }
  }
  if (out.length === 0) {
    out.push({ optionId: 'allow', name: 'allow', kind: 'allow_once' });
    out.push({ optionId: 'deny', name: 'deny', kind: 'reject_once' });
  }
  return out;
}

function parseReplayEvents(rawEvents: unknown[]): SafeReplayEvent[] {
  if (rawEvents.length === 0 || rawEvents.length > REPLAY_MAX_EVENTS) {
    throw new Error('Harness replay fixture has an invalid event count');
  }
  const parsed: SafeReplayEvent[] = [];
  for (let index = 0; index < rawEvents.length; index += 1) {
    const raw = rawEvents[index];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof (raw as { type?: unknown }).type !== 'string') {
      throw new Error(`Harness replay fixture event at index ${index} is malformed`);
    }
    const record = raw as Record<string, unknown>;
    const type = record.type as string;
    if (!REPLAY_ALLOWED_TYPES.has(type)) {
      throw new Error(`Harness replay fixture event at index ${index} has an unsupported type`);
    }
    const rest: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (key !== 'type' && key !== 'turnId' && key !== 'requestId') rest[key] = value;
    }
    switch (type) {
      case 'session.meta': {
        const patch = rest.patch;
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) continue;
        const safePatch: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
          if (!REPLAY_ALLOWED_META_KEYS.has(key)) continue;
          if (typeof value !== 'string') continue;
          safePatch[key] = value.slice(0, 4096);
        }
        if (Object.keys(safePatch).length === 0) continue;
        parsed.push({ type, data: { patch: safePatch } });
        continue;
      }
      case 'permission.resolved':
      case 'steer.confirmed':
        continue;
      case 'turn.started':
        parsed.push({ type, data: {} });
        continue;
      case 'permission.request': {
        const options = parseReplayOptions(rest);
        const optionIds = Array.isArray(rest.optionIds)
          ? rest.optionIds.filter((id): id is string => typeof id === 'string').slice(0, 32)
          : options.map((option) => option.optionId);
        parsed.push({
          type,
          data: {
            options,
            optionIds,
            ...(typeof rest.isQuestion === 'boolean' ? { isQuestion: rest.isQuestion } : {}),
            ...(typeof rest.multiSelect === 'boolean' ? { multiSelect: rest.multiSelect } : {}),
            ...(typeof rest.canBack === 'boolean' ? { canBack: rest.canBack } : {}),
            ...(typeof rest.planReview === 'boolean' ? { planReview: rest.planReview } : {}),
            ...(typeof rest.planReviewIntent === 'boolean' ? { planReviewIntent: rest.planReviewIntent } : {}),
            ...(typeof rest.background === 'boolean' ? { background: rest.background } : {}),
            ...(typeof rest.title === 'string' ? { title: rest.title.slice(0, 4096) } : {}),
            ...(typeof rest.body === 'string' ? { body: rest.body.slice(0, 65536) } : {}),
          },
        });
        continue;
      }
      case 'turn.ended': {
        const safe = cloneReplayObject(rest);
        const end: Record<string, unknown> = {
          stopReason: typeof safe.stopReason === 'string' && safe.stopReason ? safe.stopReason : 'end_turn',
          showStats: typeof safe.showStats === 'boolean' ? safe.showStats : true,
        };
        for (const key of [
          'backgroundPending',
          'backgroundKind',
          'userStopped',
          'durationMs',
          'apiDurationMs',
          'outputDurationMs',
          'subagentDurationMs',
          'resolvedModel',
          'modelId',
          'effort',
          'usage',
        ]) {
          if (safe[key] !== undefined) end[key] = safe[key];
        }
        parsed.push({ type, data: end });
        continue;
      }
      case 'session.status': {
        if (typeof rest.status !== 'string' || !rest.status) {
          throw new Error(`Harness replay fixture event at index ${index} has no session status`);
        }
        parsed.push({ type, data: { status: rest.status } });
        continue;
      }
      case 'text.delta':
      case 'thinking.delta': {
        if (typeof rest.text !== 'string') {
          throw new Error(`Harness replay fixture event at index ${index} has no text payload`);
        }
        parsed.push({ type, data: cloneReplayObject(rest) });
        continue;
      }
      case 'plan.document': {
        if (typeof rest.text !== 'string') {
          throw new Error(`Harness replay fixture event at index ${index} has no text payload`);
        }
        const data: Record<string, unknown> = {
          text: rest.text.length > 200_000 ? rest.text.slice(0, 200_000) : rest.text,
        };
        if (typeof rest.questionRequestId === 'string' && rest.questionRequestId) {
          data.questionRequestId = rest.questionRequestId.slice(0, 256);
        }
        parsed.push({ type, data });
        continue;
      }
      case 'commands.update': {
        if (!Array.isArray(rest.commands)) continue;
        parsed.push({ type, data: cloneReplayObject(rest) });
        continue;
      }
      case 'background.status': {
        if (typeof rest.alive !== 'number' || typeof rest.pending !== 'number') continue;
        parsed.push({ type, data: cloneReplayObject(rest) });
        continue;
      }
      case 'background.task.upsert': {
        const task = rest.task;
        if (!task || typeof task !== 'object' || Array.isArray(task)) continue;
        const safeTask = cloneReplayObject(task as Record<string, unknown>);
        if (typeof safeTask.id !== 'string' || typeof safeTask.status !== 'string') continue;
        parsed.push({ type, data: { task: safeTask } });
        continue;
      }
      case 'background.task.settled': {
        if (typeof rest.taskId !== 'string' || !rest.taskId) continue;
        parsed.push({ type, data: cloneReplayObject(rest) });
        continue;
      }
      case 'tool.upsert': {
        const safe = cloneReplayObject(rest);
        for (const key of ['toolCallId', 'toolName', 'toolKind', 'status', 'title']) {
          if (safe[key] !== undefined && typeof safe[key] !== 'string') delete safe[key];
        }
        if (safe.locations !== undefined) {
          safe.locations = Array.isArray(safe.locations)
            ? safe.locations.filter((item): item is string => typeof item === 'string')
            : [];
        }
        parsed.push({ type, data: safe });
        continue;
      }
      case 'system.notice':
        parsed.push({ type, data: cloneReplayObject(rest) });
        continue;
      default:
        parsed.push({ type, data: cloneReplayObject(rest) });
        continue;
    }
  }
  return parsed;
}

const REPLAY_TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'error']);

export function createScriptedHarnessAdapter(ctx: AdapterFactoryContext): FacetedEngineAdapter {
  let turn = 0;
  let activeTurn: number | undefined;
  let started = false;
  let disposed = false;
  let replayPending: ReplayPending | undefined;
  let replayOpenToolIds = new Map<string, string[]>();
  let lastSessionStatus = '';

  const resolveReplayToolCallId = (data: Record<string, unknown>): string => {
    if (typeof data.toolCallId === 'string' && data.toolCallId) return data.toolCallId;
    const key = typeof data.toolName === 'string' && data.toolName ? data.toolName : '__anon__';
    const queue = replayOpenToolIds.get(key) ?? [];
    const status = typeof data.status === 'string' ? data.status : '';
    const isTerminal = REPLAY_TERMINAL_TOOL_STATUSES.has(status);
    let id = queue[0];
    if (id) {
      if (isTerminal) {
        queue.shift();
        if (queue.length === 0) replayOpenToolIds.delete(key);
      }
      return id;
    }
    id = syntheticCardId('harness');
    if (!isTerminal) {
      queue.push(id);
      replayOpenToolIds.set(key, queue);
    }
    return id;
  };

  const emit = (event: EngineEvent): void => {
    if (disposed) return;
    if (event.type === 'session.status') lastSessionStatus = event.status;
    ctx.sink(event);
  };
  const finish = (turnId: number, stopReason: string): void => {
    if (activeTurn !== turnId) return;
    activeTurn = undefined;
    emit({
      type: 'turn.ended',
      turnId,
      stopReason,
      showStats: true,
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    emit({ type: 'session.status', status: 'idle' });
  };

  const emitReplayPermission = (data: Record<string, unknown>, turnId: number, requestId: string): void => {
    if (data.background !== true) emit({ type: 'session.status', status: 'awaiting' });
    emit({
      type: 'permission.request',
      turnId,
      requestId,
      title: typeof data.title === 'string' && data.title ? data.title : 'Harness replay question',
      options: data.options,
      optionIds: data.optionIds,
      ...(typeof data.isQuestion === 'boolean' ? { isQuestion: data.isQuestion } : {}),
      ...(typeof data.multiSelect === 'boolean' ? { multiSelect: data.multiSelect } : {}),
      ...(typeof data.canBack === 'boolean' ? { canBack: data.canBack } : {}),
      ...(typeof data.planReview === 'boolean' ? { planReview: data.planReview } : {}),
      ...(typeof data.planReviewIntent === 'boolean' ? { planReviewIntent: data.planReviewIntent } : {}),
      ...(typeof data.background === 'boolean' ? { background: data.background } : {}),
      ...(typeof data.body === 'string' ? { body: data.body } : {}),
    } as unknown as EngineEvent);
  };

  const drainReplay = async (): Promise<void> => {
    const pending = replayPending;
    if (!pending) return;
    while (pending.index < pending.events.length) {
      const item = pending.events[pending.index]!;
      pending.index += 1;
      if (item.type === 'turn.started') {
        if (activeTurn === undefined) {
          activeTurn = ++turn;
          replayOpenToolIds = new Map();
          pending.lastToolCallId = undefined;
          emit({ type: 'turn.started', turnId: activeTurn });
          emit({ type: 'session.status', status: 'running' });
        }
        continue;
      }
      if (item.type === 'permission.request') {
        if (activeTurn === undefined) continue;
        pending.requestId = randomUUID();
        emitReplayPermission(item.data, activeTurn, pending.requestId);
        return;
      }
      if (item.type === 'turn.ended') {
        if (activeTurn === undefined) continue;
        const data = item.data;
        emit({
          ...data,
          type: 'turn.ended',
          turnId: activeTurn,
        } as unknown as EngineEvent);
        pending.lastToolCallId = undefined;
        activeTurn = undefined;
        replayOpenToolIds = new Map();
        continue;
      }
      if (item.type === 'session.status') {
        emit({ type: 'session.status', status: String(item.data.status) } as unknown as EngineEvent);
        continue;
      }
      if (item.type.startsWith('background.')) {
        emit({ ...item.data, type: item.type } as unknown as EngineEvent);
        continue;
      }
      if (activeTurn === undefined) continue;
      const data = { ...item.data };
      if (item.type === 'tool.upsert') {
        if (typeof data.toolCallId === 'string' && data.toolCallId) {
          pending.lastToolCallId = data.toolCallId;
        } else if (typeof data.toolName === 'string' && data.toolName) {
          const resolved = resolveReplayToolCallId(data);
          data.toolCallId = resolved;
          pending.lastToolCallId = resolved;
        } else if (pending.lastToolCallId) {
          data.toolCallId = pending.lastToolCallId;
        } else if (Object.keys(data).length > 0) {
          const resolved = resolveReplayToolCallId(data);
          data.toolCallId = resolved;
          pending.lastToolCallId = resolved;
        } else {
          continue;
        }
      }
      emit({
        ...data,
        type: item.type,
        ...(REPLAY_TURN_EVENT_TYPES.has(item.type) ? { turnId: activeTurn } : {}),
      } as unknown as EngineEvent);
    }
    replayPending = undefined;
    if (activeTurn === undefined && lastSessionStatus !== 'idle') {
      emit({ type: 'session.status', status: 'idle' });
    }
  };

  const runWrite = async (turnId: number, relativePath: string, content: string, replyText?: string): Promise<void> => {
    if (sessionPolicyFor(ctx.meta).accessMode === 'read-only') {
      throw new Error(
        ctx.meta.sidechat
          ? 'Harness WRITE is disabled for read-only sidechat'
          : 'Harness WRITE is disabled for read-only session',
      );
    }
    const target = resolve(ctx.meta.cwd, relativePath);
    if (!isPathWithinPhysical(target, ctx.meta.cwd)) throw new Error('Harness write escaped the session sandbox');
    await ctx.waitForTurnStart?.();
    if (disposed || activeTurn !== turnId) return;
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
    emit({
      type: 'tool.upsert',
      turnId,
      toolCallId: syntheticCardId('harness-write'),
      toolName: 'write',
      toolKind: 'write',
      status: 'completed',
      title: `Write ${relativePath}`,
      locations: [relativePath],
      content: { diff: { path: relativePath, newText: content } },
    });
    emit({ type: 'text.delta', turnId, text: replyText ?? `Wrote ${relativePath}` });
    finish(turnId, 'end_turn');
  };

  const runDelay = async (turnId: number, ms: number, replyText: string): Promise<void> => {
    const clamped = Math.min(60_000, Math.max(0, Number(ms) || 0));
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, clamped));
    if (disposed || activeTurn !== turnId) return;
    emit({ type: 'text.delta', turnId, text: replyText });
    finish(turnId, 'end_turn');
  };

  const runPlan = (turnId: number, planText: string): void => {
    emit({ type: 'plan.document', turnId, text: planText });
    finish(turnId, 'end_turn');
  };

  const runError = (turnId: number, message = 'Harness scripted error'): void => {
    emit({ type: 'error', turnId, message, source: 'provider' });
    finish(turnId, 'error');
  };

  return {
    [Symbol.for('cyberslots.syntheticHarnessAdapter')]: true,
    start: async () => {
      started = true;
      return { engineSessionId: `harness-${ctx.meta.engine}-${ctx.meta.id}` };
    },
    prompt: async (text: string) => {
      replayPending = undefined;
      replayOpenToolIds = new Map();
      const turnId = ++turn;
      activeTurn = turnId;
      emit({ type: 'turn.started', turnId });
      emit({ type: 'session.status', status: 'running' });
      try {
        const scriptedStep = consumeRaceScriptStep({
          sessionId: ctx.meta.id,
          raceId: ctx.meta.raceId,
          title: ctx.meta.title,
        });
        if (scriptedStep) {
          switch (scriptedStep.kind) {
            case 'hang':
              return;
            case 'error':
              runError(turnId, scriptedStep.message);
              return;
            case 'delay':
              await runDelay(turnId, scriptedStep.ms, scriptedStep.text);
              return;
            case 'write':
              await runWrite(turnId, scriptedStep.path, scriptedStep.content, scriptedStep.text);
              return;
            case 'plan':
              runPlan(turnId, scriptedStep.text);
              return;
            case 'text':
              emit({ type: 'text.delta', turnId, text: scriptedStep.text });
              finish(turnId, 'end_turn');
              return;
          }
        }

        // 赛马角色 prompt 由编排器拼接（含历史上下文），inline 指令会被历史文本误触发；
        // 角色行为只由 /race/script 剧本驱动。
        if (!ctx.meta.raceId) {
          const replayMatch = /(?:^|\n)REPLAY:([^\n]+)$/i.exec(text);
          if (replayMatch) {
            const file = replayMatch[1]!.trim();
            const fixtureRoots = [join(process.cwd(), 'test', 'snapshots'), join(process.cwd(), 'test', 'e2e', 'fixtures')];
            if (!fixtureRoots.some((root) => isPathWithinPhysical(file, root)) && !isPathWithinPhysical(file, ctx.meta.cwd)) {
              throw new Error('Harness replay path is outside the session sandbox and registered fixtures');
            }
            let parsed: unknown;
            try {
              const bytes = await readFile(file);
              if (bytes.byteLength > REPLAY_MAX_FIXTURE_BYTES) {
                throw new Error('fixture too large');
              }
              parsed = JSON.parse(bytes.toString('utf8')) as unknown;
            } catch {
              throw new Error(`Harness replay fixture is unreadable or invalid: ${basename(file)}`);
            }
            if (
              !parsed ||
              typeof parsed !== 'object' ||
              Array.isArray(parsed) ||
              !Array.isArray((parsed as { events?: unknown }).events)
            ) {
              throw new Error('Harness replay fixture must contain an events array');
            }
            const events = parseReplayEvents((parsed as { events: unknown[] }).events);
            if (!events.some((event) => event.type === 'turn.ended')) {
              throw new Error('Harness replay fixture must contain a terminal turn.ended event');
            }
            const startIndex = events.findIndex((event) => event.type === 'turn.started');
            const replayEvents = startIndex >= 0 ? events.slice(startIndex + 1) : events;
            if (!replayEvents.some((event) => event.type === 'turn.ended')) {
              throw new Error('Harness replay fixture must contain a terminal turn.ended event');
            }
            replayPending = { events: replayEvents, index: 0, requestId: '', turnId };
            await drainReplay();
            return;
          }

          const writeMatch = /(?:^|\n)WRITE:([^:\n]+):([\s\S]*)$/i.exec(text);
          if (writeMatch) {
            await runWrite(turnId, writeMatch[1]?.trim() ?? '', writeMatch[2] ?? '');
            return;
          }

          const delayMatch = /(?:^|\n)DELAY:(\d+):([\s\S]*)$/i.exec(text);
          if (delayMatch) {
            await runDelay(turnId, Number(delayMatch[1]) || 0, delayMatch[2] ?? '');
            return;
          }

          const planMatch = /(?:^|\n)PLAN:([\s\S]*)$/.exec(text);
          if (planMatch) {
            const planText = planMatch[1]?.trim() ?? '';
            if (!planText) {
              runError(turnId, 'Harness PLAN requires non-empty plan text');
              return;
            }
            runPlan(turnId, planText);
            return;
          }

          if (/(?:^|\n)HANG(?:\s|$)/i.test(text)) return;

          if (/(?:^|\n)ERROR(?:\s|$)/i.test(text)) {
            runError(turnId);
            return;
          }
        }

        emit({ type: 'text.delta', turnId, text: `Harness reply: ${text}` });
        finish(turnId, 'end_turn');
      } catch (error) {
        runError(turnId, error instanceof Error ? error.message : String(error));
      }
    },
    cancel: async () => {
      replayPending = undefined;
      replayOpenToolIds = new Map();
      if (activeTurn !== undefined) finish(activeTurn, 'cancelled');
    },
    setModel: async () => undefined,
    setMode: async () => undefined,
    setPlanMode: async () => undefined,
    assertReadOnlyEnforced: async () => {
      const readOnly = sessionPolicyFor(ctx.meta).accessMode === 'read-only';
      return {
        enforcement: readOnlySpecOf(ctx.meta.engine).enforcement,
        active: started && !disposed && readOnly,
        toolMode: 'tools-disabled',
        ...(!started || disposed ? { detail: 'not-live' } : readOnly ? {} : { detail: 'not a read-only session' }),
      };
    },
    answerPermission: async (requestId, optionId) => {
      if (replayPending?.requestId === requestId) {
        emit({ type: 'permission.resolved', requestId, optionId });
        try {
          await drainReplay();
        } catch (error) {
          const currentTurn = activeTurn;
          if (currentTurn !== undefined) {
            emit({ type: 'error', turnId: currentTurn, message: error instanceof Error ? error.message : String(error), source: 'provider' });
            finish(currentTurn, 'error');
          }
        }
      }
    },
    dispose: async () => {
      replayPending = undefined;
      replayOpenToolIds = new Map();
      if (activeTurn !== undefined) finish(activeTurn, 'interrupted');
      disposed = true;
    },
  };
}
