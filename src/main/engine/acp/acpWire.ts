/**
 * acpWire — ACP 线网纯映射的唯一实现（基座共享，零状态、零 IO）。
 *
 * 为什么集中：antigravity 与 qoder 各自把 `usage_update` / 权限选项 / 命令目录 /
 * plan / tool status+locations 抄了一遍（两份逐字同形的实现）。映射错一处，两个引擎
 * 同时错；改一处又要改两份。这里只放**两家已实证同形**的映射，各自的语义差异
 * （工具词表、错误分类、回合状态机）仍留在各自适配器。
 *
 * 形状并集原则：调用方各自的入参形状有差异时，这里取**并集**而不是二选一
 * （例如 `configValues` 同时认 SDK 的 `options` 与 qoder 归一后的 `values`），
 * 保证迁移前后每个引擎的输出逐字段不变。
 */

import type { SessionConfigOption, SessionNotification } from '@agentclientprotocol/sdk';

import type { PermissionOptionView, PlanEntry, SlashCommandInfo, ToolCallStatus } from '@shared/types';

import { bucketsToBreakdown, type UsageBreakdown } from '../turnUsage';

export function isAcpRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function acpStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function acpNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 从 ACP 内容块取可显示文本；非文本块返回 undefined（不伪造正文）。
 *  两家并集：string / `{type:'text'}` / `{type:'resource', resource.text}`。 */
export function acpText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!isAcpRecord(content)) return undefined;
  if (content.type === 'text') return acpStr(content.text);
  if (content.type === 'resource' && isAcpRecord(content.resource)) return acpStr(content.resource.text);
  return undefined;
}

/** 严格内容块取文本：只认 string 与 `{type:'text'}`（qoder 的既有口径）。
 *  `acpText` 会额外取 resource 文本；是否放宽由分发器按引擎选择。 */
export function acpTextBlock(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!isAcpRecord(content)) return undefined;
  if (content.type === 'text') return acpStr(content.text);
  return undefined;
}

/** ACP ToolCallStatus → 本端 ToolCallStatus（缺省 undefined = 本帧不改状态）。 */
export function acpToolStatus(status: unknown): ToolCallStatus | undefined {
  switch (status) {
    case 'pending':
      return 'pending';
    case 'in_progress':
      return 'in_progress';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    default:
      return undefined;
  }
}

/** 含 canceled / cancelled 的扩展工具状态映射（通用自定义 ACP 使用，保持 acpToolStatus 既有契约不变）。 */
export function acpToolStatusWithCanceled(status: unknown): ToolCallStatus | undefined {
  if (status === 'canceled' || status === 'cancelled') return 'canceled';
  return acpToolStatus(status);
}

export interface AcpExtractedDiff {
  diff?: { path?: string; oldText?: string; newText?: string };
  locations: string[];
  extraText?: string;
}

/**
 * 从 ACP `tool_call` / `tool_call_update` 的 `content[]` 提取 `diff` 块。
 * 严格使用 `typeof v === 'string'`（保留新建文件的 `oldText: ""` 与删除文件的 `newText: ""`），
 * 多文件 diff 时首项入 `diff`、其余折叠入 `extraText` 并汇总全部路径进 `locations`。
 */
export function extractAcpToolDiff(update: Record<string, unknown>): AcpExtractedDiff {
  const locations: string[] = [];
  if (!Array.isArray(update.content)) return { locations };
  const diffs: Array<{ path?: string; oldText?: string; newText?: string }> = [];
  for (const item of update.content) {
    if (!isAcpRecord(item) || item.type !== 'diff') continue;
    const path = typeof item.path === 'string' && item.path.length > 0 ? item.path : undefined;
    const oldText = typeof item.oldText === 'string' ? item.oldText : undefined;
    const newText = typeof item.newText === 'string' ? item.newText : undefined;
    if (path === undefined && oldText === undefined && newText === undefined) continue;
    if (path && !locations.includes(path)) locations.push(path);
    diffs.push({
      ...(path !== undefined ? { path } : {}),
      ...(oldText !== undefined ? { oldText } : {}),
      ...(newText !== undefined ? { newText } : {}),
    });
  }
  if (diffs.length === 0) return { locations };
  const primary = diffs[0]!;
  if (diffs.length === 1) return { diff: primary, locations };
  const extraParts = diffs.slice(1).map((d) => {
    const header = d.path ? `[diff] ${d.path}` : '[diff]';
    const body = d.newText ?? d.oldText ?? '';
    return body ? `${header}\n${body}` : header;
  });
  return { diff: primary, locations, extraText: extraParts.join('\n\n') };
}

/**
 * 从 ACP `tool_call` / `tool_call_update` 提取可展示输出文本（`content[]` 文本块 + `rawOutput` 兜底）。
 * 严格以 `typeof v === 'string'` 判定，避免把非字符串或空对象误拼接。
 */
