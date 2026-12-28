/**
 * 「引擎侧上下文降级 → 本地历史重播」的回归锚点（2026-09-26 事故批次）。
 *
 * 两个真机故障：
 *  ① claude 毒 id 死循环：`engineSessionId` 指向**从未落盘**的 transcript（我方预生成
 *     UUID，CLI 只有处理过消息才写文件）→ 每次唤醒都 `--resume` 一个不存在的 id →
 *     CLI 1.4s 秒退 → `engine-exited` 只摘 adapter 不清 id → 循环 20 分钟（由手机端每次
 *     打开会话的 warmUp 反复驱动）。
 *  ② 降级补种恒落 40k 地板：预算 = 窗口的一半，而窗口只从**运行时内存**取（重启即空）
 *     → 实测 22 次降级里 16 次的种子字符精确贴着 40000（全量 3.37M 的 1.2%）。
 *
 * 本文件锁四件事：预检清死 id、窗口持久化、窗口感知预算 + keep-prose 档、降级披露。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '', resolved: 0 }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('./modelContextWindow', () => ({
  resolveModelContextWindow: async () => state.resolved,
}));

import type { EngineEvent, SessionMeta, UnifiedMessage } from '@shared/types';
import { log } from '../log/logger';
import { PiAdapter } from './pi/PiAdapter';
import { FakePiChannel } from './pi/fixtures/fakeChannel';
import { OMP_PLUGIN } from './plugins/omp.plugin';
import { PI_PLUGIN } from './plugins/pi.plugin';
import { SessionManager } from './SessionManager';
import {
  createTestLiveSession,
  createTestSessionManager,
  hookMethod,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-seeddowngrade-'));
  dirs.push(state.dir);
  state.resolved = 0;
});

function makeSM(): SessionManager {
  const { sm } = createTestSessionManager(state.dir);
  return sm;
}

function metaOf(id: string, partial: Partial<SessionMeta> = {}): SessionMeta {
  return makeTestSessionMeta(id, 'omp', {
    cwd: '',
    chatMode: 'chat',
    modelId: 'workbuddy/global:deepseek-v4.1-flash',
    createdAt: 0,
    updatedAt: 0,
    ...partial,
  });
}

function inject(sm: SessionManager, meta: SessionMeta, msgs: UnifiedMessage[] = []) {
  const seam = sessionManagerSeam(sm);
  seam.sessions.set(meta.id, createTestLiveSession(meta));
  for (const m of msgs) seam.messageStore.append(meta.id, m);
  return seam;
}

const userMsg = (n: number): UnifiedMessage => ({ kind: 'user', id: `u${n}`, turnId: n, text: `提问 ${n}`, createdAt: n });
const textMsg = (n: number, text = `回答 ${n}`): UnifiedMessage => ({ kind: 'text', id: `a${n}`, turnId: n, text, streaming: false, createdAt: n });
const toolMsg = (n: number, text: string): UnifiedMessage => ({
  kind: 'tool_call', id: `t${n}`, turnId: n, toolCallId: `tc${n}`, title: `跑命令 ${n}`,
  toolKind: 'bash', status: 'completed', content: { text }, createdAt: n,
});
/** 3 轮历史，每轮带一条工具输出（够触发切点与计数）。 */
const history = (): UnifiedMessage[] => {
  const out: UnifiedMessage[] = [];
  for (let i = 1; i <= 3; i++) out.push(userMsg(i), textMsg(i), toolMsg(i, '出'.repeat(2_000)));
  return out;
};

describe('S3 窗口持久化 + S4 窗口感知预算', () => {
  it('★ 持久化窗口在场 → 预算按窗口的一半，而非 40k 地板', () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1', { contextWindow: 1_000_000 }), history());
    // 1M 窗口 → 500k（replaySeedBudget 口径）
    expect(it.replaySeedBudgetForSync('s1')).toBe(500_000);
  });

  it('窗口未知 → 回落 40k 地板（可投递性优先，不猜值）', () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1'), history());
    expect(it.replaySeedBudgetForSync('s1')).toBe(40_000);
  });

  it('usage.update 落盘窗口；同值不重复写（变更守卫）', () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1'), history());
    it.onEngineEvent('s1', { type: 'usage.update', used: 100, size: 200_000 });
    expect(it.sessions.get('s1')!.meta.contextWindow).toBe(200_000);
    it.onEngineEvent('s1', { type: 'usage.update', used: 150, size: 200_000 });
    expect(it.sessions.get('s1')!.meta.contextWindow).toBe(200_000); // 值未变，仍正确
    it.onEngineEvent('s1', { type: 'usage.update', used: 150, size: 1_000_000 });
    expect(it.sessions.get('s1')!.meta.contextWindow).toBe(1_000_000);
  });

  it('size=0 不覆盖已持久化的窗口（引擎报不出时不能把已知值擦掉）', () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1', { contextWindow: 500_000 }), history());
    it.onEngineEvent('s1', { type: 'usage.update', used: 100, size: 0 });
    expect(it.sessions.get('s1')!.meta.contextWindow).toBe(500_000);
  });
});

