import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { USER_IMAGE_RETURN_MAX_BYTES } from './attachmentStore';
import { sessionGetMessagesTail, sessionGetUserImages, type RpcSessionReadHost } from './rpcSessionReadHandlers';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rpc-user-images-'));
  dirs.push(dir);
  return dir;
}

function makeMeta(id = 's1'): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: 'T',
    cwd: '',
    chatMode: 'chat',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  } as SessionMeta;
}

function makeHost(sessions: Record<string, unknown>): RpcSessionReadHost {
  return {
    deps: {
      sessions,
      settings: { get: () => ({ language: 'zh' }) },
      service: {},
    },
    digestCache: new Map(),
    hydrateEngineCatalog: vi.fn(async () => undefined),
  } as unknown as RpcSessionReadHost;
}

describe('sessionGetUserImages', () => {
  it('优先走异步 readMessagesColdAsync，不触发同步 getMessages，且只返回白名单上限内文件', async () => {
    const dir = makeDir();
    const okPng = join(dir, 'ok.png');
    const hugePng = join(dir, 'huge.png');
    const bmpFile = join(dir, 'bad.bmp');
    const missingPng = join(dir, 'missing.png');
    const folderPng = join(dir, 'dir.png');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(okPng, pngBytes);
    writeFileSync(hugePng, Buffer.alloc(USER_IMAGE_RETURN_MAX_BYTES + 1, 0x01));
    writeFileSync(bmpFile, pngBytes);
    mkdirSync(folderPng);

    const messages: UnifiedMessage[] = [
      {
        id: 'm1',
        kind: 'user',
        text: 'hi',
        createdAt: 1,
        turnId: 1,
        attachments: [okPng, hugePng, bmpFile, missingPng, folderPng],
      },
      {
        id: 'm2',
        kind: 'user',
        text: 'empty',
        createdAt: 2,
        turnId: 2,
        attachments: [missingPng],
      },
    ];

    const getMessages = vi.fn(() => messages);
    const readMessagesColdAsync = vi.fn(async () => ({ messages, degraded: false }));
    const host = makeHost({
      list: () => [makeMeta()],
      getMessages,
      readMessagesColdAsync,
    });

    const result = await sessionGetUserImages(host, { sessionId: 's1', messageIds: ['m1', 'm2'] });
    expect(readMessagesColdAsync).toHaveBeenCalledWith('s1');
    expect(getMessages).not.toHaveBeenCalled();
    expect(Object.keys(result)).toEqual(['m1']);
    expect(result.m1).toEqual([`data:image/png;base64,${pngBytes.toString('base64')}`]);
  });

  it('无 readMessagesColdAsync 时回落 getMessages；空列表短路且超 100 条拒绝', async () => {
    const dir = makeDir();
    const okJpg = join(dir, 'ok.jpg');
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff]);
    writeFileSync(okJpg, jpgBytes);
    const getMessages = vi.fn((): UnifiedMessage[] => [
      { id: 'u1', kind: 'user', text: '', createdAt: 1, turnId: 1, attachments: [okJpg] },
    ]);
    const host = makeHost({ list: () => [makeMeta()], getMessages });

    expect(await sessionGetUserImages(host, { sessionId: 's1', messageIds: [] })).toEqual({});
    expect(getMessages).not.toHaveBeenCalled();

    const tooMany = Array.from({ length: 101 }, (_, i) => `m${i}`);
    await expect(sessionGetUserImages(host, { sessionId: 's1', messageIds: tooMany })).rejects.toMatchObject({
      code: -32602,
    });

    const out = await sessionGetUserImages(host, { sessionId: 's1', messageIds: ['u1'] });
    expect(getMessages).toHaveBeenCalledTimes(1);
    expect(out.u1).toEqual([`data:image/jpeg;base64,${jpgBytes.toString('base64')}`]);
  });
});

describe('sessionGetMessagesTail — 异步冷读 + refreshIds 透传与 3 次戳漂移守卫（契约 863）', () => {
  it('经 readMessagesColdAsync 透传 refreshed 且不触发同步 getMessages', async () => {
    const messages: UnifiedMessage[] = [
      {
        kind: 'tool_call',
        id: 'tc-old',
        turnId: 1,
        toolCallId: 'c1',
        title: 'Subagent',
        toolKind: 'other',
        toolName: 'invoke_subagent',
        status: 'completed',
        createdAt: 1,
        content: { subagent: { name: 'A' }, progress: { line: 'done' } },
      } as UnifiedMessage,
      { kind: 'text', id: 'm2', turnId: 2, text: 'a', streaming: false, createdAt: 2 },
      { kind: 'text', id: 'm3', turnId: 2, text: 'b', streaming: false, createdAt: 3 },
      { kind: 'text', id: 'm4', turnId: 2, text: 'c', streaming: false, createdAt: 4 },
    ];
    const getMessages = vi.fn(() => messages);
    const readMessagesColdAsync = vi.fn(async () => ({ messages, degraded: false }));
    const host = makeHost({
      list: () => [makeMeta()],
      getMessages,
      readMessagesColdAsync,
      readMessagesStampAsync: vi.fn(async () => 'stamp-1'),
    });

    const out = await sessionGetMessagesTail(host, {
      sessionId: 's1',
      limit: 2,
      refreshIds: ['tc-old'],
      refreshSettledOnly: true,
    });
    expect(getMessages).not.toHaveBeenCalled();
    expect(out.items.map((m) => m.id)).toEqual(['m3', 'm4']);
    expect(out.refreshed?.map((m) => m.id)).toEqual(['tc-old']);
  });

  it('连续 3 次消息戳漂移仍严格抛 5001 session_messages_unstable', async () => {
    let tick = 0;
    const host = makeHost({
      list: () => [makeMeta()],
      getMessages: vi.fn(() => []),
      readMessagesColdAsync: vi.fn(async () => ({ messages: [], degraded: false })),
      readMessagesStampAsync: vi.fn(async () => `drift-${++tick}`),
    });

    await expect(
      sessionGetMessagesTail(host, { sessionId: 's1', limit: 3, refreshIds: ['tc-old'] }),
    ).rejects.toMatchObject({ code: 5001, message: 'session_messages_unstable' });
  });
});