export function extractAcpRawOutputText(update: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (!isAcpRecord(item)) continue;
      if (item.type === 'content' && isAcpRecord(item.content)) {
        const text = acpText(item.content);
        if (text !== undefined && text.length > 0) parts.push(text);
      } else if (item.type === 'text' && typeof item.text === 'string' && item.text.length > 0) {
        parts.push(item.text);
      } else if (item.type === 'resource' && isAcpRecord(item.resource) && typeof item.resource.text === 'string' && item.resource.text.length > 0) {
        parts.push(item.resource.text);
      }
    }
  }
  if (parts.length === 0 && update.rawOutput !== undefined && update.rawOutput !== null) {
    const raw = update.rawOutput;
    if (typeof raw === 'string') {
      if (raw.length > 0) parts.push(raw);
    } else if (isAcpRecord(raw)) {
      if (typeof raw.text === 'string' && raw.text.length > 0) parts.push(raw.text);
      else if (typeof raw.output === 'string' && raw.output.length > 0) parts.push(raw.output);
      else {
        const stdout = typeof raw.stdout === 'string' ? raw.stdout : '';
        const stderr = typeof raw.stderr === 'string' ? raw.stderr : '';
        if (stdout || stderr) {
          parts.push([stdout, stderr].filter(Boolean).join('\n'));
        } else {
          try {
            const serialized = JSON.stringify(raw, null, 2);
            if (serialized && serialized !== '{}') parts.push(serialized);
          } catch {
            /* ignore circular */
          }
        }
      }
    }
  }
  if (parts.length === 0) return undefined;
  return parts.join('\n');
}

export function acpPermissionOptionsRaw(options: unknown): Array<PermissionOptionView & { rawKind?: string }> {
  if (!Array.isArray(options)) return [];
  const out: Array<PermissionOptionView & { rawKind?: string }> = [];
  for (const option of options) {
    if (!isAcpRecord(option)) continue;
    const optionId = acpStr(option.optionId);
    const name = acpStr(option.name);
    if (!optionId || !name) continue;
    const rawKind = acpStr(option.kind);
    out.push({
      optionId,
      name,
      kind: rawKind ?? 'allow_once',
      ...(rawKind !== undefined ? { rawKind } : {}),
      ...(acpStr(option.description) ? { description: acpStr(option.description) } : {}),
    });
  }
  return out;
}
export function acpToolLocations(update: Record<string, unknown>): string[] | undefined {
  if (!Array.isArray(update.locations)) return undefined;
  const locations = update.locations
    .map((location) => (isAcpRecord(location) ? acpStr(location.path) : undefined))
    .filter((path): path is string => Boolean(path));
  return locations.length ? locations : undefined;
}

/** ACP plan 条目 → PlanEntry[]。`withPriority` 由引擎声明（antigravity 带 priority，
 *  qoder 没有该字段）；不传时保持 qoder 的既有输出。 */
export function acpPlanEntries(
  entries: unknown,
  options: { withPriority?: boolean } = {},
): PlanEntry[] {
  if (!Array.isArray(entries)) return [];
  const out: PlanEntry[] = [];
  for (const entry of entries) {
    if (!isAcpRecord(entry)) continue;
    const content = acpStr(entry.content);
    if (!content) continue;
    const priority = options.withPriority === true ? acpStr(entry.priority) : undefined;
    out.push({
      content,
      status: entry.status === 'completed' ? 'completed' : entry.status === 'in_progress' ? 'in_progress' : 'pending',
      ...(priority ? { priority } : {}),
    });
  }
  return out;
}

export function acpCommandCatalog(update: Record<string, unknown>): SlashCommandInfo[] {
  if (!Array.isArray(update.availableCommands)) return [];
  const out: SlashCommandInfo[] = [];
  for (const command of update.availableCommands) {
    if (!isAcpRecord(command)) continue;
    const name = acpStr(command.name);
    if (!name) continue;
    const hint = isAcpRecord(command.input) ? acpStr(command.input.hint) : undefined;
    out.push({
      name,
      ...(acpStr(command.description) ? { description: acpStr(command.description) } : {}),
      ...(hint ? { hint } : {}),
    });
  }
  return out;
}

export function acpPermissionOptions(options: unknown): PermissionOptionView[] {
  if (!Array.isArray(options)) return [];
  const out: PermissionOptionView[] = [];
  for (const option of options) {
    if (!isAcpRecord(option)) continue;
    const optionId = acpStr(option.optionId);
    const name = acpStr(option.name);
    if (!optionId || !name) continue;
    out.push({
      optionId,
      name,
      kind: acpStr(option.kind) ?? 'allow_once',
      ...(acpStr(option.description) ? { description: acpStr(option.description) } : {}),
    });
  }
  return out;
}

