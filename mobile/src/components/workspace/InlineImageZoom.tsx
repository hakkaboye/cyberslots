/**
 * InlineImageZoom — 移动端文件预览抽屉内的就地手势缩放画布。
 *
 * 与全屏 Lightbox 共享 imageZoomMath 几何真源：
 *  - 双指捏合缩放（1× ~ 自适应 6×..12×），以双指中点为锚点边捏边拖，松手弹性回弹；
 *  - 双击以触点为锚点快速放大至 2.5× / 还原至 1×；
 *  - 放大态（scale > 1.05）单指自由平移（带 0.35 边界阻尼），且抽屉已禁用下拉关闭（契约 42），零冲突；
 *  - 1× 态轻点（或非触屏点击）触发 onOpenFullscreen 进入全屏黑底 Lightbox；放大态轻点、
 *    2→1 错峰抬指与 touchcancel 绝不误触发全屏。
 */
import { useEffect, useRef, useState } from 'react';

import { haptics } from '../../services/haptics';
import {
  clampImagePan,
  computeDoubleTapTransform,
  computeImageMaxScale,
  computeImagePanBounds,
  computePinchTransform,
  dampOutOfBounds,
  formatZoomBadge,
  IMAGE_DOUBLE_TAP_SCALE,
  IMAGE_EDGE_DAMPING,
  IMAGE_MIN_SCALE,
  IMAGE_ZOOMED_THRESHOLD,
  INITIAL_IMAGE_TRANSFORM,
  type ImageTransform,
} from '../imageZoomMath';

const DOUBLE_TAP_WINDOW_MS = 250;
const SINGLE_TAP_DELAY_MS = 260;
const ZOOM_BADGE_HIDE_MS = 900;
const TAP_SLOP_PX = 6;

export interface InlineImageZoomProps {
  src: string;
  alt: string;
  onOpenFullscreen?: () => void;
}

