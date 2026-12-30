/**
 * StarPromptService 单测（node 环境，零 Electron 依赖）：
 *   1) 三段式绘制确认浮出（candidateReady → claimReveal(revealToken) → confirmReveal(token) 才扣次）；
 *   2) 活动代次保护、瞬时不安静退避重试、isQuiet 异常兜底与 trackOp 无 unhandledRejection；
 *   3) 慢写盘 snooze → dismiss 永久静默不丢失；openRepo 入口撤回候选与双击单飞防开双标签；
 *   4) 读盘分级（EIO 模拟不依赖权限位、futureVersion 禁覆写、双实例同毫秒 COPYFILE_EXCL 留证限 5 份）；
 *   5) 领域总线 FIFO + pendingBind TTL（防 DSH 无 turn 斜杠命令/setGoal 覆写/早期 error 抹除）+ overridden 赛马排除。
 */

import { promises as fsp, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  STAR_PROMPT_MIN_DAYS_RACE,
  STAR_PROMPT_MIN_DAYS_STANDARD,
  STAR_PROMPT_MIN_RACES,
  STAR_PROMPT_MIN_TURNS_STANDARD,
  STAR_PROMPT_SCHEMA_VERSION,
  STAR_PROMPT_SETTLE_DELAY_MS,
  STAR_PROMPT_SNOOZE_MS,
  STAR_PROMPT_STARTUP_GRACE_MS,
  type StarPromptState,
} from '@shared/starPrompt';
import type { SessionMeta } from '@shared/types';
import { createDomainEventBus } from './domainEventBus';
import {
  attachStarPromptDomainBus,
  isStarPromptSuccessStopReason,
  StarPromptService,
  type StarPromptPorts,
} from './starPrompt';

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_TS = new Date(2026, 11, 1, 9, 0, 0).getTime();

let dir: string;
let file: string;
let activeServices: StarPromptService[];

function makeMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'sess-1',
    title: 'Test',
    engine: 'claude',
    cwd: '/tmp/proj',
    status: 'idle',
    createdAt: BASE_TS,
    updatedAt: BASE_TS,
    ...over,
  } as SessionMeta;
}

function seedEligible(extra: Record<string, unknown> = {}): void {
  writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: STAR_PROMPT_SCHEMA_VERSION,
      state: 'pending',
      activeDays: STAR_PROMPT_MIN_DAYS_STANDARD,
      lastActiveDate: '2026-12-01',
      completedTurns: STAR_PROMPT_MIN_TURNS_STANDARD,
      completedRaces: 0,
      promptCount: 0,
      lastPromptedAt: null,
      snoozedUntil: null,
      turnsAtLastPrompt: 0,
      ...extra,
    }),
    'utf8',
  );
}

function makeHarness(over: Partial<StarPromptPorts> = {}) {
  let currentNow = BASE_TS;
  let quiet = true;
  let canPromptFlag = true;
  let canPersistFlag = true;
  const states: StarPromptState[] = [];
  const opened: string[] = [];
  const service = new StarPromptService({
    repo: 'seeyaSisyphus/cyberslots',
    filePath: file,
    canPrompt: () => canPromptFlag,
    canPersist: () => canPersistFlag,
    isQuiet: () => quiet,
    openExternal: (url) => {
      opened.push(url);
    },
    onState: (state) => states.push(state),
    now: () => currentNow,
    ...over,
  });
  activeServices.push(service);
  return {
    service,
    states,
    opened,
    advanceNow: (ms: number) => {
      currentNow += ms;
    },
    setQuiet: (v: boolean) => {
      quiet = v;
    },
    setCanPrompt: (v: boolean) => {
      canPromptFlag = v;
    },
    setCanPersist: (v: boolean) => {
      canPersistFlag = v;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), 'cs-star-prompt-'));
  file = join(dir, 'star-prompt.json');
  activeServices = [];
});

