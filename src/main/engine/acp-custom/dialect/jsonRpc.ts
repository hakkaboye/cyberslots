/**
 * dialect/jsonRpc — 通用自定义 ACP 引擎的纯 JSON-RPC 2.0 / ACP 协议载荷解析与方言目录。
 *
 * 严格满足 D14（零 Node/Electron/Adapter 依赖）与 G6 规则 9（全部 `JSON.parse` / `isPlainRecord`
 * 均收口于本方言目录内）。
 */

import { isPlainRecord } from '@shared/jsonNarrow';
import type { PermissionOptionView } from '@shared/types';

import {
  acpNum,
  acpPermissionOptionsRaw,
  acpStr,
  acpText,
  isAcpRecord,
} from '../../acp/acpWire';
import { defineDialectCatalog } from '../../ir/dialectCatalog';

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export type JsonRpcInboundMessage =
  | { readonly kind: 'response'; readonly id: string | number; readonly result?: unknown; readonly error?: JsonRpcErrorObject }
  | { readonly kind: 'request'; readonly id: string | number; readonly method: string; readonly params?: unknown }
  | { readonly kind: 'notification'; readonly method: string; readonly params?: unknown }
  | { readonly kind: 'non-json'; readonly raw: string }
  | { readonly kind: 'invalid-json-object'; readonly raw: string };

export const ACP_CUSTOM_SESSION_UPDATE_CATALOG = defineDialectCatalog({
  engine: 'acp',
  detailPrefix: 'acp:update:',
  handled: {
    agent_message_chunk: 'assistant streaming text',
    agent_thought_chunk: 'assistant streaming thinking',
    tool_call: 'tool call open card',
    tool_call_update: 'tool call incremental or terminal update',
    plan: 'agent execution plan snapshot',
    plan_update: 'agent execution plan update',
    plan_removed: 'agent execution plan cleared',
    available_commands_update: 'slash command catalog update',
    usage_update: 'context window usage update',
    session_info_update: 'session title metadata update',
    current_mode_update: 'agent mode update (observed)',
    config_option_update: 'agent config options update (observed)',
  },
  ignored: {
    user_message_chunk: 'user echo suppressed (host persists user prompt directly)',
  },
});

export const ACP_CUSTOM_METHOD_CATALOG = defineDialectCatalog({
  engine: 'acp',
  detailPrefix: 'acp:method:',
  handled: {
    'session/update': 'ACP session notification stream',
    'session/request_permission': 'ACP permission request from agent',
    'elicitation/create': 'ACP structured elicitation form request from agent',
  },
  ignored: {
    '$/cancelRequest': 'LSP-style cancel hint ignored',
    '$/progress': 'generic progress hint ignored',
  },
});

function isRpcId(value: unknown): value is string | number {
  return (typeof value === 'string' && value.length > 0) || (typeof value === 'number' && Number.isFinite(value));
}

/**
 * 解析单行 NDJSON stdout：
 * - 空行返回 `null`；
 * - 非 JSON 噪声（如 CLI 启动横幅/日志误打印到 stdout）返回 `non-json`，绝不抛错断开连接；
 * - 合法 JSON-RPC 2.0 对象严格按 `id` / `method` 归类为 `response` / `request` / `notification`。
 */
export function parseNdjsonRpcLine(rawLine: string): JsonRpcInboundMessage | null {
  const cleaned = rawLine.replace(/^\uFEFF/, '').trim();
  if (!cleaned) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return { kind: 'non-json', raw: cleaned };
  }
  if (!isPlainRecord(parsed)) {
    return { kind: 'invalid-json-object', raw: cleaned };
  }
  const method = acpStr(parsed.method);
  const hasId = isRpcId(parsed.id);
  if (method) {
    if (hasId) {
      return {
        kind: 'request',
        id: parsed.id as string | number,
        method,
        ...(parsed.params !== undefined ? { params: parsed.params } : {}),
      };
    }
    return {
      kind: 'notification',
      method,
      ...(parsed.params !== undefined ? { params: parsed.params } : {}),
    };
  }
  if (hasId) {
    let error: JsonRpcErrorObject | undefined;
    if (isPlainRecord(parsed.error)) {
      const code = acpNum(parsed.error.code) ?? -32603;
      const message = acpStr(parsed.error.message) ?? 'JSON-RPC error';
      error = {
        code,
        message,
        ...(parsed.error.data !== undefined ? { data: parsed.error.data } : {}),
      };
    }
    return {
      kind: 'response',
      id: parsed.id as string | number,
      ...(error ? { error } : { result: parsed.result }),
    };
  }
  return { kind: 'invalid-json-object', raw: cleaned };
}

