import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { setJumpLockActive, setJumpTarget } from '../../services/jumpLockSignal';
import { OLDER_PAGE_MAX_WITH_ANCHOR, adaptivePageLimit, fetchOlderPage, learnPageBytes, useRemoteStore } from '../../store/remoteStore';
import { hasOlderMessages, runJumpOlderPaging, shouldAutoWarmOlder, type MessageWindow } from '../messageWindow';
import { itemTopInContent as measureItemTopInContent } from '../prependAnchor';
import {
  FULL_LOAD_PAGE,
  JUMP_DRIFT_MIN_PX,
  JUMP_FLIGHT_MS,
  JUMP_HIGHLIGHT_MS,
  JUMP_HOLD_MS,
  JUMP_INSTANT_PX,
  JUMP_MAX_RETARGETS,
  JUMP_MISSING_LOAD_OLDER_MS,
  JUMP_STABLE_FRAMES,
  JUMP_STALL_FRAMES,
  JUMP_TOLERANCE_PX,
  JUMP_TOP_PAD,
  saveScrollPos,
  trackOlderTask,
  type JumpAlign,
  type JumpLock,
  type JumpReason,
} from './sessionScrollHelpers';
import type { SessionSharedRefs } from './sessionSharedRefs';

export interface UseJumpLockParams {
  sessionId: string;
  refs: SessionSharedRefs;
  minStart?: number;
  loadOlder: (opts?: { auto?: boolean; manual?: boolean; trigger?: 'scroll' | 'program' }) => Promise<void>;
  enqueueWindowUpdate: (mutate: (cur: MessageWindow) => MessageWindow | null) => Promise<boolean>;
  queueAutoLoad?: (delay: number) => void;
  setAtBottom: Dispatch<SetStateAction<boolean>>;
  enableSearchHighlight?: boolean;
  /** 跨未加载历史跳转补页失败时触发的用户提示回调。 */
  onJumpError?: () => void;
}

export interface UseJumpLockResult {
  jumping: boolean;
  /** 目标消息尚未在当前窗口中，正在跨页拉取更早历史（供吸顶胶囊展示轻量加载反馈）。 */
  pagingOlder: boolean;
  cancelJump: (reason: JumpReason) => void;
  clearAllJumpFlash: () => void;
  assertJumpPosition: (alreadyCompensatedDelta?: number) => void;
  beginJumpToMessage: (messageId: string, opts?: { align?: JumpAlign; pagingOlder?: boolean }) => boolean;
  handleJumpToTurn: (msgId: string, align?: JumpAlign) => Promise<void>;
  handleJumpToQuestion: (msgId: string) => void;
}

