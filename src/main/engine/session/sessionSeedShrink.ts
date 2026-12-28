import type { AppSettings, EngineEvent, SessionMeta, UnifiedMessage } from '@shared/types';
import { engineManifest } from '@shared/engines';
import { projectHistoryForHandover } from '@shared/raceHandoverProjection';
import { cutText } from '@shared/text';
import { log } from '../../log/logger';
import { throwIfAborted } from '../../util/async';
import { clipSeedToJsonBytes, resolveCompactedHistory, serializeHandoverForEngine } from '../compactionHistory';
import { prepareHandoverDocuments } from '../handoverDocuments';
import {
  dropTailUser,
  estimateSeedTokens,
  forkIdentityForMeta,
  handoverSeedByteBudget,
  handoverSinglePromptByteLimit,
  isCompactionSummaryMessage,
  jsonStringPayloadBytes,
  type SeedStats,
} from '../historySeed';
import type { MessageStore } from '../messageStore';
import { enrichAntigravityUnfinishedSubagentProgress, isUnfinishedSubagentCard } from '../subagentHandoverProgress';
import { stripPriorHistorySeed } from '../sessionRehome';
import { buildInitialContextSeed } from '../systemPromptSeed';
import { planPromptDispatch, type SlashRoute } from '../../slash/slashService';
import type { AntigravityRecoveryOrigin } from '../antigravity/antigravityRecovery';
import { serializeSeedWithSuffixReserve } from './sessionForkHelpers';
import { raceSeedWithInitial } from './raceHandover';
import type { EngineHandoverReceipt, LiveSession } from './sessionTypes';

export interface SeedOriginInjection {
  messageId?: string;
  engineText: string;
  attachments?: string[];
  selections?: Extract<UnifiedMessage, { kind: 'user' }>['selections'];
  sessionLinks?: Extract<UnifiedMessage, { kind: 'user' }>['sessionLinks'];
  sessionLink?: Extract<UnifiedMessage, { kind: 'user' }>['sessionLink'];
  /** 首跳首次 turn.started 后只写一次的逻辑回合号（严格 > 0）。 */
  turnId?: number;
}

export type SeedHistoryForReason =
  | 'no-session'
  | 'empty-scoped'
  | 'already-handover'
  | 'suffix-overflow'
  | 'empty-body'
  | 'idempotent'
  | 'wrote';

export interface SeedHistoryForOptions {
  branchSeed?: 'replace' | 'add';
  replayOriginal?: boolean;
  targetUserMessageId?: string;
  failedTurnId?: number;
  dropPreAnnouncedTail?: boolean;
  syntheticOrigin?: SeedOriginInjection;
}

export interface SeedHistoryForResult {
  wrote: boolean;
  stats?: SeedStats;
  budget?: number;
  reason?: SeedHistoryForReason;
  suffixChars?: number;
}

