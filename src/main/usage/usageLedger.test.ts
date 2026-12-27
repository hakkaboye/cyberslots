/**
 * UsageLedger 单测 — 覆盖兜底台账（usage-checkpoint-ledger）依赖的两个语义：
 * append({merge:true}) 的「同 turnId 键取新值」（周期检查点/终账 upsert 的根基）
 * 与 removeTurns 的「正常收尾清理作废检查点」（no-op 不写盘、legacy 行不动）。
 * 直接以临时目录文件路径构造实例，不涉 electron。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as atomicFile from '../util/atomicFile';
import { log } from '../log/logger';
import {
  getLedgerEntriesForSession,
  UsageLedger,
  usageRowFpVariants,
  type UsageLedgerEntry,
  type UsageRow,
} from './usageLedger';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeLedger(): { ledger: UsageLedger; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'));
  dirs.push(dir);
  const file = join(dir, 'usage-checkpoint-ledger.json');
  return { ledger: new UsageLedger(file), file };
}

function row(partial: Partial<UsageRow> & { turnId: number }): UsageRow {
  return { ts: 1_000, calls: 1, input: 0, output: 0, cached: 0, model: 'deepseek-chat', questions: 0, ...partial };
}

function readEntries(file: string): UsageLedgerEntry[] {
  return JSON.parse(readFileSync(file, 'utf8')) as UsageLedgerEntry[];
}

describe('UsageLedger', () => {
  it('merge:true 同 turnId 二次 append：替换为新值，其余 turn 行保留，按 ts 排序', async () => {
    const { ledger } = makeLedger();
    await ledger.append('s1', 'dsh', [row({ turnId: 1, ts: 1_000, input: 10 }), row({ turnId: 2, ts: 2_000, input: 20 })], { merge: true });
    // 回合 1 的周期检查点被终账覆盖（累计值变大）。
    await ledger.append('s1', 'dsh', [row({ turnId: 1, ts: 3_000, input: 99, output: 5 })], { merge: true });
    const entry = ledger.entries().find((e) => e.sessionId === 's1')!;
    expect(entry.rows).toHaveLength(2);
    const [first, second] = entry.rows;
    // 按 ts 升序：回合 1 终账时 ts 已推进到 3_000，排到回合 2（ts=2_000）之后。
    expect(first!.turnId).toBe(2);
    expect(first!.input).toBe(20);
    expect(second!.turnId).toBe(1);
    expect(second!.input).toBe(99); // 同键取新值，不是叠加
    expect(second!.output).toBe(5);
    expect(entry.rows.map((r) => r.ts)).toEqual([2_000, 3_000]);
  });

  it('removeTurns 部分命中：只删对应行；全部命中：整个条目删除', async () => {
    const { ledger } = makeLedger();
    await ledger.append('s1', 'dsh', [row({ turnId: 1 }), row({ turnId: 2 })], { merge: true });
    await ledger.append('s2', 'claude', [row({ turnId: 3 })], { merge: true });
    await ledger.removeTurns('s1', [1]);
    let entries = ledger.entries();
    expect(entries.find((e) => e.sessionId === 's1')!.rows.map((r) => r.turnId)).toEqual([2]);
    expect(entries.find((e) => e.sessionId === 's2')).toBeTruthy();
    await ledger.removeTurns('s1', [2]);
    entries = ledger.entries();
    expect(entries.find((e) => e.sessionId === 's1')).toBeUndefined();
    expect(entries.find((e) => e.sessionId === 's2')).toBeTruthy();
  });

  it('removeTurns 未命中（无条目/无该 turnId）：no-op 且不写盘', async () => {
    const { ledger, file } = makeLedger();
    await ledger.append('s1', 'dsh', [row({ turnId: 1 })], { merge: true });
    const before = readFileSync(file, 'utf8');
    await ledger.removeTurns('ghost', [1]); // 条目不存在
    await ledger.removeTurns('s1', [99]); // 行不存在
    await ledger.removeTurns('s1', []); // 空列表短路
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('removeTurns 不碰无 turnId 的 legacy 行', async () => {
    const { ledger, file } = makeLedger();
    writeFileSync(
      file,
      JSON.stringify([{ sessionId: 's1', engine: 'dsh', rows: [{ ts: 500, calls: 1, input: 1, output: 2, cached: 0, model: 'x' }] }]),
      'utf8',
    );
    await ledger.removeTurns('s1', [1, 2, 3]);
    const entry = ledger.entries().find((e) => e.sessionId === 's1')!;
    expect(entry.rows).toHaveLength(1);
    expect(entry.rows[0]!.turnId).toBeUndefined();
  });

  it('文件损坏：entries() 按空表对待，后续 append 自愈', async () => {
    const { ledger, file } = makeLedger();
    writeFileSync(file, '{not json', 'utf8');
    expect(ledger.entries()).toEqual([]);
    await ledger.append('s1', 'dsh', [row({ turnId: 1 })], { merge: true });
    expect(ledger.entries()[0]!.rows[0]!.turnId).toBe(1);
    expect(existsSync(file)).toBe(true);
  });

  it('flush 吞吐：连续 append+removeTurns 后返回即全部可见', async () => {
    const { ledger } = makeLedger();
    await ledger.append('s1', 'dsh', [row({ turnId: 1 }), row({ turnId: 2 })], { merge: true });
    void ledger.append('s1', 'dsh', [row({ turnId: 3 })], { merge: true });
    void ledger.removeTurns('s1', [1, 2]);
    await ledger.flush();
    const ids = ledger.entries().find((e) => e.sessionId === 's1')!.rows.map((r) => r.turnId);
    expect(ids).toEqual([3]);
  });

  it('genMs 随 append 落盘并原值读回（异步批次时长随 token 同批入账）', async () => {
    const { ledger, file } = makeLedger();
    await ledger.append('s1', 'omp', [row({ turnId: 1, output: 500, genMs: 45_000 })], { merge: true });
    const onDisk = readEntries(file);
    expect(onDisk[0]!.rows[0]!.genMs).toBe(45_000);
    expect(ledger.entries()[0]!.rows[0]!.genMs).toBe(45_000);
  });

  it('genMs 不进 merge 键：同 turnId 仅 genMs 不同的二次 append 仍取新值、不产生第二行', async () => {
    const { ledger } = makeLedger();
    await ledger.append('s1', 'omp', [row({ turnId: 1, genMs: 10_000 })], { merge: true });
    await ledger.append('s1', 'omp', [row({ turnId: 1, ts: 2_000, genMs: 45_000 })], { merge: true });
    const entry = ledger.entries().find((e) => e.sessionId === 's1')!;
    expect(entry.rows).toHaveLength(1);
    expect(entry.rows[0]!.genMs).toBe(45_000);
  });

  it('genMs 不进内容指纹：legacy 行五元组相同仅 genMs 不同仍并为一行；指纹变体集全等', async () => {
    const { ledger } = makeLedger();
    const base = { ts: 5_000, model: 'deepseek-chat', calls: 1, input: 10, output: 20, cached: 3 };
    await ledger.append('s1', 'omp', [{ ...base, questions: 0 }], { merge: true });
    // 同一行的迟到副本只补了 genMs —— 不得顶出第二行（双计）。
    await ledger.append('s1', 'omp', [{ ...base, questions: 0, genMs: 12_345 }], { merge: true });
    const entry = ledger.entries().find((e) => e.sessionId === 's1')!;
    expect(entry.rows).toHaveLength(1);
    expect(entry.rows[0]!.genMs).toBe(12_345); // 同键取新值：迟到副本的时长入账
    const fpA: UsageRow = { ...base, turnId: 7, genMs: 1 };
    const fpB: UsageRow = { ...base, turnId: 7, genMs: 9_999 };
    const fpC: UsageRow = { ...base, genMs: 1 };
    const fpD: UsageRow = { ...base };
    expect(usageRowFpVariants(fpA)).toEqual(usageRowFpVariants(fpB));
    expect(usageRowFpVariants(fpC)).toEqual(usageRowFpVariants(fpD));
  });

  it('untimedOutput 与 wallMs 独立落盘，同 rank 同 token 合并保持 genMs/wallMs 单调、untimedOutput 不倒退；指纹不随其变化', async () => {
    const { ledger, file } = makeLedger();
    await ledger.append(
      's1',
      'omp',
      [row({ turnId: 1, output: 50, genMs: 4_500, wallMs: 5_000, untimedOutput: 20 })],
      { merge: true },
    );
    expect(readEntries(file)[0]!.rows[0]).toMatchObject({ genMs: 4_500, wallMs: 5_000, untimedOutput: 20 });

    // 迟到同 token 行 genMs 退回但墙钟更长、或同 genMs 带更小 untimedOutput → genMs/wallMs 保持单调最大
    await ledger.append(
      's1',
      'omp',
      [row({ turnId: 1, ts: 2_000, output: 50, genMs: 3_000, wallMs: 6_200, untimedOutput: 50 })],
      { merge: true },
    );
    let rows = ledger.entries().find((e) => e.sessionId === 's1')!.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ genMs: 4_500, wallMs: 6_200, untimedOutput: 20 });

    // 同 genMs 带来更低 untimedOutput（覆盖度提升）→ 取更小 untimedOutput；genMs 推进则取新行 untimedOutput
    await ledger.append(
      's1',
      'omp',
      [row({ turnId: 1, ts: 2_500, output: 50, genMs: 4_500, wallMs: 6_000, untimedOutput: 10 })],
      { merge: true },
    );
    rows = ledger.entries().find((e) => e.sessionId === 's1')!.rows;
    expect(rows[0]).toMatchObject({ genMs: 4_500, wallMs: 6_200, untimedOutput: 10 });

    await ledger.append(
      's1',
      'omp',
      [row({ turnId: 1, ts: 3_000, output: 50, genMs: 5_200, wallMs: 6_500 })],
      { merge: true },
    );
    rows = ledger.entries().find((e) => e.sessionId === 's1')!.rows;
    expect(rows[0]).toMatchObject({ genMs: 5_200, wallMs: 6_500 });
    expect(rows[0]!.untimedOutput).toBeUndefined();

    const base = { ts: 5_000, model: 'deepseek-chat', calls: 1, input: 10, output: 50, cached: 0 };
    const fpA: UsageRow = { ...base, untimedOutput: 10, wallMs: 1_000 };
    const fpB: UsageRow = { ...base, untimedOutput: 40, wallMs: 9_999 };
    expect(usageRowFpVariants(fpA)).toEqual(usageRowFpVariants(fpB));
  });

  it('merge:true 按 checkpointSource 权威度（message > adapter > inflight）与同源 token 单调性择优', async () => {
    const { ledger } = makeLedger();
    await ledger.append(
      's1',
      'kimi',
      [row({ turnId: 1, ts: 2_000, input: 100, output: 20, cached: 10, checkpointSource: 'adapter' })],
      { merge: true },
    );
    // 同源 adapter 迟到较小值不得覆盖较大值
    await ledger.append(
      's1',
      'kimi',
      [row({ turnId: 1, ts: 2_500, input: 40, output: 5, cached: 0, checkpointSource: 'adapter' })],
      { merge: true },
    );
    let r = ledger.entries().find((e) => e.sessionId === 's1')!.rows[0]!;
    expect(r.input).toBe(100);
    expect(r.checkpointSource).toBe('adapter');

    // message 权威度高于 adapter，允许替换且低权威 inflight 不得回退覆盖 message
    await ledger.append(
      's1',
      'kimi',
      [row({ turnId: 1, ts: 3_000, input: 90, output: 18, cached: 5, checkpointSource: 'message' })],
      { merge: true },
    );
    await ledger.append(
      's1',
      'kimi',
      [row({ turnId: 1, ts: 4_000, input: 999, output: 999, cached: 0, checkpointSource: 'inflight' })],
      { merge: true },
    );
    r = ledger.entries().find((e) => e.sessionId === 's1')!.rows[0]!;
    expect(r.checkpointSource).toBe('message');
    expect(r.input).toBe(90);
    expect(r.output).toBe(18);
  });

  it('getBySessionId 增量索引与 entries() 全程一致（加载/覆盖/合并/部分删除/整条删除/删文件/resetForTest）', async () => {
    const { ledger, file } = makeLedger();
    expect(ledger.getBySessionId('s1')).toBeUndefined();

    // 写入与覆盖
    await ledger.append('s1', 'dsh', [row({ turnId: 1, input: 10 })]);
    await ledger.append('s2', 'claude', [row({ turnId: 2, input: 20 })]);
    expect(ledger.getBySessionId('s1')).toBe(ledger.entries().find((e) => e.sessionId === 's1'));
    expect(ledger.getBySessionId('s2')?.rows[0]?.input).toBe(20);

    // 默认覆盖
    await ledger.append('s1', 'dsh', [row({ turnId: 3, input: 30 })]);
    expect(ledger.getBySessionId('s1')?.rows.map((r) => r.turnId)).toEqual([3]);

    // merge 合并更新
    await ledger.append('s1', 'dsh', [row({ turnId: 4, input: 40 })], { merge: true });
    expect(ledger.getBySessionId('s1')?.rows.map((r) => r.turnId)).toEqual([3, 4]);

    // removeTurns 部分删除与整条删除
    await ledger.removeTurns('s1', [3]);
    expect(ledger.getBySessionId('s1')?.rows.map((r) => r.turnId)).toEqual([4]);
    await ledger.removeTurns('s1', [4]);
    expect(ledger.getBySessionId('s1')).toBeUndefined();
    expect(ledger.getBySessionId('s2')?.rows[0]?.turnId).toBe(2);

    // 磁盘出现重复 sessionId 时保留首条（与 entries().find 语义一致），resetForTest 后重新加载
    writeFileSync(
      file,
      JSON.stringify([
        { sessionId: 'dup', engine: 'dsh', rows: [row({ turnId: 1, input: 1 })] },
        { sessionId: 'dup', engine: 'claude', rows: [row({ turnId: 2, input: 2 })] },
      ]),
      'utf8',
    );
    ledger.resetForTest();
    expect(ledger.getBySessionId('dup')?.rows[0]?.input).toBe(1);
    expect(ledger.getBySessionId('dup')).toBe(ledger.entries().find((e) => e.sessionId === 'dup'));

    // 文件被删除后缓存与索引同步清空
    rmSync(file, { force: true });
    expect(ledger.getBySessionId('dup')).toBeUndefined();
    expect(ledger.entries()).toEqual([]);
  });

  it('getAllBySessionId 常规唯一 ID 走 O(1) 快路径，重复 ID 文件退回全量过滤与 entries().filter 全等', async () => {
    const { ledger, file } = makeLedger();
    expect(ledger.getAllBySessionId('s1')).toEqual([]);

    await ledger.append('s1', 'dsh', [row({ turnId: 1, input: 10 })]);
    await ledger.append('s2', 'claude', [row({ turnId: 2, input: 20 })]);
    expect(ledger.getAllBySessionId('s1')).toEqual([ledger.getBySessionId('s1')]);
    expect(ledger.getAllBySessionId('missing')).toEqual([]);

    // 磁盘存在重复 sessionId：getAllBySessionId 必须返回全部匹配项（与 entries().filter 全等）
    writeFileSync(
      file,
      JSON.stringify([
        { sessionId: 'dup', engine: 'dsh', rows: [row({ turnId: 1, input: 11 })] },
        { sessionId: 'other', engine: 'omp', rows: [row({ turnId: 2, input: 22 })] },
        { sessionId: 'dup', engine: 'claude', rows: [row({ turnId: 3, input: 33 })] },
      ]),
      'utf8',
    );
    ledger.resetForTest();
    expect(ledger.getAllBySessionId('dup')).toEqual(ledger.entries().filter((e) => e.sessionId === 'dup'));
    expect(ledger.getAllBySessionId('dup')).toHaveLength(2);
    expect(ledger.getAllBySessionId('other')).toHaveLength(1);

    // 写无关会话时重复 ID 仍在磁盘，慢路径继续保持全等
    await ledger.append('other', 'omp', [row({ turnId: 4, input: 44 })], { merge: true });
    expect(ledger.getAllBySessionId('dup')).toHaveLength(2);
    expect(ledger.getAllBySessionId('other')[0]?.rows.map((r) => r.turnId)).toEqual([2, 4]);

    // 覆盖写 dup 后消除重复 ID，自动恢复快路径且只剩一条
    await ledger.append('dup', 'dsh', [row({ turnId: 5, input: 55 })]);
    expect(ledger.getAllBySessionId('dup')).toHaveLength(1);
    expect(ledger.getAllBySessionId('dup')[0]?.rows[0]?.turnId).toBe(5);

    // 删除文件后清空标志与缓存
    rmSync(file, { force: true });
    expect(ledger.getAllBySessionId('dup')).toEqual([]);

    // getLedgerEntriesForSession 在只有 entries() 的鸭子桩上退回过滤
    const stub = {
      entries: () => [
        { sessionId: 'a', engine: 'dsh' as const, rows: [row({ turnId: 1 })] },
        { sessionId: 'b', engine: 'omp' as const, rows: [row({ turnId: 2 })] },
        { sessionId: 'a', engine: 'claude' as const, rows: [row({ turnId: 3 })] },
      ],
    };
    expect(getLedgerEntriesForSession(stub, 'a')).toHaveLength(2);
    expect(getLedgerEntriesForSession(stub, 'z')).toEqual([]);
  });

  it('appendBatch 空列表/全空行项直接 no-op，不进 writeChain 不落盘', async () => {
    const { ledger, file } = makeLedger();
    const writeSpy = vi.spyOn(atomicFile, 'writeFileAtomic');
    try {
      await ledger.appendBatch([]);
      await ledger.appendBatch([
        { sessionId: 's1', engine: 'dsh', rows: [] },
        { sessionId: 's2', engine: 'omp', rows: [] },
      ]);
      expect(writeSpy).not.toHaveBeenCalled();
      expect(existsSync(file)).toBe(false);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('appendBatch 单次原子写合并多会话与同批重复 sessionId，与顺序 append 结果全等', async () => {
    const { ledger: batchLedger, file: batchFile } = makeLedger();
    const { ledger: seqLedger, file: seqFile } = makeLedger();

    // 先种子两条既有数据
    await batchLedger.append('s1', 'dsh', [row({ turnId: 1, ts: 1_000, input: 10, checkpointSource: 'inflight' })], { merge: true });
    await batchLedger.append('s2', 'omp', [row({ turnId: 1, ts: 1_500, input: 20 })], { merge: true });
    await seqLedger.append('s1', 'dsh', [row({ turnId: 1, ts: 1_000, input: 10, checkpointSource: 'inflight' })], { merge: true });
    await seqLedger.append('s2', 'omp', [row({ turnId: 1, ts: 1_500, input: 20 })], { merge: true });

    const writeSpy = vi.spyOn(atomicFile, 'writeFileAtomic');
    const infoSpy = vi.spyOn(log, 'info');
    try {
      await batchLedger.appendBatch(
        [
          { sessionId: 's2', engine: 'omp', rows: [] }, // 空项过滤，保留 s2 原数据
          { sessionId: 's1', engine: 'dsh', rows: [row({ turnId: 1, ts: 2_000, input: 50, checkpointSource: 'adapter' })] },
          { sessionId: 's3', engine: 'claude', rows: [row({ turnId: 2, ts: 2_500, input: 30 })] },
          { sessionId: 's1', engine: 'dsh', rows: [row({ turnId: 2, ts: 3_000, input: 60 })] },
        ],
        { merge: true },
      );

      // 整批仅执行 1 次原子落盘与 1 次汇总日志
      expect(writeSpy).toHaveBeenCalledTimes(1);
      expect(infoSpy).toHaveBeenCalledWith('session', 'usage ledger appended', {
        file: batchFile,
        batch: true,
        sessions: 3,
        sessionIds: ['s1', 's3', 's1'],
        rows: 3,
        entries: 3,
        merge: true,
      });
    } finally {
      writeSpy.mockRestore();
      infoSpy.mockRestore();
    }

    // 顺序 append 对照组
    await seqLedger.append('s1', 'dsh', [row({ turnId: 1, ts: 2_000, input: 50, checkpointSource: 'adapter' })], { merge: true });
    await seqLedger.append('s3', 'claude', [row({ turnId: 2, ts: 2_500, input: 30 })], { merge: true });
    await seqLedger.append('s1', 'dsh', [row({ turnId: 2, ts: 3_000, input: 60 })], { merge: true });

    expect(readEntries(batchFile)).toEqual(readEntries(seqFile));
    expect(batchLedger.getBySessionId('s1')?.rows.map((r) => [r.turnId, r.input])).toEqual([
      [1, 50],
      [2, 60],
    ]);
    expect(batchLedger.getBySessionId('s2')?.rows[0]?.input).toBe(20);
    expect(batchLedger.getBySessionId('s3')?.rows[0]?.input).toBe(30);

    // merge=false 覆盖模式：同批重复 sessionId 取后项覆盖
    await batchLedger.appendBatch([
      { sessionId: 's1', engine: 'dsh', rows: [row({ turnId: 10, input: 100 })] },
      { sessionId: 's1', engine: 'dsh', rows: [row({ turnId: 11, input: 110 })] },
    ]);
    expect(batchLedger.getBySessionId('s1')?.rows.map((r) => r.turnId)).toEqual([11]);
  });

  it('磁盘存在重复 sessionId 时，removeTurns 与 merge 合并均保留并正确处理所有重复条目且保留行级 engine', async () => {
    const { ledger, file } = makeLedger();
    writeFileSync(
      file,
      JSON.stringify([
        { sessionId: 'dup', engine: 'dsh', rows: [row({ turnId: 1, ts: 100, input: 10 }), row({ turnId: 2, ts: 200, input: 20 })] },
        { sessionId: 'dup', engine: 'claude', rows: [row({ turnId: 2, ts: 250, input: 25 }), row({ turnId: 3, ts: 300, input: 30 })] },
      ]),
      'utf8',
    );
    ledger.resetForTest();

    // removeTurns(dup, [2]) 必须清理全部重复条目中的 turn 2，而不覆写/丢弃第二条目的 turn 3
    await ledger.removeTurns('dup', [2]);
    const afterRemove = ledger.getAllBySessionId('dup');
    expect(afterRemove).toHaveLength(2);
    expect(afterRemove[0]?.rows.map((r) => r.turnId)).toEqual([1]);
    expect(afterRemove[1]?.rows.map((r) => r.turnId)).toEqual([3]);

    // appendBatch({ merge: true }) 必须汇聚两条历史记录并保留原始行级 engine（turn 1 -> dsh，turn 3 -> claude）
    await ledger.appendBatch(
      [{ sessionId: 'dup', engine: 'omp', rows: [row({ turnId: 4, ts: 400, input: 40 })] }],
      { merge: true },
    );
    const merged = ledger.getAllBySessionId('dup');
    expect(merged).toHaveLength(1);
    expect(merged[0]?.rows.map((r) => [r.turnId, r.engine])).toEqual([
      [1, 'dsh'],
      [3, 'claude'],
      [4, undefined],
    ]);
  });

  it('append 与 appendBatch 写盘失败时触发 onError 回调且不破坏 writeChain', async () => {
    const { ledger } = makeLedger();
    const writeSpy = vi.spyOn(atomicFile, 'writeFileAtomic').mockRejectedValueOnce(new Error('EACCES')).mockRejectedValueOnce(new Error('ENOSPC'));
    const err1 = vi.fn();
    const err2 = vi.fn();
    try {
      await ledger.append('s1', 'dsh', [row({ turnId: 1, input: 10 })], { merge: true, onError: err1 });
      await ledger.appendBatch(
        [
          { sessionId: 's1', engine: 'dsh', rows: [row({ turnId: 1, input: 10 })] },
          { sessionId: 's2', engine: 'omp', rows: [row({ turnId: 1, input: 20 })] },
        ],
        { merge: true, onError: err2 },
      );
      expect(err1).toHaveBeenCalledTimes(1);
      expect(err2).toHaveBeenCalledTimes(1);
    } finally {
      writeSpy.mockRestore();
    }

    // 恢复后后续写入正常落盘
    await ledger.append('s1', 'dsh', [row({ turnId: 2, input: 30 })], { merge: true });
    expect(ledger.getBySessionId('s1')?.rows[0]?.turnId).toBe(2);
  });
});
