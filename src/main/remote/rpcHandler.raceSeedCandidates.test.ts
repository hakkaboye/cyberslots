/**
 * rpcHandler.raceSeedCandidates — 手机端全会话赛马上下文候选 RPC 契约测试：
 *  1. 对完整宿主消息库调用 `@shared/raceSeed.buildSeedItems` 返回从第 1 轮到最新轮的全部候选；
 *  2. 支持显式 `lang: 'zh' | 'en'`（非法值抛 `-32602`），缺省回退桌面语言；
 *  3. 信任边界与 `race.create` 对齐（拒绝已归档 / sidechat / 赛马角色 / custom-acp / 不存在会话）；
 *  4. 优先走异步冷读 `readMessagesColdAsync`（零同步 `getMessages` 旁路），3 次戳漂移/degraded 抛 5001。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cyberslots-race-seed-candidates-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { buildSeedItems } from '@shared/raceSeed';
import type { RemoteRaceSeedCandidatesResult } from '@shared/remote';
import type { UnifiedMessage } from '@shared/types';
import { RpcHandler } from './rpcHandler';

const RPC_CTX = { connId: 'c1', deviceId: 'd1' } as never;

const LONG_SESSION_MESSAGES: UnifiedMessage[] = [
  { kind: 'user', id: 'u-1', turnId: 1, text: '第一轮架构约束：不要动存储层接口', createdAt: 10 } as UnifiedMessage,
  {
    kind: 'tool_call',
    id: 'tc-1',
    turnId: 1,
    title: 'Read src/storage.ts',
    toolKind: 'read',
    toolName: 'Read',
    status: 'completed',
    locations: ['src/storage.ts'],
    createdAt: 11,
  } as UnifiedMessage,
  { kind: 'text', id: 'a-1', turnId: 1, text: '已确认 storage.ts 接口边界', streaming: false, createdAt: 12 } as UnifiedMessage,
  { kind: 'user', id: 'u-2', turnId: 2, text: '第二轮补充：加并发单飞保护', createdAt: 20 } as UnifiedMessage,
  { kind: 'text', id: 'a-2', turnId: 2, text: '已梳理并发单飞方案', streaming: false, createdAt: 21 } as UnifiedMessage,
  { kind: 'user', id: 'u-3', turnId: 3, text: '继续', createdAt: 30 } as UnifiedMessage,
  { kind: 'text', id: 'a-3', turnId: 3, text: '正在输出中', streaming: true, createdAt: 31 } as UnifiedMessage,
];

function makeHandler(messagesBySession: Record<string, UnifiedMessage[]>, language: 'zh' | 'en' = 'zh'): RpcHandler {
  const deps = {
    sessions: {
      list: () => [
        { id: 's-open', engine: 'codex', archived: false, updatedAt: 100 },
        { id: 's-arch', engine: 'codex', archived: true, updatedAt: 100 },
        { id: 's-side', engine: 'codex', sidechat: true, parentId: 's-open', updatedAt: 100 },
        { id: 's-race', engine: 'codex', raceId: 'race-1', updatedAt: 100 },
        { id: 's-acp', engine: 'acp', archived: false, updatedAt: 100 },
      ],
      getMessages: (id: string) => messagesBySession[id] ?? [],
    },
    settings: {
      get: () => ({ language }),
    },
  } as unknown as ConstructorParameters<typeof RpcHandler>[0];
  return new RpcHandler(deps);
}

describe('RpcHandler · race.seedCandidates', () => {
  it('返回全会话候选轮次并与 buildSeedItems 同源，支持显式 lang 与默认语言回退', async () => {
    const handler = makeHandler({ 's-open': LONG_SESSION_MESSAGES }, 'zh');
    const zhRes = (await handler.handle('race.seedCandidates', { sessionId: 's-open' }, RPC_CTX)) as RemoteRaceSeedCandidatesResult;
    expect(zhRes.totalMessages).toBe(LONG_SESSION_MESSAGES.length);
    expect(zhRes.items).toEqual(buildSeedItems(LONG_SESSION_MESSAGES, '', 'zh'));
    expect(zhRes.items.map((it) => it.id)).toEqual(['u-1', 'u-2', 'u-3']);
    expect(zhRes.items[0]!.assistantText).toContain('涉及文件：src/storage.ts');
    expect(zhRes.items[2]!.assistantText).toBeUndefined(); // streaming: true 不入摘录

    const enRes = (await handler.handle(
      'race.seedCandidates',
      { sessionId: 's-open', lang: 'en' },
      RPC_CTX,
    )) as RemoteRaceSeedCandidatesResult;
    expect(enRes.items).toEqual(buildSeedItems(LONG_SESSION_MESSAGES, '', 'en'));
    expect(enRes.items[0]!.assistantText).toContain('Files: src/storage.ts');
  });

  it('非法 lang 抛 -32602；归档 / sidechat / 赛马角色 / custom-acp / 不存在会话一律按 4004 拒绝', async () => {
    const handler = makeHandler({ 's-open': LONG_SESSION_MESSAGES });
    await expect(
      handler.handle('race.seedCandidates', { sessionId: 's-open', lang: 'fr' }, RPC_CTX),
    ).rejects.toMatchObject({ code: -32602, message: 'invalid_params: lang' });

    for (const sid of ['s-arch', 's-side', 's-race', 's-acp', 's-missing']) {
      await expect(
        handler.handle('race.seedCandidates', { sessionId: sid }, RPC_CTX),
      ).rejects.toMatchObject({ code: 4004 });
    }
  });

  it('优先异步冷读封死同步 getMessages 旁路；连续戳漂移或 degraded 抛 5001', async () => {
    const getMessagesSpy = vi.fn(() => LONG_SESSION_MESSAGES);
    let stamp = 'v1';
    let degraded = false;
    const deps = {
      sessions: {
        list: () => [{ id: 's-open', engine: 'codex', archived: false, updatedAt: 100 }],
        getMessages: getMessagesSpy,
        readMessagesStampAsync: vi.fn(async () => stamp),
        readMessagesColdAsync: vi.fn(async () => ({
          messages: LONG_SESSION_MESSAGES,
          stamp,
          resident: false,
          degraded,
        })),
      },
      settings: { get: () => ({ language: 'zh' }) },
    } as unknown as ConstructorParameters<typeof RpcHandler>[0];
    const handler = new RpcHandler(deps);

    const ok = (await handler.handle('race.seedCandidates', { sessionId: 's-open' }, RPC_CTX)) as RemoteRaceSeedCandidatesResult;
    expect(ok.items).toHaveLength(3);
    expect(getMessagesSpy).not.toHaveBeenCalled();

    // degraded 冷读 → 5001 session_messages_degraded
    degraded = true;
    await expect(
      handler.handle('race.seedCandidates', { sessionId: 's-open' }, RPC_CTX),
    ).rejects.toMatchObject({ code: 5001, message: 'session_messages_degraded' });

    // 非 degraded 但连续 3 次戳漂移 → 5001 session_messages_unstable
    degraded = false;
    let tick = 0;
    (deps.sessions as unknown as { readMessagesStampAsync: () => Promise<string> }).readMessagesStampAsync = async () =>
      `drift-${++tick}`;
    await expect(
      handler.handle('race.seedCandidates', { sessionId: 's-open' }, RPC_CTX),
    ).rejects.toMatchObject({ code: 5001, message: 'session_messages_unstable' });
  });
});
