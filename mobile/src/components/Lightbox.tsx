import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { MOBILE_Z_CLASS } from '../layers/zIndex';
import { haptics } from '../services/haptics';
import { useT } from '../i18n';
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
} from './imageZoomMath';
/**
 * Lightbox — 手机端图片放大查看（全屏 + 触屏手势缩放/平移/换图）：
 *  - 黑色半透明遮罩 + 居中原图（带安全区预留，不裁切不糊缩）；
 *  - 受控索引：父级持有 index（null = 关闭），同组图片 srcs 内滑动或点箭头只回调
 *    onIndexChange，组件不自持索引；index 越界（图片被移除后数组变短）或落在未就绪
 *    槽位（null）时按关闭降级处理，绝不崩（forceOpen=true 时允许展示加载/状态占位）；
 *  - 触屏手势完整支持：
 *    1. 双指捏合/张开自由缩放（Pinch-to-zoom，1x ~ 自适应 6x..12x），松手边界弹性吸附回弹；
 *    2. 双击快速缩放（Double-tap to zoom）：1x 时以点击位置为锚点迅速放大至 2.5x，放大时双击平滑还原 1x；
 *    3. 放大态下（scale > 1）单指拖拽平移（Pan）：自如上下左右推移查看长截图任意部位（包括最底部）；
 *    4. 原始大小下（scale <= 1）单指水平拖动 = 换图（位移 > 60px 或速度 > 0.4px/ms 松手切换，
 *       到数组边界按 0.35 阻尼跟手且绝不换出去）；单指垂直下拉 = 关闭（阈值 80px 或速度 > 0.4px/ms）；
 *    5. 1x 态轻点遮罩/图片/× 关闭（触屏轻点等待双击窗口避免第一次点击误关导致双击不可达）；
 *       放大态轻点不关闭（有顶栏时切换顶栏显隐）；2→1 错峰抬指与 touchcancel 绝不误关；
 *  - srcs.length > 1 时屏幕左右两侧显圆形箭头、底部显 n / m 计数胶囊（边界档位置灰）；
 *  - 进离场 overlay-in/out + pop-in/out 动画（useEnterLeave 防硬切，离场期用 lastSrc 快照续显防闪空）；
 *  - 系统返回键（Android 物理返回/手势/浏览器后退）拦截：打开时 pushState，按 back 仅关闭图片预览。
 */

/** 方向锁阈值（px）：位移到这个量级才判横竖主导，避免轻点抖动被当成拖拽。 */
const DIRECTION_LOCK_PX = 6;
/** 换图松手判定：位移 > 60px 或水平速度 > 0.4px/ms（与下拉关闭阈值同一量级）。 */
const SWAP_COMMIT_PX = 60;
const SWAP_COMMIT_V = 0.4;
/** 双击判定窗口（ms）：必须严格小于 SINGLE_TAP_DELAY_MS，避免单击定时器抢跑。 */
const DOUBLE_TAP_WINDOW_MS = 250;
/** 触屏轻点等待双击确认窗口（ms）：避开 touch-action: none 下首击立刻派发 click 吞掉双击。 */
const SINGLE_TAP_DELAY_MS = 260;
/** 缩放倍率胶囊松手后自动隐藏延时（ms）。 */
const ZOOM_BADGE_HIDE_MS = 900;