export class CustomAcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'CustomAcpRpcError';
    this.code = code;
    this.data = data;
  }
}

export interface ClassifiedAcpRpcError {
  readonly code?: number;
  readonly message: string;
  readonly isAuthRequired: boolean;
  readonly isMethodNotFound: boolean;
  readonly isCanceled: boolean;
}

const AUTH_ERROR_RE = /\b(?:auth(?:entication|orization)?\s*(?:required|failed|error)|unauthoriz(?:ed|ation)|not\s+logged\s+in|please\s+login|invalid\s+api[-_\s]?key|invalid\s+token|credential[s]?\s*(?:missing|expired|invalid))\b/i;
const CANCEL_ERROR_RE = /\b(?:cancel(?:led|ed)|abort(?:ed)?|interrupted)\b/i;

export function classifyCustomAcpError(error: unknown): ClassifiedAcpRpcError {
  if (error instanceof CustomAcpRpcError) {
    const dataStr = typeof error.data === 'string'
      ? error.data
      : isPlainRecord(error.data) && typeof error.data.message === 'string'
        ? error.data.message
        : '';
    const combined = dataStr ? `${error.message} (${dataStr})` : error.message;
    // ACP 协议约定 -32000 为 auth_required；同时按常见认证文案兜底识别。
    const isAuthRequired = error.code === -32000 || AUTH_ERROR_RE.test(combined);
    const isMethodNotFound = error.code === -32601;
    const isCanceled = error.code === -32800 || CANCEL_ERROR_RE.test(combined);
    return {
      code: error.code,
      message: combined,
      isAuthRequired,
      isMethodNotFound,
      isCanceled,
    };
  }
  const message = error instanceof Error ? error.message : String(error ?? 'Unknown ACP error');
  return {
    message,
    isAuthRequired: AUTH_ERROR_RE.test(message),
    isMethodNotFound: /\bmethod\s+not\s+found\b/i.test(message),
    isCanceled: CANCEL_ERROR_RE.test(message),
  };
}

export interface ParsedCustomAcpInit {
  readonly protocolVersion: number;
  readonly agentName?: string;
  readonly agentVersion?: string;
  readonly supportsLoadSession: boolean;
  readonly supportsResumeSession: boolean;
  readonly supportsForkSession: boolean;
  readonly supportsCloseSession: boolean;
  readonly supportsImagePrompt: boolean;
  readonly supportsEmbeddedContextPrompt: boolean;
  readonly supportsAudioPrompt: boolean;
}

function isCapabilityAdvertised(value: unknown): boolean {
  return value !== undefined && value !== false && value !== null;
}

export function parseCustomAcpInitialize(raw: unknown): ParsedCustomAcpInit {
  const obj = isPlainRecord(raw) ? raw : {};
  const protocolVersion = acpNum(obj.protocolVersion) ?? 0;
  const agentInfo = isPlainRecord(obj.agentInfo) ? obj.agentInfo : undefined;
  const agentCaps = isPlainRecord(obj.agentCapabilities) ? obj.agentCapabilities : undefined;
  const sessionCaps = agentCaps && isPlainRecord(agentCaps.sessionCapabilities)
    ? agentCaps.sessionCapabilities
    : undefined;
  const promptCaps = agentCaps && isPlainRecord(agentCaps.promptCapabilities)
    ? agentCaps.promptCapabilities
    : undefined;

  const supportsLoadSession = agentCaps?.loadSession === true;
  const supportsResumeSession = sessionCaps !== undefined && isCapabilityAdvertised(sessionCaps.resume);
  const supportsForkSession = sessionCaps !== undefined && isCapabilityAdvertised(sessionCaps.fork);
  const supportsCloseSession = sessionCaps !== undefined && isCapabilityAdvertised(sessionCaps.close);
  const supportsImagePrompt = promptCaps?.image === true;
  const supportsEmbeddedContextPrompt = promptCaps?.embeddedContext === true;
  const supportsAudioPrompt = promptCaps?.audio === true;

  return {
    protocolVersion,
    ...(agentInfo && acpStr(agentInfo.name) ? { agentName: acpStr(agentInfo.name) } : {}),
    ...(agentInfo && acpStr(agentInfo.version) ? { agentVersion: acpStr(agentInfo.version) } : {}),
    supportsLoadSession,
    supportsResumeSession,
    supportsForkSession,
    supportsCloseSession,
    supportsImagePrompt,
    supportsEmbeddedContextPrompt,
    supportsAudioPrompt,
  };
}

