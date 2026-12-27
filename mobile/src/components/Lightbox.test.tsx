/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Lightbox } from './Lightbox';
import { resetBackInterceptForTest } from '../hooks/useBackIntercept';
import { useI18nStore } from '../i18n';

const A = 'blob:http://localhost/a.png';
const B = 'blob:http://localhost/b.png';
const C = 'blob:http://localhost/c.png';

/** 触摸事件注入（沿用既有风格：Event + Object.assign(touches)）。 */
function fireTouch(
  el: HTMLElement,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  points: Array<[number, number]>,
): void {
  const ev = new Event(type, { bubbles: true });
  Object.assign(ev, { touches: points.map(([clientX, clientY]) => ({ clientX, clientY })) });
  el.dispatchEvent(ev);
}

/** 用例内挂载的 root，afterEach 统一卸载（某条用例断言失败也能清干净，防污染后续用例）。 */
const mounted: Array<{ root: Root; host: HTMLElement }> = [];

function mount(srcs: Array<string | null>, props: { onClose: () => void; onIndexChange?: (n: number) => void }) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  const render = async (nextIndex: number | null, nextSrcs: Array<string | null> = srcs): Promise<void> => {
    await act(async () => {
      root.render(
        <Lightbox
          srcs={nextSrcs}
          index={nextIndex}
          onIndexChange={props.onIndexChange ?? (() => {})}
          onClose={props.onClose}
        />,
      );
    });
  };
  return { render };
}

const dialogEl = (): HTMLElement => document.querySelector('[role="dialog"]') as HTMLElement;
const imgEl = (): HTMLImageElement => document.querySelector('img') as HTMLImageElement;

