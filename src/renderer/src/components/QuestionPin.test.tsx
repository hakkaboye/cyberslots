/**
 * @vitest-environment jsdom
 *
 * 桌面吸顶提问胶囊的**判据接线**（此前桌面端零覆盖 —— 手机端有 4 个用例文件，
 * 判据唯一真源 @shared/questionPin 也有纯函数用例，但桌面壳这一层没有）：
 * 桌面此前只按 `kind === 'user'` 过滤，会钉住赛马结果消息（点进去跳错位置）；
 * 判据收口后本端跟着修正，回归时本文件负责拦截。
 *  ① 赛马结果消息（user 形态但非提问）不成为钉点；
 *  ② 纯图片提问（无文字）算一问，摘要显示占位文案而不是空白胶囊；
 *  ③ 无文字无附件的 user 消息不算提问；
 *  ④ 回跳按钮的 title 走 i18n。
 */

import { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import QuestionPin from './QuestionPin';
import { UserBubble } from './stream/leaves/UserBubble';
import { useChatStore } from '../store/chatStore';

let host: HTMLDivElement;
let root: Root;
let scroller: HTMLDivElement;
let content: HTMLDivElement;

function userMsg(id: string, text: string, extra?: Record<string, unknown>): UnifiedMessage {
  return { kind: 'user', id, turnId: 1, text, createdAt: 1, ...extra } as UnifiedMessage;
}

/** 造一个已滚出视口顶缘的消息节点（offsetTop + offsetHeight < scrollTop + 8）。 */
function scrolledOutMsg(id: string): void {
  const el = document.createElement('div');
  el.setAttribute('data-msg-id', id);
  Object.defineProperty(el, 'offsetTop', { value: 10, configurable: true });
  Object.defineProperty(el, 'offsetHeight', { value: 40, configurable: true });
  content.appendChild(el);
}

/** 挂载并冲干净 rAF（钉住状态由 rAF 节流后的 update 计算）。 */
async function renderPin(messages: UnifiedMessage[]): Promise<void> {
  await act(async () => {
    useChatStore.setState({ ui: { 's-1': { messages } } } as never);
    root.render(<QuestionPin sessionId="s-1" scrollRef={{ current: scroller }} />);
  });
  await act(async () => {
    vi.advanceTimersByTime(200);
  });
}

function pinText(): string | null {
  return host.querySelector('button')?.textContent ?? null;
}

beforeEach(() => {
  vi.useFakeTimers();
  useChatStore.setState({ settings: { language: 'zh' } } as never);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);

  scroller = document.createElement('div');
  content = document.createElement('div');
  scroller.appendChild(content);
  document.body.appendChild(scroller);
  // 视口已滚到 100px → 上面 offsetTop=10/height=40 的节点全部滚出。
  scroller.scrollTop = 100;
  scroller.scrollTo = vi.fn() as unknown as typeof scroller.scrollTo;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  scroller.remove();
  vi.useRealTimers();
});

describe('桌面吸顶提问胶囊判据', () => {
  it('赛马结果消息不成为钉点（且有文字也不钉）', async () => {
    scrolledOutMsg('u-1');
    scrolledOutMsg('u-2');
    await renderPin([
      userMsg('u-1', '第一问：关于缓存'),
      userMsg('u-2', '赛马结果汇报', { raceResult: { winnerId: 'a' } }),
    ]);
    expect(pinText()).toBe('第一问：关于缓存');
  });

  it('纯图片提问算一问：摘要显示 [图片] 而非空白胶囊', async () => {
    scrolledOutMsg('u-1');
    scrolledOutMsg('u-2');
    await renderPin([
      userMsg('u-1', '上一条文字提问'),
      userMsg('u-2', '', { attachments: ['C:\\ws\\shot.png'] }),
    ]);
    expect(pinText()).toBe('[图片]');
  });

  it('无文字无附件的 user 消息不算提问', async () => {
    scrolledOutMsg('u-1');
    scrolledOutMsg('u-2');
    await renderPin([userMsg('u-1', '真正的提问'), userMsg('u-2', '   ')]);
    expect(pinText()).toBe('真正的提问');
  });

  it('回跳按钮的 title 走 i18n（中文设置）', async () => {
    scrolledOutMsg('u-1');
    await renderPin([userMsg('u-1', '第一问')]);
    expect(host.querySelector('button')?.getAttribute('title')).toBe('回到这条提问');
  });

  it('吸顶胶囊展开行内 ⟦SL:id⟧ 胶囊（不暴露裸标记）并摘要仅元信息 sessionLinks', async () => {
    scrolledOutMsg('u-sl');
    await renderPin([
      userMsg('u-sl', 'Compare ⟦SL:sl_1⟧ and ⟦SL:orphan⟧', {
        sessionLinks: [
          { id: 'sl_1', targetSessionId: 's-auth', targetTitle: 'Auth', mode: 'read', readScope: 'recent_3' },
        ],
      }),
    ]);
    expect(pinText()).toBe('Compare [📖 Auth] and');

    // 移动端直传 standalone sessionLinks（正文不含 ⟦SL:id⟧）：胶囊仍展示目标引用标题
    await renderPin([
      userMsg('u-sl', 'Check this', {
        sessionLinks: [
          { id: 'sl_mob', targetSessionId: 's-auth', targetTitle: 'Auth', mode: 'read', readScope: 'recent_3' },
        ],
      }),
    ]);
    expect(pinText()).toBe('📖 Auth Check this');
  });

  it('严格 <session_link_return> 自动回传消息不成为吸顶提问，保留前面真实提问', async () => {
    scrolledOutMsg('u-real');
    scrolledOutMsg('u-ret');
    await renderPin([
      userMsg('u-real', '帮我修复登录'),
      userMsg(
        'u-ret',
        '<session_link_return link_id="sl_1" from_session="B" from_title="Worker">\n已完成。\n</session_link_return>',
      ),
    ]);
    expect(pinText()).toBe('帮我修复登录');
  });
});

