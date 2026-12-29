// @vitest-environment jsdom
/**
 * starPromptStore 单测：初始化拉取与推送优先级、迟到响应不覆盖新推送、
 * claimReveal / confirmReveal、open 安全回退与负例校验、Harness 拒批静默、hideCard 失败仍本地收起。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { StarPromptState } from '@shared/starPrompt';
import { setI18nLang } from '../i18nLang';
import { useStarPromptStore } from './starPromptStore';
import { useToastStore } from './toastStore';

function makeState(over: Partial<StarPromptState> = {}): StarPromptState {
  return {
    candidateReady: false,
    cardVisible: false,
    status: 'pending',
    repoUrl: 'https://github.com/seeyaSisyphus/cyberslots',
    ...over,
  };
}

let pushListener: ((state: StarPromptState) => void) | null = null;
let api: {
  starPromptGet: ReturnType<typeof vi.fn>;
  starPromptClaimReveal: ReturnType<typeof vi.fn>;
  starPromptConfirmReveal: ReturnType<typeof vi.fn>;
  starPromptOpen: ReturnType<typeof vi.fn>;
  starPromptSnooze: ReturnType<typeof vi.fn>;
  starPromptDismiss: ReturnType<typeof vi.fn>;
  starPromptHideCard: ReturnType<typeof vi.fn>;
  onStarPromptState: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  setI18nLang('zh');
  pushListener = null;
  useStarPromptStore.setState({ state: null });
  useToastStore.setState({ active: null });
  api = {
    starPromptGet: vi.fn(async () => makeState()),
    starPromptClaimReveal: vi.fn(async () => makeState({ candidateReady: false, cardVisible: true, revealToken: 'tok' })),
    starPromptConfirmReveal: vi.fn(async () => makeState({ candidateReady: false, cardVisible: true })),
    starPromptOpen: vi.fn(async () => ({ ok: true, state: makeState({ status: 'starred', cardVisible: false }) })),
    starPromptSnooze: vi.fn(async () => makeState({ status: 'snoozed', cardVisible: false })),
    starPromptDismiss: vi.fn(async () => makeState({ status: 'dismissed', cardVisible: false })),
    starPromptHideCard: vi.fn(async () => makeState({ status: 'snoozed', cardVisible: false })),
    onStarPromptState: vi.fn((cb: (s: StarPromptState) => void) => {
      pushListener = cb;
      return () => {
        pushListener = null;
      };
    }),
  };
  window.cyberslots = api as unknown as typeof window.cyberslots;
});

describe('useStarPromptStore', () => {
  it('init 先订阅再拉取；迟到的旧 invoke 响应不覆写更新推送', async () => {
    let resolveGet!: (s: StarPromptState) => void;
    api.starPromptGet.mockImplementationOnce(
      () =>
        new Promise<StarPromptState>((resolve) => {
          resolveGet = resolve;
        }),
    );

    const pending = useStarPromptStore.getState().init();
    expect(pushListener).not.toBeNull();
    pushListener!(makeState({ cardVisible: true }));
    resolveGet(makeState({ cardVisible: false }));
    await pending;
    expect(useStarPromptStore.getState().state?.cardVisible).toBe(true);

    let resolveSnooze!: (s: StarPromptState) => void;
    api.starPromptSnooze.mockImplementationOnce(
      () =>
        new Promise<StarPromptState>((resolve) => {
          resolveSnooze = resolve;
        }),
    );
    const snoozePending = useStarPromptStore.getState().snooze();
    pushListener!(makeState({ status: 'dismissed', cardVisible: false }));
    resolveSnooze(makeState({ status: 'snoozed', cardVisible: false }));
    await snoozePending;
    expect(useStarPromptStore.getState().state?.status).toBe('dismissed');
  });

  it('claimReveal / confirmReveal 更新状态；claimReveal 异常撤销 candidateReady', async () => {
    useStarPromptStore.setState({ state: makeState({ candidateReady: true, cardVisible: false }) });
    await useStarPromptStore.getState().claimReveal();
    expect(useStarPromptStore.getState().state).toMatchObject({ cardVisible: true, revealToken: 'tok' });

    await useStarPromptStore.getState().confirmReveal('tok');
    expect(api.starPromptConfirmReveal).toHaveBeenCalledWith('tok');
    expect(useStarPromptStore.getState().state?.revealToken).toBeUndefined();

    api.starPromptClaimReveal.mockRejectedValueOnce(new Error('blocked'));
    useStarPromptStore.setState({ state: makeState({ candidateReady: true, cardVisible: false }) });
    await useStarPromptStore.getState().claimReveal();
    expect(useStarPromptStore.getState().state?.candidateReady).toBe(false);
  });

  it('open 严格拦截不安全回退 URL，且 Harness 拒批不弹错不拉起浏览器', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    // 主进程缺 repoUrl 且回退URL不合法：绝不调 window.open
    for (const bad of [
      'https://github.com/seeyaSisyphus/cyberslots?ref=app',
      'https://github.com/seeyaSisyphus/cyberslots#frag',
      'http://github.com/seeyaSisyphus/cyberslots',
      'https://evil.com/seeyaSisyphus/cyberslots',
      'javascript:alert(1)',
    ]) {
      api.starPromptOpen.mockResolvedValueOnce({
        ok: false,
        state: makeState({ repoUrl: '', status: 'pending', cardVisible: false }),
      });
      await useStarPromptStore.getState().open(bad);
      expect(openSpy, bad).not.toHaveBeenCalled();
    }

    // 合法裸 URL 回退
    api.starPromptOpen.mockResolvedValueOnce({
      ok: false,
      state: makeState({ repoUrl: '', status: 'pending', cardVisible: false }),
    });
    useToastStore.setState({ active: null });
    await useStarPromptStore.getState().open('https://github.com/seeyaSisyphus/cyberslots');
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().active).toBeNull();

    // Harness 拒批：静默 no-op，绝不开浏览器也不弹错
    openSpy.mockClear();
    api.starPromptOpen.mockRejectedValueOnce(new Error('[CS_HARNESS_DENIED] Harness blocked star-prompt:open'));
    await useStarPromptStore.getState().open('https://github.com/seeyaSisyphus/cyberslots');
    expect(openSpy).not.toHaveBeenCalled();
    expect(useToastStore.getState().active).toBeNull();

    // 无 starPromptOpen IPC 时仅对安全裸 URL 走 window.open
    window.cyberslots = {} as unknown as typeof window.cyberslots;
    await useStarPromptStore.getState().open('https://github.com/seeyaSisyphus/cyberslots');
    expect(openSpy).toHaveBeenCalledTimes(1);
    openSpy.mockRestore();
  });

  it('hideCard 失败仍本地收起卡片，防止永久占槽', async () => {
    useStarPromptStore.setState({ state: makeState({ cardVisible: true }) });
    api.starPromptHideCard.mockRejectedValueOnce(new Error('ipc down'));
    await useStarPromptStore.getState().hideCard();
    expect(useStarPromptStore.getState().state?.cardVisible).toBe(false);
    expect(useToastStore.getState().active?.kind).toBe('error');
  });
});
