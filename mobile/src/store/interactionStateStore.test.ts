// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  emptyRailOpenSnapshot,
  forgetRailOpenSession,
  RAIL_OPEN_STORAGE_KEY,
  readRailOpen,
  serializeRailOpenSnapshot,
  setRailOpen,
} from '@shared/interactionState';
import {
  clearStreamExpansion,
  getStreamExpansion,
  setStreamExpansion,
  subagentExpansionScopeKey,
} from '@shared-ui/hooks/streamExpansionStore';
import {
  forgetMobileInteractionSession,
  initMobileInteractionStorageSync,
  reloadMobileInteractionStateFromStorage,
  resetMobileInteractionStateForTest,
  useMobileInteractionStateStore,
} from './interactionStateStore';
import { resetMobileRuntimeCursors } from './remoteRuntimePush';
import { resolveRefreshAllPatch } from './remoteStoreEvents';
import { burySession, reviveSession } from './remoteStoreHelpers';
import { client, useRemoteStore } from './remoteStore';
import {
  __resetPendingSessionTitlesForTest,
  mergeVisibleSessions,
  nextArchivedListEpoch,
  refreshArchivedSessionsAction,
} from './sessionListReconcile';
import { RpcError } from '../rpc/client';
import type { SessionSummary } from '../rpc/protocol';
import {
  clearMobileSidechatPromoteOpId,
  resetMobileSidechatPromoteForTest,
  runMobileSidechatPromote,
} from '../components/sideChatPromote';

let stopSync: (() => void) | null = null;

function rail(hostId: string, sessionId: string, feature = 'plan'): boolean | undefined {
  return readRailOpen(useMobileInteractionStateStore.getState().railSnapshot, hostId, sessionId, feature);
}

beforeEach(() => {
  vi.restoreAllMocks();
  document.cookie = 'cyberlots_remote_v1=; Path=/; Max-Age=0';
  resetMobileInteractionStateForTest();
});

afterEach(() => {
  stopSync?.();
  stopSync = null;
  vi.restoreAllMocks();
  document.cookie = 'cyberlots_remote_v1=; Path=/; Max-Age=0';
  resetMobileInteractionStateForTest();
});

describe('mobile interactionStateStore host 与删除边界', () => {
  it('同一 sessionId 在不同 host 下互不影响，删除只清当前 host', () => {
    const store = useMobileInteractionStateStore.getState();
    store.setRailExpanded('host-a', 's1', 'plan', true);
    store.setRailExpanded('host-b', 's1', 'plan', false);

    expect(rail('host-a', 's1')).toBe(true);
    expect(rail('host-b', 's1')).toBe(false);
    forgetMobileInteractionSession('host-a', 's1');
    expect(rail('host-a', 's1')).toBeUndefined();
    expect(rail('host-b', 's1')).toBe(false);
  });

  it('写交互状态绝不清空 remote 凭据 Cookie（dualStorage P0 回归）', () => {
    document.cookie = 'cyberlots_remote_v1=token-fixture; Path=/; SameSite=Strict';
    const before = document.cookie;
    useMobileInteractionStateStore.getState().setRailExpanded('host-a', 's1', 'queue', false);
    expect(document.cookie).toBe(before);
  });

  it('读取异常可重试，恢复后合并旧数据与本次修改', () => {
    localStorage.setItem(RAIL_OPEN_STORAGE_KEY, '{"v":1,"h":{"host-a":{"old":{"plan":{"v":true,"t":1}}}}}');
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    reloadMobileInteractionStateFromStorage();
    useMobileInteractionStateStore.getState().setRailExpanded('host-a', 'new', 'queue', false);
    expect(setItem).not.toHaveBeenCalled();

    getItem.mockRestore();
    useMobileInteractionStateStore.getState().setRailExpanded('host-a', 'new', 'plan', true);
    expect(rail('host-a', 'old')).toBe(true);
    expect(rail('host-a', 'new', 'queue')).toBe(false);
    expect(rail('host-a', 'new', 'plan')).toBe(true);
  });

  it('未来版本只读，不回写降级数据', () => {
    const future = '{"v":99,"h":{}}';
    localStorage.setItem(RAIL_OPEN_STORAGE_KEY, future);
    reloadMobileInteractionStateFromStorage();
    useMobileInteractionStateStore.getState().setRailExpanded('host-a', 's1', 'plan', true);
    expect(localStorage.getItem(RAIL_OPEN_STORAGE_KEY)).toBe(future);
  });
});