export function InlineImageZoom({ src, alt, onOpenFullscreen }: InlineImageZoomProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);

  const transformRef = useRef<ImageTransform>({ ...INITIAL_IMAGE_TRANSFORM });
  const modeRef = useRef<'none' | 'tap' | 'pan' | 'pinch'>('none');
  const tapStartRef = useRef<{ x: number; y: number; moved: boolean }>({ x: 0, y: 0, moved: false });
  const pinchRef = useRef<{ d0: number; c0: { x: number; y: number }; startTransform: ImageTransform }>({
    d0: 0,
    c0: { x: 0, y: 0 },
    startTransform: { ...INITIAL_IMAGE_TRANSFORM },
  });
  const panRef = useRef<{
    startX: number;
    startY: number;
    initialTransform: ImageTransform;
    moved: boolean;
    fromPinch: boolean;
  }>({
    startX: 0,
    startY: 0,
    initialTransform: { ...INITIAL_IMAGE_TRANSFORM },
    moved: false,
    fromPinch: false,
  });
  const lastTapRef = useRef<{ time: number; x: number; y: number }>({ time: 0, x: 0, y: 0 });
  const justDoubleTappedRef = useRef(false);
  const lastGestureEndRef = useRef<number>(0);
  const lastTouchTapEndRef = useRef<number>(0);
  const singleTapTimerRef = useRef<number | null>(null);
  const reboundTimerRef = useRef<number | null>(null);
  const zoomBadgeTimerRef = useRef<number | null>(null);
  const onOpenFullscreenRef = useRef(onOpenFullscreen);
  onOpenFullscreenRef.current = onOpenFullscreen;

  const [zoomBadge, setZoomBadge] = useState<string | null>(null);

  const clearSingleTapTimer = (): void => {
    if (singleTapTimerRef.current !== null) {
      clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = null;
    }
  };

  const clearReboundTimer = (): void => {
    if (reboundTimerRef.current !== null) {
      clearTimeout(reboundTimerRef.current);
      reboundTimerRef.current = null;
    }
  };

  const scheduleClearTransition = (delayMs = 230): void => {
    clearReboundTimer();
    reboundTimerRef.current = window.setTimeout(() => {
      reboundTimerRef.current = null;
      if (imgRef.current) imgRef.current.style.transition = '';
    }, delayMs);
  };

  const clearZoomBadgeTimer = (): void => {
    if (zoomBadgeTimerRef.current !== null) {
      clearTimeout(zoomBadgeTimerRef.current);
      zoomBadgeTimerRef.current = null;
    }
  };

  const showTransientZoomBadge = (scale: number, autoHide: boolean): void => {
    clearZoomBadgeTimer();
    if (scale <= IMAGE_ZOOMED_THRESHOLD) {
      setZoomBadge(null);
      return;
    }
    setZoomBadge(formatZoomBadge(scale));
    if (autoHide) {
      zoomBadgeTimerRef.current = window.setTimeout(() => {
        zoomBadgeTimerRef.current = null;
        setZoomBadge(null);
      }, ZOOM_BADGE_HIDE_MS);
    }
  };

  const getStageMetrics = (): { W: number; H: number; center: { x: number; y: number } } => {
    const el = containerRef.current;
    const rect = el?.getBoundingClientRect();
    const W = rect?.width || el?.clientWidth || window.innerWidth || 375;
    const H = rect?.height || el?.clientHeight || window.innerHeight || 500;
    return {
      W,
      H,
      center: {
        x: (rect?.left ?? 0) + W / 2,
        y: (rect?.top ?? 0) + H / 2,
      },
    };
  };

  const getMaxScale = (): number => {
    const img = imgRef.current;
    if (!img) return computeImageMaxScale(0, 0);
    return computeImageMaxScale(img.naturalWidth, img.clientWidth, img.naturalHeight, img.clientHeight);
  };

  const getBounds = (scale: number): { maxX: number; maxY: number } => {
    const { W, H } = getStageMetrics();
    const baseW = imgRef.current?.clientWidth || W;
    const baseH = imgRef.current?.clientHeight || H;
    return computeImagePanBounds(W, H, baseW, baseH, scale, 8, 8);
  };

  const applyTransform = (tr: ImageTransform): void => {
    transformRef.current = tr;
    if (imgRef.current) {
      imgRef.current.style.transform = `translate3d(${tr.x.toFixed(1)}px, ${tr.y.toFixed(1)}px, 0) scale(${tr.scale.toFixed(3)})`;
    }
  };

  // 切图时复位缩放与平移状态，并清理残留定时器
  useEffect(() => {
    clearSingleTapTimer();
    clearZoomBadgeTimer();
    clearReboundTimer();
    transformRef.current = { ...INITIAL_IMAGE_TRANSFORM };
    modeRef.current = 'none';
    justDoubleTappedRef.current = false;
    lastTapRef.current = { time: 0, x: 0, y: 0 };
    lastGestureEndRef.current = 0;
    lastTouchTapEndRef.current = 0;
    setZoomBadge(null);
    if (imgRef.current) {
      imgRef.current.style.transform = '';
      imgRef.current.style.transition = '';
    }
    return () => {
      clearSingleTapTimer();
      clearZoomBadgeTimer();
      clearReboundTimer();
    };
  }, [src]);

  const onTouchStart = (e: React.TouchEvent): void => {
    clearSingleTapTimer();
    clearReboundTimer();

    if (e.touches.length === 2) {
      const t1 = e.touches[0]!;
      const t2 = e.touches[1]!;
      const d0 = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
      const c0 = { x: (t1.clientX + t2.clientX) / 2, y: (t1.clientY + t2.clientY) / 2 };
      modeRef.current = 'pinch';
      // 双击按住后落下第二指进入 pinch：清零双击锁，避免 pinch 收尾的 touchend 被吞掉
      justDoubleTappedRef.current = false;
      lastTapRef.current = { time: 0, x: 0, y: 0 };
      pinchRef.current = {
        d0,
        c0,
        startTransform: { ...transformRef.current },
      };
      if (imgRef.current) imgRef.current.style.transition = 'none';
      return;
    }

    if (e.touches.length === 1) {
      const t1 = e.touches[0]!;
      const now = performance.now();
      const dt = now - lastTapRef.current.time;
      const dist = Math.hypot(t1.clientX - lastTapRef.current.x, t1.clientY - lastTapRef.current.y);

      if (dt < DOUBLE_TAP_WINDOW_MS && dist < 24) {
        lastTapRef.current = { time: 0, x: 0, y: 0 };
        justDoubleTappedRef.current = true;
        lastGestureEndRef.current = Date.now();
        haptics.impact('light');
        if (imgRef.current) {
          imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
        }
        if (transformRef.current.scale > 1.1) {
          applyTransform({ ...INITIAL_IMAGE_TRANSFORM });
          showTransientZoomBadge(1, false);
        } else {
          const { center } = getStageMetrics();
          const raw = computeDoubleTapTransform(
            { x: t1.clientX, y: t1.clientY },
            center,
            IMAGE_DOUBLE_TAP_SCALE,
          );
          const clamped = clampImagePan(raw.x, raw.y, getBounds(raw.scale));
          applyTransform({ scale: raw.scale, ...clamped });
          showTransientZoomBadge(raw.scale, true);
        }
        scheduleClearTransition(230);
        modeRef.current = 'none';
        return;
      }

      justDoubleTappedRef.current = false;
      lastTapRef.current = { time: now, x: t1.clientX, y: t1.clientY };

      if (transformRef.current.scale > IMAGE_ZOOMED_THRESHOLD) {
        modeRef.current = 'pan';
        panRef.current = {
          startX: t1.clientX,
          startY: t1.clientY,
          initialTransform: { ...transformRef.current },
          moved: false,
          fromPinch: false,
        };
        if (imgRef.current) imgRef.current.style.transition = 'none';
        return;
      }

      modeRef.current = 'tap';
      tapStartRef.current = { x: t1.clientX, y: t1.clientY, moved: false };
    }
  };

  const onTouchMove = (e: React.TouchEvent): void => {
    if (modeRef.current === 'pinch' && e.touches.length === 2) {
      const t1 = e.touches[0]!;
      const t2 = e.touches[1]!;
      const d1 = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
      const c1 = { x: (t1.clientX + t2.clientX) / 2, y: (t1.clientY + t2.clientY) / 2 };
      const { d0, c0, startTransform } = pinchRef.current;
      const { center } = getStageMetrics();
      const next = computePinchTransform(startTransform, d0, c0, d1, c1, center, getMaxScale());
      applyTransform(next);
      showTransientZoomBadge(next.scale, false);
      return;
    }

    if (modeRef.current === 'pan' && e.touches.length === 1) {
      if (panRef.current.fromPinch || reboundTimerRef.current !== null) {
        clearReboundTimer();
        if (imgRef.current) imgRef.current.style.transition = 'none';
      }
      const t1 = e.touches[0]!;
      const { startX, startY, initialTransform } = panRef.current;
      const dx = t1.clientX - startX;
      const dy = t1.clientY - startY;
      if (Math.hypot(dx, dy) > 3) {
        panRef.current.moved = true;
        lastTapRef.current = { time: 0, x: 0, y: 0 };
      }

      const { maxX, maxY } = getBounds(initialTransform.scale);
      applyTransform({
        scale: initialTransform.scale,
        x: dampOutOfBounds(initialTransform.x + dx, maxX, IMAGE_EDGE_DAMPING),
        y: dampOutOfBounds(initialTransform.y + dy, maxY, IMAGE_EDGE_DAMPING),
      });
      return;
    }

    if (modeRef.current === 'tap' && e.touches.length === 1) {
      const t1 = e.touches[0]!;
      const dx = t1.clientX - tapStartRef.current.x;
      const dy = t1.clientY - tapStartRef.current.y;
      if (Math.hypot(dx, dy) > TAP_SLOP_PX) {
        tapStartRef.current.moved = true;
        lastTapRef.current = { time: 0, x: 0, y: 0 };
      }
    }
  };

  const onTouchEnd = (e: React.TouchEvent): void => {
    if (justDoubleTappedRef.current) {
      if (e.touches.length === 0) {
        justDoubleTappedRef.current = false;
        lastGestureEndRef.current = Date.now();
      }
      return;
    }

    if (modeRef.current === 'pinch') {
      lastGestureEndRef.current = Date.now();
      const current = transformRef.current;
      const maxScale = getMaxScale();
      let didRebound = false;
      if (current.scale < IMAGE_ZOOMED_THRESHOLD) {
        didRebound = true;
        if (imgRef.current) {
          imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
        }
        applyTransform({ ...INITIAL_IMAGE_TRANSFORM });
        showTransientZoomBadge(1, false);
        haptics.impact('light');
      } else {
        const clampedScale = Math.min(maxScale, Math.max(IMAGE_MIN_SCALE, current.scale));
        const clampedPos = clampImagePan(current.x, current.y, getBounds(clampedScale));
        didRebound =
          Math.abs(clampedScale - current.scale) > 0.001 ||
          Math.abs(clampedPos.x - current.x) > 0.5 ||
          Math.abs(clampedPos.y - current.y) > 0.5;
        if (didRebound && imgRef.current) {
          imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
        }
        applyTransform({ scale: clampedScale, ...clampedPos });
        showTransientZoomBadge(clampedScale, true);
      }
      if (didRebound) scheduleClearTransition(230);

      // 双指先抬一指：放大态无缝续接单指平移；1x 回弹则保持 mode='none' 避免第二指抬起误开全屏
      if (e.touches.length === 1 && transformRef.current.scale > IMAGE_ZOOMED_THRESHOLD) {
        const t1 = e.touches[0]!;
        modeRef.current = 'pan';
        panRef.current = {
          startX: t1.clientX,
          startY: t1.clientY,
          initialTransform: { ...transformRef.current },
          moved: false,
          fromPinch: true,
        };
        return;
      }
      modeRef.current = 'none';
      return;
    }

    if (modeRef.current === 'pan') {
      if (panRef.current.moved) {
        lastGestureEndRef.current = Date.now();
        const current = transformRef.current;
        const clamped = clampImagePan(current.x, current.y, getBounds(current.scale));
        if (current.x !== clamped.x || current.y !== clamped.y) {
          if (imgRef.current) {
            imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
          }
          applyTransform({ scale: current.scale, ...clamped });
          scheduleClearTransition(230);
        }
      } else {
        // 放大态轻点或 2→1 错峰抬指均不打开全屏，抑制紧随的合成 click
        lastTouchTapEndRef.current = Date.now();
      }
      modeRef.current = 'none';
      return;
    }

    if (modeRef.current === 'tap') {
      const cleanTap = !tapStartRef.current.moved;
      modeRef.current = 'none';
      if (cleanTap) {
        lastTouchTapEndRef.current = Date.now();
        clearSingleTapTimer();
        if (onOpenFullscreenRef.current) {
          singleTapTimerRef.current = window.setTimeout(() => {
            singleTapTimerRef.current = null;
            if (transformRef.current.scale <= IMAGE_ZOOMED_THRESHOLD) {
              onOpenFullscreenRef.current?.();
            }
          }, SINGLE_TAP_DELAY_MS);
        }
      }
    }
  };

  /** 系统打断触控：只复位回弹，绝不误触全屏打开。 */
  const onTouchCancel = (): void => {
    clearSingleTapTimer();
    justDoubleTappedRef.current = false;
    lastTapRef.current = { time: 0, x: 0, y: 0 };
    lastGestureEndRef.current = Date.now();
    const prevMode = modeRef.current;
    modeRef.current = 'none';
    if (prevMode === 'none') return;

    const current = transformRef.current;
    if (current.scale < IMAGE_ZOOMED_THRESHOLD) {
      if (imgRef.current) {
        imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
      }
      applyTransform({ ...INITIAL_IMAGE_TRANSFORM });
      showTransientZoomBadge(1, false);
      scheduleClearTransition(230);
    } else {
      const clampedScale = Math.min(getMaxScale(), Math.max(IMAGE_MIN_SCALE, current.scale));
      const clampedPos = clampImagePan(current.x, current.y, getBounds(clampedScale));
      if (imgRef.current) {
        imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
      }
      applyTransform({ scale: clampedScale, ...clampedPos });
      showTransientZoomBadge(clampedScale, true);
      scheduleClearTransition(230);
    }
  };

  const onClick = (): void => {
    if (Date.now() - lastGestureEndRef.current < 300) return;
    if (Date.now() - lastTouchTapEndRef.current < 450) return;
    if (transformRef.current.scale > IMAGE_ZOOMED_THRESHOLD) return;
    onOpenFullscreen?.();
  };

  return (
    <div
      ref={containerRef}
      data-testid="inline-image-zoom"
      className="relative flex h-full w-full select-none items-center justify-center overflow-hidden p-3"
      style={{
        background: 'var(--bg-panel)',
        touchAction: 'none',
        userSelect: 'none',
        WebkitUserSelect: 'none',
      }}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchCancel}
      onClick={onClick}
    >
      <img
        ref={imgRef}
        src={src}
        alt={alt}
        draggable={false}
        className="max-h-full max-w-full cursor-zoom-in select-none rounded-lg object-contain"
      />
      {zoomBadge && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <div
            data-testid="inline-image-zoom-badge"
            className="rounded-full px-2.5 py-1 font-mono text-[11px] leading-none tabular-nums text-white"
            style={{ background: 'rgba(0,0,0,0.58)' }}
          >
            {zoomBadge}
          </div>
        </div>
      )}
    </div>
  );
}