function rectOf(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    left: 0,
    right: 600,
    width: 600,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

describe('桌面吸顶提问胶囊识别精度与偏移同步回归', () => {
  it('按可见气泡本体 [data-user-bubble] 判定离开视窗（排除 22px 透明操作行），刚离开视窗即浮现且支持亚像素与缩放归一', async () => {
    const viewportTop = 80;
    const viewportH = 500;
    let scaleY = 1;
    let bubbleTop = 24;
    let bubbleH = 46;
    const invisibleActionRowH = 22;

    Object.defineProperty(scroller, 'clientHeight', { value: viewportH, configurable: true });
    Object.defineProperty(scroller, 'offsetHeight', { value: viewportH, configurable: true });
    scroller.getBoundingClientRect = () => rectOf(viewportTop, viewportH * scaleY);

    const msgEl = document.createElement('div');
    msgEl.setAttribute('data-msg-id', 'u-vis');
    const bubbleEl = document.createElement('div');
    bubbleEl.setAttribute('data-user-bubble', '');
    msgEl.appendChild(bubbleEl);
    content.appendChild(msgEl);

    // 外层 [data-msg-id] 包含气泡下方 22px 透明 hover 操作行，总高 = bubbleH + 22
    msgEl.getBoundingClientRect = () =>
      rectOf(viewportTop + (bubbleTop - scroller.scrollTop) * scaleY, (bubbleH + invisibleActionRowH) * scaleY);
    bubbleEl.getBoundingClientRect = () =>
      rectOf(viewportTop + (bubbleTop - scroller.scrollTop) * scaleY, bubbleH * scaleY);

    const scrollTo = async (top: number): Promise<void> => {
      scroller.scrollTop = top;
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(32);
      });
    };

    scroller.scrollTop = 0;
    await renderPin([userMsg('u-vis', '刚离开视窗的提问')]);
    expect(pinText()).toBeNull();

    // 气泡底缘 70px：scrollTop=68 时仍有 2px 可见气泡在视口内 → 不提前重复浮出胶囊
    await scrollTo(68);
    expect(pinText()).toBeNull();

    // scrollTop=70 时可见气泡刚好完全离开视口（而外层含 22px 透明操作行仍在 y=0..22）→ 必须立即浮现
    await scrollTo(70);
    expect(pinText()).toBe('刚离开视窗的提问');

    // 高 DPI 亚像素残差（bottom = 70.4）：强制刷新偏移表以真实写入 46.4，避免因 |0.4|<=0.5 未重测而产生假绿
    bubbleH = 46.4;
    await renderPin([userMsg('u-vis', '亚像素残差提问')]);
    // scrollTop=69 时剩余 1.4px > 1px 容差 → 不提前浮出
    await scrollTo(69);
    expect(pinText()).toBeNull();
    // scrollTop=70 时剩余 0.4px <= 1px 容差 → 必须立即浮现（EXIT_TOLERANCE_PX=0 时 70.4<=70 会失败）
    await scrollTo(70);
    expect(pinText()).toBe('亚像素残差提问');

    // Quick Zoom modal-scale-in 缩放过渡期（scale(0.96)）→ 重建并验证 scaleY 归一后的显隐与回跳精度
    bubbleTop = 200;
    bubbleH = 46;
    scaleY = 0.96;
    scroller.scrollTop = 0;
    await renderPin([userMsg('u-vis', '缩放过渡提问')]);
    await scrollTo(244);
    expect(pinText()).toBeNull();
    await scrollTo(246);
    expect(pinText()).toBe('缩放过渡提问');

    // 点击胶囊回跳使用可见气泡顶缘 - 14 = 186（未做 invScale 归一会算出 187.84）
    await act(async () => {
      host.querySelector('button')?.click();
    });
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 186, behavior: 'smooth' });
  });

  it('UserBubble 在纯文本 / 纯图片 / 图文混合 / 纯文档形态下均将 data-user-bubble 标注在可见气泡本体上，不含底部透明操作行', async () => {
    const origCyberslots = (window as unknown as { cyberslots?: unknown }).cyberslots;
    (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
      attachmentDataUrl: vi.fn(async () => 'data:image/png;base64,iVBORw0KGgo='),
      openIn: vi.fn(),
    };
    const bubbleHost = document.createElement('div');
    document.body.appendChild(bubbleHost);
    const bubbleRoot = createRoot(bubbleHost);
    try {
      const cases: Array<{
        name: string;
        msg: Extract<UnifiedMessage, { kind: 'user' }>;
        assertInner: (bubble: HTMLElement) => void;
      }> = [
        {
          name: '纯文本',
          msg: userMsg('u-text', '测试气泡本体') as Extract<UnifiedMessage, { kind: 'user' }>,
          assertInner: (bubble) => {
            expect(bubble.textContent).toContain('测试气泡本体');
            expect(bubble.querySelectorAll('button')).toHaveLength(0);
          },
        },
        {
          name: '纯图片',
          msg: userMsg('u-img', '', { attachments: ['/tmp/shot.png'] }) as Extract<UnifiedMessage, { kind: 'user' }>,
          assertInner: (bubble) => {
            expect(bubble.querySelector('img')).not.toBeNull();
          },
        },
        {
          name: '图文混合',
          msg: userMsg('u-mix', '看这张图', { attachments: ['/tmp/mix.png'] }) as Extract<UnifiedMessage, { kind: 'user' }>,
          assertInner: (bubble) => {
            expect(bubble.querySelector('img')).not.toBeNull();
            expect(bubble.textContent).toContain('看这张图');
          },
        },
        {
          name: '纯文档',
          msg: userMsg('u-doc', '', {
            attachments: ['/data/ws/remote-attachments/u1-design.pdf'],
          }) as Extract<UnifiedMessage, { kind: 'user' }>,
          assertInner: (bubble) => {
            expect(bubble.textContent).toContain('design.pdf');
          },
        },
      ];

      for (const c of cases) {
        await act(async () => {
          bubbleRoot.render(<UserBubble sessionId="s-1" msg={c.msg} />);
          await Promise.resolve();
        });
        await act(async () => {
          await Promise.resolve();
        });
        const bubble = bubbleHost.querySelector<HTMLElement>('[data-user-bubble]');
        expect(bubble, c.name).not.toBeNull();
        expect(bubble!.className, c.name).toContain('rounded-sheet');
        expect(bubble!.className, c.name).toContain('bg-bg-hover');
        c.assertInner(bubble!);
        // 底部 hover 操作行（group/user 末子节点，含复制/回退按钮）必须位于 [data-user-bubble] 之外，避免被计入可见气泡高度
        const actionRow = bubbleHost.firstElementChild?.lastElementChild as HTMLElement | null;
        expect(actionRow, c.name).not.toBeNull();
        expect(actionRow!.querySelectorAll('button').length, c.name).toBeGreaterThan(0);
        expect(bubble!.contains(actionRow!), c.name).toBe(false);
      }
    } finally {
      await act(async () => {
        bubbleRoot.unmount();
      });
      bubbleHost.remove();
      (window as unknown as { cyberslots?: unknown }).cyberslots = origCyberslots;
    }
  });

  it('滚动事件绝不取消已到期的 ResizeObserver 重建（虚拟时钟 + 手动 rAF 队列确定性验证）', async () => {
    const OrigRO = globalThis.ResizeObserver;
    const roCbs = new Set<ResizeObserverCallback>();
    class SpyResizeObserver {
      constructor(private cb: ResizeObserverCallback) {
        roCbs.add(cb);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {
        roCbs.delete(this.cb);
      }
    }
    globalThis.ResizeObserver = SpyResizeObserver as unknown as typeof ResizeObserver;

    let now = 1000;
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    let nextRafId = 1;
    const pendingRafs = new Map<number, FrameRequestCallback>();
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId++;
      pendingRafs.set(id, cb);
      return id;
    });
    const cancelRafSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
      pendingRafs.delete(id);
    });
    const flushRafs = async (): Promise<void> => {
      const batch = [...pendingRafs.values()];
      pendingRafs.clear();
      await act(async () => {
        for (const cb of batch) cb(now);
      });
    };

    try {
      const viewportH = 500;
      Object.defineProperty(scroller, 'clientHeight', { value: viewportH, configurable: true });
      Object.defineProperty(scroller, 'offsetHeight', { value: viewportH, configurable: true });
      scroller.getBoundingClientRect = () => rectOf(0, viewportH);

      let u1Top = 24;
      let u2Top = 400;
      const makeBubble = (id: string, getTop: () => number): void => {
        const msgEl = document.createElement('div');
        msgEl.setAttribute('data-msg-id', id);
        const b = document.createElement('div');
        b.setAttribute('data-user-bubble', '');
        msgEl.appendChild(b);
        content.appendChild(msgEl);
        msgEl.getBoundingClientRect = () => rectOf(getTop() - scroller.scrollTop, 68);
        b.getBoundingClientRect = () => rectOf(getTop() - scroller.scrollTop, 46);
      };
      makeBubble('u-1', () => u1Top);
      makeBubble('u-2', () => u2Top);

      scroller.scrollTop = 100;
      await renderPin([userMsg('u-1', '第一问'), userMsg('u-2', '第二问')]);
      expect(pinText()).toBe('第一问');

      // 第 1 次 RO（now=1000）：触发 leading rAF 并完成重建（lastResizeRebuildAt=1000）
      await act(async () => {
        for (const cb of roCbs) cb([], {} as ResizeObserver);
      });
      await flushRafs();

      // 第 2 次 RO（now=1050）：间隔 50ms < 200ms → 进入突发期（resizeBurstUntil=1250）并挂 150ms trailing 定时器
      now = 1050;
      u2Top = 150;
      await act(async () => {
        for (const cb of roCbs) cb([], {} as ResizeObserver);
      });
      expect(pendingRafs.size).toBe(0);

      // 推进 150ms 到 trailing 定时器到期瞬间（now=1200）：此时 rAF 刚入队尚未执行
      now = 1200;
      await act(async () => {
        vi.advanceTimersByTime(150);
      });
      expect(pendingRafs.size).toBe(1);
      expect(pinText()).toBe('第一问');

      // 在该 rAF 执行前派发 scroll：绝不可 cancelAnimationFrame 冲掉已到期的重建请求
      const cancelCallsBeforeScroll = cancelRafSpy.mock.calls.length;
      scroller.scrollTop = 196;
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'));
      });
      expect(cancelRafSpy.mock.calls.length).toBe(cancelCallsBeforeScroll);
      expect(pendingRafs.size).toBe(1);

      // 冲掉同一帧 rAF：执行重建并立即切到第二问
      await flushRafs();
      expect(pinText()).toBe('第二问');
    } finally {
      perfSpy.mockRestore();
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
      globalThis.ResizeObserver = OrigRO;
    }
  });

  it('无缩放小数视口高度（如 500.4px vs offsetHeight=500）在长会话 scrollTop=30000 下零取整放大偏移且滚动不误触发全表重测', async () => {
    const viewportTop = 80;
    const viewportH = 500;
    Object.defineProperty(scroller, 'clientHeight', { value: viewportH, configurable: true });
    Object.defineProperty(scroller, 'offsetHeight', { value: viewportH, configurable: true });
    // 高 DPI / flex-1 常见亚像素高度差 0.4px（无 CSS transform）
    scroller.getBoundingClientRect = () => rectOf(viewportTop, 500.4);

    const makeTrackedBubble = (id: string, top: number, height: number): { rectCalls: () => number; reset: () => void } => {
      const msgEl = document.createElement('div');
      msgEl.setAttribute('data-msg-id', id);
      const b = document.createElement('div');
      b.setAttribute('data-user-bubble', '');
      msgEl.appendChild(b);
      content.appendChild(msgEl);
      let calls = 0;
      msgEl.getBoundingClientRect = () => rectOf(viewportTop + top - scroller.scrollTop, height + 22);
      b.getBoundingClientRect = () => {
        calls += 1;
        return rectOf(viewportTop + top - scroller.scrollTop, height);
      };
      return {
        rectCalls: () => calls,
        reset: () => {
          calls = 0;
        },
      };
    };

    const farProbe = makeTrackedBubble('u-far', 1000, 46);
    makeTrackedBubble('u-mid', 20000, 46);
    makeTrackedBubble('u-long', 29954, 46); // bottom = 30000

    scroller.scrollTop = 29998;
    await renderPin([
      userMsg('u-far', '远端提问'),
      userMsg('u-mid', '中段提问'),
      userMsg('u-long', '长会话末段提问'),
    ]);
    // u-long 仍有 2px 可见，此时钉住 u-mid
    expect(pinText()).toBe('中段提问');

    // scrollTop=30000 时 u-long 底缘刚好离屏（而远端 u-far 距视口 -29000px，若误除 500.4/500 会偏移 +23px；
    // 在 scrollTop=32000 滚动中 u-long 自身距视口 -2046px 也会产生 +1.64px 漂移并触发 farProbe 重测）
    farProbe.reset();
    scroller.scrollTop = 30000;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(32);
    });
    expect(pinText()).toBe('长会话末段提问');

    // 常规下滚 2000px，布局未变：远端节点绝不应被误判漂移而触发全表重测
    farProbe.reset();
    for (const pos of [30700, 31400, 32000]) {
      scroller.scrollTop = pos;
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(32);
      });
    }
    expect(farProbe.rectCalls()).toBe(0);

    // 点击胶囊回跳应精准落到 29954 - 14 = 29940（不得因取整放大裁切气泡顶缘）
    await act(async () => {
      host.querySelector('button')?.click();
    });
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 29940, behavior: 'smooth' });
  });

  it('60Hz 流式突发期与底部 scrollHeight 增长下不触发每帧强制回流或无关全表重扫', async () => {
    const OrigRO = globalThis.ResizeObserver;
    const roCbs = new Set<ResizeObserverCallback>();
    class SpyResizeObserver {
      constructor(private cb: ResizeObserverCallback) {
        roCbs.add(cb);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {
        roCbs.delete(this.cb);
      }
    }
    globalThis.ResizeObserver = SpyResizeObserver as unknown as typeof ResizeObserver;

    let now = 2000;
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const viewportH = 500;
      let scrollH = 1200;
      Object.defineProperty(scroller, 'clientHeight', { value: viewportH, configurable: true });
      Object.defineProperty(scroller, 'offsetHeight', { value: viewportH, configurable: true });
      Object.defineProperty(scroller, 'scrollHeight', { get: () => scrollH, configurable: true });
      const scrollerRectSpy = vi.fn(() => rectOf(0, viewportH));
      scroller.getBoundingClientRect = scrollerRectSpy;

      const bRectSpies: Array<ReturnType<typeof vi.fn>> = [];
      for (const [id, top] of [
        ['u-1', 20],
        ['u-2', 200],
        ['u-3', 500],
        ['u-4', 900],
      ] as const) {
        const msgEl = document.createElement('div');
        msgEl.setAttribute('data-msg-id', id);
        const b = document.createElement('div');
        b.setAttribute('data-user-bubble', '');
        msgEl.appendChild(b);
        content.appendChild(msgEl);
        msgEl.getBoundingClientRect = () => rectOf(top - scroller.scrollTop, 68);
        const spy = vi.fn(() => rectOf(top - scroller.scrollTop, 46));
        b.getBoundingClientRect = spy;
        bRectSpies.push(spy);
      }

      scroller.scrollTop = 100;
      await renderPin([
        userMsg('u-1', '第一问'),
        userMsg('u-2', '第二问'),
        userMsg('u-3', '第三问'),
        userMsg('u-4', '第四问'),
      ]);
      expect(pinText()).toBe('第一问');

      // 场景 A：底部 AI 流式增长（scrollHeight 变大但上方气泡未动），非突发期滚动不触发无关节点全表重扫
      bRectSpies.forEach((s) => s.mockClear());
      scrollH = 1800;
      scroller.scrollTop = 120;
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(32);
      });
      // u-3 / u-4 既非 checkCur 也非 checkNext，绝不应被重测
      expect(bRectSpies[2]).not.toHaveBeenCalled();
      expect(bRectSpies[3]).not.toHaveBeenCalled();

      // 场景 B：60Hz 流式突发期内（连续 RO 间隔 < 200ms），滚动帧零 querySelector / 零 getBoundingClientRect / 零 pinBtn.offsetHeight
      const pinBtn = host.querySelector<HTMLButtonElement>('button')!;
      const pinOffsetHSpy = vi.fn(() => 32);
      Object.defineProperty(pinBtn, 'offsetHeight', { get: pinOffsetHSpy, configurable: true });
      const querySpy = vi.spyOn(scroller, 'querySelector');

      await act(async () => {
        for (const cb of roCbs) cb([], {} as ResizeObserver);
        vi.advanceTimersByTime(20);
      });
      now = 2064;
      await act(async () => {
        for (const cb of roCbs) cb([], {} as ResizeObserver);
      });

      querySpy.mockClear();
      scrollerRectSpy.mockClear();
      bRectSpies.forEach((s) => s.mockClear());
      pinOffsetHSpy.mockClear();

      now = 2080;
      scroller.scrollTop = 260;
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(20);
      });
      expect(pinText()).toBe('第二问');
      expect(querySpy).not.toHaveBeenCalled();
      expect(scrollerRectSpy).not.toHaveBeenCalled();
      expect(bRectSpies.every((s) => s.mock.calls.length === 0)).toBe(true);
      expect(pinOffsetHSpy).not.toHaveBeenCalled();

      querySpy.mockRestore();
    } finally {
      perfSpy.mockRestore();
      globalThis.ResizeObserver = OrigRO;
    }
  });

  it('单条 0×0 未测节点不截断后续提问二分与推顶，隐藏容器恢复可见后正常钉住，多条连续漂移与 detached 节点可自愈', async () => {
    const OrigRO = globalThis.ResizeObserver;
    const roCbs = new Set<ResizeObserverCallback>();
    class SpyResizeObserver {
      constructor(private cb: ResizeObserverCallback) {
        roCbs.add(cb);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {
        roCbs.delete(this.cb);
      }
    }
    globalThis.ResizeObserver = SpyResizeObserver as unknown as typeof ResizeObserver;

    let now = 3000;
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      let visible = false;
      const viewportH = 500;
      Object.defineProperty(scroller, 'clientHeight', { get: () => (visible ? viewportH : 0), configurable: true });
      Object.defineProperty(scroller, 'offsetHeight', { get: () => (visible ? viewportH : 0), configurable: true });
      scroller.getBoundingClientRect = () => (visible ? rectOf(0, viewportH) : rectOf(0, 0));

      let u1Top = 20;
      let u2Hidden = true;
      let u2Top = 80;
      let u3Top = 140;
      let u4Top = 420;
      const makeNode = (id: string, getRect: () => DOMRect): HTMLDivElement => {
        const msgEl = document.createElement('div');
        msgEl.setAttribute('data-msg-id', id);
        const b = document.createElement('div');
        b.setAttribute('data-user-bubble', '');
        msgEl.appendChild(b);
        content.appendChild(msgEl);
        msgEl.getBoundingClientRect = getRect;
        b.getBoundingClientRect = getRect;
        return msgEl;
      };
      makeNode('u-1', () => (visible ? rectOf(u1Top - scroller.scrollTop, 40) : rectOf(0, 0)));
      makeNode('u-2', () => (visible && !u2Hidden ? rectOf(u2Top - scroller.scrollTop, 40) : rectOf(0, 0)));
      const u3Node = makeNode('u-3', () => (visible ? rectOf(u3Top - scroller.scrollTop, 40) : rectOf(0, 0)));
      makeNode('u-4', () => (visible ? rectOf(u4Top - scroller.scrollTop, 40) : rectOf(0, 0)));

      // 1) 容器隐藏（全 0×0）：不闪出幽灵胶囊
      scroller.scrollTop = 200;
      await renderPin([
        userMsg('u-1', '第一问'),
        userMsg('u-2', '隐藏问'),
        userMsg('u-3', '第三问'),
        userMsg('u-4', '第四问'),
      ]);
      expect(pinText()).toBeNull();

      // 2) 容器恢复可见（仅 u-2 为 0×0）：二分不得被 u-2 截断，精准钉住 u-3 且无异常上推
      visible = true;
      await act(async () => {
        for (const cb of roCbs) cb([], {} as ResizeObserver);
        vi.advanceTimersByTime(32);
      });
      expect(pinText()).toBe('第三问');
      const wrap = host.querySelector('button')!.parentElement!;
      expect(wrap.style.transform).toBe('');

      // 2b) 滚到 u-1（20..60）与 u-3（140..180）之间（scrollTop=80，u-2 仍为 0×0）：不得误钉幽灵 u-2，也不得被 u-2 触发假推顶
      scroller.scrollTop = 80;
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(32);
      });
      expect(pinText()).toBe('第一问');
      expect(host.querySelector('button')!.parentElement!.style.transform).toBe('');

      // 3) 多条连续折叠导致漂移超过 1 条：先让 u-2/u-3 恢复到下方（过 250ms 后脱离突发期），再把 u-2/u-3 一起上移到 scrollTop 之上
      now += 250;
      u2Hidden = false;
      u2Top = 260;
      u3Top = 360;
      scroller.scrollTop = 100;
      await act(async () => {
        for (const cb of roCbs) cb([], {} as ResizeObserver);
        vi.advanceTimersByTime(32);
      });
      expect(pinText()).toBe('第一问');

      now += 250;
      u2Top = 60;
      u3Top = 120;
      scroller.scrollTop = 165;
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(32);
      });
      expect(pinText()).toBe('第三问');

      // 4) 缓存 DOM 节点被替换为新节点（detached）：下一次滚动自动 rebuild 自愈
      u3Node.remove();
      const u3Replacement = makeNode('u-3', () => rectOf(300 - scroller.scrollTop, 40));
      expect(u3Replacement.isConnected).toBe(true);
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(32);
      });
      expect(pinText()).toBe('隐藏问');
    } finally {
      perfSpy.mockRestore();
      globalThis.ResizeObserver = OrigRO;
    }
  });

  it('推顶位移在 (-0.5, 0) 亚像素区间不输出 translateY(-0px)，且长气泡继续上滚时钳位停止多余重渲染', async () => {
    const viewportH = 500;
    Object.defineProperty(scroller, 'clientHeight', { value: viewportH, configurable: true });
    Object.defineProperty(scroller, 'offsetHeight', { value: viewportH, configurable: true });
    scroller.getBoundingClientRect = () => rectOf(0, viewportH);

    const makeBubble = (id: string, top: number, height: number): void => {
      const msgEl = document.createElement('div');
      msgEl.setAttribute('data-msg-id', id);
      const b = document.createElement('div');
      b.setAttribute('data-user-bubble', '');
      msgEl.appendChild(b);
      content.appendChild(msgEl);
      msgEl.getBoundingClientRect = () => rectOf(top - scroller.scrollTop, height + 22);
      b.getBoundingClientRect = () => rectOf(top - scroller.scrollTop, height);
    };
    makeBubble('u-1', 20, 40);
    // 下一条是 260px 高的长气泡：offsetTop = 245.7（default pinH=32 → 8+32+6=46）
    makeBubble('u-2', 245.7, 260);

    scroller.scrollTop = 100;
    await renderPin([userMsg('u-1', '第一问'), userMsg('u-2', '超长第二问')]);
    expect(pinText()).toBe('第一问');

    // nextTop = 245.7 - 200 = 45.7 → 45.7 - 46 = -0.3 → Math.round(-0.3) = -0：必须保持无 transform 且保留入场类
    scroller.scrollTop = 200;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(32);
    });
    const btnSubpx = host.querySelector<HTMLButtonElement>('button')!;
    expect(btnSubpx.parentElement!.style.transform).toBe('');
    expect(btnSubpx.className).toContain('question-pin');

    // 进入推顶区：scrollTop = 236 → nextTop = 9.7 → round(9.7 - 46) = -36px
    scroller.scrollTop = 236;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(32);
    });
    expect(host.querySelector('button')!.parentElement!.style.transform).toBe('translateY(-36px)');
    expect(host.querySelector('button')!.className).not.toContain('question-pin');

    // 长气泡顶部已远超顶缘（scrollTop = 400，仍未滚出底缘 505.7）：钳位在 -(8+32+12) = -52px
    scroller.scrollTop = 400;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(32);
    });
    const clampedWrap = host.querySelector('button')!.parentElement!;
    expect(pinText()).toBe('第一问');
    expect(clampedWrap.style.transform).toBe('translateY(-52px)');

    // 继续滚动至 450（仍在同一钳位区）：不得产生额外 style 属性变更
    let styleMutations = 0;
    const mo = new MutationObserver((records) => {
      styleMutations += records.length;
    });
    mo.observe(clampedWrap, { attributes: true, attributeFilter: ['style'] });
    try {
      scroller.scrollTop = 450;
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(32);
      });
      expect(clampedWrap.style.transform).toBe('translateY(-52px)');
      expect(styleMutations).toBe(0);
    } finally {
      mo.disconnect();
    }
  });

  it('无 ResizeObserver 通知时，常态滚动仍通过边界实时复核立即纠正漂移且零 querySelector', async () => {
    const viewportH = 500;
    Object.defineProperty(scroller, 'clientHeight', { value: viewportH, configurable: true });
    Object.defineProperty(scroller, 'offsetHeight', { value: viewportH, configurable: true });
    scroller.getBoundingClientRect = () => rectOf(0, viewportH);

    let u2Top = 320;
    const makeBubble = (id: string, getTop: () => number): void => {
      const msgEl = document.createElement('div');
      msgEl.setAttribute('data-msg-id', id);
      const b = document.createElement('div');
      b.setAttribute('data-user-bubble', '');
      msgEl.appendChild(b);
      content.appendChild(msgEl);
      msgEl.getBoundingClientRect = () => rectOf(getTop() - scroller.scrollTop, 68);
      b.getBoundingClientRect = () => rectOf(getTop() - scroller.scrollTop, 46);
    };
    makeBubble('u-1', () => 24);
    makeBubble('u-2', () => u2Top);

    scroller.scrollTop = 100;
    await renderPin([userMsg('u-1', '第一问'), userMsg('u-2', '第二问')]);
    expect(pinText()).toBe('第一问');

    const querySpy = vi.spyOn(scroller, 'querySelector');
    try {
      // 上方内容收起（未触发 ResizeObserver，如 min-h-full 吸收或折叠过渡帧）：u-2 实际移至 120..166
      u2Top = 120;
      scroller.scrollTop = 166;
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(32);
      });
      expect(pinText()).toBe('第二问');
      expect(querySpy).not.toHaveBeenCalled();

      // 上方内容再次展开，u-2 回到视口内（320..366）：滚一帧立刻切回第一问
      u2Top = 320;
      scroller.scrollTop = 166;
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(32);
      });
      expect(pinText()).toBe('第一问');
      expect(querySpy).not.toHaveBeenCalled();
    } finally {
      querySpy.mockRestore();
    }
  });

  it('切换 sessionId 时立即隐藏旧会话胶囊（不依赖 passive effect 才清空），且在用户消息变更期间不打断活跃 ResizeObserver 突发期', async () => {
    const OrigRO = globalThis.ResizeObserver;
    const roCbs = new Set<ResizeObserverCallback>();
    class SpyResizeObserver {
      constructor(private cb: ResizeObserverCallback) {
        roCbs.add(cb);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {
        roCbs.delete(this.cb);
      }
    }
    globalThis.ResizeObserver = SpyResizeObserver as unknown as typeof ResizeObserver;

    let now = 5000;
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const viewportH = 500;
      Object.defineProperty(scroller, 'clientHeight', { value: viewportH, configurable: true });
      Object.defineProperty(scroller, 'offsetHeight', { value: viewportH, configurable: true });
      scroller.getBoundingClientRect = () => rectOf(0, viewportH);

      const u1 = document.createElement('div');
      u1.setAttribute('data-msg-id', 'u-s1');
      const b1 = document.createElement('div');
      b1.setAttribute('data-user-bubble', '');
      u1.appendChild(b1);
      content.appendChild(u1);
      u1.getBoundingClientRect = () => rectOf(20 - scroller.scrollTop, 68);
      const b1RectSpy = vi.fn(() => rectOf(20 - scroller.scrollTop, 46));
      b1.getBoundingClientRect = b1RectSpy;

      scroller.scrollTop = 100;
      await renderPin([userMsg('u-s1', '会话一提问')]);
      expect(pinText()).toBe('会话一提问');

      // 连续两次 RO 进入 200ms 突发保护期（resizeBurstUntil = 5264）
      await act(async () => {
        for (const cb of roCbs) cb([], {} as ResizeObserver);
        vi.advanceTimersByTime(20);
      });
      now = 5064;
      await act(async () => {
        for (const cb of roCbs) cb([], {} as ResizeObserver);
      });

      // 突发期内新增一条用户消息（u-s1-2 尚在视口下方）→ 不得清掉突发期窗口，后续 scroll 仍零边界复核
      await act(async () => {
        useChatStore.setState({
          ui: {
            's-1': { messages: [userMsg('u-s1', '会话一提问'), userMsg('u-s1-2', '新追问')] },
            's-2': { messages: [userMsg('u-s2', '会话二提问')] },
          },
        } as never);
      });
      b1RectSpy.mockClear();
      now = 5080;
      scroller.scrollTop = 120;
      await act(async () => {
        scroller.dispatchEvent(new Event('scroll'));
        vi.advanceTimersByTime(20);
      });
      expect(b1RectSpy).not.toHaveBeenCalled();

      // 切换到 s-2（s-2 尚无已滚出提问）：必须在 passive useEffect 执行前（同步提交瞬间）即隐藏 s-1 胶囊
      await act(async () => {
        flushSync(() => {
          root.render(<QuestionPin sessionId="s-2" scrollRef={{ current: scroller }} />);
        });
        expect(pinText()).toBeNull();
      });
      expect(pinText()).toBeNull();
    } finally {
      perfSpy.mockRestore();
      globalThis.ResizeObserver = OrigRO;
    }
  });
});