describe('S4 补种换 keep-prose 档 + 披露真账', () => {
  it('补种返回真账（轮数/保留输出数）且种子已写入', async () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1', { contextWindow: 1_000_000 }), history());
    const r = await it.seedHistoryFor('s1');
    expect(r.wrote).toBe(true);
    expect(r.budget).toBe(500_000);
    expect(r.stats?.turns).toBe(3);
    expect(it.sessions.get('s1')!.meta.contextSeed).toBeTruthy();
  });

  it('已是同一份种子（startsWith 命中）→ 不重复灌（防重入双份）；显式 replayOriginal 穿透守卫且保留一次 trailingOnly', async () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1', { contextWindow: 1_000_000 }), history());
    const r1 = await it.seedHistoryFor('s1');
    expect(r1.wrote).toBe(true);
    expect(r1.reason).toBe('wrote');
    const r2 = await it.seedHistoryFor('s1');
    expect(r2.wrote).toBe(false);
    expect(r2.reason).toBe('idempotent');

    // contextSeedIsHandover=true 时，无 replayOriginal 仍早退，显式 replayOriginal 可刷新且 trailing 注记仅保留一次
    const meta = it.sessions.get('s1')!.meta;
    meta.contextSeed = `${meta.contextSeed}\n\nTRAILING_ONCE_NOTE`;
    meta.contextSeedIsHandover = true;
    const rHandoverGuard = await it.seedHistoryFor('s1');
    expect(rHandoverGuard.wrote).toBe(false);
    expect(rHandoverGuard.reason).toBe('already-handover');

    const rReplay = await it.seedHistoryFor('s1', { replayOriginal: false });
    expect(rReplay.wrote).toBe(true);
    expect(rReplay.reason).toBe('wrote');
    expect(meta.contextSeed!.split('TRAILING_ONCE_NOTE')).toHaveLength(2);
  });

  it('★ 空会话切号 / 首轮失败 replayOriginal 剥除尾条 user 后无历史：不写空 <history> 信封', async () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('empty', { engine: 'antigravity', contextWindow: 1_000_000 }), []);
    const rEmpty = await it.seedHistoryFor('empty', { replayOriginal: false });
    expect(rEmpty.wrote).toBe(false);
    expect(it.sessions.get('empty')!.meta.contextSeed).toBeUndefined();

    // 首轮仅有一条 user + thinking + turn_end 且 replayOriginal=true → dropTailUser 后为空，不得写空信封。
    const firstTurnOnly: UnifiedMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '首条提问', createdAt: 1 },
      { kind: 'thinking', id: 'th1', turnId: 1, text: '思考中', streaming: false, createdAt: 2 },
      { kind: 'turn_end', id: 'te1', turnId: 1, stopReason: 'error', createdAt: 3 },
    ];
    inject(sm, metaOf('turn1-fail', { engine: 'antigravity', contextWindow: 1_000_000 }), firstTurnOnly);
    const rTurn1 = await it.seedHistoryFor('turn1-fail', { replayOriginal: true });
    expect(rTurn1.wrote).toBe(false);
    expect(it.sessions.get('turn1-fail')!.meta.contextSeed).toBeUndefined();

    // 仅含 thinking / turn_end（无任何可渲染正文）→ 同样不得写空 <history> 信封。
    const nonRenderable: UnifiedMessage[] = [
      { kind: 'thinking', id: 'th2', turnId: 1, text: '内部思考', streaming: false, createdAt: 1 },
      { kind: 'turn_end', id: 'te2', turnId: 1, stopReason: 'end_turn', createdAt: 2 },
    ];
    inject(sm, metaOf('non-renderable', { engine: 'antigravity', contextWindow: 1_000_000 }), nonRenderable);
    const rNonRenderable = await it.seedHistoryFor('non-renderable');
    expect(rNonRenderable.wrote).toBe(false);
    expect(it.sessions.get('non-renderable')!.meta.contextSeed).toBeUndefined();

    // 空历史但已有未消费 contextSeed → 原样保留，不得在前面拼空信封。
    inject(sm, metaOf('has-seed', { engine: 'antigravity', contextWindow: 1_000_000, contextSeed: 'EXISTING_SEED' }), []);
    const rKeep = await it.seedHistoryFor('has-seed');
    expect(rKeep.wrote).toBe(false);
    expect(it.sessions.get('has-seed')!.meta.contextSeed).toBe('EXISTING_SEED');
  });
});

