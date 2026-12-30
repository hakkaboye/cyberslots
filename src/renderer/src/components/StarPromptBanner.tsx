/**
 * StarPromptBanner — 克制 GitHub Star 引导轻浮卡（顶部居中，复用 topOverlayStore 最低槽位）。
 *
 * 非模态、不抢焦点：
 *  - 优先级排在全部通知与应用更新公告卡之后（`starPrompt: 6`），且在任何 window 模态层打开时抑制；
 *  - 三段式绘制确认：
 *    1) 主进程推 `candidateReady`（不扣次）；
 *    2) 拿到槽位且可见无模态后调 `claimReveal()` 获取临时 `revealToken`（仍不扣次）；
 *    3) 真正绘制后（非 null）在 `useEffect` 回传 `confirmReveal(revealToken)` 才正式递增 `promptCount`；
 *  - 20 秒真暂停倒数：悬停、失槽、模态打开、页面不可见期间冻结剩余毫秒，恢复后接着倒数；
 *  - Dock 让位带内边距补偿（确保卡片本体至少保留 320px，视口自身允许时）。
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Star, X } from 'lucide-react';

import { STAR_PROMPT_AUTO_HIDE_MS } from '@shared/starPrompt';
import { dockRect, useLayoutWake } from '../hooks/useAirspaceIntersection';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { useT } from '../i18n';
import { useWindowLayerOpen } from '../layers/LayerScope';
import { Z_INDEX } from '../layers/zIndex';
import { useStarPromptStore } from '../store/starPromptStore';
import { useTopOverlaySlot } from '../store/topOverlayStore';
import { IconButton } from './IconButton';

const DOCK_POLL_MS = 250;
/** 卡片最小内容宽 320px + 外层 wrapper 左右 `px-4`（32px）。 */
const MIN_BANNER_CARD_PX = 320;
const WRAPPER_PADDING_X_PX = 32;
const MIN_BANNER_CONTAINER_PX = MIN_BANNER_CARD_PX + WRAPPER_PADDING_X_PX;

const PRIMARY_BTN =
  'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-accent px-2.5 py-1 text-[12px] font-medium text-white transition hover:opacity-90 active:scale-[0.98]';
const SECONDARY_BTN =
  'inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-xl bg-bg-hover/70 px-2.5 py-1 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-[0.98]';
const TEXT_BTN =
  'inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-xl px-2 py-1 text-[12px] text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-[0.98]';