/** ACP `usage_update` → 上下文水位 / 会话累计费用（**不是**回合 token 账）。 */
export function acpUsageUpdate(update: Record<string, unknown>): { used: number; size: number; costUsd?: number } | undefined {
  const used = acpNum(update.used);
  const size = acpNum(update.size);
  if (used === undefined && size === undefined) return undefined;
  const cost = isAcpRecord(update.cost) ? acpNum(update.cost.amount) : undefined;
  const currency = isAcpRecord(update.cost) ? acpStr(update.cost.currency) : undefined;
  return {
    used: Math.max(0, Math.round(used ?? 0)),
    size: Math.max(0, Math.round(size ?? 0)),
    // 只把 USD 当 costUsd（兼容大小写与前后空白）；credits/其他币种不冒充美元（宁可缺省，不谎报）。
    ...(cost !== undefined && (!currency || currency.trim().toUpperCase() === 'USD') ? { costUsd: cost } : {}),
  };
}

/** ACP `PromptResponse.usage` → 分桶（input/output/cache）。两家逐字同形；
 *  `apiCalls` 口径由调用方包装（antigravity 估算 / custom-acp 固定 1）。 */
export function acpCumulativeBreakdown(
  response: Record<string, unknown> | { usage?: unknown },
): UsageBreakdown | undefined {
  const usage = isAcpRecord((response as Record<string, unknown>).usage)
    ? ((response as Record<string, unknown>).usage as Record<string, unknown>)
    : undefined;
  if (!usage) return undefined;
  const input = Math.max(0, Math.round(acpNum(usage.inputTokens) ?? 0));
  const output = Math.max(0, Math.round(acpNum(usage.outputTokens) ?? 0));
  const cacheRead = Math.max(0, Math.round(acpNum(usage.cachedReadTokens) ?? 0));
  const cacheWrite = Math.max(0, Math.round(acpNum(usage.cachedWriteTokens) ?? 0));
  const thought = Math.max(0, Math.round(acpNum(usage.thoughtTokens) ?? 0));
  const total = acpNum(usage.totalTokens);
  const cached = cacheRead + cacheWrite;

  // 四态确定性匹配（按固定优先序，确保 Antigravity output 已含 thought 的 36/36 帧与既有单测零偏移）：
  let excludesCache = false;
  let effectiveOutput = output;
  if (total === undefined) {
    excludesCache = true;
    if (thought > 0 && output < thought) effectiveOutput = output + thought;
  } else if (
    Math.abs(total - (input + output + cached)) <= 1 &&
    !(thought > 0 && output < thought && input >= cached && Math.abs(total - (input + output + thought)) <= 1)
  ) {
    excludesCache = true;
  } else if (cached > 0 && input >= cached && Math.abs(total - (input + output)) <= 1) {
    excludesCache = false;
  } else if (thought > 0 && Math.abs(total - (input + output + cached + thought)) <= 1) {
    excludesCache = true;
    effectiveOutput = output + thought;
  } else if (cached > 0 && thought > 0 && input >= cached && Math.abs(total - (input + output + thought)) <= 1) {
    excludesCache = false;
    effectiveOutput = output + thought;
  }

  const rawInput = excludesCache ? input : Math.max(0, input - cached);
  return bucketsToBreakdown({ input: rawInput, cacheRead, cacheWrite, output: effectiveOutput });
}

/** config 选项的两种形状：SDK 原始（`options`，可能是分组）与 qoder 归一（`values`）。 */
export interface AcpConfigOptionLike {
  id?: string;
  name?: string;
  category?: string | null;
  currentValue?: unknown;
  options?: unknown;
  values?: unknown;
}

/** 按 id 或 category 找配置项（两家原实现逐字同形）。 */
export function acpConfigOption<T extends AcpConfigOptionLike>(
  options: readonly T[],
  id: string,
): T | undefined {
  return options.find((option) => option.id === id || option.category === id);
}

/** 取某配置项的值域：优先 `values`（qoder 归一后），否则展平 `options`
 *  （SDK 平铺 `{value}` 或分组 `{group, options:[{value}]}`）。 */
export function acpConfigValues(option: AcpConfigOptionLike | undefined): string[] {
  if (!option) return [];
  // qoder 归一形态：已是字符串数组。
  if (Array.isArray(option.values)) {
    return option.values.filter((value): value is string => typeof value === 'string' && value.length > 0);
  }
  // SDK/antigravity 形态：只展平平铺 `{ value }`（分组选项不在既有协议里，不猜）。
  if (!Array.isArray(option.options)) return [];
  return option.options
    .map((item) => (isAcpRecord(item) ? acpStr(item.value) : undefined))
    .filter((value): value is string => Boolean(value));
}

/** SDK 风格配置项取值域（保留旧调用点的类型签名）。 */
export function configOption(
  options: readonly SessionConfigOption[],
  id: 'model' | 'thought_level' | 'mode',
): SessionConfigOption | undefined {
  return acpConfigOption(options as readonly AcpConfigOptionLike[], id) as SessionConfigOption | undefined;
}

export function configValues(option: SessionConfigOption | undefined): string[] {
  return acpConfigValues(option as AcpConfigOptionLike | undefined);
}

export function sessionUpdateOf(notification: SessionNotification): Record<string, unknown> | undefined {
  return isAcpRecord(notification.update) ? notification.update : undefined;
}
