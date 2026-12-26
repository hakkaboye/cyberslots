/**
 * @vitest-environment jsdom
 *
 * hostInfoSync 回归：client 每次 auth 成功（含配对）发出的主机信息（主机名 / 版本 /
 * 构建时间 / 构建来源）必须落到 remote store 的 `hostInfo` —— 设置页「设备与主机信息」
 * 只认这一个数据源；App 挂载时显式接线；迟到的订阅者依靠 client.onHostInfo 的回放不丢。
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteHostInfo } from '../rpc/protocol';

const holder = vi.hoisted(() => ({
  listeners: new Set<(info: RemoteHostInfo) => void>(),
  last: null as RemoteHostInfo | null,
  onHostInfoSpy: vi.fn(),
}));

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), {
    methods: {
      // 与真实 RpcClient.onHostInfo 同契约：迟到订阅者立即回放最近一次已认证主机信息。
      onHostInfo: (cb: (info: RemoteHostInfo) => void) => {
        holder.onHostInfoSpy(cb);
        holder.listeners.add(cb);
        if (holder.last) cb(holder.last);
        return () => holder.listeners.delete(cb);
      },
    },
  }),
);

const emitHostInfo = (info: RemoteHostInfo): void => {
  holder.last = info;
  for (const cb of holder.listeners) cb(info);
};

describe('hostInfoSync', () => {
  beforeEach(() => {
    vi.resetModules();
    holder.listeners.clear();
    holder.last = null;
    holder.onHostInfoSpy.mockReset();
    localStorage.clear();
    document.body.innerHTML = '<div id="root"></div>';
  });

  it('重复 init 幂等只订阅一次；收到主机信息即写入 store，重认证覆盖为新值', async () => {
    const { initHostInfoSync } = await import('./hostInfoSync');
    const { useRemoteStore } = await import('./remoteStore');

    expect(holder.onHostInfoSpy).not.toHaveBeenCalled();
    initHostInfoSync();
    initHostInfoSync();
    initHostInfoSync();
    expect(holder.onHostInfoSpy).toHaveBeenCalledTimes(1);

    emitHostInfo({ hostName: 'PC', appVersion: '1.3.3', channel: 'local' });
    expect(useRemoteStore.getState().hostInfo).toEqual({ hostName: 'PC', appVersion: '1.3.3', channel: 'local' });

    emitHostInfo({ hostName: 'PC', appVersion: '1.3.4', buildAt: '2026-12-26T01:00:00.000Z', channel: 'release' });
    expect(useRemoteStore.getState().hostInfo).toEqual({
      hostName: 'PC',
      appVersion: '1.3.4',
      buildAt: '2026-12-26T01:00:00.000Z',
      channel: 'release',
    });
  });

  it('迟到订阅也拿到已认证的主机信息（client.onHostInfo 回放契约）：冷启动首帧 auth 早于 App effect 不丢', async () => {
    const { initHostInfoSync } = await import('./hostInfoSync');
    const { useRemoteStore } = await import('./remoteStore');

    // 模拟：auth 已在任何订阅者挂载前完成（holder.last 已有值、但 listeners 为空）。
    holder.last = { hostName: 'Early-PC', appVersion: '1.3.3', buildAt: '2026-12-25T07:24:22.000Z', channel: 'release' };
    expect(useRemoteStore.getState().hostInfo).toBeNull();

    initHostInfoSync();
    // 订阅时回调同步收到回放值 → store.hostInfo 立即填充，无需等下一次重认证。
    expect(useRemoteStore.getState().hostInfo).toEqual(holder.last);

    // 退订/不存在的另一订阅者：重复 init 不会再回放覆盖新值。
    emitHostInfo({ hostName: 'Later-PC', appVersion: '1.3.4', channel: 'local' });
    expect(useRemoteStore.getState().hostInfo).toEqual({ hostName: 'Later-PC', appVersion: '1.3.4', channel: 'local' });
  });

  it('hostInfo 不进 persist（契约 472）：持久化真写盘且含已知持久字段，但绝不含 hostInfo（partialize + localStorage 双查）', async () => {
    const { initHostInfoSync } = await import('./hostInfoSync');
    const { PERSIST_KEY } = await import('./remotePersist');
    const { useRemoteStore } = await import('./remoteStore');
    initHostInfoSync();
    useRemoteStore.setState({ deviceName: 'Mi14Ultra-Persist-Probe' });
    emitHostInfo({ hostName: 'PC', appVersion: '1.3.3' });

    const partialized = useRemoteStore.persist.getOptions().partialize!(useRemoteStore.getState()) as Record<string, unknown>;
    expect(partialized).toHaveProperty('deviceName', 'Mi14Ultra-Persist-Probe');
    expect(partialized).not.toHaveProperty('hostInfo');

    const raw = localStorage.getItem(PERSIST_KEY);
    expect(raw, `${PERSIST_KEY} 应真实写入 localStorage`).toBeTruthy();
    const envelope = JSON.parse(raw!) as { state?: Record<string, unknown> };
    expect(envelope.state).toBeTruthy();
    expect(envelope.state).toHaveProperty('deviceName', 'Mi14Ultra-Persist-Probe');
    expect(envelope.state).not.toHaveProperty('hostInfo');
  });

  it('App 挂载即显式接线 hostInfoSync（防重构误删 App.tsx 的 initHostInfoSync 调用）', async () => {
    const { default: App } = await import('../App');
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    try {
      await act(async () => {
        root.render(createElement(App));
      });
      expect(holder.onHostInfoSpy).toHaveBeenCalledTimes(1);
      act(() => {
        emitHostInfo({ hostName: 'Wired-PC', appVersion: '1.3.3', channel: 'release' });
      });
      const { useRemoteStore } = await import('./remoteStore');
      expect(useRemoteStore.getState().hostInfo).toEqual({ hostName: 'Wired-PC', appVersion: '1.3.3', channel: 'release' });
    } finally {
      await act(async () => {
        root.unmount();
      });
      el.remove();
    }
  });
});