/** 仅在内存序列化数组中补入/富化缺失的 origin 任务正文（不写 messageStore、不移动索引 0 压缩摘要）。 */
export function injectSyntheticOriginForSeed(
  messages: readonly UnifiedMessage[],
  origin?: SeedOriginInjection,
): UnifiedMessage[] {
  if (!origin || !origin.engineText.trim()) return [...messages];
  if (origin.messageId) {
    const existingIdx = messages.findIndex(
      (m) => m.kind === 'user' && m.id === origin.messageId && !isCompactionSummaryMessage(m),
    );
    if (existingIdx >= 0) {
      const existing = messages[existingIdx] as Extract<UnifiedMessage, { kind: 'user' }>;
      const sameAttachments =
        origin.attachments === undefined ||
        (existing.attachments?.length === origin.attachments.length &&
          existing.attachments.every((a, i) => a === origin.attachments![i]));
      if (existing.text === origin.engineText && sameAttachments) return [...messages];
      const next = [...messages];
      next[existingIdx] = {
        ...existing,
        text: origin.engineText,
        ...(origin.attachments !== undefined ? { attachments: origin.attachments } : {}),
        ...(origin.selections?.length ? { selections: origin.selections } : {}),
        ...(origin.sessionLinks?.length ? { sessionLinks: origin.sessionLinks } : {}),
        ...(origin.sessionLink ? { sessionLink: origin.sessionLink } : {}),
      };
      return next;
    }
  }
  if (typeof origin.turnId !== 'number' || !Number.isInteger(origin.turnId) || origin.turnId <= 0) {
    return [...messages];
  }
  let insertIdx = -1;
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (i === 0 && isCompactionSummaryMessage(m)) continue;
    if (m.id.startsWith('compact-summary-') || m.id.startsWith('compact-ack-')) continue;
    if (m.turnId !== origin.turnId) continue;
    if (m.kind === 'thinking' || m.kind === 'turn_end') continue;
    insertIdx = i;
    break;
  }
  if (insertIdx < 0) return [...messages];
  const anchor = messages[insertIdx]!;
  const synth: Extract<UnifiedMessage, { kind: 'user' }> = {
    kind: 'user',
    id: `origin-synth-${origin.turnId}-${origin.messageId ?? 'anon'}`,
    turnId: origin.turnId,
    text: origin.engineText,
    ...(origin.attachments?.length ? { attachments: origin.attachments } : {}),
    ...(origin.selections?.length ? { selections: origin.selections } : {}),
    ...(origin.sessionLinks?.length ? { sessionLinks: origin.sessionLinks } : {}),
    ...(origin.sessionLink ? { sessionLink: origin.sessionLink } : {}),
    createdAt: Math.max(0, (anchor.createdAt ?? 1) - 1),
  };
  return [...messages.slice(0, insertIdx), synth, ...messages.slice(insertIdx)];
}

/** 判定序列化后的种子是否包含实质历史正文（排除仅有空 `<history>\n\n</history>` 信封的情况）。 */
export function hasHistorySeedBody(seed: string): boolean {
  const open = seed.indexOf('<history>');
  const close = open >= 0 ? seed.lastIndexOf('</history>') : -1;
  if (open < 0 || close < open) return seed.trim().length > 0;
  return seed.slice(open + '<history>'.length, close).trim().length > 0;
}

export interface RunSeedHistoryForHost extends Omit<SeedShrinkHost, 'replaySeedBudgetForSync'> {
  readonly settings: { get: () => AppSettings };
  readonly userDataDir?: string;
}

