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
  readonly supportsImagePrompt: boolean;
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
  const supportsResumeSession =
    sessionCaps !== undefined &&
    sessionCaps.resume !== undefined &&
    sessionCaps.resume !== false &&
    sessionCaps.resume !== null;
  const supportsImagePrompt = promptCaps?.image === true;

  return {
    protocolVersion,
    ...(agentInfo && acpStr(agentInfo.name) ? { agentName: acpStr(agentInfo.name) } : {}),
    ...(agentInfo && acpStr(agentInfo.version) ? { agentVersion: acpStr(agentInfo.version) } : {}),
    supportsLoadSession,
    supportsResumeSession,
    supportsImagePrompt,
  };
}

export interface ParsedCustomAcpSessionOpen {
  readonly sessionId?: string;
}

export function parseCustomAcpSessionOpen(raw: unknown): ParsedCustomAcpSessionOpen {
  if (!isPlainRecord(raw)) return {};
  const sessionId = acpStr(raw.sessionId);
  return { ...(sessionId ? { sessionId } : {}) };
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
