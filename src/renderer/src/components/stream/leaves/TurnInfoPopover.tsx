/**
 * TurnInfoPopover — TurnStats `ⓘ` 回答信息卡（纯元信息浮层）。
 *
 * 复用 `PopoverSurface`（`fitViewport` + `dismissOnScroll` + `onScrollDismiss`，无阻断遮罩）
 * 遵守契约 136/254 与 airspace/z-layer 守卫；严禁自建 `createPortal` 或 `data-airspace-safe`。
 * 桌面端「本轮文件变更」入口已外露至 `ⓘ` 右侧的独立 `TurnChangesPopover`。
 */

import { useCallback, useEffect, useRef, useState, type FocusEvent } from 'react';
import { Info } from 'lucide-react';

import { ENGINE_LABELS, type EngineId, type UnifiedMessage } from '@shared/types';
import { fmtDurationShort, fmtInt } from '@shared/format';
import type { TurnMetrics } from '@shared/usageSummary';

import { useEscClose } from '../../../hooks/useEscClose';
import { useT } from '../../../i18n';
import { useChatStore } from '../../../store/chatStore';
import PopoverSurface from '../../PopoverSurface';

const HOVER_CLOSE_GRACE_MS = 180;

export interface TurnInfoPopoverProps {
  sessionId: string;
  msg: Extract<UnifiedMessage, { kind: 'turn_end' }>;
  infoEngine?: EngineId;
  infoModel?: string;
  infoEffort?: string;
  turnMetrics?: TurnMetrics;
}

export function TurnInfoPopover({
  sessionId,
  msg,
  infoEngine,
  infoModel,
  infoEffort,
  turnMetrics,
}: TurnInfoPopoverProps): JSX.Element {
  const t = useT();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const pinnedRef = useRef(false);
  const pointerInsidePanelRef = useRef(false);
  const prevLayoutRef = useRef<string | null>(null);

  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);

  const panelOpen = useChatStore((s) => s.rightPanels[sessionId]?.open ?? false);
  const dockFocus = useChatStore((s) => Boolean(s.dockFocusBySession[sessionId]));
  const sidebarCollapsed = useChatStore((s) => s.sidebarCollapsed);

  const clearCloseTimer = useCallback((): void => {
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
  }, []);

  const closeAll = useCallback((): void => {
    clearCloseTimer();
    pinnedRef.current = false;
    pointerInsidePanelRef.current = false;
    setPinned(false);
    setOpen(false);
  }, [clearCloseTimer]);

  const scheduleHoverClose = useCallback((): void => {
    clearCloseTimer();
    if (pinnedRef.current) return;
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = undefined;
      if (!pinnedRef.current && !pointerInsidePanelRef.current) {
        setOpen(false);
      }
    }, HOVER_CLOSE_GRACE_MS);
  }, [clearCloseTimer]);

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer]);

  useEffect(() => {
    const key = `${sessionId}\0${panelOpen ? 1 : 0}\0${dockFocus ? 1 : 0}\0${sidebarCollapsed ? 1 : 0}`;
    if (prevLayoutRef.current !== null && prevLayoutRef.current !== key) {
      closeAll();
    }
    prevLayoutRef.current = key;
  }, [sessionId, panelOpen, dockFocus, sidebarCollapsed, closeAll]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (anchorRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      closeAll();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open, closeAll]);

  useEscClose(open, closeAll);

  const handleTogglePin = (): void => {
    if (pinnedRef.current) {
      closeAll();
      return;
    }
    clearCloseTimer();
    pinnedRef.current = true;
    setPinned(true);
    setOpen(true);
  };

  const handleFocus = (): void => {
    clearCloseTimer();
    setOpen(true);
  };

  const handleBlur = (e: FocusEvent<HTMLElement>): void => {
    if (pinnedRef.current || pointerInsidePanelRef.current) return;
    if (e.relatedTarget instanceof Node && panelRef.current?.contains(e.relatedTarget)) return;
    closeAll();
  };

  return (
    <span
      className="relative flex shrink-0 items-center"
      onMouseEnter={() => {
        clearCloseTimer();
        setOpen(true);
      }}
      onMouseLeave={scheduleHoverClose}
    >
      <button
        ref={anchorRef}
        type="button"
        aria-label={t('answerInfo')}
        aria-expanded={open}
        aria-pressed={pinned || undefined}
        onClick={handleTogglePin}
        onFocus={handleFocus}
        onBlur={handleBlur}
        className="flex shrink-0 items-center rounded p-0.5 transition hover:bg-bg-hover hover:text-ink"
      >
        <Info size={10} />
      </button>
      <PopoverSurface
        open={open}
        anchorRef={anchorRef}
        panelRef={panelRef}
        align="top-start"
        gap={6}
        fitViewport
        animated={false}
        dismissOnScroll
        onScrollDismiss={closeAll}
        onMouseEnter={() => {
          pointerInsidePanelRef.current = true;
          clearCloseTimer();
        }}
        onMouseLeave={() => {
          pointerInsidePanelRef.current = false;
          scheduleHoverClose();
        }}
        source="turn-info"
        panelStyle={{ maxHeight: 'min(420px, var(--popover-avail-h, 70vh))' }}
        className="min-w-[240px] max-w-[360px] overflow-y-auto overscroll-contain scroll-quiet rounded-xl border border-line bg-bg-input px-3 py-2 font-sans text-[12px] leading-5 shadow-lg"
      >
        <div data-turn-info-popover="" onBlur={handleBlur}>
          <div className="grid grid-cols-[auto_1fr] gap-x-3 whitespace-nowrap">
            <span className="text-ink-faint">{t('completedAt')}</span>
            <span className="tabular-nums text-ink-soft">{new Date(msg.createdAt).toLocaleString()}</span>
            {infoEngine && (
              <>
                <span className="text-ink-faint">{t('engine')}</span>
                <span className="text-ink-soft">{ENGINE_LABELS[infoEngine]}</span>
              </>
            )}
            {infoModel && (
              <>
                <span className="text-ink-faint">{t('model')}</span>
                <span className="text-ink-soft">{infoModel}</span>
              </>
            )}
            {infoEffort && (
              <>
                <span className="text-ink-faint">{t('effort')}</span>
                <span className="text-ink-soft">{infoEffort}</span>
              </>
            )}
            {turnMetrics && (
              <>
                <span className="text-ink-faint">{t('turnInfoApiCalls')}</span>
                <span className="tabular-nums text-ink-soft">
                  {(turnMetrics.estimatedCalls ? '≈ ' : '') + fmtInt(turnMetrics.calls)}
                </span>
                <span className="text-ink-faint">{t('turnInfoLlmTime')}</span>
                <span className="tabular-nums text-ink-soft">
                  {turnMetrics.llmMs != null ? fmtDurationShort(turnMetrics.llmMs) : '—'}
                </span>
                <span className="text-ink-faint">{t('turnInfoToolCalls')}</span>
                <span className="tabular-nums text-ink-soft">{fmtInt(turnMetrics.toolCalls)}</span>
                <span className="text-ink-faint">{t('turnInfoToolTime')}</span>
                <span className="tabular-nums text-ink-soft">
                  {turnMetrics.toolMs != null ? fmtDurationShort(turnMetrics.toolMs) : '—'}
                </span>
              </>
            )}
          </div>
        </div>
      </PopoverSurface>
    </span>
  );
}