/** 为会话构建并落盘交接/重播种子（含 origin 注入、dropTailUser、trailingOnly 保留与幂等守卫拆分）。 */
export async function runSeedHistoryFor(
  host: RunSeedHistoryForHost,
  sessionId: string,
  opts: SeedHistoryForOptions | undefined,
  budget: number,
  buildEffective: (
    sessionId: string,
    rawMessages: readonly UnifiedMessage[],
    o?: { skipCompaction?: boolean; syntheticOrigin?: SeedOriginInjection },
  ) => Promise<UnifiedMessage[]>,
): Promise<SeedHistoryForResult> {
  const s = host.sessions.get(sessionId);
  if (!s) return { wrote: false, reason: 'no-session' };
  const sourceMessages =
    typeof host.messageStore?.getHydratedSync === 'function'
      ? host.messageStore.getHydratedSync(sessionId, (m) => isUnfinishedSubagentCard(m))
      : host.getMessages(sessionId);
  const effective = await buildEffective(sessionId, sourceMessages, {
    skipCompaction: Boolean(s.meta.raceHandoverReceipt),
    syntheticOrigin: opts?.syntheticOrigin,
  });
  const hasScopedDropOpts =
    opts?.targetUserMessageId !== undefined ||
    opts?.failedTurnId !== undefined ||
    opts?.dropPreAnnouncedTail === true;
  const scoped = opts?.replayOriginal
    ? dropTailUser(
        effective,
        hasScopedDropOpts
          ? {
              ...(opts?.targetUserMessageId !== undefined ? { targetUserMessageId: opts.targetUserMessageId } : {}),
              ...(opts?.failedTurnId !== undefined ? { failedTurnId: opts.failedTurnId } : {}),
              ...(opts?.dropPreAnnouncedTail ? { dropPreAnnouncedTail: true } : {}),
            }
          : undefined,
      )
    : effective;
  if (scoped.length === 0) return { wrote: false, budget, reason: 'empty-scoped' };
  const seedHistory = (await prepareHandoverDocuments(scoped, new Set())).messages;
  const enrichedHistory = await enrichAntigravityUnfinishedSubagentProgress(
    seedHistory,
    s.meta,
    host.userDataDir,
  );
  // 拆分「旧种子载体（保留 trailingOnly 注记）」与「幂等/交接早退守卫」：
  // 显式 replayOriginal 时绕过 contextSeedIsHandover 与 startsWith 早退，但仍保留尾部工作区注记。
  const previousSeed = s.meta.contextSeed;
  const idempotenceSeed = opts?.replayOriginal !== undefined ? undefined : previousSeed;
  const raceHandover = !!s.meta.raceHandoverReceipt;
  if (idempotenceSeed && s.meta.contextSeedIsHandover) {
    return { wrote: false, budget, reason: 'already-handover' };
  }
  const trailingOnly = raceHandover ? undefined : stripPriorHistorySeed(previousSeed);
  const extraSuffix = raceHandover
    ? buildInitialContextSeed(host.settings.get().engineDefaults, s.meta.engine)
    : trailingOnly;
  const suffixChars = extraSuffix?.length ?? 0;
  const stats = serializeSeedWithSuffixReserve(
    s.meta.engine,
    enrichedHistory,
    budget,
    extraSuffix,
    forkIdentityForMeta(s.meta),
  );
  if (!stats) return { wrote: false, budget, reason: 'suffix-overflow', suffixChars };
  const seed = stats.text;
  if (!hasHistorySeedBody(seed)) return { wrote: false, stats, budget, reason: 'empty-body', suffixChars };
  if (!raceHandover && idempotenceSeed?.startsWith(seed)) {
    return { wrote: false, stats, budget, reason: 'idempotent', suffixChars };
  }
  if (raceHandover) {
    s.meta.contextSeed = raceSeedWithInitial(s.meta, seed, host.settings.get());
    s.meta.contextSeedIsHandover = true;
  } else {
    s.meta.contextSeed = trailingOnly ? `${seed}\n\n${trailingOnly}` : seed;
  }
  if (s.meta.branchSeedTokens !== undefined) {
    const actualSeedTokens = estimateSeedTokens(s.meta.contextSeed);
    s.meta.branchSeedTokens =
      opts?.branchSeed === 'add'
        ? s.meta.branchSeedTokens + actualSeedTokens
        : actualSeedTokens;
    host.usageSeedCache.delete(sessionId);
  }
  if (s.meta.raceHandoverReceipt) {
    s.meta.raceHandoverReceipt = {
      ...s.meta.raceHandoverReceipt,
      channel: 'text',
      turns: Math.max(0, stats.turns - stats.droppedTurns),
      chars: s.meta.contextSeed.length,
      droppedTurns: stats.droppedTurns,
      truncated: stats.truncated,
      droppedToolOutputs: stats.droppedToolOutputs,
      keptToolOutputs: stats.keptToolOutputs,
      keptSubagentOutputs: stats.keptSubagentOutputs,
      compactedDiffOutputs: stats.compactedDiffOutputs > 0 ? stats.compactedDiffOutputs : undefined,
      pending: true,
    };
    host.forward(sessionId, { type: 'session.meta', patch: { raceHandoverReceipt: s.meta.raceHandoverReceipt } });
  }
  host.persistMetas();
  return { wrote: true, stats, budget, reason: 'wrote', suffixChars };
}

