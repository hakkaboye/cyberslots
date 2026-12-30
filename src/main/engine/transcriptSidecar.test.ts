/**
 * transcriptSidecar 与 healLegacyCommandEcho 幂等回归单测。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SubagentTranscriptEntry, UnifiedMessage } from '@shared/types';
import {
  INLINE_DEFERRED_TRANSCRIPT_REF,
  MAX_TERMINAL_PROGRESS_TAIL_LINE_CHARS,
  MAX_TERMINAL_PROGRESS_TAIL_LINES,
  OFFLOAD_TRANSCRIPT_MIN_BYTES,
  copyTranscriptSidecars,
  guardUnoffloadedLargeFields,
  hasOffloadableToolBlobs,
  hasOffloadableTranscript,
  hasSlimmableTerminalProgressTail,
  inspectLargeKnownSubfields,
  inspectUnoffloadedLargeFields,
  logLargeKnownSubfieldsIfNeeded,
  hydrateMessagesTranscriptsAsync,
  hydrateMessagesTranscriptsSync,
  isSafeSessionId,
  isSafeSidecarRef,
  offloadTerminalToolBlobs,
  offloadTerminalToolBlobsAndMerge,
  offloadTerminalTranscripts,
  projectMessagesForDesktop,
  readToolBlobSidecarAsync,
  readToolBlobSidecarSync,
  readTranscriptSidecarAsync,
  readTranscriptSidecarSync,
  rehydrateToolCardForFoldSync,
  slimTerminalProgressTails,
  transcriptSidecarDir,
} from './transcriptSidecar';
import { reconcilePersistedMessages } from './session/sessionPersistenceHelpers';

const dirs: string[] = [];
function mkDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'tx-sidecar-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function largeTranscript(count = 12, chunkLen = 2500): SubagentTranscriptEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    seq: i + 1,
    kind: i % 2 === 0 ? ('think' as const) : ('text' as const),
    text: `HEAD-${i}-` + 'x'.repeat(chunkLen) + `-TAIL-${i}`,
    ts: 1000 + i,
  }));
}

function taskCard(
  id: string,
  status: 'in_progress' | 'completed' | 'failed' | 'canceled',
  transcript: SubagentTranscriptEntry[],
): Extract<UnifiedMessage, { kind: 'tool_call' }> {
  return {
    kind: 'tool_call',
    id,
    turnId: 1,
    toolCallId: `tc-${id}`,
    title: 'subagent task',
    toolKind: 'task',
    toolName: 'task',
    status,
    content: {
      text: 'final summary',
      progress: {
        line: 'done',
        transcript,
      },
    },
    createdAt: 1,
  };
}

describe('transcriptSidecar', () => {
  it('只外置终态且超阈值的大转录；小转录与进行中卡保持内联，侧车逐字节无截断', async () => {
    const dir = mkDir();
    const bigTx = largeTranscript();
    const smallTx: SubagentTranscriptEntry[] = [{ seq: 1, kind: 'text', text: 'tiny', ts: 1 }];
    const activeBig = taskCard('active', 'in_progress', bigTx);
    const smallDone = taskCard('small', 'completed', smallTx);
    const bigDone = taskCard('done', 'completed', bigTx);
    const input: UnifiedMessage[] = [activeBig, smallDone, bigDone];

    expect(hasOffloadableTranscript(input)).toBe(true);
    const res = await offloadTerminalTranscripts(dir, 's1', input);
    expect(res.offloadedCards).toBe(1);
    expect(res.offloadedBytes).toBeGreaterThanOrEqual(OFFLOAD_TRANSCRIPT_MIN_BYTES);

    // 进行中与小卡保持原引用不变
    expect(res.messages[0]).toBe(activeBig);
    expect(res.messages[1]).toBe(smallDone);

    // 终态大卡剥离 transcript 并带 transcriptRef + transcriptCount
    const slim = res.messages[2] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(slim.content?.progress?.transcript).toBeUndefined();
    const ref = slim.content?.progress?.transcriptRef;
    expect(isSafeSidecarRef(ref)).toBe(true);
    expect(slim.content?.progress?.transcriptCount).toBe(bigTx.length);
    expect(res.replacements.get(bigDone)).toBe(slim);

    // 异步/同步回读均与原文逐字节完全一致（零截断）
    const readAsync = await readTranscriptSidecarAsync(dir, 's1', ref!);
    const readSync = readTranscriptSidecarSync(dir, 's1', ref!);
    expect(readAsync).toEqual(bigTx);
    expect(readSync).toEqual(bigTx);

    // 非法路径穿越 ref 一律拒绝
    expect(isSafeSidecarRef('../escape.json')).toBe(false);
    expect(await readTranscriptSidecarAsync(dir, 's1', '../escape.json')).toBeUndefined();
  });

  it('projectMessagesForDesktop 在后台外置前也先剥离终态大转录，保留进行中与小卡', () => {
    const bigTx = largeTranscript();
    const activeBig = taskCard('active', 'in_progress', bigTx);
    const bigDone = taskCard('done', 'completed', bigTx);
    const projected = projectMessagesForDesktop([activeBig, bigDone]);

    expect(projected[0]).toBe(activeBig);
    const slim = projected[1] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(slim.content?.progress?.transcript).toBeUndefined();
    expect(slim.content?.progress?.transcriptRef).toBe(INLINE_DEFERRED_TRANSCRIPT_REF);
    expect(slim.content?.progress?.transcriptCount).toBe(bigTx.length);
  });

  it('copyTranscriptSidecars 物理复制侧车到目标会话，删源目录后子会话仍可读', async () => {
    const dir = mkDir();
    const bigTx = largeTranscript();
    const res = await offloadTerminalTranscripts(dir, 'parent', [taskCard('c1', 'completed', bigTx)]);
    const slim = res.messages[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    const ref = slim.content!.progress!.transcriptRef!;

    await copyTranscriptSidecars(dir, 'parent', 'child', res.messages);
    rmSync(transcriptSidecarDir(dir, 'parent'), { recursive: true, force: true });
    expect(existsSync(transcriptSidecarDir(dir, 'parent'))).toBe(false);

    const fromChild = await readTranscriptSidecarAsync(dir, 'child', ref);
    expect(fromChild).toEqual(bigTx);
  });

  it('rehydrateToolCardForFoldSync 同代次复醒还原侧车，换 runEpoch 时跳过回读', async () => {
    const dir = mkDir();
    const bigTx = largeTranscript();
    const card = taskCard('c1', 'completed', bigTx);
    card.content = { ...card.content, subagent: { runEpoch: 1 } };
    const { messages } = await offloadTerminalTranscripts(dir, 's1', [card]);

    // 换 runEpoch=2 不回读旧侧车
    expect(rehydrateToolCardForFoldSync(dir, 's1', messages, 'tc-c1', 2)).toBe(messages);

    // 同代次复醒还原内联 transcript 并清除 ref/count
    const restored = rehydrateToolCardForFoldSync(dir, 's1', messages, 'tc-c1', 1);
    const restoredCard = restored[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(restoredCard.content?.progress?.transcript).toEqual(bigTx);
    expect(restoredCard.content?.progress?.transcriptRef).toBeUndefined();
    expect(restoredCard.content?.progress?.transcriptCount).toBeUndefined();

    // 选择性同步与异步水合均还原匹配项
    const hydrated = hydrateMessagesTranscriptsSync(dir, 's1', messages, (m) => m.id === 'c1');
    expect((hydrated[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.progress?.transcript).toEqual(bigTx);
    const hydratedAsync = await hydrateMessagesTranscriptsAsync(dir, 's1', messages, (m) => m.id === 'c1');
    expect((hydratedAsync[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.progress?.transcript).toEqual(bigTx);

    // requireWaveAdvance：波次未前进时跳过回读，前进时还原
    const w2Card = {
      ...messages[0]!,
      content: { ...(messages[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content, subagent: { runEpoch: 1, wave: 2 } },
    } as UnifiedMessage;
    expect(rehydrateToolCardForFoldSync(dir, 's1', [w2Card], 'tc-c1', 1, { requireWaveAdvance: 2 })).toEqual([w2Card]);
    expect(rehydrateToolCardForFoldSync(dir, 's1', [w2Card], 'tc-c1', 1, { requireWaveAdvance: 3 })[0]).not.toBe(w2Card);
  });

  it('异常与安全边界：损坏侧车 JSON 返回 undefined、写盘失败保留内联、非法 sessionId 拦截、桌面投影不复用陈旧 ref', async () => {
    const dir = mkDir();
    const bigTx = largeTranscript();

    // 非法 sessionId 拒绝路径穿越
    expect(isSafeSessionId('../evil')).toBe(false);
    expect(isSafeSessionId('a/b')).toBe(false);
    expect(isSafeSessionId('')).toBe(false);
    expect(() => transcriptSidecarDir(dir, '../evil')).toThrow();
    expect(await readTranscriptSidecarAsync(dir, '../evil', '0123456789abcdef0123456789abcdef.json')).toBeUndefined();
    expect(readTranscriptSidecarSync(dir, '../evil', '0123456789abcdef0123456789abcdef.json')).toBeUndefined();

    // 损坏 JSON 侧车不抛错，统一返回 undefined
    const badRef = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json';
    const sidecarDir = transcriptSidecarDir(dir, 's-corrupt');
    mkdirSync(sidecarDir, { recursive: true });
    writeFileSync(join(sidecarDir, badRef), '{broken-json', 'utf8');
    expect(await readTranscriptSidecarAsync(dir, 's-corrupt', badRef)).toBeUndefined();
    expect(readTranscriptSidecarSync(dir, 's-corrupt', badRef)).toBeUndefined();

    // 侧车目录被普通文件占用导致写盘失败时：该卡保留内联、绝不丢数据
    const blockedSession = 's-blocked';
    writeFileSync(transcriptSidecarDir(dir, blockedSession), 'not-a-dir', 'utf8');
    const card = taskCard('c-blocked', 'completed', bigTx);
    const failedRes = await offloadTerminalTranscripts(dir, blockedSession, [card]);
    expect(failedRes.offloadedCards).toBe(0);
    expect(failedRes.messages[0]).toBe(card);
    expect((failedRes.messages[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.progress?.transcript).toEqual(bigTx);

    // 桌面投影对仍带陈旧 transcriptRef 的内联卡始终标 INLINE_DEFERRED_TRANSCRIPT_REF，避免键冲突
    const withStaleRef = taskCard('c-stale', 'completed', bigTx);
    withStaleRef.content!.progress!.transcriptRef = badRef;
    const projected = projectMessagesForDesktop([withStaleRef])[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(projected.content?.progress?.transcriptRef).toBe(INLINE_DEFERRED_TRANSCRIPT_REF);
  });
});

describe('unoffloaded large field inspection', () => {
  const message = (): UnifiedMessage => ({ id: 'm-large', kind: 'text', turnId: 1, text: '', streaming: false, createdAt: 1 });

  it('捕获 1–4 层未知大字段，跳过通用侧车引用且采样节点封顶', () => {
    let payload: Record<string, unknown> = { value: 'x'.repeat(1024 * 1024) };
    for (let index = 0; index < 3; index += 1) payload = { nested: payload };
    const withLarge = Object.assign(message(), { futurePayload: payload });
    const findings = inspectUnoffloadedLargeFields([withLarge]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ messageId: 'm-large', fields: ['futurePayload'], truncated: false });
    expect(findings[0]!.bytes).toBeGreaterThanOrEqual(2 * 1024 * 1024);
    expect(findings[0]!.nodes).toBeLessThanOrEqual(128);

    let malformed: Record<string, unknown> = { value: 'x' };
    for (let index = 0; index < 20; index += 1) malformed = { nested: malformed };
    const deep = inspectUnoffloadedLargeFields([Object.assign(message(), { futurePayload: malformed })], 1);
    expect(deep[0]!.nodes).toBeLessThanOrEqual(128);
    expect(deep[0]!.truncated).toBe(true);

    const externalized = Object.assign(message(), {
      futurePayload: { kind: 'sidecar-blob', ref: 'abcd.json', bytes: 2 * 1024 * 1024 },
    });
    expect(inspectUnoffloadedLargeFields([externalized])).toHaveLength(0);
  });

  it('CS_PERF_STRICT=1 时落盘巡检抛专用预算异常，关闭时不阻断', () => {
    const large = Object.assign(message(), { futurePayload: 'x'.repeat(64 * 1024) });
    vi.stubEnv('CS_PERF_STRICT', '1');
    vi.stubEnv('NODE_ENV', 'development');
    expect(() => guardUnoffloadedLargeFields('s-strict', [large])).toThrow('unoffloaded large field');
    vi.stubEnv('CS_PERF_STRICT', '0');
    expect(() => guardUnoffloadedLargeFields('s-normal', [large])).not.toThrow();
  });

  it('inspectLargeKnownSubfields 对已外置契约字段 diff/text 在 CS_PERF_STRICT=1 下硬阻断，其余字段与关闭态仅告警', () => {
    const bigTool: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      kind: 'tool_call',
      id: 'tc-big',
      turnId: 1,
      toolCallId: 'call-big',
      title: 'write',
      toolKind: 'edit',
      status: 'completed',
      content: { diff: { path: 'a.ts', newText: 'a'.repeat(80 * 1024) }, text: 'small' },
      createdAt: 1,
    };
    const bigTextTool: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...bigTool,
      id: 'tc-big-text',
      content: { text: 't'.repeat(80 * 1024) },
    };
    const bigPatchTool: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...bigTool,
      id: 'tc-big-patch',
      content: { patch: 'p'.repeat(80 * 1024) },
    };
    const bigReplyMsg: Extract<UnifiedMessage, { kind: 'text' }> = {
      kind: 'text',
      id: 'txt-big-reply',
      turnId: 1,
      text: 'r'.repeat(80 * 1024),
      streaming: false,
      createdAt: 2,
    };
    const runningTool: UnifiedMessage = { ...bigTool, id: 'tc-run', status: 'in_progress' };
    const findings = inspectLargeKnownSubfields([bigTool, runningTool]);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.messageId).toBe('tc-big');
    expect(findings[0]!.fields).toContain('content.diff');
    expect(findings[0]!.nodes).toBeLessThanOrEqual(128);
    expect(inspectUnoffloadedLargeFields([bigTool])).toHaveLength(0);

    vi.stubEnv('CS_PERF_STRICT', '1');
    vi.stubEnv('NODE_ENV', 'development');
    expect(() => logLargeKnownSubfieldsIfNeeded('s-strict', [bigTool])).toThrow('unoffloaded known large subfield');
    expect(() => logLargeKnownSubfieldsIfNeeded('s-strict', [bigTextTool])).toThrow('unoffloaded known large subfield');
    expect(() => logLargeKnownSubfieldsIfNeeded('s-strict', [bigPatchTool])).toThrow('unoffloaded known large subfield');
    expect(() => logLargeKnownSubfieldsIfNeeded('s-strict', [bigReplyMsg])).not.toThrow();

    vi.stubEnv('CS_PERF_STRICT', '0');
    expect(() => logLargeKnownSubfieldsIfNeeded('s-normal', [bigTool, bigTextTool, bigPatchTool])).not.toThrow();
  });
  it('offloadTerminalToolBlobs 外置终态大 diff/text（保留 diff.path 与 additions/deletions），支持读写、复制与 IPC 预剥离', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-blob-sidecar-'));
    try {
      const oldText = Array.from({ length: 400 }, (_, i) => `old line ${i}`).join('\n');
      const newText = Array.from({ length: 405 }, (_, i) => `new line ${i}`).join('\n');
      const bigText = 'X'.repeat(12 * 1024);
      const smallText = 'tiny';
      const doneEdit: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
        kind: 'tool_call',
        id: 'e1',
        turnId: 1,
        toolCallId: 'call-e1',
        title: 'edit',
        toolKind: 'edit',
        status: 'completed',
        content: { diff: { path: 'src/big.ts', oldText, newText }, text: bigText },
        createdAt: 1,
      };
      const activeEdit: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
        ...doneEdit,
        id: 'e-live',
        status: 'in_progress',
      };
      const smallCard: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
        ...doneEdit,
        id: 'e-small',
        content: { text: smallText },
      };

      expect(hasOffloadableToolBlobs([activeEdit, smallCard])).toBe(false);
      expect(hasOffloadableToolBlobs([doneEdit])).toBe(true);

      const projected = projectMessagesForDesktop([activeEdit, doneEdit]);
      const pLive = projected[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
      const pDone = projected[1] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
      expect(pLive.content?.diff?.oldText).toBe(oldText);
      expect(pDone.content?.diff?.path).toBe('src/big.ts');
      expect(pDone.content?.diff?.oldText).toBeUndefined();
      expect(pDone.content?.diffRef?.ref).toBe(INLINE_DEFERRED_TRANSCRIPT_REF);
      expect(pDone.content?.text).toBeUndefined();
      expect(pDone.content?.textRef?.ref).toBe(INLINE_DEFERRED_TRANSCRIPT_REF);

      const res = await offloadTerminalToolBlobs(dir, 's-src', [activeEdit, doneEdit, smallCard]);
      expect(res.offloadedCards).toBe(1);
      expect(res.offloadedBytes).toBeGreaterThan(oldText.length + bigText.length);
      const slim = res.messages[1] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
      expect(slim.content?.diff).toEqual({ path: 'src/big.ts' });
      expect(slim.content?.diffRef?.kind).toBe('sidecar-blob');
      expect(slim.content?.text).toBeUndefined();
      expect(slim.content?.textRef?.kind).toBe('sidecar-blob');
      expect(slim.content?.additions).toBeGreaterThan(0);
      expect(slim.content?.deletions).toBeGreaterThan(0);
      expect(hasOffloadableToolBlobs(res.messages)).toBe(false);
      expect(inspectLargeKnownSubfields(res.messages)).toHaveLength(0);

      const diffBack = await readToolBlobSidecarAsync(dir, 's-src', slim.content!.diffRef!.ref);
      const textBack = readToolBlobSidecarSync(dir, 's-src', slim.content!.textRef!.ref);
      expect(diffBack).toEqual({ path: 'src/big.ts', oldText, newText });
      expect(textBack).toBe(bigText);
      expect(await readToolBlobSidecarAsync(dir, 's-src', '../escape.json')).toBeUndefined();

      await copyTranscriptSidecars(dir, 's-src', 's-fork', res.messages);
      expect(await readToolBlobSidecarAsync(dir, 's-fork', slim.content!.diffRef!.ref)).toEqual({
        path: 'src/big.ts',
        oldText,
        newText,
      });
      expect(readToolBlobSidecarSync(dir, 's-fork', slim.content!.textRef!.ref)).toBe(bigText);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('reconcilePersistedMessages · healLegacyCommandEcho 幂等性', () => {
  it('输出正文重复包含与命令同名的首行时，只剥一次并标 commandEchoHealed，二次整理零改动零丢行', () => {
    const cmd = 'echo 0123456789012345678901234'; // 30 字节 + \n = 31 字节
    const msg: UnifiedMessage = {
      kind: 'tool_call',
      id: 'exec-1',
      turnId: 1,
      toolCallId: 'tc-exec-1',
      title: cmd,
      toolKind: 'execute',
      status: 'completed',
      content: {
        command: cmd,
        text: `${cmd}\n${cmd}\n${cmd}\nreal output`,
      },
      createdAt: 1,
    };

    const first = reconcilePersistedMessages([msg]);
    expect(first).not.toEqual([msg]);
    const healed = first[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(healed.content?.text).toBe(`${cmd}\n${cmd}\nreal output`);
    expect(healed.content?.commandEchoHealed).toBe(true);

    // 模拟下次淘汰重载：严禁再剥下一行，且必须返回同一数组引用（不标脏）
    const second = reconcilePersistedMessages(first);
    expect(second).toBe(first);
    expect((second[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.text).toBe(
      `${cmd}\n${cmd}\nreal output`,
    );
  });
});

describe('transcriptSidecar · 历史终态膨胀 progress.tail 瘦身', () => {
  it('将终态卡 200×8KB 的 progress.tail 瘦身至 ≤40 行 × ≤300 字符，且不触碰进行中卡、transcript 与 content.text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-tail-slim-'));
    try {
      const bloatedTail = Array.from({ length: 200 }, (_, i) => `${'x'.repeat(8100)}-line-${i}`);
      const fullResult = 'R'.repeat(4096);
      const terminalCard: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
        kind: 'tool_call',
        id: 'task-bloated',
        turnId: 1,
        toolCallId: 'tc-bloated',
        title: 'Agent',
        toolKind: 'task',
        status: 'failed',
        content: {
          text: fullResult,
          progress: {
            line: 'done',
            tail: bloatedTail,
            transcript: [{ seq: 1, kind: 'text', text: 'lossless-transcript-body', ts: 1 }],
          },
        },
        createdAt: 1,
      };
      const liveCard: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
        ...terminalCard,
        id: 'task-live',
        toolCallId: 'tc-live',
        status: 'in_progress',
      };
      const smallOversizeCard: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
        ...terminalCard,
        id: 'task-small-oversize',
        toolCallId: 'tc-small-oversize',
        content: {
          progress: {
            line: 'done',
            // 单行略超 300 字符但总计 < 8 KiB：不得触发历史快照全量重写
            tail: ['y'.repeat(350)],
          },
        },
      };

      const cjkOver8kCard: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
        ...terminalCard,
        id: 'task-cjk-over-8k',
        toolCallId: 'tc-cjk-over-8k',
        content: {
          progress: {
            line: 'done',
            // 3000 汉字 = 9000 UTF-8 字节（>= 8192），即使 UTF-16 长度 < 8192 也必须命中瘦身
            tail: ['中'.repeat(3000)],
          },
        },
      };

      expect(hasSlimmableTerminalProgressTail([liveCard])).toBe(false);
      expect(hasSlimmableTerminalProgressTail([smallOversizeCard])).toBe(false);
      expect(hasSlimmableTerminalProgressTail([cjkOver8kCard])).toBe(true);
      const slimCjk = slimTerminalProgressTails([cjkOver8kCard]);
      expect(slimCjk.offloadedCards).toBe(1);
      expect(hasSlimmableTerminalProgressTail(slimCjk.messages)).toBe(false);
      expect(hasSlimmableTerminalProgressTail([terminalCard])).toBe(true);

      const projected = projectMessagesForDesktop([liveCard, terminalCard]);
      expect((projected[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.progress?.tail).toHaveLength(200);
      const projTermTail = (projected[1] as Extract<UnifiedMessage, { kind: 'tool_call' }>).content?.progress?.tail ?? [];
      expect(projTermTail.length).toBeLessThanOrEqual(MAX_TERMINAL_PROGRESS_TAIL_LINES);
      expect(projTermTail.every((l) => l.length <= MAX_TERMINAL_PROGRESS_TAIL_LINE_CHARS)).toBe(true);
      expect(projTermTail.at(-1)?.endsWith('-line-199')).toBe(true);

      const merged = await offloadTerminalToolBlobsAndMerge(dir, 's-tail', {
        messages: [liveCard, terminalCard],
        replacements: new Map(),
        offloadedCards: 0,
        offloadedBytes: 0,
      });
      expect(merged.offloadedCards).toBe(1);
      expect(merged.offloadedBytes).toBeGreaterThan(1_500_000);
      const slimCard = merged.messages[1] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
      expect(slimCard.content?.text).toBe(fullResult);
      expect(slimCard.content?.progress?.transcript).toEqual([{ seq: 1, kind: 'text', text: 'lossless-transcript-body', ts: 1 }]);
      expect(hasSlimmableTerminalProgressTail(merged.messages)).toBe(false);
      // 二次运行幂等
      expect(slimTerminalProgressTails(merged.messages).offloadedCards).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
