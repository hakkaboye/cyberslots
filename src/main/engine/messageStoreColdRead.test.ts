import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UnifiedMessage } from '@shared/types';
import { ColdReadAbortedError, ColdReadScheduler } from '../remote/coldReadScheduler';
import { isConnClosedAbort } from '../remote/remoteHeavyReadGate';
import { firstNonEmptyLine, firstTwoNonEmptyLines, oneLineDigest } from '../util/digestText';
import { shouldArmJournalFlushTimer, sweepStaleUndoBackups } from './messageJournalBuffer';
import { MessageMetaIndexStore } from './messageMetaIndex';
import { MessageStore } from './messageStore';
import { isUnsettledToolCall } from './messageUnsettledIndex';
import {
  readSnapshotMessagesStreamingAsync,
  sliceSnapshotWindowAsync,
  STREAMING_CHUNK_BYTES,
} from './messageStoreRecovery';
import { runGuardedHistoricalRecovery } from './session/historicalRecoveryGate';

function mkTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Round 1 regression tests — storage, cold read, meta index, digestText, recovery gate', () => {
  it('ColdReadScheduler.runShared removes aborted flight immediately so next subscriber gets a fresh flight', async () => {
    const scheduler = new ColdReadScheduler(2, 1);
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const p1 = scheduler.runShared(
      's1\0stamp1',
      'background',
      async (signal) => {
        calls += 1;
        if (calls === 1) {
          await firstGate;
          if (signal.aborted) throw new ColdReadAbortedError();
          return 'stale';
        }
        return 'fresh';
      },
      ac1.signal,
    );
    await Promise.resolve();
    ac1.abort();
    await expect(p1).rejects.toBeInstanceOf(ColdReadAbortedError);

    // 底层第一个 task 尚未退出时，第二个订阅者必须起新 flight 而非复用已 aborted 的旧 flight。
    const p2 = scheduler.runShared(
      's1\0stamp1',
      'background',
      async () => {
        calls += 1;
        return 'fresh';
      },
      ac2.signal,
    );
    releaseFirst();
    await expect(p2).resolves.toBe('fresh');
    expect(calls).toBe(2);
    expect(isConnClosedAbort(new ColdReadAbortedError(), ac1.signal)).toBe(true);
    expect(isConnClosedAbort(new ColdReadAbortedError(), ac2.signal)).toBe(false);
  });

  it('MessageMetaIndexStore preserves entries written during preload and flushes deferred pruneOrphans on dispose', async () => {
    const dir = mkTempDir('cs-meta-idx-');
    try {
      const idxPath = join(dir, 'message-meta-index.json');
      const mkEntry = (stamp: string) => ({
        diskFullStamp: stamp,
        snapshotStamp: stamp,
        reconcileVersion: 1,
        reconciledClean: true,
        messageCount: 1,
        hasPlan: false,
        lastValidContextUsed: null,
        hasRaceResultCard: false,
        tailActivities: {},
      });
      writeFileSync(
        idxPath,
        JSON.stringify({
          version: 1,
          entries: { oldOrphan: mkEntry('m1:1'), alive: mkEntry('m2:2') },
        }),
        'utf8',
      );

      const store = new MessageMetaIndexStore(() => dir);
      // 未加载完成时先挂 pruneOrphans（仅含 alive），再写入 newLive，随后立即 dispose。
      store.pruneOrphans(new Set(['alive']));
      store.set('newLive', mkEntry('m3:3'));
      await store.dispose();

      const reloaded = new MessageMetaIndexStore(() => dir);
      await reloaded.preload();
      expect(reloaded.get('alive')).toBeDefined();
      expect(reloaded.get('newLive')).toBeDefined();
      expect(reloaded.get('oldOrphan')).toBeUndefined();
      await reloaded.dispose();

      // 未加载完成时 delete 旧盘条目紧接 dispose，不得丢删除。
      const deleter = new MessageMetaIndexStore(() => dir);
      deleter.delete('alive');
      await deleter.dispose();
      const afterDelete = new MessageMetaIndexStore(() => dir);
      await afterDelete.preload();
      expect(afterDelete.get('alive')).toBeUndefined();
      expect(afterDelete.get('newLive')).toBeDefined();
      await afterDelete.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('digestText collapses >300 whitespace chars without dropping trailing text and handles Unicode whitespace/surrogates', () => {
    const wide = `a${' '.repeat(300)}b\nc`;
    expect(firstTwoNonEmptyLines(wide, 160)).toBe('a b c');
    expect(firstNonEmptyLine(wide, 120)).toBe('a b');
    expect(oneLineDigest('hi\u3000\u00A0there   ', 7)).toBe('hi ther…');
    expect(oneLineDigest('exact   ', 5)).toBe('exact');
    expect(oneLineDigest('a😀b', 2)).toBe('a…');
  });

  it('sliceSnapshotWindowAsync tracks nested array depth, supports long ids (>256B), and returns null on missing beforeId', async () => {
    const dir = mkTempDir('cs-slice-win-');
    try {
      const longId = `m-${'x'.repeat(320)}`;
      const msgs: UnifiedMessage[] = [
        {
          kind: 'tool_call',
          id: 'm-1',
          turnId: 1,
          toolCallId: 'tc-1',
          title: 'nested',
          toolKind: 'edit',
          status: 'completed',
          locations: ['a.ts', 'b.ts'],
          createdAt: 1,
        },
        { kind: 'text', id: longId, turnId: 1, text: 'hello', streaming: false, createdAt: 2 },
      ];
      const file = join(dir, 's1.json');
      writeFileSync(file, JSON.stringify(msgs), 'utf8');

      const hit = await sliceSnapshotWindowAsync(file, { limit: 1, beforeId: longId });
      expect(hit).not.toBeNull();
      expect(hit?.total).toBe(2);
      expect(hit?.items.map((m) => m.id)).toEqual(['m-1']);

      const miss = await sliceSnapshotWindowAsync(file, { limit: 1, beforeId: 'nonexistent-id' });
      expect(miss).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sweepStaleUndoBackups deletes orphan and >7d backups while retaining fresh live backups', async () => {
    const dir = mkTempDir('cs-undo-bak-');
    try {
      const now = Date.now();
      writeFileSync(join(dir, 'orphan.undo-bak.json'), '[]', 'utf8');
      writeFileSync(join(dir, 'stale.undo-bak.json'), '[]', 'utf8');
      writeFileSync(join(dir, 'live.undo-bak.json'), '[]', 'utf8');
      const eightDaysAgo = new Date(now - 8 * 24 * 60 * 60 * 1000);
      utimesSync(join(dir, 'stale.undo-bak.json'), eightDaysAgo, eightDaysAgo);
      const removed = await sweepStaleUndoBackups(dir, new Set(['live', 'stale']), now);
      expect(removed).toBe(2);
      expect(existsSync(join(dir, 'live.undo-bak.json'))).toBe(true);
      expect(existsSync(join(dir, 'stale.undo-bak.json'))).toBe(false);
      expect(existsSync(join(dir, 'orphan.undo-bak.json'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isUnsettledToolCall excludes bgFallbackSettled tool cards', () => {
    expect(
      isUnsettledToolCall({
        kind: 'tool_call',
        id: 'tc-settled',
        turnId: 1,
        toolCallId: 'c1',
        title: 'run',
        toolKind: 'execute',
        status: 'in_progress',
        content: { bgFallbackSettled: true },
        createdAt: 1,
      }),
    ).toBe(false);
    expect(
      isUnsettledToolCall({
        kind: 'tool_call',
        id: 'tc-live',
        turnId: 1,
        toolCallId: 'c2',
        title: 'run',
        toolKind: 'execute',
        status: 'in_progress',
        createdAt: 1,
      }),
    ).toBe(true);
  });

  it('runGuardedHistoricalRecovery checks baselineHash/nextTurnSeq and blocks watermark write when baselineHash is null', async () => {
    let savedWm: unknown;
    const sink = {
      listMerged: vi.fn(async () => []),
      baselineChangedPaths: vi.fn(async () => []),
      noteEdit: vi.fn(),
      noteShellEvidence: vi.fn(() => []),
      getHistoricalRecoveryWatermark: () => ({
        stamp: 'm10:100',
        rev: 1,
        version: 1,
        rootKey: '/repo',
        baselineHash: 'old-hash',
        nextTurnSeq: 2,
      }),
      getHistoricalRecoveryBaseline: () => ({ baselineHash: 'new-hash', nextTurnSeq: 2 }),
      setHistoricalRecoveryWatermark: (_id: string, wm: unknown) => {
        savedWm = wm;
      },
    };
    const store = {
      getHydratedAsync: vi.fn(async () => [] as UnifiedMessage[]),
      isResident: () => true,
      hasUnsettledDiskWrites: () => false,
      diskFullStamp: () => 'm10:100',
      revOfIfResident: () => 1,
    };
    const res = await runGuardedHistoricalRecovery({
      sessionId: 's1',
      root: '/repo',
      store,
      getMessagesFallback: () => [],
      changes: sink,
      isCurrent: () => true,
    });
    expect(res.skippedByWatermark).toBe(false);
    expect(savedWm).toMatchObject({ stamp: 'm10:100', rev: 1, baselineHash: 'new-hash', nextTurnSeq: 2 });

    savedWm = undefined;
    await runGuardedHistoricalRecovery({
      sessionId: 's1',
      root: '/repo',
      store,
      getMessagesFallback: () => [],
      changes: {
        ...sink,
        getHistoricalRecoveryWatermark: () => undefined,
        getHistoricalRecoveryBaseline: () => ({ baselineHash: null, nextTurnSeq: 1 }),
      },
      isCurrent: () => true,
    });
    expect(savedWm).toBeUndefined();
  });

  it('MessageStore evict -> revive + write -> evict preserves all messages via evictGen, and shouldArmJournalFlushTimer blocks flush during journalResetPending', async () => {
    const dir = mkTempDir('cs-evict-gen-');
    try {
      const store = new MessageStore(() => dir);
      const m1: UnifiedMessage = { kind: 'text', id: 'm1', turnId: 1, text: 'first', streaming: false, createdAt: 1 };
      const m2: UnifiedMessage = { kind: 'text', id: 'm2', turnId: 2, text: 'second', streaming: false, createdAt: 2 };
      const origWriteSnapshot = Reflect.get(store, 'writeSnapshot') as (
        sessionId: string,
        messages: UnifiedMessage[],
        meta?: unknown,
      ) => Promise<void>;
      const capturedBatches: string[][] = [];
      let resolveFirstEntered!: () => void;
      const firstWriteEntered = new Promise<void>((resolve) => {
        resolveFirstEntered = resolve;
      });
      let releaseFirstWrite!: () => void;
      const firstWriteGate = new Promise<void>((resolve) => {
        releaseFirstWrite = resolve;
      });
      Reflect.set(
        store,
        'writeSnapshot',
        async (sessionId: string, messages: UnifiedMessage[], meta?: unknown) => {
          capturedBatches.push(messages.map((m) => m.id));
          if (capturedBatches.length === 1) {
            resolveFirstEntered();
            await firstWriteGate;
          }
          return origWriteSnapshot.call(store, sessionId, messages, meta);
        },
      );

      store.append('s-eg', m1);
      const e1 = store.evict('s-eg');
      // 等 Task 1 确实捕获 ['m1'] 并进入 writeSnapshot 后，再复活写入 m2 并发起 evict #2
      await firstWriteEntered;
      expect(capturedBatches).toEqual([['m1']]);
      store.append('s-eg', m2);
      const e2 = store.evict('s-eg');
      releaseFirstWrite();
      await Promise.all([e1, e2]);

      expect(capturedBatches).toEqual([['m1'], ['m1', 'm2']]);
      const onDisk = JSON.parse(readFileSync(join(dir, 's-eg.json'), 'utf8')) as UnifiedMessage[];
      expect(onDisk.map((m) => m.id)).toEqual(['m1', 'm2']);
      expect(store.getHydratedSync('s-eg').map((m) => m.id)).toEqual(['m1', 'm2']);

      expect(shouldArmJournalFlushTimer({ flushTimer: undefined, journalResetPending: false })).toBe(true);
      expect(shouldArmJournalFlushTimer({ flushTimer: undefined, journalResetPending: true })).toBe(false);
      const dummyTimer = setTimeout(() => undefined, 10_000);
      try {
        expect(shouldArmJournalFlushTimer({ flushTimer: dummyTimer, journalResetPending: false })).toBe(false);
      } finally {
        clearTimeout(dummyTimer);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('B2 MessageStore cold digest facade keeps constructor and method arity', () => {
    expect(MessageStore.length).toBe(4);
    expect(MessageStore.prototype.scanColdDigestTailAsync.length).toBe(2);
  });

  it('streamSnapshotMessagesAsync & sliceSnapshotWindowAsync preserve exact 128KiB chunk-boundary escapes & multi-byte UTF-8', async () => {
    const dir = mkTempDir('cs-stream-escape-');
    try {
      const file = join(dir, 'escape-boundary.json');
      const bomBytes = 3; // \uFEFF UTF-8 BOM
      // 精确按序列化后 UTF-8 字节位置构造 5 个跨 128KiB（131072）chunk 边界的夹具：
      // 1) chunk 0 末字节（131071）为奇数反斜杠 '\'，chunk 1 首字节（131072）为 '"'（跨块 \"）
      // 2) chunk 1 末两字节（262142..262143）为偶数反斜杠 '\\'，chunk 2 首字节（262144）为字符串结束 '"'
      // 3) chunk 2 末三字节（393213..393215）为 '\\\'，chunk 3 首字节（393216）为 '"'（跨块 \\\"）
      // 4) 3 字节中文 '中'（e4 b8 ad）跨越 chunk 3/4 边界（524287..524289）
      // 5) 4 字节 emoji '🚀'（f0 9f 9a 80）跨越 chunk 4/5 边界（655358..655361）
      const msgs: UnifiedMessage[] = [];
      const padToOffset = (
        id: string,
        turnId: number,
        createdAt: number,
        targetByteOffset: number,
        beforeSplit: string,
        afterSplit: string,
      ): void => {
        const prefixLen =
          bomBytes +
          Buffer.byteLength(
            msgs.length === 0 ? '[' : `${JSON.stringify(msgs).slice(0, -1)},`,
            'utf8',
          );
        const probe = JSON.stringify({
          kind: 'text',
          id,
          turnId,
          streaming: false,
          createdAt,
          text: '__MARKER__',
        });
        const textPrefixBytes = Buffer.byteLength(probe.slice(0, probe.indexOf('__MARKER__')), 'utf8');
        // 计算 beforeSplit 序列化后的字节长度（去掉首尾引号）
        const beforeJsonBytes = Buffer.byteLength(JSON.stringify(beforeSplit).slice(1, -1), 'utf8');
        const padLen = targetByteOffset - (prefixLen + textPrefixBytes + beforeJsonBytes);
        expect(padLen).toBeGreaterThan(0);
        msgs.push({
          kind: 'text',
          id,
          turnId,
          streaming: false,
          createdAt,
          text: `${'a'.repeat(padLen)}${beforeSplit}${afterSplit}`,
        });
      };

      // 1) 131072: 131071 = '\' (0x5c), 131072 = '"' (0x22) -> JSON 里是 '\"'，对应字符串里单个 '"'
      //    注意 JSON.stringify('"') = '\"'，故 beforeSplit=''、afterSplit='"' 时反斜杠落在 pad 后、引号在 +1；
      //    要让 '\' 在 131071、'"' 在 131072，令 targetByteOffset = 131071 放 '"' 的起始位置即可！
      padToOffset('m-odd-quote', 1, 1, STREAMING_CHUNK_BYTES - 1, '', '"after-odd-esc}not-end{');
      // 2) 262144: 262142..262143 = '\\' (0x5c 0x5c), 262144 = closing '"' (0x22)
      padToOffset('m-even-close', 1, 2, STREAMING_CHUNK_BYTES * 2, '\\', '');
      // 3) 393216: 393213..393215 = '\\\' (0x5c 0x5c 0x5c), 393216 = '"' (0x22) -> 字符串里的 '\"' 序列化为 '\\\"'
      padToOffset('m-triple-esc', 1, 3, STREAMING_CHUNK_BYTES * 3 - 3, '', '\\"after-triple}brace');
      // 4) 524288: 3 字节 '中' (e4 b8 ad) 起始于 524287（1 字节在 chunk 3，2 字节在 chunk 4）
      padToOffset('m-utf8-cjk', 2, 4, STREAMING_CHUNK_BYTES * 4 - 1, '', '中文边界');
      // 5) 655360: 4 字节 '🚀' (f0 9f 9a 80) 起始于 655358（2 字节在 chunk 4，2 字节在 chunk 5）
      padToOffset('m-utf8-emoji', 2, 5, STREAMING_CHUNK_BYTES * 5 - 2, '', '🚀emoji边界');

      const rawBuf = Buffer.from(`\uFEFF${JSON.stringify(msgs)}`, 'utf8');
      writeFileSync(file, rawBuf);

      // 硬断言每个 chunk 边界的真实字节，杜绝夹具偏位导致伪覆盖
      expect(rawBuf[STREAMING_CHUNK_BYTES - 1]).toBe(0x5c);
      expect(rawBuf[STREAMING_CHUNK_BYTES]).toBe(0x22);
      expect(rawBuf[STREAMING_CHUNK_BYTES * 2 - 2]).toBe(0x5c);
      expect(rawBuf[STREAMING_CHUNK_BYTES * 2 - 1]).toBe(0x5c);
      expect(rawBuf[STREAMING_CHUNK_BYTES * 2]).toBe(0x22);
      expect(rawBuf[STREAMING_CHUNK_BYTES * 3 - 3]).toBe(0x5c);
      expect(rawBuf[STREAMING_CHUNK_BYTES * 3 - 2]).toBe(0x5c);
      expect(rawBuf[STREAMING_CHUNK_BYTES * 3 - 1]).toBe(0x5c);
      expect(rawBuf[STREAMING_CHUNK_BYTES * 3]).toBe(0x22);
      expect(rawBuf.subarray(STREAMING_CHUNK_BYTES * 4 - 1, STREAMING_CHUNK_BYTES * 4 + 2)).toEqual(
        Buffer.from('中', 'utf8'),
      );
      expect(rawBuf.subarray(STREAMING_CHUNK_BYTES * 5 - 2, STREAMING_CHUNK_BYTES * 5 + 2)).toEqual(
        Buffer.from('🚀', 'utf8'),
      );

      const streamed = await readSnapshotMessagesStreamingAsync(file);
      expect(streamed.snapshotCorrupt).toBe(false);
      expect(streamed.messages).toEqual(msgs);

      const sliced = await sliceSnapshotWindowAsync(file, {
        offset: 0,
        limit: 2,
        refreshIds: ['m-odd-quote', 'm-even-close', 'm-triple-esc'],
      });
      expect(sliced).not.toBeNull();
      expect(sliced!.total).toBe(5);
      expect(sliced!.items).toEqual([msgs[3], msgs[4]]);
      expect(sliced!.refreshed).toEqual([msgs[0], msgs[1], msgs[2]]);

      // 截断损坏 JSON 仍严格返回 snapshotCorrupt: true
      const corruptFile = join(dir, 'corrupt.json');
      writeFileSync(corruptFile, JSON.stringify(msgs).slice(0, -10), 'utf8');
      const corruptRes = await readSnapshotMessagesStreamingAsync(corruptFile);
      expect(corruptRes.snapshotCorrupt).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
