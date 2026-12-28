/**
 * useAppExternalRefresh — 桌面端 App 级唯一外部刷新协调 hook。
 *
 * - 常驻持有 externalRefreshBus 唯一 DOM 监听引用；
 * - gitCommitDialog 打开期间挂起常规 focus/visibility 刷新，关闭后补冲刷一次；
 * - 统一驱动当前活动会话（activeSessionId 与 missionZoomSessionId）的变更状态刷新。
 */

import { useEffect, useRef } from 'react';

import { externalRefreshBus } from '../lib/externalRefreshBus';
import { useChatStore } from '../store/chatStore';

const APP_REFRESH_COOLDOWN_MS = 400;

export function useAppExternalRefresh(): void {
  const dialogOpen = useChatStore((s) => s.gitCommitDialog !== null);
  const lastRefreshAtRef = useRef(Number.NEGATIVE_INFINITY);

  useEffect(() => {
    externalRefreshBus.setDeferred(dialogOpen);
  }, [dialogOpen]);

  useEffect(() => {
    const release = externalRefreshBus.retainDom();
    const unsub = externalRefreshBus.subscribe((ev) => {
      if (!ev.bypassCooldown && ev.at - lastRefreshAtRef.current < APP_REFRESH_COOLDOWN_MS) return;
      lastRefreshAtRef.current = ev.at;
      const state = useChatStore.getState();
      const targets = new Set<string>();
      if (state.activeSessionId) targets.add(state.activeSessionId);
      if (state.missionZoomSessionId) targets.add(state.missionZoomSessionId);
      for (const sid of targets) {
        const meta = state.sessions.find((m) => m.id === sid);
        if (meta && meta.chatMode === 'work' && !meta.archived) {
          state.refreshSessionChanges(sid);
        }
      }
    });
    return () => {
      unsub();
      release();
      externalRefreshBus.setDeferred(false);
    };
  }, []);
}