/** 供 prompt 最终组帧收窄种子时结构化重建完整帧（零 indexOf 猜锚）。 */
export function buildSeededPromptFrame(params: {
  engine: SessionMeta['engine'];
  nextSeed: string;
  initialRoute: SlashRoute | null;
  text: string;
  expandedEngineBase: string;
  nativeSlash: boolean;
  docSuffix: string;
  computeFacts: (seed: string | undefined) => string | undefined;
  attachLinks: (body: string, trail: boolean) => string;
  expandLinks: (raw: string) => string;
  wrapFacts: (body: string, facts: string | undefined) => string;
  wrapIdentity?: (body: string, nextSeed: string, seedAttached: boolean) => string;
  wrapReadOnly: (body: string) => string;
}): string {
  const { engine, nextSeed, initialRoute, text, expandedEngineBase, nativeSlash, docSuffix } = params;
  const planned = planPromptDispatch({
    engine,
    seed: nextSeed || undefined,
    route: initialRoute,
    text: initialRoute ? text : expandedEngineBase,
    nativeSlash,
  });
  const suppressPrefix = nativeSlash && !planned.expanded;
  const nextFacts = suppressPrefix ? undefined : params.computeFacts(nextSeed || undefined);
  const rawBody = planned.route
    ? planned.engineText
    : params.attachLinks(
        initialRoute ? params.expandLinks(planned.engineText) : planned.engineText,
        suppressPrefix,
      );
  const withDocs = docSuffix && !planned.route ? `${rawBody}${docSuffix}` : rawBody;
  const withIdentity =
    !suppressPrefix && params.wrapIdentity ? params.wrapIdentity(withDocs, nextSeed, planned.seedAttached) : withDocs;
  return params.wrapReadOnly(params.wrapFacts(withIdentity, nextFacts));
}

/** 合并单次文档提取结果到带种子的 engineText，避免对 seeded/unseeded 文本双倍解析 PDF/docx。 */
export function mergeUnseededDocumentResult(
  unseededEngineText: string,
  seededEngineText: string,
  prepared: { text: string; attachments?: string[] } | null,
  fallbackAttachments: string[] | undefined,
): {
  originText: string;
  docSuffix: string;
  engineText: string;
  attachments: string[] | undefined;
  seedDropped: boolean;
} {
  if (!prepared) {
    return {
      originText: unseededEngineText,
      docSuffix: '',
      engineText: seededEngineText,
      attachments: fallbackAttachments,
      seedDropped: false,
    };
  }
  if (!unseededEngineText.trim()) {
    // enrichTextWithDocuments 会过滤纯空白正文，显式补 \n\n 分隔符以保住 seededEngineText 中的历史种子。
    const docSuffix = prepared.text ? `\n\n${prepared.text}` : '';
    return {
      originText: prepared.text,
      docSuffix,
      engineText: `${seededEngineText}${docSuffix}`,
      attachments: prepared.attachments,
      seedDropped: false,
    };
  }
  if (prepared.text.startsWith(unseededEngineText)) {
    const docSuffix = prepared.text.slice(unseededEngineText.length);
    return {
      originText: prepared.text,
      docSuffix,
      engineText: `${seededEngineText}${docSuffix}`,
      attachments: prepared.attachments,
      seedDropped: false,
    };
  }
  return {
    originText: prepared.text,
    docSuffix: '',
    engineText: prepared.text,
    attachments: prepared.attachments,
    seedDropped: true,
  };
}

export interface SeedShrinkHost {
  readonly sessions: Map<string, LiveSession>;
  readonly messageStore?: Partial<Pick<MessageStore, 'getHydratedSync'>>;
  readonly handoverReceipts: Map<string, EngineHandoverReceipt>;
  readonly usageSeedCache: Map<string, unknown>;
  readonly lastUsageSnapshot: Map<string, { used: number; size: number }>;
  getMessages: (sessionId: string) => UnifiedMessage[];
  replaySeedBudgetForSync: (sessionId: string) => number;
  persistMetas: () => void;
  persistMetasNow?: () => Promise<void>;
  forward: (sessionId: string, event: EngineEvent) => void;
  currentSeedOrigin?: (sessionId: string) => AntigravityRecoveryOrigin | undefined;
}

export type SeedAbortable = <T>(signal: AbortSignal, promise: Promise<T>) => Promise<T>;

export interface SeedShrinkDetail {
  seedChars: number;
  budget?: number;
  seedBytes?: number;
  maxJsonBytes?: number;
  maxChars?: number;
}

/** 字符上限存量种子硬截断兜底（保留 `<history>` 标记与结尾 closer，不超 maxChars）。 */
function clipSeedToCharLimit(seed: string, maxChars: number): string {
  if (!seed || maxChars <= 0) return '';
  if (seed.length <= maxChars) return seed;
  const closeIdx = seed.lastIndexOf('</history>');
  const closer = closeIdx >= 0 ? seed.slice(closeIdx) : '</history>';
  if (closer.length >= maxChars) return '';
  const head = cutText(seed, Math.max(0, maxChars - closer.length));
  if (head.includes('<history>')) return `${head}${closer}`;
  return '';
}