afterEach(async () => {
  for (const s of activeServices) {
    s.dispose();
    await s.flush();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe('StarPromptService — 三段式绘制确认、安静重试与竞态保护', () => {
  it('candidateReady → claimReveal(token) → confirmReveal(token) 才正式扣次落盘', async () => {
    const h = makeHarness();
    seedEligible({
      activeDays: STAR_PROMPT_MIN_DAYS_RACE - 1,
      lastActiveDate: '2026-11-30',
      completedTurns: 5,
      completedRaces: STAR_PROMPT_MIN_RACES - 1,
    });

    h.advanceNow(5_000);
    await h.service.noteRaceCompleted();
    await vi.advanceTimersByTimeAsync(STAR_PROMPT_SETTLE_DELAY_MS + 100);
    expect(await h.service.getState()).toMatchObject({ candidateReady: false, cardVisible: false });

    h.advanceNow(STAR_PROMPT_STARTUP_GRACE_MS);
    await h.service.noteTurnCompleted();
    await vi.advanceTimersByTimeAsync(STAR_PROMPT_SETTLE_DELAY_MS);
    expect(await h.service.getState()).toMatchObject({ candidateReady: true, cardVisible: false });

    const claimed = await h.service.claimReveal();
    expect(claimed.cardVisible).toBe(true);
    expect(claimed.revealToken).toBeTruthy();
    // 领取令牌阶段尚未扣次
    expect((JSON.parse(readFileSync(file, 'utf8')) as { promptCount: number }).promptCount).toBe(0);

    // 错误令牌被拒
    const wrongConfirm = await h.service.confirmReveal('bad-token');
    expect(wrongConfirm.cardVisible).toBe(true);
    expect((JSON.parse(readFileSync(file, 'utf8')) as { promptCount: number }).promptCount).toBe(0);

    // 正确令牌绘制确认后才正式扣次落盘
    const confirmed = await h.service.confirmReveal(claimed.revealToken!);
    expect(confirmed).toEqual({
      candidateReady: false,
      cardVisible: true,
      status: 'pending',
      repoUrl: 'https://github.com/seeyaSisyphus/cyberslots',
    });
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(saved.promptCount).toBe(1);
    expect(saved.completedRaces).toBe(2);
    expect(saved.activeDays).toBe(3);
  });

  it('令牌待确认期遇 noteActivity 立即撤回且零额度消耗；isQuiet 抛错按不安静处理且不挂候选', async () => {
    seedEligible();
    const h = makeHarness();
    h.advanceNow(STAR_PROMPT_STARTUP_GRACE_MS + 1_000);

    await h.service.noteTurnCompleted();
    await vi.advanceTimersByTimeAsync(STAR_PROMPT_SETTLE_DELAY_MS);
    const claimed = await h.service.claimReveal();
    expect(claimed.revealToken).toBeTruthy();

    h.service.noteActivity();
    const afterActivity = await h.service.confirmReveal(claimed.revealToken!);
    expect(afterActivity.cardVisible).toBe(false);
    expect((JSON.parse(readFileSync(file, 'utf8')) as { promptCount: number }).promptCount).toBe(0);

    // isQuiet() 抛错时安全返回false并清候选，无 unhandledRejection
    const hThrow = makeHarness({
      isQuiet: () => {
        throw new Error('boom');
      },
    });
    hThrow.advanceNow(STAR_PROMPT_STARTUP_GRACE_MS + 1_000);
    await hThrow.service.noteTurnCompleted();
    await vi.advanceTimersByTimeAsync(STAR_PROMPT_SETTLE_DELAY_MS + 30_000);
    expect(await hThrow.service.getState()).toMatchObject({ candidateReady: false, cardVisible: false });
  });

  it('沉降到点时瞬时不安静不永久丢弃，有限重试内恢复安静即可浮出', async () => {
    seedEligible();
    const h = makeHarness();
    h.advanceNow(STAR_PROMPT_STARTUP_GRACE_MS + 1_000);
    h.setQuiet(false);

    await h.service.noteTurnCompleted();
    await vi.advanceTimersByTimeAsync(STAR_PROMPT_SETTLE_DELAY_MS);
    expect((await h.service.getState()).candidateReady).toBe(false);

    // 5s 退避重排前恢复安静 → 顺利进入 candidateReady
    h.setQuiet(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await h.service.getState()).candidateReady).toBe(true);
  });

  it('慢写盘期间 snooze 后紧接显式 dismiss 仍能落盘 dismissed 终态', async () => {
    seedEligible();
    const h = makeHarness();
    h.advanceNow(STAR_PROMPT_STARTUP_GRACE_MS + 1_000);
    await h.service.noteTurnCompleted();
    await vi.advanceTimersByTimeAsync(STAR_PROMPT_SETTLE_DELAY_MS);
    const claimed = await h.service.claimReveal();
    await h.service.confirmReveal(claimed.revealToken!);

    const snoozePromise = h.service.snooze();
    const dismissPromise = h.service.dismiss();
    await Promise.all([snoozePromise, dismissPromise]);
    await h.service.flush();

    const saved = JSON.parse(readFileSync(file, 'utf8')) as { state: string };
    expect(saved.state).toBe('dismissed');
  });

  it('openRepo 在 await openExternal 前同步撤回候选、防双击开双标签，并由 flush 排空', async () => {
    seedEligible();
    let releaseOpen!: () => void;
    const openExternal = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseOpen = resolve;
        }),
    );
    const h = makeHarness({ openExternal });
    h.advanceNow(STAR_PROMPT_STARTUP_GRACE_MS + 1_000);
    await h.service.noteTurnCompleted();
    await vi.advanceTimersByTimeAsync(STAR_PROMPT_SETTLE_DELAY_MS);
    expect((await h.service.getState()).candidateReady).toBe(true);

    // 双击 openRepo 只调一次 openExternal，且立即撤回 candidateReady（claimReveal 不得盖章）
    const p1 = h.service.openRepo();
    const p2 = h.service.openRepo();
    expect(p1).toBe(p2);
    expect((await h.service.claimReveal()).cardVisible).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    h.service.dispose();
    const flushP = h.service.flush();
    releaseOpen();
    await Promise.all([p1, p2, flushP]);

    expect(openExternal).toHaveBeenCalledTimes(1);
    expect((JSON.parse(readFileSync(file, 'utf8')) as { state: string }).state).toBe('starred');
  });

  it('开发态 canPrompt=false / canPersist=false 时不弹不落盘，但 openRepo 仍打开链接', async () => {
    seedEligible();
    const before = readFileSync(file, 'utf8');
    const h = makeHarness();
    h.setCanPrompt(false);
    h.setCanPersist(false);
    h.advanceNow(STAR_PROMPT_STARTUP_GRACE_MS + 5_000);

    await h.service.noteTurnCompleted();
    await vi.advanceTimersByTimeAsync(STAR_PROMPT_SETTLE_DELAY_MS + 100);
    expect(await h.service.getState()).toMatchObject({ candidateReady: false, cardVisible: false });

    const openRes = await h.service.openRepo();
    expect(openRes.ok).toBe(true);
    expect(h.opened).toEqual(['https://github.com/seeyaSisyphus/cyberslots']);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('首次展示确认后直接重启仍受 30 天 + 20 轮冷却；第 2 次 hide 自动转 dismissed', async () => {
    seedEligible();
    const h1 = makeHarness();
    h1.advanceNow(STAR_PROMPT_STARTUP_GRACE_MS + 1_000);
    await h1.service.noteTurnCompleted();
    await vi.advanceTimersByTimeAsync(STAR_PROMPT_SETTLE_DELAY_MS);
    const c1 = await h1.service.claimReveal();
    await h1.service.confirmReveal(c1.revealToken!);
    await h1.service.flush();
    h1.service.dispose();

    const tEarly = BASE_TS + DAY_MS;
    const hEarly = makeHarness({ now: () => tEarly + STAR_PROMPT_STARTUP_GRACE_MS + 1_000 });
    for (let i = 0; i < 25; i++) {
      await hEarly.service.noteTurnCompleted();
    }
    await vi.advanceTimersByTimeAsync(STAR_PROMPT_SETTLE_DELAY_MS);
    expect((await hEarly.service.getState()).candidateReady).toBe(false);
    await hEarly.service.flush();
    hEarly.service.dispose();

    const tLate = BASE_TS + STAR_PROMPT_SNOOZE_MS + DAY_MS;
    let clock = tLate;
    const h2 = makeHarness({ now: () => clock });
    clock += STAR_PROMPT_STARTUP_GRACE_MS + 1_000;
    await h2.service.noteTurnCompleted();
    await vi.advanceTimersByTimeAsync(STAR_PROMPT_SETTLE_DELAY_MS);
    const c2 = await h2.service.claimReveal();
    await h2.service.confirmReveal(c2.revealToken!);
    const ended = await h2.service.hideCard();
    expect(ended.cardVisible).toBe(false);
    expect(ended.status).toBe('dismissed');
  });

  it('未来高版本与 EIO 读取异常均进只读静默不覆写原文件（不依赖权限位）', async () => {
    const futurePayload = JSON.stringify({
      schemaVersion: STAR_PROMPT_SCHEMA_VERSION + 5,
      state: 'starred',
      extraField: 'keep-me',
    });
    writeFileSync(file, futurePayload, 'utf8');
    const hFuture = makeHarness();
    await hFuture.service.noteTurnCompleted();
    await hFuture.service.openRepo();
    await hFuture.service.flush();
    expect(readFileSync(file, 'utf8')).toBe(futurePayload);

    const original = JSON.stringify({ schemaVersion: 1, state: 'starred' });
    writeFileSync(file, original, 'utf8');
    vi.spyOn(fsp, 'readFile').mockRejectedValueOnce(Object.assign(new Error('EIO'), { code: 'EIO' }));
    const hIo = makeHarness();
    expect((await hIo.service.getState()).cardVisible).toBe(false);
    await hIo.service.noteTurnCompleted();
    await hIo.service.flush();
    expect(readFileSync(file, 'utf8')).toBe(original);
  });

  it('同毫秒双实例读取损坏 JSON 不互相覆盖留证，且总量最多保留 5 份', async () => {
    writeFileSync(file, '{broken-dual', 'utf8');
    const hA = makeHarness({ now: () => BASE_TS });
    const hB = makeHarness({ now: () => BASE_TS });
    await Promise.all([hA.service.getState(), hB.service.getState()]);
    const dualBackups = readdirSync(dir).filter((name) => name.startsWith('star-prompt.json.corrupt-'));
    expect(dualBackups.length).toBeGreaterThanOrEqual(2);

    for (let i = 0; i < 6; i++) {
      writeFileSync(file, `{broken-${i}`, 'utf8');
      const h = makeHarness({ now: () => BASE_TS + (i + 1) * 1_000 });
      await h.service.getState();
      h.service.dispose();
    }
    const finalBackups = readdirSync(dir).filter((name) => name.startsWith('star-prompt.json.corrupt-'));
    expect(finalBackups).toHaveLength(5);
  });
});

describe('attachStarPromptDomainBus — FIFO 队列、TTL 与严格过滤', () => {
  it('stopReason 严格白名单仅放行 end_turn', () => {
    expect(isStarPromptSuccessStopReason('end_turn')).toBe(true);
    for (const bad of ['failed', 'aborted', 'cancelled', 'canceled', 'interrupted', 'error', 'refusal', 'background', 'max_tokens', 'unknown']) {
      expect(isStarPromptSuccessStopReason(bad), bad).toBe(false);
    }
  });

  it('覆盖 FIFO 不覆写、pendingBind 10s TTL、绑定前 errored 保留、overridden 赛马排除与同 raceId 去重', async () => {
    let clock = BASE_TS;
    const bus = createDomainEventBus();
    const h = makeHarness({ now: () => clock });
    const noteActivitySpy = vi.spyOn(h.service, 'noteActivity');
    const metas = new Map<string, SessionMeta>([
      ['user-s', makeMeta({ id: 'user-s' })],
      ['race-role', makeMeta({ id: 'race-role', raceId: 'r1' })],
    ]);
    const detach = attachStarPromptDomainBus(bus, h.service, (id) => metas.get(id), () => clock);

    // 1. DSH 无 turn 斜杠命令留下 pendingBind，超过 10s 后 cron 回合到达 → TTL 过期不得误计
    bus.emit({ type: 'session.userTurnDispatched', sessionId: 'user-s' });
    clock += 15_000;
    bus.emit({
      type: 'session.eventsBatch',
      batch: [
        { sessionId: 'user-s', ts: clock, event: { type: 'turn.started', turnId: 1 } },
        { sessionId: 'user-s', ts: clock, event: { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' } },
      ],
    });

    // 2. 回合 2 已绑定且出错；运行中再次 userTurnDispatched 不得覆写回合 2 的 errored
    bus.emit({ type: 'session.userTurnDispatched', sessionId: 'user-s' });
    bus.emit({
      type: 'session.eventsBatch',
      batch: [
        { sessionId: 'user-s', ts: clock, event: { type: 'turn.started', turnId: 2 } },
        { sessionId: 'user-s', ts: clock, event: { type: 'error', turnId: 2, message: 'boom', source: 'provider' } },
      ],
    });
    bus.emit({ type: 'session.userTurnDispatched', sessionId: 'user-s' });
    bus.emit({
      type: 'session.eventsBatch',
      batch: [
        { sessionId: 'user-s', ts: clock, event: { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' } },
        { sessionId: 'user-s', ts: clock, event: { type: 'turn.started', turnId: 3 } },
        { sessionId: 'user-s', ts: clock, event: { type: 'turn.ended', turnId: 3, stopReason: 'end_turn' } },
      ],
    });

    // 3. 派发后 error 早于 turn.started 到达，绑定时不得清空 errored
    bus.emit({ type: 'session.userTurnDispatched', sessionId: 'user-s' });
    bus.emit({
      type: 'session.eventsBatch',
      batch: [
        { sessionId: 'user-s', ts: clock, event: { type: 'error', message: 'early', source: 'client' } },
        { sessionId: 'user-s', ts: clock, event: { type: 'turn.started', turnId: 4 } },
        { sessionId: 'user-s', ts: clock, event: { type: 'turn.ended', turnId: 4, stopReason: 'end_turn' } },
      ],
    });

    // 4. 赛马：未交付 / overridden 排除并调 noteActivity；同 raceId 去重
    const actsBefore = noteActivitySpy.mock.calls.length;
    bus.emit({ type: 'race.updated', raceId: 'r-fail', event: { type: 'race.done', delivered: false } });
    bus.emit({ type: 'race.updated', raceId: 'r-ovr', event: { type: 'race.done', delivered: true, overridden: true } });
    expect(noteActivitySpy.mock.calls.length).toBe(actsBefore + 2);
    bus.emit({ type: 'race.updated', raceId: 'r-ok', event: { type: 'race.done', delivered: true } });
    bus.emit({ type: 'race.updated', raceId: 'r-ok', event: { type: 'race.done', delivered: true } });

    await h.service.flush();
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { completedTurns: number; completedRaces: number };
    // 只有第 3 轮（合法排队的用户回合）计入
    expect(saved.completedTurns).toBe(1);
    expect(saved.completedRaces).toBe(1);

    detach();
  });
});