describe('mobile interactionStateStore 多标签合并', () => {
  it('另一个标签写入不同会话时，两边条目都保留并回写合并快照', () => {
    stopSync = initMobileInteractionStorageSync();
    useMobileInteractionStateStore.getState().setRailExpanded('host-a', 's1', 'plan', true);
    const incoming = setRailOpen(emptyRailOpenSnapshot(), 'host-a', 's2', 'queue', false, Date.now() + 1000);
    const raw = serializeRailOpenSnapshot(incoming);
    localStorage.setItem(RAIL_OPEN_STORAGE_KEY, raw);

    window.dispatchEvent(new StorageEvent('storage', { key: RAIL_OPEN_STORAGE_KEY, newValue: raw }));
    expect(rail('host-a', 's1')).toBe(true);
    expect(rail('host-a', 's2', 'queue')).toBe(false);
    const persisted = localStorage.getItem(RAIL_OPEN_STORAGE_KEY) ?? '';
    expect(persisted).toContain('s1');
    expect(persisted).toContain('s2');
  });

  it('另一标签的删除墓碑不会被本标签旧快照复活；clear 直接权威清空', () => {
    stopSync = initMobileInteractionStorageSync();
    useMobileInteractionStateStore.getState().setRailExpanded('host-a', 's1', 'plan', true);
    const current = useMobileInteractionStateStore.getState().railSnapshot;
    const deleted = forgetRailOpenSession(current, 'host-a', 's1', Date.now() + 1000);
    const raw = serializeRailOpenSnapshot(deleted);
    localStorage.setItem(RAIL_OPEN_STORAGE_KEY, raw);
    window.dispatchEvent(new StorageEvent('storage', { key: RAIL_OPEN_STORAGE_KEY, newValue: raw }));
    expect(rail('host-a', 's1')).toBeUndefined();

    window.dispatchEvent(new StorageEvent('storage', { key: RAIL_OPEN_STORAGE_KEY, newValue: serializeRailOpenSnapshot(current) }));
    expect(rail('host-a', 's1')).toBeUndefined();

    window.dispatchEvent(new StorageEvent('storage', { key: RAIL_OPEN_STORAGE_KEY, newValue: null }));
    expect(useMobileInteractionStateStore.getState().railSnapshot.h).toEqual({});
  });

  it('迟到的旧 entry 不覆盖本标签更新', () => {
    stopSync = initMobileInteractionStorageSync();
    const now = vi.spyOn(Date, 'now').mockReturnValue(100);
    useMobileInteractionStateStore.getState().setRailExpanded('host-a', 's1', 'plan', true);
    const stale = setRailOpen(emptyRailOpenSnapshot(), 'host-a', 's1', 'plan', false, 50);
    window.dispatchEvent(new StorageEvent('storage', { key: RAIL_OPEN_STORAGE_KEY, newValue: serializeRailOpenSnapshot(stale) }));

    expect(rail('host-a', 's1')).toBe(true);
    now.mockRestore();
  });
});

