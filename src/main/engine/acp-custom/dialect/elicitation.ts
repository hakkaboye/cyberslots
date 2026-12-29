/**
 * dialect/elicitation — 通用自定义 ACP `elicitation/create`（mode='form'）纯净解析与响应组装。
 *
 * 严格零 Node / Electron / Adapter / 跨引擎依赖（遵守 D3/D7/D14）。
 * 支持 JSON Schema 常见交互字段：单选 enum/oneOf、多选 array.items.enum/anyOf/oneOf、
 * 布尔 boolean、自由文本 string、数值 number/integer。
 */

import { isPlainRecord } from '@shared/jsonNarrow';
import type { PermissionOptionView } from '@shared/types';
import { acpStr } from '../../acp/acpWire';

export interface CustomAcpElicitationField {
  readonly key: string;
  readonly title: string;
  readonly description?: string;
  readonly kind: 'single' | 'multi' | 'boolean' | 'text' | 'number' | 'integer';
  readonly options: PermissionOptionView[];
  readonly required: boolean;
  /** 仅当单选字段与紧邻纯文本伴随字段满足 4 条严格 AND 规则折叠时存在。 */
  readonly otherCompanionKey?: string;
  /** 若原主单选含 `'other'` 哨兵选项，保留其原始 optionId 供自由文本提交时双写。 */
  readonly otherSentinelValue?: string;
}

export interface CustomAcpElicitationForm {
  readonly sessionId?: string;
  readonly isRequestScoped: boolean;
  readonly title: string;
  readonly message?: string;
  readonly fields: CustomAcpElicitationField[];
}

const FORBIDDEN_ELICITATION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function collectStrictEnumOptions(raw: unknown): PermissionOptionView[] | undefined {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: PermissionOptionView[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.length === 0) return undefined;
    out.push({ optionId: item, name: item, kind: 'allow_once' });
  }
  return out;
}

function collectStrictConstOptions(raw: unknown): PermissionOptionView[] | undefined {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: PermissionOptionView[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item) || typeof item.const !== 'string' || !item.const) return undefined;
    out.push({ optionId: item.const, name: acpStr(item.title) ?? item.const, kind: 'allow_once' });
  }
  return out;
}

function mergeDedupedOptions(
  titledFirst: readonly PermissionOptionView[],
  fallbackEnum: readonly PermissionOptionView[],
): PermissionOptionView[] {
  const byId = new Map<string, PermissionOptionView>();
  for (const opt of titledFirst) {
    if (!byId.has(opt.optionId)) byId.set(opt.optionId, opt);
  }
  for (const opt of fallbackEnum) {
    if (!byId.has(opt.optionId)) byId.set(opt.optionId, opt);
  }
  return [...byId.values()];
}

function parseFieldSchema(
  key: string,
  rawSchema: unknown,
  required: boolean,
): CustomAcpElicitationField | undefined {
  if (!isPlainRecord(rawSchema)) return undefined;
  if (rawSchema.const !== undefined || rawSchema.anyOf !== undefined) return undefined;
  const title = acpStr(rawSchema.title) ?? key;
  const description = acpStr(rawSchema.description);
  const base = {
    key,
    title,
    ...(description ? { description } : {}),
    required,
  };

  if (rawSchema.type === 'boolean') {
    return {
      ...base,
      kind: 'boolean',
      options: [
        { optionId: 'true', name: 'Yes', kind: 'allow_once' },
        { optionId: 'false', name: 'No', kind: 'reject_once' },
      ],
    };
  }

  if (rawSchema.type === 'array') {
    if (!isPlainRecord(rawSchema.items)) return undefined;
    const enumOpts = collectStrictEnumOptions(rawSchema.items.enum);
    const anyOfOpts = collectStrictConstOptions(rawSchema.items.anyOf);
    const oneOfOpts = collectStrictConstOptions(rawSchema.items.oneOf);
    if (!enumOpts || !anyOfOpts || !oneOfOpts) return undefined;
    const options = mergeDedupedOptions([...anyOfOpts, ...oneOfOpts], enumOpts);
    if (options.length === 0) return undefined;
    return {
      ...base,
      kind: 'multi',
      options,
    };
  }

  if (rawSchema.type === 'integer') {
    return { ...base, kind: 'integer', options: [] };
  }

  if (rawSchema.type === 'number') {
    return { ...base, kind: 'number', options: [] };
  }

  if (rawSchema.type !== undefined && rawSchema.type !== 'string') {
    return undefined;
  }

  const enumOpts = collectStrictEnumOptions(rawSchema.enum);
  const oneOfOpts = collectStrictConstOptions(rawSchema.oneOf);
  if (!enumOpts || !oneOfOpts) return undefined;
  const options = mergeDedupedOptions(oneOfOpts, enumOpts);
  return {
    ...base,
    kind: options.length > 0 ? 'single' : 'text',
    options,
  };
}

