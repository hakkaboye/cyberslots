/**
 * TurnStats — 桌面回合结束统计行（↑上行/缓存% · ↓下行 · t/s · 用时 · 费用 + 复制与回答信息卡）。
 * 从 MessageItem.tsx 抽出至 stream/leaves/（设计 §3.5 宿主叶子），核心派生复用 `@shared/turnStatsViewModel`。
 */

import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { antigravityAccountPoolSupported, mergeAntigravityCatalogModels } from '@shared/antigravity';
import { Check, ClipboardCheck, Copy } from 'lucide-react';

import { modelDisplayLabel } from '@shared/engineModelCatalog';
import { effortLabel, fmtElapsed } from '@shared/format';
import { getTurnConclusion, isUserStoppedTurn } from '@shared/turnFold';
import { deriveTurnStatsViewModel } from '@shared/turnStatsViewModel';
import type { TurnUsageCost, UnifiedMessage } from '@shared/types';
import { resolveCodexCatalogForSession } from '@shared/codexProvider';
import type { TurnMetrics } from '@shared/usageSummary';
import { resolveEffectiveEffort } from '../../../effort';
import { useCopyFeedback } from '../../../hooks/useCopyFeedback';
import { useT } from '../../../i18n';
import { antigravityModelsForSession } from '../../../store/antigravityCatalogLoader';
import { useChatStore } from '../../../store/chatStore';
import { useSessionPageStore } from '../../../store/chatStorePageState';
import { showToast } from '../../../store/toastStore';
import { useEngineConfigsSnapshot } from '../../../store/engineConfigsSnapshot';
import { useBootstrapDisplayLabel } from '../../../store/bootstrapDisplayClient';
import {
  EMPTY_ANTIGRAVITY_MODELS,
  EMPTY_CODEX_CATALOG,
  EMPTY_KIMI_MODELS,
  EMPTY_PI_MODELS,
  useEngineLabelsContext,
  useSessionEffortContext,
  useSessionMetaContext,
} from '../MessageContexts';
import { Tip } from '../../Tip';
import { TurnChangesPopover } from './TurnChangesPopover';
import { TurnInfoPopover } from './TurnInfoPopover';

const RESIZE_THROTTLE_MS = 200;

const DEFAULT_GAP_PX = 6;
const DEFAULT_DOT_PX = 7;
/** 换行后与图标按钮 `p-0.5`（2px）墨迹左缘对齐。 */
const WRAPPED_STATS_INDENT_PX = 2;

type WrapLayout = {
  key: string;
  wrapped: boolean;
  rows: number[][];
};

function measureElementWidth(el: HTMLElement): number {
  const rectW = el.getBoundingClientRect().width;
  return rectW > 0 ? rectW : el.offsetWidth;
}

function wrapLayoutsEqual(a: WrapLayout, b: WrapLayout): boolean {
  if (a.key !== b.key || a.wrapped !== b.wrapped || a.rows.length !== b.rows.length) return false;
  for (let i = 0; i < a.rows.length; i++) {
    const ra = a.rows[i]!;
    const rb = b.rows[i]!;
    if (ra.length !== rb.length) return false;
    for (let j = 0; j < ra.length; j++) {
      if (ra[j] !== rb[j]) return false;
    }
  }
  return true;
}

/** 将统计项按行内可用宽度贪心折行（单项 `whitespace-nowrap` 不内部断行，且不留行首/行尾悬空 `·`）。 */
function packStatRows(itemWidths: readonly number[], lineAvail: number, sepW: number): number[][] {
  const rows: number[][] = [];
  let current: number[] = [];
  let currentW = 0;
  for (let i = 0; i < itemWidths.length; i++) {
    const w = itemWidths[i]!;
    if (current.length === 0) {
      current.push(i);
      currentW = w;
    } else if (currentW + sepW + w <= lineAvail + 0.5) {
      current.push(i);
      currentW += sepW + w;
    } else {
      rows.push(current);
      current = [i];
      currentW = w;
    }
  }
  if (current.length > 0) rows.push(current);
  return rows;
}

