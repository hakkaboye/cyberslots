/**
 * raceHandoverProjection — 赛马结果卡（`kind: 'race_result'`）在所有历史交接/编码/压缩/
 * 跨对话读取边界上的唯一共享投影（纯函数，零平台依赖）。
 *
 * 设计契约（v12）：
 *  1. 历史兼容 `kind: 'user' + raceResult`（无 `handoff`）原样透传，绝不误判为 pending；
 *  2. `kind: 'race_result'`：
 *     - `handoff.consumedInline === true`：恒跳过（Exit ① 已将该结果内联进实施 user 提问，防双份注入）；
 *     - `handoff.status === 'pending'`：
 *       - 默认 `includePending: false`（同会话 undo / context-lost / worktree / rehome / 同引擎 fork）跳过，
 *         由宿主下轮真实提问经 Tier 2 顺风车精确注入一次；
 *       - `includePending: true`（`SessionLink` 只读读取与 `forkToEngine` 跨引擎切换）保留，确保新引擎与跨对话零丢失；
 *     - `handoff.status === 'consumed'` 且 `consumedByMessageId` 命中窗口内 `kind: 'user'`：
 *       在输出克隆中前置合并进该消费 user 消息正文，移除独立被动卡；
 *     - 其余保留路径（`consumed` 消费消息已被压缩切出窗口，或 `pending + includePending: true`，或无 `handoff`）：
 *       保留为 `kind: 'race_result'` 克隆体，**剥离 `handoff`**，并幂等补齐 `RACE_HANDOVER_NOTE_PREFIXES`；
 *  3. 幂等性：`projectHistoryForHandover(projectHistoryForHandover(msgs, opts))` 输出稳定不变。
 */

import type { UnifiedMessage } from './domain/session';

/** 跨引擎 Codec / DSH / 压缩识别的赛马结果注记前缀常量（须同步登记至 `compactionReaders.ts` `DSH_NOTE_PREFIXES`）。 */
export const RACE_HANDOVER_NOTE_PREFIXES = ['【赛马结果】', '[Race Result]'] as const;

export function hasRaceHandoverNotePrefix(text: string): boolean {
  const trimmed = text.trimStart();
  return RACE_HANDOVER_NOTE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

/** 幂等补齐赛马结果注记前缀，防重复叠加。 */
export function ensureRaceHandoverNotePrefix(text: string, lang?: 'zh' | 'en'): string {
  const trimmed = text.trim();
  if (!trimmed) return trimmed;
  if (hasRaceHandoverNotePrefix(trimmed)) return trimmed;
  const resolvedLang =
    lang ??
    (trimmed.startsWith('The following is the result') || trimmed.startsWith('[Task]') ? 'en' : 'zh');
  const prefix = resolvedLang === 'en' ? RACE_HANDOVER_NOTE_PREFIXES[1] : RACE_HANDOVER_NOTE_PREFIXES[0];
  return `${prefix}\n${trimmed}`;
}

export interface ProjectHistoryForHandoverOptions {
  /** 是否保留尚未经 Tier 2 消费的 `pending` 赛马结果卡（仅 `SessionLink` 与 `forkToEngine` 传 `true`）。 */
  includePending?: boolean;
  lang?: 'zh' | 'en';
}

export function projectHistoryForHandover(
  messages: readonly UnifiedMessage[],
  opts?: ProjectHistoryForHandoverOptions,
): UnifiedMessage[] {
  if (messages.length === 0) return [];
  const includePending = opts?.includePending === true;

  // 第一遍：收集窗口内可被前置合并的 user 消息 id 集合，避免无消费目标的误丢弃。
  const userIdsInWindow = new Set<string>();
  for (const m of messages) {
    if (m.kind === 'user') userIdsInWindow.add(m.id);
  }

  // 收集需合并进指定 user 消息的赛马结果注记文本（保持出现顺序）。
  const mergedIntoUser = new Map<string, string[]>();
  const skipCardIndices = new Set<number>();

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.kind !== 'race_result') continue;
    const handoff = m.handoff;
    if (handoff?.consumedInline === true) {
      skipCardIndices.add(i);
      continue;
    }
    if (handoff?.status === 'pending') {
      if (!includePending) {
        skipCardIndices.add(i);
      }
      continue;
    }
    if (handoff?.status === 'consumed' && handoff.consumedByMessageId && userIdsInWindow.has(handoff.consumedByMessageId)) {
      const note = ensureRaceHandoverNotePrefix(m.text, opts?.lang);
      if (note) {
        const list = mergedIntoUser.get(handoff.consumedByMessageId);
        if (list) list.push(note);
        else mergedIntoUser.set(handoff.consumedByMessageId, [note]);
      }
      skipCardIndices.add(i);
    }
  }

  const out: UnifiedMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (skipCardIndices.has(i)) continue;
    const m = messages[i]!;
    if (m.kind === 'race_result') {
      // 剥离内部 handoff（确保后续二次投影 / serializeHandoverHistory / Codec 100% 幂等透传）
      const { handoff: _handoff, ...rest } = m;
      const text = ensureRaceHandoverNotePrefix(m.text, opts?.lang);
      if (!text) continue;
      out.push({ ...rest, text });
      continue;
    }
    if (m.kind === 'user') {
      const additions = mergedIntoUser.get(m.id);
      if (additions && additions.length > 0) {
        const uniqueNotes = additions.filter((note) => !m.text.includes(note));
        if (uniqueNotes.length > 0) {
          out.push({
            ...m,
            text: `${uniqueNotes.join('\n\n')}\n\n${m.text}`,
          });
          continue;
        }
      }
    }
    out.push(m);
  }
  return out;
}

/**
 * 供 `forkToEngine`（`handover.mode !== 'none'`）保存新会话副本时调用：
 * 仅把新会话消息副本中的 `pending` 赛马结果卡标为 `consumed`（`consumedInline: false, consumedByKey: 'engine-switch'`），
 * 源会话数组完全不变（源会话下轮仍由 Tier 2 精确消费一次，新会话首轮零重复注入）。
 */
export function markPendingRaceHandoffsConsumedForFork(
  messages: readonly UnifiedMessage[],
  handoverMode?: string,
): UnifiedMessage[] {
  if (handoverMode === 'none') return messages as UnifiedMessage[];
  let changed = false;
  const next = messages.map((m): UnifiedMessage => {
    if (m.kind !== 'race_result' || m.handoff?.status !== 'pending') return m;
    changed = true;
    return {
      ...m,
      handoff: {
        ...m.handoff,
        status: 'consumed',
        consumedInline: false,
        consumedByKey: 'engine-switch',
        lastConsumedRevision: m.handoff.revision,
      },
    };
  });
  return changed ? next : (messages as UnifiedMessage[]);
}