export interface ParsedCustomAcpOptionValue {
  readonly value: string;
  readonly label?: string;
}

export interface ParsedCustomAcpConfigOption {
  readonly id: string;
  readonly category?: string;
  readonly name?: string;
  readonly currentValue?: string;
  readonly options: ParsedCustomAcpOptionValue[];
}

export interface ParsedCustomAcpModelEntry {
  readonly id: string;
  readonly name?: string;
}

export interface ParsedCustomAcpModelsState {
  readonly currentModelId?: string;
  readonly availableModels: ParsedCustomAcpModelEntry[];
}

export interface ParsedCustomAcpModeEntry {
  readonly id: string;
  readonly name?: string;
}

export interface ParsedCustomAcpModesState {
  readonly currentModeId?: string;
  readonly availableModes: ParsedCustomAcpModeEntry[];
}

export interface ParsedCustomAcpSessionOpen {
  readonly sessionId?: string;
  readonly models?: ParsedCustomAcpModelsState;
  readonly configOptions?: ParsedCustomAcpConfigOption[];
  readonly modes?: ParsedCustomAcpModesState;
}

function collectOptionValues(rawOptions: unknown, rawValues: unknown): ParsedCustomAcpOptionValue[] {
  const out: ParsedCustomAcpOptionValue[] = [];
  const seen = new Set<string>();
  const push = (value: string | undefined, label?: string): void => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    out.push(label ? { value, label } : { value });
  };
  if (Array.isArray(rawValues)) {
    for (const item of rawValues) {
      if (typeof item === 'string') push(item);
    }
  }
  if (Array.isArray(rawOptions)) {
    for (const item of rawOptions) {
      if (!isAcpRecord(item)) continue;
      // 支持 ACP 分组选项 `{ group, options: [{ value, name }] }`
      if (Array.isArray(item.options)) {
        for (const sub of item.options) {
          if (!isAcpRecord(sub)) continue;
          push(acpStr(sub.value) ?? acpStr(sub.id), acpStr(sub.name) ?? acpStr(sub.label));
        }
        continue;
      }
      push(acpStr(item.value) ?? acpStr(item.id), acpStr(item.name) ?? acpStr(item.label));
    }
  }
  return out;
}

export function parseCustomAcpConfigOptions(raw: unknown): ParsedCustomAcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: ParsedCustomAcpConfigOption[] = [];
  for (const item of raw) {
    if (!isAcpRecord(item)) continue;
    const id = acpStr(item.id);
    if (!id) continue;
    const category = acpStr(item.category);
    const name = acpStr(item.name);
    const currentValue = typeof item.currentValue === 'string' && item.currentValue.length > 0
      ? item.currentValue
      : undefined;
    const options = collectOptionValues(item.options, item.values);
    out.push({
      id,
      ...(category ? { category } : {}),
      ...(name ? { name } : {}),
      ...(currentValue ? { currentValue } : {}),
      options,
    });
  }
  return out;
}

export function parseCustomAcpModels(raw: unknown): ParsedCustomAcpModelsState | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const currentModelId = acpStr(raw.currentModelId);
  const availableModels: ParsedCustomAcpModelEntry[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.availableModels)) {
    for (const item of raw.availableModels) {
      if (!isAcpRecord(item)) continue;
      const id = acpStr(item.modelId) ?? acpStr(item.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = acpStr(item.name);
      availableModels.push(name ? { id, name } : { id });
    }
  }
  if (!currentModelId && availableModels.length === 0) return undefined;
  return {
    ...(currentModelId ? { currentModelId } : {}),
    availableModels,
  };
}