export function Lightbox({
  srcs,
  index,
  onIndexChange,
  onClose,
  portal = true,
  forceOpen = false,
  emptyContent,
  headerLeft,
  headerActions,
  footerNotice,
}: {
  /** 同组图片（含未就绪槽位 null，长度即总数） */
  srcs: ReadonlyArray<string | null>;
  /** 当前索引；null = 关闭（受控） */
  index: number | null;
  /** 切换回调（滑动/箭头触发，父级写回 index） */
  onIndexChange: (next: number) => void;
  onClose: () => void;
  portal?: boolean;
  /** 即使当前尚无有效图片（如异步加载工作区图片）也保持打开并展示 emptyContent。 */
  forceOpen?: boolean;
  /** forceOpen=true 且当前无有效图片时在画布中央渲染的内容（loading / 超限 / 错误态）。 */
  emptyContent?: ReactNode;
  /** 可选顶部浮动栏左侧信息（如文件名、体积）。提供 headerLeft 或 headerActions 时渲染渐变顶栏。 */
  headerLeft?: ReactNode;
  /** 可选顶部浮动栏右侧动作按钮（位于关闭按钮左侧）。 */
  headerActions?: ReactNode;
  /** 可选底部轻量反馈胶囊（如灯箱内点击「添加到对话」的即时可见确认，避免被 Portal 遮挡）。 */
  footerNotice?: ReactNode;
}): JSX.Element | null {
  const t = useT();
  const hasImage = index !== null && index >= 0 && index < srcs.length && !!srcs[index];
  const open = hasImage || forceOpen;
  const cur = hasImage && index !== null ? srcs[index] ?? null : null;
  const canPrev = hasImage && index !== null && index > 0 && !!srcs[index - 1];
  const canNext = hasImage && index !== null && index < srcs.length - 1 && !!srcs[index + 1];
  const hasHeader = Boolean(headerLeft || headerActions);

  const { mounted, leaving } = useEnterLeave(open, 180);
  // 离场期 srcs/index 已变空，用最后一张有效图的快照与序号续显，避免闪空与计数跳回 1；
  // forceOpen 打开新加载态（尚无 cur）时主动清空旧快照，避免重开新图瞬间闪出上一张图。
  const lastSrcRef = useRef<string | null>(null);
  const lastIndexRef = useRef(0);
  const lastCountRef = useRef(0);
  if (cur) lastSrcRef.current = cur;
  else if (forceOpen) {
    lastSrcRef.current = null;
    lastIndexRef.current = 0;
    lastCountRef.current = 0;
  }
  if (hasImage && index !== null) lastIndexRef.current = index;
  if (hasImage) lastCountRef.current = srcs.length;
  useBackIntercept(open, onClose, { modal: 'lightbox' });

  // 受控索引失效（打开期父级清空/移除图片）→ 回写关闭：否则残留 index 会在图片重新变有效时
  // 让灯箱「自己弹开」；同一失效索引只通知一次，父级不理会也不会重复触发。
  const staleIdxRef = useRef<number | null>(null);
  useEffect(() => {
    if (forceOpen || index === null) {
      staleIdxRef.current = null;
      return;
    }
    const bad = index < 0 || index >= srcs.length || !srcs[index];
    if (!bad) {
      staleIdxRef.current = null;
      return;
    }
    if (staleIdxRef.current !== index) {
      staleIdxRef.current = index;
      onClose();
    }
  }, [forceOpen, index, srcs, onClose]);

  const containerRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  // 左右箭头 + 计数胶囊的容器：随下拉/离场与关闭键一起淡出
  const navRef = useRef<HTMLDivElement>(null);

  // 当前图片的变换状态（scale, x, y）
  const transformRef = useRef<ImageTransform>({ ...INITIAL_IMAGE_TRANSFORM });
  // 放大态可选隐藏浮动顶栏（避免遮挡放大后的画面边缘）
  const [chromeHidden, setChromeHidden] = useState(false);
  // 缩放倍率胶囊：仅在缩放期间与松手后短时浮显，1× 静态时不挂载 DOM
  const [zoomBadge, setZoomBadge] = useState<string | null>(null);

  // 区分手势类型：'none' | 'drag' | 'pan' | 'pinch'
  const modeRef = useRef<'none' | 'drag' | 'pan' | 'pinch'>('none');

  // 1x 态单指手势记录：横向 = 换图（next/prev），纵向 = 下拉关闭（down），other = 忽略
  const dragGestureRef = useRef<{
    x0: number;
    y0: number;
    samples: Array<{ x: number; y: number; t: number }>;
    locked: 'down' | 'next' | 'prev' | 'other' | null;
    isDragging: boolean;
    moved: boolean;
    fromPinch: boolean;
  }>({ x0: 0, y0: 0, samples: [], locked: null, isDragging: false, moved: false, fromPinch: false });

  // 双指捏合缩放（pinch）手势记录
  const pinchGestureRef = useRef<{
    d0: number;
    c0: { x: number; y: number };
    startTransform: ImageTransform;
  }>({ d0: 0, c0: { x: 0, y: 0 }, startTransform: { ...INITIAL_IMAGE_TRANSFORM } });

  // 放大态单指平移（pan）手势记录
  const panGestureRef = useRef<{
    startX: number;
    startY: number;
    initialTransform: ImageTransform;
    moved: boolean;
    fromPinch: boolean;
    transitionCleared: boolean;
  }>({ startX: 0, startY: 0, initialTransform: { ...INITIAL_IMAGE_TRANSFORM }, moved: false, fromPinch: false, transitionCleared: false });

  // 双击检测记录
  const lastTapRef = useRef<{ time: number; x: number; y: number }>({ time: 0, x: 0, y: 0 });
  const justDoubleTappedRef = useRef(false);
  const pendingSingleTapTimerRef = useRef<number | null>(null);
  const lastTouchTapEndRef = useRef<number>(0);
  const lastDragEndRef = useRef<number>(0);
  const reboundTimerRef = useRef<number | null>(null);
  const resetChromeOpacityPendingRef = useRef(false);
  const zoomBadgeTimerRef = useRef<number | null>(null);

  // 换图进场动画：nonce 递增让 img 重挂载重播对应方向的滑入动画，重挂载同时天然丢弃
  // 跟手期间写入的内联 transform（不会残留），dir 记录是左滑（next）还是右滑（prev）
  const [swap, setSwap] = useState<{ nonce: number; dir: 'prev' | 'next' }>({ nonce: 0, dir: 'next' });

  // 重新打开（open 上升沿）复位换图标记：本次打开的首帧走 pop-in，而不是沿用上次滑入方向。
  // 渲染期同步收敛的 setState（React 官方「props 变化时调整 state」模式），不会闪一帧。
  const wasOpenRef = useRef(false);
  if (wasOpenRef.current !== open) {
    wasOpenRef.current = open;
    if (open && swap.nonce !== 0) setSwap({ nonce: 0, dir: 'next' });
  }

  const clearSingleTapTimer = (): void => {
    if (pendingSingleTapTimerRef.current !== null) {
      clearTimeout(pendingSingleTapTimerRef.current);
      pendingSingleTapTimerRef.current = null;
    }
  };

  const clearReboundTimer = (): void => {
    if (reboundTimerRef.current !== null) {
      clearTimeout(reboundTimerRef.current);
      reboundTimerRef.current = null;
    }
  };

  const setChromeTransitions = (val: string): void => {
    // hasHeader 态 btnRef 位于 headerRef 子树内，统一由 headerRef 控制以免双重叠加
    const els = hasHeader ? [headerRef.current, navRef.current] : [btnRef.current, navRef.current];
    for (const el of els) {
      if (el) el.style.transition = val;
    }
  };

  const clearAllTransitions = (): void => {
    if (imgRef.current) imgRef.current.style.transition = '';
    if (containerRef.current) containerRef.current.style.transition = '';
    setChromeTransitions('');
  };

  const scheduleClearTransition = (delayMs = 230, resetChromeOpacity = false): void => {
    clearReboundTimer();
    resetChromeOpacityPendingRef.current = resetChromeOpacity;
    reboundTimerRef.current = window.setTimeout(() => {
      reboundTimerRef.current = null;
      if (resetChromeOpacity) setChromeOpacity('');
      clearAllTransitions();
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

  const getViewportSize = (): { W: number; H: number } => ({
    W: containerRef.current?.clientWidth || window.innerWidth || 375,
    H: containerRef.current?.clientHeight || window.innerHeight || 667,
  });

  const getMaxScale = (): number => {
    const img = imgRef.current;
    if (!img) return computeImageMaxScale(0, 0);
    return computeImageMaxScale(img.naturalWidth, img.clientWidth, img.naturalHeight, img.clientHeight);
  };

  // 计算当前 scale 下的平移边界限制
  const getBounds = (scale: number): { maxX: number; maxY: number } => {
    const { W, H } = getViewportSize();
    const baseW = imgRef.current?.clientWidth || W;
    const baseH = imgRef.current?.clientHeight || H;
    return computeImagePanBounds(W, H, baseW, baseH, scale, 10, 20);
  };

  const clampBounds = (scale: number, x: number, y: number): { x: number; y: number } =>
    clampImagePan(x, y, getBounds(scale));

  const applyTransform = (tr: ImageTransform): void => {
    transformRef.current = tr;
    if (imgRef.current) {
      imgRef.current.style.transform = `translate3d(${tr.x.toFixed(1)}px, ${tr.y.toFixed(1)}px, 0) scale(${tr.scale.toFixed(3)})`;
    }
  };

  const setChromeOpacity = (val: string, transition?: string): void => {
    if (val === '') resetChromeOpacityPendingRef.current = false;
    // hasHeader 态 btnRef 位于 headerRef 子树内，同时写 opacity 会造成 fade² 过度变淡
    const els = hasHeader ? [headerRef.current, navRef.current] : [btnRef.current, navRef.current];
    for (const el of els) {
      if (!el) continue;
      if (transition !== undefined) el.style.transition = transition;
      el.style.opacity = val;
    }
  };

  // 换图或重开时复位缩放/平移，并清掉手势残留的内联样式与挂起定时器；
  // 离场阶段（!open && mounted）绝不清空视觉内联样式与 chromeHidden，保住下拉飞出与放大淡出动画。
  const prevOpenCurRef = useRef<{ open: boolean; cur: string | null }>({ open: false, cur: null });
  useEffect(() => {
    const prev = prevOpenCurRef.current;
    prevOpenCurRef.current = { open, cur };

    if (!mounted) {
      clearReboundTimer();
      resetChromeOpacityPendingRef.current = false;
      clearSingleTapTimer();
      clearZoomBadgeTimer();
      transformRef.current = { ...INITIAL_IMAGE_TRANSFORM };
      modeRef.current = 'none';
      justDoubleTappedRef.current = false;
      setChromeHidden(false);
      setZoomBadge(null);
      return;
    }

    if (!open) {
      // 离场期：只停掉未决交互定时器与手势状态，保留当前视觉姿态淡出
      clearSingleTapTimer();
      clearZoomBadgeTimer();
      modeRef.current = 'none';
      justDoubleTappedRef.current = false;
      dragGestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false, moved: false, fromPinch: false };
      setZoomBadge(null);
      return;
    }

    if (!prev.open || prev.cur !== cur) {
      clearReboundTimer();
      resetChromeOpacityPendingRef.current = false;
      clearSingleTapTimer();
      clearZoomBadgeTimer();
      transformRef.current = { ...INITIAL_IMAGE_TRANSFORM };
      modeRef.current = 'none';
      justDoubleTappedRef.current = false;
      dragGestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false, moved: false, fromPinch: false };
      setChromeHidden(false);
      setZoomBadge(null);
      if (containerRef.current) {
        containerRef.current.style.backgroundColor = '';
        containerRef.current.style.transition = '';
      }
      if (imgRef.current) {
        imgRef.current.style.transform = '';
        imgRef.current.style.opacity = '';
        imgRef.current.style.transition = '';
        imgRef.current.style.animation = '';
      }
      for (const el of [btnRef.current, headerRef.current, navRef.current]) {
        if (!el) continue;
        el.style.opacity = '';
        el.style.transition = '';
      }
    }
  }, [cur, open, mounted]);

  // 卸载兜底清理全部定时器
  useEffect(
    () => () => {
      clearSingleTapTimer();
      clearZoomBadgeTimer();
      clearReboundTimer();
    },
    [],
  );

  // 打开图片时主动收起可能顶出的系统软键盘，防输入法遮挡视口
  useEffect(() => {
    if (open && typeof document !== 'undefined') {
      (document.activeElement as HTMLElement)?.blur?.();
    }
  }, [open]);

  /**
   * 触发换图：只在目标槽位已就绪时切换（空槽位/越界一律不动，避免切到空图即关闭）；
   * 只回调父级写回 index，跟手位移由 img 重挂载丢弃，新图以滑入动画进场。
   */
  const swapTo = (dir: 'prev' | 'next'): void => {
    if (index === null) return;
    const target = dir === 'next' ? index + 1 : index - 1;
    if (target < 0 || target >= srcs.length || !srcs[target]) return;
    // 抑制拖拽/连点后浏览器合成的 click，防被当成轻点关闭灯箱
    lastDragEndRef.current = Date.now();
    setSwap((s) => ({ nonce: s.nonce + 1, dir }));
    onIndexChange(target);
  };

  /** 换图手势未达阈值或到边界时的弹性回弹归位（清掉跟手写入的内联位移）。 */
  const reboundSwap = (): void => {
    if (imgRef.current) {
      imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1), opacity 220ms ease-out';
      imgRef.current.style.transform = 'translate3d(0, 0, 0) scale(1)';
      imgRef.current.style.opacity = '1';
    }
    scheduleClearTransition(230);
  };

  const onTouchStart = (e: React.TouchEvent): void => {
    if (leaving || !lastSrcRef.current) return;
    // 先取消可能挂起的 260ms 单击定时，确保点顶栏/翻页按钮时不被前一次轻点误关
    clearSingleTapTimer();
    if ((e.target as HTMLElement | null)?.closest?.('button, [data-lightbox-chrome]')) return;
    clearReboundTimer();
    // 回弹过渡 230ms 内被新手势（双击/pinch/轻触）打断时，先清掉待复位内联 opacity: '1'，
    // 防止压死放大态 Tailwind opacity-0 导致顶栏无法隐藏。
    if (resetChromeOpacityPendingRef.current) setChromeOpacity('');
    // 换图滑入动画期间开始新手势：先停掉动画，否则动画的 transform 会盖住跟手位移
    if (imgRef.current) imgRef.current.style.animation = 'none';

    // 双指触摸 -> 开启 Pinch-to-zoom
    if (e.touches.length === 2) {
      const t1 = e.touches[0]!;
      const t2 = e.touches[1]!;
      const d0 = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
      const c0 = { x: (t1.clientX + t2.clientX) / 2, y: (t1.clientY + t2.clientY) / 2 };
      modeRef.current = 'pinch';
      // 双击按住后落下第二指进入 pinch：必须清零双击锁，避免 pinch 收尾的 touchend 被吞掉
      justDoubleTappedRef.current = false;
      lastTapRef.current = { time: 0, x: 0, y: 0 };
      // 若从 1x 下拉/横滑途中落入第二指切入 pinch，先还原拖动残留的位移/透明/变暗样式
      if (dragGestureRef.current.locked === 'down' || dragGestureRef.current.locked === 'next' || dragGestureRef.current.locked === 'prev') {
        if (containerRef.current) containerRef.current.style.backgroundColor = '';
        if (imgRef.current) {
          imgRef.current.style.opacity = '';
          imgRef.current.style.transform = '';
        }
        setChromeOpacity('');
      }
      // 丢弃单指拖动锁：否则 pinch 收尾的第二次 touchend 会拿旧 samples 误判成换图/关闭
      dragGestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false, moved: false, fromPinch: false };
      pinchGestureRef.current = {
        d0,
        c0,
        startTransform: { ...transformRef.current },
      };
      clearAllTransitions();
      if (imgRef.current) imgRef.current.style.transition = 'none';
      if (containerRef.current) containerRef.current.style.transition = 'none';
      return;
    }

    // 单指触摸
    if (e.touches.length === 1) {
      const t1 = e.touches[0]!;
      const now = performance.now();

      // 检测双击（间隔 < 250ms 且位移 < 24px）
      const dt = now - lastTapRef.current.time;
      const dist = Math.hypot(t1.clientX - lastTapRef.current.x, t1.clientY - lastTapRef.current.y);
      if (dt < DOUBLE_TAP_WINDOW_MS && dist < 24) {
        // 双击响应
        lastTapRef.current = { time: 0, x: 0, y: 0 };
        justDoubleTappedRef.current = true;
        lastDragEndRef.current = Date.now();
        haptics.impact('light');
        // 清掉第一击按下时写给顶栏的 transition: none，保证 CSS duration-200 渐变生效
        setChromeTransitions('');
        if (containerRef.current) containerRef.current.style.transition = '';
        if (imgRef.current) {
          imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
        }
        if (transformRef.current.scale > 1.1) {
          // 当前已放大 -> 双击还原至 1x
          applyTransform({ ...INITIAL_IMAGE_TRANSFORM });
          setChromeHidden(false);
          showTransientZoomBadge(1, false);
        } else {
          // 当前 1x -> 双击以点击处为中心放大至 2.5x
          const { W, H } = getViewportSize();
          const raw = computeDoubleTapTransform(
            { x: t1.clientX, y: t1.clientY },
            { x: W / 2, y: H / 2 },
            IMAGE_DOUBLE_TAP_SCALE,
          );
          const clamped = clampBounds(raw.scale, raw.x, raw.y);
          applyTransform({ scale: raw.scale, ...clamped });
          if (hasHeader) setChromeHidden(true);
          showTransientZoomBadge(raw.scale, true);
        }
        scheduleClearTransition(230);
        modeRef.current = 'none';
        return;
      }
      justDoubleTappedRef.current = false;
      lastTapRef.current = { time: now, x: t1.clientX, y: t1.clientY };

      // 如果当前正处于放大态 -> 进入单指平移（Pan），放大态横向拖动也只平移不换图
      if (transformRef.current.scale > IMAGE_ZOOMED_THRESHOLD) {
        modeRef.current = 'pan';
        panGestureRef.current = {
          startX: t1.clientX,
          startY: t1.clientY,
          initialTransform: { ...transformRef.current },
          moved: false,
          fromPinch: false,
          transitionCleared: false,
        };
        clearAllTransitions();
        if (imgRef.current) imgRef.current.style.transition = 'none';
        return;
      }

      // 当前处于 1x 态 -> 进入单指拖拽检测（横向换图 / 纵向下拉关闭）
      modeRef.current = 'drag';
      dragGestureRef.current = {
        x0: t1.clientX,
        y0: t1.clientY,
        samples: [{ x: t1.clientX, y: t1.clientY, t: now }],
        locked: null,
        isDragging: false,
        moved: false,
        fromPinch: false,
      };
      if (imgRef.current) imgRef.current.style.transition = 'none';
      if (containerRef.current) containerRef.current.style.transition = 'none';
      setChromeTransitions('none');
    }
  };

  const onTouchMove = (e: React.TouchEvent): void => {
    if (leaving || !lastSrcRef.current) return;

    // 1. 双指 Pinch 缩放
    if (modeRef.current === 'pinch' && e.touches.length === 2) {
      const t1 = e.touches[0]!;
      const t2 = e.touches[1]!;
      const d1 = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
      const c1 = { x: (t1.clientX + t2.clientX) / 2, y: (t1.clientY + t2.clientY) / 2 };
      const { d0, c0, startTransform } = pinchGestureRef.current;
      const { W, H } = getViewportSize();
      const next = computePinchTransform(
        startTransform,
        d0,
        c0,
        d1,
        c1,
        { x: W / 2, y: H / 2 },
        getMaxScale(),
      );

      applyTransform(next);
      if (hasHeader && next.scale > 1.15) setChromeHidden(true);
      showTransientZoomBadge(next.scale, false);
      return;
    }

    // 2. 放大态单指平移（Pan）
    if (modeRef.current === 'pan' && e.touches.length === 1) {
      // 2→1 续接平移时若还挂着 pinch 回弹过渡，立刻取消防前 220ms 拖尾；
      // 保留 fromPinch 标记至下次 onTouchStart，防止 ≤3px 微抖在抬手时误翻转顶栏。
      if ((!panGestureRef.current.transitionCleared && panGestureRef.current.fromPinch) || reboundTimerRef.current !== null) {
        panGestureRef.current.transitionCleared = true;
        clearReboundTimer();
        clearAllTransitions();
        if (imgRef.current) imgRef.current.style.transition = 'none';
      }
      const t1 = e.touches[0]!;
      const { startX, startY, initialTransform } = panGestureRef.current;
      const dx = t1.clientX - startX;
      const dy = t1.clientY - startY;
      if (Math.hypot(dx, dy) > 3) {
        panGestureRef.current.moved = true;
        lastTapRef.current = { time: 0, x: 0, y: 0 };
      }

      const rawX = initialTransform.x + dx;
      const rawY = initialTransform.y + dy;
      const { maxX, maxY } = getBounds(initialTransform.scale);

      applyTransform({
        scale: initialTransform.scale,
        x: dampOutOfBounds(rawX, maxX, IMAGE_EDGE_DAMPING),
        y: dampOutOfBounds(rawY, maxY, IMAGE_EDGE_DAMPING),
      });
      return;
    }

    // 3. 1x 态单指拖拽：先做方向锁，横向主导 = 换图跟手，纵向主导 = 下拉关闭跟手
    if (modeRef.current === 'drag' && e.touches.length === 1) {
      const g = dragGestureRef.current;
      if (!g.samples.length) return;
      if (g.fromPinch || reboundTimerRef.current !== null) {
        clearReboundTimer();
        clearAllTransitions();
        if (imgRef.current) imgRef.current.style.transition = 'none';
        if (containerRef.current) containerRef.current.style.transition = 'none';
        setChromeTransitions('none');
      }
      const t1 = e.touches[0]!;
      const now = performance.now();
      const dx = t1.clientX - g.x0;
      const dy = t1.clientY - g.y0;

      g.samples.push({ x: t1.clientX, y: t1.clientY, t: now });
      if (g.samples.length > 5) g.samples.shift();

      if (g.locked === null) {
        const dist = Math.hypot(dx, dy);
        if (dist >= DIRECTION_LOCK_PX) {
          g.moved = true;
          lastTapRef.current = { time: 0, x: 0, y: 0 };
          if (Math.abs(dx) > Math.abs(dy) * 1.2) {
            // 水平主导 -> 换图（左滑 = 下一张，右滑 = 上一张）
            g.locked = dx < 0 ? 'next' : 'prev';
          } else if (dy > 0 && dy >= Math.abs(dx) * 0.5) {
            g.locked = 'down';
            g.isDragging = true;
          } else {
            g.locked = 'other';
          }
        }
      }

      if (g.locked === 'down') {
        let scale: number;
        let alpha: number;
        let transX: number;
        let transY: number;

        if (dy > 0) {
          scale = Math.max(0.55, 1 - dy / 1000);
          alpha = Math.max(0, 0.88 * (1 - dy / 300));
          transX = dx * 0.35;
          transY = dy;
        } else {
          // 向上轻微阻尼
          scale = 1;
          alpha = 0.88;
          transX = dx * 0.2;
          transY = dy * 0.2;
        }

        if (containerRef.current) {
          containerRef.current.style.backgroundColor = `rgba(0, 0, 0, ${alpha.toFixed(3)})`;
        }
        if (imgRef.current) {
          imgRef.current.style.transform = `translate3d(${transX.toFixed(1)}px, ${transY.toFixed(1)}px, 0) scale(${scale.toFixed(3)})`;
        }
        const fade = `${Math.max(0, 1 - dy / 100).toFixed(2)}`;
        setChromeOpacity(fade);
      } else if (g.locked === 'next' || g.locked === 'prev') {
        // 跟手位移：目标图不存在（数组边界/空槽位）时施加 0.35 阻尼，换不出去
        const reachable = g.locked === 'next' ? canNext : canPrev;
        const follow = reachable ? dx : dx * IMAGE_EDGE_DAMPING;
        const { W } = getViewportSize();
        const progress = Math.min(1, Math.abs(dx) / Math.max(1, W));
        if (imgRef.current) {
          imgRef.current.style.transform = `translate3d(${follow.toFixed(1)}px, 0, 0) scale(${(1 - progress * 0.06).toFixed(3)})`;
          imgRef.current.style.opacity = `${(1 - progress * 0.25).toFixed(2)}`;
        }
      }
    }
  };

  const onTouchEnd = (e: React.TouchEvent): void => {
    // 双击第二击抬手时刷新防抖戳（防长按第二击 >300ms 后合成 click 穿透误关）
    if (justDoubleTappedRef.current) {
      if (e.touches.length === 0) {
        justDoubleTappedRef.current = false;
        lastDragEndRef.current = Date.now();
      }
      return;
    }

    // 1. 双指 Pinch 结束
    if (modeRef.current === 'pinch') {
      if (leaving) {
        modeRef.current = 'none';
        return;
      }
      lastDragEndRef.current = Date.now();
      const current = transformRef.current;
      const maxScale = getMaxScale();
      let didRebound = false;
      if (current.scale < IMAGE_ZOOMED_THRESHOLD) {
        // 缩小至接近 1 -> 弹性复位回 1x
        didRebound = true;
        if (imgRef.current) {
          imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
        }
        applyTransform({ ...INITIAL_IMAGE_TRANSFORM });
        setChromeHidden(false);
        showTransientZoomBadge(1, false);
        haptics.impact('light');
      } else {
        const clampedScale = Math.min(maxScale, Math.max(IMAGE_MIN_SCALE, current.scale));
        const clampedPos = clampBounds(clampedScale, current.x, current.y);
        didRebound =
          Math.abs(clampedScale - current.scale) > 0.001 ||
          Math.abs(clampedPos.x - current.x) > 0.5 ||
          Math.abs(clampedPos.y - current.y) > 0.5;
        if (didRebound && imgRef.current) {
          imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
        }
        applyTransform({ scale: clampedScale, ...clampedPos });
        if (hasHeader && clampedScale > 1.15) setChromeHidden(true);
        showTransientZoomBadge(clampedScale, true);
      }
      if (didRebound) scheduleClearTransition(230);
      else clearAllTransitions();
      // 放大态自动隐藏顶栏前释放内联 transition: none，保住 CSS duration-200 渐变
      if (hasHeader && transformRef.current.scale > 1.15) setChromeTransitions('');
      dragGestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false, moved: false, fromPinch: false };
      // 还留着一根手指（另一根先抬起）时按当前缩放态无缝续接（标记 fromPinch=true，
      // 确保自然 2→1 错峰抬起第二指时绝不把残余抬指误判为轻点关闭或翻转顶栏）。
      if (e.touches.length === 1) {
        const t1 = e.touches[0]!;
        if (transformRef.current.scale > IMAGE_ZOOMED_THRESHOLD) {
          modeRef.current = 'pan';
          panGestureRef.current = {
            startX: t1.clientX,
            startY: t1.clientY,
            initialTransform: { ...transformRef.current },
            moved: false,
            fromPinch: true,
            transitionCleared: false,
          };
        } else {
          modeRef.current = 'drag';
          dragGestureRef.current = {
            x0: t1.clientX,
            y0: t1.clientY,
            samples: [{ x: t1.clientX, y: t1.clientY, t: performance.now() }],
            locked: null,
            isDragging: false,
            moved: false,
            fromPinch: true,
          };
        }
        return;
      }
      modeRef.current = 'none';
      return;
    }

    // 2. 放大态单指平移（Pan）结束
    if (modeRef.current === 'pan') {
      const pan = panGestureRef.current;
      if (pan.moved) {
        lastDragEndRef.current = Date.now();
        const current = transformRef.current;
        const clamped = clampBounds(current.scale, current.x, current.y);
        if (current.x !== clamped.x || current.y !== clamped.y) {
          if (imgRef.current) {
            imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
          }
          applyTransform({ scale: current.scale, ...clamped });
          scheduleClearTransition(230);
        }
      } else if (pan.fromPinch) {
        // 2→1 错峰松手：只抑制合成 click，绝不翻转顶栏
        lastDragEndRef.current = Date.now();
      } else if (!leaving) {
        // 放大态轻点：绝不误关灯箱；抑制紧随的合成 click，等待双击窗口结束后仅切换顶栏显隐
        lastTouchTapEndRef.current = Date.now();
        clearSingleTapTimer();
        if (hasHeader) {
          pendingSingleTapTimerRef.current = window.setTimeout(() => {
            pendingSingleTapTimerRef.current = null;
            setChromeHidden((v) => !v);
          }, SINGLE_TAP_DELAY_MS);
        }
      }
      modeRef.current = 'none';
      return;
    }

    // 3. 1x 态横向换图松手判定
    const g = dragGestureRef.current;
    if (g.locked === 'next' || g.locked === 'prev') {
      const samples = g.samples;
      const first = samples[0]!;
      const last = samples[samples.length - 1]!;
      const dt = Math.max(1, last.t - first.t);
      const vx = (last.x - first.x) / dt;
      const dx = last.x - g.x0;
      const dir = g.locked;
      // 先把手势标记清干净，避免切换后残留状态影响下一轮
      dragGestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false, moved: false, fromPinch: false };
      modeRef.current = 'none';
      // 换图/回弹都算手势结束：抑制浏览器合成的 click，防「滑一下没切成却把灯箱关了」
      lastDragEndRef.current = Date.now();

      const towardTarget = dir === 'next' ? dx < 0 : dx > 0;
      const reachable = dir === 'next' ? canNext : canPrev;
      const passed = Math.abs(dx) > SWAP_COMMIT_PX || Math.abs(vx) > SWAP_COMMIT_V;
      if (!leaving && towardTarget && reachable && passed) {
        swapTo(dir);
      } else {
        // 未达阈值 / 掉头 / 到边界：弹性回弹归位，不换图
        reboundSwap();
      }
      return;
    }

    // 4. 1x 态下拉退出（Pull）结束 / 或 1x 态纯轻点
    if (!g.isDragging || g.locked !== 'down' || leaving) {
      const fromPinch = g.fromPinch;
      const wasCleanTap = modeRef.current === 'drag' && !g.moved && !fromPinch && g.locked === null && !leaving;
      dragGestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false, moved: false, fromPinch: false };
      modeRef.current = 'none';
      // 2→1 错峰抬指时不清空正在播放的 1x pinch 回弹过渡
      if (!fromPinch) clearAllTransitions();
      if (fromPinch) {
        lastDragEndRef.current = Date.now();
      } else if (wasCleanTap) {
        // 抑制 touch-action: none 下立即合成的 click，延迟过双击窗口再关闭，
        // 彻底避免真机双击放大时第一击就把灯箱关掉。
        lastTouchTapEndRef.current = Date.now();
        clearSingleTapTimer();
        pendingSingleTapTimerRef.current = window.setTimeout(() => {
          pendingSingleTapTimerRef.current = null;
          onClose();
        }, SINGLE_TAP_DELAY_MS);
      }
      return;
    }

    lastDragEndRef.current = Date.now();
    const samples = g.samples;
    const first = samples[0]!;
    const last = samples[samples.length - 1]!;
    const dt = Math.max(1, last.t - first.t);
    const vy = (last.y - first.y) / dt;
    const dy = last.y - g.y0;
    const dx = last.x - g.x0;

    const shouldClose = dy > 80 || (dy > 30 && vy > 0.4);

    if (shouldClose) {
      if (containerRef.current) {
        containerRef.current.style.transition = 'background-color 200ms cubic-bezier(0.32, 0.72, 0, 1)';
        containerRef.current.style.backgroundColor = 'rgba(0, 0, 0, 0)';
      }
      if (imgRef.current) {
        imgRef.current.style.transition = 'transform 200ms cubic-bezier(0.32, 0.72, 0, 1), opacity 180ms ease-out';
        imgRef.current.style.transform = `translate3d(${(dx * 0.35).toFixed(1)}px, ${(dy + 180).toFixed(1)}px, 0) scale(0.6)`;
        imgRef.current.style.opacity = '0';
      }
      setChromeOpacity('0', 'opacity 180ms ease-out');
      onClose();
    } else {
      // 弹性回弹
      if (containerRef.current) {
        containerRef.current.style.transition = 'background-color 220ms cubic-bezier(0.32, 0.72, 0, 1)';
        containerRef.current.style.backgroundColor = 'rgba(0, 0, 0, 0.88)';
      }
      if (imgRef.current) {
        imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
        imgRef.current.style.transform = 'translate3d(0, 0, 0) scale(1)';
      }
      setChromeOpacity('1', 'opacity 220ms ease-out');
      // 过渡结束后清除内联 opacity: '1'，确保放大态 CSS opacity-0 可正常隐藏顶栏
      scheduleClearTransition(230, true);
    }
    dragGestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false, moved: false, fromPinch: false };
    modeRef.current = 'none';
  };

  /** 系统打断触控（来电/侧滑返回/下拉通知栏/三指截屏）：只复位回弹，绝不提交关闭/切图/翻顶栏。 */
  const onTouchCancel = (): void => {
    clearSingleTapTimer();
    justDoubleTappedRef.current = false;
    lastTapRef.current = { time: 0, x: 0, y: 0 };
    lastDragEndRef.current = Date.now();
    const prevMode = modeRef.current;
    modeRef.current = 'none';
    dragGestureRef.current = { x0: 0, y0: 0, samples: [], locked: null, isDragging: false, moved: false, fromPinch: false };
    if (prevMode === 'none' || leaving) return;

    const current = transformRef.current;
    if (current.scale < IMAGE_ZOOMED_THRESHOLD) {
      if (containerRef.current) {
        containerRef.current.style.transition = 'background-color 220ms cubic-bezier(0.32, 0.72, 0, 1)';
        containerRef.current.style.backgroundColor = 'rgba(0, 0, 0, 0.88)';
      }
      if (imgRef.current) {
        imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1), opacity 220ms ease-out';
        imgRef.current.style.opacity = '1';
      }
      applyTransform({ ...INITIAL_IMAGE_TRANSFORM });
      // 从放大态捏小至 <1.05x 后被打断：同步恢复 chromeHidden=false，防 230ms 后内联 opacity 清空时顶栏永久隐形
      setChromeHidden(false);
      setChromeOpacity('1', 'opacity 220ms ease-out');
      showTransientZoomBadge(1, false);
      // 过渡结束后清除内联 opacity: '1'，确保放大态 CSS opacity-0 可正常隐藏顶栏
      scheduleClearTransition(230, true);
    } else {
      const clampedScale = Math.min(getMaxScale(), Math.max(IMAGE_MIN_SCALE, current.scale));
      const clampedPos = clampBounds(clampedScale, current.x, current.y);
      if (imgRef.current) {
        imgRef.current.style.transition = 'transform 220ms cubic-bezier(0.32, 0.72, 0, 1)';
      }
      applyTransform({ scale: clampedScale, ...clampedPos });
      showTransientZoomBadge(clampedScale, true);
      scheduleClearTransition(230);
    }
  };

  const onContainerClick = (): void => {
    // 拖拽平移/双击/换图刚结束 300ms 内抑制浏览器合成的 click 事件，防误触关闭
    if (Date.now() - lastDragEndRef.current < 300) return;
    // 触屏单点已交由 pendingSingleTapTimerRef 延迟裁决（避开双击首击误关）
    if (Date.now() - lastTouchTapEndRef.current < 450) return;
    // 放大态点击绝不关闭（有顶栏时切换顶栏显隐）
    if (transformRef.current.scale > IMAGE_ZOOMED_THRESHOLD) {
      if (hasHeader) setChromeHidden((v) => !v);
      return;
    }
    onClose();
  };

  if (!mounted) return null;
  const shown = lastSrcRef.current;
  const multi = leaving ? lastCountRef.current > 1 : srcs.length > 1;
  const closeButton = (
    <button
      ref={btnRef}
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
      aria-label={t('close')}
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[15px] text-white transition-opacity active:scale-95"
      style={{ background: 'rgba(255,255,255,0.14)' }}
    >
      ✕
    </button>
  );

  const node = (
    <div
      ref={containerRef}
      className={`fixed inset-0 ${MOBILE_Z_CLASS.highSheet} flex items-center justify-center ${leaving ? 'overlay-out' : 'overlay-in'}`}
      style={{
        background: 'rgba(0,0,0,0.88)',
        pointerEvents: leaving ? 'none' : undefined,
        touchAction: 'none',
        userSelect: 'none',
        WebkitUserSelect: 'none',
      }}
      onClick={onContainerClick}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchCancel}
      role="dialog"
      aria-label={t('imagePreview')}
    >
      {shown ? (
        <img
          key={swap.nonce}
          ref={imgRef}
          src={shown}
          alt=""
          draggable={false}
          className={`max-h-full max-w-full select-none object-contain ${
            leaving ? 'pop-out' : swap.nonce > 0 ? (swap.dir === 'next' ? 'img-swap-in-left' : 'img-swap-in-right') : 'pop-in'
          }`}
          style={{
            maxHeight: 'calc(100% - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 24px)',
            maxWidth: 'calc(100% - 16px)',
          }}
        />
      ) : emptyContent ? (
        <div onClick={(e) => e.stopPropagation()} className="flex max-w-full flex-col items-center justify-center px-6 text-center">
          {emptyContent}
        </div>
      ) : null}

      {hasHeader ? (
        <div
          ref={headerRef}
          data-lightbox-chrome="header"
          onClick={(e) => e.stopPropagation()}
          className={`absolute inset-x-0 top-0 flex items-center gap-2 transition-opacity duration-200 ${
            chromeHidden ? 'pointer-events-none opacity-0' : 'opacity-100'
          }`}
          style={{
            paddingTop: 'max(12px, env(safe-area-inset-top, 12px))',
            paddingBottom: '20px',
            paddingLeft: 'max(14px, env(safe-area-inset-left, 14px))',
            paddingRight: 'max(14px, env(safe-area-inset-right, 14px))',
            background: 'linear-gradient(to bottom, rgba(0,0,0,0.62) 0%, rgba(0,0,0,0) 100%)',
          }}
        >
          <div className="min-w-0 flex-1">{headerLeft}</div>
          <div className="flex shrink-0 items-center gap-2">
            {headerActions}
            {closeButton}
          </div>
        </div>
      ) : (
        <button
          ref={btnRef}
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          aria-label={t('close')}
          className="absolute flex h-9 w-9 items-center justify-center rounded-full text-[15px] text-white transition-opacity"
          style={{
            top: 'max(14px, env(safe-area-inset-top, 14px))',
            right: 'max(14px, env(safe-area-inset-right, 14px))',
            background: 'rgba(255,255,255,0.14)',
          }}
        >
          ✕
        </button>
      )}

      {(zoomBadge || footerNotice) && (
        <div
          className="pointer-events-none absolute inset-x-0 flex flex-col items-center gap-1.5"
          style={{
            bottom: multi
              ? 'max(52px, calc(env(safe-area-inset-bottom, 16px) + 36px))'
              : 'max(20px, env(safe-area-inset-bottom, 20px))',
          }}
        >
          {zoomBadge && (
            <div
              data-testid="lightbox-zoom-badge"
              className="rounded-full px-2.5 py-1 font-mono text-[11.5px] leading-none tabular-nums text-white"
              style={{ background: 'rgba(0,0,0,0.58)' }}
            >
              {zoomBadge}
            </div>
          )}
          {footerNotice}
        </div>
      )}

      {/* 多图才显换图控件——容器 pointer-events-none 让空白处仍可轻点关闭，按钮自身恢复事件；
          容器再兜一层 stopPropagation —— 禁用态箭头的合成 click 不会触发按钮 onClick，
          若不拦会在遮罩层冒泡成轻点关闭 */}
      {multi && (
        <div ref={navRef} className="pointer-events-none absolute inset-0" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              swapTo('prev');
            }}
            aria-disabled={!canPrev}
            aria-label={t('imagePrev')}
            className={`pointer-events-auto absolute top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full text-white transition-opacity ${canPrev ? '' : 'opacity-30'}`}
            style={{
              left: 'max(12px, env(safe-area-inset-left, 12px))',
              background: 'rgba(255,255,255,0.14)',
            }}
          >
            <ChevronLeft size={22} strokeWidth={2} />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              swapTo('next');
            }}
            aria-disabled={!canNext}
            aria-label={t('imageNext')}
            className={`pointer-events-auto absolute top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full text-white transition-opacity ${canNext ? '' : 'opacity-30'}`}
            style={{
              right: 'max(12px, env(safe-area-inset-right, 12px))',
              background: 'rgba(255,255,255,0.14)',
            }}
          >
            <ChevronRight size={22} strokeWidth={2} />
          </button>
          <div
            className="absolute left-1/2 -translate-x-1/2 rounded-full px-2.5 py-1 text-[11.5px] leading-none text-white"
            style={{
              bottom: 'max(16px, env(safe-area-inset-bottom, 16px))',
              background: 'rgba(255,255,255,0.14)',
            }}
          >
            {t('imageCounter', { n: lastIndexRef.current + 1, m: Math.max(lastCountRef.current, srcs.length) })}
          </div>
        </div>
      )}
    </div>
  );

  return portal && typeof document !== 'undefined' ? createPortal(node, document.body) : node;
}
