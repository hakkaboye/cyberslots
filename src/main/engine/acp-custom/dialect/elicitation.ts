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
  readonly kind: 'single' | 'multi' | 'boolean' | 'text' | 'number';
  readonly options: PermissionOptionView[];
  readonly required: boolean;
}

export interface CustomAcpElicitationForm {
  readonly title: string;
  readonly message?: string;
  readonly fields: CustomAcpElicitationField[];
}

function collectEnumOptions(raw: unknown): PermissionOptionView[] {
  if (!Array.isArray(raw)) return [];
  const out: PermissionOptionView[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.length > 0) {
      out.push({ optionId: item, name: item, kind: 'allow_once' });
    }
  }
  return out;
}

function collectConstOptions(raw: unknown): PermissionOptionView[] {
  if (!Array.isArray(raw)) return [];
  const out: PermissionOptionView[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item) || typeof item.const !== 'string' || !item.const) continue;
    out.push({ optionId: item.const, name: acpStr(item.title) ?? item.const, kind: 'allow_once' });
  }
  return out;
}

function parseFieldSchema(
  key: string,
  rawSchema: unknown,
  required: boolean,
): CustomAcpElicitationField | undefined {
  if (!isPlainRecord(rawSchema)) return undefined;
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

  if (rawSchema.type === 'array' && isPlainRecord(rawSchema.items)) {
    const options = [
      ...collectEnumOptions(rawSchema.items.enum),
      ...collectConstOptions(rawSchema.items.anyOf),
      ...collectConstOptions(rawSchema.items.oneOf),
    ];
    return {
      ...base,
      kind: 'multi',
      options,
    };
  }

  if (rawSchema.type === 'number' || rawSchema.type === 'integer') {
    return { ...base, kind: 'number', options: [] };
  }

  const options = [
    ...collectEnumOptions(rawSchema.enum),
    ...collectConstOptions(rawSchema.oneOf),
  ];
  return {
    ...base,
    kind: options.length > 0 ? 'single' : 'text',
    options,
  };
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

  const fields: CustomAcpElicitationField[] = [];
  for (const [key, prop] of Object.entries(properties)) {
    const field = parseFieldSchema(key, prop, requiredSet.has(key));
    if (field) fields.push(field);
  }
  if (fields.length === 0) return undefined;

  const message = acpStr(params.message);
  const title = acpStr(schema.title) ?? message ?? 'Question';
  return {
    title,
    ...(message ? { message } : {}),
    fields,
  };
}

export function coerceElicitationFieldAnswer(
  field: CustomAcpElicitationField,
  answer: string | string[],
): string | string[] | boolean | number | undefined {
  if (field.kind === 'multi') {
    return Array.isArray(answer) ? answer : answer ? [answer] : [];
  }
  const single = Array.isArray(answer) ? answer[0] : answer;
  if (single === undefined) return undefined;
  if (field.kind === 'boolean') return single === 'true';
  if (field.kind === 'number') {
    const num = Number(single);
    return Number.isFinite(num) ? num : undefined;
  }
  return single;
}