describe('Lightbox 移动端图片灯箱与系统返回键拦截', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetBackInterceptForTest();
    // 箭头 aria-label 走 i18n，测试固定 zh 便于按标签定位
    useI18nStore.getState().setLocale('zh');
    // 上一个用例的真实 pushState 会把 { modal: 'lightbox' } 留在 history.state 上，
    // 不清掉时下一个用例会被返场接管逻辑当成「已有虚拟帧」，多回退一次（实测）。
    history.replaceState(null, '');
  });

  afterEach(async () => {
    await act(async () => {
      for (const m of mounted.splice(0)) {
        m.root.unmount();
        m.host.remove();
      }
    });
    // 灯箱走 portal 挂在 body 上，卸载 root 后兜底清掉可能残留的节点
    for (const el of Array.from(document.body.querySelectorAll('[role="dialog"]'))) el.remove();
    resetBackInterceptForTest();
    vi.restoreAllMocks();
  });

  it('打开图片时 pushState 压栈，触发 popstate 事件时调用 onClose 且不重复 back', async () => {
    const pushSpy = vi.spyOn(history, 'pushState');
    const backSpy = vi.spyOn(history, 'back');
    const onClose = vi.fn();

    const { render } = mount([A], { onClose });

    // 1. 渲染空状态
    await render(null);
    expect(pushSpy).not.toHaveBeenCalled();

    // 2. 打开图片 -> 触发 pushState
    await render(0);
    // useBackIntercept 现在把当前 URL 作为第三参数传给 pushState（同址，无可见跳变），
    // 这里只钉虚拟历史的状态标识，不钉参数个数。
    expect(pushSpy.mock.calls[0]?.[0]).toEqual({ modal: 'lightbox' });
    expect(document.querySelector('img')).toBeTruthy();

    // 3. 用户按系统返回键（触发 popstate）
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 4. 父组件关闭后传入 index=null，因为是 popstate 触发的，不再调 history.back()
    await render(null);
    expect(backSpy).not.toHaveBeenCalled();

    pushSpy.mockRestore();
    backSpy.mockRestore();
  });

  it('点击遮罩主动关闭时，自动执行 history.back 弹出虚拟历史', async () => {
    const pushSpy = vi.spyOn(history, 'pushState');
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => {});
    const onClose = vi.fn();

    const { render } = mount([A], { onClose });

    await render(0);
    expect(pushSpy).toHaveBeenCalled();

    // 点击背景触发 onClose
    expect(dialogEl()).toBeTruthy();
    await act(async () => {
      dialogEl().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 模拟父组件重渲染传入 index=null
    await render(null);
    expect(backSpy).toHaveBeenCalledTimes(1);

    pushSpy.mockRestore();
    backSpy.mockRestore();
  });

  it('手指下拉超过距离阈值（>80px）时触发 onClose 关闭预览', async () => {
    const onClose = vi.fn();
    const { render } = mount([A], { onClose });
    await render(0);

    // 模拟 touchstart -> touchmove (下拉 120px) -> touchend
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[100, 100]]);
      fireTouch(dialogEl(), 'touchmove', [[100, 120]]);
      fireTouch(dialogEl(), 'touchmove', [[105, 230]]);
      fireTouch(dialogEl(), 'touchend', []);
    });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('手指下拉距离较小（<=80px 且速度慢）时，不触发 onClose 并弹性回弹', async () => {
    const onClose = vi.fn();
    const { render } = mount([A], { onClose });
    await render(0);

    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[100, 100]]);
      fireTouch(dialogEl(), 'touchmove', [[100, 110]]);
      fireTouch(dialogEl(), 'touchmove', [[100, 130]]);
      fireTouch(dialogEl(), 'touchend', []);
    });

    expect(onClose).not.toHaveBeenCalled();
  });

  it('水平滑动不触发下拉关闭（单图即到边界，只回弹不切图）', async () => {
    const onClose = vi.fn();
    const onIndexChange = vi.fn();
    const { render } = mount([A], { onClose, onIndexChange });
    await render(0);

    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[100, 100]]);
      // 横滑 150px，纵向位移 5px
      fireTouch(dialogEl(), 'touchmove', [[180, 102]]);
      fireTouch(dialogEl(), 'touchmove', [[250, 105]]);
      fireTouch(dialogEl(), 'touchend', []);
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(onIndexChange).not.toHaveBeenCalled();
    // 单图到边界：跟手位移被 0.35 阻尼压住并回弹归位
    expect(imgEl().style.transform).toBe('translate3d(0, 0, 0) scale(1)');
  });

  it('快速向下滑动（dy > 30px 且速度快）时触发 onClose 关闭预览', async () => {
    const onClose = vi.fn();
    const { render } = mount([A], { onClose });
    await render(0);

    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[100, 100]]);
      fireTouch(dialogEl(), 'touchmove', [[100, 120]]);
      fireTouch(dialogEl(), 'touchmove', [[102, 150]]);
      fireTouch(dialogEl(), 'touchend', []);
    });

    // dy = 50px (> 30px), 且短时间内触发 vy 快速滑动
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('双击图片可放大至 2.5x，再次双击还原至 1x', async () => {
    const onClose = vi.fn();
    const { render } = mount([A], { onClose });
    await render(0);

    expect(dialogEl()).toBeTruthy();
    expect(imgEl()).toBeTruthy();

    // 模拟第一次双击（两次 tap 时间差 < 280ms）
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[200, 300]]);
      fireTouch(dialogEl(), 'touchend', []);
      fireTouch(dialogEl(), 'touchstart', [[202, 302]]);
      fireTouch(dialogEl(), 'touchend', []);
    });

    // 此时图片放大至 scale(2.500)
    expect(imgEl().style.transform).toContain('scale(2.500)');
    expect(onClose).not.toHaveBeenCalled();

    // 再次双击 -> 还原至 scale(1.000)
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[200, 300]]);
      fireTouch(dialogEl(), 'touchend', []);
      fireTouch(dialogEl(), 'touchstart', [[202, 302]]);
      fireTouch(dialogEl(), 'touchend', []);
    });

    expect(imgEl().style.transform).toContain('scale(1.000)');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('放大状态下单指滑动执行平移（Pan）且不触发下拉关闭', async () => {
    const onClose = vi.fn();
    const { render } = mount([A], { onClose });
    await render(0);

    // 先双击放大
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[200, 300]]);
      fireTouch(dialogEl(), 'touchend', []);
      fireTouch(dialogEl(), 'touchstart', [[201, 301]]);
      fireTouch(dialogEl(), 'touchend', []);
    });
    expect(imgEl().style.transform).toContain('scale(2.500)');

    // 单指向下滑动 100px（原本在 1x 态会触发下拉关闭，在放大态执行平移）
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[100, 100]]);
      fireTouch(dialogEl(), 'touchmove', [[100, 200]]);
      fireTouch(dialogEl(), 'touchend', []);
    });

    // 放大态单指滑动只做平移，不触发 onClose
    expect(onClose).not.toHaveBeenCalled();
  });

  it('双指 Pinch 手势可实时缩放图片', async () => {
    const onClose = vi.fn();
    const { render } = mount([A], { onClose });
    await render(0);

    // 双指 touchstart (间距 100px) -> touchmove (间距扩大到 200px, 放大 2x)
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [
        [100, 200],
        [200, 200],
      ]);
      fireTouch(dialogEl(), 'touchmove', [
        [50, 200],
        [250, 200],
      ]);
    });

    expect(imgEl().style.transform).toContain('scale(2.000)');

    await act(async () => {
      fireTouch(dialogEl(), 'touchend', []);
    });

    expect(onClose).not.toHaveBeenCalled();
  });

  it('拖动锁定中落入双指 pinch：抬起后不得误切图或误关（拖动锁必须被丢弃）', async () => {
    const onClose = vi.fn();
    const onIndexChange = vi.fn();
    const { render } = mount([A, B, C], { onClose, onIndexChange });
    await render(0);

    await act(async () => {
      // 单指左滑锁定 'next'（尚未松手）
      fireTouch(dialogEl(), 'touchstart', [[200, 300]]);
      fireTouch(dialogEl(), 'touchmove', [[120, 300]]);
      // 第二指落下切到 pinch，再抬指（第一次 touchend 走 pinch 收尾）
      fireTouch(dialogEl(), 'touchstart', [
        [50, 300],
        [250, 300],
      ]);
      fireTouch(dialogEl(), 'touchmove', [
        [20, 300],
        [280, 300],
      ]);
      fireTouch(dialogEl(), 'touchend', []);
      // 第二次 touchend：旧实现会拿 pinch 之前的 samples 误判成换图/下拉关闭
      fireTouch(dialogEl(), 'touchend', []);
    });

    expect(onIndexChange).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('pinch 结束仍留一指时无缝续接平移（不用全部抬起重按）', async () => {
    const onClose = vi.fn();
    const onIndexChange = vi.fn();
    const { render } = mount([A, B, C], { onClose, onIndexChange });
    await render(0);

    await act(async () => {
      // 双指张开放大到 2x
      fireTouch(dialogEl(), 'touchstart', [
        [100, 200],
        [200, 200],
      ]);
      fireTouch(dialogEl(), 'touchmove', [
        [50, 200],
        [250, 200],
      ]);
      // 抬起一指（屏幕上还剩一指）→ 应重新 arm 平移
      fireTouch(dialogEl(), 'touchend', [[100, 200]]);
    });

    const before = imgEl().style.transform;
    expect(before).toContain('scale(2.000)');

    await act(async () => {
      fireTouch(dialogEl(), 'touchmove', [[150, 200]]);
    });

    const after = imgEl().style.transform;
    expect(after).toContain('scale(2.000)');
    expect(after).not.toBe(before);
    expect(onIndexChange).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('换图后重新打开：首帧回到 pop-in，不沿用上次的滑入动画', async () => {
    const onClose = vi.fn();
    const onIndexChange = vi.fn();
    const { render } = mount([A, B], { onClose, onIndexChange });
    await render(0);

    // 左滑换到下一张（换图重挂载 → img-swap-in-left）
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[200, 300]]);
      fireTouch(dialogEl(), 'touchmove', [[120, 300]]);
      fireTouch(dialogEl(), 'touchend', []);
    });
    await render(1);
    expect(imgEl().className).toContain('img-swap-in-left');

    // 关闭再打开：换图标记复位，首帧走 pop-in
    await render(null);
    await render(1);
    expect(imgEl().className).toContain('pop-in');
    expect(imgEl().className).not.toContain('img-swap-in');
  });

  it('打开期数组变短导致索引失效时回写 onClose，避免下次「自己弹开」', async () => {
    const onClose = vi.fn();
    const { render } = mount([A, B, C], { onClose });
    await render(2);
    expect(onClose).not.toHaveBeenCalled();

    // 父级在打开期把同组图片清到 1 张：index=2 失效 → 立即回写关闭
    await render(2, [A]);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 父级写回 index=null 后不再重复通知
    await render(null, [A]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('1x 态左滑超过阈值切换到下一张，父级写回 index 后显示新图与计数', async () => {
    const onClose = vi.fn();
    const onIndexChange = vi.fn();
    const { render } = mount([A, B, C], { onClose, onIndexChange });
    await render(0);

    expect(dialogEl().textContent).toContain('1 / 3');

    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[200, 300]]);
      fireTouch(dialogEl(), 'touchmove', [[120, 300]]);
    });
    // 跟手位移（未到边界不阻尼，仅轻微缩放淡出）
    expect(imgEl().style.transform).toContain('translate3d(-80.0px');
    expect(imgEl().style.transform).toContain('scale(0.9');
    expect(onIndexChange).not.toHaveBeenCalled();

    await act(async () => {
      fireTouch(dialogEl(), 'touchend', []);
    });

    expect(onIndexChange).toHaveBeenCalledTimes(1);
    expect(onIndexChange).toHaveBeenCalledWith(1);
    // 换图手势结束后的合成 click 不得当成轻点关闭
    expect(onClose).not.toHaveBeenCalled();

    // 父级受控写回 index=1：显示第二张图，计数跟进
    await render(1);
    expect(imgEl().getAttribute('src')).toBe(B);
    expect(dialogEl().textContent).toContain('2 / 3');
  });

  it('1x 态右滑超过阈值切换到上一张', async () => {
    const onClose = vi.fn();
    const onIndexChange = vi.fn();
    const { render } = mount([A, B, C], { onClose, onIndexChange });
    await render(1);

    expect(dialogEl().textContent).toContain('2 / 3');

    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[100, 300]]);
      fireTouch(dialogEl(), 'touchmove', [[200, 300]]);
      fireTouch(dialogEl(), 'touchend', []);
    });

    expect(onIndexChange).toHaveBeenCalledTimes(1);
    expect(onIndexChange).toHaveBeenCalledWith(0);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('边界处（第一张右滑 / 最后一张左滑）不切换，图片阻尼跟手后回弹', async () => {
    const onClose = vi.fn();
    const onIndexChange = vi.fn();
    const { render } = mount([A, B, C], { onClose, onIndexChange });

    // 第一张右滑（无上一张）
    await render(0);
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[100, 300]]);
      fireTouch(dialogEl(), 'touchmove', [[220, 300]]);
    });
    // 0.35 阻尼：120px 跟手位移只走 42px
    expect(imgEl().style.transform).toContain('translate3d(42.0px');
    await act(async () => {
      fireTouch(dialogEl(), 'touchend', []);
    });
    expect(onIndexChange).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(imgEl().style.transform).toBe('translate3d(0, 0, 0) scale(1)');

    // 回弹也算手势结束：紧随其后的合成 click 不得被当成轻点关闭
    await act(async () => {
      dialogEl().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    // 最后一张左滑（无下一张）
    await render(2);
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[220, 300]]);
      fireTouch(dialogEl(), 'touchmove', [[100, 300]]);
    });
    expect(imgEl().style.transform).toContain('translate3d(-42.0px');
    await act(async () => {
      fireTouch(dialogEl(), 'touchend', []);
    });
    expect(onIndexChange).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(imgEl().style.transform).toBe('translate3d(0, 0, 0) scale(1)');
  });

  it('放大态横向滑动仍是平移，不触发换图', async () => {
    const onClose = vi.fn();
    const onIndexChange = vi.fn();
    const { render } = mount([A, B, C], { onClose, onIndexChange });
    await render(1);

    // 双击放大到 2.5x
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[200, 300]]);
      fireTouch(dialogEl(), 'touchend', []);
      fireTouch(dialogEl(), 'touchstart', [[202, 302]]);
      fireTouch(dialogEl(), 'touchend', []);
    });
    expect(imgEl().style.transform).toContain('scale(2.500)');
    // 双击锚点决定初始平移量，取快照差分断言「只平移了 150px」
    const xy = (transform: string): [number, number] => {
      const m = /translate3d\(([-\d.]+)px, ([-\d.]+)px/.exec(transform);
      if (!m) throw new Error('unexpected transform: ' + transform);
      return [Number(m[1]), Number(m[2])];
    };
    const before = xy(imgEl().style.transform);

    // 横向拖动 150px：放大态只平移，绝不换图
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[100, 300]]);
      fireTouch(dialogEl(), 'touchmove', [[250, 300]]);
      fireTouch(dialogEl(), 'touchend', []);
    });

    const after = xy(imgEl().style.transform);
    expect(imgEl().style.transform).toContain('scale(2.500)');
    expect(after[0] - before[0]).toBeCloseTo(150, 1);
    expect(after[1] - before[1]).toBeCloseTo(0, 1);
    expect(onIndexChange).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('左右箭头：中间图两侧可点，首尾边界禁用且不误关灯箱', async () => {
    const onClose = vi.fn();
    const onIndexChange = vi.fn();
    const { render } = mount([A, B, C], { onClose, onIndexChange });

    const prev = (): HTMLButtonElement => document.querySelector('[aria-label="上一张"]') as HTMLButtonElement;
    const next = (): HTMLButtonElement => document.querySelector('[aria-label="下一张"]') as HTMLButtonElement;

    // 第一张：左箭头禁用，右箭头可切下一张
    await render(0);
    expect(prev().getAttribute('aria-disabled')).toBe('true');
    expect(next().getAttribute('aria-disabled')).toBe('false');
    await act(async () => {
      prev().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onIndexChange).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      next().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onIndexChange).toHaveBeenCalledTimes(1);
    expect(onIndexChange).toHaveBeenCalledWith(1);
    // 换图按钮自带 stopPropagation，不得冒泡成轻点关闭
    expect(onClose).not.toHaveBeenCalled();

    // 最后一张：右箭头禁用，左箭头可切上一张
    await render(2);
    expect(prev().getAttribute('aria-disabled')).toBe('false');
    expect(next().getAttribute('aria-disabled')).toBe('true');
    await act(async () => {
      next().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onIndexChange).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      prev().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onIndexChange).toHaveBeenCalledTimes(2);
    expect(onIndexChange).toHaveBeenLastCalledWith(1);
  });

  it('单图不显示换图控件（无箭头、无计数）', async () => {
    const onClose = vi.fn();
    const { render } = mount([A], { onClose });
    await render(0);

    expect(document.querySelector('[aria-label="上一张"]')).toBeNull();
    expect(document.querySelector('[aria-label="下一张"]')).toBeNull();
    expect(dialogEl().textContent).toBe('✕');
  });

  it('高分辨率大图按 naturalWidth/clientWidth 自适应放宽最大缩放倍率至 12x（突破旧 4x 上限）', async () => {
    const onClose = vi.fn();
    const { render } = mount([A], { onClose });
    await render(0);

    const img = imgEl();
    Object.defineProperty(img, 'naturalWidth', { value: 2400, configurable: true });
    Object.defineProperty(img, 'clientWidth', { value: 375, configurable: true });

    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[150, 200], [200, 200]]);
      // 间距从 50px 拉到 400px -> 8x
      fireTouch(dialogEl(), 'touchmove', [[0, 200], [400, 200]]);
      fireTouch(dialogEl(), 'touchend', []);
    });

    expect(img.style.transform).toContain('scale(8.000)');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('真机 touch 双击期间紧随第一击的合成 click 不得提前关闭灯箱，第二击正常放大 2.5x', async () => {
    const onClose = vi.fn();
    const { render } = mount([A], { onClose });
    await render(0);

    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[200, 300]]);
      fireTouch(dialogEl(), 'touchend', []);
      // touch-action: none 下浏览器在第一击 touchend 后立即派发合成 click
      dialogEl().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[202, 302]]);
      fireTouch(dialogEl(), 'touchend', []);
    });
    expect(imgEl().style.transform).toContain('scale(2.500)');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('放大态轻点绝不关闭灯箱（包含合成 click 与鼠标 click）', async () => {
    const onClose = vi.fn();
    const { render } = mount([A], { onClose });
    await render(0);

    // 双击进入 2.5x
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[200, 300]]);
      fireTouch(dialogEl(), 'touchend', []);
      fireTouch(dialogEl(), 'touchstart', [[201, 301]]);
      fireTouch(dialogEl(), 'touchend', []);
    });
    expect(imgEl().style.transform).toContain('scale(2.500)');

    // 放大态单击（触屏轻点 + 合成 click）
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[200, 300]]);
      fireTouch(dialogEl(), 'touchend', []);
      dialogEl().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('forceOpen 加载占位态不触发失效索引自动关闭，且 headerLeft / headerActions 正常渲染', async () => {
    const onClose = vi.fn();
    const onAction = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    mounted.push({ root, host });

    await act(async () => {
      root.render(
        <Lightbox
          srcs={[]}
          index={null}
          forceOpen
          emptyContent={<span>读取中…</span>}
          headerLeft={<span>light-compare.png</span>}
          headerActions={<button type="button" aria-label="添加到对话" onClick={onAction}>+</button>}
          onIndexChange={() => {}}
          onClose={onClose}
        />,
      );
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(dialogEl().textContent).toContain('light-compare.png');
    expect(dialogEl().textContent).toContain('读取中…');

    const actionBtn = dialogEl().querySelector('button[aria-label="添加到对话"]') as HTMLButtonElement;
    await act(async () => {
      actionBtn.click();
    });
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('P0回归：双指缩回 1x 后 2→1 错峰抬指，绝不误判为轻点关闭灯箱', async () => {
    const onClose = vi.fn();
    const { render } = mount([A], { onClose });
    await render(0);

    await act(async () => {
      // 双指张开后捏回 ~1x
      fireTouch(dialogEl(), 'touchstart', [[100, 200], [200, 200]]);
      fireTouch(dialogEl(), 'touchmove', [[100, 200], [195, 200]]);
      // 第 1 指先抬起（屏幕上还剩 1 指）
      fireTouch(dialogEl(), 'touchend', [[100, 200]]);
      // 第 2 指随后自然抬起（未拖动）
      fireTouch(dialogEl(), 'touchend', []);
      dialogEl().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });

    expect(onClose).not.toHaveBeenCalled();
  });

  it('P0回归：带顶栏灯箱双指放大后 2→1 错峰抬指，顶栏保持自动隐藏不被翻回', async () => {
    const onClose = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    mounted.push({ root, host });

    await act(async () => {
      root.render(
        <Lightbox
          srcs={[A]}
          index={0}
          headerLeft={<span>compare.png</span>}
          onIndexChange={() => {}}
          onClose={onClose}
        />,
      );
    });

    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[100, 200], [200, 200]]);
      fireTouch(dialogEl(), 'touchmove', [[50, 200], [250, 200]]);
      // 2→1 错峰松手
      fireTouch(dialogEl(), 'touchend', [[50, 200]]);
      fireTouch(dialogEl(), 'touchend', []);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });

    const header = dialogEl().querySelector('[data-lightbox-chrome="header"]') as HTMLElement;
    expect(header.className).toContain('opacity-0');
    expect(onClose).not.toHaveBeenCalled();

    // 放大态真实单指轻点可重新呼出顶栏，且不关闭灯箱
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[180, 260]]);
      fireTouch(dialogEl(), 'touchend', []);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(header.className).toContain('opacity-100');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('P1回归：touchcancel 打断 1x 轻触或下拉手势时只回弹，绝不误关或误换图', async () => {
    const onClose = vi.fn();
    const onIndexChange = vi.fn();
    const { render } = mount([A, B], { onClose, onIndexChange });
    await render(0);

    // 1x 轻触途中被系统取消
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[180, 260]]);
      fireTouch(dialogEl(), 'touchcancel', []);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(onClose).not.toHaveBeenCalled();

    // 下拉超过 120px 途中被系统取消
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[100, 100]]);
      fireTouch(dialogEl(), 'touchmove', [[100, 240]]);
      fireTouch(dialogEl(), 'touchcancel', []);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(onIndexChange).not.toHaveBeenCalled();
    expect(imgEl().style.transform).toContain('scale(1.000)');
  });

  it('P1回归：1→2 拖拽中途落入双指缩放，自动还原背景与图片透明度', async () => {
    const onClose = vi.fn();
    const { render } = mount([A], { onClose });
    await render(0);

    await act(async () => {
      // 先下拉一段使背景变透明
      fireTouch(dialogEl(), 'touchstart', [[100, 100]]);
      fireTouch(dialogEl(), 'touchmove', [[100, 180]]);
      expect(dialogEl().style.backgroundColor).not.toBe('');
      // 未松手落第二指进入 pinch
      fireTouch(dialogEl(), 'touchstart', [[100, 180], [200, 180]]);
      fireTouch(dialogEl(), 'touchmove', [[50, 180], [250, 180]]);
    });

    expect(dialogEl().style.backgroundColor).toBe('');
    expect(imgEl().style.opacity).toBe('');
    expect(imgEl().style.transform).toContain('scale(2.000)');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('P1回归：2→1 续接平移时立刻清除 transition，避免前 220ms 拖拽黏滞', async () => {
    const onClose = vi.fn();
    const { render } = mount([A], { onClose });
    await render(0);

    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[100, 200], [200, 200]]);
      // 超拉至 7x 触发回弹 transition，然后先抬一指
      fireTouch(dialogEl(), 'touchmove', [[0, 200], [700, 200]]);
      fireTouch(dialogEl(), 'touchend', [[100, 200]]);
      fireTouch(dialogEl(), 'touchmove', [[140, 200]]);
    });

    expect(imgEl().style.transition).toBe('none');
  });

  it('P1回归：放大态关闭离场首帧保留缩放 transform，不瞬间弹回 1x 闪跳', async () => {
    const onClose = vi.fn();
    const { render } = mount([A], { onClose });
    await render(0);

    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[200, 300]]);
      fireTouch(dialogEl(), 'touchend', []);
      fireTouch(dialogEl(), 'touchstart', [[201, 301]]);
      fireTouch(dialogEl(), 'touchend', []);
    });
    expect(imgEl().style.transform).toContain('scale(2.500)');

    // 触发关闭进入 180ms 离场动画期
    await render(null);
    expect(imgEl().style.transform).toContain('scale(2.500)');
  });

  it('P2回归：1x 轻触图片后 260ms 内点击顶栏按钮会取消前次单击定时，不误关灯箱', async () => {
    const onClose = vi.fn();
    const onAction = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    mounted.push({ root, host });

    await act(async () => {
      root.render(
        <Lightbox
          srcs={[A]}
          index={0}
          headerLeft={<span>a.png</span>}
          headerActions={<button type="button" aria-label="添加到对话" onClick={onAction}>+</button>}
          onIndexChange={() => {}}
          onClose={onClose}
        />,
      );
    });

    const actionBtn = dialogEl().querySelector('button[aria-label="添加到对话"]') as HTMLButtonElement;
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[180, 260]]);
      fireTouch(dialogEl(), 'touchend', []);
      // 马上触摸并点击顶栏动作按钮
      fireTouch(actionBtn, 'touchstart', [[300, 20]]);
      actionBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });

    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('第2轮P1回归：双击按住后落下第二指切入 pinch，松手正常收尾回弹并隐藏倍率胶囊', async () => {
    const onClose = vi.fn();
    const { render } = mount([A], { onClose });
    await render(0);

    await act(async () => {
      // 第一击抬起，第二击按下不松手（双击把倍率升至 2.5x）
      fireTouch(dialogEl(), 'touchstart', [[200, 200]]);
      fireTouch(dialogEl(), 'touchend', []);
      fireTouch(dialogEl(), 'touchstart', [[200, 200]]);
      // 按住同时落下第二指切入 pinch 并缩至 0.75x 弹性越界态（2.5 * 20/100 = 0.5 -> 夹至 0.75）
      fireTouch(dialogEl(), 'touchstart', [[150, 200], [250, 200]]);
      fireTouch(dialogEl(), 'touchmove', [[190, 200], [210, 200]]);
    });
    // 松手前确实停留在 0.75x 越界态（防止 1.000x 假绿）
    expect(imgEl().style.transform).toContain('scale(0.750)');

    await act(async () => {
      // 再张开到 3.5x 确认胶囊先可见，随后收尾回 0.75x 再松手回弹
      fireTouch(dialogEl(), 'touchmove', [[130, 200], [270, 200]]);
    });
    expect(dialogEl().querySelector('[data-testid="lightbox-zoom-badge"]')).not.toBeNull();
    await act(async () => {
      fireTouch(dialogEl(), 'touchmove', [[190, 200], [210, 200]]);
      fireTouch(dialogEl(), 'touchend', [[190, 200]]);
      fireTouch(dialogEl(), 'touchend', []);
    });

    // 必须正常执行 pinch 收尾回弹至 1.000x，而不是被双击锁吞掉卡在 0.75x
    expect(imgEl().style.transform).toContain('scale(1.000)');
    expect(dialogEl().querySelector('[data-testid="lightbox-zoom-badge"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('第2轮P2回归：1→2 拖拽中途切入 pinch 复位 transform；双击放大不残留顶栏 transition: none；多图离场保留计数', async () => {
    const onClose = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    mounted.push({ root, host });

    await act(async () => {
      root.render(
        <Lightbox
          srcs={[A, B]}
          index={0}
          headerLeft={<span>a.png</span>}
          onIndexChange={() => {}}
          onClose={onClose}
        />,
      );
    });

    // 1→2 拖拽中途切入 pinch：未移动前 transform 已被重置
    await act(async () => {
      fireTouch(dialogEl(), 'touchstart', [[100, 100]]);
      fireTouch(dialogEl(), 'touchmove', [[100, 180]]);
      expect(imgEl().style.transform).not.toBe('');
      fireTouch(dialogEl(), 'touchstart', [[100, 180], [200, 180]]);
    });
    expect(imgEl().style.transform).toBe('');

    // 收尾回 1x 后双击放大：顶栏不得残留 transition: none（保住 CSS duration-200 渐变）
    await act(async () => {
      fireTouch(dialogEl(), 'touchend', []);
      fireTouch(dialogEl(), 'touchstart', [[200, 300]]);
      fireTouch(dialogEl(), 'touchend', []);
      fireTouch(dialogEl(), 'touchstart', [[200, 300]]);
      fireTouch(dialogEl(), 'touchend', []);
    });
    const header = dialogEl().querySelector('[data-lightbox-chrome="header"]') as HTMLElement;
    expect(header.style.transition).toBe('');
    expect(header.className).toContain('opacity-0');

    // 父级清空 srcs 关闭：离场 180ms 内仍保留 1 / 2 计数胶囊不硬闪消失
    await act(async () => {
      root.render(
        <Lightbox
          srcs={[]}
          index={null}
          headerLeft={<span>a.png</span>}
          onIndexChange={() => {}}
          onClose={onClose}
        />,
      );
    });
    expect(dialogEl().textContent).toContain('1 / 2');
  });

  it('第3轮P2回归：下拉回弹及 touchcancel 后不残留内联 opacity: 1 锁死顶栏；2→1 错峰抬指不打断 1x 回弹过渡', async () => {
    vi.useFakeTimers();
    try {
      const onClose = vi.fn();
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      mounted.push({ root, host });

      await act(async () => {
        root.render(
          <Lightbox
            srcs={[A]}
            index={0}
            headerLeft={<span>a.png</span>}
            onIndexChange={() => {}}
            onClose={onClose}
          />,
        );
      });

      const header = dialogEl().querySelector('[data-lightbox-chrome="header"]') as HTMLElement;
      await act(async () => {
        fireTouch(dialogEl(), 'touchstart', [[100, 100]]);
        vi.advanceTimersByTime(300);
        // dy = 25px（> DIRECTION_LOCK_PX 且 <= 30px 速度关闭阈值），确保走下拉回弹分支
        fireTouch(dialogEl(), 'touchmove', [[100, 125]]);
        vi.advanceTimersByTime(200);
        fireTouch(dialogEl(), 'touchend', []);
      });
      // 下拉回弹期间内联 opacity 先置 1；230ms 过渡结束后必须清空，否则放大态 CSS opacity-0 被压死
      expect(onClose).not.toHaveBeenCalled();
      expect(header.style.opacity).toBe('1');
      await act(async () => {
        vi.advanceTimersByTime(240);
      });
      expect(header.style.opacity).toBe('');

      // touchcancel 后同样在 230ms 过渡结束后清掉内联 opacity: 1
      await act(async () => {
        fireTouch(dialogEl(), 'touchstart', [[100, 100]]);
        fireTouch(dialogEl(), 'touchmove', [[100, 125]]);
        fireTouch(dialogEl(), 'touchcancel', []);
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(header.style.opacity).toBe('1');
      await act(async () => {
        vi.advanceTimersByTime(240);
      });
      expect(header.style.opacity).toBe('');

      // 2→1 缩回 < 1.05x 错峰抬指：第二指抬起不得打断正在播放的 220ms 回弹过渡
      await act(async () => {
        fireTouch(dialogEl(), 'touchstart', [[100, 200], [200, 200]]);
        fireTouch(dialogEl(), 'touchmove', [[110, 200], [190, 200]]);
        fireTouch(dialogEl(), 'touchend', [[110, 200]]);
        fireTouch(dialogEl(), 'touchend', []);
      });
      expect(imgEl().style.transition).toContain('220ms');
      expect(onClose).not.toHaveBeenCalled();

      // forceOpen 占位态不沿用之前多图的计数与箭头
      await act(async () => {
        root.render(
          <Lightbox
            srcs={[A, B]}
            index={0}
            onIndexChange={() => {}}
            onClose={onClose}
          />,
        );
      });
      expect(dialogEl().textContent).toContain('1 / 2');
      await act(async () => {
        root.render(
          <Lightbox
            srcs={[]}
            index={null}
            forceOpen
            emptyContent={<span>正在读取</span>}
            onIndexChange={() => {}}
            onClose={onClose}
          />,
        );
      });
      expect(dialogEl().querySelector('[aria-label="上一张"]')).toBeNull();
      expect(dialogEl().textContent).not.toContain('1 / 2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('第4轮回归：捏小 touchcancel 恢复顶栏；回弹 230ms 内双击/pinch 清掉内联 opacity；2→1 微抖不翻转顶栏；hasHeader 下拉不叠加 fade²', async () => {
    vi.useFakeTimers();
    try {
      const onClose = vi.fn();
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      mounted.push({ root, host });

      await act(async () => {
        root.render(
          <Lightbox
            srcs={[A]}
            index={0}
            headerLeft={<span>a.png</span>}
            onIndexChange={() => {}}
            onClose={onClose}
          />,
        );
      });
      const header = dialogEl().querySelector('[data-lightbox-chrome="header"]') as HTMLElement;
      const closeBtn = dialogEl().querySelector('button[aria-label="关闭"]') as HTMLElement;

      // P2 #5: hasHeader 态下拉只改 headerRef opacity，不给子级关闭按钮写内联 opacity（防 fade²）
      await act(async () => {
        fireTouch(dialogEl(), 'touchstart', [[100, 100]]);
        fireTouch(dialogEl(), 'touchmove', [[100, 125]]);
      });
      expect(Number(header.style.opacity)).toBeLessThan(1);
      expect(closeBtn.style.opacity).toBe('');
      await act(async () => {
        fireTouch(dialogEl(), 'touchend', []);
      });
      expect(header.style.opacity).toBe('1');

      // P1 #2: 下拉回弹 230ms 内双击放大至 2.5x，内联 opacity: '1' 必须被清掉，CSS opacity-0 正常生效
      await act(async () => {
        fireTouch(dialogEl(), 'touchstart', [[200, 300]]);
        fireTouch(dialogEl(), 'touchend', []);
        fireTouch(dialogEl(), 'touchstart', [[200, 300]]);
        fireTouch(dialogEl(), 'touchend', []);
      });
      expect(header.style.opacity).toBe('');
      expect(header.className).toContain('opacity-0');

      // P2 #4: 2→1 错峰抬指产生 2px 微抖（≤3px）不得清掉 fromPinch 误翻转顶栏
      await act(async () => {
        fireTouch(dialogEl(), 'touchstart', [[100, 200], [200, 200]]);
        fireTouch(dialogEl(), 'touchmove', [[80, 200], [220, 200]]);
        fireTouch(dialogEl(), 'touchend', [[80, 200]]);
        fireTouch(dialogEl(), 'touchmove', [[82, 200]]);
        fireTouch(dialogEl(), 'touchend', []);
        vi.advanceTimersByTime(300);
      });
      expect(header.className).toContain('opacity-0');

      // P1 #1: 放大态捏小至 <1.05x 后触发 touchcancel，230ms 后顶栏必须恢复可见（opacity-100 而非永久隐形）
      await act(async () => {
        fireTouch(dialogEl(), 'touchstart', [[100, 200], [200, 200]]);
        fireTouch(dialogEl(), 'touchmove', [[145, 200], [155, 200]]);
        fireTouch(dialogEl(), 'touchcancel', []);
        vi.advanceTimersByTime(240);
      });
      expect(header.style.opacity).toBe('');
      expect(header.className).toContain('opacity-100');
      expect(header.className).not.toContain('pointer-events-none');
      expect(onClose).not.toHaveBeenCalled();

      // P1 #2b: touchcancel 回弹 230ms 内双指放大 >1.15x，内联 opacity 同样不得滞留
      await act(async () => {
        fireTouch(dialogEl(), 'touchstart', [[100, 100]]);
        fireTouch(dialogEl(), 'touchmove', [[100, 125]]);
        fireTouch(dialogEl(), 'touchcancel', []);
        fireTouch(dialogEl(), 'touchstart', [[100, 200], [200, 200]]);
        fireTouch(dialogEl(), 'touchmove', [[50, 200], [250, 200]]);
        fireTouch(dialogEl(), 'touchend', []);
      });
      expect(header.style.opacity).toBe('');
      expect(header.className).toContain('opacity-0');
    } finally {
      vi.useRealTimers();
    }
  });
});
