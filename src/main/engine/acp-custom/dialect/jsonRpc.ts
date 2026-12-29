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

export type OversizedRpcFrameInspection =
  | { readonly kind: 'non-json' }
  | { readonly kind: 'notification'; readonly method: string }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'request'; readonly id: string | number; readonly method: string }
  | { readonly kind: 'response'; readonly id: string | number };

function isJsonWs(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function skipWsForward(s: string, i: number): number {
  while (i < s.length && isJsonWs(s.charCodeAt(i))) i += 1;
  return i;
}

function skipWsBackward(s: string, i: number): number {
  while (i >= 0 && isJsonWs(s.charCodeAt(i))) i -= 1;
  return i;
}

function readJsonStringForward(s: string, start: number): { value: string; next: number } | undefined {
  if (start >= s.length || s.charCodeAt(start) !== 0x22) return undefined;
  let i = start + 1;
  let escaped = false;
  while (i < s.length) {
    const ch = s.charCodeAt(i);
    if (escaped) {
      escaped = false;
    } else if (ch === 0x5c) {
      escaped = true;
    } else if (ch === 0x22) {
      try {
        const parsed = JSON.parse(s.slice(start, i + 1));
        if (typeof parsed === 'string') return { value: parsed, next: i + 1 };
      } catch {
        return undefined;
      }
      return undefined;
    }
    i += 1;
  }
  return undefined;
}

function skipJsonContainerForward(s: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === 0x5c) escaped = true;
      else if (ch === 0x22) inString = false;
      continue;
    }
    if (ch === 0x22) {
      inString = true;
    } else if (ch === 0x7b || ch === 0x5b) {
      depth += 1;
    } else if (ch === 0x7d || ch === 0x5d) {
      depth -= 1;
      if (depth <= 0) return i + 1;
    }
  }
  return -1;
}

interface OversizedScanFields {
  readonly id?: string | number;
  readonly method?: string;
  readonly hasParams?: boolean;
  readonly hasResultOrError?: boolean;
  readonly malformed?: boolean;
}

function scanOversizedHead(head: string): OversizedScanFields {
  let i = skipWsForward(head, 0);
  if (i >= head.length || head.charCodeAt(i) !== 0x7b) return { malformed: true };
  i = skipWsForward(head, i + 1);
  if (i < head.length && head.charCodeAt(i) !== 0x22 && head.charCodeAt(i) !== 0x7d) {
    return { malformed: true };
  }
  let id: string | number | undefined;
  let method: string | undefined;
  let hasParams = false;
  let hasResultOrError = false;

  while (i < head.length) {
    if (head.charCodeAt(i) === 0x7d) break;
    const keyRes = readJsonStringForward(head, i);
    if (!keyRes) break;
    if (keyRes.value === 'params') hasParams = true;
    else if (keyRes.value === 'result' || keyRes.value === 'error') hasResultOrError = true;
    i = skipWsForward(head, keyRes.next);
    if (i >= head.length || head.charCodeAt(i) !== 0x3a) break;
    i = skipWsForward(head, i + 1);
    if (i >= head.length) break;

    const ch = head.charCodeAt(i);
    if (ch === 0x7b || ch === 0x5b) {
      const next = skipJsonContainerForward(head, i);
      if (next < 0) break;
      i = next;
    } else if (ch === 0x22) {
      const valRes = readJsonStringForward(head, i);
      if (!valRes) break;
      if (keyRes.value === 'id' && id === undefined && isRpcId(valRes.value)) id = valRes.value;
      else if (keyRes.value === 'method' && method === undefined && valRes.value.length > 0) method = valRes.value;
      i = valRes.next;
    } else {
      const valStart = i;
      while (i < head.length) {
        const c = head.charCodeAt(i);
        if (c === 0x2c || c === 0x7d || isJsonWs(c)) break;
        i += 1;
      }
      if (i >= head.length) break;
      if (keyRes.value === 'id' && id === undefined) {
        try {
          const parsed = JSON.parse(head.slice(valStart, i));
          if (isRpcId(parsed)) id = parsed;
        } catch {
          /* ignore */
        }
      }
    }

    i = skipWsForward(head, i);
    if (i >= head.length || head.charCodeAt(i) !== 0x2c) break;
    i = skipWsForward(head, i + 1);
  }
  return {
    ...(id !== undefined ? { id } : {}),
    ...(method !== undefined ? { method } : {}),
    ...(hasParams ? { hasParams: true } : {}),
    ...(hasResultOrError ? { hasResultOrError: true } : {}),
  };
}