describe('移动端对话流展开缓存清理生命周期', () => {
  const sum = (id: string): SessionSummary =>
    ({
      id,
      title: id,
      engine: 'claude',
      status: 'idle',
      createdAt: 1,
      updatedAt: 2,
    }) as SessionSummary;

  const ok = <T,>(v: T) => ({ ok: true as const, v });
  const fail = () => ({ ok: false as const, err: new Error('rpc failed') });

  function runRefreshAll(input: {
    currentVisible: SessionSummary[];
    currentArchived: SessionSummary[];
    nextVisible: SessionSummary[];
    nextArchived: SessionSummary[] | 'fail';
    epoch?: number;
    currentEpoch?: number;
  }): void {
    const archivedEpoch = nextArchivedListEpoch();
    const baseState = {
      ...useRemoteStore.getState(),
      sessions: input.currentVisible,
      archivedSessions: input.currentArchived,
    };
    const nextVisibleList = input.nextVisible.map((s) => ({ ...s }));
    const archivedResult =
      input.nextArchived === 'fail' ? fail() : ok(input.nextArchived.map((s) => ({ ...s })));
    resolveRefreshAllPatch(
      {
        epoch: input.epoch ?? 1,
        currentEpoch: input.currentEpoch ?? 1,
        archivedEpoch,
        results: [
          ok(nextVisibleList),
          archivedResult,
          ok([]),
          ok([]),
          ok([]),
          ok({ engineOrder: [] } as never),
        ],
        isBuried: (id) => id === 's-buried',
      },
      baseState,
    );
  }

  beforeEach(() => {
    clearStreamExpansion();
    __resetPendingSessionTitlesForTest();
    resetMobileSidechatPromoteForTest();
    reviveSession('s-buried');
  });

  afterEach(() => {
    clearStreamExpansion();
    __resetPendingSessionTitlesForTest();
    resetMobileSidechatPromoteForTest();
    reviveSession('s-buried');
  });

  it('删除归档、删除/4004 Sidechat 与切宿主/解绑精确清理展开缓存且不误伤兄弟会话', async () => {
    const subDel = subagentExpansionScopeKey('s-del', 'task-1');
    setStreamExpansion('s-del', 'group', 'g1', true);
    setStreamExpansion(subDel, 'worked', 'turn-end:st-wave:st-1', true);
    setStreamExpansion('s-keep', 'group', 'g1', true);

    // 1. 删除归档（forgetMobileInteractionSession）清理目标主会话与子代理，不动兄弟会话
    forgetMobileInteractionSession('host-a', 's-del');
    expect(getStreamExpansion('s-del', 'group', 'g1')).toBeNull();
    expect(getStreamExpansion(subDel, 'worked', 'turn-end:st-wave:st-1')).toBeNull();
    expect(getStreamExpansion('s-keep', 'group', 'g1')).toBe(true);

    // 2. 删除 Sidechat（clearMobileSidechatPromoteOpId）清理分支展开现场
    setStreamExpansion('side-1', 'worked', 'turn-end:te-1', true);
    clearMobileSidechatPromoteOpId('side-1');
    expect(getStreamExpansion('side-1', 'worked', 'turn-end:te-1')).toBeNull();

    // 3. Sidechat promote 收到桌面侧 4004 自删收敛时同步清理该分支展开现场
    setStreamExpansion('side-4004', 'worked', 'turn-end:te-4004', true);
    vi.spyOn(client, 'call').mockRejectedValueOnce(new RpcError(4004, 'not found'));
    await runMobileSidechatPromote({
      sessionId: 'side-4004',
      opGen: 1,
      closing: false,
      deleting: false,
      visibleMessages: [{ kind: 'user', id: 'u1', text: 'hi' }],
      promotingRef: { current: false },
      canPromote: true,
      isOpAlive: () => true,
      toast: () => undefined,
      t: (k) => k,
      onFailed: () => true,
      requestClose: () => undefined,
    });
    expect(getStreamExpansion('side-4004', 'worked', 'turn-end:te-4004')).toBeNull();

    // 4. 切宿主 / 解绑 / 吊销（resetMobileRuntimeCursors）全清
    setStreamExpansion('race-role-1', 'group', 'g1', true);
    resetMobileRuntimeCursors();
    expect(getStreamExpansion('s-keep', 'group', 'g1')).toBeNull();
    expect(getStreamExpansion('race-role-1', 'group', 'g1')).toBeNull();
  });

  it('真实 resolveRefreshAllPatch 成对对账：归档/还原/单表刷新/失败回退/过期/墓碑均不误清，桌面删活跃与归档首轮即清', async () => {
    // 初始成对观测：活跃 [s-keep, s-move-archive, s-desktop-del, s-buried]，归档 [s-restore, s-batch-del]
    const initVisible = [sum('s-keep'), sum('s-move-archive'), sum('s-desktop-del'), sum('s-buried')];
    const initArchived = [sum('s-restore'), sum('s-batch-del')];
    runRefreshAll({
      currentVisible: [],
      currentArchived: [],
      nextVisible: initVisible,
      nextArchived: initArchived,
    });

    const subDesktopDel = subagentExpansionScopeKey('s-desktop-del', 't1');
    setStreamExpansion('s-keep', 'group', 'g1', true);
    setStreamExpansion('s-move-archive', 'group', 'g1', true);
    setStreamExpansion('s-restore', 'group', 'g1', true);
    setStreamExpansion('s-desktop-del', 'group', 'g1', true);
    setStreamExpansion(subDesktopDel, 'worked', 'turn-end:st-wave:st-1', true);
    setStreamExpansion('s-batch-del', 'group', 'g1', true);
    setStreamExpansion('s-buried', 'group', 'g1', true);
    setStreamExpansion('race-role-1', 'group', 'g1', true);

    // 1. 单独 refreshArchivedSessionsAction（归档页单表刷新，s-restore 已还原不在归档）→ 绝不误清 s-restore
    await refreshArchivedSessionsAction({
      call: async () => [sum('s-batch-del')] as never,
      current: () => initArchived,
      set: () => undefined,
    });
    expect(getStreamExpansion('s-restore', 'group', 'g1')).toBe(true);

    // 2. resolveRefreshAllPatch 中 aR 失败（!aR.ok）→ 绝不拿陈旧归档表误清已归档/已移动会话
    runRefreshAll({
      currentVisible: initVisible,
      currentArchived: initArchived,
      nextVisible: [sum('s-keep'), sum('s-restore')],
      nextArchived: 'fail',
    });
    expect(getStreamExpansion('s-move-archive', 'group', 'g1')).toBe(true);
    expect(getStreamExpansion('s-desktop-del', 'group', 'g1')).toBe(true);

    // 3. 过期 resolveRefreshAllPatch（epoch !== currentEpoch）→ 短路且微任务自动清暂存，
    // 随后独立的 mergeVisibleSessions（对应独立 refreshSessions）不得误消费过期暂存把归档项清空
    runRefreshAll({
      currentVisible: initVisible,
      currentArchived: initArchived,
      nextVisible: [sum('s-keep')],
      nextArchived: [],
      epoch: 1,
      currentEpoch: 2,
    });
    await Promise.resolve();
    mergeVisibleSessions(initVisible, [sum('s-keep')]);
    expect(getStreamExpansion('s-restore', 'group', 'g1')).toBe(true);
    expect(getStreamExpansion('s-desktop-del', 'group', 'g1')).toBe(true);

    // 4. 真实 resolveRefreshAllPatch（先 archivedPatchFor 后 mergeVisibleSessions）：
    // - s-restore 从归档还原到活跃 → 必须保留（绝不因逆序误清）
    // - s-move-archive 从活跃移入归档 → 必须保留
    // - s-buried 处于 5s 归档墓碑期（被 isBuried 滤出 visible 且尚未落入 archived）→ 必须保留
    // - s-desktop-del（桌面删活跃，含子代理）与 s-batch-del（桌面批量删归档）→ 首轮立即清理
    // - race-role-1（赛马角色会话从未进入普通列表）→ 绝不误清
    burySession('s-buried');
    runRefreshAll({
      currentVisible: initVisible,
      currentArchived: initArchived,
      nextVisible: [sum('s-keep'), sum('s-restore'), sum('s-buried')],
      nextArchived: [sum('s-move-archive')],
    });
    expect(getStreamExpansion('s-keep', 'group', 'g1')).toBe(true);
    expect(getStreamExpansion('s-restore', 'group', 'g1')).toBe(true);
    expect(getStreamExpansion('s-move-archive', 'group', 'g1')).toBe(true);
    expect(getStreamExpansion('s-buried', 'group', 'g1')).toBe(true);
    expect(getStreamExpansion('race-role-1', 'group', 'g1')).toBe(true);
    expect(getStreamExpansion('s-desktop-del', 'group', 'g1')).toBeNull();
    expect(getStreamExpansion(subDesktopDel, 'worked', 'turn-end:st-wave:st-1')).toBeNull();
    expect(getStreamExpansion('s-batch-del', 'group', 'g1')).toBeNull();

    // 5. clearStreamExpansion 自动复位模块级观测集（零跨测试残留）
    clearStreamExpansion();
    setStreamExpansion('s-keep', 'group', 'g1', true);
    runRefreshAll({
      currentVisible: [],
      currentArchived: [],
      nextVisible: [],
      nextArchived: [],
    });
    expect(getStreamExpansion('s-keep', 'group', 'g1')).toBe(true);
  });
});
