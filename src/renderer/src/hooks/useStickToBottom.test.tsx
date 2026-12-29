// @vitest-environment jsdom
/**
 * useStickToBottom —— 桌面端「流式输出时上滑又被自动贴底」竞争回归。
 *
 * 缺陷（用户报障）：流式输出期滚轮上滑，ResizeObserver 会抢在滚轮那次 scroll 事件
 * 投递到主线程**之前**执行钉底 —— 此时主线程读到的 scrollTop 还是旧的「贴底」值，
 * 于是 `scrollTop = scrollHeight` 把用户刚滚出来的位置抹掉；随后到达的 scroll 事件
 * 又读到被抹平后的贴底位置（near=true），把跟随态「确认」保留。表现 = 越流越粘，
 * 上滑之后 AI 一继续输出就被拽回底部。
 *
 * 三道闸各自都要有用例（缺一即复发）：
 *   闸 1 输入层立即打断（滚轮/触摸，先于滚动生效）；
 *   闸 2 位置归属校验（视口不在我们上次留下的位置就不写，与事件时序无关）；
 *   闸 3 粘性打断 + 复挂门禁（near=true 不得单凭读数恢复跟随）。
 * 并守住两条既有行为：内容不满一屏复位贴底、真贴底时逐帧跟随（含真实回到底缘后复挂）。
 *
 * 另含 2026-09-20 修过的回归：BrowserPanel / ComputerPanel 复用的本 hook 缺
 * ChatView 私有实现里的「不满一屏」分支，导致 atBottom 永无机会纠正、
 * 「回到底部」按钮悬在无可滚动的列表上。
 */

import { act, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createScrollPositionCache, useStickToBottom } from './useStickToBottom';

let container: HTMLDivElement;
let root: Root;
let api: ReturnType<typeof useStickToBottom> | null = null;
let roCallbacks: Array<() => void> = [];
/** initialPosition 用例专用可变探针参数（模块级，供 rerender 改变 items / resetKey）。 */
let probeItems: number[] = [1, 2, 3];
let probeKey = 'k';
let probeInitial: 'top' | 'bottom' = 'bottom';
let probeNearBottom: number | undefined;
/** jsdom 无布局引擎：用一个可变的 scrollTop 模拟真实滚动位置（钉底会改写它）。 */
let scrollTop = 0;
let scrollHeight = 1000;
let clientHeight = 200;

/** jsdom 无 ResizeObserver：捕获回调供用例手动触发（hook 内不依赖布局计算）。 */
class ResizeObserverStub {
  constructor(cb: () => void) {
    roCallbacks.push(cb);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function Probe(): JSX.Element {
  api = useStickToBottom([1, 2, 3], 'k', { nearBottomPx: probeNearBottom });
  return (
    <div ref={api.scrollRef} onScroll={api.onScroll}>
      <div ref={api.contentRef} />
    </div>
  );
}

/** initialPosition 用例探针：items / resetKey / 初始档位可变，便于断言复位与跟随语义。 */
function ProbeInitial(): JSX.Element {
  api = useStickToBottom(probeItems, probeKey, { initialPosition: probeInitial });
  return (
    <div ref={api.scrollRef} onScroll={api.onScroll}>
      <div ref={api.contentRef} />
    </div>
  );
}

/** 给滚动容器装上 jsdom 不提供的布局度量（scrollTop 反映真实位置，可被钉底改写）。 */
function geo(el: HTMLElement, height: number, viewport: number, top: number): void {
  scrollHeight = height;
  clientHeight = viewport;
  scrollTop = top;
  Object.defineProperty(el, 'scrollHeight', { get: () => scrollHeight, configurable: true });
  Object.defineProperty(el, 'clientHeight', { get: () => clientHeight, configurable: true });
  Object.defineProperty(el, 'scrollTop', {
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = Math.max(0, Math.min(v, Math.max(0, scrollHeight - clientHeight)));
    },
    configurable: true,
  });
}

function scroller(): HTMLElement {
  return container.firstChild as HTMLElement;
}

/** 内容高度变化 → 逐帧贴底的回调（真实实现由 ResizeObserver 触发）。 */
async function fireResize(): Promise<void> {
  await act(async () => {
    for (const cb of roCallbacks) cb();
  });
}

/** 滚轮：在滚动生效前就把用户意图交给 hook（真实实现里这是 compositor 之前的输入事件）。 */
async function wheel(el: HTMLElement, deltaY: number): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true }));
  });
}