function isUnescapedQuote(s: string, quoteIdx: number): boolean {
  let slashes = 0;
  for (let i = quoteIdx - 1; i >= 0 && s.charCodeAt(i) === 0x5c; i -= 1) {
    slashes += 1;
  }
  return slashes % 2 === 0;
}

function readJsonStringBackward(s: string, endQuote: number): { value: string; prev: number } | undefined {
  if (endQuote < 1 || s.charCodeAt(endQuote) !== 0x22 || !isUnescapedQuote(s, endQuote)) return undefined;
  for (let i = endQuote - 1; i >= 0; i -= 1) {
    if (s.charCodeAt(i) === 0x22 && isUnescapedQuote(s, i)) {
      try {
        const parsed = JSON.parse(s.slice(i, endQuote + 1));
        if (typeof parsed === 'string') return { value: parsed, prev: i - 1 };
      } catch {
        return undefined;
      }
      return undefined;
    }
  }
  return undefined;
}

function scanOversizedTail(tail: string): OversizedScanFields {
  let i = skipWsBackward(tail, tail.length - 1);
  if (i < 0 || tail.charCodeAt(i) !== 0x7d) return {};
  i = skipWsBackward(tail, i - 1);
  let id: string | number | undefined;
  let method: string | undefined;
  let hasParams = false;
  let hasResultOrError = false;

  while (i >= 0) {
    const ch = tail.charCodeAt(i);
    // 遇内层容器闭合符（`}`/`]`）立即停止，绝不渗入嵌套对象/数组字段。
    if (ch === 0x7d || ch === 0x5d || ch === 0x7b) break;

    let parsedVal: unknown;
    if (ch === 0x22) {
      const strRes = readJsonStringBackward(tail, i);
      if (!strRes) break;
      parsedVal = strRes.value;
      i = strRes.prev;
    } else {
      const end = i + 1;
      while (i >= 0) {
        const c = tail.charCodeAt(i);
        if (c === 0x3a || c === 0x2c || isJsonWs(c)) break;
        i -= 1;
      }
      const token = tail.slice(i + 1, end);
      if (!token) break;
      try {
        parsedVal = JSON.parse(token);
      } catch {
        break;
      }
    }

    i = skipWsBackward(tail, i);
    if (i < 0 || tail.charCodeAt(i) !== 0x3a) break;
    i = skipWsBackward(tail, i - 1);
    const keyRes = readJsonStringBackward(tail, i);
    if (!keyRes) break;

    if (keyRes.value === 'id' && id === undefined && isRpcId(parsedVal)) {
      id = parsedVal;
    } else if (keyRes.value === 'method' && method === undefined && typeof parsedVal === 'string' && parsedVal.length > 0) {
      method = parsedVal;
    } else if (keyRes.value === 'params') {
      hasParams = true;
    } else if (keyRes.value === 'result' || keyRes.value === 'error') {
      hasResultOrError = true;
    }

    i = skipWsBackward(tail, keyRes.prev);
    if (i < 0 || tail.charCodeAt(i) !== 0x2c) break;
    i = skipWsBackward(tail, i - 1);
  }
  return {
    ...(id !== undefined ? { id } : {}),
    ...(method !== undefined ? { method } : {}),
    ...(hasParams ? { hasParams: true } : {}),
    ...(hasResultOrError ? { hasResultOrError: true } : {}),
  };
}

/**
 * 基于超限行采集的首尾切片（head + rolling tail）对超 16 MiB 行做零 OOM 顶层分类：
 * - 首字符（跳 BOM/空白）非 `{` 或 `{` 后语法畸形 → `non-json`；
 * - 顶层存在 `method` → 有 `id` 为 `request`、无 `id` 为 `notification`；
 * - 顶层存在 `params` 严禁归类为 `response`（有 `id` 按 `request` 回 `-32603`，防错杀无关 pending）；
 * - 仅在无 `params` 且观测到 `result`/`error` + `id` 时归类为 `response`；否则 `unknown`。
 */
export function inspectOversizedRpcFrame(
  head: string,
  tail: string,
  opts: { readonly completeLine?: boolean } = {},
): OversizedRpcFrameInspection {
  const cleanedHead = head.replace(/^\uFEFF/, '');
  const fromHead = scanOversizedHead(cleanedHead);
  if (fromHead.malformed) return { kind: 'non-json' };
  const fromTail = opts.completeLine === false ? {} : scanOversizedTail(tail);
  const id = fromHead.id !== undefined ? fromHead.id : fromTail.id;
  const method = fromHead.method ?? fromTail.method;
  const hasParams = Boolean(fromHead.hasParams || fromTail.hasParams);
  const hasResultOrError = Boolean(fromHead.hasResultOrError || fromTail.hasResultOrError);

  if (method !== undefined) {
    if (id !== undefined) return { kind: 'request', id, method };
    return { kind: 'notification', method };
  }
  if (hasParams) {
    if (id !== undefined) return { kind: 'request', id, method: 'unknown' };
    return { kind: 'unknown' };
  }
  if (id !== undefined && hasResultOrError) return { kind: 'response', id };
  return { kind: 'unknown' };
}

