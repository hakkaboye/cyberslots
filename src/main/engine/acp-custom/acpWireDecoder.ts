/**
 * acpWireDecoder — 通用自定义 ACP 协议纯无状态解码器（Wire / ACP Notification -> WireDecodeResult）。
 *
 * 严格满足：
 *  - D14：纯函数模块，零 class、零 async/await、零 Node/Electron/Adapter/IO 依赖；
 *  - G6：所有 `tool.upsert` 显式声明 `mode: 'patch' | 'snapshot'`；所有入站帧经 `classifyInboundFrame` 计数并归类。
 */

import { isPlainRecord } from '@shared/jsonNarrow';
import { stripEchoedCommand } from '@shared/shellCommand';
import type { ToolCallContent, ToolCallStatus } from '@shared/types';

import { acpSessionUpdateKind, dispatchAcpSessionUpdate } from '../acp/acpSession';
import {
  acpStr,
  acpToolLocations,
  acpToolStatusWithCanceled,
  extractAcpRawOutputText,
  extractAcpToolDiff,
  isAcpRecord,
} from '../acp/acpWire';
import {
  classifyInboundFrame,
  decodeResult,
  emptyDecodeResult,
  mergeDecodeResults,
  type CanonicalFrame,
  type CanonicalToolUpsertFrame,
  type DialectCensusTracker,
  type PureWireDecoder,
  type WireDecodeResult,
} from '../ir';
import { isTerminal } from '../lifecycle/toolCardRegistry';
import { buildToolContent } from '../toolCard';
import {
  ACP_CUSTOM_METHOD_CATALOG,
  ACP_CUSTOM_SESSION_UPDATE_CATALOG,
  parseCustomAcpPermissionParams,
  parseSessionUpdateParams,
} from './dialect/jsonRpc';

type Json = Record<string, unknown>;

const ACP_TOOL_KIND_MAP: Readonly<Record<string, string>> = {
  read: 'read',
  edit: 'edit',
  delete: 'edit',
  move: 'edit',
  search: 'search',
  execute: 'execute',
  think: 'think',
  fetch: 'fetch',
  switch_mode: 'other',
  other: 'other',
};

function normalizeCustomAcpToolKind(rawKind: unknown, rawInput?: Json): string {
  const k = acpStr(rawKind)?.toLowerCase();
  if (k && Object.hasOwn(ACP_TOOL_KIND_MAP, k)) {
    return ACP_TOOL_KIND_MAP[k]!;
  }
  if (rawInput) {
    if (acpStr(rawInput.command) ?? acpStr(rawInput.cmd)) return 'execute';
    if (acpStr(rawInput.oldText) !== undefined || acpStr(rawInput.newText) !== undefined) return 'edit';
    if (acpStr(rawInput.pattern) ?? acpStr(rawInput.query)) return 'search';
  }
  return 'other';
}

function extractCommandString(rawInput?: Json): string | undefined {
  if (!rawInput) return undefined;
  return acpStr(rawInput.command) ?? acpStr(rawInput.cmd);
}

function serializeInputPreview(rawInput?: Json): string | undefined {
  if (!rawInput) return undefined;
  try {
    const serialized = JSON.stringify(rawInput, null, 2);
    if (!serialized || serialized === '{}') return undefined;
    return serialized;
  } catch {
    return undefined;
  }
}

export interface DecodeCustomAcpToolInput {
  readonly turnId: number;
  readonly id: string;
  readonly update: Json;
  readonly isUpdate: boolean;
  readonly hasExisting?: boolean;
  readonly existingKind?: string;
  readonly rawInput?: Json;
}