async function scrollTo(el: HTMLElement, top: number): Promise<void> {
  await act(async () => {
    el.scrollTop = top;
    el.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
}

/** 只投递一次 scroll 事件（位置已由 geo 设好）。 */
async function fireScroll(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
}

/** jsdom 的 TouchEvent 不接受普通对象当 touches：手工挂 touches 后投递。 */
async function touch(el: HTMLElement, type: 'touchstart' | 'touchmove' | 'touchend', clientY?: number): Promise<void> {
  await act(async () => {
    const ev = new Event(type, { bubbles: true }) as Event & { touches?: unknown };
    Object.defineProperty(ev, 'touches', { value: clientY == null ? [] : [{ clientY }] });
    el.dispatchEvent(ev);
  });
}

async function render(): Promise<void> {
  await act(async () => {
    root.render(<Probe />);
  });
  // 越过 resetKey 的 500ms switchGuard 窗口，否则离底判定会被屏蔽
  await act(async () => {
    vi.advanceTimersByTime(600);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  probeNearBottom = undefined;
  roCallbacks = [];
  scrollTop = 0;
  scrollHeight = 1000;
  clientHeight = 200;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverStub;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('useStickToBottom', () => {
  // ───────────────────────────── 本次修复的核心竞争 ─────────────────────────────

  it('闸 1：贴底态滚轮上滚后，内容增高触发 ResizeObserver 不得钉底（合成器已滚动、scroll 事件尚未投递）', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800); // 初始贴底

    // 用户滚轮上滚：此时主线程还没收到 scroll 事件，scrollTop 读数仍是旧的贴底值。
    await wheel(el, -120);

    // 同帧内容增高（流式 drip 撑高）→ ResizeObserver 回调先到主线程。
    geo(el, 1400, 200, 800);
    await fireResize();

    // 用户位置必须原样保留（旧实现在这里会写成 1400 = 拽回底部）。
    expect(scrollTop).toBe(800);
    expect(api!.atBottom).toBe(false);
  });

  it('内容不满一屏时，鼠标滚轮上滚不得打断贴底或触发无效离底态', async () => {
    await render();
    const el = scroller();
    geo(el, 200, 200, 0); // 内容不满一屏，无溢出可滚

    await wheel(el, -120);
    expect(api!.atBottom).toBe(true);
  });

  it('闸 3：打断后 scroll 事件读到 near=true（惯性残帧/钉底落位伪装）不得复挂跟随', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);

    await wheel(el, -120); // 打断
    // 打断后视口被推到「接近底部但未到缘」的位置（惯性残帧的典型读数）：
    // scrollHeight 1200 - 940 - 200 = 60 → near（<80）但未到缘（>12）。
    geo(el, 1200, 200, 940);
    await fireScroll(el);

    expect(api!.atBottom).toBe(false);
    // 静止窗口过去也不得复挂（未真实到底缘）。
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(api!.atBottom).toBe(false);

    // 此时内容继续增高 → 仍不得钉底。
    geo(el, 1500, 200, 940);
    await fireResize();
    expect(scrollTop).toBe(940);
  });

  it('打断后下滚停在 near 带内（12~80px）：必须恢复跟随，不得留下「不跟随也没按钮」死区', async () => {
    await render();
    const el = scroller();
    geo(el, 2000, 200, 1800); // 贴底
    await fireScroll(el);

    await wheel(el, -120); // 上滚打断
    expect(api!.atBottom).toBe(false);

    await wheel(el, 120); // 明确向下回滚
    // 滚轮一格约 100px：停在距底 50px（near 带内，但够不到 12px 的严格到缘）。
    geo(el, 2000, 200, 1750); // 2000 - 1750 - 200 = 50 → near，非 atEdge
    await fireScroll(el);

    // 旧缺陷：near 被「downwardIntent」放行后跟随态置真、按钮随之隐藏，
    // 但粘性打断只在 12px 内才清除 → canFollow() 恒假、按钮又不显示，
    // 内容在视口下方增高不产生 scroll 事件，用户被卡在「静默不跟随」态。
    expect(api!.atBottom).toBe(true);
    // 跟随必须真的活着：内容增高 → 钉底（用当前实际位置推进，避免测试自己
    // 把视口挪到基准之外而误判）。
    geo(el, 2400, 200, scrollTop);
    await fireResize();
    expect(scrollTop).toBe(2200); // 2400 - 200
  });

  it('rail 展开缩小视口：浏览器锚定位移不得被当成用户上翻，须贴到新的可见底部', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);
    await fireResize();
    await fireScroll(el);

    // TopRails 展开后消息区变矮，scroll anchoring 会先调整 scrollTop 再投递 scroll；
    // 该步进没有 wheel/触摸信号，且发生在视口尺寸变化期间。
    geo(el, 1000, 80, 734);
    await fireScroll(el);
    expect(api!.atBottom).toBe(true);
    await fireResize();
    expect(scrollTop).toBe(920); // 1000 - 80：正文末尾位于 rail 上方

    // 队列出列、新回合内容进入后仍须跟随。
    geo(el, 1140, 80, scrollTop);
    await fireResize();
    expect(scrollTop).toBe(1060);
  });

  it('贴底触摸按住时 ResizeObserver 先到：不得消费视口缩放基准并在滞后 scroll 中退出跟随', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);
    await fireResize();
    await fireScroll(el);

    await touch(el, 'touchstart', 500);
    geo(el, 1000, 80, 734); // 浏览器锚定先移动，scroll 事件尚未投递
    await fireResize();
    await touch(el, 'touchend');
    await fireScroll(el);

    expect(scrollTop).toBe(920); // 1000 - 80：仍贴到 rail 上方的可见底部
    expect(api!.atBottom).toBe(true);

    geo(el, 1140, 80, scrollTop);
    await fireResize();
    expect(scrollTop).toBe(1060);
  });

  it('闸 2：视口被挪走（无输入信号通道）时位置归属校验拒绝写回，不抹掉用户位置', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);
    await fireScroll(el); // 让 onScroll 记录位置基准（挂载时的基准是 scrollHeight=0 的旧值）
    expect(api!.atBottom).toBe(true);
    geo(el, 1000, 200, 800);
    await fireResize(); // 贴底写一次，建立「我们上次留下的位置」基准
    expect(scrollTop).toBe(800);

    // 模拟拖滚动条/其他程序化滚动：位置变了但没有可识别的输入信号。
    geo(el, 1000, 200, 300);
    await fireResize();

    // 位置归属校验：不在我们上次留下的位置 → 一律不写。
    expect(scrollTop).toBe(300);
  });

  it('拖滚动条通道（无滚轮事件）：scrollTop 真实向历史位移即打断，随后增高不钉底', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);
    await fireResize();
    expect(api!.atBottom).toBe(true);

    await scrollTo(el, 300); // 真实向历史方向移动
    expect(api!.atBottom).toBe(false);

    geo(el, 1400, 200, 300);
    await fireResize();
    expect(scrollTop).toBe(300);
  });

  it('复挂：滚轮下滚真实到底缘后恢复跟随，新内容继续贴底（不得修成永久离底）', async () => {
    await render();
    const el = scroller();
    geo(el, 1200, 200, 1000);
    await wheel(el, -120); // 先上滚打断
    expect(api!.atBottom).toBe(false);

    // 明确向下回滚（滚轮下滚）+ 真实到底缘 → 复挂。
    await wheel(el, 120);
    await scrollTo(el, 1000); // scrollHeight 1200 - 1000 - 200 = 0 → 到底缘
    expect(api!.atBottom).toBe(true);

    // 复挂后内容增高 → 继续贴底。
    geo(el, 1500, 200, 1000);
    await fireResize();
    expect(scrollTop).toBe(1300); // 1500 - 200
  });

  it('「回到底部」按钮：恢复跟随并贴底，之后新内容继续跟随', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);
    await wheel(el, -120);
    expect(api!.atBottom).toBe(false);

    await act(async () => {
      api!.scrollToBottom();
    });
    expect(api!.atBottom).toBe(true);

    geo(el, 1600, 200, 800);
    await fireResize();
    expect(scrollTop).toBe(1400);
  });

  it('interrupt()（刻度条/吸顶提问胶囊跳转前调用）：置粘性打断，在途推流不得把落点拽回底部', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);
    await fireResize();
    expect(api!.atBottom).toBe(true);

    // 跳转：先打断，再落到历史位置（模拟 scrollIntoView 的落点）。
    await act(async () => {
      api!.interrupt();
    });
    await scrollTo(el, 200);

    // 在途推流增高 → 不得拽回。
    geo(el, 1500, 200, 200);
    await fireResize();
    expect(scrollTop).toBe(200);
    expect(api!.atBottom).toBe(false);
  });

  it('interrupt() 不置 upwardGesture：打断后停在底缘只能靠静止窗口复挂，该通道不得被废掉', async () => {
    await render();
    const el = scroller();
    geo(el, 2000, 200, 1800); // 贴底（2000 - 1800 - 200 = 0）
    await fireScroll(el); // 记录位置基准，后续 scroll 的 step 才是 0

    await act(async () => {
      api!.interrupt();
    });

    // 停在底缘（dist=0）且本次 scroll 的 step=0 → 向下累计位移为 0，够不到 4px 的
    // 显式复挂门槛（`atEdge && accum>=4`）。此时**唯一**能复挂的通道就是 120ms
    // 静止确认窗口，而它被 `!upwardGesture` 守着 —— 若 interrupt() 误置
    // upwardGesture（程序化跳转没有手势来收尾，该标志再也不会被复位），窗口被跳过，
    // 跟随就此永久锁死：按钮消失、后续内容再也不贴底。
    await fireScroll(el);

    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(api!.atBottom).toBe(true);

    geo(el, 2400, 200, 1800);
    await fireResize();
    expect(scrollTop).toBe(2200); // 2400 - 200，跟随已恢复
  });

  it('触摸通道：手指下滑累计超过阈值即打断（慢拖单帧位移过不了逐帧阈值）', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);

    await touch(el, 'touchstart', 100);
    // 三帧各 3px（慢速拖动）：逐帧取阈值永远过不了，必须按累计位移判定。
    for (const y of [103, 106, 109]) await touch(el, 'touchmove', y);

    geo(el, 1400, 200, 800);
    await fireResize();
    expect(scrollTop).toBe(800);
    expect(api!.atBottom).toBe(false);
  });

  // ───────────────────────────── 既有行为不回归 ─────────────────────────────

  it('上滚离底后内容收缩到不足一屏 → 复位贴底（2026-09-20 修的缺陷）', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 500);

    // 用户上滚离底
    await act(async () => {
      api!.onScroll();
    });
    expect(api!.atBottom).toBe(false);

    // 内容收缩到不足一屏 → ResizeObserver 触发，应就地复位贴底
    geo(el, 120, 200, 0);
    await fireResize();
    expect(api!.atBottom).toBe(true);
  });

  it('仍在贴底态时 ResizeObserver 逐帧贴底（既有行为不回归）', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 0);

    await fireResize();
    expect(api!.atBottom).toBe(true);
    expect(scrollTop).toBe(800); // 1000 - 200
  });

  it('收缩钳位：内容回缩把 scrollTop 钳到底缘后不得经静止窗口复挂（跳转落点被拽回底部的同源洞）', async () => {
    await render();
    const el = scroller();
    geo(el, 2000, 200, 1600); // 离底（2000 - 1600 - 200 = 200）
    await fireScroll(el); // 记录位置基准，后续 scroll 的 step 才是真实差值

    // 跳转（刻度条/吸顶提问胶囊）落地：粘性打断置位、视口停在落点。
    await act(async () => {
      api!.interrupt();
    });
    await scrollTo(el, 1600);

    // 视口上方内容回缩（图片重排 / 折叠收口）→ scrollTop 被顶过新的 maxScroll,
    // 浏览器把它钳到内容末尾：scrollHeight 2000→1200，scrollTop 1600→1000（maxScroll）。
    // 这一钳位同时把 dist 打到 0（atEdge）——旧实现据此在 120ms 静止窗口 markAtBottom，
    // 把跟随重新武装，随后任何内容增长都被钉回底部（用户报障形态）。
    geo(el, 1200, 200, 1000);
    await fireScroll(el);

    await act(async () => {
      vi.advanceTimersByTime(200); // 越过静止确认窗口
    });
    expect(api!.atBottom).toBe(false); // 钳位不是「用户回到底部」，不得复挂

    // 判别式：钳位后内容继续增长（流式正文）—— 旧实现已复挂 → 钉回底部；
    // 修复后视口留在原处，新内容出现在下方。
    geo(el, 1800, 200, 1000);
    await fireResize();
    expect(scrollTop).toBe(1000); // 未被拽回底部（旧实现为 1600）
  });

  it('静止窗口高度判据：调度后内容收缩过 ⇒ 停在底缘也不得复挂（防钳位伪到底）', async () => {
    await render();
    const el = scroller();
    // 近底但未到缘：dist = 2000 - 1780 - 200 = 20（near 且 >12，不触发「明确向底 + 到缘」的即时复挂）
    geo(el, 2000, 200, 1780);
    await fireScroll(el); // 建立位置基准（step=0）

    await act(async () => {
      api!.interrupt();
    });
    await fireScroll(el); // step=0 → 进入闸 3 的 else 臂 → 调度 120ms 静止窗口（记高度 2000）

    // 调度之后、开火之前内容**小幅**收缩：scrollHeight 2000→1985，scrollTop 不变（未越界），
    // dist 由 20 掉到 5（<12 → atEdge）。此时「停在底缘」纯属收缩造成，不是用户回底；
    // 旧实现只查位置（scrollTop 未变 ⇒ 满足 >= settleTop-2）就 markAtBottom 复挂。
    geo(el, 1985, 200, 1780);
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(api!.atBottom).toBe(false); // 高度判据否决了这次伪到底

    // 判别式：此后内容增长不得被钉回底部。
    geo(el, 2400, 200, 1780);
    await fireResize();
    expect(scrollTop).toBe(1780); // 旧实现为 2200（被拽回底部）
  });

  it('跟随态不受钳位影响：贴底跟随时内容回缩把 scrollTop 钳到底，仍须继续跟随', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800); // 贴底（1000 - 800 - 200 = 0）
    await fireResize();
    await fireScroll(el); // 建立位置/高度基准（首个 scroll 的 step 必为 0，否则签名不成立）
    expect(api!.atBottom).toBe(true);

    // 跟随时上方内容回缩（折叠收口 / 图片重排）：scrollHeight 1000→700，scrollTop 被
    // 浏览器钳到新 maxScroll=500 ⇒ 「收缩钳位」签名成立。跟随态必须继续跟随，不得解除。
    geo(el, 700, 200, 500);
    await fireScroll(el);
    expect(api!.atBottom).toBe(true);
    expect(scrollTop).toBe(500);

    // 判别式：随后内容增长仍继续贴底（被解除跟随时会停在 500）。
    geo(el, 1100, 200, 500);
    await fireResize();
    expect(scrollTop).toBe(900); // 1100 - 200
  });

  it('回调接线：onPersist 收到贴底/离底两态（切会话位置记忆的数据源）', async () => {
    const persist: Array<boolean> = [];
    function ProbeWithCallbacks(): JSX.Element {
      api = useStickToBottom([1, 2, 3], 'k', {
        onPersist: (_el, atBottom) => persist.push(atBottom),
      });
      return (
        <div ref={api.scrollRef} onScroll={api.onScroll}>
          <div ref={api.contentRef} />
        </div>
      );
    }
    await act(async () => {
      root.render(<ProbeWithCallbacks />);
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    const el = scroller();
    geo(el, 1000, 200, 800);

    // 上滚到明确离底 → onPersist(false)
    await wheel(el, -120);
    await scrollTo(el, 200); // 1000 - 200 - 200 = 600 → 明确离底
    expect(persist[persist.length - 1]).toBe(false);

    // 滚回底部 → onPersist(true)
    await wheel(el, 120);
    await scrollTo(el, 800); // 1000 - 800 - 200 = 0 → 到底
    expect(persist[persist.length - 1]).toBe(true);
  });
});

