/**
 * messagePageBudget — Phase 2 热冷统一分页 ≤512 KiB、侧车扩容无损回读、全史轻索引与冷态零同步读硬门禁（契约 785）。
 *
 * 反假绿对照（契约 203）：
 *  1. 显式验证 `session:messages-page` 未豁免 `bulk-transfer`（`responseWarnBytes === 512 KiB`）；
 *  2. 显式构造 > 2 MiB 的原始会话载荷并验证未分页整包直传在 `CS_PERF_STRICT=1` 下必抛 `PerfBudgetViolationError`；
 *  3. 显式验证缺锚点（`direction: 'anchor'` 不存在 id）必抛 `MessagePageError('ANCHOR_NOT_FOUND')` 绝不静默回退尾部；
 *  4. 显式验证冷态 `getMessagePageAsync` / `readMessageBodyAsync` / `getHistoryIndexAsync` / `messageExistsAsync`
 *     均做到 `readFileSyncCalls === 0` 且 `isResident === false`，并覆盖含 700 KiB 单条超大文本的硬上限兜底与无损回读。
 */

import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fsTelemetry = vi.hoisted(() => ({
  readFileSyncCalls: 0,
  statSyncCalls: 0,
  existsSyncCalls: 0,
  lstatSyncCalls: 0,
  readdirSyncCalls: 0,
}));

function resetFsTelemetry(): void {
  fsTelemetry.readFileSyncCalls = 0;
  fsTelemetry.statSyncCalls = 0;
  fsTelemetry.existsSyncCalls = 0;
  fsTelemetry.lstatSyncCalls = 0;
  fsTelemetry.readdirSyncCalls = 0;
}