describe('S6 种子存活：失败回合不销毁种子', () => {
  it('★ turn.ended(error) 在途 → 置「本回合失败」判定（promptInner 据此保留种子）', () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1'), history());
    it.seedPreserve.add('s1'); // 模拟 promptInner 已挂标记
    it.onEngineEvent('s1', { type: 'turn.ended', turnId: 1, stopReason: 'error' });
    // 失败判定已记下 = 清种子那一步会跳过（「无损」在失败回合的关键）
    expect(it.seedErroredTurns.has('s1')).toBe(true);
  });

  it('turn.ended(成功) → 清标记且**不**记失败（正常路径照常销毁一次性种子）', () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1'), history());
    it.seedPreserve.add('s1');
    it.onEngineEvent('s1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    expect(it.seedPreserve.has('s1')).toBe(false);
    expect(it.seedErroredTurns.has('s1')).toBe(false);
  });

  it('★ 静默路径（适配器 resolve 但一个 turn.ended 都没发）→ 不得误判为失败', () => {
    // 这是设计缺陷的回归锚点：早期实现用「保留标记还在」当「失败了」，于是任何
    // 「resolve 了却没发 turn.ended」的适配器都会让种子**永久留存**（一次性种子语义被
    // 破坏，每条消息都重复附带全量历史）。故判据改为「本回合是否真的报过 error」。
    const sm = makeSM();
    const it = inject(sm, metaOf('s1'), history());
    it.seedPreserve.add('s1');
    // 不发任何事件，直接读判定（模拟 promptInner 收尾）
    expect(it.seedErroredTurns.has('s1')).toBe(false);
  });
});

describe('claude 毒 id：预检与反应式降级', () => {
  it('resumeDowngraded 旗标 + 本地有历史 → 补种（且旗标不落 meta）', () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1', { engine: 'claude', modelId: 'sonnet' }), history());
    it.onEngineEvent('s1', {
      type: 'session.meta',
      patch: { engineSessionId: 'new-id', resumeDowngraded: true },
    });
    const meta = it.sessions.get('s1')!.meta;
    expect(meta.engineSessionId).toBe('new-id');
    expect(Reflect.get(meta, 'resumeDowngraded')).toBeUndefined(); // 瞬态旗标不得落进 meta
  });

  it('无本地历史的空会话 → 不补种（引擎侧本就白纸）', () => {
    const sm = makeSM();
    const it = inject(sm, metaOf('s1', { engine: 'claude', modelId: 'sonnet' }));
    it.onEngineEvent('s1', { type: 'session.meta', patch: { engineSessionId: 'new-id', resumeDowngraded: true } });
    expect(it.sessions.get('s1')!.meta.contextSeed).toBeUndefined();
  });
});

