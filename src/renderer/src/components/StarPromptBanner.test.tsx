// @vitest-environment jsdom
/**
 * StarPromptBanner 单测：
 *   1) 三段式确认（candidateReady → claimReveal → 绘制后 confirmReveal；被抢占/模态/隐藏均不扣次）；
 *   2) 中英文版 2 文案（英文零中文）；
 *   3) 三个对等按钮的 IPC 调用；
 *   4) 20 秒真暂停倒数（悬停 / 页面不可见冻结剩余毫秒，恢复后走完剩余时间）；
 *   5) topOverlayStore 最低槽位仲裁与 Dock 钳制（计入 px-4，保证卡片本体至少 320px）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { STAR_PROMPT_AUTO_HIDE_MS, type StarPromptState } from '@shared/starPrompt';
import { setI18nLang } from '../i18nLang';
import { registerSurface, reset as resetLayers, unregisterSurface } from '../layers/layerStore';
import { useStarPromptStore } from '../store/starPromptStore';
import { showToast, useToastStore } from '../store/toastStore';
import { useTopOverlayStore } from '../store/topOverlayStore';
import StarPromptBanner from './StarPromptBanner';
import Toast from './Toast';

function makeState(over: Partial<StarPromptState> = {}): StarPromptState {
  return {
    candidateReady: false,
    cardVisible: true,
    status: 'pending',
    repoUrl: 'https://github.com/seeyaSisyphus/cyberslots',
    ...over,
  };
}

let container: HTMLDivElement;
let root: Root;
let savedInnerWidth: number;
let api: {
  starPromptClaimReveal: ReturnType<typeof vi.fn>;
  starPromptConfirmReveal: ReturnType<typeof vi.fn>;
  starPromptOpen: ReturnType<typeof vi.fn>;
  starPromptSnooze: ReturnType<typeof vi.fn>;
  starPromptDismiss: ReturnType<typeof vi.fn>;
  starPromptHideCard: ReturnType<typeof vi.fn>;
};

function setState(over: Partial<StarPromptState> = {}): void {
  act(() => {
    useStarPromptStore.setState({ state: makeState(over) });
  });
}

function render(ui: React.ReactElement): void {
  act(() => {
    root.render(ui);
  });
}

async function click(el: Element | null): Promise<void> {
  expect(el, '目标按钮不存在').not.toBeNull();
  await act(async () => {
    (el as HTMLElement).click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setVisibilityState(val: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { value: val, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  vi.useFakeTimers();
  savedInnerWidth = window.innerWidth;
  setI18nLang('zh');
  setVisibilityState('visible');
  resetLayers();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  api = {
    starPromptClaimReveal: vi.fn(async () =>
      makeState({ candidateReady: false, cardVisible: true, revealToken: 'tok-1' }),
    ),
    starPromptConfirmReveal: vi.fn(async () => makeState({ candidateReady: false, cardVisible: true })),
    starPromptOpen: vi.fn(async () => ({ ok: true, state: makeState({ cardVisible: false, status: 'starred' }) })),
    starPromptSnooze: vi.fn(async () => makeState({ cardVisible: false, status: 'snoozed' })),
    starPromptDismiss: vi.fn(async () => makeState({ cardVisible: false, status: 'dismissed' })),
    starPromptHideCard: vi.fn(async () => makeState({ cardVisible: false, status: 'snoozed' })),
  };
  window.cyberslots = api as unknown as typeof window.cyberslots;
  useStarPromptStore.setState({ state: null });
  useToastStore.setState({ active: null });
  useTopOverlayStore.setState({
    active: {
      toast: false,
      undo: false,
      settingEffect: false,
      banner: false,
      webNotify: false,
      appUpdate: false,
      starPrompt: false,
    },
  });
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  document.querySelectorAll('[data-web-dock-placeholder]').forEach((el) => el.remove());
  Object.defineProperty(window, 'innerWidth', { value: savedInnerWidth, configurable: true });
  setVisibilityState('visible');
  resetLayers();
  vi.useRealTimers();
  setI18nLang('zh');
});

describe('StarPromptBanner — 三段式绘制确认与文案', () => {
  it('candidateReady → claimReveal → 绘制后 confirmReveal(tok-1)，并展示中英文版 2 文案', async () => {
    setState({ candidateReady: true, cardVisible: false });
    render(<StarPromptBanner suppressed />);
    expect(api.starPromptClaimReveal).not.toHaveBeenCalled();
    expect(container.querySelector('[data-star-prompt-banner]')).toBeNull();

    await act(async () => {
      root.render(<StarPromptBanner suppressed={false} />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(api.starPromptClaimReveal).toHaveBeenCalledTimes(1);
    expect(api.starPromptConfirmReveal).toHaveBeenCalledWith('tok-1');

    const banner = container.querySelector('[data-star-prompt-banner]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('觉得 CyberSlots 好用？');
    expect(banner?.textContent).toContain('纯本地计数，无遥测');

    act(() => setI18nLang('en'));
    render(<StarPromptBanner suppressed={false} />);
    const enText = container.querySelector('[data-star-prompt-banner]')?.textContent ?? '';
    expect(enText).toContain('Finding CyberSlots useful?');
    expect(enText).toContain('counted locally, zero telemetry');
    expect(/[\u4e00-\u9fff]/.test(enText)).toBe(false);
  });

  it('window 模态层打开、Toast 占槽或页面隐藏时均不发起 claimReveal 或 confirmReveal', async () => {
    const surfaceId = registerSurface({ scope: 'window', priority: 40, seq: 1, active: true, source: 'dialog' });
    setState({ candidateReady: true, cardVisible: false });
    render(<StarPromptBanner suppressed={false} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.starPromptClaimReveal).not.toHaveBeenCalled();

    // 关闭模态但同步切 hidden → 仍不发起 claimReveal
    act(() => {
      setVisibilityState('hidden');
      unregisterSurface(surfaceId);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.starPromptClaimReveal).not.toHaveBeenCalled();

    // 先挂载 Toast（模拟真实 App 根常驻），再恢复可见并触发 Toast 占槽 → 候选让位不发起 claimReveal
    render(
      <>
        <Toast />
        <StarPromptBanner suppressed={false} />
      </>,
    );
    await act(async () => {
      showToast({ message: 'busy', kind: 'info' });
      setVisibilityState('visible');
      await Promise.resolve();
    });
    expect(api.starPromptClaimReveal).not.toHaveBeenCalled();

    // 令牌已到但 Toast 占槽 → 不渲染且不调用 confirmReveal
    setState({ candidateReady: false, cardVisible: true, revealToken: 'tok-preempted' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.starPromptConfirmReveal).not.toHaveBeenCalled();
  });
});

describe('StarPromptBanner — 动作与 20 秒真暂停倒数', () => {
  it('三个按钮分别触发 starPromptOpen / starPromptSnooze / starPromptDismiss', async () => {
    setState({ cardVisible: true });
    render(<StarPromptBanner suppressed={false} />);
    await click(container.querySelector('[data-star-prompt-open]'));
    expect(api.starPromptOpen).toHaveBeenCalledTimes(1);

    setState({ cardVisible: true });
    render(<StarPromptBanner suppressed={false} />);
    await click(container.querySelector('[data-star-prompt-later]'));
    expect(api.starPromptSnooze).toHaveBeenCalledTimes(1);

    setState({ cardVisible: true });
    render(<StarPromptBanner suppressed={false} />);
    await click(container.querySelector('[data-star-prompt-dismiss]'));
    expect(api.starPromptDismiss).toHaveBeenCalledTimes(1);
  });

  it('悬停与页面隐藏会冻结剩余毫秒，恢复后只需走完剩余时间即收起', async () => {
    setState({ cardVisible: true });
    render(<StarPromptBanner suppressed={false} />);
    const card = container.querySelector('[data-star-prompt-banner]') as HTMLElement;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    act(() => {
      card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(api.starPromptHideCard).not.toHaveBeenCalled();

    act(() => {
      card.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(api.starPromptHideCard).not.toHaveBeenCalled();

    act(() => {
      setVisibilityState('hidden');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(api.starPromptHideCard).not.toHaveBeenCalled();

    act(() => {
      setVisibilityState('visible');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STAR_PROMPT_AUTO_HIDE_MS - 10_000);
    });
    expect(api.starPromptHideCard).toHaveBeenCalledTimes(1);
  });
});

describe('StarPromptBanner — 顶部单槽仲裁与 Dock 让位', () => {
  it('Toast 或应用更新公告卡活跃时自动让位，退场后再递补展示', () => {
    setState({ cardVisible: true });
    render(
      <>
        <Toast />
        <StarPromptBanner suppressed={false} />
      </>,
    );
    expect(container.querySelector('[data-star-prompt-banner]')).not.toBeNull();

    act(() => showToast({ message: '已复制', kind: 'info' }));
    expect(container.querySelector('[data-star-prompt-banner]')).toBeNull();

    act(() => {
      useToastStore.setState({ active: null });
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(container.querySelector('[data-star-prompt-banner]')).not.toBeNull();

    act(() => useTopOverlayStore.getState().setActive('appUpdate', true));
    expect(container.querySelector('[data-star-prompt-banner]')).toBeNull();

    act(() => useTopOverlayStore.getState().setActive('appUpdate', false));
    expect(container.querySelector('[data-star-prompt-banner]')).not.toBeNull();
  });

  it('Dock 让位按左缘收窄 right inset，并在极宽 Dock 下计入 px-4 保证卡片本体至少 320px', () => {
    const dock = document.createElement('div');
    dock.setAttribute('data-web-dock-placeholder', '');
    dock.getBoundingClientRect = () =>
      ({ left: 720, right: 1200, top: 0, bottom: 800, width: 480, height: 800 }) as DOMRect;
    document.body.appendChild(dock);
    Object.defineProperty(window, 'innerWidth', { value: 1200, configurable: true });

    setState({ cardVisible: true });
    render(<StarPromptBanner suppressed={false} />);
    const wrapper = container.querySelector('[role="status"]') as HTMLElement | null;
    expect(wrapper?.style.right).toBe('476px');

    // 极宽 Dock：innerWidth=800, dock.left=100 → raw=700，钳制到 800-(320+32)=448px
    dock.getBoundingClientRect = () =>
      ({ left: 100, right: 800, top: 0, bottom: 800, width: 700, height: 800 }) as DOMRect;
    Object.defineProperty(window, 'innerWidth', { value: 800, configurable: true });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(wrapper?.style.right).toBe('448px');
  });
});