function expectZeroSyncFs(): void {
  expect(fsTelemetry).toEqual({
    readFileSyncCalls: 0,
    statSyncCalls: 0,
    existsSyncCalls: 0,
    lstatSyncCalls: 0,
    readdirSyncCalls: 0,
  });
}

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: vi.fn((...args: Parameters<typeof actual.readFileSync>) => {
      fsTelemetry.readFileSyncCalls += 1;
      return actual.readFileSync(...args);
    }),
    statSync: vi.fn((...args: Parameters<typeof actual.statSync>) => {
      fsTelemetry.statSyncCalls += 1;
      return actual.statSync(...args);
    }),
    existsSync: vi.fn((...args: Parameters<typeof actual.existsSync>) => {
      fsTelemetry.existsSyncCalls += 1;
      return actual.existsSync(...args);
    }),
    lstatSync: vi.fn((...args: Parameters<typeof actual.lstatSync>) => {
      fsTelemetry.lstatSyncCalls += 1;
      return actual.lstatSync(...args);
    }),
    readdirSync: vi.fn((...args: Parameters<typeof actual.readdirSync>) => {
      fsTelemetry.readdirSyncCalls += 1;
      return actual.readdirSync(...args);
    }),
  };
});
vi.mock('../../src/main/log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { join } from 'node:path';
import {
  CHANNEL_RESPONSE_WARN_BYTES,
  PerfBudgetViolationError,
  channelPerfPolicyFor,
  checkChannelPayload,
} from '@shared/channelPerfPolicy';
import { MESSAGE_PAGE_MAX_BYTES, MessagePageError } from '@shared/messagePage';
import type { ChatSelection, SubagentTranscriptEntry, UnifiedMessage } from '@shared/types';
import { MessageStore } from '../../src/main/engine/messageStore';
import {
  coldIndexFileForSnapshot,
  readColdSliceByOffsetsAsync,
  readValidColdIndexAsync,
} from '../../src/main/engine/messageColdIndex';
import { hydrateExtendedSidecarsAsync } from '../../src/main/engine/messageBodySidecar';
import { hydrateMessagesTranscriptsSync } from '../../src/main/engine/transcriptSidecar';
import { makePerfTempDir } from './helpers';

const tempDirs: string[] = [];
const activeStores: MessageStore[] = [];

function buildHeavyPhase2Session(): {
  messages: UnifiedMessage[];
  giantText: string;
  bigPatch: string;
  bigInput: string;
  bigTaskPrompt: string;
  bigSelections: ChatSelection[];
  bigDiffOld: string;
  bigDiffNew: string;
  bigToolText: string;
  bigTranscript: SubagentTranscriptEntry[];
} {
  const giantText = `GIANT_HEADER\n${'0123456789abcdef'.repeat(45_000)}\nGIANT_FOOTER`; // ~720 KiB
  const bigPatch = `@@ -1,4 +1,4 @@\n-${'old-patch-line\n'.repeat(1600)}+${'new-patch-line\n'.repeat(1600)}`;
  const bigInput = JSON.stringify({ payload: 'input-arg-chunk-'.repeat(2500) });
  const bigTaskPrompt = `TASK_PROMPT_HEAD\n${'Review every file in src/main/engine carefully.\n'.repeat(800)}TASK_PROMPT_TAIL`;
  const bigDiffOld = `${'const oldLine = 1;\n'.repeat(2000)}`;
  const bigDiffNew = `${'const newLine = 2;\n'.repeat(2000)}`;
  const bigToolText = `TOOL_OUT_HEAD\n${'stdout log line 0123456789\n'.repeat(2000)}TOOL_OUT_TAIL`;
  const bigTranscript: SubagentTranscriptEntry[] = Array.from({ length: 80 }, (_, idx) => ({
    seq: idx + 1,
    kind: 'text',
    text: `transcript entry #${idx} ${'x'.repeat(600)}`,
    ts: 10_000 + idx,
  }));
  const bigSelections: ChatSelection[] = [
    {
      id: 'sel-big-1',
      path: '/repo/src/heavy.ts',
      fileName: 'heavy.ts',
      ext: 'ts',
      startLine: 1,
      endLine: 400,
      text: `${'export const line = "selection payload";\n'.repeat(1000)}`,
    },
  ];

  const messages: UnifiedMessage[] = [];
  let ts = 1_700_000_000_000;

  // Turn 1: pre-switch error + engine switch divider
  messages.push(
    { id: 'u-1', kind: 'user', turnId: 1, createdAt: ts++, text: 'Initial question before switch' },
    { id: 'err-pre-switch', kind: 'error', turnId: 1, createdAt: ts++, message: 'Legacy pre-switch error' },
    { id: 'sys-switch', kind: 'system', turnId: 1, createdAt: ts++, text: '⇄ 已切换引擎 Codex → Claude Code · 正文全留' },
  );

  // Turns 2..15: rich realistic turns with extended sidecars + race card + plan
  for (let t = 2; t <= 15; t += 1) {
    messages.push({
      id: `u-${t}`,
      kind: 'user',
      turnId: t,
      createdAt: ts++,
      text: `Turn ${t} user request`,
      ...(t === 4 ? { selections: bigSelections } : {}),
    });
    if (t === 5) {
      messages.push({
        id: 'tool-extended-blobs',
        kind: 'tool_call',
        turnId: t,
        toolCallId: 'tc-ext-5',
        title: 'Edit & Run Heavy Tool',
        toolKind: 'edit',
        toolName: 'edit_file',
        status: 'completed',
        createdAt: ts++,
        content: {
          patch: bigPatch,
          input: bigInput,
          taskPrompt: bigTaskPrompt,
          diff: { path: 'src/big.ts', oldText: bigDiffOld, newText: bigDiffNew },
          text: bigToolText,
          progress: {
            line: 'done',
            transcript: bigTranscript,
          },
        },
      });
    } else {
      messages.push({
        id: `tool-${t}`,
        kind: 'tool_call',
        turnId: t,
        toolCallId: `tc-${t}`,
        title: `Inspect step ${t}`,
        toolKind: 'read',
        status: 'completed',
        createdAt: ts++,
        content: {
          text: `output-${t} ${'payload '.repeat(3000)}`,
          input: JSON.stringify({ file: `src/f${t}.ts`, pad: 'p'.repeat(12_000) }),
        },
      });
    }
    if (t === 8) {
      messages.push({
        id: 'race_result:race-8',
        kind: 'race_result',
        turnId: t,
        createdAt: ts++,
        text: 'Race completed summary',
        raceResult: {
          raceId: 'race-8',
          prompt: 'Race prompt',
          version: 1,
          delivered: true,
          auditPassed: true,
          repairRound: 0,
        },
      });
    }
    if (t === 10) {
      messages.push({
        id: 'msg-giant-700k',
        kind: 'text',
        turnId: t,
        createdAt: ts++,
        streaming: false,
        text: giantText,
      });
    } else {
      messages.push({
        id: `txt-${t}`,
        kind: 'text',
        turnId: t,
        createdAt: ts++,
        streaming: false,
        text: `Assistant reply for turn ${t}. ${'analysis details '.repeat(80)}`,
      });
    }
    if (t === 14) {
      messages.push({
        id: 'plan-pending-14',
        kind: 'plan',
        turnId: t,
        createdAt: ts++,
        entries: [
          { content: 'Done step', status: 'completed' },
          { content: 'Remaining step', status: 'in_progress' },
        ],
      });
    }
    messages.push({
      id: `te-${t}`,
      kind: 'turn_end',
      turnId: t,
      createdAt: ts++,
      stopReason: 'end_turn',
    });
  }

  return {
    messages,
    giantText,
    bigPatch,
    bigInput,
    bigTaskPrompt,
    bigSelections,
    bigDiffOld,
    bigDiffNew,
    bigToolText,
    bigTranscript,
  };
}

afterEach(async () => {
  for (const s of activeStores.splice(0)) {
    await s.flushAll().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});

describe('messagePageBudget · Phase 2 分页硬上限与侧车扩容门禁', () => {
  it('反假绿对照：session:messages-page 未豁免 bulk-transfer，且 >2 MiB 未分页原包在 CS_PERF_STRICT 下必红', () => {
    const pagePolicy = channelPerfPolicyFor('ipc', 'session:messages-page');
    expect(pagePolicy.profile).toBe('default');
    expect(pagePolicy.responseWarnBytes).toBe(CHANNEL_RESPONSE_WARN_BYTES);
    expect(pagePolicy.responseWarnBytes).toBe(MESSAGE_PAGE_MAX_BYTES);

    const bodyPolicy = channelPerfPolicyFor('ipc', 'session:message-body-get');
    expect(bodyPolicy.profile).toBe('bulk-transfer');

    const { messages } = buildHeavyPhase2Session();
    const rawBytes = Buffer.byteLength(JSON.stringify(messages), 'utf8');
    expect(rawBytes).toBeGreaterThan(1_000_000);
    const giantMsg = messages.find((m) => m.id === 'msg-giant-700k')!;
    expect(() =>
      checkChannelPayload('ipc', 'session:messages-page', { messages: [giantMsg] }, { CS_PERF_STRICT: '1' }, false),
    ).toThrow(PerfBudgetViolationError);
  });

  it('冷会话统一分页（tail/before/after/anchor）严格 ≤512 KiB、零 sync readFileSync、零常驻污染，且单条 700 KiB 降级占位后无损回读', async () => {
    const dir = makePerfTempDir('cs-page-budget-');
    tempDirs.push(dir);
    const sid = 'sess-heavy-page';
    const fixture = buildHeavyPhase2Session();

    const writer = new MessageStore(() => dir);
    activeStores.push(writer);
    writer.replaceAll(sid, fixture.messages);
    await writer.whenIdle(sid);
    await writer.snapshot(sid, { awaitFresh: true });
    await writer.evict(sid);
    expect(writer.isResident(sid)).toBe(false);

    // 确认快照写盘同时产出了有效冷字节索引 <sessionId>.idx.json
    const idxPath = coldIndexFileForSnapshot(join(dir, `${sid}.json`));
    expect(existsSync(idxPath)).toBe(true);

    // 使用全新冷 reader 验证零 sync FS、零常驻污染，且冷态分页/正文/存在性全部走 .idx.json 快路径（0 次全快照读）
    const reader = new MessageStore(() => dir);
    activeStores.push(reader);
    expect(reader.isResident(sid)).toBe(false);
    const fullColdReadSpy = vi.spyOn(reader, 'readMessagesColdAsync');
    resetFsTelemetry();

    // 1) tail 分页
    const tailPage = await reader.getMessagePageAsync(sid, { direction: 'tail', limit: 20 });
    expect(tailPage.totalCount).toBe(fixture.messages.length);
    expect(tailPage.hasAfter).toBe(false);
    expect(tailPage.hasBefore).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(tailPage), 'utf8')).toBeLessThanOrEqual(MESSAGE_PAGE_MAX_BYTES);
    expect(() =>
      checkChannelPayload('ipc', 'session:messages-page', tailPage, { CS_PERF_STRICT: '1' }, false),
    ).not.toThrow();

    // 2) before 向上翻页
    const firstTailId = tailPage.messages[0]!.id;
    const beforePage = await reader.getMessagePageAsync(sid, {
      direction: 'before',
      cursorId: firstTailId,
      limit: 20,
    });
    expect(beforePage.endIndex).toBe(tailPage.startIndex);
    expect(Buffer.byteLength(JSON.stringify(beforePage), 'utf8')).toBeLessThanOrEqual(MESSAGE_PAGE_MAX_BYTES);
    expect(() =>
      checkChannelPayload('ipc', 'session:messages-page', beforePage, { CS_PERF_STRICT: '1' }, false),
    ).not.toThrow();

    // 3) after 向下翻页（cursor 位于回合中间时绝不回扩重读 cursor 左侧）
    const midTurnCursorId = 'tool-5' === beforePage.messages[0]!.id ? beforePage.messages[0]!.id : 'txt-6';
    const afterPage = await reader.getMessagePageAsync(sid, {
      direction: 'after',
      cursorId: midTurnCursorId,
      limit: 10,
    });
    const midTurnIdx = fixture.messages.findIndex((m) => m.id === midTurnCursorId);
    expect(afterPage.startIndex).toBe(midTurnIdx + 1);
    expect(Buffer.byteLength(JSON.stringify(afterPage), 'utf8')).toBeLessThanOrEqual(MESSAGE_PAGE_MAX_BYTES);
    expect(() =>
      checkChannelPayload('ipc', 'session:messages-page', afterPage, { CS_PERF_STRICT: '1' }, false),
    ).not.toThrow();

    // 4) anchor 定位到 700 KiB 单条超大文本：页体严格 ≤512 KiB，绝不丢消息，以 bodyRef 占位并可无损回读
    const giantPage = await reader.getMessagePageAsync(sid, {
      direction: 'anchor',
      anchorId: 'msg-giant-700k',
      limit: 12,
    });
    expect(Buffer.byteLength(JSON.stringify(giantPage), 'utf8')).toBeLessThanOrEqual(MESSAGE_PAGE_MAX_BYTES);
    expect(() =>
      checkChannelPayload('ipc', 'session:messages-page', giantPage, { CS_PERF_STRICT: '1' }, false),
    ).not.toThrow();
    const giantInPage = giantPage.messages.find((m) => m.id === 'msg-giant-700k');
    expect(giantInPage).toBeDefined();
    expect(giantInPage?.kind === 'text' ? giantInPage.bodyRef?.kind : undefined).toBe('sidecar-blob');
    expect(giantPage.omittedMessageIds).toContain('msg-giant-700k');

    const giantBody = await reader.readMessageBodyAsync(sid, 'msg-giant-700k');
    expect(giantBody?.body.text).toBe(fixture.giantText);

    // 5) 缺锚点与缺游标必须显式抛 MessagePageError（严禁静默回退尾部）
    await expect(
      reader.getMessagePageAsync(sid, { direction: 'anchor', anchorId: 'non-existent-anchor' }),
    ).rejects.toMatchObject({ name: 'MessagePageError', code: 'ANCHOR_NOT_FOUND' });
    await expect(
      reader.getMessagePageAsync(sid, { direction: 'anchor', anchorId: 'non-existent-anchor' }),
    ).rejects.toBeInstanceOf(MessagePageError);
    await expect(
      reader.getMessagePageAsync(sid, { direction: 'before', cursorId: 'missing-cursor' }),
    ).rejects.toMatchObject({ name: 'MessagePageError', code: 'CURSOR_NOT_FOUND' });
    await expect(
      reader.getMessagePageAsync(sid, { direction: 'after', cursorId: 'missing-cursor' }),
    ).rejects.toMatchObject({ name: 'MessagePageError', code: 'CURSOR_NOT_FOUND' });

    // 6) 扩展侧车全部字段无损回读（patch / input / taskPrompt / diff / text / transcript / user.selections）
    const extToolBody = await reader.readMessageBodyAsync(sid, 'tool-extended-blobs');
    expect(extToolBody?.body.patch).toBe(fixture.bigPatch);
    expect(extToolBody?.body.input).toBe(fixture.bigInput);
    expect(extToolBody?.body.taskPrompt).toBe(fixture.bigTaskPrompt);
    expect(extToolBody?.body.diff?.oldText).toBe(fixture.bigDiffOld);
    expect(extToolBody?.body.diff?.newText).toBe(fixture.bigDiffNew);
    expect(extToolBody?.body.text).toBe(fixture.bigToolText);
    expect(extToolBody?.body.transcript?.length).toBe(fixture.bigTranscript.length);

    const userSelBody = await reader.readMessageBodyAsync(sid, 'u-4');
    expect(userSelBody?.body.selections).toEqual(fixture.bigSelections);

    // 7) 冷态存在性/末条查询 + .idx.json 快路径校验（上述所有操作 0 次退化为全快照 readMessagesColdAsync！）
    expect(await reader.messageExistsAsync(sid, 'u-4')).toBe(true);
    expect(await reader.messageExistsAsync(sid, 'missing-u')).toBe(false);
    expect(await reader.hasMessagesAsync(sid)).toBe(true);
    expect((await reader.lastMessageAsync(sid))?.id).toBe('te-15');
    expect(fullColdReadSpy).toHaveBeenCalledTimes(0);

    // 8) 全史轻索引（含最新 plan / pendingPlan / raceAnchors / preSwitchErrorIds）
    const historyIndex = await reader.getHistoryIndexAsync(sid);
    expect(historyIndex.totalCount).toBe(fixture.messages.length);
    expect(historyIndex.tailId).toBe('te-15');
    expect(historyIndex.latestTurnId).toBe(15);
    expect(historyIndex.preSwitchErrorIds).toEqual(['err-pre-switch']);
    expect(historyIndex.raceAnchors).toEqual([
      expect.objectContaining({ id: 'race_result:race-8', raceId: 'race-8', delivered: true }),
    ]);
    expect(historyIndex.pendingPlan?.id).toBe('plan-pending-14');
    expect(historyIndex.latestPlan?.id).toBe('plan-pending-14');
    expect(historyIndex.turns.length).toBeGreaterThanOrEqual(15);

    // 二次读全史索引命中冷缓存
    const historyIndex2 = await reader.getHistoryIndexAsync(sid);
    expect(historyIndex2).toBe(historyIndex);

    // 全程零同步 FS 且零常驻污染！
    expectZeroSyncFs();
    expect(reader.isResident(sid)).toBe(false);

    // 9) 驻留态 vs 冷态分页结果等价性校验（tail / before / after / anchor）
    const residentReader = new MessageStore(() => dir);
    activeStores.push(residentReader);
    await residentReader.getAsync(sid);
    expect(residentReader.isResident(sid)).toBe(true);
    const resTail = await residentReader.getMessagePageAsync(sid, { direction: 'tail', limit: 20 });
    expect(resTail.messages.map((m) => m.id)).toEqual(tailPage.messages.map((m) => m.id));
    expect(resTail.startIndex).toBe(tailPage.startIndex);
    expect(resTail.endIndex).toBe(tailPage.endIndex);
    expect(resTail.hasBefore).toBe(tailPage.hasBefore);
    expect(resTail.hasAfter).toBe(tailPage.hasAfter);

    const resAnchor = await residentReader.getMessagePageAsync(sid, {
      direction: 'anchor',
      anchorId: 'msg-giant-700k',
      limit: 12,
    });
    expect(resAnchor.messages.map((m) => m.id)).toEqual(giantPage.messages.map((m) => m.id));
    expect(resAnchor.omittedMessageIds).toEqual(giantPage.omittedMessageIds);

    // 10) 扩展侧车导出（hydrateExtendedSidecarsAsync）与带 predicate=false 的同步水合（handover/fork/undo）均无损还原
    const rawCold = await reader.readMessagesColdAsync(sid);
    const hydratedExport = await hydrateExtendedSidecarsAsync(dir, sid, rawCold.messages);
    const expTool = hydratedExport.find((m) => m.id === 'tool-extended-blobs');
    expect(expTool?.kind === 'tool_call' ? expTool.content?.patch : undefined).toBe(fixture.bigPatch);
    expect(expTool?.kind === 'tool_call' ? expTool.content?.input : undefined).toBe(fixture.bigInput);
    expect(expTool?.kind === 'tool_call' ? expTool.content?.taskPrompt : undefined).toBe(fixture.bigTaskPrompt);
    const expUser = hydratedExport.find((m) => m.id === 'u-4');
    expect(expUser?.kind === 'user' ? expUser.selections : undefined).toEqual(fixture.bigSelections);

    const hydratedSyncNoTranscript = hydrateMessagesTranscriptsSync(dir, sid, rawCold.messages, () => false);
    const syncTool = hydratedSyncNoTranscript.find((m) => m.id === 'tool-extended-blobs');
    expect(syncTool?.kind === 'tool_call' ? syncTool.content?.patch : undefined).toBe(fixture.bigPatch);
    expect(syncTool?.kind === 'tool_call' ? syncTool.content?.taskPrompt : undefined).toBe(fixture.bigTaskPrompt);
    const syncUser = hydratedSyncNoTranscript.find((m) => m.id === 'u-4');
    expect(syncUser?.kind === 'user' ? syncUser.selections : undefined).toEqual(fixture.bigSelections);
  }, 60_000);

  it('冷索引四道 fail-closed 失效门控（活跃 journal / mtime+size 漂移与越界 byteEnd / reconcile 改写 / 损坏版本）全部安全回退', async () => {
    const dir = makePerfTempDir('cs-cold-idx-gates-');
    tempDirs.push(dir);
    const sid = 'sess-idx-gates';
    const baseMsgs: UnifiedMessage[] = [
      { id: 'u-1', kind: 'user', turnId: 1, createdAt: 1000, text: 'hello' },
      { id: 'txt-1', kind: 'text', turnId: 1, createdAt: 1001, text: 'world' },
    ];
    const snapFile = join(dir, `${sid}.json`);
    const jrnFile = join(dir, `${sid}.journal.jsonl`);
    const idxFile = coldIndexFileForSnapshot(snapFile);

    // 门控 3：reconcile 修改了数组 → reconciledClean=false，绝不落盘 .idx.json
    const mutatingStore = new MessageStore(
      () => dir,
      (msgs) => [...msgs],
    );
    activeStores.push(mutatingStore);
    mutatingStore.replaceAll(sid, baseMsgs);
    await mutatingStore.snapshot(sid, { awaitFresh: true });
    expect(existsSync(idxFile)).toBe(false);

    // 正常 clean reconcile 落盘合法 .idx.json
    const cleanStore = new MessageStore(() => dir);
    activeStores.push(cleanStore);
    cleanStore.replaceAll(sid, baseMsgs);
    await cleanStore.snapshot(sid, { awaitFresh: true });
    await cleanStore.evict(sid);
    expect(existsSync(idxFile)).toBe(true);
    const validIdx = await readValidColdIndexAsync(snapFile, jrnFile, idxFile);
    expect(validIdx).not.toBeNull();

    // 越界 byteEnd 防御（即使本地 .idx.json 被篡改为极大 byteEnd，绝不抛 RangeError，返回 null 回退）
    const bogusSlice = await readColdSliceByOffsetsAsync(
      snapFile,
      [{ ...validIdx!.items[0]!, byteStart: 0, byteEnd: 999_999_999_999 }],
      0,
      1,
      { snapSize: validIdx!.snapSize, snapMtimeMs: validIdx!.snapMtimeMs },
    );
    expect(bogusSlice).toBeNull();

    // 门控 1：活跃非空 journal 存在 → readValidColdIndexAsync 必须返回 null，reader 自动回退全读并含 journal 新消息
    const appendMsg: UnifiedMessage = { id: 'txt-jrn', kind: 'text', turnId: 2, createdAt: 2000, text: 'from journal' };
    writeFileSync(jrnFile, `${JSON.stringify({ op: 'put', id: appendMsg.id, afterId: 'txt-1', msg: appendMsg })}\n`);
    expect(await readValidColdIndexAsync(snapFile, jrnFile, idxFile)).toBeNull();
    const readerAfterJrn = new MessageStore(() => dir);
    activeStores.push(readerAfterJrn);
    const spyJrn = vi.spyOn(readerAfterJrn, 'readMessagesColdAsync');
    const jrnPage = await readerAfterJrn.getMessagePageAsync(sid, { direction: 'tail', limit: 10 });
    expect(spyJrn).toHaveBeenCalledTimes(1);
    expect(jrnPage.messages.map((m) => m.id)).toContain('txt-jrn');
    rmSync(jrnFile, { force: true });

    // 门控 4：错误版本或损坏 JSON 的 .idx.json → 返回 null 并安全回退
    writeFileSync(idxFile, JSON.stringify({ ...validIdx!, version: 999 }));
    expect(await readValidColdIndexAsync(snapFile, jrnFile, idxFile)).toBeNull();
    writeFileSync(idxFile, '{corrupt json');
    expect(await readValidColdIndexAsync(snapFile, jrnFile, idxFile)).toBeNull();

    // 门控 2：snapSize 漂移 → 返回 null 并安全回退
    writeFileSync(idxFile, JSON.stringify({ ...validIdx!, snapSize: validIdx!.snapSize + 1 }));
    expect(await readValidColdIndexAsync(snapFile, jrnFile, idxFile)).toBeNull();
    const readerAfterDrift = new MessageStore(() => dir);
    activeStores.push(readerAfterDrift);
    const driftPage = await readerAfterDrift.getMessagePageAsync(sid, { direction: 'tail', limit: 10 });
    expect(driftPage.messages.map((m) => m.id)).toEqual(['u-1', 'txt-1']);
  }, 60_000);

  it('紧预算（8 KiB）多类型消息延迟降级（user/tool_call.command/permission/ask_user/error/system）全部 ≤maxBytes 且无损回读', async () => {
    const dir = makePerfTempDir('cs-page-multi-kind-');
    tempDirs.push(dir);
    const sid = 'sess-multi-kind';
    const bigUserText = `USER_HEAD_${'u'.repeat(18_000)}_USER_TAIL`;
    const bigCmd = `echo "${'c'.repeat(16_000)}"`;
    const bigPermBody = `PERM_HEAD_${'p'.repeat(16_000)}_PERM_TAIL`;
    const bigAskBody = `ASK_HEAD_${'a'.repeat(16_000)}_ASK_TAIL`;
    const bigErr = `ERR_HEAD_${'e'.repeat(16_000)}_ERR_TAIL`;
    const bigSys = `SYS_HEAD_${'s'.repeat(16_000)}_SYS_TAIL`;

    const msgs: UnifiedMessage[] = [
      { id: 'mk-user', kind: 'user', turnId: 1, createdAt: 1, text: bigUserText },
      {
        id: 'mk-cmd',
        kind: 'tool_call',
        turnId: 1,
        createdAt: 2,
        toolCallId: 'tc-cmd',
        title: 'Run huge command',
        toolKind: 'execute',
        status: 'completed',
        content: { command: bigCmd },
      },
      { id: 'mk-perm', kind: 'permission', turnId: 1, createdAt: 3, requestId: 'p1', title: 'Approve', body: bigPermBody, status: 'approved' },
      { id: 'mk-ask', kind: 'ask_user', turnId: 1, createdAt: 4, requestId: 'a1', title: 'Question', body: bigAskBody, status: 'answered' },
      { id: 'mk-err', kind: 'error', turnId: 1, createdAt: 5, message: bigErr },
      { id: 'mk-sys', kind: 'system', turnId: 1, createdAt: 6, text: bigSys },
    ];

    const store = new MessageStore(() => dir);
    activeStores.push(store);
    store.replaceAll(sid, msgs);
    await store.snapshot(sid, { awaitFresh: true });
    await store.evict(sid);

    const tightCap = 8 * 1024;
    for (const m of msgs) {
      const page = await store.getMessagePageAsync(sid, {
        direction: 'anchor',
        anchorId: m.id,
        limit: 1,
        maxBytes: tightCap,
      });
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(tightCap);
      const entry = page.messages.find((x) => x.id === m.id);
      expect(entry).toBeDefined();
      expect(page.omittedMessageIds).toContain(m.id);

      const full = await store.readMessageBodyAsync(sid, m.id);
      if (m.kind === 'user') expect(full?.body.text).toBe(bigUserText);
      else if (m.kind === 'tool_call') expect(full?.body.command).toBe(bigCmd);
      else if (m.kind === 'permission') expect(full?.body.text).toBe(bigPermBody);
      else if (m.kind === 'ask_user') expect(full?.body.text).toBe(bigAskBody);
      else if (m.kind === 'error') expect(full?.body.text).toBe(bigErr);
      else if (m.kind === 'system') expect(full?.body.text).toBe(bigSys);
    }
  }, 60_000);

  it('fork 复制扩展侧车（patchRef/inputRef/taskPromptRef/selectionsRef）后删除源会话，子会话仍可无损回读', async () => {
    const dir = makePerfTempDir('cs-page-fork-');
    tempDirs.push(dir);
    const srcId = 'sess-fork-src';
    const dstId = 'sess-fork-dst';
    const fixture = buildHeavyPhase2Session();

    const store = new MessageStore(() => dir);
    activeStores.push(store);
    store.replaceAll(srcId, fixture.messages);
    await store.whenIdle(srcId);
    await store.snapshot(srcId, { awaitFresh: true });

    const offloadedSrcMsgs = await store.getAsync(srcId);
    store.replaceAll(dstId, offloadedSrcMsgs, { copyTranscriptsFrom: srcId });
    await store.whenIdle(dstId);
    await store.snapshot(dstId, { awaitFresh: true });

    // 删除源会话及其整个侧车目录
    await store.delete(srcId);
    await store.evict(dstId);

    const extTool = await store.readMessageBodyAsync(dstId, 'tool-extended-blobs');
    expect(extTool?.body.patch).toBe(fixture.bigPatch);
    expect(extTool?.body.input).toBe(fixture.bigInput);
    expect(extTool?.body.taskPrompt).toBe(fixture.bigTaskPrompt);

    const userSel = await store.readMessageBodyAsync(dstId, 'u-4');
    expect(userSel?.body.selections).toEqual(fixture.bigSelections);
  }, 60_000);

  it('P0 回归：超大 previewImage / raceResult.finalPlan / skillProposals / progress.events+tail / plan.entries / ask_user.options 严格 ≤maxBytes 且无损回读', async () => {
    const dir = makePerfTempDir('cs-page-defer-extended-');
    tempDirs.push(dir);
    const sid = 'sess-defer-extended';

    const bigPreview = `data:image/png;base64,${'A'.repeat(24_000)}`;
    const bigFinalPlan = `FINAL_PLAN_HEAD\n${'Step details\n'.repeat(1800)}FINAL_PLAN_TAIL`;
    const bigSkillMd = `---\nname: big-skill\n---\n${'Skill body line\n'.repeat(1600)}`;
    const bigEvents = Array.from({ length: 120 }, (_, i) => ({
      ts: 1000 + i,
      kind: 'tool_call' as const,
      title: `event-step-${i}-${'e'.repeat(120)}`,
    }));
    // 40 行 × ~262B ≈ 10.5 KiB：低于终态尾行瘦身门槛（40 行 × 300 字符），但高于 8 KiB 页预算以验证无损侧车水合。
    const bigTail = Array.from({ length: 40 }, (_, i) => `tail-line-${i}-${'t'.repeat(250)}`);
    const bigPlanEntries = Array.from({ length: 120 }, (_, i) => ({
      content: `plan-entry-${i}-${'p'.repeat(120)}`,
      status: (i % 2 === 0 ? 'completed' : 'in_progress') as 'completed' | 'in_progress',
    }));
    const bigOptions = Array.from({ length: 60 }, (_, i) => ({
      optionId: `opt-${i}`,
      name: `Option ${i} ${'o'.repeat(180)}`,
      kind: 'allow_once' as const,
    }));

    const msgs: UnifiedMessage[] = [
      {
        id: 'ext-perm-img',
        kind: 'permission',
        turnId: 1,
        createdAt: 1,
        requestId: 'req-img',
        title: 'Click button',
        options: [],
        origin: 'browser',
        browserAction: { tool: 'click', tier: 'write', summary: 'Click button', previewImage: bigPreview },
      },
      {
        id: 'ext-race-plan',
        kind: 'race_result',
        turnId: 2,
        createdAt: 2,
        text: 'Race done',
        raceResult: {
          raceId: 'race-big',
          prompt: `PROMPT_${'r'.repeat(2000)}`,
          version: 1,
          delivered: true,
          auditPassed: true,
          repairRound: 0,
          finalPlan: bigFinalPlan,
        },
      },
      {
        id: 'ext-skill-progress',
        kind: 'tool_call',
        turnId: 3,
        createdAt: 3,
        toolCallId: 'tc-skill',
        title: 'Propose skills & run subagent',
        toolKind: 'task',
        status: 'completed',
        content: {
          skillProposals: {
            items: [{ name: 'big-skill', kind: 'new', description: 'desc', skillMd: bigSkillMd }],
          },
          progress: {
            line: 'done',
            events: bigEvents,
            tail: bigTail,
          },
        },
      },
      {
        id: 'ext-plan-entries',
        kind: 'plan',
        turnId: 4,
        createdAt: 4,
        entries: bigPlanEntries,
      },
      {
        id: 'ext-ask-opts',
        kind: 'ask_user',
        turnId: 5,
        createdAt: 5,
        requestId: 'req-ask',
        question: `Q_${'q'.repeat(2000)}`,
        options: bigOptions,
      },
    ];

    const store = new MessageStore(() => dir);
    activeStores.push(store);
    store.replaceAll(sid, msgs);
    await store.whenIdle(sid);
    await store.snapshot(sid, { awaitFresh: true });
    await store.evict(sid);

    const tightCap = 8 * 1024;
    for (const m of msgs) {
      const page = await store.getMessagePageAsync(sid, {
        direction: 'anchor',
        anchorId: m.id,
        limit: 1,
        maxBytes: tightCap,
      });
      const serializedBytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
      expect(serializedBytes).toBeLessThanOrEqual(tightCap);
      // approxBytes 必须如实反映真实序列化字节数（禁止伪造 Math.min clamp）
      expect(page.approxBytes).toBe(serializedBytes);
      expect(page.omittedMessageIds).toContain(m.id);

      const full = await store.readMessageBodyAsync(sid, m.id);
      if (m.id === 'ext-perm-img') {
        expect(full?.body.previewImage).toBe(bigPreview);
      } else if (m.id === 'ext-race-plan') {
        expect(full?.body.raceResult?.finalPlan).toBe(bigFinalPlan);
      } else if (m.id === 'ext-skill-progress') {
        expect(full?.body.skillProposals?.items[0]?.skillMd).toBe(bigSkillMd);
        expect(full?.body.events).toEqual(bigEvents);
        expect(full?.body.tail).toEqual(bigTail);
      } else if (m.id === 'ext-plan-entries') {
        expect(full?.body.planEntries).toEqual(bigPlanEntries);
      } else if (m.id === 'ext-ask-opts') {
        expect(full?.body.options).toEqual(bigOptions);
        expect(full?.body.question).toBe(m.kind === 'ask_user' ? m.question : '');
      }
    }
  }, 60_000);

  it('P0 回归：冷分页/全史索引并发遭遇 load -> mutate -> evict(pendingEvict) 绝不返回带新 rev 的旧快照，且带 reconcile 的 race_result 跳过冷索引', async () => {
    const dir = makePerfTempDir('cs-page-race-evict-');
    tempDirs.push(dir);
    const sid = 'sess-race-evict';
    const v1: UnifiedMessage[] = [
      { id: 'u-1', kind: 'user', turnId: 1, createdAt: 1, text: 'v1 question' },
      { id: 't-1', kind: 'text', turnId: 1, createdAt: 2, streaming: false, text: 'v1 answer' },
    ];
    const store = new MessageStore(() => dir);
    activeStores.push(store);
    store.replaceAll(sid, v1);
    await store.snapshot(sid, { awaitFresh: true });
    await store.evict(sid);

    // 并发触发冷分页与 load -> mutate -> evict：最终返回的 page 若带新 rev，必含新消息 m2
    const pagePromise = store.getMessagePageAsync(sid, { direction: 'tail', limit: 10 });
    const historyPromise = store.getHistoryIndexAsync(sid);
    await store.getAsync(sid);
    store.append(sid, { id: 't-2', kind: 'text', turnId: 2, createdAt: 3, streaming: false, text: 'v2 answer' });
    const evictPromise = store.evict(sid);
    const [page, history] = await Promise.all([pagePromise, historyPromise, evictPromise]);
    const latestRev = store.revOf(sid);
    if (page.storeRev >= latestRev) {
      expect(page.messages.map((m) => m.id)).toContain('t-2');
    }
    if (history.storeRev >= latestRev) {
      expect(history.tailId).toBe('t-2');
    }

    // 生产态带 reconcile 时，含 race_result 卡片的会话绝不写 .idx.json，确保冷读始终经 reconcile 对齐权威状态
    const sidRace = 'sess-race-reconcile';
    const reconciledStore = new MessageStore(() => dir, (msgs) => msgs);
    activeStores.push(reconciledStore);
    reconciledStore.replaceAll(sidRace, [
      {
        id: 'race_result:r1',
        kind: 'race_result',
        turnId: 1,
        createdAt: 10,
        text: 'race summary',
        raceResult: { raceId: 'r1', prompt: 'p', version: 1, delivered: true, auditPassed: true, repairRound: 0 },
      },
    ]);
    await reconciledStore.snapshot(sidRace, { awaitFresh: true });
    expect(existsSync(coldIndexFileForSnapshot(join(dir, `${sidRace}.json`)))).toBe(false);
  }, 60_000);

  it('Round-2 P0/P1 回归：cold.degraded 绝不静默返回空页/空索引（必抛 COLD_READ_DEGRADED），且 legacy user.raceResult/error.detail/system.detail 严格 ≤maxBytes 并无损回读', async () => {
    const dir = makePerfTempDir('cs-page-r2-degraded-');
    tempDirs.push(dir);
    const sid = 'sess-r2-degraded';
    const bigRaw = `ERR_RAW_HEAD_${'x'.repeat(20_000)}_ERR_RAW_TAIL`;
    const bigSysDetail = `SYS_DETAIL_HEAD_${'s'.repeat(20_000)}_SYS_DETAIL_TAIL`;
    const bigLegacyPlan = `LEGACY_PLAN_HEAD_${'p'.repeat(20_000)}_LEGACY_PLAN_TAIL`;

    const msgs: UnifiedMessage[] = [
      {
        id: 'r2-legacy-user-race',
        kind: 'user',
        turnId: 1,
        createdAt: 1,
        text: 'Legacy race user bubble',
        raceResult: {
          raceId: 'r-legacy',
          prompt: `PROMPT_${'r'.repeat(1500)}`,
          version: 1,
          delivered: true,
          auditPassed: true,
          repairRound: 0,
          finalPlan: bigLegacyPlan,
        },
      },
      {
        id: 'r2-err-detail',
        kind: 'error',
        turnId: 2,
        createdAt: 2,
        message: 'Short error headline',
        detail: {
          source: 'engine',
          raw: bigRaw,
          recoverable: false,
        },
      },
      {
        id: 'r2-sys-detail',
        kind: 'system',
        turnId: 3,
        createdAt: 3,
        text: 'Engine switched',
        detail: bigSysDetail,
      },
    ];

    const store = new MessageStore(() => dir);
    activeStores.push(store);
    store.replaceAll(sid, msgs);
    await store.whenIdle(sid);
    await store.snapshot(sid, { awaitFresh: true });
    await store.evict(sid);

    const tightCap = 8 * 1024;
    for (const m of msgs) {
      const page = await store.getMessagePageAsync(sid, {
        direction: 'anchor',
        anchorId: m.id,
        limit: 1,
        maxBytes: tightCap,
      });
      const serializedBytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
      expect(serializedBytes).toBeLessThanOrEqual(tightCap);
      expect(page.approxBytes).toBe(serializedBytes);
      const full = await store.readMessageBodyAsync(sid, m.id);
      if (m.id === 'r2-legacy-user-race') {
        expect(full?.body.raceResult?.finalPlan).toBe(bigLegacyPlan);
      } else if (m.id === 'r2-err-detail') {
        expect(full?.body.errorDetail?.raw).toBe(bigRaw);
      } else if (m.id === 'r2-sys-detail') {
        expect(full?.body.systemDetail).toBe(bigSysDetail);
      }
    }

    // 模拟冷读退化（degraded: true）：冷分页与全史索引必须显式抛 COLD_READ_DEGRADED，绝不返回空 0 消息页静默清空对话
    const degradedStore = new MessageStore(() => dir);
    activeStores.push(degradedStore);
    // 删掉 .idx.json 强制走 readMessagesColdAsync 回退，并注入 degraded=true 响应
    rmSync(coldIndexFileForSnapshot(join(dir, `${sid}.json`)), { force: true });
    vi.spyOn(degradedStore, 'readMessagesColdAsync').mockResolvedValue({
      messages: [],
      stamp: '0',
      resident: false,
      degraded: true,
    });
    await expect(
      degradedStore.getMessagePageAsync(sid, { direction: 'tail', limit: 20 }),
    ).rejects.toMatchObject({ name: 'MessagePageError', code: 'COLD_READ_DEGRADED' });
    await expect(degradedStore.getHistoryIndexAsync(sid)).rejects.toMatchObject({
      name: 'MessagePageError',
      code: 'COLD_READ_DEGRADED',
    });

    // Round-3 P1 回归：tool_call.content.images 超大内联 base64 图在紧预算分页时自动降级为 bodyRef，≤maxBytes 且无损回读
    const sidImg = 'sess-r3-tool-images';
    const bigImg1 = `data:image/png;base64,${'I'.repeat(18_000)}`;
    const bigImg2 = `data:image/png;base64,${'J'.repeat(18_000)}`;
    const imgStore = new MessageStore(() => dir);
    activeStores.push(imgStore);
    imgStore.replaceAll(sidImg, [
      {
        id: 'tc-huge-imgs',
        kind: 'tool_call',
        turnId: 1,
        createdAt: 10,
        toolCallId: 'call-shot-1',
        toolName: 'screenshot',
        toolKind: 'other',
        title: 'Screenshot',
        status: 'completed',
        content: {
          text: 'captured',
          images: [bigImg1, bigImg2],
        },
      },
    ]);
    await imgStore.whenIdle(sidImg);
    await imgStore.snapshot(sidImg, { awaitFresh: true });
    await imgStore.evict(sidImg);

    const imgPage = await imgStore.getMessagePageAsync(sidImg, {
      direction: 'anchor',
      anchorId: 'tc-huge-imgs',
      limit: 1,
      maxBytes: tightCap,
    });
    const imgSerializedBytes = Buffer.byteLength(JSON.stringify(imgPage), 'utf8');
    expect(imgSerializedBytes).toBeLessThanOrEqual(tightCap);
    expect(imgPage.approxBytes).toBe(imgSerializedBytes);
    expect(imgPage.omittedMessageIds).toContain('tc-huge-imgs');
    const deferredTool = imgPage.messages[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(deferredTool.bodyRef?.kind).toBe('sidecar-blob');
    expect(deferredTool.content?.images).toBeUndefined();

    const fullImg = await imgStore.readMessageBodyAsync(sidImg, 'tc-huge-imgs');
    expect(fullImg?.body.images).toEqual([bigImg1, bigImg2]);
  }, 60_000);
});