describe('Pi 延迟建档与毒 id 防重播 / 防双重种子', () => {
  function attachPiFakeRuntime(sm: SessionManager, resolveSessionFile: () => string) {
    const it = sessionManagerSeam(sm);
    const seenResumeIds: Array<string | undefined> = [];
    it.setBuildAdapter(async (meta, resumeSessionId) => {
      seenResumeIds.push(resumeSessionId);
      const sessionDir = join(state.dir, 'pi-sessions');
      mkdirSync(sessionDir, { recursive: true });
      const ch = new FakePiChannel();
      ch.stateOverride = { sessionFile: resolveSessionFile() };
      return new PiAdapter(
        {
          cwd: meta.cwd || state.dir,
          sessionDir,
          permissionMode: meta.permissionMode,
          resumeSessionId,
          quietResumeFallback: !meta.contextSeed,
          turnTimeoutMin: 0,
          createChannel: (opts) => ch.attach(opts),
          probeVersion: () => '1.6.0',
          resolveSpawn: (args) => ({ command: 'pi', args }),
        },
        it.adapterEventSink(meta.id, it.sessions.get(meta.id)?.adapterEpoch ?? 0),
      );
    });
    return { it, seenResumeIds };
  }

  it('★ PI_PLUGIN.isMissingResumeTarget：仅真实落盘文件放行，空串或缺失文件均判定缺失', () => {
    const existing = join(state.dir, 'real-pi.jsonl');
    writeFileSync(existing, '{"type":"session"}\n');
    expect(PI_PLUGIN.isMissingResumeTarget?.('')).toBe(true);
    expect(PI_PLUGIN.isMissingResumeTarget?.('   ')).toBe(true);
    expect(PI_PLUGIN.isMissingResumeTarget?.(join(state.dir, 'missing-pi.jsonl'))).toBe(true);
    expect(PI_PLUGIN.isMissingResumeTarget?.(existing)).toBe(false);
  });

  function makeOmpTitleSlot(title: string, updatedAt = '2026-12-25T00:49:00.000Z'): string {
    const base = JSON.stringify({ type: 'title', v: 1, title, source: 'auto', updatedAt, pad: '' });
    return JSON.stringify({
      type: 'title',
      v: 1,
      title,
      source: 'auto',
      updatedAt,
      pad: ' '.repeat(Math.max(0, 255 - Buffer.byteLength(base, 'utf8'))),
    });
  }

  it('★ OMP_PLUGIN.isMissingResumeTarget：仅放行合法 session 头及物理首行合规 19.x title 槽，严拒非法前置/BOM+title', () => {
    const valid = join(state.dir, 'real-omp.jsonl');
    const titleFirst = join(state.dir, 'real-omp-19-title-first.jsonl');
    const titleBlankSession = join(state.dir, 'title-blank-session-omp.jsonl');
    const blankThenSession = join(state.dir, 'blank-then-session-omp.jsonl');
    const titleOnly = join(state.dir, 'title-only-omp.jsonl');
    const titleThenMsg = join(state.dir, 'title-then-msg-omp.jsonl');
    const badBeforeSession = join(state.dir, 'bad-before-session-omp.jsonl');
    const bomTitleFirst = join(state.dir, 'bom-title-first-omp.jsonl');
    const incompleteTitle = join(state.dir, 'incomplete-title-omp.jsonl');
    const badTitleSource = join(state.dir, 'bad-title-source-omp.jsonl');
    const titleChangeFirst = join(state.dir, 'title-change-first-omp.jsonl');
    const sessionInfoFirst = join(state.dir, 'session-info-first-omp.jsonl');
    const fakePreambleFirst = join(state.dir, 'fake-preamble-first-omp.jsonl');
    const doubleTitleFirst = join(state.dir, 'double-title-first-omp.jsonl');
    const blankThenTitle = join(state.dir, 'blank-then-title-omp.jsonl');
    const nonObjectPrefix = join(state.dir, 'non-object-prefix-omp.jsonl');
    const bad = join(state.dir, 'bad-omp.jsonl');
    const empty = join(state.dir, 'empty-omp.jsonl');
    const titleSlot = makeOmpTitleSlot('排查 OMP 恢复回归');
    expect(Buffer.byteLength(`${titleSlot}\n`, 'utf8')).toBe(256);
    const sessionLine = JSON.stringify({
      type: 'session',
      version: 3,
      id: '019c1234-5678-7000-8000-000000000001',
      timestamp: '2026-12-25T00:49:00.000Z',
      cwd: state.dir,
    });

    writeFileSync(valid, '{"type":"session","version":3}\n');
    writeFileSync(
      titleFirst,
      `${titleSlot}\n${sessionLine}\n{"type":"message","id":"u1","parentId":null,"message":{"role":"user","content":[{"type":"text","text":"hi"}]}}\n`,
    );
    writeFileSync(titleBlankSession, `${titleSlot}\n\n${sessionLine}\n`);
    writeFileSync(blankThenSession, `\n${sessionLine}\n`);
    writeFileSync(titleOnly, `${titleSlot}\n`);
    writeFileSync(
      titleThenMsg,
      `${titleSlot}\n{"type":"message","id":"u1","parentId":null,"message":{"role":"user","content":[{"type":"text","text":"hi"}]}}\n`,
    );
    writeFileSync(badBeforeSession, `{"type":"not-session"}\n${sessionLine}\n`);
    // OMP updateSessionTitle 从偏移 0 盲覆写 256 字节且 readTextSync 不剥 BOM，故 BOM + title 不可放行给 omp --session
    writeFileSync(bomTitleFirst, `\uFEFF${titleSlot}\n${sessionLine}\n`);
    writeFileSync(incompleteTitle, `{"type":"title"}\n${sessionLine}\n`);
    writeFileSync(
      badTitleSource,
      `${JSON.stringify({ type: 'title', v: 1, title: 'x', source: 'other', updatedAt: '2026-12-25T00:49:00.000Z', pad: '' })}\n${sessionLine}\n`,
    );
    writeFileSync(
      titleChangeFirst,
      `${JSON.stringify({ type: 'title_change', id: 'tc1', parentId: null, title: 'x', source: 'auto' })}\n${sessionLine}\n`,
    );
    writeFileSync(sessionInfoFirst, `{"type":"session_info","name":"x"}\n${sessionLine}\n`);
    writeFileSync(fakePreambleFirst, `{"type":"foo","v":1,"pad":""}\n${sessionLine}\n`);
    writeFileSync(doubleTitleFirst, `${titleSlot}\n${titleSlot}\n${sessionLine}\n`);
    writeFileSync(blankThenTitle, `\n${titleSlot}\n${sessionLine}\n`);
    writeFileSync(nonObjectPrefix, `null\n${sessionLine}\n`);
    writeFileSync(bad, '{"type":"not-session"}\n');
    writeFileSync(empty, '');

    expect(OMP_PLUGIN.isMissingResumeTarget?.('', state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.('   ', state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(join(state.dir, 'missing-omp.jsonl'), state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(empty, state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(bad, state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(titleOnly, state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(titleThenMsg, state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(badBeforeSession, state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(bomTitleFirst, state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(incompleteTitle, state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(badTitleSource, state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(titleChangeFirst, state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(sessionInfoFirst, state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(fakePreambleFirst, state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(doubleTitleFirst, state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(blankThenTitle, state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(nonObjectPrefix, state.dir)).toBe(true);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(valid, state.dir)).toBe(false);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(titleFirst, state.dir)).toBe(false);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(titleBlankSession, state.dir)).toBe(false);
    expect(OMP_PLUGIN.isMissingResumeTarget?.(blankThenSession, state.dir)).toBe(false);
  });

  it('★ OMP 19.x title-first 会话在空闲回收后重开：不误判缺失、保留原 engineSessionId、绝不降级重播历史', async () => {
    const sm = makeSM();
    const ompFile = join(state.dir, '2026-12-25T00-49-00-000Z_019c1234-5678-7000-8000-000000000002.jsonl');
    const titleSlot = makeOmpTitleSlot('旧会话恢复验证');
    writeFileSync(
      ompFile,
      `${titleSlot}\n${JSON.stringify({
        type: 'session',
        version: 3,
        id: '019c1234-5678-7000-8000-000000000002',
        timestamp: '2026-12-25T00:49:00.000Z',
        cwd: state.dir,
      })}\n{"type":"message","id":"u1","parentId":null,"message":{"role":"user","content":[{"type":"text","text":"hi"}]}}\n`,
    );

    const seenResumeIds: Array<string | undefined> = [];
    const it = sessionManagerSeam(sm);
    let freshCounter = 0;
    it.setBuildAdapter(async (_meta, resumeSessionId) => {
      seenResumeIds.push(resumeSessionId);
      const sessionFile = resumeSessionId ?? join(state.dir, `fresh-omp-${++freshCounter}.jsonl`);
      return makeFakeEngineAdapter({
        start: async () => ({ engineSessionId: sessionFile }),
        dispose: async () => undefined,
      });
    });

    const meta = metaOf('omp-title-first', {
      engine: 'omp',
      cwd: state.dir,
      engineSessionId: ompFile,
      contextWindow: 1_000_000,
    });
    inject(sm, meta, history());

    await sm.warmUp(meta.id);
    expect(seenResumeIds).toEqual([ompFile]);
    expect(meta.engineSessionId).toBe(ompFile);
    expect(meta.contextSeed).toBeUndefined();

    // 模拟空闲回收后重新打开旧会话
    it.suspendAdapter(it.sessions.get(meta.id)!, 'idle-sweep');
    await sm.warmUp(meta.id);

    expect(seenResumeIds).toEqual([ompFile, ompFile]);
    expect(meta.engineSessionId).toBe(ompFile);
    expect(meta.contextSeed).toBeUndefined();
    expect(sm.getMessages(meta.id).some((m) => m.kind === 'system' && m.text.includes('未能恢复'))).toBe(false);
  });

  it('★ OMP 幽灵锚点被清空后启动的新会话尚未落盘（返回空 id）：空闲回收再重开绝不二次降级、绝不重复弹「未能恢复」，且降级 ready 日志如实记 resumed:false', async () => {
    const sm = makeSM();
    const logSpy = vi.spyOn(log, 'info');
    const forwardSpy = hookMethod<[string, EngineEvent], void>(sm, 'forward');
    try {
      const ghostFile = join(state.dir, '2026-12-25T05-10-36-356Z_01a2ab9b-ae44-776d-b36f-ad4d3b549d28.jsonl');
      const seenResumeIds: Array<string | undefined> = [];
      const it = sessionManagerSeam(sm);
      it.setBuildAdapter(async (_meta, resumeSessionId) => {
        seenResumeIds.push(resumeSessionId);
        // 模拟修复后的 OmpAdapter：新会话文件尚未落盘前 start() 严格返回空串（契约 604）
        return makeFakeEngineAdapter({
          start: async () => ({ engineSessionId: '' }),
          dispose: async () => undefined,
        });
      });

      const meta = metaOf('omp-ghost-recovery', {
        engine: 'omp',
        cwd: state.dir,
        engineSessionId: ghostFile,
        contextWindow: 1_000_000,
      });
      inject(sm, meta, history());

      await sm.warmUp(meta.id);
      expect(seenResumeIds).toEqual([undefined]);
      expect(meta.engineSessionId).toBeUndefined();
      expect(
        forwardSpy.calls.some(
          ([sid, ev]) => sid === meta.id && ev.type === 'session.meta' && ev.patch.engineSessionId === '',
        ),
      ).toBe(true);
      const readyCalls = logSpy.mock.calls.filter(
        ([scope, msg, data]) =>
          scope === 'session' &&
          msg === 'engine runtime ready' &&
          (data as Record<string, unknown> | undefined)?.sessionId === meta.id,
      );
      expect(readyCalls).toHaveLength(1);
      expect((readyCalls[0]![2] as Record<string, unknown>).resumed).toBe(false);
      const noticesAfterFirst = sm.getMessages(meta.id).filter((m) => m.kind === 'system' && m.text.includes('未能恢复'));
      expect(noticesAfterFirst).toHaveLength(1);
      const seedAfterFirst = meta.contextSeed;
      expect(seedAfterFirst).toBeTruthy();

      // 模拟未发消息前空闲回收后再次打开：不得再报「未能恢复」，不得叠种
      it.suspendAdapter(it.sessions.get(meta.id)!, 'idle-sweep');
      await sm.warmUp(meta.id);
      expect(seenResumeIds).toEqual([undefined, undefined]);
      expect(meta.engineSessionId).toBeUndefined();
      expect(sm.getMessages(meta.id).filter((m) => m.kind === 'system' && m.text.includes('未能恢复'))).toHaveLength(1);
      expect(meta.contextSeed).toBe(seedAfterFirst);
    } finally {
      forwardSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('★ 降级披露公告绝不回流 <history> 种子，重复降级（含存量被污染种子）幂等收敛不堆叠多条「未能恢复」', async () => {
    const sm = makeSM();
    const it = sessionManagerSeam(sm);
    const ghostA = join(state.dir, 'ghost-a.jsonl');
    const ghostB = join(state.dir, 'ghost-b.jsonl');
    const ghostC = join(state.dir, 'ghost-c.jsonl');
    it.setBuildAdapter(async () =>
      makeFakeEngineAdapter({
        start: async () => ({ engineSessionId: '' }),
        dispose: async () => undefined,
      }),
    );

    const meta = metaOf('omp-dedup-notice', {
      engine: 'omp',
      cwd: state.dir,
      engineSessionId: ghostA,
      contextWindow: 1_000_000,
    });
    inject(sm, meta, history());

    // 第 1 次降级：写出干净种子（不含降级公告）+ 追加 1 条「未能恢复」
    await sm.warmUp(meta.id);
    const seed1 = meta.contextSeed ?? '';
    expect(seed1).toBeTruthy();
    expect(seed1).not.toContain('未能恢复自己的会话记录');
    expect(sm.getMessages(meta.id).filter((m) => m.kind === 'system' && m.text.includes('未能恢复'))).toHaveLength(1);

    // 即使此后再次出现失效锚点（无新回合）：seedHistoryFor 必须命中幂等（wrote:false），种子与公告均不增殖
    it.suspendAdapter(it.sessions.get(meta.id)!, 'idle-sweep');
    meta.engineSessionId = ghostB;
    await sm.warmUp(meta.id);
    expect(meta.contextSeed).toBe(seed1);
    expect(sm.getMessages(meta.id).filter((m) => m.kind === 'system' && m.text.includes('未能恢复'))).toHaveLength(1);

    // 存量被旧构建污染的种子（在 </history> 内部夹带了旧公告）：再次降级时应清洗种子，且尾部已有同公告时原位收敛不追加第 2 条
    it.suspendAdapter(it.sessions.get(meta.id)!, 'idle-sweep');
    const polluted = seed1.replace(
      '\n</history>',
      '\n【系统】⚠ Oh My Pi 未能恢复自己的会话记录，已按新会话继续（3/3 轮历史已重播）\n</history>',
    );
    expect(polluted).not.toBe(seed1);
    meta.contextSeed = polluted;
    meta.engineSessionId = ghostC;
    await sm.warmUp(meta.id);
    expect(meta.contextSeed).toBe(seed1);
    expect(sm.getMessages(meta.id).filter((m) => m.kind === 'system' && m.text.includes('未能恢复'))).toHaveLength(1);

    // 原位 patch 分支：当尾部已有降级公告但明细变化（如旧预算/旧文案）且后面跟着普通系统消息时，原位更新原 id 不追加第 2 条
    const existingNotice = sm
      .getMessages(meta.id)
      .find((m): m is Extract<UnifiedMessage, { kind: 'system' }> => m.kind === 'system' && m.text.includes('未能恢复'))!;
    it.messageStore.patch(meta.id, existingNotice.id, (prev) =>
      prev.kind === 'system' ? { ...prev, detail: '旧明细占位' } : prev,
    );
    it.messageStore.append(meta.id, { kind: 'system', id: 'other-sys-tail', turnId: -1, text: 'MCP 注入面降级', createdAt: 999 });
    const patchedForwardSpy = hookMethod<[string, UnifiedMessage, string | null], void>(sm, 'forwardPatchedMessage');
    try {
      it.suspendAdapter(it.sessions.get(meta.id)!, 'idle-sweep');
      meta.contextSeed = polluted;
      meta.engineSessionId = join(state.dir, 'ghost-patch.jsonl');
      await sm.warmUp(meta.id);
      const afterPatchNotices = sm
        .getMessages(meta.id)
        .filter((m): m is Extract<UnifiedMessage, { kind: 'system' }> => m.kind === 'system' && m.text.includes('未能恢复'));
      expect(afterPatchNotices).toHaveLength(1);
      expect(afterPatchNotices[0]!.id).toBe(existingNotice.id);
      expect(afterPatchNotices[0]!.detail).not.toBe('旧明细占位');
      expect(patchedForwardSpy.calls.some(([sid, msg]) => sid === meta.id && msg.id === existingNotice.id)).toBe(true);
    } finally {
      patchedForwardSpy.mockRestore();
    }

    // 跨引擎切换分割线 ⇄ 边界：绝不越过 ⇄ 改写切换前的旧引擎降级公告，应在分割线下方新增
    it.messageStore.append(meta.id, {
      kind: 'system',
      id: 'switch-div-1',
      turnId: -1,
      text: '⇄ Oh My Pi → Claude Code',
      createdAt: 1000,
    });
    it.suspendAdapter(it.sessions.get(meta.id)!, 'idle-sweep');
    meta.contextSeed = undefined;
    meta.engineSessionId = join(state.dir, 'ghost-after-switch.jsonl');
    await sm.warmUp(meta.id);
    const noticesAfterSwitch = sm.getMessages(meta.id).filter((m) => m.kind === 'system' && m.text.includes('未能恢复'));
    expect(noticesAfterSwitch).toHaveLength(2);
    expect(noticesAfterSwitch[0]!.id).toBe(existingNotice.id);

    // 发生真实新回合后若再次降级：允许追加新的披露公告（不误吞跨回合真实降级）
    it.messageStore.append(meta.id, userMsg(99));
    it.messageStore.append(meta.id, textMsg(99));
    it.suspendAdapter(it.sessions.get(meta.id)!, 'idle-sweep');
    meta.contextSeed = undefined;
    meta.engineSessionId = join(state.dir, 'ghost-after-turn.jsonl');
    await sm.warmUp(meta.id);
    expect(sm.getMessages(meta.id).filter((m) => m.kind === 'system' && m.text.includes('未能恢复'))).toHaveLength(3);
    expect(meta.contextSeed).not.toContain('未能恢复自己的会话记录');
  });

  it('★ 切入 Pi → 休眠回收 → 再次 warmUp（未发首条消息前）：绝不落假 engineSessionId、绝不报 pi-resume-missing、种子不翻倍', async () => {
    const sm = makeSM();
    const events: EngineEvent[] = [];
    let spawnCount = 0;
    const { it, seenResumeIds } = attachPiFakeRuntime(sm, () => {
      spawnCount += 1;
      return join(state.dir, 'pi-sessions', `unflushed-${spawnCount}.jsonl`);
    });
    const srcMeta = metaOf('src', { cwd: state.dir, contextWindow: 200_000 });
    inject(sm, srcMeta, history());

    const switched = await sm.forkToEngine('src', 'pi', { handover: { mode: 'full' } });
    const initialSeed = switched.contextSeed;
    expect(initialSeed).toBeTruthy();
    expect(switched.contextSeedIsHandover).toBe(true);
    sm.subscribe(switched.id, (ev) => events.push(ev));

    await sm.warmUp(switched.id);
    expect(switched.engineSessionId).toBeUndefined();
    expect(switched.contextSeed).toBe(initialSeed);

    it.suspendAdapter(it.sessions.get(switched.id)!, 'idle-sweep');
    await sm.warmUp(switched.id);

    expect(seenResumeIds).toEqual([undefined, undefined]);
    expect(switched.engineSessionId).toBeUndefined();
    expect(switched.contextSeed).toBe(initialSeed);
    expect(events.filter((e) => e.type === 'error')).toEqual([]);
    expect(sm.getMessages(switched.id).some((m) => m.kind === 'system' && m.text.includes('未能恢复'))).toBe(false);
  });

  it('★ 历史遗留死 engineSessionId + 交接种子：启动前清死 id，绝不重复报恢复失败也不把交接种子翻倍', async () => {
    const sm = makeSM();
    const { it, seenResumeIds } = attachPiFakeRuntime(sm, () => join(state.dir, 'pi-sessions', 'fresh-unflushed.jsonl'));
    const handoverSeed = '<history>HANDOVER_SEED</history>';
    const meta = metaOf('legacy-handover', {
      engine: 'pi',
      cwd: state.dir,
      chained: true,
      parentId: 'src',
      engineSessionId: join(state.dir, 'pi-sessions', 'never-flushed.jsonl'),
      contextSeed: handoverSeed,
      contextSeedIsHandover: true,
      contextWindow: 200_000,
    });
    inject(sm, meta, history());

    await it.startRuntime(it.sessions.get(meta.id)!);

    expect(seenResumeIds).toEqual([undefined]);
    expect(meta.engineSessionId).toBeUndefined();
    expect(meta.contextSeed).toBe(handoverSeed);
    expect(sm.getMessages(meta.id).some((m) => m.kind === 'error')).toBe(false);
    expect(sm.getMessages(meta.id).some((m) => m.kind === 'system' && m.text.includes('未能恢复'))).toBe(false);
  });

  it('★ 仅报错卡无对话轮次（0 轮）时缺失 resume 目标：清死 id 且不发「0/0 轮历史已重播」警示', async () => {
    const sm = makeSM();
    const { it, seenResumeIds } = attachPiFakeRuntime(sm, () => join(state.dir, 'pi-sessions', 'fresh-err.jsonl'));
    const meta = metaOf('err-only', {
      engine: 'pi',
      cwd: state.dir,
      engineSessionId: join(state.dir, 'pi-sessions', 'never-flushed-err.jsonl'),
      contextWindow: 200_000,
    });
    inject(sm, meta, [{ kind: 'error', id: 'e1', turnId: -1, message: 'Pi 模型切换失败', createdAt: 1 }]);

    await it.startRuntime(it.sessions.get(meta.id)!);

    expect(seenResumeIds).toEqual([undefined]);
    expect(meta.engineSessionId).toBeUndefined();
    expect(meta.contextSeed).toBeUndefined();
    expect(sm.getMessages(meta.id).some((m) => m.kind === 'system' && m.text.includes('未能恢复'))).toBe(false);
  });

  it('★ 持有 contextSeedIsHandover 的会话收到 resumeDowngraded：绝不把交接种子拼成双份', async () => {
    const sm = makeSM();
    const it = inject(
      sm,
      metaOf('handover-pi', {
        engine: 'pi',
        modelId: 'anthropic/claude-sonnet-4',
        contextSeed: 'HANDOVER_SEED_ONLY',
        contextSeedIsHandover: true,
      }),
      history(),
    );

    it.onEngineEvent('handover-pi', { type: 'session.meta', patch: { resumeDowngraded: true } });
    await it.seedInflight.get('handover-pi');

    expect(it.sessions.get('handover-pi')!.meta.contextSeed).toBe('HANDOVER_SEED_ONLY');
  });

  it('★ 持有未投递 contextSeed 的空闲会话 fork：走种子分支而非原生 fork/forkSource（不丢上下文）', async () => {
    const sm = makeSM();
    const calls: string[] = [];
    const it = inject(
      sm,
      metaOf('pi-with-seed', {
        engine: 'pi',
        cwd: state.dir,
        contextSeed: '<history>PENDING</history>',
        contextSeedIsHandover: true,
        contextWindow: 200_000,
      }),
      history(),
    );
    it.sessions.get('pi-with-seed')!.adapter = makeFakeEngineAdapter({
      fork: async () => {
        calls.push('fork');
        return { engineSessionId: 'should-not-run' };
      },
      forkSource: async () => {
        calls.push('forkSource');
        return { threadId: 'should-not-run' };
      },
      dispose: async () => undefined,
    });

    const branch = await sm.fork('pi-with-seed');

    expect(calls).toEqual([]);
    expect(branch.engineSessionId).toBeUndefined();
    expect(branch.forkPendingFromId).toBeUndefined();
    expect(branch.contextSeed).toContain('提问 1');
    expect(branch.contextSeedIsHandover).toBe(true);
  });

  it('★ Pi forkPendingFromId 缺失并在启动降级返回空 id 后立即清标记，二次 warmUp 不重复报分叉源缺失', async () => {
    const sm = makeSM();
    const events: EngineEvent[] = [];
    const missingSrc = join(state.dir, 'pi-sessions', 'deleted-parent.jsonl');
    const seenForkFrom: Array<string | undefined> = [];
    const it = sessionManagerSeam(sm);
    let idx = 0;
    it.setBuildAdapter(async (meta, resumeSessionId) => {
      seenForkFrom.push(resumeSessionId ? undefined : meta.forkPendingFromId);
      idx += 1;
      const sessionDir = join(state.dir, 'pi-sessions');
      mkdirSync(sessionDir, { recursive: true });
      const ch = new FakePiChannel();
      ch.stateOverride = { sessionFile: join(sessionDir, `fork-child-${idx}.jsonl`) };
      return new PiAdapter(
        {
          cwd: meta.cwd || state.dir,
          sessionDir,
          permissionMode: meta.permissionMode,
          resumeSessionId,
          forkFromSessionPath: resumeSessionId ? undefined : meta.forkPendingFromId,
          turnTimeoutMin: 0,
          createChannel: (opts) => ch.attach(opts),
          probeVersion: () => '1.6.0',
          resolveSpawn: (args) => ({ command: 'pi', args }),
        },
        it.adapterEventSink(meta.id, it.sessions.get(meta.id)?.adapterEpoch ?? 0),
      );
    });

    const child = metaOf('fork-child', {
      engine: 'pi',
      cwd: state.dir,
      parentId: 'src',
      forkPendingFromId: missingSrc,
      contextWindow: 200_000,
    });
    inject(sm, child, history());
    sm.subscribe(child.id, (ev) => events.push(ev));

    await sm.warmUp(child.id);
    expect(child.forkPendingFromId).toBeUndefined();
    expect(child.engineSessionId).toBeUndefined();

    it.suspendAdapter(it.sessions.get(child.id)!, 'idle-sweep');
    await sm.warmUp(child.id);

    expect(seenForkFrom).toEqual([missingSrc, undefined]);
    const forkMissingErrors = events.filter((e) => e.type === 'error' && e.code === 'pi-fork-source-missing');
    expect(forkMissingErrors).toHaveLength(1);
  });
});
