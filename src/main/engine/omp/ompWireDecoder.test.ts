import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { foldMessages } from '@shared/messageFold';
import type { EngineEvent, UnifiedMessage } from '@shared/types';
import {
  CanonicalLifecycleKernel,
  EngineSessionPipeline,
  ShadowDualRunComparator,
  TurnLifecycleKernel,
  validateCanonicalFrame,
  type CanonicalFrame,
} from '../ir';
import { DEFAULT_OMP_FALLBACK_PROFILE } from './OmpAdapter';
import {
  decodeOmpCompactCardFrame,
  decodeOmpErrorFrame,
  decodeOmpGoalUpdateFrame,
  decodeOmpModesFrame,
  decodeOmpModelsFrame,
  decodeOmpNoticeFrame,
  decodeOmpPlanUpdateFrame,
  decodeOmpSessionStatusFrame,
  decodeOmpTaskToolCardFrame,
  decodeOmpThinkingUpdateFrame,
  decodeOmpToolCardPayload,
  decodeOmpTurnEndedFrame,
  decodeOmpTurnStartedFrame,
  decodeOmpUsageFrame,
  decodeOmpWireRecord,
  decodeOmpWireResult,
} from './ompWireDecoder';

const OMP_SNAPSHOT_ROOT = join(process.cwd(), 'test', 'snapshots', 'omp');

function readWireLines(scenario: string): unknown[] {
  const wirePath = join(OMP_SNAPSHOT_ROOT, scenario, 'wire.jsonl');
  return readFileSync(wirePath, 'utf8')
    .trim()
    .split('\n')
    .filter((line) => line.trim().length > 0 && !line.startsWith('//'))
    .map((line) => JSON.parse(line));
}