const MAX_REDACT_DEPTH = 6;
const MAX_REDACT_WIDTH = 64;
const MAX_REDACT_NODES = 256;
const FORBIDDEN_DATA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 有界防环防原型污染递归脱敏任意 JSON-RPC error.data 值，保留对象/数组结构仅脱敏字符串值。 */
export function redactUnknownValue(
  value: unknown,
  redact: (text: string) => string,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
  budget: { remaining: number } = { remaining: MAX_REDACT_NODES },
): unknown {
  if (budget.remaining <= 0) return undefined;
  budget.remaining -= 1;
  if (typeof value === 'string') return redact(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_REDACT_DEPTH || seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const item of value.slice(0, MAX_REDACT_WIDTH)) {
        const next = redactUnknownValue(item, redact, depth + 1, seen, budget);
        if (next !== undefined) out.push(next);
      }
      return out;
    }
    if (!isPlainRecord(value)) return undefined;
    const out: Record<string, unknown> = {};
    let keys = 0;
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_DATA_KEYS.has(k)) continue;
      if (keys >= MAX_REDACT_WIDTH) break;
      keys += 1;
      const next = redactUnknownValue(v, redact, depth + 1, seen, budget);
      if (next !== undefined) out[k] = next;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

const ERROR_DETAIL_KEYS = ['message', 'detail', 'details', 'error', 'reason', 'description', 'cause', 'stderr', 'stdout'] as const;
const MAX_ERROR_DETAIL_DEPTH = 4;
const MAX_ERROR_DETAIL_CHARS = 600;