describe('useStickToBottom · initialPosition（初始置顶档）', () => {
  it('对照（bottom 档）：resetKey 复位写到底部 —— 证明 top 断言可失败', async () => {
    probeItems = [1, 2, 3];
    probeKey = 'k';
    probeInitial = 'bottom';
    await act(async () => { root.render(<ProbeInitial />); });
    await act(async () => { vi.advanceTimersByTime(600); });
    const el = scroller();
    geo(el, 1000, 200, 500); // 复位前用户停在中间
    probeKey = 'k2';
    await act(async () => { root.render(<ProbeInitial />); });
    expect(el.scrollTop).toBe(800); // 1000 - 200 = 底部
    expect(api!.atBottom).toBe(true);
  });

  it('top 档：resetKey 复位到顶部、保持离底；500ms guard 到期也不写底（旧实现会写 800 → 红）', async () => {
    probeItems = [1, 2, 3];
    probeKey = 'k';
    probeInitial = 'top';
    await act(async () => { root.render(<ProbeInitial />); });
    await act(async () => { vi.advanceTimersByTime(600); });
    const el = scroller();
    geo(el, 1000, 200, 500);
    probeKey = 'k2';
    await act(async () => { root.render(<ProbeInitial />); });
    expect(el.scrollTop).toBe(0);
    expect(api!.atBottom).toBe(false);
    // 越过 500ms switchGuard：top 档不得走 writeBottom(el2, true) 强制贴底
    await act(async () => { vi.advanceTimersByTime(600); });
    expect(el.scrollTop).toBe(0);
  });

  it('top 档：items 变化不自动跟随；用户回到真实底缘后复挂，后续增长恢复贴底', async () => {
    probeItems = [1, 2, 3];
    probeKey = 'k';
    probeInitial = 'top';
    await act(async () => { root.render(<ProbeInitial />); });
    await act(async () => { vi.advanceTimersByTime(600); });
    const el = scroller();
    geo(el, 1000, 200, 0);

    // 数据引用变化 + 内容增高：仍在顶部，不得被钉底（旧实现 items effect 会直接写底）
    scrollHeight = 1400;
    probeItems = [1, 2, 3, 4];
    await act(async () => { root.render(<ProbeInitial />); });
    expect(el.scrollTop).toBe(0);

    // 用户真实滚到底缘 → 复挂跟随
    await scrollTo(el, 1200);
    expect(api!.atBottom).toBe(true);

    // 复挂后 items 变化 → 恢复正常贴底跟随
    scrollHeight = 1800;
    probeItems = [1, 2, 3, 4, 5];
    await act(async () => { root.render(<ProbeInitial />); });
    expect(el.scrollTop).toBe(1600); // 1800 - 200
  });
});

