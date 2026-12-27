/**
 * TurnChangesPopover — 桌面端 `TurnStats` 行内 `ⓘ` 右侧外露的「本轮文件变更」按钮与懒加载浮层。
 *
 * 与复制/`ⓘ` 同规格常驻淡色小图标（零预取，点击后才拉取 `sessionTurnChanges`）；
 * 复用 `PopoverSurface`（`fitViewport` + `dismissOnScroll` + `onScrollDismiss`，外层 `panel`
 * 直接做滚动容器以保证 `panel.scrollHeight` 准确触发 Flip-Down，遵守契约 136/254 与 airspace/z-layer 守卫）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { FileDiff } from 'lucide-react';

import type { TurnChangeFile, TurnChangesResult } from '@shared/turnChanges';

import { useEscClose } from '../../../hooks/useEscClose';
import { useT } from '../../../i18n';
import { useChatStore } from '../../../store/chatStore';
import PopoverSurface from '../../PopoverSurface';
import { Tip } from '../../Tip';
import { TurnChangesList } from '../../TurnChangesList';

export interface TurnChangesPopoverProps {
  sessionId: string;
  promptMessageId: string;
}

export function TurnChangesPopover({
  sessionId,
  promptMessageId,
}: TurnChangesPopoverProps): JSX.Element {
  const t = useT();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const fetchGenRef = useRef(0);
  const prevLayoutRef = useRef<string | null>(null);
  const prevTargetRef = useRef<string>(`${sessionId}\0${promptMessageId}`);

  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<TurnChangesResult | null>(null);

  const panelOpen = useChatStore((s) => s.rightPanels[sessionId]?.open ?? false);
  const dockFocus = useChatStore((s) => Boolean(s.dockFocusBySession[sessionId]));
  const sidebarCollapsed = useChatStore((s) => s.sidebarCollapsed);

  const close = useCallback((): void => {
    fetchGenRef.current += 1;
    setOpen(false);
    setLoading(false);
  }, []);

  useEffect(() => {
    const targetKey = `${sessionId}\0${promptMessageId}`;
    if (prevTargetRef.current !== targetKey) {
      prevTargetRef.current = targetKey;
      fetchGenRef.current += 1;
      setOpen(false);
      setLoading(false);
      setError(null);
      setResult(null);
    }
  }, [sessionId, promptMessageId]);

  useEffect(() => {
    const key = `${sessionId}\0${panelOpen ? 1 : 0}\0${dockFocus ? 1 : 0}\0${sidebarCollapsed ? 1 : 0}`;
    if (prevLayoutRef.current !== null && prevLayoutRef.current !== key) {
      close();
    }
    prevLayoutRef.current = key;
  }, [sessionId, panelOpen, dockFocus, sidebarCollapsed, close]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (anchorRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      close();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open, close]);

  useEscClose(open, close);

  const loadChanges = useCallback((): void => {
    const gen = ++fetchGenRef.current;
    setLoading(true);
    setError(null);
    void window.cyberslots
      .sessionTurnChanges(sessionId, promptMessageId)
      .then((res) => {
        if (gen !== fetchGenRef.current) return;
        setResult(res);
        setLoading(false);
      })
      .catch((err) => {
        if (gen !== fetchGenRef.current) return;
        setError((err instanceof Error ? err.message : String(err)) || t('turnChangesError'));
        setLoading(false);
      });
  }, [sessionId, promptMessageId, t]);

  const handleToggle = (): void => {
    if (open) {
      close();
      return;
    }
    setOpen(true);
    const shouldRefetch =
      !result ||
      result.status === 'unsettled' ||
      result.degradedReason === 'transient-shadow-error';
    if (shouldRefetch && !loading) loadChanges();
  };

  const handleOpenFile = (file: TurnChangeFile): void => {
    close();
    useChatStore.getState().requestTurnChangePreview(sessionId, promptMessageId, file.path);
  };

  return (
    <span className="relative flex shrink-0 items-center">
      <Tip content={t('turnChangesEntry')} disabled={open}>
        <button
          ref={anchorRef}
          type="button"
          aria-label={t('turnChangesEntry')}
          aria-expanded={open}
          onClick={handleToggle}
          className={`flex shrink-0 items-center rounded p-0.5 transition hover:bg-bg-hover hover:text-ink ${
            open ? 'bg-bg-hover text-ink' : ''
          }`}
        >
          <FileDiff size={10} />
        </button>
      </Tip>
      <PopoverSurface
        open={open}
        anchorRef={anchorRef}
        panelRef={panelRef}
        align="top-start"
        gap={6}
        fitViewport
        animated={false}
        dismissOnScroll
        onScrollDismiss={close}
        source="turn-changes"
        panelStyle={{ maxHeight: 'min(420px, var(--popover-avail-h, 70vh))' }}
        className="min-w-[240px] max-w-[360px] overflow-y-auto overscroll-contain scroll-quiet rounded-xl border border-line bg-bg-input px-3 font-sans text-[12px] leading-5 shadow-lg"
      >
        <div data-turn-changes-popover="">
          <div className="sticky top-0 z-10 bg-bg-input pb-1 pt-2 text-[11.5px] font-medium text-ink-soft">
            {t('turnChangesTitle')}
          </div>
          <div className="pb-2 whitespace-normal">
            <TurnChangesList
              loading={loading}
              error={error}
              result={result}
              onRetry={loadChanges}
              onOpenFile={handleOpenFile}
            />
          </div>
        </div>
      </PopoverSurface>
    </span>
  );
}