function matchesCompanionName(primaryKey: string, followerKey: string): boolean {
  if (followerKey === `${primaryKey}_other` || followerKey === `${primaryKey}__other`) return true;
  if (/^q\d+$/.test(primaryKey) && followerKey === `${primaryKey}_custom`) return true;
  return false;
}

/**
 * 仅在 4 条严格 AND 条件全部满足时折叠单选 + 紧邻纯文本伴随字段：
 *  (a) 主字段为 `single`（多选维持分题）；
 *  (b) 紧邻次字段为纯文本 `text`（`string` 且无 `enum`/`oneOf`/`options`）；
 *  (c) 次字段 key 严格匹配 `${key}_other` / `${key}__other` 或 `/^q\d+$/` 的 `${key}_custom`；
 *  (d) 主字段为可选（`!required`）或含 `'other'` 哨兵选项。
 */
function foldSingleOtherCompanions(rawFields: readonly CustomAcpElicitationField[]): CustomAcpElicitationField[] {
  const out: CustomAcpElicitationField[] = [];
  for (let i = 0; i < rawFields.length; i += 1) {
    const primary = rawFields[i]!;
    const next = rawFields[i + 1];
    if (
      primary.kind === 'single' &&
      next !== undefined &&
      next.kind === 'text' &&
      !next.required &&
      next.options.length === 0 &&
      matchesCompanionName(primary.key, next.key)
    ) {
      const sentinel = primary.options.find((opt) => opt.optionId.toLowerCase() === 'other');
      if (!primary.required || sentinel !== undefined) {
        const filteredOptions = sentinel
          ? primary.options.filter((opt) => opt.optionId !== sentinel.optionId)
          : primary.options;
        out.push({
          ...primary,
          options: filteredOptions,
          otherCompanionKey: next.key,
          ...(sentinel ? { otherSentinelValue: sentinel.optionId } : {}),
        });
        i += 1;
        continue;
      }
    }
    out.push(primary);
  }
  return out;
}

export function parseCustomAcpElicitationParams(params: unknown): CustomAcpElicitationForm | undefined {
  if (!isPlainRecord(params)) return undefined;
  if (params.mode !== 'form') return undefined;
  const schema = isPlainRecord(params.requestedSchema) ? params.requestedSchema : undefined;
  if (!schema) return undefined;
  const properties = isPlainRecord(schema.properties) ? schema.properties : undefined;
  if (!properties) return undefined;
  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === 'string')
      : [],
  );

  const rawFields: CustomAcpElicitationField[] = [];
  for (const [key, prop] of Object.entries(properties)) {
    if (FORBIDDEN_ELICITATION_KEYS.has(key)) return undefined;
    const field = parseFieldSchema(key, prop, requiredSet.has(key));
    // 任一字段畸形或含禁用键整单 fail-closed 返回 undefined（避免漏填必填或静默丢字段）。
    if (!field) return undefined;
    rawFields.push(field);
  }
  if (rawFields.length === 0) return undefined;

  const fields = foldSingleOtherCompanions(rawFields);
  const sessionId = acpStr(params.sessionId);
  const isRequestScoped = !sessionId && (params.requestId !== undefined || params.scope === 'request');
  const message = acpStr(params.message);
  const title = acpStr(schema.title) ?? message ?? 'Question';
  return {
    ...(sessionId ? { sessionId } : {}),
    isRequestScoped,
    title,
    ...(message ? { message } : {}),
    fields,
  };
}

export function buildElicitationContent(
  entries: ReadonlyArray<readonly [string, string | string[] | boolean | number]>,
): Record<string, string | string[] | boolean | number> {
  return Object.fromEntries(entries.filter(([key]) => !FORBIDDEN_ELICITATION_KEYS.has(key)));
}

export function coerceElicitationFieldAnswer(
  field: CustomAcpElicitationField,
  answer: string | string[],
): string | string[] | boolean | number | undefined {
  if (field.kind === 'multi') {
    const items = Array.isArray(answer) ? answer : answer ? [answer] : [];
    const allowed = new Set(field.options.map((o) => o.optionId));
    if (items.some((item) => !allowed.has(item))) return undefined;
    if (field.required && items.length === 0) return undefined;
    return items;
  }
  const single = Array.isArray(answer) ? answer[0] : answer;
  if (single === undefined) return undefined;
  if (field.kind === 'boolean') {
    if (single === 'true') return true;
    if (single === 'false') return false;
    return undefined;
  }
  if (field.kind === 'integer' || field.kind === 'number') {
    const trimmed = single.trim();
    if (!trimmed) return undefined;
    const num = Number(trimmed);
    if (!Number.isFinite(num)) return undefined;
    if (field.kind === 'integer' && !Number.isInteger(num)) return undefined;
    return num;
  }
  if (field.kind === 'single') {
    const allowed = new Set(field.options.map((o) => o.optionId));
    if (!allowed.has(single)) return undefined;
    return single;
  }
  if (field.required && single.trim().length === 0) return undefined;
  return single;
}