export function parseCustomAcpModes(raw: unknown): ParsedCustomAcpModesState | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const currentModeId = acpStr(raw.currentModeId);
  const availableModes: ParsedCustomAcpModeEntry[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.availableModes)) {
    for (const item of raw.availableModes) {
      if (!isAcpRecord(item)) continue;
      const id = acpStr(item.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = acpStr(item.name);
      availableModes.push(name ? { id, name } : { id });
    }
  }
  if (!currentModeId && availableModes.length === 0) return undefined;
  return {
    ...(currentModeId ? { currentModeId } : {}),
    availableModes,
  };
}

const THOUGHT_OPTION_IDS = new Set([
  'thought_level',
  'thinking',
  'thinking_level',
  'reasoning_effort',
  'reasoning',
]);

export function findCustomAcpModelConfigOption(
  options: readonly ParsedCustomAcpConfigOption[],
): ParsedCustomAcpConfigOption | undefined {
  return options.find((o) => o.category === 'model') ?? options.find((o) => o.id === 'model');
}

export function findCustomAcpThoughtConfigOption(
  options: readonly ParsedCustomAcpConfigOption[],
): ParsedCustomAcpConfigOption | undefined {
  return (
    options.find((o) => o.category === 'thought_level') ??
    options.find((o) => THOUGHT_OPTION_IDS.has(o.id))
  );
}

export function findCustomAcpModeConfigOption(
  options: readonly ParsedCustomAcpConfigOption[],
): ParsedCustomAcpConfigOption | undefined {
  return options.find((o) => o.category === 'mode') ?? options.find((o) => o.id === 'mode');
}

export interface DerivedCustomAcpModelState {
  readonly current: string;
  readonly available: string[];
  readonly labels?: Record<string, string>;
  readonly optionsMeta: Array<{ id: string; name?: string }>;
  readonly via: 'config-option' | 'models';
  readonly configId?: string;
}

export interface DerivedCustomAcpEffortState {
  readonly current: string;
  readonly available: string[];
  readonly configId: string;
}

function buildLabelMap(entries: ReadonlyArray<{ id: string; name?: string }>): Record<string, string> | undefined {
  const labels: Record<string, string> = {};
  let count = 0;
  for (const entry of entries) {
    if (entry.name && entry.name.trim() && entry.name.trim() !== entry.id) {
      labels[entry.id] = entry.name.trim();
      count += 1;
    }
  }
  return count > 0 ? labels : undefined;
}

export function deriveCustomAcpModelAndEffort(state: {
  readonly models?: ParsedCustomAcpModelsState;
  readonly configOptions: readonly ParsedCustomAcpConfigOption[];
}): {
  readonly model?: DerivedCustomAcpModelState;
  readonly effort?: DerivedCustomAcpEffortState;
} {
  const modelOpt = findCustomAcpModelConfigOption(state.configOptions);
  let model: DerivedCustomAcpModelState | undefined;
  if (modelOpt && (modelOpt.options.length > 0 || modelOpt.currentValue)) {
    const rawList = modelOpt.options.map((o) => o.value);
    const current = modelOpt.currentValue ?? rawList[0] ?? '';
    const available = current && rawList.length > 0 && !rawList.includes(current)
      ? [current, ...rawList]
      : rawList;
    const optionsMeta = modelOpt.options.map((o) => (o.label ? { id: o.value, name: o.label } : { id: o.value }));
    const labels = buildLabelMap(optionsMeta);
    model = {
      current,
      available,
      ...(labels ? { labels } : {}),
      optionsMeta,
      via: 'config-option',
      configId: modelOpt.id,
    };
  } else if (state.models && (state.models.availableModels.length > 0 || state.models.currentModelId)) {
    const rawList = state.models.availableModels.map((m) => m.id);
    const current = state.models.currentModelId ?? rawList[0] ?? '';
    const available = current && rawList.length > 0 && !rawList.includes(current)
      ? [current, ...rawList]
      : rawList;
    const optionsMeta = state.models.availableModels.map((m) => (m.name ? { id: m.id, name: m.name } : { id: m.id }));
    const labels = buildLabelMap(optionsMeta);
    model = {
      current,
      available,
      ...(labels ? { labels } : {}),
      optionsMeta,
      via: 'models',
    };
  }

  const thoughtOpt = findCustomAcpThoughtConfigOption(state.configOptions);
  let effort: DerivedCustomAcpEffortState | undefined;
  if (thoughtOpt && thoughtOpt.options.length > 0) {
    const rawList = thoughtOpt.options.map((o) => o.value);
    const current = thoughtOpt.currentValue ?? rawList[0]!;
    const available = current && !rawList.includes(current) ? [current, ...rawList] : rawList;
    effort = { current, available, configId: thoughtOpt.id };
  }

  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

export function parseCustomAcpSessionOpen(raw: unknown): ParsedCustomAcpSessionOpen {
  if (!isPlainRecord(raw)) return {};
  const sessionId = acpStr(raw.sessionId);
  const models = parseCustomAcpModels(raw.models);
  const configOptions = Array.isArray(raw.configOptions)
    ? parseCustomAcpConfigOptions(raw.configOptions)
    : undefined;
  const modes = parseCustomAcpModes(raw.modes);
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(models ? { models } : {}),
    ...(configOptions ? { configOptions } : {}),
    ...(modes ? { modes } : {}),
  };
}