/** 回合结束统计行（取代分隔线）：↑上行（缓存比例） · ↓下行 · tts · 用时 · 费用。
 *  复制按钮是纯图标，在统计行行首常驻显示。
 *  字符数估算（approx，kimi ACP 降级）不展示 token 数，只留用时。 */
export function TurnStats({
  msg,
  sessionId,
  conclusionText,
  turnCost,
  turnMetrics,
  promptMessageId,
}: {
  msg: Extract<UnifiedMessage, { kind: 'turn_end' }>;
  sessionId: string;
  conclusionText: string;
  /** 该统计行的估算费用（主进程按当前费率表计算；未匹配时缺省）。 */
  turnCost?: TurnUsageCost;
  /** 单回合过程指标（API 调用 / LLM 时间 / 工具调用与耗时；缺省 = 不渲染新 4 行）。 */
  turnMetrics?: TurnMetrics;
  /** 主会话 work 模式下该 turn_end 对应的首个用户提问 ID（懒加载本轮文件变更用）。 */
  promptMessageId?: string;
}): JSX.Element | null {
  const t = useT();
  const metaCtx = useSessionMetaContext(sessionId);
  const labelsCtx = useEngineLabelsContext();
  const effortCtx = useSessionEffortContext(sessionId);

  const storeMeta = useChatStore((s) => (metaCtx.provided ? undefined : s.sessions.find((m) => m.id === sessionId)));
  const storeModels = useChatStore((s) => (metaCtx.provided ? undefined : s.ui[sessionId]?.models));
  const storeEffort = useChatStore((s) => (effortCtx.provided ? undefined : s.efforts[sessionId]));
  const storeThinking = useChatStore((s) => (effortCtx.provided ? undefined : s.ui[sessionId]?.thinking));
  const storeCodexCatalog = useChatStore((s) => (labelsCtx.provided ? undefined : s.codexCatalog));
  const storeCodexDefaultEffort = useChatStore((s) => (labelsCtx.provided ? undefined : s.codexDefaultEffort));
  const storeOpencodeCatalog = useChatStore((s) => (labelsCtx.provided ? undefined : s.opencodeCatalog));
  const storeOmpCatalog = useChatStore((s) => (labelsCtx.provided ? undefined : s.ompCatalog));
  const storeDshCatalog = useChatStore((s) => (labelsCtx.provided ? undefined : s.dshCatalog));
  const storePiModels = useChatStore((s) => (labelsCtx.provided ? undefined : s.piModels));
  const storeAgyPoolModels = useChatStore((s) => (labelsCtx.provided ? undefined : s.antigravityModels));
  const storeKimiModels = useChatStore((s) => (labelsCtx.provided ? undefined : s.kimiModels));
  const storeClaudeLabels = useChatStore((s) => (labelsCtx.provided ? undefined : s.claudeModelLabels));
  const storeLang = useChatStore((s) => (labelsCtx.provided ? undefined : (s.settings?.language ?? 'zh')));

  const engine = metaCtx.provided ? metaCtx.engine : storeMeta?.engine;
  const sessionModelId = metaCtx.provided ? metaCtx.modelId : storeMeta?.modelId;
  const sessionAgySlot = metaCtx.provided ? metaCtx.antigravityAccountSlot : storeMeta?.antigravityAccountSlot;
  const storeAgySlotModels = useChatStore((s) =>
    metaCtx.provided ? EMPTY_ANTIGRAVITY_MODELS : antigravityModelsForSession(s, sessionAgySlot),
  );
  const sessionModels = metaCtx.provided ? metaCtx.models : storeModels;
  const sessionEffort = effortCtx.provided ? effortCtx.effort : storeEffort;
  const globalCodexCatalog = (labelsCtx.provided ? labelsCtx.codexCatalog : storeCodexCatalog) ?? EMPTY_CODEX_CATALOG;
  const globalCodexDefaultEffort = labelsCtx.provided ? labelsCtx.codexDefaultEffort : storeCodexDefaultEffort;
  const codexProviderCatalogs = useChatStore((s) => s.codexProviderCatalogs);
  const codexSnap = useEngineConfigsSnapshot()?.codex;
  const codexProviderId = metaCtx.provided ? metaCtx.codexProviderId : storeMeta?.codexProviderId;
  const sessionCodex = resolveCodexCatalogForSession({
    engine,
    sessionProviderId: codexProviderId,
    codexSnap,
    codexProviderCatalogs,
    globalCatalog: globalCodexCatalog,
    globalDefaultEffort: globalCodexDefaultEffort,
  });
  const codexCatalog = sessionCodex.catalog;
  const codexDefaultEffort = sessionCodex.defaultEffort;
  const opencodeCatalog = labelsCtx.provided ? labelsCtx.opencodeCatalog : storeOpencodeCatalog;
  const ompCatalog = labelsCtx.provided ? labelsCtx.ompCatalog : storeOmpCatalog;
  const dshCatalog = labelsCtx.provided ? labelsCtx.dshCatalog : storeDshCatalog;
  const piModels = (labelsCtx.provided ? labelsCtx.piModels : storePiModels) ?? EMPTY_PI_MODELS;
  const agySlotModels = metaCtx.provided
    ? (metaCtx.agySlotModels ?? EMPTY_ANTIGRAVITY_MODELS)
    : storeAgySlotModels;
  const agyPoolModels = labelsCtx.provided ? (labelsCtx.antigravityModels ?? EMPTY_ANTIGRAVITY_MODELS) : storeAgyPoolModels;
  const agyLabelModels = useMemo(
    () =>
      antigravityAccountPoolSupported(msg.engine ?? engine)
        ? mergeAntigravityCatalogModels(agySlotModels, agyPoolModels)
        : agySlotModels,
    [msg.engine, engine, agySlotModels, agyPoolModels],
  );
  const ompThinking = effortCtx.provided ? effortCtx.thinking : storeThinking;
  const kimiModels = (labelsCtx.provided ? labelsCtx.kimiModels : storeKimiModels) ?? EMPTY_KIMI_MODELS;
  const claudeLabels = labelsCtx.provided ? labelsCtx.claudeModelLabels : storeClaudeLabels;
  const lang = labelsCtx.provided ? (labelsCtx.lang ?? 'zh') : (storeLang ?? 'zh');
  // 两个独立反馈态（正文 / 结论）用 key 区分，不再各声明一个 useState。
  const { isCopied, copy: copyText } = useCopyFeedback();
  const containerRef = useRef<HTMLDivElement>(null);
  const prefixRef = useRef<HTMLDivElement>(null);
  const statsRef = useRef<HTMLSpanElement>(null);
  const dotWidthRef = useRef(0);
  const [layout, setLayout] = useState<WrapLayout>({ key: '', wrapped: false, rows: [] });

  // omp 透传 API 原始语义归一、kimi approx 隐藏策略、t/s 与 tooltip 口径收敛到 @shared/turnStatsViewModel。
  const { inlineParts: parts, hintKind } = deriveTurnStatsViewModel({
    usage: msg.usage,
    engine,
    durationMs: msg.durationMs,
    outputDurationMs: msg.outputDurationMs,
    apiDurationMs: msg.apiDurationMs,
    stopReason: msg.stopReason,
    turnCost,
    stoppedLabel: t('msgStopped'),
    formatDuration: fmtElapsed,
    includeCostInInline: true,
    allowApproxContext: true,
  });

  const stopped = isUserStoppedTurn(msg.stopReason);
  const stoppedText = stopped && parts[0] === t('msgStopped') ? parts[0] : undefined;
  const statsParts = stoppedText ? parts.slice(1) : parts;
  const statsKey = `${stoppedText ?? ''}\0${statsParts.join('\0')}`;
  const hasStats = statsParts.length > 0;
  // 顶层无条件 Hook（契约 hooks-guard）：仅在存在分页延迟占位或缺失内联结论且消息条数变化时检查，60Hz 流式零扫描。
  const omittedIds = useSessionPageStore((s) => s.pages[sessionId]?.omittedMessageIds);
  const msgCountWhenNoConclusion = useChatStore((s) =>
    conclusionText ? 0 : (s.ui[sessionId]?.messages.length ?? 0),
  );
  const hasDeferredDeliveryText = useMemo(() => {
    if (!(omittedIds && omittedIds.length > 0) && (Boolean(conclusionText) || msgCountWhenNoConclusion === 0)) {
      return false;
    }
    return (useChatStore.getState().ui[sessionId]?.messages ?? []).some(
      (m) =>
        m.kind === 'text' &&
        m.turnId === msg.turnId &&
        !m.planDoc &&
        m.bodyRef?.kind === 'sidecar-blob',
    );
  }, [conclusionText, msg.turnId, msgCountWhenNoConclusion, omittedIds, sessionId]);
  const canCopyConclusion = Boolean(conclusionText) || hasDeferredDeliveryText;
  const hasConclusion = canCopyConclusion;
  const hasTurnChanges = Boolean(promptMessageId);
  const rendered = parts.length > 0 || Boolean(turnMetrics) || hasTurnChanges;
  const infoEngine = msg.engine ?? engine;
  const infoModelId = msg.modelId ?? sessionModelId ?? '';
  const infoAgySlot =
    antigravityAccountPoolSupported(infoEngine) && sessionAgySlot !== undefined
      ? `#account-${sessionAgySlot}`
      : undefined;
  const bootstrapFallbackLabel = useBootstrapDisplayLabel(infoEngine, infoModelId, labelsCtx.cliPaths, infoAgySlot);

  useLayoutEffect(() => {
    if (!rendered || !hasStats) return;
    const check = (): void => {
      const container = containerRef.current;
      const prefix = prefixRef.current;
      const statsEl = statsRef.current;
      if (!container || !prefix || !statsEl) return;
      const available = container.clientWidth;
      if (available <= 0) return;

      const itemNodes = statsEl.querySelectorAll<HTMLElement>('[data-stat-item]');
      if (itemNodes.length !== statsParts.length) return;

      const rowEl = statsEl.querySelector<HTMLElement>('[data-stat-row]') ?? statsEl;
      const rawGap = Number.parseFloat(getComputedStyle(rowEl).columnGap);
      const gap = Number.isFinite(rawGap) && rawGap > 0 ? rawGap : DEFAULT_GAP_PX;
      const dotNode = statsEl.querySelector<HTMLElement>('[data-stat-sep]');
      const measuredDot = dotNode ? measureElementWidth(dotNode) : 0;
      if (measuredDot > 0) dotWidthRef.current = measuredDot;
      const dotW = measuredDot > 0 ? measuredDot : dotWidthRef.current || DEFAULT_DOT_PX;
      const sepW = gap * 2 + dotW;

      const prefixW = measureElementWidth(prefix);
      const itemWidths: number[] = [];
      let statsSingleW = 0;
      for (let i = 0; i < itemNodes.length; i++) {
        const w = measureElementWidth(itemNodes[i]!);
        itemWidths.push(w);
        statsSingleW += w;
      }
      if (itemWidths.length > 1) {
        statsSingleW += (itemWidths.length - 1) * sepW;
      }

      const bridgeW = stoppedText ? sepW : gap;
      const shouldWrap = prefixW + bridgeW + statsSingleW > available + 0.5;
      const next: WrapLayout = shouldWrap
        ? {
            key: statsKey,
            wrapped: true,
            rows: packStatRows(itemWidths, Math.max(0, available - WRAPPED_STATS_INDENT_PX), sepW),
          }
        : {
            key: statsKey,
            wrapped: false,
            rows: [itemWidths.map((_, i) => i)],
          };
      setLayout((prev) => (wrapLayoutsEqual(prev, next) ? prev : next));
    };

    let lastCheckAt = Number.NEGATIVE_INFINITY;
    let lastMeasuredWidth = 0;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const runCheck = (): void => {
      const w = containerRef.current?.clientWidth ?? 0;
      if (w > 0) {
        lastMeasuredWidth = w;
        lastCheckAt = Date.now();
      }
      check();
    };

    runCheck();

    const scheduleCheck = (): void => {
      const w = containerRef.current?.clientWidth ?? 0;
      if (w > 0 && w === lastMeasuredWidth) return;
      const now = Date.now();
      // leading + trailing 节流（契约 706③ + 800）：首帧有效宽度与窗外首次变化立即响应，窗内连续拖拽合并至尾沿。
      if ((lastMeasuredWidth === 0 && w > 0) || now - lastCheckAt >= RESIZE_THROTTLE_MS) {
        if (resizeTimer !== undefined) {
          clearTimeout(resizeTimer);
          resizeTimer = undefined;
        }
        runCheck();
        return;
      }
      if (resizeTimer !== undefined) return;
      resizeTimer = setTimeout(() => {
        resizeTimer = undefined;
        runCheck();
      }, Math.min(RESIZE_THROTTLE_MS, Math.max(0, RESIZE_THROTTLE_MS - (now - lastCheckAt))));
    };
    if (typeof ResizeObserver !== 'undefined' && containerRef.current) {
      const ro = new ResizeObserver(scheduleCheck);
      ro.observe(containerRef.current);
      return () => {
        ro.disconnect();
        if (resizeTimer !== undefined) clearTimeout(resizeTimer);
      };
    }
    window.addEventListener('resize', scheduleCheck);
    return () => {
      window.removeEventListener('resize', scheduleCheck);
      if (resizeTimer !== undefined) clearTimeout(resizeTimer);
    };
  }, [rendered, hasStats, hasConclusion, hasTurnChanges, statsKey, stoppedText, statsParts.length]);

  // 行内统计为空但仍有单回合指标时照常渲染：ⓘ 信息卡是这些指标的唯一入口，
  // 早退会让「无 token / 无用时 / 无费用」的回合（如 kimi ACP 近似行）看不到 tip。
  if (!rendered) return null;
  // 统计行 tooltip：↑ 段两种口径易误读（累计上行+缓存命中率 vs 上下文占用），
  // 悬浮说明消除歧义（2026-08-13 用户实测把缓存率当成上下文占用百分比）。
  const statsTitle =
    hintKind === 'tokens'
      ? t('turnStatsHintTokens')
      : hintKind === 'ctx'
        ? t('turnStatsHintCtx')
        : undefined;

  // 回合快照优先（turn_end 创建时盖章），旧消息回退会话当前引擎/模型/思考深度；
  // 目录尚未水合且回落原始 slug 时，仅用于展示层尝试 Display-Only 兜底名（绝不进入模型选项）。
  const resolvedInfoModel = modelDisplayLabel(infoEngine, infoModelId, {
    codexCatalog,
    ompCatalog,
    opencodeCatalog,
    dshCatalog,
    piModels,
    antigravityModels: agyLabelModels,
    kimiCatalog: sessionModels?.catalog,
    kimiModels,
    claudeLabels,
    lang,
  });
  const infoModel =
    resolvedInfoModel === infoModelId && bootstrapFallbackLabel ? bootstrapFallbackLabel : resolvedInfoModel;
  // 思考深度回退：按会话当前状态重算生效档（与 EffortPicker/sendPromptTo 同一解析）。
  const currentEffort = resolveEffectiveEffort({
    engine: infoEngine,
    override: sessionEffort,
    activeModel: sessionModels?.current || sessionModels?.available[0] || infoModelId || '',
    kimiModels,
    kimiCatalog: sessionModels?.catalog,
    codexCatalog,
    codexDefaultEffort,
    codexCatalogReady: sessionCodex.catalogReady,
    opencodeCatalog,
    ompCatalog,
    dshCatalog,
    piModels,
    antigravityModels: agySlotModels,
    ompThinking,
  });
  // explicit=false（opencode 未显选且目录无默认档）→ 不展示具体档，与发送侧一致。
  const infoEffort = msg.effort ?? (currentEffort?.explicit ? currentEffort.value : undefined);

  const hydrateTurnTexts = async (
    msgs: readonly UnifiedMessage[],
    onlyDelivery: boolean,
  ): Promise<{ ok: boolean; text: string }> => {
    const fetchBody = window.cyberslots?.sessionMessageBodyGet;
    const targetTexts = msgs.filter(
      (m): m is Extract<UnifiedMessage, { kind: 'text' }> =>
        m.kind === 'text' && m.turnId === msg.turnId && (!onlyDelivery || !m.planDoc),
    );
    if (targetTexts.length === 0) return { ok: true, text: '' };
    let failed = false;
    const resolved = await Promise.all(
      targetTexts.map(async (m) => {
        if (m.bodyRef?.kind !== 'sidecar-blob') {
          return m.text;
        }
        if (typeof fetchBody !== 'function') {
          failed = true;
          return '';
        }
        try {
          const res = await fetchBody(sessionId, m.id);
          if (typeof res?.body.text === 'string') return res.body.text;
          failed = true;
          return '';
        } catch {
          failed = true;
          return '';
        }
      }),
    );
    if (failed) return { ok: false, text: '' };
    return { ok: true, text: resolved.filter((t) => t.trim().length > 0).join('\n\n') };
  };

  const copyAnswer = (): void => {
    const msgs = useChatStore.getState().ui[sessionId]?.messages ?? [];
    const hasDeferred = msgs.some(
      (m) => m.kind === 'text' && m.turnId === msg.turnId && m.bodyRef?.kind === 'sidecar-blob',
    );
    if (!hasDeferred) {
      const text = msgs
        .filter((m) => m.kind === 'text' && m.turnId === msg.turnId)
        .map((m) => (m as Extract<UnifiedMessage, { kind: 'text' }>).text)
        .join('\n\n');
      if (!text) return;
      void copyText(text, 'answer');
      return;
    }
    void hydrateTurnTexts(msgs, false).then((res) => {
      if (!res.ok) {
        showToast({ message: t('readFailed'), kind: 'warn' });
        return;
      }
      if (res.text) void copyText(res.text, 'answer');
    });
  };

  const copyConclusion = (): void => {
    const msgs = useChatStore.getState().ui[sessionId]?.messages ?? [];
    const hasDeferredInTurn = msgs.some(
      (m) =>
        m.kind === 'text' &&
        m.turnId === msg.turnId &&
        !m.planDoc &&
        m.bodyRef?.kind === 'sidecar-blob',
    );
    if (conclusionText && !hasDeferredInTurn) {
      void copyText(conclusionText, 'conclusion');
      return;
    }
    const fetchBody = window.cyberslots?.sessionMessageBodyGet;
    if (typeof fetchBody !== 'function') {
      if (hasDeferredInTurn) {
        showToast({ message: t('readFailed'), kind: 'warn' });
        return;
      }
      if (conclusionText) void copyText(conclusionText, 'conclusion');
      return;
    }
    void (async () => {
      let failed = false;
      const hydrated = await Promise.all(
        msgs.map(async (m) => {
          if (
            m.kind === 'text' &&
            m.turnId === msg.turnId &&
            !m.planDoc &&
            m.bodyRef?.kind === 'sidecar-blob'
          ) {
            try {
              const res = await fetchBody(sessionId, m.id);
              if (typeof res?.body.text === 'string') {
                return { ...m, text: res.body.text, bodyRef: undefined };
              }
              failed = true;
              return m;
            } catch {
              failed = true;
              return m;
            }
          }
          return m;
        }),
      );
      if (failed) {
        showToast({ message: t('readFailed'), kind: 'warn' });
        return;
      }
      const text = getTurnConclusion(hydrated, msg) || conclusionText;
      if (text) void copyText(text, 'conclusion');
    })();
  };

  const isLayoutSynced = layout.key === statsKey;
  const wrapped = hasStats && isLayoutSynced && layout.wrapped;
  const effectiveRows = hasStats
    ? isLayoutSynced
      ? layout.rows
      : [statsParts.map((_, i) => i)]
    : [];

  return (
    <div
      ref={containerRef}
      className={`group/stats -my-1 flex min-w-0 max-w-full font-mono text-[11px] leading-none tabular-nums text-ink-faint ${
        wrapped ? 'flex-col items-start gap-y-1' : 'items-center gap-1.5'
      }`}
    >
      {/* 前缀操作区（复制结论/回答 + ⓘ 信息卡 + 可选已停止）：宽度不足时固定留在首行，统计从上行 token 起换到下一行 */}
      <div ref={prefixRef} className="flex shrink-0 items-center gap-1.5">
        {/* 只复制最终结论 — 行首常驻图标（有结论或有延迟外置交付正文时显示），与统计文字同一中线 */}
        {canCopyConclusion && (
          <Tip content={isCopied('conclusion') ? t('copied') : t('copyConclusion')}>
            <button
              onClick={copyConclusion}
              className="flex shrink-0 items-center rounded p-0.5 transition hover:bg-bg-hover hover:text-ink"
            >
              {isCopied('conclusion') ? <Check size={10} className="text-ok" /> : <ClipboardCheck size={10} />}
            </button>
          </Tip>
        )}
        {/* 复制本回合完整回答 — 行首常驻图标，与统计文字同一中线 */}
        <Tip content={isCopied('answer') ? t('copied') : t('copyAnswer')}>
          <button
            onClick={copyAnswer}
            className="flex shrink-0 items-center rounded p-0.5 transition hover:bg-bg-hover hover:text-ink"
          >
            {isCopied('answer') ? <Check size={10} className="text-ok" /> : <Copy size={10} />}
          </button>
        </Tip>
        {/* 回答信息 — 复制图标右侧，悬浮/点击弹出 PopoverSurface 纯元信息小卡 */}
        <TurnInfoPopover
          sessionId={sessionId}
          msg={msg}
          infoEngine={infoEngine}
          infoModel={infoModel}
          infoEffort={infoEffort ? effortLabel(infoEffort) : undefined}
          turnMetrics={turnMetrics}
        />
        {/* 本轮文件变更 — 仅工作模式且非继承/Goal/续跑回合外露，点击后懒加载 */}
        {promptMessageId && (
          <TurnChangesPopover sessionId={sessionId} promptMessageId={promptMessageId} />
        )}
        {stoppedText && <span className="shrink-0 whitespace-nowrap">{stoppedText}</span>}
      </div>
      {!wrapped && stoppedText && hasStats && (
        <span className="shrink-0 select-none text-ink-faint/40">·</span>
      )}
      {hasStats && (
        <Tip content={statsTitle} side="bottom" nowrap disabled={!statsTitle}>
          <span
            ref={statsRef}
            className={
              wrapped
                ? 'flex max-w-full flex-col items-start gap-y-1 pl-0.5 leading-snug'
                : 'flex shrink-0 items-center gap-1.5'
            }
          >
            {effectiveRows.map((row, rowIdx) => (
              <span key={rowIdx} data-stat-row="" className="flex items-center gap-1.5">
                {row.map((partIdx, colIdx) => (
                  <Fragment key={partIdx}>
                    {colIdx > 0 && (
                      <span data-stat-sep="" className="shrink-0 select-none text-ink-faint/40">
                        ·
                      </span>
                    )}
                    <span data-stat-item="" className="shrink-0 whitespace-nowrap">
                      {statsParts[partIdx]}
                    </span>
                  </Fragment>
                ))}
              </span>
            ))}
          </span>
        </Tip>
      )}
    </div>
  );
}