describe('useStickToBottom · 契约 220 比例恢复与 createScrollPositionCache', () => {
  it('layout 同拍首次恢复；若 500ms 窗口内用户用滚动条/键盘移动，立即取消恢复且不被拽回', async () => {
    let restore: number | null = 0.3;
    const persisted: Array<{ top: number; atBottom: boolean }> = [];
    let currentItems = [1, 2, 3];
    let currentKey = 'a';

    function ProbeRestore(): JSX.Element {
      api = useStickToBottom(currentItems, currentKey, {
        restoreRatio: () => restore,
        onPersist: (el, atBottom) => persisted.push({ top: el.scrollTop, atBottom }),
      });
      return (
        <div ref={api.scrollRef} onScroll={api.onScroll}>
          <div ref={api.contentRef} />
        </div>
      );
    }

    await act(async () => {
      root.render(<ProbeRestore />);
    });
    const el = scroller();
    geo(el, 1200, 400, 0);

    // 切会话并已具备真实布局高度：useLayoutEffect 同步首拍落到 0.3 * 800 = 240（不等 500ms）
    currentKey = 'b';
    await act(async () => {
      root.render(<ProbeRestore />);
    });
    expect(el.scrollTop).toBe(240);
    expect(api!.atBottom).toBe(false);

    // 500ms 窗口内用户通过滚动条/键盘向上翻到 80（未经过 wheel/touch）
    await scrollTo(el, 80);
    expect(persisted[persisted.length - 1]).toEqual({ top: 80, atBottom: false });

    // Observer（布局变动）与 500ms 兜底定时器到期后均不得拉回 240
    geo(el, 1400, 400, 80);
    await fireResize();
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(el.scrollTop).toBe(80);
  });

  it('比例恢复后 RO 先于锚定 scroll：不得误置 interrupted 并阻断 near 带复挂', async () => {
    const stableItems = [1, 2, 3];
    function ProbeRestoreViewport(): JSX.Element {
      api = useStickToBottom(stableItems, 'restore-viewport', { restoreRatio: () => 0.5 });
      return (
        <div ref={api.scrollRef} onScroll={api.onScroll}>
          <div ref={api.contentRef} />
        </div>
      );
    }

    await act(async () => { root.render(<ProbeRestoreViewport />); });
    const el = scroller();
    geo(el, 1000, 200, 0);
    await fireResize();
    await act(async () => { vi.advanceTimersByTime(600); });
    expect(el.scrollTop).toBe(400);
    expect(api!.atBottom).toBe(false);

    // 浏览器锚定先移动 400→284，RO 先于对应 scroll 到达；恢复态并未被用户打断。
    geo(el, 1000, 80, 284);
    await fireResize();
    await fireScroll(el);

    // 拖滚动条进入 near 带（距底 70px）即可复挂，不依赖 wheel 提供 downwardIntent。
    await scrollTo(el, 850);
    expect(api!.atBottom).toBe(true);

    geo(el, 2200, 80, scrollTop);
    await fireResize();
    expect(scrollTop).toBe(2120);
    expect(api!.atBottom).toBe(true);
  });

  it('首帧高度为 0（待布局）→ ResizeObserver 撑高立即恢复；流式新消息到达后不再按比例下拉', async () => {
    let currentItems = [1, 2, 3];
    let currentKey = 'side-init';
    let currentRestore: number | null = null;
    function ProbeHydrate(): JSX.Element {
      api = useStickToBottom(currentItems, currentKey, {
        restoreRatio: () => currentRestore,
      });
      return (
        <div ref={api.scrollRef} onScroll={api.onScroll}>
          <div ref={api.contentRef} />
        </div>
      );
    }

    await act(async () => {
      root.render(<ProbeHydrate />);
    });
    const el = scroller();
    // 显式置零高度（真实测量尚不可用），再切到目标 resetKey 触发首帧 maxScroll <= 0 分支
    geo(el, 0, 0, 0);
    currentKey = 'side-1';
    currentRestore = 0.25;
    await act(async () => {
      root.render(<ProbeHydrate />);
    });
    expect(el.scrollTop).toBe(0);
    expect(api!.atBottom).toBe(false);

    geo(el, 1200, 400, 0); // 挂载后高度才撑开（maxScroll=800）
    await fireResize();
    expect(el.scrollTop).toBe(200); // 0.25 * 800，无需等 500ms

    // 恢复落位后 AI 继续流式追加消息（items 引用变 + 高度增加）：不得再按 0.25 往下拽
    currentItems = [1, 2, 3, 4];
    geo(el, 2000, 400, 200);
    await act(async () => {
      root.render(<ProbeHydrate />);
    });
    await fireResize();
    expect(el.scrollTop).toBe(200);
  });

  it('stick-to-bottom 模式下 500ms 窗口内用户拖拽滚动条上移，到期不得强拉回底', async () => {
    probeItems = [1, 2, 3];
    probeKey = 'k-stick-1';
    probeInitial = 'bottom';
    await act(async () => { root.render(<ProbeInitial />); });
    const el = scroller();
    geo(el, 1200, 400, 800);
    probeKey = 'k-stick-2';
    await act(async () => { root.render(<ProbeInitial />); });
    expect(el.scrollTop).toBe(800);

    // 500ms 内用户用滚动条拖到 150
    await scrollTo(el, 150);
    expect(api!.atBottom).toBe(false);

    await act(async () => { vi.advanceTimersByTime(600); });
    expect(el.scrollTop).toBe(150);
  });

  it('createScrollPositionCache：第 51 项淘汰最旧条目，同 id 重写刷新 LRU 次序', () => {
    const cache = createScrollPositionCache(50);
    const makeEl = (scrollTop: number): HTMLElement =>
      ({ scrollHeight: 1000, clientHeight: 200, scrollTop }) as unknown as HTMLElement;

    for (let i = 1; i <= 50; i++) {
      cache.save(`s-${i}`, makeEl(200), false);
    }
    // 刷新 s-1 为最近使用，于是最旧条目变成 s-2
    cache.save('s-1', makeEl(400), false);
    cache.save('s-51', makeEl(200), false);

    expect(cache.restoreRatio('s-2')).toBeNull();
    expect(cache.restoreRatio('s-1')).toBeCloseTo(0.5, 5);
    expect(cache.restoreRatio('s-3')).toBeCloseTo(0.25, 5);
    expect(cache.restoreRatio('s-51')).toBeCloseTo(0.25, 5);
  });

  it('acknowledgePrependScroll：长列表顶部前插不误触向下复挂；短列表前插贴底时不浮出回到底部钮', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);

    // 场景 A：用户主动上滑到顶部并打断跟随，前插 600px 后 scrollTop 同步上移 600px
    await act(async () => {
      api!.interrupt();
    });
    expect(api!.atBottom).toBe(false);
    scrollHeight = 1600;
    el.scrollTop = 620;
    await act(async () => {
      api!.acknowledgePrependScroll({ wasNotScrollable: false });
    });
    // 随后的异步 scroll 事件读取到的 step 应为 0，不得累加 downwardAccum 误判回底
    await fireScroll(el);
    expect(api!.atBottom).toBe(false);

    // 场景 B：短卡此前不可滚（scrollHeight <= clientHeight），前插后落位贴底缘 -> 收起回到底部钮
    geo(el, 180, 200, 0);
    await act(async () => {
      api!.interrupt();
    });
    expect(api!.atBottom).toBe(false);
    scrollHeight = 900;
    el.scrollTop = 700;
    await act(async () => {
      api!.acknowledgePrependScroll({ wasNotScrollable: true });
    });
    expect(api!.atBottom).toBe(true);
  });

  it('不满一屏复位后同步 lastWritten：后续内容再长高须恢复贴底，不得卡进 top+atBottom 死锁', async () => {
    vi.useFakeTimers();
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    // 用户打断跟随（lastWritten 停留在 800）
    await wheel(el, -80);
    expect(api!.atBottom).toBe(false);
    // 内容收缩到不满一屏（无 scroll 事件投递，scrollTop 被钳到 0）
    geo(el, 180, 200, 0);
    await fireResize();
    expect(api!.atBottom).toBe(true);
    // 内容重新长高超过一屏：若未同步 lastWritten=0，Gate 2 会因 |0 - 800| > 1 拒写而死锁在顶部
    geo(el, 1200, 200, 0);
    await fireResize();
    expect(scrollTop).toBe(1000);
    expect(api!.atBottom).toBe(true);
    vi.useRealTimers();
  });

  it('jumpToTop 同一次写入同步四基准（契约 856）：跳转打断贴底且不被后续 resize 拉回底部', async () => {
    await render();
    const el = scroller();
    geo(el, 2000, 200, 1800);
    await fireScroll(el);
    expect(api!.atBottom).toBe(true);

    await act(async () => {
      api!.jumpToTop(400, 'auto');
    });
    expect(api!.atBottom).toBe(false);
    expect(scrollTop).toBe(400);

    // 后续内容增长（流式追加）：不得把视口拽回底部
    geo(el, 2600, 200, 400);
    await fireResize();
    expect(scrollTop).toBe(400);
    expect(api!.atBottom).toBe(false);
  });

  it('jumpToTop 落地后 TopRails 显隐改变视口高度，不得把非跟随视口拉回底部', async () => {
    await render();
    const el = scroller();
    geo(el, 2000, 200, 1800);
    await fireScroll(el);
    expect(api!.atBottom).toBe(true);

    await act(async () => {
      api!.jumpToTop(400, 'auto');
    });
    expect(scrollTop).toBe(400);
    expect(api!.atBottom).toBe(false);

    // TopRails 出现：视口 200→140，但跳转落点不变。旧实现会通过位置归属校验并写到底部 2460。
    geo(el, 2600, 140, 400);
    await fireResize();
    expect(scrollTop).toBe(400);
    expect(api!.atBottom).toBe(false);

    // TopRails 收起：视口再次变化时同样保持阅读位置。
    geo(el, 2800, 220, 400);
    await fireResize();
    expect(scrollTop).toBe(400);
    expect(api!.atBottom).toBe(false);
  });

  it('小视口使用可配 near 阈值：短列表拖滚动条到顶部后不被追加内容拽回', async () => {
    probeNearBottom = 20;
    await render();
    const el = scroller();
    geo(el, 120, 60, 60);
    await fireScroll(el);
    expect(api!.atBottom).toBe(true);

    geo(el, 120, 60, 0);
    await fireScroll(el);
    expect(api!.atBottom).toBe(false);

    geo(el, 140, 60, 0);
    await fireResize();
    expect(scrollTop).toBe(0);
    expect(api!.atBottom).toBe(false);
  });

  it.each([
    { height: 80, readTop: 10 },
    { height: 100, readTop: 20 },
  ])('超短活动窗按可滚范围收紧 near，中段阅读不被追加打断', async ({ height, readTop }) => {
    probeNearBottom = 20;
    await render();
    const el = scroller();
    geo(el, height, 60, height - 60);
    await fireScroll(el);
    expect(api!.atBottom).toBe(true);

    geo(el, height, 60, readTop);
    await fireScroll(el);
    expect(api!.atBottom).toBe(false);

    geo(el, height + 20, 60, readTop);
    await fireResize();
    expect(scrollTop).toBe(readTop);
    expect(api!.atBottom).toBe(false);
  });

  it('无内容增长时 touchend 不把 near 区的阅读位置吸到底部', async () => {
    await render();
    const el = scroller();
    geo(el, 1000, 200, 800);
    await fireScroll(el);
    await wheel(el, -100);
    geo(el, 1000, 200, 400);
    await fireScroll(el);
    expect(api!.atBottom).toBe(false);

    await touch(el, 'touchstart', 100);
    el.scrollTop = 750;
    await touch(el, 'touchmove', 50);
    await fireScroll(el);
    expect(api!.atBottom).toBe(true);
    await touch(el, 'touchend');
    expect(scrollTop).toBe(750);
  });

  it('嵌套滚动容器的 wheel/touch 只打断内层，不误伤外层跟随态', async () => {
    let outer: ReturnType<typeof useStickToBottom> | null = null;
    let inner: ReturnType<typeof useStickToBottom> | null = null;
    function NestedProbe(): JSX.Element {
      outer = useStickToBottom([1], 'outer');
      inner = useStickToBottom([1], 'inner');
      return (
        <div ref={outer.scrollRef} onScroll={outer.onScroll} style={{ overflowY: 'auto' }}>
          <div ref={outer.contentRef}>
            <div ref={inner.scrollRef} onScroll={inner.onScroll} style={{ overflowY: 'auto' }}>
              <div ref={inner.contentRef} />
            </div>
          </div>
        </div>
      );
    }
    await act(async () => {
      root.render(<NestedProbe />);
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    const outerEl = outer!.scrollRef.current!;
    const innerEl = inner!.scrollRef.current!;
    const measure = (el: HTMLElement, height: number, viewport: number, initialTop: number): void => {
      let top = initialTop;
      Object.defineProperties(el, {
        scrollHeight: { configurable: true, value: height },
        clientHeight: { configurable: true, value: viewport },
        scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = value; } },
      });
    };
    measure(outerEl, 1000, 200, 800);
    measure(innerEl, 300, 60, 240);
    await fireScroll(outerEl);
    expect(outer!.atBottom).toBe(true);
    expect(inner!.atBottom).toBe(true);

    await wheel(innerEl, -100);
    expect(inner!.atBottom).toBe(false);
    expect(outer!.atBottom).toBe(true);

    await touch(innerEl, 'touchstart', 100);
    await touch(innerEl, 'touchmove', 120);
    expect(outer!.atBottom).toBe(true);
    Object.defineProperty(outerEl, 'scrollHeight', { configurable: true, value: 1200 });
    await fireResize();
    await touch(innerEl, 'touchend');
    expect(outerEl.scrollTop).toBe(1200);
    expect(outer!.atBottom).toBe(true);

    // 内层已在上边界且允许滚动链式传递：外层必须照常打断。
    innerEl.scrollTop = 0;
    await fireScroll(innerEl);
    await wheel(innerEl, -100);
    expect(outer!.atBottom).toBe(false);

    // 内层显式 overscroll-contain 时不链式传递，外层保持跟随。
    outerEl.scrollTop = 1000;
    await wheel(outerEl, 100);
    await fireScroll(outerEl);
    expect(outer!.atBottom).toBe(true);
    innerEl.style.overscrollBehaviorY = 'contain';
    await wheel(innerEl, -100);
    expect(outer!.atBottom).toBe(true);

    // 合成器先推进内层到底/到顶再派发 passive wheel：
    // 刚把内层推到顶的那一次滚轮不得误断外层；紧接着已在顶部的下一次滚轮才链式透传。
    innerEl.style.overscrollBehaviorY = 'auto';
    innerEl.scrollTop = 50;
    await fireScroll(innerEl);
    innerEl.scrollTop = 0; // 模拟合成器先改写 scrollTop，scroll 事件尚未投递
    await wheel(innerEl, -120);
    expect(outer!.atBottom).toBe(true);
    await wheel(innerEl, -120);
    expect(outer!.atBottom).toBe(false);

    // 反向同理：内层从 200→240（底缘）的那一次下滚不得误置外层回底意图；
    // 紧接着已在底缘的下一次下滚才置位并允许外层近底复挂。
    outerEl.scrollTop = 960; // dist = 1200 - 960 - 200 = 40（near，非 atEdge）
    await fireScroll(outerEl);
    expect(outer!.atBottom).toBe(false);
    innerEl.scrollTop = 200;
    await fireScroll(innerEl);
    innerEl.scrollTop = 240; // 模拟合成器先推到底缘
    await wheel(innerEl, 120);
    await fireScroll(outerEl);
    expect(outer!.atBottom).toBe(false);
    await wheel(innerEl, 120);
    await fireScroll(outerEl);
    expect(outer!.atBottom).toBe(true);
  });

  it('冷启动补种与程序化写底同步：Thinking 风格冷容器首滚、3→4 行跳变、自动贴底不吞下滚、touchmove 与亚像素容差', async () => {
    let outer: ReturnType<typeof useStickToBottom> | null = null;
    let inner: ReturnType<typeof useStickToBottom> | null = null;
    let innerHeight = 60;
    let innerTop = 0;
    let plainTop = 0;
    let touchTop = 50;
    function MatrixProbe(): JSX.Element {
      outer = useStickToBottom([1], 'outer-matrix');
      inner = useStickToBottom([1], 'inner-matrix');
      return (
        <div ref={outer.scrollRef} onScroll={outer.onScroll} style={{ overflowY: 'auto' }}>
          <div ref={outer.contentRef}>
            <div ref={inner.scrollRef} onScroll={inner.onScroll} style={{ overflowY: 'auto' }}>
              <div ref={inner.contentRef} />
            </div>
            <div data-plain-scroll style={{ overflowY: 'auto' }} />
            <div data-plain-touch style={{ overflowY: 'auto' }} />
          </div>
        </div>
      );
    }
    await act(async () => {
      root.render(<MatrixProbe />);
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    const outerEl = outer!.scrollRef.current!;
    const innerEl = inner!.scrollRef.current!;
    const plainEl = outerEl.querySelector<HTMLElement>('[data-plain-scroll]')!;
    const touchEl = outerEl.querySelector<HTMLElement>('[data-plain-touch]')!;
    let outerHeight = 1200;
    let outerTop = 1000;
    Object.defineProperties(outerEl, {
      scrollHeight: { configurable: true, get: () => outerHeight },
      clientHeight: { configurable: true, value: 200 },
      scrollTop: {
        configurable: true,
        get: () => outerTop,
        set: (v: number) => {
          outerTop = Math.max(0, Math.min(v, outerHeight - 200));
        },
      },
    });
    Object.defineProperties(innerEl, {
      scrollHeight: { configurable: true, get: () => innerHeight },
      clientHeight: { configurable: true, value: 60 },
      scrollTop: {
        configurable: true,
        get: () => innerTop,
        set: (v: number) => {
          innerTop = Math.max(0, Math.min(v, Math.max(0, innerHeight - 60)));
        },
      },
    });
    Object.defineProperties(plainEl, {
      scrollHeight: { configurable: true, value: 100 },
      clientHeight: { configurable: true, value: 60 },
      scrollTop: {
        configurable: true,
        get: () => plainTop,
        set: (v: number) => {
          plainTop = Math.max(0, Math.min(v, 40));
        },
      },
    });
    Object.defineProperties(touchEl, {
      scrollHeight: { configurable: true, value: 200 },
      clientHeight: { configurable: true, value: 60 },
      scrollTop: {
        configurable: true,
        get: () => touchTop,
        set: (v: number) => {
          touchTop = Math.max(0, Math.min(v, 140));
        },
      },
    });

    // 1. 3→4 行跳变：inner 从 60/60 不可滚长到 80/60 并由 writeBottom 写到 20（无 scroll 事件），
    //    合成器立刻上推到 0 再派发 wheel(-120) → 外层不得误断；第二次上滚才透传打断。
    await fireScroll(outerEl);
    innerHeight = 80;
    await fireResize();
    expect(innerTop).toBe(20);
    innerTop = 0; // 未派发 scroll，模拟合成器先改写
    await wheel(innerEl, -120);
    expect(outer!.atBottom).toBe(true);
    await wheel(innerEl, -120);
    expect(outer!.atBottom).toBe(false);

    // 2. writeBottom 自动贴底不吞下滚：外层离底停在 near 带（dist=40），inner 从 100 长到 120（无 scroll），
    //    用户立刻在已贴底的 inner 上下滚 → 外层不得吞掉 downwardIntent。
    outerTop = 960;
    await fireScroll(outerEl);
    expect(outer!.atBottom).toBe(false);
    innerHeight = 160;
    innerTop = 100;
    await fireScroll(innerEl);
    innerHeight = 180;
    await fireResize();
    expect(innerTop).toBe(120);
    await wheel(innerEl, 120);
    await fireScroll(outerEl);
    expect(outer!.atBottom).toBe(true);

    // 3. 普通可滚后代（如终态 ThinkingRevealWindow）从未触发 scroll，pointerenter 补种 0；
    //    首滚直接推到 40（底缘）不得误置外层 downwardIntent，第二次下滚才透传。
    outerTop = 800;
    await fireScroll(outerEl);
    outerTop = 960; // dist=40 near，但无 downwardIntent
    await fireScroll(outerEl);
    expect(outer!.atBottom).toBe(false);
    await act(async () => {
      plainEl.dispatchEvent(new Event('pointerenter', { bubbles: false }));
    });
    plainTop = 40; // 模拟合成器先推到底缘
    await wheel(plainEl, 120);
    await fireScroll(outerEl);
    expect(outer!.atBottom).toBe(false);
    await wheel(plainEl, 120);
    await fireScroll(outerEl);
    expect(outer!.atBottom).toBe(true);

    // 4. touchmove 走 justConsumed：使用全新从未触发 scroll/pointerenter/writeBottom 的容器，
    //    确保只有 onTouchStart 补种 50，合成器先推到 0 再派发 touchmove(120) → 外层不误断；
    //    紧接着再次 touchmove 才打断外层。
    outerHeight = 1200;
    outerTop = 1000;
    await fireScroll(outerEl);
    await touch(touchEl, 'touchstart', 100);
    touchTop = 0; // 未派发 scroll
    await touch(touchEl, 'touchmove', 120);
    expect(outer!.atBottom).toBe(true);
    await touch(touchEl, 'touchmove', 140);
    expect(outer!.atBottom).toBe(false);

    // 5. 亚像素 / HiDPI 容差：顶部残留 0.25px 允许上透传；底部差 1.2px 允许下透传。
    outerTop = 1000;
    await wheel(outerEl, 120);
    await fireScroll(outerEl);
    expect(outer!.atBottom).toBe(true);
    innerHeight = 200;
    innerTop = 0.25;
    await fireScroll(innerEl);
    await wheel(innerEl, -120);
    expect(outer!.atBottom).toBe(false);

    outerTop = 960;
    await fireScroll(outerEl);
    expect(outer!.atBottom).toBe(false);
    innerTop = 200 - 60 - 1.2; // dist=1.2 < NESTED_EDGE_PX(1.5)
    await fireScroll(innerEl);
    await wheel(innerEl, 120);
    await fireScroll(outerEl);
    expect(outer!.atBottom).toBe(true);
  });

  it('冷启动/水合 items 由空变非空在 layout 同拍贴底与恢复比例，并保持已水合切会话 restoreItemsRef 生命周期', async () => {
    let curItems: string[] = [];
    let curKey = 'cold-bottom';
    let curRatio: number | null = null;
    let layoutTopAfterItems: number | null = null;
    function ProbeHydrate(): JSX.Element {
      api = useStickToBottom(curItems, curKey, { restoreRatio: () => curRatio });
      // 在 useStickToBottom 之后声明 useLayoutEffect：绘制前即采样 scrollTop，严格区分 useLayoutEffect 与被动 useEffect。
      useLayoutEffect(() => {
        layoutTopAfterItems = api?.scrollRef.current?.scrollTop ?? null;
      }, [curItems, curKey]);
      return (
        <div ref={api.scrollRef} onScroll={api.onScroll}>
          <div ref={api.contentRef} />
        </div>
      );
    }

    // 场景 A：默认贴底（restoreRatio=null）—— 首帧 messages=[] 时 maxScroll=0，水合后 layout 同拍落底（早于被动 useEffect）。
    await act(async () => {
      root.render(<ProbeHydrate />);
    });
    const el = scroller();
    geo(el, 200, 200, 0);
    expect(scrollTop).toBe(0);

    scrollHeight = 4000;
    curItems = ['m1', 'm2'];
    await act(async () => {
      root.render(<ProbeHydrate />);
    });
    expect(layoutTopAfterItems).toBe(3800);
    expect(scrollTop).toBe(3800);
    expect(api!.atBottom).toBe(true);

    // 场景 B：离底缓存恢复（restoreRatio=0.5）—— 水合前 maxScroll=0，水合后 layout 同拍落到 0.5*maxScroll；
    // 随后同 items 下 RO 高度收敛仍继续按比例重贴；若 items 复用回水合前同一个 emptyItems 引用（如清空回退），
    // 仍能因 restoreItemsRef 已更新为 hydratedItems 而正确清除 pendingRestoreRatio（绝不因旧引用撞等留死循环）。
    const emptyItems: string[] = [];
    const hydratedItems = ['m1', 'm2'];
    curItems = emptyItems;
    curKey = 'cold-ratio';
    curRatio = 0.5;
    geo(el, 200, 200, 0);
    await act(async () => {
      root.render(<ProbeHydrate />);
    });
    expect(layoutTopAfterItems).toBe(0);
    expect(api!.atBottom).toBe(false);

    scrollHeight = 2200;
    curItems = hydratedItems;
    await act(async () => {
      root.render(<ProbeHydrate />);
    });
    expect(layoutTopAfterItems).toBe(1000);
    expect(scrollTop).toBe(1000);
    expect(api!.atBottom).toBe(false);

    // 同一批 items 下异步排版撑高 → RO 仍继续按比例重贴
    scrollHeight = 2600;
    await fireResize();
    expect(scrollTop).toBe(1200);

    // 切回最初的 emptyItems 同引用 → 严格证明 restoreItemsRef 已更新为 hydratedItems（否则 emptyItems === emptyItems 会漏清 pendingRestoreRatio）
    curItems = emptyItems;
    await act(async () => {
      root.render(<ProbeHydrate />);
    });
    scrollHeight = 3200;
    await fireResize();
    expect(scrollTop).toBe(1200);

    // 场景 C：已水合会话 A → 已水合会话 B（同拍同时换 resetKey 与 items 且带 restoreRatio）：
    // 同拍 [items] layoutEffect 不得提前清除 B 的 pendingRestoreRatio，RO 仍重贴，直到更晚的 itemsC 到达才清除。
    curItems = ['b1', 'b2'];
    curKey = 'hydrated-b';
    curRatio = 0.5;
    geo(el, 2200, 200, 0);
    await act(async () => {
      root.render(<ProbeHydrate />);
    });
    expect(layoutTopAfterItems).toBe(1000);
    scrollHeight = 2600;
    await fireResize();
    expect(scrollTop).toBe(1200);
    curItems = ['b1', 'b2', 'b3'];
    await act(async () => {
      root.render(<ProbeHydrate />);
    });
    scrollHeight = 3200;
    await fireResize();
    expect(scrollTop).toBe(1200);
  });

  it('acknowledgePrependScroll(snapToBottomIfFollowing)：兼容跟随态锚定/回缩/跨会话基线与未覆写 prevScrollTop，离底态不污染 downwardAccum', async () => {
    vi.useFakeTimers();
    let curKey = 'sess-a';
    let curItems: string[] = ['a'];
    let curRatio2: number | null = null;
    function ProbeSwitch(): JSX.Element {
      api = useStickToBottom(curItems, curKey, { restoreRatio: () => curRatio2 });
      return (
        <div ref={api.scrollRef} onScroll={api.onScroll}>
          <div ref={api.contentRef} />
        </div>
      );
    }

    await act(async () => {
      root.render(<ProbeSwitch />);
    });
    const el = scroller();
    geo(el, 15000, 900, 14100);
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    await fireScroll(el);
    expect(api!.atBottom).toBe(true);

    // 0. 跨会话切到较矮会话 B（3000px），writeBottom 已同步 prevScrollHeight=3000（不残留 A 的 15000）；
    //    若在 switchGuard 窗口内同帧拖滚动条到 0 并触发前插，绝不得因旧 prevScrollHeight 算错 heightDelta 把用户拽回底，
    //    且不得覆写 prevScrollTop，让待投递的 onScroll 看到真实负向 step=-2100 立即打断跟随。
    geo(el, 3000, 900, 0);
    curKey = 'sess-b';
    curItems = ['b'];
    await act(async () => {
      root.render(<ProbeSwitch />);
    });
    expect(scrollTop).toBe(2100);
    scrollHeight = 4000;
    scrollTop = 0; // 用户同帧拖滚动条到顶（onScroll 尚未投递）
    await act(async () => {
      api!.acknowledgePrependScroll({ snapToBottomIfFollowing: true });
    });
    expect(scrollTop).toBe(0);
    await fireScroll(el); // 仍在 500ms switchGuard 内：因未覆写 prevScrollTop，step=-2100 立即打断！
    expect(api!.atBottom).toBe(false);

    // 0b. 同帧拖滚动条离底（!anchoredOrNearBottom）且本次前插净收缩（3000 -> 2500，如偏高占位换成较矮真消息）
    //     与视口缩放（clientHeight 900 -> 700）：acknowledgePrependScroll 必须同步 prevScrollHeight 与 prevClientHeight
    //     且保留 prevScrollTop，否则待投递的 onScroll 会误判 contentShrunk=true 或 viewportResized=true 而跳过打断/强拉回底！
    geo(el, 3000, 900, 0);
    curKey = 'sess-b-shrink';
    curItems = ['bs'];
    await act(async () => {
      root.render(<ProbeSwitch />);
    });
    expect(scrollTop).toBe(2100);
    scrollHeight = 2500; // 净收缩（仅改 scrollHeight 隔离 prevScrollHeight 同步）
    scrollTop = 0;
    await act(async () => {
      api!.acknowledgePrependScroll({ snapToBottomIfFollowing: true });
    });
    await fireScroll(el);
    expect(api!.atBottom).toBe(false);
    // 再单独隔离 !anchoredOrNearBottom 的 prevClientHeight 同步：仅改 clientHeight（900 -> 700）
    geo(el, 3000, 900, 0);
    curKey = 'sess-b-vh';
    curItems = ['bvh'];
    await act(async () => {
      root.render(<ProbeSwitch />);
    });
    expect(scrollTop).toBe(2100);
    clientHeight = 700;
    scrollTop = 0;
    await act(async () => {
      api!.acknowledgePrependScroll({ snapToBottomIfFollowing: true });
    });
    await fireScroll(el);
    expect(api!.atBottom).toBe(false);
    expect(scrollTop).toBe(0);

    // 切回新会话复位并过完 switchGuard（分两次独立 act：先提交 resetKey 挂载 timer，再推进 600ms 过期）
    geo(el, 6400, 900, 5500);
    curKey = 'sess-c';
    curItems = ['c'];
    await act(async () => {
      root.render(<ProbeSwitch />);
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    await fireScroll(el);
    expect(api!.atBottom).toBe(true);

    // 1a. 跟随态未锚定前插（overflowAnchor:none，scrollTop 停在旧 w=5500，scrollHeight +600）→ 主动写回新底 6100
    scrollHeight = 7000;
    await act(async () => {
      api!.acknowledgePrependScroll({ snapToBottomIfFollowing: true });
    });
    expect(scrollTop).toBe(6100);

    // 1b. 跟随态处于 near 带（dist=40 > edgeLimit 12）时浏览器锚定把 scrollTop 从 6060 推到 6860（+800）：
    //     靠 prevH + heightDelta 独立分支放行，不依赖 edgeLimit 兜底，随后新内容仍可自动贴底。
    await scrollTo(el, 6060); // dist=40 < near(80)，仍在跟随态，lastWritten=6060, prevScrollHeight=7000
    expect(api!.atBottom).toBe(true);
    scrollHeight = 7800;
    scrollTop = 6860; // dist=40 > edgeLimit(12)，精准隔离 w+heightDelta 分支
    await act(async () => {
      api!.acknowledgePrependScroll({ snapToBottomIfFollowing: true });
    });
    expect(scrollTop).toBe(6900);
    scrollHeight = 8000;
    await fireResize();
    expect(scrollTop).toBe(7100);

    // 1c. 精准隔离 maxScroll - el.scrollTop <= edgeLimit(el) 兜底分支：
    //     先停在 near 带（w=6060, prevH=7000），高度增至 7800 且 scrollTop 位于 6895（dist=5<=12，
    //     但 |6895-6060|=835>1.5 且 |6895-(6060+800)|=35>2）→ 仍由 edgeLimit 分支放行写回新底 6900。
    geo(el, 7000, 900, 6100);
    await fireScroll(el);
    await scrollTo(el, 6060);
    expect(api!.atBottom).toBe(true);
    scrollHeight = 7800;
    scrollTop = 6895;
    await act(async () => {
      api!.acknowledgePrependScroll({ snapToBottomIfFollowing: true });
    });
    expect(scrollTop).toBe(6900);

    // 2. 跟随态占位回缩净减少（-408px）：浏览器将 scrollTop 钳到 6692；
    //    在不触发 scroll 的情况下紧接着增长高度并 fireResize，必须仍能自动贴底（证明 lastWritten 已同步为 6692 而非停在 7100 被 Gate 2 拒写）。
    scrollHeight = 8000;
    await fireResize();
    expect(scrollTop).toBe(7100);
    scrollHeight = 7592;
    scrollTop = 6692;
    await act(async () => {
      api!.acknowledgePrependScroll({ snapToBottomIfFollowing: true });
    });
    expect(scrollTop).toBe(6692);
    scrollHeight = 7800;
    await fireResize();
    expect(scrollTop).toBe(6900);
    expect(api!.atBottom).toBe(true);

    // 3a. 离底态（!canFollow）前插锚定偏移：分别独立隔离 downwardAccum 清零与 downwardIntent 清零（契约 802）。
    //     3a-i（仅预置 downwardAccum=3，不发 wheel）：在真正离底区（dist=200 > near 80）小幅下滚 +3px，
    //          前插锚定到 dist=7 后仅再微滚 +2px（dist=5<12），若未清零 downwardAccum 会因 3+2>=4 立刻伪复挂。
    geo(el, 2000, 900, 900);
    await act(async () => {
      api!.interrupt();
    });
    await fireScroll(el); // 落种 prevScrollTop=900
    await scrollTo(el, 903); // dist=197 > near，预置 downwardAccum=3
    expect(api!.atBottom).toBe(false);
    scrollHeight = 2900;
    scrollTop = 1993; // dist=7 < edgeLimit 12
    await act(async () => {
      api!.acknowledgePrependScroll({ snapToBottomIfFollowing: true });
    });
    scrollTop = 1995; // +2px，dist=5
    await fireScroll(el);
    expect(api!.atBottom).toBe(false);
    scrollHeight = 3200;
    await fireResize();
    expect(scrollTop).toBe(1995);
    expect(api!.atBottom).toBe(false);

    //     3a-ii（精准隔离 downwardIntent 清零，与 downwardAccum 彻底解耦）：
    //           离底发 wheel(+120) 后前插落到 dist=50（near && !atEdge，闸 3 中 downwardAccum 分支需 atEdge 才可触发），
    //           因此唯有 downwardIntent 未清零才会穿透闸 3 立刻同步复挂。
    geo(el, 2000, 900, 900);
    await act(async () => {
      api!.interrupt();
    });
    await fireScroll(el);
    await wheel(el, 120); // 预置 downwardIntent=true
    expect(api!.atBottom).toBe(false);
    scrollHeight = 2900;
    scrollTop = 1950; // dist=50（near && !atEdge，完全脱离 downwardAccum 路径）
    await act(async () => {
      api!.acknowledgePrependScroll({ snapToBottomIfFollowing: true });
    });
    await fireScroll(el);
    expect(api!.atBottom).toBe(false);

    // 3b. 离底态净收缩钳位（heightDelta < -1 且 scrollTop < prevScrollTop - 1）：
    //     必须保留 prevScrollTop/prevScrollHeight 让待投递的钳位 onScroll 命中 clampedByShrink 护栏，
    //     interrupted=true 时不得挂 120ms nearSettleTimer 误复挂；interrupted=false（如 restoreRatio 离底）时亦不得同步复挂。
    geo(el, 4500, 900, 3000);
    await act(async () => {
      api!.interrupt();
    });
    await fireScroll(el);
    expect(api!.atBottom).toBe(false);
    scrollHeight = 3200;
    scrollTop = 2300; // 浏览器钳到新 maxScroll=2300（dist=0）
    await act(async () => {
      api!.acknowledgePrependScroll({ snapToBottomIfFollowing: true });
    });
    await fireScroll(el);
    await act(async () => {
      vi.advanceTimersByTime(200); // 越过 120ms nearSettleTimer 窗口
    });
    expect(api!.atBottom).toBe(false);

    // interrupted=false 且 stickToBottom=false（via restoreRatio=0.5 真正过完 500ms switchGuard）的净收缩钳位：
    curRatio2 = 0.5;
    curKey = 'sess-ratio-clamp';
    curItems = ['rc'];
    geo(el, 4500, 900, 0);
    await act(async () => {
      root.render(<ProbeSwitch />);
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(scrollTop).toBe(1800);
    expect(api!.atBottom).toBe(false);
    scrollHeight = 2200;
    scrollTop = 1300; // 浏览器钳到新 maxScroll=1300（dist=0）
    await act(async () => {
      api!.acknowledgePrependScroll({ snapToBottomIfFollowing: true });
    });
    await fireScroll(el); // 真正命中 clampedByShrink && !stickToBottom（interrupted=false），绝不复挂！
    expect(api!.atBottom).toBe(false);

    // 3c. 离底态（!canFollow）非收缩批次必须同步 prevScrollHeight 与 prevClientHeight：
    //     3c-i（prevScrollHeight 同步）：先长高 2000->3500 锚定 900->2400（!shrunkClamp），再净收缩 3500->2500
    //          钳位到 1600（dist=0）；若前一批未同步 prevScrollHeight=3500，后一批会误算 heightDelta=+500 跳过
    //          shrunkClamp 并覆写 prevScrollTop，导致 queued onScroll 同步误复挂 atBottom=true！
    curRatio2 = 0.5;
    curKey = 'sess-off-sync-h';
    curItems = ['osh'];
    geo(el, 2000, 900, 0);
    await act(async () => {
      root.render(<ProbeSwitch />);
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(scrollTop).toBe(550);
    scrollHeight = 3500;
    scrollTop = 2050; // Batch 1 增长 +1500（!shrunkClamp）→ 同步 prevScrollHeight=3500
    await act(async () => {
      api!.acknowledgePrependScroll({ snapToBottomIfFollowing: true });
    });
    scrollHeight = 2500;
    scrollTop = 1600; // Batch 2 净收缩 -1000（相较 3500）钳到新 maxScroll=1600（dist=0）
    await act(async () => {
      api!.acknowledgePrependScroll({ snapToBottomIfFollowing: true });
    });
    await fireScroll(el);
    expect(api!.atBottom).toBe(false);

    //     3c-ii（prevClientHeight 同步）：restoreRatio 离底态（interrupted=false, clientHeight=900）同帧视口缩至 700
    //           并触发 acknowledgePrependScroll；随后用户上拖滚动条（step=-800）再滑入 near && !atEdge（dist=50），
    //           若未同步 prevClientHeight=700，上拖会因 viewportResized=true 跳过置 interrupted，随后 dist=50 误复挂！
    curRatio2 = 0.5;
    curKey = 'sess-off-sync-vh';
    curItems = ['osvh'];
    geo(el, 4500, 900, 0);
    await act(async () => {
      root.render(<ProbeSwitch />);
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(scrollTop).toBe(1800);
    clientHeight = 700;
    await act(async () => {
      api!.acknowledgePrependScroll({ snapToBottomIfFollowing: true });
    });
    await scrollTo(el, 1000); // step=-800 < -2, dist=2800
    await scrollTo(el, 3750); // dist = 4500 - 3750 - 700 = 50 (near && !atEdge)
    expect(api!.atBottom).toBe(false);

    // 3d. resetKey（ratio != null && maxScroll <= 0）与 3e（reapplyRestore maxScroll <= 0）双重防线：
    //     handleObserverTick 已在 viewportResized && maxScroll <= 0 时调用 resetUnscrollable 兜底，
    //     此处继续验证冷/短会话切入与 500ms 恢复窗内缩放的端到端恢复，确保 atBottom 正常回落 true。
    curRatio2 = null;
    curKey = 'sess-tall-pre-short';
    curItems = ['tps'];
    geo(el, 3000, 900, 2100);
    await act(async () => {
      root.render(<ProbeSwitch />);
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    curRatio2 = 0.5;
    curKey = 'sess-ratio-unscrollable';
    geo(el, 500, 700, 0);
    await act(async () => {
      root.render(<ProbeSwitch />);
    });
    expect(api!.atBottom).toBe(false);
    await act(async () => {
      api!.interrupt();
    });
    await fireResize();
    expect(api!.atBottom).toBe(true);

    // 3e. reapplyRestore（maxScroll <= 0）窗内缩放 + switchGuardTimer 到期自动收口：
    //     带 restoreRatio 的空闲不满一屏短会话（scrollHeight=500, clientHeight=700）在 500ms 恢复窗口内发生
    //     视口缩放（clientHeight 700 -> 900，仍 maxScroll <= 0），到期后即使没有任何后续 ResizeObserver，
    //     switchGuardTimer 也必须直接复位 atBottom=true（不再永久悬挂回到底部钮）。
    curRatio2 = 0.5;
    curKey = 'sess-reapply-unscrollable';
    curItems = ['reu'];
    geo(el, 500, 700, 0);
    await act(async () => {
      root.render(<ProbeSwitch />);
    });
    expect(api!.atBottom).toBe(false);
    clientHeight = 900;
    await fireResize();
    expect(api!.atBottom).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(api!.atBottom).toBe(true);

    // 4. scrollToBottom 与 jumpToTop 分别独立验证 prevScrollHeight 与 prevClientHeight 同步：
    //    4a-i（仅内容从 5000 缩到 2500，clientHeight 不变）：离底停在 1400 点击 scrollToBottom（异步平滑滚动期间），
    //         用户立刻上拖滚动条到 800 必须正常打断（若未同步 prevScrollHeight，onScroll 会误判 contentShrunk=true 跳过打断）。
    curRatio2 = null;
    curKey = 'sess-stb-sync-h';
    curItems = ['s'];
    geo(el, 5000, 900, 1400);
    await act(async () => {
      root.render(<ProbeSwitch />);
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    await act(async () => {
      api!.interrupt();
    });
    await scrollTo(el, 1400);
    expect(api!.atBottom).toBe(false);
    scrollHeight = 2500;
    await act(async () => {
      api!.scrollToBottom();
    });
    expect(api!.atBottom).toBe(true);
    await scrollTo(el, 800); // step=-600 < -2, dist=800
    expect(api!.atBottom).toBe(false);
    expect(scrollTop).toBe(800);
    // 关键二次验证：若 scrollToBottom 未同步 prevScrollHeight，上一步因 contentShrunk=true 跳过打断导致
    // interrupted 仍为 false；此时无向下手势滑入 near 带（dist=50, !atEdge）会被误复挂为 atBottom=true！
    await scrollTo(el, 1550);
    expect(api!.atBottom).toBe(false);

    //    4a-ii（仅视口 clientHeight 从 900 缩到 700，scrollHeight 不变）：点击 scrollToBottom 后上拖滚动条
    //          不得被误判为 viewportResized 强拉回底（精准隔离 scrollToBottom 同步 prevClientHeight）。
    geo(el, 2500, 900, 1400);
    await act(async () => {
      api!.interrupt();
    });
    await fireScroll(el);
    clientHeight = 700;
    await act(async () => {
      api!.scrollToBottom();
    });
    expect(api!.atBottom).toBe(true);
    await scrollTo(el, 800);
    expect(api!.atBottom).toBe(false);
    expect(scrollTop).toBe(800);

    //    4b-i（jumpToTop prevScrollHeight 同步）：内容从 5000 缩到 2500 后调用 jumpToTop(1598, 'auto')（dist=2），
    //         随后微拖 -4px 停在 1594（dist=6<12）：因 jumpToTop 已同步 prevScrollHeight=2500，clampedByShrink=false，
    //         120ms 静止窗口可正常复挂。
    geo(el, 5000, 900, 4100);
    await fireScroll(el);
    scrollHeight = 2500;
    await act(async () => {
      api!.jumpToTop(1598, 'auto');
    });
    expect(api!.atBottom).toBe(false);
    await scrollTo(el, 1594);
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(api!.atBottom).toBe(true);

    //    4b-ii（jumpToTop prevClientHeight 同步，maxScroll > 0 严格变异击杀）：
    //          视口从 400 扩到 900（内容 3000 仍可滚）后调用 jumpToTop(1500, 'auto')；随后轻滚下轮置
    //          downwardIntent=true，再上拖滚动条至 1000（step=-500, !near）后滑入 near && !atEdge（dist=50）：
    //          因 jumpToTop 已同步 prevClientHeight=900，上拖时 viewportResized=false，正确清零 downwardIntent，
    //          闸 3 拦住 dist=50 不误复挂（若删 jumpToTop 的 prevClientHeight 同步，上拖跳过清 downwardIntent，
    //          dist=50 会被误复挂为 atBottom=true）。
    geo(el, 3000, 400, 2600);
    await fireScroll(el);
    clientHeight = 900;
    await act(async () => {
      api!.jumpToTop(1500, 'auto');
    });
    expect(api!.atBottom).toBe(false);
    await wheel(el, 40); // downwardIntent = true
    await scrollTo(el, 1000); // step=-500 < -2, dist=1100 (!near) → 清 downwardIntent
    await scrollTo(el, 2050); // dist=50 (near && !atEdge)
    expect(api!.atBottom).toBe(false);

    // 5. 补齐三类边界死锁与定时器竞态回归（契约 856）：
    //    5a. scrollToBottom 在不满一屏（scrollHeight < clientHeight）时 lastWritten 必须钳位 >= 0：
    //        否则写进负数 lastWritten=-400，后续流式增长到 1400 时闸 2 |0 - (-400)| > 1 永久拒写，
    //        形成 scrollTop=0 且 atBottom=true（按钮隐藏）的死锁。
    curRatio2 = 0.5;
    curKey = 'sess-stb-unscrollable';
    curItems = ['stbu'];
    geo(el, 500, 900, 0);
    await act(async () => {
      root.render(<ProbeSwitch />);
    });
    expect(api!.atBottom).toBe(false);
    await act(async () => {
      api!.scrollToBottom();
    });
    expect(api!.atBottom).toBe(true);
    scrollHeight = 1400;
    await fireResize();
    expect(scrollTop).toBe(500);
    expect(api!.atBottom).toBe(true);

    //    5b-i. handleObserverTick Path A（switchGuard 到期后 viewportResized && maxScroll <= 0，无 scroll 事件）：
    //          restoreRatio=0 会话（interrupted=false, scrollTop=0）在 500ms 到期后视口扩大超过内容高度，
    //          零 scroll 事件下单拍 RO 立即复位 atBottom=true 并同步全部基准，随后内容长高继续自动跟随到底。
    curRatio2 = 0;
    curKey = 'sess-ro-unscrollable-a';
    curItems = ['roua'];
    geo(el, 500, 400, 0);
    await act(async () => {
      root.render(<ProbeSwitch />);
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(scrollTop).toBe(0);
    expect(api!.atBottom).toBe(false);
    clientHeight = 900; // maxScroll = -400 <= 0，scrollTop 保持 0、零 scroll 事件
    await fireResize();
    expect(api!.atBottom).toBe(true);
    scrollHeight = 1400;
    await fireResize();
    expect(scrollTop).toBe(500);

    //    5b-ii. handleObserverTick Path B（interrupted=true 停在 scrollTop=0 后窗口最大化，单拍 RO）：
    //           未打断分支与已打断分支均须优先命中 maxScroll <= 0 复位，避免空闲会话单拍 RO 漏清按钮。
    curRatio2 = null;
    curKey = 'sess-ro-unscrollable-b';
    curItems = ['roub'];
    geo(el, 700, 500, 200);
    await act(async () => {
      root.render(<ProbeSwitch />);
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    await wheel(el, -120);
    await scrollTo(el, 0);
    expect(api!.atBottom).toBe(false);
    clientHeight = 800; // maxScroll = -100 <= 0，零 scroll 事件
    await fireResize();
    expect(api!.atBottom).toBe(true);

    //    5b-iii. touchActive 护栏（viewportResized 与非 viewportResized 双分支）+ touchend 兜底恢复：
    //            手指按住且已上滑打断期间视口扩至不满一屏不得中途清 interrupted/复位，松手后立即复位 atBottom=true。
    geo(el, 700, 500, 200);
    await fireScroll(el);
    await touch(el, 'touchstart', 100);
    await touch(el, 'touchmove', 120); // frameDy=+20 > GESTURE_PX → interrupted=true, touchActive=true
    expect(api!.atBottom).toBe(false);
    clientHeight = 800;
    scrollTop = 0;
    await fireResize(); // viewportResized=true 分支守住 !touchActive（并消费 prevClientHeight=800）
    expect(api!.atBottom).toBe(false);
    await fireResize(); // viewportResized=false 分支同样守住 !touchActive
    expect(api!.atBottom).toBe(false);
    await touch(el, 'touchend');
    expect(api!.atBottom).toBe(true);

    //    5d. 零 scroll 事件路径（switchGuardTimer / handleObserverTick / onTouchEnd / scrollToBottom）
    //        均须回写 onPersist(el, true) 清掉缓存中残留的 wasAtBottom=false；已在贴底态 touchend 不得冗余回写。
    const persistedEvents: boolean[] = [];
    let persistKey = 'sess-persist-idle';
    let persistRatio: number | null = 0.5;
    function ProbePersistUnscrollable(): JSX.Element {
      api = useStickToBottom(['p'], persistKey, {
        restoreRatio: () => persistRatio,
        onPersist: (_e, atBottom) => persistedEvents.push(atBottom),
      });
      return (
        <div ref={api.scrollRef} onScroll={api.onScroll}>
          <div ref={api.contentRef} />
        </div>
      );
    }
    const subHost = document.createElement('div');
    document.body.appendChild(subHost);
    const subRoot = createRoot(subHost);
    try {
      await act(async () => {
        subRoot.render(<ProbePersistUnscrollable />);
      });
      const pel = subHost.firstChild as HTMLElement;
      pel.scrollTo = vi.fn();
      // 1) switchGuardTimer 到期对空闲不满一屏的 restoreRatio 会话自动复位并回写 onPersist(true)
      persistKey = 'sess-persist-timer';
      geo(pel, 500, 900, 0);
      await act(async () => {
        subRoot.render(<ProbePersistUnscrollable />);
      });
      expect(api!.atBottom).toBe(false);
      persistedEvents.length = 0;
      await act(async () => {
        vi.advanceTimersByTime(600);
      });
      expect(api!.atBottom).toBe(true);
      expect(persistedEvents).toEqual([true]);

      // 2) scrollToBottom 在不满一屏时立即回写 onPersist(true)
      persistKey = 'sess-persist-stb';
      geo(pel, 500, 900, 0);
      await act(async () => {
        subRoot.render(<ProbePersistUnscrollable />);
      });
      expect(api!.atBottom).toBe(false);
      persistedEvents.length = 0;
      await act(async () => {
        api!.scrollToBottom();
      });
      expect(api!.atBottom).toBe(true);
      expect(persistedEvents).toEqual([true]);

      // 3) onTouchEnd：离底态松手回写 onPersist(true)；已在贴底态松手不产生冗余 onPersist
      persistRatio = null;
      persistKey = 'sess-persist-touch';
      geo(pel, 700, 500, 200);
      await act(async () => {
        subRoot.render(<ProbePersistUnscrollable />);
      });
      await act(async () => {
        vi.advanceTimersByTime(600);
      });
      await touch(pel, 'touchstart', 100);
      await touch(pel, 'touchmove', 120);
      expect(api!.atBottom).toBe(false);
      clientHeight = 900;
      scrollTop = 0;
      persistedEvents.length = 0;
      await touch(pel, 'touchend');
      expect(api!.atBottom).toBe(true);
      expect(persistedEvents).toEqual([true]);
      // 已在贴底态的不满一屏容器再次轻触松手：wasOffBottom=false，不触发冗余 onPersist
      persistedEvents.length = 0;
      await touch(pel, 'touchstart', 100);
      await touch(pel, 'touchend');
      expect(persistedEvents).toEqual([]);
    } finally {
      await act(async () => {
        subRoot.unmount();
      });
      subHost.remove();
    }

    //    5c. nearSettleTimer（120ms）在 jumpToTop(smooth) / wheel-up / interrupt / scrollToBottom / unmount 均必须清零：
    curRatio2 = null;
    curKey = 'sess-near-settle-cancel';
    curItems = ['nsc'];
    geo(el, 2000, 200, 1795);
    await act(async () => {
      root.render(<ProbeSwitch />);
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    // 显式桩住 el.scrollTo 为异步平滑空操作，确保 scrollTop 留在 1795（dist=5<12），杜绝平滑跳转假通过
    el.scrollTo = vi.fn();

    const armNearSettle = async (): Promise<void> => {
      geo(el, 2000, 200, 1795);
      await act(async () => {
        api!.interrupt();
      });
      await fireScroll(el);
      expect(api!.atBottom).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
    };

    // 5c-i: jumpToTop(smooth) 取消 120ms nearSettleTimer
    await armNearSettle();
    await act(async () => {
      vi.advanceTimersByTime(50);
      api!.jumpToTop(400, 'smooth');
    });
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    expect(api!.atBottom).toBe(false);

    // 5c-ii: wheel-up（applyInterrupt）取消 120ms nearSettleTimer
    await armNearSettle();
    await act(async () => {
      vi.advanceTimersByTime(50);
    });
    await wheel(el, -40);
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    expect(api!.atBottom).toBe(false);

    // 5c-iii: interrupt() 取消 120ms nearSettleTimer
    await armNearSettle();
    await act(async () => {
      vi.advanceTimersByTime(50);
      api!.interrupt();
    });
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    expect(api!.atBottom).toBe(false);

    // 5c-iv: scrollToBottom() 立即取消悬挂的 120ms nearSettleTimer
    await armNearSettle();
    await act(async () => {
      api!.scrollToBottom();
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(api!.atBottom).toBe(true);

    // 5c-v: 卸载清理取消悬挂的 120ms nearSettleTimer（零定时器泄漏）
    await armNearSettle();
    await act(async () => {
      root.unmount();
    });
    expect(vi.getTimerCount()).toBe(0);

    vi.useRealTimers();
  });
});

