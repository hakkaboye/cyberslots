import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const userDataDir = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  return `${raw}${sep}cs-ledger-ct-ud-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => userDataDir },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { ChangeTracker } from './changeTracker';
import type { LedgerCodecHost } from './changeTrackerLedgerCodec';
import { ChangeTrackerLedgerQueue } from './changeTrackerLedgerQueue';
import type { SessionState } from './changeTrackerTypes';
import { createChangesListFlightGate } from './session/changesListFlightGate';

const dirs: string[] = [];
const activeTrackers: ChangeTracker[] = [];

function makeEmptyState(baselineHash: string | null = 'a'.repeat(40)): SessionState {
  return {
    baselineHash,
    touched: new Map(),
    accepted: new Map(),
    marks: [],
    turns: [],
    auditTurns: [],
    suspectTurns: [],
    evidence: new Map(),
    lastWriteHash: new Map(),
    protectedUntracked: new Set(),
    confirmedCreated: new Set(),
    confirmedCreatedMeta: new Map(),
    linked: new Map(),
    nextTurnSeq: 1,
  };
}

function createHost(baseDir: string): { host: LedgerCodecHost; gens: Map<string, number>; deleted: Set<string> } {
  const dir = join(baseDir, 'changes');
  const gens = new Map<string, number>();
  const deleted = new Set<string>();
  const host: LedgerCodecHost = {
    dir,
    file: (sid) => join(dir, `${sid}.json`),
    loaded: new Set(),
    deleted,
    corruptLedgers: new Set(),
    canonicalRoots: new Map(),
    sessions: new Map(),
    canonicalAbs: (root, p) => join(root, p),
    markLedgerDirty: vi.fn(),
  };
  return { host, gens, deleted };
}

afterEach(async () => {
  for (const tracker of activeTrackers.splice(0)) {
    await tracker.flushLedgers().catch(() => undefined);
  }
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  rmSync(userDataDir, { recursive: true, force: true });
});

describe('ChangeTrackerLedgerQueue', () => {
  it('同会话高频 enqueuePersist 合并为最新快照异步落盘', async () => {
    const base = mkdtempSync(join(tmpdir(), 'cs-ledger-q-'));
    dirs.push(base);
    const { host, gens } = createHost(base);
    const queue = new ChangeTrackerLedgerQueue();
    const sid = 's-coalesce';
    const state = makeEmptyState('1'.repeat(40));
    host.sessions.set(sid, state);
    gens.set(sid, 1);

    for (let i = 1; i <= 5; i += 1) {
      state.touched.set(`/repo/f${i}.ts`, i * 100);
      queue.enqueuePersist(host, sid, 1, (id) => gens.get(id) ?? 0);
    }

    await queue.flush(sid);
    const file = host.file(sid);
    expect(existsSync(file)).toBe(true);
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { touched: Record<string, number> };
    expect(Object.keys(parsed.touched).sort()).toEqual([
      '/repo/f1.ts',
      '/repo/f2.ts',
      '/repo/f3.ts',
      '/repo/f4.ts',
      '/repo/f5.ts',
    ]);
  });

  it('反复活：写后立即删除并递增代次后，flush 完成时磁盘绝不残留僵尸台账', async () => {
    const base = mkdtempSync(join(tmpdir(), 'cs-ledger-del-'));
    dirs.push(base);
    const { host, gens, deleted } = createHost(base);
    const queue = new ChangeTrackerLedgerQueue();
    const sid = 's-no-resurrect';
    const state = makeEmptyState('2'.repeat(40));
    state.touched.set('/repo/x.ts', 1);
    host.sessions.set(sid, state);
    gens.set(sid, 1);

    queue.enqueuePersist(host, sid, 1, (id) => gens.get(id) ?? 0);
    // 紧随其后模拟会话删除：标记墓碑、递增代次并入队删除
    deleted.add(sid);
    gens.set(sid, 2);
    queue.enqueueDelete(host, sid, 2, (id) => gens.get(id) ?? 0);

    await queue.flush(sid);
    expect(existsSync(host.file(sid))).toBe(false);
  });

  it('ensureSiblingsLoadedForRoot 按根单飞异步加载兄弟台账并标记 loaded', async () => {
    const base = mkdtempSync(join(tmpdir(), 'cs-ledger-sib-'));
    dirs.push(base);
    const { host } = createHost(base);
    mkdirSync(host.dir, { recursive: true });
    writeFileSync(
      host.file('sib-1'),
      JSON.stringify({ baselineHash: '3'.repeat(40), touched: { '/repo/a.ts': 42 }, nextTurnSeq: 2 }),
    );
    writeFileSync(
      host.file('sib-2'),
      JSON.stringify({ baselineHash: '4'.repeat(40), touched: { '/repo/b.ts': 99 }, nextTurnSeq: 3 }),
    );

    const queue = new ChangeTrackerLedgerQueue();
    const siblings = () => ['sib-1', 'sib-2', 'sib-missing'];
    await Promise.all([
      queue.ensureSiblingsLoadedForRoot(host, '/repo', siblings),
      queue.ensureSiblingsLoadedForRoot(host, '/repo', siblings),
    ]);

    expect(host.loaded.has('sib-1')).toBe(true);
    expect(host.loaded.has('sib-2')).toBe(true);
    expect(host.loaded.has('sib-missing')).toBe(true);
    expect(host.sessions.get('sib-1')?.touched.get('/repo/a.ts')).toBe(42);
    expect(host.sessions.get('sib-2')?.touched.get('/repo/b.ts')).toBe(99);
  });

  it('P0 回归：ChangeTracker.onTurnStart 递增 lifecycleGen 时绝不把在途台账异步落盘当成删会话抹除', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'cs-ct-on-turn-'));
    dirs.push(repo);
    const fileA = join(repo, 'a.ts');
    writeFileSync(fileA, 'export const v = 1;\n');

    const tracker = new ChangeTracker();
    activeTrackers.push(tracker);
    const sid = 's-turn-gen';

    // 第一轮开始 + 记录编辑 + 触发异步 persist；紧接着不等落盘立即开启下一轮（触发 lifecycleGen++）
    await tracker.onTurnStart(sid, repo);
    writeFileSync(fileA, 'export const v = 2;\n');
    tracker.noteEdit(sid, fileA, repo);
    await tracker.scanTurnEnd(sid, repo);
    // 关键竞态：异步写盘在途时立刻开启下一轮（若误复用 lifecycleGen，写盘会删掉磁盘台账）
    await tracker.onTurnStart(sid, repo);
    await tracker.flushLedgers(sid);

    const ledgerFile = join(userDataDir, 'changes', `${sid}.json`);
    expect(existsSync(ledgerFile)).toBe(true);
    const parsed = JSON.parse(readFileSync(ledgerFile, 'utf8')) as { touched?: Record<string, number> };
    expect(Object.keys(parsed.touched ?? {}).length).toBeGreaterThanOrEqual(1);

    // 对照：显式 clear(sid) 递增 ledgerResetGen 后，磁盘台账被正常删除
    tracker.clear(sid);
    await tracker.flushLedgers(sid);
    expect(existsSync(ledgerFile)).toBe(false);
  }, 60_000);

  it('P0 回归：ChangesListFlightGate 的 safetyGate 绝不并入在飞 revalidate 飞行，必作废旧飞行并独立重算', async () => {
    const gate = createChangesListFlightGate<string[]>();
    const key = 'sess-1\0/repo';
    const revalidateDeferred = Promise.withResolvers<string[]>();
    const safetyDeferred = Promise.withResolvers<string[]>();
    let calls = 0;

    // 1) 启动一个 revalidate（fresh: true, safetyGate: false）在飞计算
    const pRevalidate = gate.run(
      key,
      () => {
        calls += 1;
        return revalidateDeferred.promise;
      },
      { fresh: true },
    );

    // 2) 同键并发普通 revalidate 合并到同一飞行（防踩踏）
    const pRevalidate2 = gate.run(
      key,
      () => {
        calls += 1;
        return Promise.resolve(['should-not-run']);
      },
      { fresh: true },
    );
    expect(pRevalidate2).toBe(pRevalidate);
    expect(calls).toBe(1);

    // 3) 同一时刻 safetyGate 到来：绝不能复用 pRevalidate，必须作废旧飞行并独立触发新 compute
    const pSafety = gate.run(
      key,
      () => {
        calls += 1;
        return safetyDeferred.promise;
      },
      { fresh: true, safetyGate: true },
    );
    expect(pSafety).not.toBe(pRevalidate);
    expect(calls).toBe(2);

    revalidateDeferred.resolve(['stale-from-revalidate']);
    safetyDeferred.resolve(['fresh-from-safety-gate']);
    expect(await pRevalidate).toEqual(['stale-from-revalidate']);
    expect(await pSafety).toEqual(['fresh-from-safety-gate']);
  });
});