export default function StarPromptBanner({ suppressed }: { suppressed: boolean }): JSX.Element | null {
  const t = useT();
  const state = useStarPromptStore((s) => s.state);
  const claimReveal = useStarPromptStore((s) => s.claimReveal);
  const confirmReveal = useStarPromptStore((s) => s.confirmReveal);
  const openRepo = useStarPromptStore((s) => s.open);
  const snooze = useStarPromptStore((s) => s.snooze);
  const dismiss = useStarPromptStore((s) => s.dismiss);
  const hideCard = useStarPromptStore((s) => s.hideCard);
  const windowModalOpen = useWindowLayerOpen();
  const [docVisible, setDocVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState === 'visible',
  );
  const [hovered, setHovered] = useState(false);
  const [dockInset, setDockInset] = useState(0);
  const remainingMsRef = useRef(STAR_PROMPT_AUTO_HIDE_MS);
  const tickStartedAtRef = useRef<number | null>(null);
  const prevVisibleRef = useRef(false);
  const claimingRef = useRef(false);
  const confirmedTokenRef = useRef<string | null>(null);
  const wake = useLayoutWake();

  const blocked = suppressed || windowModalOpen;
  const open = state?.cardVisible === true && !blocked;
  const wantsSlot = (state?.candidateReady === true || state?.cardVisible === true) && !blocked;
  const { menuOpen, leaving } = useMenuAnimation(open);
  // 所有 Hook 必须在 early return 之前（React #310 防护红线）。
  const granted = useTopOverlaySlot('starPrompt', wantsSlot || (menuOpen && !blocked));
  const willPaint = menuOpen && granted && !!state && !blocked;

  // 监听页面可见态（窗口最小化 / 隐藏时冻结倒数并暂缓 claimReveal / confirmReveal）。
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const sync = (): void => setDocVisible(document.visibilityState === 'visible');
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);

  // 第 2 段：真正拿到槽位且可见无模态后，向主进程申请临时展示令牌（仍不扣次）。
  // 直接读 document.visibilityState 防止同步 store 更新早于 React state 刷新导致的瞬态误申请。
  useEffect(() => {
    const isDocVisibleNow = typeof document === 'undefined' || document.visibilityState === 'visible';
    const readyToClaim =
      state?.candidateReady === true && !state.cardVisible && granted && !blocked && docVisible && isDocVisibleNow;
    if (!readyToClaim) {
      if (!state?.candidateReady) claimingRef.current = false;
      return;
    }
    if (claimingRef.current) return;
    claimingRef.current = true;
    void claimReveal();
  }, [state?.candidateReady, state?.cardVisible, granted, blocked, docVisible, claimReveal]);

  // 第 3 段：仅在卡片真正完成绘制且可见未抢占时回传令牌，触发主进程递增 promptCount。
  useEffect(() => {
    const token = state?.revealToken;
    if (!token) {
      confirmedTokenRef.current = null;
      return;
    }
    const isDocVisibleNow = typeof document === 'undefined' || document.visibilityState === 'visible';
    if (!willPaint || leaving || !docVisible || !isDocVisibleNow) return;
    if (confirmedTokenRef.current === token) return;
    confirmedTokenRef.current = token;
    void confirmReveal(token);
  }, [state?.revealToken, willPaint, leaving, docVisible, confirmReveal]);

  // 每次 cardVisible 从 false 跃迁到 true 时重置 20 秒倒计时预算。
  useEffect(() => {
    const visibleNow = state?.cardVisible === true;
    if (visibleNow && !prevVisibleRef.current) {
      remainingMsRef.current = STAR_PROMPT_AUTO_HIDE_MS;
      tickStartedAtRef.current = null;
    }
    prevVisibleRef.current = visibleNow;
  }, [state?.cardVisible]);

  // 20 秒真暂停自动收起：悬停 / 失槽 / 模态 / 不可见期间冻结剩余毫秒，恢复后接着倒数。
  const countingDown = open && granted && !hovered && docVisible;
  useEffect(() => {
    if (!open || !granted) {
      setHovered(false);
    }
    if (!countingDown) return;
    const remaining = Math.max(0, remainingMsRef.current);
    tickStartedAtRef.current = Date.now();
    const timer = setTimeout(() => {
      tickStartedAtRef.current = null;
      remainingMsRef.current = 0;
      void hideCard();
    }, remaining);
    return () => {
      clearTimeout(timer);
      if (tickStartedAtRef.current !== null) {
        remainingMsRef.current = Math.max(0, remainingMsRef.current - (Date.now() - tickStartedAtRef.current));
        tickStartedAtRef.current = null;
      }
    };
  }, [open, granted, countingDown, hideCard]);

  // 内置浏览器 Dock 让位：计入 wrapper 水平内边距，确保卡片本体至少保留 320px。
  useLayoutEffect(() => {
    if (!menuOpen) return;
    const measure = (): void => {
      const dock = dockRect();
      const rawInset = dock ? Math.max(0, window.innerWidth - dock.left) : 0;
      const maxInset = Math.max(0, window.innerWidth - MIN_BANNER_CONTAINER_PX);
      setDockInset(Math.min(rawInset, maxInset));
    };
    measure();
    const timer = window.setInterval(measure, DOCK_POLL_MS);
    return () => window.clearInterval(timer);
  }, [menuOpen, wake]);

  if (!willPaint) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed left-0 top-12 flex justify-center px-4 select-none"
      style={{ right: dockInset, zIndex: Z_INDEX.toast }}
    >
      <div
        data-star-prompt-banner
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        className={`w-full max-w-[560px] rounded-[20px] border border-line bg-bg-panel shadow-2xl ${
          leaving ? 'pop-out pointer-events-none' : 'pointer-events-auto pop-in'
        }`}
      >
        <div className="flex items-start gap-2 px-4 pt-3 pb-2">
          <Star size={15} className="mt-0.5 shrink-0 text-accent" />
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-semibold leading-[18px] text-ink">{t('starPromptTitle')}</div>
            <p className="mt-0.5 text-[11.5px] leading-normal text-ink-soft">{t('starPromptBody')}</p>
          </div>
          <IconButton
            bare
            onClick={() => void hideCard()}
            label={t('close')}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <X size={12} />
          </IconButton>
        </div>

        <div className="flex flex-wrap items-center gap-2 px-4 pb-3">
          <button
            type="button"
            data-star-prompt-open
            onClick={() => void openRepo(state.repoUrl)}
            className={PRIMARY_BTN}
          >
            <Star size={12} className="shrink-0" />
            {t('starPromptActionStar')}
          </button>
          <button
            type="button"
            data-star-prompt-later
            onClick={() => void snooze()}
            className={SECONDARY_BTN}
          >
            {t('starPromptActionLater')}
          </button>
          <button
            type="button"
            data-star-prompt-dismiss
            onClick={() => void dismiss()}
            className={TEXT_BTN}
          >
            {t('starPromptActionDismiss')}
          </button>
        </div>
      </div>
    </div>
  );
}