/** 仅用于展示的有界防环错误详情提取（不参与 isAuthRequired/isCanceled 分类）。 */
export function extractErrorDetail(
  data: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): string | undefined {
  if (data === null || data === undefined || depth > MAX_ERROR_DETAIL_DEPTH) return undefined;
  if (typeof data === 'string') {
    const trimmed = data.trim();
    return trimmed ? trimmed.slice(0, MAX_ERROR_DETAIL_CHARS) : undefined;
  }
  if (typeof data !== 'object') return undefined;
  if (seen.has(data)) return undefined;
  seen.add(data);

  if (Array.isArray(data)) {
    const parts: string[] = [];
    for (const item of data.slice(0, 8)) {
      const part = extractErrorDetail(item, depth + 1, seen);
      if (part && !parts.includes(part)) parts.push(part);
    }
    return parts.length > 0 ? parts.join('; ').slice(0, MAX_ERROR_DETAIL_CHARS) : undefined;
  }
  if (!isPlainRecord(data)) return undefined;

  const parts: string[] = [];
  for (const key of ERROR_DETAIL_KEYS) {
    if (data[key] === undefined) continue;
    const part = extractErrorDetail(data[key], depth + 1, seen);
    if (part && !parts.includes(part)) parts.push(part);
  }
  return parts.length > 0 ? parts.join(': ').slice(0, MAX_ERROR_DETAIL_CHARS) : undefined;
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
    const rawTopData = typeof error.data === 'string'
      ? error.data
      : isPlainRecord(error.data) && typeof error.data.message === 'string'
        ? error.data.message
        : '';
    const topDataStr = rawTopData.trim();
    // 分类仅用顶层 message + 直接 data/data.message（不因深层嵌套噪声改写分类，守契约 496）。
    const classifyTarget = topDataStr ? `${error.message} (${topDataStr})` : error.message;
    const displayDetail = extractErrorDetail(error.data) ?? '';
    const displayMessage = displayDetail && !error.message.includes(displayDetail)
      ? `${error.message} (${displayDetail})`
      : error.message;
    // ACP 协议约定 -32000 为 auth_required；同时按常见认证文案兜底识别（绝不硬编码 -32003/-31001）。
    const isAuthRequired = error.code === -32000 || AUTH_ERROR_RE.test(classifyTarget);
    const isMethodNotFound = error.code === -32601;
    const isCanceled = error.code === -32800 || CANCEL_ERROR_RE.test(classifyTarget);
    return {
      code: error.code,
      message: displayMessage,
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
  readonly type?: string;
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
    const type = acpStr(item.type);
    const category = acpStr(item.category);
    const name = acpStr(item.name);
    const currentValue = typeof item.currentValue === 'string' && item.currentValue.length > 0
      ? item.currentValue
      : undefined;
    const options = collectOptionValues(item.options, item.values);
    out.push({
      id,
      ...(type ? { type } : {}),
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
  return options.find((o) => o.id === 'model') ?? options.find((o) => o.category === 'model');
}

function isSelectableThoughtOption(option: ParsedCustomAcpConfigOption): boolean {
  return option.type !== 'boolean' && option.options.length > 0;
}

export function findCustomAcpThoughtConfigOption(
  options: readonly ParsedCustomAcpConfigOption[],
): ParsedCustomAcpConfigOption | undefined {
  return (
    options.find((o) => o.category === 'thought_level' && isSelectableThoughtOption(o)) ??
    options.find((o) => o.category === 'thinking' && isSelectableThoughtOption(o)) ??
    options.find((o) => THOUGHT_OPTION_IDS.has(o.id) && isSelectableThoughtOption(o))
  );
}

export function findCustomAcpModeConfigOption(
  options: readonly ParsedCustomAcpConfigOption[],
): ParsedCustomAcpConfigOption | undefined {
  return options.find((o) => o.category === 'mode') ?? options.find((o) => o.id === 'mode');
}

/** 仅限 `plan` 判定（兼容 Copilot/URI 风格 `...#plan` 后缀）；`default`/`yolo` 维持严格全等。 */
export function isPlanModeValue(value: string | undefined): boolean {
  if (!value) return false;
  const lower = value.trim().toLowerCase();
  return lower === 'plan' || lower.endsWith('#plan');
}

export interface ParsedControlResponsePayload {
  readonly configOptions: ParsedCustomAcpConfigOption[];
  readonly models?: ParsedCustomAcpModelsState;
  readonly modes?: ParsedCustomAcpModesState;
}

export function parseControlResponsePayload(raw: unknown): ParsedControlResponsePayload {
  const obj = isPlainRecord(raw) ? raw : undefined;
  const configOptions = obj && Array.isArray(obj.configOptions) ? parseCustomAcpConfigOptions(obj.configOptions) : [];
  const models = obj ? parseCustomAcpModels(obj.models) : undefined;
  const modes = obj ? parseCustomAcpModes(obj.modes) : undefined;
  return {
    configOptions,
    ...(models ? { models } : {}),
    ...(modes ? { modes } : {}),
  };
}

export function parseCustomAcpForkResult(raw: unknown): string | undefined {
  const obj = isPlainRecord(raw) ? raw : undefined;
  return typeof obj?.sessionId === 'string' ? obj.sessionId.trim() || undefined : undefined;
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
  const sessionId = acpStr(raw.sessionId)?.trim() || undefined;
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
  /** 仅在 wire 显式提供 `toolCall.title` / `toolCall.name` 时非空（用于区分稀疏审批需从工具卡回填）。 */
  readonly explicitTitle?: string;
  readonly title: string;
  readonly body?: string;
  readonly options: Array<PermissionOptionView & { rawKind?: string }>;
}

export function summarizeRawInput(rawInput: unknown): string | undefined {
  if (typeof rawInput === 'string' && rawInput.trim()) return rawInput.trim();
  if (!isAcpRecord(rawInput)) return undefined;
  const cmd = acpStr(rawInput.command) ?? acpStr(rawInput.cmd);
  if (cmd) return cmd;
  const path = acpStr(rawInput.path) ?? acpStr(rawInput.file_path) ?? acpStr(rawInput.filePath);
  if (path) return path;
  try {
    const serialized = JSON.stringify(rawInput, null, 2);
    if (serialized && serialized !== '{}') return serialized;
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
  return parts.length > 0 ? parts.join('\n') : undefined;
}

export function parseCustomAcpPermissionParams(params: unknown): ParsedPermissionRequest | undefined {
  if (!isPlainRecord(params)) return undefined;
  const sessionId = acpStr(params.sessionId);
  const toolCall = isPlainRecord(params.toolCall) ? params.toolCall : undefined;
  const toolCallId = toolCall ? acpStr(toolCall.toolCallId) : undefined;
  const explicitTitle = toolCall ? acpStr(toolCall.title) ?? acpStr(toolCall.name) : undefined;
  const title = explicitTitle ?? 'Permission required';
  const body =
    (toolCall ? summarizeRawInput(toolCall.rawInput) ?? extractPermissionContentText(toolCall.content) : undefined);
  const options = acpPermissionOptionsRaw(params.options);
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(explicitTitle ? { explicitTitle } : {}),
    title,
    ...(body ? { body } : {}),
    options,
  };
}
