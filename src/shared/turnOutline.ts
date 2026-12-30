/**
 * turnOutline — 会话「回合目录 / 回合刻度」提取与显示门槛的跨端唯一真源（契约 202）。
 *
 * 桌面 `TurnRail`（左缘刻度条 + 悬浮预览卡）与手机端 `TurnOutlineSheet`（标题菜单
 * 「回合目录」半屏抽屉）及主进程 `session.getTurnOutline` RPC 共用本模块：
 *  - 显示门槛统一为 `MIN_TURNS = 2`（单轮时当前就在唯一一轮中，无跨轮跳转价值；
 *    2 轮及以上即开放导航）；
 *  - 「哪些 user 消息算一轮提问」复用 `@shared/questionPin` 同源判据：排除系统投递的
 *    `raceResult` 汇报卡，放行纯图片 / 纯文档（无文字）提问并标记 `imageOnly: true`；
 *  - 乐观写入（`turnId === -1`）与引擎回显重叠时按文本去重；
 *  - 回答摘要优先按同 `turnId` 首条 `text` 配对，`turnId` 缺失/为 0 时退化为
 *    「本条提问之后、下一条提问之前的首条 text」位置配对，兼容全量历史形态。
 */

import { FILE_CHIP_IMAGE_RE } from './fileChips';
import { displayAttachmentName, isRemoteUploadPath } from './mobileAttachmentPolicy';
import { formatPinnedQuestionSelections, isPinnableQuestion } from './questionPin';
import type { SessionLinkDraftItem } from './sessionLink';
import { formatSessionLinkPlainText } from './sessionLinkChips';

/** 2 轮及以上问答才显示回合导航（桌面刻度条与手机标题菜单「回合目录」共用）。 */
export const MIN_TURNS = 2;

/** 回合摘要生成的文本长度上限（够桌面 3 行预览与手机单行摘要，避免大报文驻留内存或跨网传输）。 */
const SNIPPET_MAX_CHARS = 180;

/** 输入消息的最小结构形状（同时兼容 `UnifiedMessage` 与 `RemoteMessage`）。 */
export interface TurnOutlineSourceMessage {
  id: string;
  kind: string;
  turnId: number;
  text?: string;
  streaming?: boolean;
  imageCount?: number;
  documentCount?: number;
  documentNames?: readonly string[];
  attachments?: readonly unknown[];
  selections?: readonly unknown[];
  selectionSummaries?: readonly unknown[];
  selectionCount?: number;
  selectionsRef?: unknown;
  pinLabel?: string;
  sessionLinks?: readonly SessionLinkDraftItem[];
  raceResult?: unknown;
  sessionLevel?: boolean;
}

/** 单轮问答的目录条目。 */
export interface TurnOutlineItem {
  /** 用户提问消息 id（DOM `[data-msg-id]` 滚动定位锚点）。 */
  id: string;
  /** 0-based 轮次下标（界面展示为 `#${turnIndex + 1}`）。 */
  turnIndex: number;
  /** 该提问在输入消息数组中的下标（用于手机端未加载分页时测算前插范围）。 */
  msgIndex: number;
  /** 归一化单行空白后的提问文本；纯图片/纯文档无文字提问时为空串。 */
  question: string;
  /** 纯图片或纯文档提问（无文字正文，消费端据此展示 `[图片]` 等本地化占位）。 */
  imageOnly?: boolean;
  /** 纯文档提问的文档数量（与 imageOnly 并存以兼容旧端）。 */
  documentCount?: number;
  /** 纯文档提问的文档名称列表（供胶囊与目录优先展示文档名）。 */
  documentNames?: string[];
  /** 本轮 AI 回复中的首个 Markdown 标题（`# ~ ###`）。 */
  heading?: string;
  /** 本轮 AI 回复清洗 Markdown 后的纯文本摘要（已剥除首个标题前缀）。 */
  snippet?: string;
}

/** 该 user 消息是否算作一轮有效用户提问（覆盖图片 + 文档无文字提问，排除赛马结果卡）。 */
export function isTurnQuestionMessage(m: TurnOutlineSourceMessage): boolean {
  return isPinnableQuestion(m);
}

