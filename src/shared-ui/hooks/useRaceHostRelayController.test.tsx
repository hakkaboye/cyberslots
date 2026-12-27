// @vitest-environment jsdom
/**
 * useRaceHostRelayController 单元测试：
 *  - Exit ① 交回主对话实施：直达成功、宿主忙切入 confirm_takeover 二次确认、确认带 confirmTakeover 重入、失败透出与异常兜底；
 *  - Exit ② 引用到对话回调；
 *  - Exit ③ 转执行并审修：同 (raceId, finalPlanVersion) 稳定复用 continuationRequestId，版本变更自动轮换。
 */
import { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  useRaceHostRelayController,
  type RaceHostRelayContinuePayload,
  type RaceHostRelayControllerOptions,
  type RaceHandoffResultLike,
} from './useRaceHostRelayController';

describe('useRaceHostRelayController', () => {
  const roots: Root[] = [];

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  function mount(initial: RaceHostRelayControllerOptions) {
    let props = { ...initial };
    let latest!: ReturnType<typeof useRaceHostRelayController>;
    function Harness() {
      latest = useRaceHostRelayController(props);
      return null;
    }
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    roots.push(root);
    act(() => {
      flushSync(() => root.render(<Harness />));
    });
    return {
      get: () => latest,
      rerender: (next: RaceHostRelayControllerOptions) => {
        props = { ...next };
        act(() => {
          flushSync(() => root.render(<Harness />));
        });
      },
    };
  }

  it('Exit ① 宿主忙时进入 confirm_takeover，二次确认带 confirmTakeover=true 成功后复位并回调', async () => {
    const onHandoff = vi
      .fn<RaceHostRelayControllerOptions['onHandoff']>()
      .mockResolvedValueOnce({
        ok: false,
        reason: 'host_busy_confirm_required',
        hostSessionId: 'host-1',
        hostStatus: 'running',
        hasPendingApproval: true,
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 'delivered',
        hostSessionId: 'host-1',
        userMessageId: 'u-impl-1',
      });
    const onHandoffSuccess = vi.fn();
    const onHandoffFailure = vi.fn();

    const ctrl = mount({
      raceId: 'r-plan-1',
      finalPlanVersion: 1,
      canRelay: true,
      onHandoff,
      onHandoffSuccess,
      onHandoffFailure,
    });

    await act(async () => {
      await ctrl.get().triggerHandoff();
    });
    expect(ctrl.get().phase).toBe('confirm_takeover');
    expect(ctrl.get().takeoverInfo).toEqual({
      hostSessionId: 'host-1',
      hostStatus: 'running',
      hasPendingApproval: true,
    });
    expect(onHandoffFailure).not.toHaveBeenCalled();

    await act(async () => {
      await ctrl.get().triggerHandoff({ confirmTakeover: true });
    });
    expect(onHandoff).toHaveBeenNthCalledWith(2, { raceId: 'r-plan-1', confirmTakeover: true });
    expect(ctrl.get().phase).toBe('idle');
    expect(ctrl.get().takeoverInfo).toBeNull();
    expect(onHandoffSuccess).toHaveBeenCalledWith({
      ok: true,
      status: 'delivered',
      hostSessionId: 'host-1',
      userMessageId: 'u-impl-1',
    });
  });

  it('Exit ① 遇到非 busy 失败或同步/异步抛错时正确记录 lastErrorReason 并调用 onHandoffFailure', async () => {
    const onHandoff = vi
      .fn<RaceHostRelayControllerOptions['onHandoff']>()
      .mockResolvedValueOnce({ ok: false, reason: 'quiescence_timeout', error: 'still busy' })
      .mockRejectedValueOnce(new Error('ipc disconnected'));
    const onHandoffFailure = vi.fn();

    const ctrl = mount({
      raceId: 'r-plan-2',
      finalPlanVersion: 1,
      canRelay: true,
      onHandoff,
      onHandoffFailure,
    });

    await act(async () => {
      await ctrl.get().triggerHandoff();
    });
    expect(ctrl.get().lastErrorReason).toBe('quiescence_timeout');
    expect(ctrl.get().lastErrorMessage).toBe('still busy');
    expect(onHandoffFailure).toHaveBeenCalledTimes(1);

    act(() => ctrl.get().clearError());
    expect(ctrl.get().lastErrorReason).toBeNull();

    await act(async () => {
      await ctrl.get().triggerHandoff();
    });
    expect(ctrl.get().lastErrorReason).toBe('dispatch_failed');
    expect(ctrl.get().lastErrorMessage).toBe('ipc disconnected');
    expect(onHandoffFailure).toHaveBeenCalledTimes(2);
  });

  it('Exit ② 引用到对话与 Exit ③ 按 (raceId, finalPlanVersion) 稳定复用 continuationRequestId', async () => {
    let seq = 0;
    const onQuoteToChat = vi.fn();
    const onContinueBuildAudit = vi.fn<(p: RaceHostRelayContinuePayload) => void>();
    const onHandoff = vi.fn<RaceHostRelayControllerOptions['onHandoff']>(async (): Promise<RaceHandoffResultLike> => ({
      ok: true,
      status: 'delivered',
      hostSessionId: 'host-1',
      userMessageId: 'u1',
    }));

    const baseOpts: RaceHostRelayControllerOptions = {
      raceId: 'r-plan-3',
      finalPlanVersion: 1,
      canRelay: true,
      onHandoff,
      onQuoteToChat,
      onPrepareContinuePlan: async () => '## 最终方案正文',
      onContinueBuildAudit,
      createRequestId: () => `req-${++seq}`,
    };
    const ctrl = mount(baseOpts);

    await act(async () => {
      await ctrl.get().triggerQuoteToChat();
    });
    expect(onQuoteToChat).toHaveBeenCalledTimes(1);

    await act(async () => {
      await ctrl.get().triggerContinueBuildAudit();
      await ctrl.get().triggerContinueBuildAudit();
    });
    expect(onContinueBuildAudit).toHaveBeenCalledTimes(2);
    expect(onContinueBuildAudit.mock.calls[0]![0]).toEqual({
      mode: 'build_audit',
      sourcePlan: '## 最终方案正文',
      continuation: { fromRaceId: 'r-plan-3', fromPlanVersion: 1 },
      continuationRequestId: 'req-1',
    });
    // 同版本连点复用同一个幂等键
    expect(onContinueBuildAudit.mock.calls[1]![0].continuationRequestId).toBe('req-1');

    // 版本推进后生成新幂等键
    ctrl.rerender({ ...baseOpts, finalPlanVersion: 2 });
    await act(async () => {
      await ctrl.get().triggerContinueBuildAudit();
    });
    expect(onContinueBuildAudit.mock.calls[2]![0].continuationRequestId).toBe('req-2');
    expect(onContinueBuildAudit.mock.calls[2]![0].continuation.fromPlanVersion).toBe(2);
  });
});