/** 回写收窄后的 contextSeed，并同步调整 branchSeedTokens、水位快照与落盘（契约 849 / 850）。 */
export async function applyShrunkSeed(
  host: SeedShrinkHost,
  s: { meta: SessionMeta },
  nextSeed: string,
  reason: 'window' | 'frame-limit',
  detail: SeedShrinkDetail,
): Promise<void> {
  const prevSeed = s.meta.contextSeed ?? '';
  const prevSeedTokens = estimateSeedTokens(prevSeed);
  const prevSeedChars = prevSeed.length;
  s.meta.contextSeed = nextSeed || undefined;
  if (s.meta.branchSeedTokens !== undefined) {
    const prevBranch = s.meta.branchSeedTokens;
    // 兼容升级前按 1:1 字符数落盘的旧 branchSeedTokens：避免把 `prevSeedChars - prevSeedTokens` 误当原生增量；
    // 同时保留 imported-unverified 等无 engineSessionId 但携带原生 E+S 上界的 E 部分（不乐观下调）。
    const basePrevSeed = prevBranch === prevSeedChars ? prevSeedChars : prevSeedTokens;
    const nativePart = Math.max(0, prevBranch - basePrevSeed);
    s.meta.branchSeedTokens = nativePart + estimateSeedTokens(nextSeed);
    host.usageSeedCache.delete(s.meta.id);
    const snap = host.lastUsageSnapshot.get(s.meta.id);
    if (snap && snap.used === prevBranch) {
      const size = s.meta.contextWindow && s.meta.contextWindow > 0 ? s.meta.contextWindow : snap.size;
      host.lastUsageSnapshot.set(s.meta.id, { used: s.meta.branchSeedTokens, size });
      if (size > 0) {
        host.forward(s.meta.id, {
          type: 'usage.update',
          used: s.meta.branchSeedTokens,
          size,
          origin: 'resume-seed',
        });
      }
    }
  }
  log.warn(
    'session',
    reason === 'frame-limit'
      ? 'contextSeed exceeds engine single-frame byte limit — regenerating narrower'
      : 'contextSeed exceeds current window budget — regenerating narrower',
    { sessionId: s.meta.id, ...detail },
  );
  if (reason === 'frame-limit' && host.persistMetasNow) {
    await host.persistMetasNow();
  } else {
    host.persistMetas();
  }
}

/** 按字符预算与可选 UTF-8 JSON 字节上限重新序列化收窄后的历史种子；无消息源时直接对存量种子硬截断。 */
export async function buildShrunkSeed(
  host: SeedShrinkHost,
  s: { meta: SessionMeta },
  signal: AbortSignal,
  abortable: SeedAbortable,
  budgetChars: number,
  maxJsonBytes?: number,
  syntheticOrigin?: AntigravityRecoveryOrigin,
): Promise<string> {
  const shrinkSource =
    typeof host.messageStore?.getHydratedSync === 'function'
      ? host.messageStore.getHydratedSync(s.meta.id, (m) => isUnfinishedSubagentCard(m))
      : host.getMessages(s.meta.id);
  const compactedSource =
    shrinkSource.length > 0 && !s.meta.raceHandoverReceipt
      ? (await abortable(signal, resolveCompactedHistory(s.meta, shrinkSource, (sid) => host.sessions.get(sid)?.meta))).messages
      : shrinkSource;
  const effectiveSource = projectHistoryForHandover(
    injectSyntheticOriginForSeed(compactedSource, syntheticOrigin ?? host.currentSeedOrigin?.(s.meta.id)),
  );
  const shrunkHistory = (await abortable(signal, prepareHandoverDocuments(effectiveSource, new Set()))).messages;
  throwIfAborted(signal);
  if (shrunkHistory.length > 0) {
    const forkIdentity = forkIdentityForMeta(s.meta);
    const shrunk = serializeHandoverForEngine(
      s.meta.engine,
      shrunkHistory,
      budgetChars,
      maxJsonBytes !== undefined || forkIdentity
        ? {
            ...(maxJsonBytes !== undefined ? { maxJsonBytes } : {}),
            ...(forkIdentity ? { forkIdentity } : {}),
          }
        : undefined,
    );
    if (shrunk.text) return shrunk.text;
  }
  if (!s.meta.contextSeed) return '';
  if (maxJsonBytes !== undefined) return clipSeedToJsonBytes(s.meta.contextSeed, maxJsonBytes);
  return clipSeedToCharLimit(s.meta.contextSeed, budgetChars);
}