function extractOutlineDocuments(
  msg: TurnOutlineSourceMessage,
): { documentCount?: number; documentNames?: string[] } {
  const names = (msg.documentNames ?? []).map((n) => n.trim()).filter(Boolean);
  if (names.length > 0) {
    return {
      ...(typeof msg.documentCount === 'number' && msg.documentCount > 0 ? { documentCount: msg.documentCount } : {}),
      documentNames: names,
    };
  }
  if ((msg.documentCount ?? 0) > 0) {
    return { documentCount: msg.documentCount };
  }
  if (Array.isArray(msg.attachments)) {
    const docs = msg.attachments.filter(
      (p): p is string => typeof p === 'string' && !FILE_CHIP_IMAGE_RE.test(p) && isRemoteUploadPath(p),
    );
    if (docs.length > 0) {
      return { documentCount: docs.length, documentNames: docs.map(displayAttachmentName) };
    }
  }
  return {};
}

export function normalizePendingEchoId(id: string): string {
  if (id.startsWith('steer-')) return id.slice(6);
  if (id.startsWith('disp-')) return id.slice(5);
  return id;
}

/** 构造安全 `[data-msg-id="..."]` 选择器，兼容含引号/特殊字符及无 `CSS.escape` 的测试环境。 */
export function escapeCssAttrValue(val: string): string {
  const esc = (globalThis as { CSS?: { escape?: (s: string) => string } }).CSS?.escape;
  return typeof esc === 'function' ? esc(val) : val.replace(/["\\]/g, '\\$&');
}

export function isTurnProgressMessage(m: TurnOutlineSourceMessage): boolean {
  if (m.kind === 'user') return !isTurnQuestionMessage(m);
  if (m.kind === 'system') return false;
  if (m.kind === 'plan' && m.sessionLevel === true) return false;
  return true;
}

/** `collectTurnOutline` 选项。 */
export interface CollectTurnOutlineOptions {
  /** 是否提取每轮回答的 Markdown 标题与纯文本摘要（默认 true；TurnRail 非悬停态传 false 跳过全史正则扫描）。 */
  readonly includeSummary?: boolean;
}

/** 回合刻度已测量偏移条目（按轮次有序）。 */
export interface MeasuredTurnOffset {
  readonly turnIndex: number;
  readonly offset: number;
}

/** 二分定位视口参考线 `line` 之上（含相等）的最后一轮下标；无已测项或全部在参考线下方时返回 0。 */
export function findActiveTurnIndex(measuredTurns: readonly MeasuredTurnOffset[], line: number): number {
  const n = measuredTurns.length;
  if (n === 0 || measuredTurns[0]!.offset > line) return 0;
  let lo = 0;
  let hi = n - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const entry = measuredTurns[mid]!;
    if (entry.offset <= line) {
      best = entry.turnIndex;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function summarizeAnswerText(answer: string): { heading?: string; snippet?: string } {
  const heading = firstHeading(answer);
  let snippet = plainText(answer);
  if (heading && snippet.startsWith(heading)) {
    snippet = snippet.slice(heading.length).trim();
  }
  return {
    ...(heading ? { heading } : {}),
    ...(snippet ? { snippet: snippet.slice(0, SNIPPET_MAX_CHARS) } : {}),
  };
}

/** 仅对单轮计算悬停预览所需的回答标题与摘要（与 `collectTurnOutline` 配对逻辑 100% 同源，避免非悬停态全史跑正则）。
 *  若 `messages` 在 `turns` 构建后发生了非用户消息增删导致 `msgIndex` 偏移，按 `id` 回退对齐防错位预览。 */
export function extractTurnPreviewSummary(
  messages: readonly TurnOutlineSourceMessage[],
  turns: readonly TurnOutlineItem[],
  turnIndex: number,
): { heading?: string; snippet?: string } {
  const target = turns[turnIndex];
  if (!target) return {};
  const resolveMsgIndex = (item: TurnOutlineItem): number => {
    const direct = messages[item.msgIndex];
    if (direct && direct.id === item.id) return item.msgIndex;
    return messages.findIndex((m) => m.id === item.id);
  };
  const targetIdx = resolveMsgIndex(target);
  if (targetIdx < 0) return {};
  const msg = messages[targetIdx]!;

  let answer: string | undefined;
  if (msg.turnId > 0) {
    // 兼容同 turnId 多条提问（steer）：从最早共享该 turnId 的提问之后找首条同 turnId 的 text。
    let startIdx = 0;
    let earliestTurn = turnIndex;
    while (earliestTurn > 0) {
      const prev = turns[earliestTurn - 1]!;
      const prevIdx = resolveMsgIndex(prev);
      const prevMsg = prevIdx >= 0 ? messages[prevIdx] : undefined;
      if (!prevMsg || prevMsg.turnId !== msg.turnId) break;
      earliestTurn -= 1;
    }
    if (earliestTurn > 0) {
      const beforeIdx = resolveMsgIndex(turns[earliestTurn - 1]!);
      startIdx = beforeIdx >= 0 ? beforeIdx + 1 : 0;
    }
    for (let i = startIdx; i < messages.length; i += 1) {
      const m = messages[i]!;
      if (m.kind === 'text' && m.turnId === msg.turnId && typeof m.text === 'string' && m.text.length > 0) {
        answer = m.text;
        break;
      }
      // 一旦越过当前 turnId 进入更大真实回合且已过目标位置，无需继续扫至数组末尾。
      if (i > targetIdx && m.turnId > msg.turnId) break;
    }
  }
  if (!answer) {
    let end = messages.length;
    if (turnIndex + 1 < turns.length) {
      const nextIdx = resolveMsgIndex(turns[turnIndex + 1]!);
      if (nextIdx >= 0) end = nextIdx;
    }
    for (let i = targetIdx + 1; i < end; i += 1) {
      const x = messages[i]!;
      if (x.kind === 'text' && typeof x.text === 'string' && x.text.length > 0) {
        answer = x.text;
        break;
      }
    }
  }
  return answer ? summarizeAnswerText(answer) : {};
}

/** 从有序消息序列提炼回合目录列表（oldest → newest）。 */
export function collectTurnOutline(
  messages: readonly TurnOutlineSourceMessage[],
  opts?: CollectTurnOutlineOptions,
): TurnOutlineItem[] {
  const includeSummary = opts?.includeSummary !== false;
  const firstText = includeSummary ? new Map<number, string>() : null;
  const turnsWithOutput = new Set<number>();
  const entries: { msg: TurnOutlineSourceMessage; pos: number }[] = [];

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (
      m.turnId > 0 &&
      (m.kind === 'text' ||
        m.kind === 'thinking' ||
        m.kind === 'tool_call' ||
        m.kind === 'turn_end' ||
        m.kind === 'error' ||
        m.kind === 'permission' ||
        m.kind === 'ask_user')
    ) {
      turnsWithOutput.add(m.turnId);
    }
    if (m.kind === 'text') {
      if (firstText && typeof m.text === 'string' && m.text.length > 0 && !firstText.has(m.turnId)) {
        firstText.set(m.turnId, m.text);
      }
    } else if (isTurnQuestionMessage(m)) {
      entries.push({ msg: m, pos: i });
    }
  }

  const hasTurnProgressBetween = (a: number, b: number): boolean => {
    const lo = Math.min(a, b) + 1;
    const hi = Math.max(a, b);
    for (let i = lo; i < hi; i++) {
      const m = messages[i];
      if (m && isTurnProgressMessage(m)) return true;
    }
    return false;
  };

  interface KeptEntry {
    msg: TurnOutlineSourceMessage;
    pos: number;
    question: string;
  }
  const keptEntries: KeptEntry[] = [];
  const matchedPersistedByText = new Set<number>();

  for (let e = 0; e < entries.length; e++) {
    const { msg, pos } = entries[e]!;
    const rawText = typeof msg.text === 'string' ? msg.text : '';
    const expandedText = formatSessionLinkPlainText(rawText, msg.sessionLinks);
    const question =
      expandedText.replace(/\s+/g, ' ').trim() ||
      formatPinnedQuestionSelections(msg.selections) ||
      formatPinnedQuestionSelections(msg.selectionSummaries) ||
      (typeof msg.pinLabel === 'string' ? msg.pinLabel.replace(/\s+/g, ' ').trim() : '');

    let isOptimisticDuplicate = false;
    if (msg.turnId === -1) {
      const msgEchoId = normalizePendingEchoId(msg.id);
      const idMatched = entries.some(
        (other) =>
          other.msg.turnId >= 0 &&
          (other.msg.id === msg.id ||
            (msgEchoId.length > 0 && normalizePendingEchoId(other.msg.id) === msgEchoId)),
      );
      if (idMatched) {
        isOptimisticDuplicate = true;
      } else {
        const matchesPersistedEcho = (x: TurnOutlineSourceMessage): boolean => {
          if (x.turnId < 0 || turnsWithOutput.has(x.turnId)) return false;
          const xRaw = typeof x.text === 'string' ? x.text : '';
          const xExpanded = formatSessionLinkPlainText(xRaw, x.sessionLinks);
          if (rawText.trim().length > 0 && (xRaw === rawText || xExpanded === expandedText)) return true;
          const xQ =
            xExpanded.replace(/\s+/g, ' ').trim() ||
            formatPinnedQuestionSelections(x.selections) ||
            formatPinnedQuestionSelections(x.selectionSummaries) ||
            (typeof x.pinLabel === 'string' ? x.pinLabel.replace(/\s+/g, ' ').trim() : '');
          return question.length > 0 && xQ === question;
        };

        // 跨过同组无进展的 sibling pending，只检查最近一条 turnId >= 0 的持久化提问（不越过其他持久化回合）
        let anchorPos = pos;
        for (let b = e - 1; b >= 0; b--) {
          const cand = entries[b]!;
          if (hasTurnProgressBetween(cand.pos, anchorPos)) break;
          anchorPos = cand.pos;
          if (cand.msg.turnId >= 0) {
            if (!matchedPersistedByText.has(b) && matchesPersistedEcho(cand.msg)) {
              matchedPersistedByText.add(b);
              isOptimisticDuplicate = true;
            }
            break;
          }
        }
        if (!isOptimisticDuplicate) {
          anchorPos = pos;
          for (let f = e + 1; f < entries.length; f++) {
            const cand = entries[f]!;
            if (hasTurnProgressBetween(anchorPos, cand.pos)) break;
            anchorPos = cand.pos;
            if (cand.msg.turnId >= 0) {
              if (!matchedPersistedByText.has(f) && matchesPersistedEcho(cand.msg)) {
                matchedPersistedByText.add(f);
                isOptimisticDuplicate = true;
              }
              break;
            }
          }
        }
      }
    }

    if (!isOptimisticDuplicate) {
      keptEntries.push({ msg, pos, question });
    }
  }

  const turns: TurnOutlineItem[] = [];

  for (let k = 0; k < keptEntries.length; k++) {
    const { msg, pos, question } = keptEntries[k]!;

    const item: TurnOutlineItem = {
      id: msg.id,
      turnIndex: turns.length,
      msgIndex: pos,
      question,
    };
    if (!question) {
      item.imageOnly = true;
      const docs = extractOutlineDocuments(msg);
      if (docs.documentCount !== undefined) item.documentCount = docs.documentCount;
      if (docs.documentNames !== undefined) item.documentNames = docs.documentNames;
    }
    if (includeSummary) {
      let answer = msg.turnId > 0 ? firstText?.get(msg.turnId) : undefined;
      if (!answer) {
        const end = k + 1 < keptEntries.length ? keptEntries[k + 1]!.pos : messages.length;
        for (let i = pos + 1; i < end; i++) {
          const x = messages[i]!;
          if (x.kind === 'text' && typeof x.text === 'string' && x.text.length > 0) {
            answer = x.text;
            break;
          }
        }
      }
      if (answer) {
        const { heading, snippet } = summarizeAnswerText(answer);
        if (heading) item.heading = heading;
        if (snippet) item.snippet = snippet;
      }
    }
    turns.push(item);
  }

  return turns;
}

/** Markdown → 纯文本（回合目录摘要用，剥除围栏代码块、链接语法、列表符与表格竖线）。 */
function plainText(md: string): string {
  return md
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\|/g, ' ')
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstHeading(md: string): string | undefined {
  const m = /^\s{0,3}#{1,3}\s+(.+)$/m.exec(md);
  return m?.[1] ? m[1].replace(/[*_`]/g, '').trim() : undefined;
}
