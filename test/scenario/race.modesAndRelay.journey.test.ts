/**
 * v12 赛马 4 档模式与主对话无缝接力全链场景旅程：
 *  - M1 plan_only：planning → rebuttal → judging → finalize → done（零写盘、零 builder/auditor、零宿主写锁），
 *    Tier 1 被动 `kind: 'race_result'` 落卡 → Exit ① `handoffPlanOnlyRaceToHost` 内联实施并置 `consumedInline: true`
 *    → Exit ③ `build_audit` 跨赛接续幂等去重；
 *  - M2 build_audit：跳过规划直达 building → auditing → done，写锁随阶段精确升降，
 *    宿主下轮真实提问经 Tier 2 顺风车精确注入一次并在干净 `turn.ended` 后结算为 `consumed`；
 *  - M3 audit_repair：第 0 轮纯只读审计不锁宿主 → FAIL 进第 1 轮修复持锁 → 复审持锁 → PASS 完赛释放锁并产出无 v0 审修卡。
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isRaceResultMessage } from '@shared/domain/session';
import { raceOutcome, type RaceRoleConfigs } from '@shared/race';
import { SessionDispatchAppService } from '../../src/main/app/sessionDispatch';
import { handoffPlanOnlyRaceToHost } from '../../src/main/app/raceHandoff';
import { createUserDataDir, createWorld, removeUserDataDir, until, type EngineScript, type World } from './harness';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../../src/main/log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const PLAN = '## 方案\n1. 改 a.ts 把 X 换成 Y。\n## 验收\n单测通过。';
const REBUTTAL = '## ⚔ 反驳\n对手方案未覆盖回滚。\n## 🤝 吸纳\n采纳对手验收思路。\n## 🛡 辩护\n本方案更克制。';
const FINAL_PLAN =
  '## 目标\n把 X 改成 Y，保持其余对外接口与运行时行为完全不变。\n## 实施步骤\n1. 修改 a.ts 中的导出常量 X 为 Y；\n2. 同步核查 b.ts 及调用方引用，确保类型与单测对齐；\n3. 补充对应边界单元测试并跑通定向回归。\n## 验收标准\n定向单测全绿，行为与方案完全一致，无越权写入，可通过回退本次文件改动完整回滚。\n## 约束与不做的事\n只改动 a.ts 及对应测试，不引入任何新依赖，不调整无关公共接口签名，也不顺手重构周边模块。\n## 风险与回滚\n风险仅限遗漏调用点；由编译与审计兜底，回滚方式为整体撤销本次改动。';

const ROLES: RaceRoleConfigs = {
  racerA: { engine: 'omp', modelId: 'm-a' },
  racerB: { engine: 'omp', modelId: 'm-b' },
  judge: { engine: 'omp', modelId: 'm-j' },
  builder: { engine: 'omp', modelId: 'm-x' },
  auditor: { engine: 'omp', modelId: 'm-u' },
} as RaceRoleConfigs;

describe('赛马 4 模式与主对话无缝接力（E2E 场景旅程）', () => {
  let world: World;
  let workDir = '';

  beforeEach(() => {
    state.dir = createUserDataDir();
    workDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-race-v12-cwd-')));
  });

  afterEach(async () => {
    await world?.shutdown().catch(() => undefined);
    removeUserDataDir(state.dir);
    if (workDir) rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('M1 plan_only：全程不锁宿主且零写盘，被动落卡后经 Exit ① 交回主对话实施并支持 Exit ③ 幂等接续', async () => {
    const script: EngineScript = ({ prompt }) => {
      if (prompt.includes('你是这场方案赛马的裁判')) return FINAL_PLAN;
      if (prompt.includes('这是其余') && prompt.includes('反驳')) return REBUTTAL;
      if (prompt.includes('请针对下面的任务，独立产出')) return PLAN;
      if (prompt.includes('已定稿最终方案') || prompt.includes('Finalized Plan')) return '主对话已按最终方案完成落地实施。';
      if (prompt.includes('请严格按照下面这份')) {
        return { text: '执行者完成实施。', writes: [{ path: 'a.ts', content: "export const X = 'Y';\n" }] };
      }
      if (prompt.includes('你是独立审计员')) return '## 审计结论\n实现符合方案。\nVERDICT: PASS';
      return null;
    };
    world = createWorld(state.dir, script);
    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: 'M1宿主' });

    const g = world.races.create({
      mode: 'plan_only',
      prompt: '把 X 改成 Y',
      cwd: workDir,
      roles: ROLES,
      parentSessionId: host.id,
    });
    expect(world.races.liveWriteLockKeyForHost(host.id)).toBeNull();

    await until(world, 'plan_only judging', () => g.stage === 'judging', 10_000);
    expect(world.races.liveWriteLockKeyForHost(host.id)).toBeNull();

    world.races.adopt(g.id, 'adoptA');
    await until(world, 'plan_only finalPlan', () => Boolean(g.finalPlan), 10_000);
    world.races.finalize(g.id);
    await until(world, 'plan_only done', () => g.stage === 'done', 10_000);
    await world.races.flushHostDeliveries();

    // 绝不 spawn builder/auditor，宿主从未加锁，也未触发自动 LLM 回合
    expect(g.sessions.builder).toBeUndefined();
    expect(g.sessions.auditor).toBeUndefined();
    expect(raceOutcome(g)).toBe('delivered');
    expect(world.races.liveWriteLockKeyForHost(host.id)).toBeNull();
    expect(world.prompts.get(host.id)).toBeUndefined();

    // Tier 1 被动结果卡已落盘，状态 pending 且 deliveryKind='plan'
    const cardsBefore = world.sessions
      .getMessages(host.id)
      .filter((m) => isRaceResultMessage(m) && m.raceResult.raceId === g.id);
    expect(cardsBefore).toHaveLength(1);
    const cardBefore = cardsBefore[0]!;
    expect(cardBefore.kind).toBe('race_result');
    if (cardBefore.kind === 'race_result') {
      expect(cardBefore.raceResult.deliveryKind).toBe('plan');
      expect(cardBefore.raceResult.auditStatus).toBe('not_run');
      expect(cardBefore.handoff?.status).toBe('pending');
    }

    // Exit ①：真实调用 handoffPlanOnlyRaceToHost 交回主对话实施
    const dispatch = new SessionDispatchAppService({ sessions: world.sessions as never });
    const handoffRes = await handoffPlanOnlyRaceToHost(
      {
        race: world.races as never,
        sessions: world.sessions as never,
        dispatch,
      },
      { raceId: g.id },
    );
    expect(handoffRes).toMatchObject({ ok: true, status: 'delivered', hostSessionId: host.id });
    await until(
      world,
      'host finished exit1 impl turn',
      () => (world.prompts.get(host.id)?.length ?? 0) === 1 && world.sessions.metaOf(host.id)?.status === 'idle',
      10_000,
    );

    // 被动卡已原位转为 consumed + consumedInline: true（绝不重复落卡）
    const cardsAfter = world.sessions
      .getMessages(host.id)
      .filter((m) => isRaceResultMessage(m) && m.raceResult.raceId === g.id);
    expect(cardsAfter).toHaveLength(1);
    if (cardsAfter[0]!.kind === 'race_result') {
      expect(cardsAfter[0]!.handoff?.status).toBe('consumed');
      expect(cardsAfter[0]!.handoff?.consumedInline).toBe(true);
    }

    // Exit ③：同 continuationRequestId 幂等只创建一场 build_audit
    const contA = world.races.create({
      mode: 'build_audit',
      prompt: '把 X 改成 Y',
      sourcePlan: g.finalPlan,
      continuation: { fromRaceId: g.id, fromPlanVersion: g.finalPlanVersion },
      continuationRequestId: 'cont-m1-v1',
      cwd: workDir,
      roles: ROLES,
      parentSessionId: host.id,
    });
    const contB = world.races.create({
      mode: 'build_audit',
      prompt: '把 X 改成 Y',
      sourcePlan: g.finalPlan,
      continuation: { fromRaceId: g.id, fromPlanVersion: g.finalPlanVersion },
      continuationRequestId: 'cont-m1-v1',
      cwd: workDir,
      roles: ROLES,
      parentSessionId: host.id,
    });
    expect(contB.id).toBe(contA.id);
    await until(world, 'continuation build_audit done', () => contA.stage === 'done', 10_000);
    expect(raceOutcome(contA)).toBe('delivered');
    expect(world.unmatched).toEqual([]);
  }, 90_000);

  it('M2 build_audit：跳过规划直达执行与审计，完赛被动卡在宿主下轮真实提问经 Tier 2 精确注入一次后结算为 consumed', async () => {
    const script: EngineScript = ({ prompt }) => {
      if (prompt.includes('请严格按照下面这份')) {
        return { text: '已按冻结方案完成写入。', writes: [{ path: 'a.ts', content: "export const X = 'BUILD_AUDIT';\n" }] };
      }
      if (prompt.includes('你是独立审计员')) return '## 审计结论\n通过。\nVERDICT: PASS';
      if (prompt.includes('请汇报刚才改了啥')) return '刚才按方案修改了 a.ts。';
      if (prompt.includes('下一步怎么测试')) return '可以跑 vitest 验证。';
      return null;
    };
    world = createWorld(state.dir, script);
    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: 'M2宿主' });

    const g = world.races.create({
      mode: 'build_audit',
      prompt: '实施冻结方案',
      sourcePlan: FINAL_PLAN,
      cwd: workDir,
      roles: ROLES,
      parentSessionId: host.id,
    });
    expect(g.stage).toBe('building');
    expect(world.races.liveWriteLockKeyForHost(host.id)).toBe(`${g.id}:build_audit:building:0`);

    await until(world, 'build_audit done', () => g.stage === 'done');
    await world.races.flushHostDeliveries();
    expect(g.sessions.racerA).toBeUndefined();
    expect(g.sessions.judge).toBeUndefined();
    expect(raceOutcome(g)).toBe('delivered');
    expect(world.races.liveWriteLockKeyForHost(host.id)).toBeNull();

    // 宿主发第一条真实提问（raceHandoffEligible=true）：引擎应精确收到一次【赛马结果】
    await world.sessions.prompt(host.id, '请汇报刚才改了啥', undefined, undefined, 'u-m2-1', 'user', {
      raceHandoffEligible: true,
    });
    await until(world, 'host turn 1 idle & settled', () => {
      const card = world.sessions
        .getMessages(host.id)
        .find((m) => isRaceResultMessage(m) && m.raceResult.raceId === g.id);
      return (
        world.sessions.metaOf(host.id)?.status === 'idle' &&
        card?.kind === 'race_result' &&
        card.handoff?.status === 'consumed'
      );
    });
    const hostPrompt1 = world.prompts.get(host.id)?.[0] ?? '';
    expect(hostPrompt1).toContain('【赛马结果】');
    expect(hostPrompt1).toContain('请汇报刚才改了啥');

    // 宿主发第二条真实提问：已结算卡片绝不二次注入
    await world.sessions.prompt(host.id, '下一步怎么测试', undefined, undefined, 'u-m2-2', 'user', {
      raceHandoffEligible: true,
    });
    await until(world, 'host turn 2 idle', () => (world.prompts.get(host.id)?.length ?? 0) === 2 && world.sessions.metaOf(host.id)?.status === 'idle');
    const hostPrompt2 = world.prompts.get(host.id)?.[1] ?? '';
    expect(hostPrompt2).not.toContain('【赛马结果】');
    expect(hostPrompt2).toContain('下一步怎么测试');
    expect(world.unmatched).toEqual([]);
  }, 90_000);

  it('M3 audit_repair：第 0 轮只读审计不锁宿主，FAIL 进入修复与第 1 轮复审持锁，过审后释锁并产出 deliveryKind=audit 卡', async () => {
    let auditTurn = 0;
    let sawRound0Unlocked = false;
    let sawRound1RepairLocked = false;
    let sawRound1ReauditLocked = false;

    const script: EngineScript = ({ prompt }) => {
      if (prompt.includes('你是独立代码审计员') || prompt.includes('你是独立审计员')) {
        auditTurn += 1;
        if (auditTurn === 1) {
          sawRound0Unlocked = world.races.liveWriteLockKeyForHost(hostId) === null;
          return '## 审计结论\n1. a.ts 缺少边界导出。\nVERDICT: FAIL';
        }
        sawRound1ReauditLocked = (world.races.liveWriteLockKeyForHost(hostId) ?? '').includes(':audit_repair:auditing:1');
        return '## 审计结论\n问题已修复。\nVERDICT: PASS';
      }
      if (prompt.includes('审计未通过')) {
        sawRound1RepairLocked = (world.races.liveWriteLockKeyForHost(hostId) ?? '').includes(':audit_repair:repairing:1');
        return {
          text: '已修复审计发现的问题。\nREPAIR_DECISION: ACCEPT_ALL',
          writes: [{ path: 'a.ts', content: "export const REPAIRED = true;\n" }],
        };
      }
      return null;
    };

    world = createWorld(state.dir, script, { settleMsOverride: 5, emptyTextRetryDelayMs: 5 });
    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: 'M3宿主' });
    const hostId = host.id;

    const g = world.races.create({
      mode: 'audit_repair',
      prompt: '审查工作区并修复边界缺陷',
      cwd: workDir,
      roles: ROLES,
      parentSessionId: host.id,
    });
    expect(g.stage).toBe('auditing');
    expect(world.races.liveWriteLockKeyForHost(host.id)).toBeNull();

    await until(world, 'audit_repair done', () => g.stage === 'done', 10_000);
    await world.races.flushHostDeliveries();

    expect(sawRound0Unlocked).toBe(true);
    expect(sawRound1RepairLocked).toBe(true);
    expect(sawRound1ReauditLocked).toBe(true);
    expect(world.races.liveWriteLockKeyForHost(host.id)).toBeNull();
    expect(raceOutcome(g)).toBe('delivered');
    expect(g.finalPlanVersion).toBe(0);

    const cards = world.sessions
      .getMessages(host.id)
      .filter((m) => isRaceResultMessage(m) && m.raceResult.raceId === g.id);
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card.kind).toBe('race_result');
    if (card.kind === 'race_result') {
      expect(card.raceResult.deliveryKind).toBe('audit');
      expect(card.raceResult.auditStatus).toBe('passed');
      expect(card.raceResult.version).toBe(0);
      expect(card.text).not.toContain('undefined');
    }
    expect(world.unmatched).toEqual([]);
  }, 90_000);
});
