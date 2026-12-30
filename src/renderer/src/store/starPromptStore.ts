/**
 * starPromptStore — 桌面端「克制 GitHub Star 引导」状态切片。
 *
 * 主进程 `StarPromptService` 是唯一权威：首帧拉取快照并订阅单向推送，渲染层只转发动作
 * （申请临时令牌 / 绘制后确认扣次 / 去 GitHub 点 Star / 稍后再说 / 不再提示 / 收起），
 * 并用单调序号防止迟到的 invoke 响应回盖更新的主进程推送。
 */

import { create } from 'zustand';

import type { CyberSlotsApi } from '@shared/ipc';
import { stripIpcError } from '@shared/ipcError';
import type { StarPromptState } from '@shared/starPrompt';
import { translate } from '../i18n';
import { showToast } from './toastStore';

interface StarPromptStore {
  state: StarPromptState | null;
  init(): Promise<void>;
  /** 第 2 段：拿到顶部槽位且窗口可见无模态后向主进程申请临时展示令牌（仍不扣次）。 */
  claimReveal(): Promise<void>;
  /** 第 3 段：真实绘制完成后回传展示令牌，主进程复核后正式递增展示次数并落盘。 */
  confirmReveal(token: string): Promise<void>;
  /** 打开纯裸 GitHub 仓库页并在允许落盘时标记 starred 终态（浮卡与「关于」页共用）。 */
  open(fallbackUrl?: string): Promise<void>;
  snooze(): Promise<void>;
  dismiss(): Promise<void>;
  hideCard(): Promise<void>;
}

let unsubscribe: (() => void) | undefined;
/** 单调状态版本：每次推送或新动作递增，迟到的旧 invoke 返回不得覆写更新的状态。 */
let stateVersion = 0;

function fail(err: unknown): void {
  showToast({ message: translate('starPromptActionFailed', { error: stripIpcError(err) }), kind: 'error' });
}

function isHarnessDeniedError(err: unknown): boolean {
  return stripIpcError(err).includes('CS_HARNESS_DENIED');
}

function isSafeBareGithubRepoUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.hostname === 'github.com' && !u.search && !u.hash;
  } catch {
    return false;
  }
}

async function run(
  action: (api: CyberSlotsApi) => Promise<StarPromptState>,
  apply: (state: StarPromptState, seq: number) => void,
  onError?: (err: unknown, seq: number) => void,
): Promise<void> {
  const api = window.cyberslots;
  if (!api) return;
  const seq = ++stateVersion;
  try {
    const next = await action(api);
    apply(next, seq);
  } catch (err) {
    if (onError) onError(err, seq);
    else fail(err);
  }
}

export const useStarPromptStore = create<StarPromptStore>((set) => {
  const applyIfFresh = (state: StarPromptState, seq: number): void => {
    if (seq === stateVersion) set({ state });
  };

  return {
    state: null,

    async init() {
      const api = window.cyberslots;
      if (typeof api?.starPromptGet !== 'function' || typeof api.onStarPromptState !== 'function') return;
      const seq = ++stateVersion;
      unsubscribe?.();
      unsubscribe = api.onStarPromptState((state) => {
        stateVersion += 1;
        set({ state });
      });
      try {
        const initial = await api.starPromptGet();
        applyIfFresh(initial, seq);
      } catch {
        /* 拉取失败保持 null：静默不显示任何引导 */
      }
    },

    async claimReveal() {
      const api = window.cyberslots;
      if (typeof api?.starPromptClaimReveal !== 'function') return;
      const seq = ++stateVersion;
      try {
        const next = await api.starPromptClaimReveal();
        applyIfFresh(next, seq);
      } catch {
        if (seq === stateVersion) {
          set((s) => (s.state ? { state: { ...s.state, candidateReady: false } } : s));
        }
      }
    },

    async confirmReveal(token) {
      const api = window.cyberslots;
      if (typeof api?.starPromptConfirmReveal !== 'function' || !token) return;
      const seq = ++stateVersion;
      try {
        const next = await api.starPromptConfirmReveal(token);
        applyIfFresh(next, seq);
      } catch {
        /* 绘制确认失败静默跳过，避免打扰用户或误扣次 */
      }
    },

    async open(fallbackUrl) {
      const api = window.cyberslots;
      if (typeof api?.starPromptOpen !== 'function') {
        if (fallbackUrl && isSafeBareGithubRepoUrl(fallbackUrl)) {
          window.open(fallbackUrl, '_blank', 'noreferrer');
        }
        return;
      }
      const seq = ++stateVersion;
      try {
        const res = await api.starPromptOpen();
        applyIfFresh(res.state, seq);
        if (!res.ok) {
          // 若主进程仅因 package.json 仓库解析缺失导致 repoUrl 为空，安全回退至已校验的裸 URL。
          if (!res.state.repoUrl && fallbackUrl && isSafeBareGithubRepoUrl(fallbackUrl)) {
            window.open(fallbackUrl, '_blank', 'noreferrer');
            return;
          }
          showToast({ message: translate('starPromptOpenFailed'), kind: 'error' });
        }
      } catch (err) {
        // Harness 策略显式拒绝外链：静默 no-op，绝不回退 window.open 拉起真实浏览器。
        if (isHarnessDeniedError(err)) return;
        fail(err);
      }
    },

    snooze() {
      return run((api) => api.starPromptSnooze(), applyIfFresh);
    },

    dismiss() {
      return run((api) => api.starPromptDismiss(), applyIfFresh);
    },

    hideCard() {
      return run(
        (api) => api.starPromptHideCard(),
        applyIfFresh,
        (err, seq) => {
          // hideCard 失败时也要本地收起，防止 20s 到点后卡片永久占槽卡死。
          if (seq === stateVersion) {
            set((s) => (s.state ? { state: { ...s.state, cardVisible: false, candidateReady: false } } : s));
          }
          fail(err);
        },
      );
    },
  };
});