export interface ParsedCustomAcpPromptResult {
  readonly stopReason: string;
  readonly raw: Record<string, unknown>;
}

export function parseCustomAcpPromptResult(raw: unknown): ParsedCustomAcpPromptResult {
  const obj = isPlainRecord(raw) ? raw : {};
  const rawStop = acpStr(obj.stopReason) ?? 'end_turn';
  const stopReason = rawStop === 'cancelled' || rawStop === 'canceled' ? 'cancelled' : rawStop;
  return { stopReason, raw: obj };
}

export interface ParsedSessionUpdateEnvelope {
  readonly sessionId?: string;
  readonly update?: Record<string, unknown>;
}

export function parseSessionUpdateParams(params: unknown): ParsedSessionUpdateEnvelope {
  if (!isPlainRecord(params)) return {};
  const sessionId = acpStr(params.sessionId);
  const update = isPlainRecord(params.update) ? params.update : undefined;
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(update ? { update } : {}),
  };
}

export interface ParsedPermissionRequest {
  readonly sessionId?: string;
  readonly toolCallId?: string;
  readonly title: string;
  readonly body?: string;
  readonly options: Array<PermissionOptionView & { rawKind?: string }>;
}

function summarizeRawInput(rawInput: unknown): string | undefined {
  if (typeof rawInput === 'string' && rawInput.trim()) return rawInput.trim();
  if (!isAcpRecord(rawInput)) return undefined;
  const cmd = acpStr(rawInput.command) ?? acpStr(rawInput.cmd);
  if (cmd) return cmd;
  const path = acpStr(rawInput.path) ?? acpStr(rawInput.file_path) ?? acpStr(rawInput.filePath);
  if (path) return path;
  try {
    const serialized = JSON.stringify(rawInput, null, 2);
    if (serialized && serialized !== '{}') return serialized.slice(0, 4000);
  } catch {
    /* ignore */
  }
  return undefined;
}

function extractPermissionContentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    if (!isAcpRecord(item)) continue;
    if (item.type === 'content' && isAcpRecord(item.content)) {
      const t = acpText(item.content);
      if (t) parts.push(t);
    } else if (item.type === 'text' && typeof item.text === 'string' && item.text.length > 0) {
      parts.push(item.text);
    } else if (item.type === 'diff' && typeof item.path === 'string') {
      parts.push(`diff: ${item.path}`);
    }
  }
  return parts.length > 0 ? parts.join('\n').slice(0, 4000) : undefined;
}

export function parseCustomAcpPermissionParams(params: unknown): ParsedPermissionRequest | undefined {
  if (!isPlainRecord(params)) return undefined;
  const sessionId = acpStr(params.sessionId);
  const toolCall = isPlainRecord(params.toolCall) ? params.toolCall : undefined;
  const toolCallId = toolCall ? acpStr(toolCall.toolCallId) : undefined;
  const title =
    (toolCall ? acpStr(toolCall.title) ?? acpStr(toolCall.name) : undefined) ??
    'Permission required';
  const body =
    (toolCall ? summarizeRawInput(toolCall.rawInput) ?? extractPermissionContentText(toolCall.content) : undefined);
  const options = acpPermissionOptionsRaw(params.options);
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    title,
    ...(body ? { body } : {}),
    options,
  };
}
