/**
 * AutocompletePortal — 嵌入式 Composer 补全菜单（SlashMenu / AtFileMenu / AtSessionMenu）的
 * 视口逃逸容器：在 `mission-card`（400px `overflow-hidden`）与 `mission-zoom` 中把菜单
 * portal 至 `LayerRoot(window)`（或 `document.body`），避免被卡片上沿裁切；`chat` 宿主下
 * 原地渲染，保持既有 DOM 与层叠零变更。
 */

import { useCallback, useLayoutEffect, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';

import { useLayoutWake } from '../../hooks/useAirspaceIntersection';
import { useWindowPortalLayer } from '../../layers/portalLayer';
import { ConversationSurfaceReset } from '../stream/ConversationColumnShell';

const MIN_MENU_HEIGHT_PX = 180;
const EDGE_GAP_PX = 8;

interface AnchorBox {
  left: number;
  bottom: number;
  width: number;
}

function measureBox(el: HTMLElement | null): AnchorBox | null {
  if (!el || !el.isConnected || typeof window === 'undefined') return null;
  const r = el.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const width = Math.max(0, Math.min(r.width, vw - EDGE_GAP_PX * 2));
  const left = Math.max(EDGE_GAP_PX, Math.min(r.left, vw - width - EDGE_GAP_PX));
  const spaceAbove = r.top - EDGE_GAP_PX;
  // 锚点贴近视口顶边（上方不足 180px）时，将 0 高锚框下移至安全底边，复用子菜单 `bottom-full mb-2` 防出屏。
  const bottom =
    spaceAbove >= MIN_MENU_HEIGHT_PX
      ? Math.max(EDGE_GAP_PX, vh - r.top)
      : Math.max(EDGE_GAP_PX, vh - Math.min(vh - EDGE_GAP_PX, Math.max(MIN_MENU_HEIGHT_PX + 16, r.bottom + MIN_MENU_HEIGHT_PX + 16)));
  return { left, bottom, width };
}

export function AutocompletePortal({
  enabled,
  open,
  anchorRef,
  children,
}: {
  enabled: boolean;
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  children: ReactNode;
}): JSX.Element | null {
  const wake = useLayoutWake();
  const [box, setBox] = useState<AnchorBox | null>(null);
  const { panelZ, pointerRule, portalTarget } = useWindowPortalLayer({
    open: enabled && open,
    z: 'z-40',
    portalEnabled: enabled,
  });

  const sync = useCallback((): void => {
    const next = measureBox(anchorRef.current);
    setBox((prev) => {
      if (
        prev &&
        next &&
        prev.left === next.left &&
        prev.bottom === next.bottom &&
        prev.width === next.width
      ) {
        return prev;
      }
      return next;
    });
  }, [anchorRef]);

  useLayoutEffect(() => {
    if (!enabled || !open) return;
    sync();
    const el = anchorRef.current;
    const ro = el && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
    if (ro && el) ro.observe(el);
    window.addEventListener('scroll', sync, true);
    window.addEventListener('resize', sync);
    return () => {
      ro?.disconnect();
      window.removeEventListener('scroll', sync, true);
      window.removeEventListener('resize', sync);
    };
  }, [enabled, open, wake, anchorRef, sync]);

  if (!open) return null;
  if (!enabled) return <>{children}</>;
  if (!portalTarget || !box) return null;

  const style: CSSProperties = {
    position: 'fixed',
    left: box.left,
    bottom: box.bottom,
    width: box.width,
    height: 0,
    overflow: 'visible',
    zIndex: panelZ,
    ...pointerRule,
  };

  return createPortal(
    <ConversationSurfaceReset>
      <div data-layer-popover="" data-autocomplete-portal="" style={style}>
        {children}
      </div>
    </ConversationSurfaceReset>,
    portalTarget,
  );
}