export function decodeCustomAcpToolFrame(input: DecodeCustomAcpToolInput): CanonicalToolUpsertFrame {
  const { turnId, id, update, isUpdate, rawInput } = input;
  const status: ToolCallStatus | undefined =
    acpToolStatusWithCanceled(update.status) ?? (isUpdate ? undefined : 'in_progress');
  const rawKind = normalizeCustomAcpToolKind(update.kind, rawInput);
  const preserveExisting = isUpdate && input.hasExisting === true;
  const includeKind = !preserveExisting || rawKind !== 'other';
  const effectiveKind = includeKind ? rawKind : (input.existingKind ?? rawKind);

  const extractedDiff = extractAcpToolDiff(update);
  const command = effectiveKind === 'execute' ? extractCommandString(rawInput) : undefined;
  const rawOutputText = stripEchoedCommand(extractAcpRawOutputText(update) ?? '', command) || undefined;
  const mergedText = [rawOutputText, extractedDiff.extraText].filter(Boolean).join('\n\n') || undefined;
  const inputPreview = !command && !extractedDiff.diff && rawInput ? serializeInputPreview(rawInput) : undefined;

  const content: ToolCallContent | undefined = buildToolContent({
    ...(mergedText !== undefined ? { text: mergedText } : {}),
    ...(extractedDiff.diff !== undefined ? { diff: extractedDiff.diff } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(inputPreview !== undefined ? { input: inputPreview } : {}),
  });

  const explicitLocations = acpToolLocations(update) ?? [];
  const mergedLocations: string[] = [];
  for (const loc of [...explicitLocations, ...extractedDiff.locations]) {
    if (!mergedLocations.includes(loc)) mergedLocations.push(loc);
  }

  const explicitTitle = acpStr(update.title) ?? acpStr(update.name);
  const metaToolName = isAcpRecord(update._meta) ? acpStr(update._meta.tool_name) : undefined;
  const title = explicitTitle ?? (preserveExisting ? undefined : (metaToolName ?? id));
  const toolName =
    acpStr(update.name) ??
    (rawInput ? acpStr(rawInput.toolName) ?? acpStr(rawInput.name) : undefined) ??
    metaToolName ??
    explicitTitle;

  const mode: CanonicalToolUpsertFrame['mode'] = isTerminal(status) ? 'snapshot' : 'patch';

  return {
    kind: 'tool.upsert',
    mode,
    turnId,
    toolCallId: id,
    ...(toolName !== undefined ? { toolName } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(includeKind ? { toolKind: rawKind } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(mergedLocations.length > 0 ? { locations: mergedLocations } : {}),
  };
}

export interface DecodeCustomAcpUpdateContext {
  readonly turnId: number;
  readonly census?: DialectCensusTracker;
  readonly mergeToolArgs?: (toolCallId: string, rawInput: unknown) => Json | undefined;
  readonly hasExistingTool?: (toolCallId: string) => boolean;
  readonly existingToolKind?: (toolCallId: string) => string | undefined;
  readonly onConfigOptions?: (options: unknown) => void;
  readonly onCurrentMode?: (modeId: string) => void;
  readonly onUsage?: (usage: { used: number; size: number; costUsd?: number }) => void;
}

export function decodeCustomAcpSessionUpdate(
  update: Json,
  ctx: DecodeCustomAcpUpdateContext,
): WireDecodeResult {
  const kind = acpSessionUpdateKind(update);
  const classification = classifyInboundFrame(ACP_CUSTOM_SESSION_UPDATE_CATALOG, kind, update, {
    census: ctx.census,
  });
  if (classification.status !== 'handled') {
    return classification.result;
  }

  const frames: CanonicalFrame[] = [];
  const turnId = ctx.turnId;

  dispatchAcpSessionUpdate(update, {
    planWithPriority: true,
    onAgentText: (text) => frames.push({ kind: 'text.delta', turnId, text }),
    onAgentThought: (text) => frames.push({ kind: 'thinking.delta', turnId, text }),
    onToolCall: (frame, isUpdate) => {
      const id = acpStr(frame.toolCallId);
      if (!id) return;
      const rawInput = ctx.mergeToolArgs
        ? ctx.mergeToolArgs(id, frame.rawInput)
        : (isAcpRecord(frame.rawInput) ? frame.rawInput : undefined);
      const hasExisting = ctx.hasExistingTool ? ctx.hasExistingTool(id) : isUpdate;
      const existingKind = ctx.existingToolKind?.(id);
      frames.push(
        decodeCustomAcpToolFrame({
          turnId,
          id,
          update: frame,
          isUpdate,
          hasExisting,
          ...(existingKind !== undefined ? { existingKind } : {}),
          ...(rawInput !== undefined ? { rawInput } : {}),
        }),
      );
    },
    onPlan: (entries) => frames.push({ kind: 'plan.update', turnId, entries }),
    onPlanUpdate: (entries) => frames.push({ kind: 'plan.update', turnId, entries }),
    onPlanRemoved: () => frames.push({ kind: 'plan.update', turnId, entries: [] }),
    onCommands: (commands) => frames.push({ kind: 'commands.update', commands }),
    onCurrentMode: (modeUpdate) => {
      const modeId = acpStr(modeUpdate.currentModeId) ?? acpStr(modeUpdate.modeId) ?? acpStr(modeUpdate.mode);
      if (modeId) ctx.onCurrentMode?.(modeId);
    },
    onConfigOptions: (options) => {
      ctx.onConfigOptions?.(options);
    },
    onUsage: (usage) => {
      if (ctx.onUsage) {
        ctx.onUsage(usage);
      } else {
        frames.push({
          kind: 'usage.update',
          used: usage.used,
          size: usage.size,
          ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
        });
      }
    },
    onSessionInfo: (title) => {
      if (title) frames.push({ kind: 'session.meta', patch: { title } });
    },
    onUnknown: () => undefined,
  });

  return mergeDecodeResults(classification.result, decodeResult(frames));
}

export function decodeCustomAcpWireEnvelope(
  rawEnvelopeInput: unknown,
  ctx: { turnId?: number; census?: DialectCensusTracker } = {},
): WireDecodeResult {
  if (!isPlainRecord(rawEnvelopeInput)) return emptyDecodeResult();
  const msg =
    rawEnvelopeInput.channel === 'proc' && rawEnvelopeInput.direction === 'in'
      ? (isPlainRecord(rawEnvelopeInput.payload) ? rawEnvelopeInput.payload : rawEnvelopeInput)
      : rawEnvelopeInput;
  if (!isPlainRecord(msg)) return emptyDecodeResult();

  const turnId = ctx.turnId ?? 1;
  const method = acpStr(msg.method);
  if (!method) return emptyDecodeResult();

  const methodClass = classifyInboundFrame(ACP_CUSTOM_METHOD_CATALOG, method, msg, {
    census: ctx.census,
  });
  if (methodClass.status !== 'handled') return methodClass.result;

  if (method === 'session/update') {
    const parsed = parseSessionUpdateParams(msg.params);
    if (!parsed.update) return methodClass.result;
    return mergeDecodeResults(
      methodClass.result,
      decodeCustomAcpSessionUpdate(parsed.update, { turnId, census: ctx.census }),
    );
  }

  if (method === 'session/request_permission') {
    const parsed = parseCustomAcpPermissionParams(msg.params);
    if (!parsed) return methodClass.result;
    const requestId = parsed.toolCallId ?? (typeof msg.id === 'string' || typeof msg.id === 'number' ? String(msg.id) : 'perm-1');
    return mergeDecodeResults(
      methodClass.result,
      decodeResult([
        {
          kind: 'permission.request',
          turnId,
          requestId,
          isQuestion: false,
          title: parsed.title,
          ...(parsed.body ? { body: parsed.body } : {}),
          ...(parsed.toolCallId ? { toolCallId: parsed.toolCallId } : {}),
          options: parsed.options.map(({ rawKind: _rk, ...rest }) => rest),
        },
      ]),
    );
  }

  return methodClass.result;
}

export const ACP_CUSTOM_WIRE_DECODER: PureWireDecoder<unknown> = (raw: unknown): WireDecodeResult =>
  decodeCustomAcpWireEnvelope(raw);