describe('ompWireDecoder (pure wire -> CanonicalFrame)', () => {
  it('converges non-terminal tool.upsert to patch mode and terminal tool.upsert to snapshot mode', () => {
    const start = decodeOmpToolCardPayload({
      turnId: 1,
      toolCallId: 'tc-omp-1',
      toolName: 'edit',
      args: { path: 'src/a.ts' },
      title: 'src/a.ts',
      status: 'in_progress',
      content: { diff: { path: 'src/a.ts', oldText: 'a', newText: 'b' } },
      locations: ['src/a.ts'],
    });
    expect(start).toMatchObject({
      kind: 'tool.upsert',
      mode: 'patch',
      toolKind: 'edit',
      status: 'in_progress',
    });
    expect(validateCanonicalFrame(start)).toEqual({ ok: true });

    const end = decodeOmpToolCardPayload({
      turnId: 1,
      toolCallId: 'tc-omp-1',
      toolName: 'edit',
      status: 'completed',
      content: { text: 'edited' },
    });
    expect(end).toMatchObject({
      kind: 'tool.upsert',
      mode: 'snapshot',
      status: 'completed',
    });
    expect(validateCanonicalFrame(end)).toEqual({ ok: true });

    const emitted: EngineEvent[] = [];
    const kernel = new CanonicalLifecycleKernel({ emit: (ev) => emitted.push(ev), toolCardOptions: { getCwd: () => '/repo' } });
    kernel.ingest(start);
    kernel.ingest(end);

    const terminal = emitted.at(-1);
    expect(terminal).toMatchObject({
      type: 'tool.upsert',
      toolCallId: 'tc-omp-1',
      status: 'completed',
      locations: ['src/a.ts'],
      content: {
        diff: { path: 'src/a.ts', oldText: 'a', newText: 'b' },
        text: 'edited',
      },
    });
  });

  it('produces schema-valid CanonicalFrames for compact, task, status, modes, models, usage, retry, and turn boundaries', () => {
    const frames: CanonicalFrame[] = [
      decodeOmpSessionStatusFrame('running'),
      decodeOmpTurnStartedFrame(1),
      decodeOmpModesFrame('default'),
      decodeOmpModesFrame('yolo', true),
      decodeOmpModelsFrame('anthropic/claude-4', ['anthropic/claude-4']),
      decodeOmpThinkingUpdateFrame('high', ['low', 'high'], 'claude-4'),
      decodeOmpUsageFrame(1500, 200000, 'model-switch'),
      decodeOmpPlanUpdateFrame(1, [{ content: 'step 1', status: 'completed' }]),
      decodeOmpGoalUpdateFrame(null),
      decodeOmpNoticeFrame(1, 'info notice'),
      decodeOmpErrorFrame({ turnId: 1, source: 'engine', message: 'boom', code: 'omp-err', transient: true }),
      decodeOmpCompactCardFrame({ turnId: 1, toolCallId: 'compact-1', status: 'in_progress', title: 'Compacting...' }),
      decodeOmpCompactCardFrame({ turnId: 1, toolCallId: 'compact-1', status: 'completed', title: 'Compacted' }),
      decodeOmpTaskToolCardFrame({ turnId: 1, toolCallId: 'task-1', status: 'completed', title: 'Explore' }),
      decodeOmpTurnEndedFrame({ turnId: 1, stopReason: 'end_turn', durationMs: 420 }),
    ];
    for (const frame of frames) {
      expect(validateCanonicalFrame(frame), `frame ${frame.kind} failed IR validation`).toEqual({ ok: true });
    }
  });

  it('decodes available_commands_update via commandInfoFrom (blacklist, hint, description omission, and source)', () => {
    const frames = decodeOmpWireRecord(
      {
        type: 'available_commands_update',
        commands: [
          { name: 'model', description: 'Switch model', input: { hint: '[model]' }, source: 'builtin' },
          { name: 'share', description: 'Blacklisted', source: 'builtin' },
          { name: 'skill:deploy', input: { hint: 'env' }, source: 'skill' },
          { name: 'padded-src', source: ' skill ' },
          { name: 'ws-only-src', source: '   ' },
          { name: 'num-src', source: 42 },
          { name: 'bare-empty', source: '' },
        ],
      },
      { turnId: 1 },
    );
    expect(frames).toEqual([
      {
        kind: 'commands.update',
        commands: [
          { name: 'model', description: 'Switch model', hint: '[model]', source: 'builtin' },
          { name: 'skill:deploy', hint: 'env', source: 'skill' },
          { name: 'padded-src', source: 'skill' },
          { name: 'ws-only-src' },
          { name: 'num-src' },
          { name: 'bare-empty' },
        ],
      },
    ]);
    const decodedCmds = frames[0]?.kind === 'commands.update' ? frames[0].commands : [];
    expect('source' in decodedCmds[3]!).toBe(false);
    expect('source' in decodedCmds[4]!).toBe(false);
    expect('source' in decodedCmds[5]!).toBe(false);
    expect(validateCanonicalFrame(frames[0]!)).toEqual({ ok: true });
  });

  it('decodes all real recorded omp wire.jsonl fixtures into schema-valid CanonicalFrames', () => {
    expect(existsSync(OMP_SNAPSHOT_ROOT)).toBe(true);
    const scenarios = readdirSync(OMP_SNAPSHOT_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(scenarios.length).toBeGreaterThanOrEqual(12);

    for (const scenario of scenarios) {
      const records = readWireLines(scenario);
      const frames: CanonicalFrame[] = [];
      for (const rec of records) {
        for (const frame of decodeOmpWireRecord(rec, { turnId: 1, availableModels: ['claude'] })) {
          expect(validateCanonicalFrame(frame), `${scenario} -> ${frame.kind}`).toEqual({ ok: true });
          frames.push(frame);
        }
      }
      expect(frames.some((f) => f.kind === 'turn.started'), `${scenario} should decode turn.started`).toBe(true);
      expect(frames.some((f) => f.kind === 'turn.ended'), `${scenario} should decode turn.ended`).toBe(true);
    }
  });

  it('matches legacy TurnLifecycleKernel path with zero ShadowDualRunComparator mismatches across recorded omp snapshots', () => {
    expect(existsSync(OMP_SNAPSHOT_ROOT)).toBe(true);
    const scenarios = readdirSync(OMP_SNAPSHOT_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(OMP_SNAPSHOT_ROOT, entry.name, 'wire.jsonl')))
      .map((entry) => entry.name)
      .sort();
    expect(scenarios.length).toBeGreaterThanOrEqual(12);

    for (const scenario of scenarios) {
      const comparator = new ShadowDualRunComparator({
        sessionId: `omp-shadow-${scenario}`,
        engine: 'omp',
        kernel: 'turnSettlement',
      });
      const legacyKernel = new TurnLifecycleKernel({
        sessionId: `omp-shadow-legacy-${scenario}`,
        engine: 'omp',
        emit: (ev) => comparator.recordLegacy(ev),
      });
      const pipeline = new EngineSessionPipeline({
        engine: 'omp',
        sessionId: `omp-shadow-pipe-${scenario}`,
        profile: DEFAULT_OMP_FALLBACK_PROFILE,
        emit: () => undefined,
        shadowComparator: comparator,
      });

      legacyKernel.beginPrompt({ turnId: 1 });
      pipeline.beginPrompt({ turnId: 1 });
      const records = readWireLines(scenario);
      for (const rec of records) {
        const res = decodeOmpWireResult(rec, { turnId: 1, availableModels: ['claude'] });
        legacyKernel.applyDecodeResult(res);
        pipeline.applyDecodeResult(res);
      }
      expect(comparator.summary().mismatched, `scenario ${scenario}`).toBe(0);
      pipeline.dispose({ settleOpenTurn: false });
      expect(pipeline.isDisposed()).toBe(true);
    }
  });

  it('keeps host/MCP tool titles isolated from result text across start/update/end, blank intent, mcp:, and orphan end', () => {
    const receipt =
      '[screenshot] 主屏图 1568x882（图坐标 0–1567, 0–881，传 space:"shot" 自动换算；桌面坐标 1920x1080，默认直传）';
    const records = [
      {
        type: 'tool_execution_start',
        toolCallId: 'tc-mcp-1',
        toolName: 'cs__cyberslots-computer__screenshot',
        args: {},
      },
      {
        type: 'tool_execution_update',
        toolCallId: 'tc-mcp-1',
        toolName: 'cs__cyberslots-computer__screenshot',
        partialResult: { content: [{ type: 'text', text: 'capturing...' }] },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'tc-mcp-1',
        toolName: 'cs__cyberslots-computer__screenshot',
        result: { content: [{ type: 'text', text: receipt }] },
        isError: false,
      },
      {
        type: 'tool_execution_start',
        toolCallId: 'tc-mcp-2',
        toolName: 'mcp__cyberslots-browser__take_screenshot',
        intent: '检查页头',
        args: {},
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'tc-mcp-2',
        toolName: 'mcp__cyberslots-browser__take_screenshot',
        result: { content: [{ type: 'text', text: '[take_screenshot] 截图像素 1568x882' }] },
        isError: false,
      },
      {
        type: 'tool_execution_start',
        toolCallId: 'tc-mcp-3',
        toolName: 'mcp:demo:inspect',
        intent: '   \n  ',
        args: {},
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'tc-mcp-3',
        toolName: 'mcp:demo:inspect',
        result: { content: [{ type: 'text', text: 'raw inspect output' }] },
        isError: false,
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'tc-mcp-orphan',
        toolName: 'cs__cyberslots-computer__screenshot',
        result: { content: [{ type: 'text', text: receipt }] },
        isError: false,
      },
    ];

    const start1 = decodeOmpWireRecord(records[0], { turnId: 1 })[0];
    const upd1 = decodeOmpWireRecord(records[1], { turnId: 1 })[0];
    const end1 = decodeOmpWireRecord(records[2], { turnId: 1 })[0];
    const start3 = decodeOmpWireRecord(records[5], { turnId: 1 })[0];
    const endOrphan = decodeOmpWireRecord(records[7], { turnId: 1 })[0];
    expect(start1).toMatchObject({ kind: 'tool.upsert', title: 'cs__cyberslots-computer__screenshot' });
    expect(upd1 && 'title' in upd1 ? upd1.title : undefined).toBeUndefined();
    expect(end1 && 'title' in end1 ? end1.title : undefined).toBeUndefined();
    expect(end1).toMatchObject({ kind: 'tool.upsert', status: 'completed', content: { text: receipt } });
    expect(start3).toMatchObject({ kind: 'tool.upsert', title: 'mcp:demo:inspect' });
    expect(endOrphan && 'title' in endOrphan ? endOrphan.title : undefined).toBeUndefined();

    const legacyEmitted: EngineEvent[] = [];
    const pipeEmitted: EngineEvent[] = [];
    const legacyKernel = new TurnLifecycleKernel({
      sessionId: 'omp-mcp-title-legacy',
      engine: 'omp',
      emit: (ev) => legacyEmitted.push(ev),
    });
    const pipeline = new EngineSessionPipeline({
      engine: 'omp',
      sessionId: 'omp-mcp-title-pipe',
      profile: DEFAULT_OMP_FALLBACK_PROFILE,
      emit: (ev) => pipeEmitted.push(ev),
    });
    legacyKernel.beginPrompt({ turnId: 1 });
    pipeline.beginPrompt({ turnId: 1 });
    for (const rec of records) {
      const res = decodeOmpWireResult(rec, { turnId: 1 });
      legacyKernel.applyDecodeResult(res);
      pipeline.applyDecodeResult(res);
    }

    const toolUpsertsOf = (list: EngineEvent[]) =>
      list
        .filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert')
        .map(({ toolCallId, toolName, title, status, content }) => ({ toolCallId, toolName, title, status, content }));
    expect(toolUpsertsOf(pipeEmitted)).toEqual(toolUpsertsOf(legacyEmitted));

    let folded: UnifiedMessage[] = [];
    for (const ev of legacyEmitted) {
      folded = foldMessages(folded, ev, { now: () => 1 });
    }
    const cardOf = (id: string) =>
      folded.find(
        (m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.toolCallId === id,
      );
    expect(cardOf('tc-mcp-1')).toMatchObject({ title: 'cs__cyberslots-computer__screenshot', content: { text: receipt } });
    expect(cardOf('tc-mcp-2')).toMatchObject({ title: '检查页头', content: { text: '[take_screenshot] 截图像素 1568x882' } });
    expect(cardOf('tc-mcp-3')).toMatchObject({ title: 'mcp:demo:inspect', content: { text: 'raw inspect output' } });
    // Orphan tool_execution_end folded into message stream still gets toolName instead of toolCallId or receipt text
    expect(cardOf('tc-mcp-orphan')).toMatchObject({ title: 'cs__cyberslots-computer__screenshot', content: { text: receipt } });

    pipeline.dispose({ settleOpenTurn: false });
  });

  it('keeps raw shell title & untrimmed content.command in pure decoder, cleans once in kernel, and blocks orphan stdout titles', () => {
    const raw = '  cd /repo && echo DIST_OK  ';
    const [frame] = decodeOmpWireRecord(
      {
        type: 'tool_execution_start',
        toolCallId: 'tc-bash-1',
        toolName: 'Bash',
        args: { cmd: raw },
      },
      { turnId: 1 },
    );
    expect(frame).toMatchObject({
      kind: 'tool.upsert',
      title: raw.trim(),
      toolKind: 'execute',
      content: { command: raw },
    });

    const [orphanUpd] = decodeOmpWireRecord(
      {
        type: 'tool_execution_update',
        toolCallId: 'tc-bash-orphan',
        toolName: 'pwsh',
        partialResult: { content: [{ type: 'text', text: 'stdout line 1\nline 2' }] },
      },
      { turnId: 1 },
    );
    const [orphanEnd] = decodeOmpWireRecord(
      {
        type: 'tool_execution_end',
        toolCallId: 'tc-bash-orphan',
        toolName: 'shell',
        result: { content: [{ type: 'text', text: 'stdout final' }] },
        isError: false,
      },
      { turnId: 1 },
    );
    expect(orphanUpd && 'title' in orphanUpd ? orphanUpd.title : undefined).toBeUndefined();
    expect(orphanEnd && 'title' in orphanEnd ? orphanEnd.title : undefined).toBeUndefined();

    // 同一裸帧过 kernel 后才按 cwd 清洗标题，原文 content.command 完整保留
    const emitted: EngineEvent[] = [];
    const kernel = new CanonicalLifecycleKernel({
      emit: (ev) => emitted.push(ev),
      toolCardOptions: { getCwd: () => '/repo' },
    });
    kernel.ingest(frame!);
    expect(emitted.at(-1)).toMatchObject({
      type: 'tool.upsert',
      toolCallId: 'tc-bash-1',
      title: 'echo DIST_OK',
      content: { command: raw },
    });
    expect(kernel.getToolCard('tc-bash-1')?.title).toBe('echo DIST_OK');
  });
});