export function useJumpLock({
  sessionId,
  refs,
  minStart = 0,
  loadOlder,
  enqueueWindowUpdate,
  queueAutoLoad,
  setAtBottom,
  enableSearchHighlight = true,
  onJumpError,
}: UseJumpLockParams): UseJumpLockResult {
  const {
    listRef,
    windowRef,
    loadingOlderRef,
    olderInFlightRef,
    pendingOlderLoadRef,
    pendingScrollOlderLoadRef,
    windowCommitPinRef,
    stickToBottomRef,
    switchGuardRef,
    lastScrollTopRef,
    lastScrollHeightRef,
    programmaticScrollTopRef,
    nearSettleTimerRef,
    nearSettleTopRef,
    nearSettleHeightRef,
    downwardAccumRef,
    userInterruptRef,
    downwardIntentRef,
    restoredRef,
    jumpEpochRef,
    jumpLockRef,
    refetchRef,
    cancelJumpRef,
    scrollCallbacksRef,
    jumpCallbacksRef,
  } = refs;

  const searchHighlight = useRemoteStore((s) => s.searchHighlight);

  /** 事务看门狗句柄（rAF 与 setTimeout 二选一，无 rAF 环境退化为 16ms 定时器）。 */
  const jumpRafRef = useRef(0);
  const jumpLoopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** hold 结束定时器。 */
  const jumpHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** search-flash 摘除定时器：**按节点记账**。单句柄会在换目标时顶掉旧节点的摘除，
   *  使旧 class 永久残留（见 flashJumpNode）。 */
  const jumpFlashTimersRef = useRef(new Map<HTMLElement, ReturnType<typeof setTimeout>>());
  const signalOwnerRef = useRef<symbol | null>(null);
  if (!signalOwnerRef.current) signalOwnerRef.current = Symbol('jump-lock');
  /** 定位事务飞行中的**展示态**（只下发给吸顶胶囊，不参与任何滚动判定）：
   *  beginJumpToMessage 置 true、cancelJump 置 false。 */
  const [jumping, setJumping] = useState(false);
  /** 跨未加载历史补页中的展示态（与 lock.pagingOlder 严格同步）。 */
  const [pagingOlder, setPagingOlder] = useState(false);

  const itemTopInContent = (item: HTMLElement): number | null => {
    const el = listRef.current;
    return el ? measureItemTopInContent(el, item) : null;
  };

  /** 目标节点查询：优先精确 data-msg-id（多层同名取最内层子节点），但若其内部还包着更具体的 data-message-ids 容器（如工具组首条落入活动窗/快照合并行），取更内层容器；其余回退 data-message-ids。 */
  const findJumpNode = (messageId: string): HTMLElement | null => {
    const el = listRef.current;
    if (!el) return null;
    const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(messageId) : messageId;
    const exactMatches = el.querySelectorAll<HTMLElement>(`[data-msg-id="${esc}"]`);
    const exact = exactMatches.length > 0 ? exactMatches[exactMatches.length - 1]! : null;
    const wrapperMatches = el.querySelectorAll<HTMLElement>(`[data-message-ids~="${esc}"]`);
    const wrapper = wrapperMatches.length > 0 ? wrapperMatches[wrapperMatches.length - 1]! : null;
    if (exact && wrapper && exact !== wrapper && exact.contains(wrapper)) return wrapper;
    return exact ?? wrapper;
  };

  /** 落点钳制：目标靠内容末尾时接受钳制值判成功，绝不进入校正循环。 */
  const clampJumpTop = (el: HTMLElement, contentTop: number): number =>
    Math.max(0, Math.min(contentTop, Math.max(0, el.scrollHeight - el.clientHeight)));

  /** 内容坐标 + 高度 → 钳位后的 scrollTop 落点（唯一落点算式；胶囊 start=12px 留白、
   *  搜索 center 通道共用）。 */
  const jumpTargetForTop = (el: HTMLElement, top: number, height: number, align: JumpAlign): number => {
    const base = align === 'center' ? top - (el.clientHeight - height) / 2 : top - JUMP_TOP_PAD;
    return clampJumpTop(el, base);
  };

  /** 目标内容坐标 → scrollTop：坐标统一走 itemTopInContent()（rect 口径，禁用 offsetTop）。 */
  const jumpTargetFor = (el: HTMLElement, node: HTMLElement, align: JumpAlign): number | null => {
    const top = itemTopInContent(node);
    if (top == null) return null;
    return jumpTargetForTop(el, top, node.offsetHeight, align);
  };

  /** 停止事务看门狗（rAF / 退化定时器 / hold 定时器）。 */
  const stopJumpLoop = (): void => {
    if (jumpRafRef.current) {
      cancelAnimationFrame(jumpRafRef.current);
      jumpRafRef.current = 0;
    }
    if (jumpLoopTimerRef.current) {
      clearTimeout(jumpLoopTimerRef.current);
      jumpLoopTimerRef.current = null;
    }
    if (jumpHoldTimerRef.current) {
      clearTimeout(jumpHoldTimerRef.current);
      jumpHoldTimerRef.current = null;
    }
  };

  /** 清扫全部闪烁高亮：卸载 / 切会话时兜底（节点即将被丢弃，定时器必须结账）。 */
  const clearAllJumpFlash = (): void => {
    for (const [node, timer] of jumpFlashTimersRef.current) {
      clearTimeout(timer);
      node.classList.remove('search-flash');
    }
    jumpFlashTimersRef.current.clear();
    jumpLockRef.current.flashNode = null;
  };

  /** 给目标节点挂 2s 闪烁高亮（与落定同源；折叠展开后若由外层容器升级到精确子节点则平滑移交脉冲）。 */
  const flashJumpNode = (lock: JumpLock, node: HTMLElement): void => {
    if (lock.flashNode === node) return;
    const prevNode = lock.flashNode;
    if (prevNode && prevNode.contains(node)) {
      const prevOwnedTimer = jumpFlashTimersRef.current.get(prevNode);
      if (prevOwnedTimer) {
        clearTimeout(prevOwnedTimer);
        jumpFlashTimersRef.current.delete(prevNode);
      }
      prevNode.classList.remove('search-flash');
    }
    lock.flashNode = node;
    node.classList.add('search-flash');
    const prev = jumpFlashTimersRef.current.get(node);
    if (prev) clearTimeout(prev); // 同一节点二次定位：换掉旧定时器，保证一节点一计时
    jumpFlashTimersRef.current.set(
      node,
      setTimeout(() => {
        jumpFlashTimersRef.current.delete(node);
        node.classList.remove('search-flash');
        if (jumpLockRef.current.flashNode === node) jumpLockRef.current.flashNode = null;
      }, JUMP_HIGHLIGHT_MS),
    );
  };

  /** 立即把视口瞬时对齐到目标（settle/hold 与超限收口共用；不起新动画）。 */
  const snapJumpTo = (el: HTMLElement, node: HTMLElement, align: JumpAlign): void => {
    const target = jumpTargetFor(el, node, align);
    if (target == null) return;
    if (Math.abs(el.scrollTop - target) > 0.5) {
      el.scrollTop = target;
      programmaticScrollTopRef.current = el.scrollTop;
      lastScrollTopRef.current = el.scrollTop;
      jumpLockRef.current.lastTop = el.scrollTop;
    }
    scrollCallbacksRef.current.syncViewAnchorNow();
  };

  /** 事务收尾：归零状态并交还滚动状态机（第 5 步）。 */
  const cancelJump = (reason: JumpReason): void => {
    const lock = jumpLockRef.current;
    if (!lock.active) return;
    jumpEpochRef.current += 1;
    stopJumpLoop();
    // 收尾要用的目标身份必须先缓存：下面的归零会清空 messageId，之后按它查节点必然落空
    const targetId = lock.messageId;
    const align = lock.align;
    lock.active = false;
    setJumpLockActive(false, signalOwnerRef.current!);
    if (reason !== 'restart') setJumpTarget(null, signalOwnerRef.current!);
    setJumping(false);
    setPagingOlder(false);
    lock.phase = 'idle';
    lock.direction = 'unknown';
    lock.messageId = '';
    lock.aimTop = null;
    lock.aimHeight = 0;
    lock.stableFrames = 0;
    lock.stallFrames = 0;
    lock.missingSince = 0;
    lock.askedOlder = false;
    lock.pagingOlder = false;
    lock.pagingDone = false;
    // 高亮**不在这里摘**：旧节点的脉冲由它自己的定时器收尾（各闪各的 2s，与旧观感一致），
    // 只归零句柄即可 —— 节点级定时器已按节点记账，不存在「句柄丢了没人摘」的泄漏。
    // 真正要清扫的是卸载/切会话（节点即将丢弃，见 clearAllJumpFlash）。
    lock.flashNode = null;
    lock.lastTop = Number.NaN;
    // 方向判定的基准一律作废：锁内 onListScroll 全面早退，lastScrollTop 停在起步值上，
    // 交还后第一帧会把「起步 → 落点」的巨大差值误判成用户向上滚。
    lastScrollTopRef.current = null;
    lastScrollHeightRef.current = null;
    downwardAccumRef.current = 0;
    // 后台暖加载与被闸停的滚动预取释放恢复：先收状态，待最终对齐后再按实况放行
    const hadPendingAuto = pendingOlderLoadRef.current;
    const hadPendingScroll = pendingScrollOlderLoadRef.current;
    if (reason !== 'restart') {
      pendingOlderLoadRef.current = false;
      pendingScrollOlderLoadRef.current = false;
    }
    const resumePendingLoads = (elNow: HTMLElement | null): void => {
      if (reason === 'restart' || reason === 'hidden' || reason === 'session-switch' || reason === 'unmount') return;
      const w = windowRef.current;
      if (w.sessionId !== sessionId || document.visibilityState === 'hidden') return;
      if (hadPendingAuto && queueAutoLoad && shouldAutoWarmOlder(w)) {
        queueAutoLoad(0);
      } else if (
        hadPendingScroll &&
        reason !== 'scroll-bottom' &&
        elNow &&
        elNow.scrollTop < 80 &&
        hasOlderMessages(w, minStart)
      ) {
        void loadOlder({ trigger: 'scroll' });
      }
    };
    if (
      reason === 'user-intent' ||
      reason === 'scroll-bottom' ||
      reason === 'session-switch' ||
      reason === 'unmount' ||
      reason === 'hidden' ||
      reason === 'restart'
    ) {
      // 滚动权交还既有状态机（手势 handler / scrollToBottom 各自负责贴底语义）；
      // 切会话按旧会话位置缓存处理，卸载/切后台不触发渲染副作用。
      // **'hidden' 必须在早退清单内**：否则会走下面的 done 收尾，把「切后台那一刻飞行
      // 半程的 ratio」写进 scrollCache（位置保真回归）。落点落盘只 sanction 自然结束（'done'）。
      resumePendingLoads(listRef.current);
      return;
    }
    const el = listRef.current;
    if (!el) {
      resumePendingLoads(null);
      return;
    }
    // 交还前最后一次对位
    if (reason === 'done') {
      const node = findJumpNode(targetId);
      if (node) snapJumpTo(el, node, align);
      else scrollCallbacksRef.current.syncViewAnchorNow();
    }
    // 保持离底（绝不回退贴底），并把最终落点写进 scrollCache
    stickToBottomRef.current = false;
    setAtBottom(false);
    saveScrollPos(sessionId, el, false);
    resumePendingLoads(el);
  };
  cancelJumpRef.current = cancelJump;

  const finishJumpPaging = (lock: JumpLock, el: HTMLElement, now = performance.now()): void => {
    lock.pagingOlder = false;
    lock.pagingDone = false;
    setPagingOlder(false);
    lock.startedAt = now;
    lock.phase = 'flight';
    lock.retargets = 0;
    lock.stableFrames = 0;
    lock.stallFrames = 0;
    lock.lastTop = el.scrollTop;
  };

  /** 排下一帧看门狗：优先 rAF；无 rAF 环境退化为 16ms 定时器防挂死。 */
  const scheduleJumpTick = (): void => {
    if (!jumpLockRef.current.active) return;
    if (typeof requestAnimationFrame === 'function') {
      if (!jumpRafRef.current) jumpRafRef.current = requestAnimationFrame(jumpTick);
    } else if (!jumpLoopTimerRef.current) {
      jumpLoopTimerRef.current = setTimeout(jumpTick, 16);
    }
  };

  /** 内容把目标挪走 / 动画被腰斩：同帧先补齐目标上方未补偿位移再续飞，防上冲回拉。 */
  const retargetJump = (compensateDelta = 0): void => {
    const lock = jumpLockRef.current;
    const el = listRef.current;
    if (!lock.active || lock.phase !== 'flight' || !el) return;
    const node = findJumpNode(lock.messageId);
    if (!node) return;
    const target = jumpTargetFor(el, node, lock.align);
    if (target == null) return;
    const hasComp = Number.isFinite(compensateDelta) && Math.abs(compensateDelta) >= 0.5;
    const projectedTop = hasComp ? clampJumpTop(el, el.scrollTop + compensateDelta) : el.scrollTop;
    // 向上跳严禁停在目标上方后再向下回拉（如前插折拢/补偿欠补把 scrollTop 推过 target）：
    // 在同帧 layout pass / tick 内直接钉到 target，避免画出「冲过头又拉回来」的反向轨迹。
    if (lock.direction === 'up' && projectedTop < target - 2) {
      if (Math.abs(el.scrollTop - target) > 0.5) {
        el.scrollTop = target;
        programmaticScrollTopRef.current = el.scrollTop;
      }
      lastScrollTopRef.current = el.scrollTop;
      lock.lastTop = el.scrollTop;
      lock.stableFrames += 1;
      lock.stallFrames = 0;
      scrollCallbacksRef.current.syncViewAnchorNow();
      return;
    }
    const distance = Math.abs(projectedTop - target);
    if (distance <= JUMP_TOLERANCE_PX) {
      if (hasComp && Math.abs(el.scrollTop - projectedTop) >= 0.5) {
        el.scrollTop = projectedTop;
        programmaticScrollTopRef.current = el.scrollTop;
        lastScrollTopRef.current = el.scrollTop;
        lock.lastTop = el.scrollTop;
        scrollCallbacksRef.current.syncViewAnchorNow();
      }
      lock.stableFrames += 1;
      return;
    }
    const withinWindow = performance.now() - lock.startedAt < (JUMP_FLIGHT_MS * 2) / 3;
    if (!withinWindow || distance < JUMP_INSTANT_PX || lock.retargets >= JUMP_MAX_RETARGETS) {
      if (Math.abs(el.scrollTop - target) > 0.5) {
        el.scrollTop = target;
        programmaticScrollTopRef.current = el.scrollTop;
      }
      lastScrollTopRef.current = el.scrollTop;
      lock.lastTop = el.scrollTop;
      scrollCallbacksRef.current.syncViewAnchorNow();
      return;
    }
    if (hasComp && Math.abs(el.scrollTop - projectedTop) >= 0.5) {
      el.scrollTop = projectedTop;
      programmaticScrollTopRef.current = el.scrollTop;
    }
    lock.retargets += 1;
    lock.stableFrames = 0;
    lock.stallFrames = 0;
    el.scrollTo({ top: target, behavior: 'smooth' });
    lastScrollTopRef.current = el.scrollTop;
    lock.lastTop = el.scrollTop;
  };

  const jumpTick = (): void => {
    jumpRafRef.current = 0;
    jumpLoopTimerRef.current = null;
    const lock = jumpLockRef.current;
    if (!lock.active) return;
    const el = listRef.current;
    if (!el) {
      cancelJump('unmount');
      return;
    }
    const now = performance.now();
    const node = findJumpNode(lock.messageId);
    if (!node) {
      if (lock.pagingOlder && !lock.pagingDone) {
        scheduleJumpTick();
        return;
      }
      if (lock.pagingOlder && lock.pagingDone) {
        finishJumpPaging(lock, el, now);
      }
      // 目标缺失（窗口被 refetch 换源 / 还没前插到）：下一帧重试；持续约 300ms 仍缺失
      // 才补一页历史续命（与既有 searchHighlight 重试模式一致），此后继续重试到 hold 结束。
      if (!lock.missingSince) lock.missingSince = now;
      else if (
        !lock.askedOlder &&
        now - lock.missingSince >= JUMP_MISSING_LOAD_OLDER_MS &&
        hasOlderMessages(windowRef.current, minStart) &&
        !loadingOlderRef.current
      ) {
        lock.askedOlder = true;
        // **事务自救页：不传 auto** —— 目标节点不在窗口里，这一页是定位能否落位的前提，
        // 不受「飞行期冻结后台暖加载」的闸门约束（也不会在提交期被弃置）。
        void loadOlder();
      }
      // 抑制窗口上限：目标始终不出现（窗口被换源 / 历史还没补到）时也必须交还滚动权，
      // 总抑制窗口 ≤ JUMP_FLIGHT_MS + JUMP_HOLD_MS，绝不把锁永久挂住压制跟流。
      if (now - lock.startedAt >= JUMP_FLIGHT_MS + JUMP_HOLD_MS) cancelJump('done');
      else scheduleJumpTick();
      return; // 任何失败路径绝不回退贴底
    }
    lock.missingSince = 0;
    flashJumpNode(lock, node);
    const firstArrival = lock.pagingOlder;
    if (firstArrival) finishJumpPaging(lock, el, now);
    const prevAim = lock.aimTop;
    const base = itemTopInContent(node);
    if (base != null) {
      lock.aimTop = base;
      lock.aimHeight = node.offsetHeight;
    }
    if (firstArrival || prevAim == null) {
      retargetJump();
      lock.lastTop = el.scrollTop;
      scheduleJumpTick();
      return;
    }
    const target = jumpTargetFor(el, node, lock.align);
    if (target == null) {
      scheduleJumpTick();
      return;
    }
    const driftDelta = base != null && prevAim != null ? base - prevAim : 0;
    const drift = Math.abs(driftDelta);
    const canCompensate =
      base != null && prevAim != null && drift >= JUMP_DRIFT_MIN_PX && prevAim <= el.scrollTop + JUMP_TOP_PAD + 4;
    const distance = Math.abs(el.scrollTop - target);
    const elapsed = now - lock.startedAt;
    if (lock.phase === 'flight' && elapsed >= JUMP_FLIGHT_MS) {
      // 飞行硬上限到点：一次瞬时校正强制收口（系统级打断平滑动画的确定性兜底）。
      if (Math.abs(el.scrollTop - target) > 0.5) {
        el.scrollTop = target;
        programmaticScrollTopRef.current = el.scrollTop;
      }
      lastScrollTopRef.current = el.scrollTop;
      scrollCallbacksRef.current.syncViewAnchorNow();
      lock.stableFrames += 1;
      if (lock.stableFrames >= JUMP_STABLE_FRAMES) {
        lock.phase = 'hold';
        lock.stableFrames = 0;
        lock.stallFrames = 0;
        jumpHoldTimerRef.current = setTimeout(() => cancelJumpRef.current('done'), JUMP_HOLD_MS);
      }
      lock.lastTop = el.scrollTop;
      scheduleJumpTick();
      return;
    }
    if (lock.phase === 'flight') {
      if (canCompensate) {
        // 目标上方未补偿的异步高度变化（图片/Mermaid/HTML 预览/慢速工具卡）：先同帧补偿再续飞。
        retargetJump(driftDelta);
        lock.stallFrames = 0;
      } else if (lock.direction === 'up' && el.scrollTop < target - JUMP_TOLERANCE_PX) {
        retargetJump(0);
        lock.stallFrames = 0;
      } else if (distance <= JUMP_TOLERANCE_PX) {
        lock.stableFrames += 1;
        if (lock.stableFrames >= JUMP_STABLE_FRAMES) {
          // 稳定 3 帧 = 落定：进入 1.5s 抗漂移 hold，到点释放并落盘。
          lock.phase = 'hold';
          lock.stableFrames = 0;
          lock.stallFrames = 0;
          jumpHoldTimerRef.current = setTimeout(() => cancelJumpRef.current('done'), JUMP_HOLD_MS);
        }
      } else {
        lock.stableFrames = 0;
        const prevDist = Math.abs(lock.lastTop - target);
        const stalled = Number.isFinite(prevDist) && distance >= prevDist - 0.5;
        lock.stallFrames = stalled ? lock.stallFrames + 1 : 0;
        // 重定向只在飞行前 2/3 预算内使用：预算将尽时继续重定向就是抖动循环。
        const retargetWindowOpen = elapsed < (JUMP_FLIGHT_MS * 2) / 3;
        if (drift >= JUMP_DRIFT_MIN_PX || lock.stallFrames >= JUMP_STALL_FRAMES) {
          if (!retargetWindowOpen || lock.retargets >= JUMP_MAX_RETARGETS || distance < JUMP_INSTANT_PX) {
            // 平滑动画被系统级打断（滚动手势/合成器）或重定向预算耗尽：一次瞬时校正收口。
            if (Math.abs(el.scrollTop - target) > 0.5) {
              el.scrollTop = target;
              programmaticScrollTopRef.current = el.scrollTop;
            }
            lastScrollTopRef.current = el.scrollTop;
            scrollCallbacksRef.current.syncViewAnchorNow();
          } else {
            // 内容把目标整体挪走（前插/图片回包/折叠）：结构性重定向吸收漂移。
            retargetJump(0);
          }
          lock.stallFrames = 0;
        }
      }
      lock.lastTop = el.scrollTop;
    } else if (distance > 0.5) {
      // settle/hold：只瞬时对齐，不再起新动画。
      el.scrollTop = target;
      programmaticScrollTopRef.current = el.scrollTop;
      lastScrollTopRef.current = el.scrollTop;
      if (drift >= JUMP_DRIFT_MIN_PX) scrollCallbacksRef.current.syncViewAnchorNow();
    }
    scheduleJumpTick();
  };

  /** 内容高度变化时的对齐入口（RO / 前插补偿调用）：飞行中补偿重定向、hold 中瞬时对齐。 */
  const assertJumpPosition = (alreadyCompensatedDelta = 0): void => {
    const lock = jumpLockRef.current;
    if (!lock.active) return;
    const el = listRef.current;
    if (!el) return;
    const node = findJumpNode(lock.messageId);
    if (!node) {
      if (!lock.missingSince && !lock.pagingOlder) lock.missingSince = performance.now();
      return;
    }
    if (lock.pagingOlder) finishJumpPaging(lock, el);
    lock.missingSince = 0;
    flashJumpNode(lock, node);
    const base = itemTopInContent(node);
    if (base == null) {
      if (lock.phase === 'flight') retargetJump();
      else snapJumpTo(el, node, lock.align);
      return;
    }
    const prevAim = lock.aimTop;
    const prevHeight = lock.aimHeight;
    lock.aimTop = base;
    lock.aimHeight = node.offsetHeight;
    const target = jumpTargetForTop(el, base, lock.aimHeight, lock.align);
    const aimed = prevAim == null ? null : jumpTargetForTop(el, prevAim, prevHeight, lock.align);
    const overshotUpward = lock.phase === 'flight' && lock.direction === 'up' && el.scrollTop < target - 2;
    if (
      aimed != null &&
      Math.abs(target - aimed) < JUMP_DRIFT_MIN_PX &&
      Math.abs(alreadyCompensatedDelta) < 0.5 &&
      !overshotUpward
    ) {
      return; // 瞄准点未变且无补偿打断：不重定向
    }
    if (lock.phase === 'flight') {
      let compensateDelta = 0;
      if (prevAim != null) {
        const driftDelta = base - prevAim;
        if (Math.abs(alreadyCompensatedDelta) < 0.5) {
          if (Math.abs(driftDelta) >= JUMP_DRIFT_MIN_PX && prevAim <= el.scrollTop + JUMP_TOP_PAD + 4) {
            compensateDelta = driftDelta;
          }
        } else {
          const preCompScrollTop = el.scrollTop - alreadyCompensatedDelta;
          const deficit = driftDelta - alreadyCompensatedDelta;
          if (prevAim <= preCompScrollTop + JUMP_TOP_PAD + 4 && deficit >= JUMP_DRIFT_MIN_PX) {
            compensateDelta = deficit;
          }
        }
      }
      retargetJump(compensateDelta);
    } else {
      snapJumpTo(el, node, lock.align);
    }
  };

  /** 建立定位事务：清近底落定链 + 标志四连 + 高亮 + 首帧滚动。 */
  const beginJumpToMessage = (messageId: string, opts: { align?: JumpAlign; pagingOlder?: boolean } = {}): boolean => {
    if (!messageId) return false;
    const el = listRef.current;
    if (!el) return false; // 列表未挂载：调用方按既有重试链等它就绪，此处不篡改滚动状态
    if (jumpLockRef.current.active) cancelJump('restart');
    // 近底落定链必须清：120ms 的 nearSettle 回调会在动画起步窗口内仍测得近底，把
    // stickToBottom/userInterrupt 复位成贴底态，下一次内容增长就由 RO 拽回底部。
    if (nearSettleTimerRef.current) {
      clearTimeout(nearSettleTimerRef.current);
      nearSettleTimerRef.current = null;
    }
    nearSettleTopRef.current = null;
    nearSettleHeightRef.current = null;
    windowCommitPinRef.current = false;
    // 标志四连：解除跟随 + 粘性打断 + 清方向意图 + 关切换守卫
    stickToBottomRef.current = false;
    userInterruptRef.current = true;
    downwardIntentRef.current = false;
    switchGuardRef.current = false;
    restoredRef.current = true;
    setAtBottom(false);
    saveScrollPos(sessionId, el, false);
    const lock = jumpLockRef.current;
    jumpEpochRef.current += 1;
    lock.active = true;
    setJumpLockActive(true, signalOwnerRef.current!, sessionId);
    setJumpTarget(messageId, signalOwnerRef.current!, sessionId);
    setJumping(true);
    lock.messageId = messageId;
    lock.align = opts.align ?? 'start';
    lock.aimTop = null;
    lock.aimHeight = 0;
    lock.startedAt = performance.now();
    lock.phase = 'flight';
    lock.retargets = 0;
    lock.stableFrames = 0;
    lock.stallFrames = 0;
    lock.lastTop = el.scrollTop;
    lock.missingSince = 0;
    lock.askedOlder = false;
    const isPaging = opts.pagingOlder === true;
    lock.pagingOlder = isPaging;
    lock.pagingDone = false;
    setPagingOlder(isPaging);
    const node = findJumpNode(messageId);
    if (node) flashJumpNode(lock, node); // 落点 + 高亮原子完成（节点缺失则由看门狗补挂）
    const target = node ? jumpTargetFor(el, node, lock.align) : null;
    if (isPaging || !node) {
      lock.direction = 'up';
    } else if (target != null) {
      lock.direction = target < el.scrollTop - 0.5 ? 'up' : target > el.scrollTop + 0.5 ? 'down' : 'unknown';
    } else {
      lock.direction = 'unknown';
    }
    // **瞄准基线在起步就播种**（复用这里已经测到的坐标，不新增状态）
    if (node) {
      const base = itemTopInContent(node);
      if (base != null) {
        lock.aimTop = base;
        lock.aimHeight = node.offsetHeight;
      }
    }
    if (target != null && Math.abs(el.scrollTop - target) < JUMP_INSTANT_PX) {
      if (Math.abs(el.scrollTop - target) > 0.5) {
        el.scrollTop = target; // 距离过近：直接瞬移，不起无意义的平滑动画
        programmaticScrollTopRef.current = el.scrollTop;
      }
      lastScrollTopRef.current = el.scrollTop;
      lock.lastTop = el.scrollTop;
      scrollCallbacksRef.current.syncViewAnchorNow();
    } else if (target != null) {
      el.scrollTo({ top: target, behavior: 'smooth' });
      lastScrollTopRef.current = el.scrollTop;
      lock.lastTop = el.scrollTop;
      scrollCallbacksRef.current.sampleViewAnchor();
    } else {
      scrollCallbacksRef.current.sampleViewAnchor();
    }
    scheduleJumpTick();
    return true;
  };

  /** 点击吸顶提问胶囊回跳：滚动权收归定位事务（唯一写入方），未加载历史时顺带补页。 */
  const jumpBeginRef = useRef<(id: string, opts?: { align?: JumpAlign; pagingOlder?: boolean }) => boolean>(() => false);
  jumpBeginRef.current = beginJumpToMessage;
  const jumpTurnRef = useRef<(msgId: string, align?: JumpAlign) => Promise<void>>(async () => {});

  const handleJumpToQuestion = useCallback((msgId: string): void => {
    void jumpTurnRef.current(msgId, 'start');
  }, []);

  /** 回合目录与兜底胶囊跳转：已加载走定位事务；未加载通过批量补页器拉齐后落位。 */
  const handleJumpToTurn = async (msgId: string, align: JumpAlign = 'start'): Promise<void> => {
    const curLock = jumpLockRef.current;
    if (curLock.active && curLock.pagingOlder && curLock.messageId === msgId && curLock.align === align) {
      return;
    }
    const hasNodeNow = !!findJumpNode(msgId);
    if (!jumpBeginRef.current(msgId, { align, pagingOlder: !hasNodeNow })) return;
    if (hasNodeNow || findJumpNode(msgId)) return;
    const myEpoch = jumpEpochRef.current;
    const targetLoaded = (): boolean =>
      !!findJumpNode(msgId) || windowRef.current.items.some((m) => m.id === msgId);
    const keepPaging = (): boolean =>
      jumpEpochRef.current === myEpoch &&
      jumpLockRef.current.active &&
      jumpLockRef.current.messageId === msgId &&
      !targetLoaded();
    let pagingFailed = false;
    try {
      while (olderInFlightRef.current && keepPaging()) {
        try {
          await olderInFlightRef.current;
        } catch {
          // 前序在途分页失败不应连坐当前新的跳转请求
        }
      }
      if (!keepPaging()) return;
      await trackOlderTask(
        olderInFlightRef,
        runJumpOlderPaging({
          sessionId,
          targetMessageId: msgId,
          minStart,
          keepPaging,
          getWindow: () => windowRef.current,
          getPageLimit: () => Math.min(adaptivePageLimit(sessionId, FULL_LOAD_PAGE), OLDER_PAGE_MAX_WITH_ANCHOR),
          fetchPage: (fetchStart, limit, anchorId, expectedTotal) =>
            fetchOlderPage(sessionId, fetchStart, limit, anchorId, expectedTotal),
          onFetched: (fetched) => learnPageBytes(sessionId, fetched.length, fetched),
          onAnchorMissing: () => refetchRef.current(),
          enqueueWindowUpdate,
          beforeApply: (hasGap) => {
            scrollCallbacksRef.current.capturePrependAnchor(refs.gapAnchorKeyRef.current && hasGap ? refs.gapAnchorKeyRef.current : null, hasGap);
            windowCommitPinRef.current = scrollCallbacksRef.current.shouldPinWindowCommit();
          },
        }).then((outcome) => {
          if (outcome === 'failed') pagingFailed = true;
        }),
      );
    } catch {
      pagingFailed = true;
    } finally {
      const lock = jumpLockRef.current;
      if (jumpEpochRef.current === myEpoch && lock.active && lock.messageId === msgId && lock.pagingOlder) {
        const loaded = targetLoaded();
        if (!loaded && pagingFailed) {
          onJumpError?.();
          cancelJump('done');
          return;
        }
        if (loaded || !hasOlderMessages(windowRef.current, minStart)) lock.askedOlder = true;
        if (loaded && !findJumpNode(msgId)) {
          // 目标消息已合入窗口但尚未完成 React 布局渲染：保留 pagingOlder 直到同帧
          // useLayoutEffect([messages]) 完成前插补偿后再起表与起飞，避免过早耗掉飞行预算或记错基线。
          lock.pagingDone = true;
          scheduleJumpTick();
          return;
        }
        const el = listRef.current;
        if (el) finishJumpPaging(lock, el);
        else {
          lock.pagingOlder = false;
          lock.pagingDone = false;
          setPagingOlder(false);
        }
        assertJumpPosition();
        scheduleJumpTick();
      }
    }
  };
  jumpTurnRef.current = handleJumpToTurn;

  jumpCallbacksRef.current = {
    assertJumpPosition,
    clearAllJumpFlash,
    beginJumpToMessage,
    handleJumpToTurn,
  };

  /** 定位事务的兜底收尾：卸载（切页面）与切后台都立即释放，避免锁残留压制跟流。 */
  useEffect(() => {
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') cancelJumpRef.current('hidden');
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      cancelJumpRef.current('unmount');
      clearAllJumpFlash(); // 节点即将丢弃：结账全部高亮定时器（不泄漏、不写已卸载 DOM）
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 搜索定位与高亮：点击搜索结果进入会话后，平滑居中滚动到目标消息并高亮闪烁。
  useEffect(() => {
    if (!enableSearchHighlight || !searchHighlight || searchHighlight.sessionId !== sessionId) return;
    const targetId = searchHighlight.messageId;
    if (!targetId) {
      useRemoteStore.getState().setSearchHighlight(null);
      return;
    }

    let attempts = 0;
    const maxAttempts = 15;
    let timer: number | undefined;

    const tryLocate = (): void => {
      if (!listRef.current) {
        if (attempts < maxAttempts) {
          attempts += 1;
          timer = window.setTimeout(tryLocate, 250);
        } else {
          useRemoteStore.getState().setSearchHighlight(null);
        }
        return;
      }
      void handleJumpToTurn(targetId, 'center');
      useRemoteStore.getState().setSearchHighlight(null);
    };

    timer = window.setTimeout(tryLocate, 120);
    return () => {
      if (timer) window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchHighlight, sessionId]);

  return {
    jumping,
    pagingOlder,
    cancelJump,
    clearAllJumpFlash,
    assertJumpPosition,
    beginJumpToMessage,
    handleJumpToTurn,
    handleJumpToQuestion,
  };
}