/** 区分「逻辑窗口预算」与「引擎物理单帧 UTF-8 字节硬限」：物理超限时即使 contextSeedIsHandover 也允许自愈收窄。 */
export async function shrinkContextSeedIfNeeded(
  host: SeedShrinkHost,
  s: { meta: SessionMeta },
  signal: AbortSignal,
  abortable: SeedAbortable,
): Promise<void> {
  if (!s.meta.contextSeed) return;
  const seedByteBudget = handoverSeedByteBudget(s.meta.engine);
  const currentBytes = seedByteBudget !== undefined ? jsonStringPayloadBytes(s.meta.contextSeed) : 0;
  const overPhysicalFrame = seedByteBudget !== undefined && currentBytes > seedByteBudget;
  if (!overPhysicalFrame) {
    if (host.handoverReceipts.has(s.meta.id) || s.meta.contextSeedIsHandover === true) return;
    const budgetNow = host.replaySeedBudgetForSync(s.meta.id);
    if (s.meta.contextSeed.length <= budgetNow) return;
    const nextSeed = await buildShrunkSeed(host, s, signal, abortable, budgetNow);
    await applyShrunkSeed(host, s, nextSeed, 'window', {
      seedChars: s.meta.contextSeed.length,
      budget: budgetNow,
    });
    return;
  }
  const budgetNow = host.replaySeedBudgetForSync(s.meta.id);
  const prevChars = s.meta.contextSeed.length;
  const nextSeed = await buildShrunkSeed(host, s, signal, abortable, budgetNow, seedByteBudget);
  await applyShrunkSeed(host, s, nextSeed, 'frame-limit', {
    seedChars: prevChars,
    seedBytes: currentBytes,
    maxJsonBytes: seedByteBudget,
  });
}

/** 最终组帧前（已拼接 workspaceFacts / 只读约束 / 附件注记 / 用户提问）复核单帧字节上限与字符硬限，超限时二次收窄种子。 */
export async function clampPromptSeedToFrameLimit(params: {
  host: SeedShrinkHost;
  session: { meta: SessionMeta };
  signal: AbortSignal;
  abortable: SeedAbortable;
  engineText: string;
  seedAttached: boolean;
  attachments: readonly string[] | undefined;
  rebuildFrame?: (nextSeed: string) => string | undefined;
}): Promise<{ engineText: string; seedAttached: boolean }> {
  const { host, session: s, signal, abortable, attachments, rebuildFrame } = params;
  let { engineText, seedAttached } = params;
  if (!seedAttached || !s.meta.contextSeed) {
    return { engineText, seedAttached };
  }
  let currentSeed = s.meta.contextSeed;
  const origSeedChars = currentSeed.length;
  const applyReplacedFrame = (anchorSeed: string, nextSeed: string): string => {
    if (rebuildFrame) {
      const rebuilt = rebuildFrame(nextSeed);
      if (rebuilt === undefined) {
        throw new Error('Failed to structurally rebuild prompt frame while shrinking contextSeed');
      }
      return rebuilt;
    }
    const seedIdx = engineText.lastIndexOf(anchorSeed);
    if (seedIdx < 0) {
      throw new Error('contextSeed anchor missing from prompt frame; refusing to mutate contextSeed meta');
    }
    const after = engineText.slice(seedIdx + anchorSeed.length);
    const strippedAfter = !nextSeed ? after.replace(/^\n\n/, '') : after;
    return `${engineText.slice(0, seedIdx)}${nextSeed}${strippedAfter}`;
  };

  const MAX_SHRINK_ROUNDS = 4;
  const rawByteLimit = handoverSinglePromptByteLimit(s.meta.engine);
  if (rawByteLimit !== undefined && seedAttached && currentSeed) {
    const attNoteBytes = (attachments ?? []).reduce(
      (sum, p) => sum + jsonStringPayloadBytes(`\n[附件] ${p}`),
      0,
    );
    const frameEnvelopeBytes = 4096;
    const measureBytes = (txt: string) => jsonStringPayloadBytes(txt) + attNoteBytes + frameEnvelopeBytes;
    const origSeedBytes = jsonStringPayloadBytes(currentSeed);
    let lastMaxJsonBytes = origSeedBytes;
    let shrank = false;
    for (let round = 0; round < MAX_SHRINK_ROUNDS; round += 1) {
      const estimatedFrameBytes = measureBytes(engineText);
      if (estimatedFrameBytes <= rawByteLimit) break;
      const curSeedBytes = jsonStringPayloadBytes(currentSeed);
      const availableSeedBytes =
        round === MAX_SHRINK_ROUNDS - 1
          ? 0
          : Math.max(0, curSeedBytes - (estimatedFrameBytes - rawByteLimit) - 256);
      lastMaxJsonBytes = availableSeedBytes;
      const budgetNow = host.replaySeedBudgetForSync(s.meta.id);
      const nextSeed =
        availableSeedBytes > 0
          ? await buildShrunkSeed(host, s, signal, abortable, budgetNow, availableSeedBytes)
          : '';
      // 收窄结果可能让 workspaceFacts 从无到有导致真实整帧重新膨胀，必须在每轮以重建后整帧复测。
      const candidateSeed = nextSeed && jsonStringPayloadBytes(nextSeed) <= availableSeedBytes ? nextSeed : '';
      const nextFrame = applyReplacedFrame(currentSeed, candidateSeed);
      engineText = nextFrame;
      currentSeed = candidateSeed;
      shrank = true;
      if (!currentSeed) {
        seedAttached = false;
        break;
      }
    }
    if (shrank) {
      if (seedAttached && measureBytes(engineText) > rawByteLimit) {
        engineText = applyReplacedFrame(currentSeed, '');
        currentSeed = '';
        seedAttached = false;
        lastMaxJsonBytes = 0;
      }
      await applyShrunkSeed(host, s, currentSeed, 'frame-limit', {
        seedChars: origSeedChars,
        seedBytes: origSeedBytes,
        maxJsonBytes: lastMaxJsonBytes,
      });
    }
  }

  // 字符硬限（Antigravity 57,600 / ACP 32,000）：仅约束仍附着 seed 的帧；
  // 非 seed 正文本身超限时退化为清空 seed、按普通大 prompt 放行（不全局拒绝/截断用户正文）。
  const charLimit = engineManifest(s.meta.engine)?.handoverSinglePromptLimit;
  if (charLimit !== undefined && seedAttached && currentSeed) {
    let lastMaxChars = currentSeed.length;
    let shrank = false;
    for (let round = 0; round < MAX_SHRINK_ROUNDS; round += 1) {
      if (engineText.length <= charLimit) break;
      const availableSeedChars =
        round === MAX_SHRINK_ROUNDS - 1
          ? 0
          : Math.max(0, currentSeed.length - (engineText.length - charLimit));
      lastMaxChars = availableSeedChars;
      const nextSeed =
        availableSeedChars > 0
          ? await buildShrunkSeed(host, s, signal, abortable, availableSeedChars)
          : '';
      const boundedSeed = nextSeed && nextSeed.length <= availableSeedChars ? nextSeed : '';
      // 重建后若 workspaceFacts 等动态段重新膨胀，下一轮会继续收窄直至合规或退化清空 seed。
      const nextFrame = applyReplacedFrame(currentSeed, boundedSeed);
      engineText = nextFrame;
      currentSeed = boundedSeed;
      shrank = true;
      if (!currentSeed) {
        seedAttached = false;
        break;
      }
    }
    if (shrank) {
      if (seedAttached && engineText.length > charLimit) {
        engineText = applyReplacedFrame(currentSeed, '');
        currentSeed = '';
        seedAttached = false;
        lastMaxChars = 0;
      }
      await applyShrunkSeed(host, s, currentSeed, 'frame-limit', {
        seedChars: origSeedChars,
        maxChars: lastMaxChars,
      });
    }
  }
  return { engineText, seedAttached };
}
