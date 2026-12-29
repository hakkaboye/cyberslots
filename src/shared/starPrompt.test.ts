/**
 * starPrompt 共享纯逻辑单测：
 *   1) 双路径阈值（5 天 + 30 轮 / 3 天 + 2 次赛马）；
 *   2) 同日与时钟回拨防重计活跃天数、非法/未来日期收敛防永久冻结、终态单调不可互翻；
 *   3) 冷却期覆盖 snoozed 与「首次展示后未点按钮直接退出」（promptCount > 0 且 state === pending）；
 *   4) pending/snoozed + promptCount > 0 缺失全部时间戳 fail-closed 补 30 天冷却；
 *   5) now 非法（NaN / Infinity / 负数）防御；markStarPromptShown 归一 state/snoozedUntil；
 *   6) 读盘分类（ok / futureVersion / corrupt）、空 repoUrl 永不主动浮出、裸仓库 URL 校验。
 */

import { describe, expect, it } from 'vitest';

import {
  applyStarPromptAction,
  defaultStarPromptPersisted,
  deriveStarPromptState,
  isStarPromptEligible,
  localDateKey,
  markStarPromptShown,
  parseStarPromptPersistedFile,
  recordCompletedRace,
  recordCompletedTurn,
  sanitizeStarPromptPersisted,
  STAR_PROMPT_MAX_PROMPTS,
  STAR_PROMPT_MIN_DAYS_RACE,
  STAR_PROMPT_MIN_DAYS_STANDARD,
  STAR_PROMPT_MIN_RACES,
  STAR_PROMPT_MIN_TURNS_STANDARD,
  STAR_PROMPT_SCHEMA_VERSION,
  STAR_PROMPT_SNOOZE_MIN_NEW_TURNS,
  STAR_PROMPT_SNOOZE_MS,
  starRepoPageUrl,
} from './starPrompt';

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_TS = new Date(2026, 11, 1, 10, 0, 0).getTime();

function eligiblePersisted() {
  let s = defaultStarPromptPersisted();
  for (let d = 0; d < STAR_PROMPT_MIN_DAYS_STANDARD; d++) {
    for (let i = 0; i < STAR_PROMPT_MIN_TURNS_STANDARD / STAR_PROMPT_MIN_DAYS_STANDARD; i++) {
      s = recordCompletedTurn(s, BASE_TS + d * DAY_MS + i * 1_000);
    }
  }
  return s;
}

describe('starRepoPageUrl', () => {
  it('返回纯裸仓库 URL，不含任何查询参数或追踪字段', () => {
    const url = starRepoPageUrl('seeyaSisyphus/cyberslots');
    expect(url).toBe('https://github.com/seeyaSisyphus/cyberslots');
    expect(url).not.toContain('?');
    expect(url).not.toContain('utm');
  });

  it('拒绝非法仓库名（含全点号、路径穿越与查询串）', () => {
    expect(starRepoPageUrl('')).toBe('');
    expect(starRepoPageUrl('https://github.com/seeyaSisyphus/cyberslots')).toBe('');
    expect(starRepoPageUrl('seeyaSisyphus/cyberslots?ref=app')).toBe('');
    expect(starRepoPageUrl('../evil')).toBe('');
    expect(starRepoPageUrl('owner/...')).toBe('');
    expect(starRepoPageUrl('owner/.')).toBe('');
  });
});

describe('recordCompletedTurn / recordCompletedRace 活跃天数、阈值与非法 now 防御', () => {
  it('同一自然日与时钟回拨不重复计活跃日；非法 now 原样返回且不产 0NaN 日期', () => {
    let s = defaultStarPromptPersisted();
    for (let d = 0; d < STAR_PROMPT_MIN_DAYS_STANDARD - 1; d++) {
      for (let i = 0; i < 8; i++) {
        s = recordCompletedTurn(s, BASE_TS + d * DAY_MS + i * 60_000);
      }
    }
    expect(s.activeDays).toBe(4);
    expect(s.completedTurns).toBe(32);

    // 时钟回拨 2 天：activeDays 与 lastActiveDate 均不得重复递增或倒退
    s = recordCompletedTurn(s, BASE_TS + 1 * DAY_MS);
    expect(s.activeDays).toBe(4);
    expect(s.lastActiveDate).toBe(localDateKey(BASE_TS + 3 * DAY_MS));

    // 非法 now（NaN / Infinity / 负数）全部安全拒收
    expect(localDateKey(Number.NaN)).toBe('');
    expect(recordCompletedTurn(s, Number.NaN)).toBe(s);
    expect(recordCompletedRace(s, Number.POSITIVE_INFINITY)).toBe(s);
    expect(recordCompletedTurn(s, -1)).toBe(s);
    expect(isStarPromptEligible(s, Number.NaN)).toBe(false);

    // 第 5 天再完成 1 轮 → 达标
    s = recordCompletedTurn(s, BASE_TS + 4 * DAY_MS);
    expect(s.activeDays).toBe(STAR_PROMPT_MIN_DAYS_STANDARD);
    expect(s.lastActiveDate).toBe(localDateKey(BASE_TS + 4 * DAY_MS));
    expect(isStarPromptEligible(s, BASE_TS + 4 * DAY_MS)).toBe(true);
  });

  it('达到 5 天但回合数不足 30 轮仍不达标', () => {
    let s = defaultStarPromptPersisted();
    for (let d = 0; d < STAR_PROMPT_MIN_DAYS_STANDARD; d++) {
      s = recordCompletedTurn(s, BASE_TS + d * DAY_MS);
    }
    expect(s.activeDays).toBe(5);
    expect(s.completedTurns).toBe(5);
    expect(isStarPromptEligible(s, BASE_TS + 5 * DAY_MS)).toBe(false);
  });

  it('赛马捷径路径：活跃 ≥3 天且成功交付 ≥2 次赛马即达标', () => {
    let s = defaultStarPromptPersisted();
    s = recordCompletedTurn(s, BASE_TS);
    s = recordCompletedRace(s, BASE_TS + 1 * DAY_MS);
    expect(s.activeDays).toBe(2);
    expect(s.completedRaces).toBe(1);
    expect(isStarPromptEligible(s, BASE_TS + 1 * DAY_MS)).toBe(false);

    s = recordCompletedRace(s, BASE_TS + 2 * DAY_MS);
    expect(s.activeDays).toBe(STAR_PROMPT_MIN_DAYS_RACE);
    expect(s.completedRaces).toBe(STAR_PROMPT_MIN_RACES);
    expect(isStarPromptEligible(s, BASE_TS + 2 * DAY_MS)).toBe(true);
  });

  it('终态单调不可互翻且不再累加计数（返回原引用）', () => {
    const starred = applyStarPromptAction(defaultStarPromptPersisted(), 'open', BASE_TS);
    expect(recordCompletedTurn(starred, BASE_TS + DAY_MS)).toBe(starred);
    expect(recordCompletedRace(starred, BASE_TS + DAY_MS)).toBe(starred);
    expect(applyStarPromptAction(starred, 'dismiss', BASE_TS + DAY_MS)).toBe(starred);

    const dismissed = applyStarPromptAction(defaultStarPromptPersisted(), 'dismiss', BASE_TS);
    expect(recordCompletedTurn(dismissed, BASE_TS + DAY_MS)).toBe(dismissed);
    expect(recordCompletedRace(dismissed, BASE_TS + DAY_MS)).toBe(dismissed);
    expect(applyStarPromptAction(dismissed, 'open', BASE_TS + DAY_MS)).toBe(dismissed);
  });
});

describe('频控冷却、硬上限与空 repoUrl 不变量', () => {
  it('空 repoUrl 时永不暴露 candidateReady 或 cardVisible', () => {
    expect(deriveStarPromptState(eligiblePersisted(), true, '', true, 'tok')).toEqual({
      candidateReady: false,
      cardVisible: false,
      status: 'pending',
      repoUrl: '',
    });
  });

  it('首次展示后未点任何按钮直接退出（state 仍为 pending）重启仍受 30 天 + 20 轮冷却约束', () => {
    const t1 = BASE_TS + 10 * DAY_MS;
    let s = markStarPromptShown(eligiblePersisted(), t1);
    expect(s.state).toBe('pending');
    expect(s.snoozedUntil).toBeNull();
    expect(s.promptCount).toBe(1);

    for (let i = 0; i < 25; i++) {
      s = recordCompletedTurn(s, t1 + DAY_MS + i * 1_000);
    }
    expect(isStarPromptEligible(s, t1 + 29 * DAY_MS)).toBe(false);
    expect(isStarPromptEligible(s, t1 + STAR_PROMPT_SNOOZE_MS)).toBe(true);
  });

  it('从 snoozed 触发第 2 次展示时 markStarPromptShown 归一 state=pending 且清 snoozedUntil', () => {
    const t1 = BASE_TS + 10 * DAY_MS;
    let s = applyStarPromptAction(markStarPromptShown(eligiblePersisted(), t1), 'snooze', t1);
    for (let i = 0; i < STAR_PROMPT_SNOOZE_MIN_NEW_TURNS; i++) {
      s = recordCompletedTurn(s, t1 + 15 * DAY_MS + i * 1_000);
    }
    const t2 = t1 + STAR_PROMPT_SNOOZE_MS;
    expect(isStarPromptEligible(s, t2)).toBe(true);

    s = markStarPromptShown(s, t2);
    expect(s.state).toBe('pending');
    expect(s.snoozedUntil).toBeNull();
    expect(s.promptCount).toBe(STAR_PROMPT_MAX_PROMPTS);
    s = applyStarPromptAction(s, 'hide', t2 + 20_000);
    expect(s.state).toBe('dismissed');
    expect(isStarPromptEligible(s, t2 + 365 * DAY_MS)).toBe(false);
  });

  it('pending + promptCount > 0 却缺失全部时间戳时 fail-closed 拒弹且 sanitize 补保守冷却', () => {
    const rawMissingTs = {
      schemaVersion: STAR_PROMPT_SCHEMA_VERSION,
      state: 'pending',
      activeDays: 5,
      completedTurns: 30,
      promptCount: 1,
      lastPromptedAt: null,
      snoozedUntil: null,
      turnsAtLastPrompt: 0,
    };
    const sanitized = sanitizeStarPromptPersisted(rawMissingTs, BASE_TS);
    expect(sanitized.state).toBe('snoozed');
    expect(sanitized.snoozedUntil).toBe(BASE_TS + STAR_PROMPT_SNOOZE_MS);
    expect(sanitized.turnsAtLastPrompt).toBe(30);
    expect(isStarPromptEligible(sanitized, BASE_TS)).toBe(false);

    // 即使绕过 sanitize 直接传入缺时间戳快照，isStarPromptEligible 也必须 fail-closed
    expect(
      isStarPromptEligible(
        {
          ...defaultStarPromptPersisted(),
          state: 'pending',
          activeDays: 5,
          completedTurns: 50,
          promptCount: 1,
          lastPromptedAt: null,
          snoozedUntil: null,
          turnsAtLastPrompt: 0,
        },
        BASE_TS,
      ),
    ).toBe(false);
  });

  it('在任意阶段点 open 立刻进入 starred 终态，永不再弹', () => {
    const s = applyStarPromptAction(eligiblePersisted(), 'open', BASE_TS + 20 * DAY_MS);
    expect(s.state).toBe('starred');
    expect(isStarPromptEligible(s, BASE_TS + 200 * DAY_MS)).toBe(false);
    expect(deriveStarPromptState(s, true, 'https://github.com/seeyaSisyphus/cyberslots', true, 'tok')).toEqual({
      candidateReady: false,
      cardVisible: false,
      status: 'starred',
      repoUrl: 'https://github.com/seeyaSisyphus/cyberslots',
    });
  });
});

describe('sanitizeStarPromptPersisted 与 parseStarPromptPersistedFile', () => {
  it('区分 ok（含缺 schemaVersion）/ futureVersion / corrupt（含 0、1.5、非数字）', () => {
    expect(parseStarPromptPersistedFile(null, BASE_TS)).toEqual({ kind: 'corrupt' });
    expect(parseStarPromptPersistedFile([], BASE_TS)).toEqual({ kind: 'corrupt' });
    expect(parseStarPromptPersistedFile({ schemaVersion: 'v2' }, BASE_TS)).toEqual({ kind: 'corrupt' });
    expect(parseStarPromptPersistedFile({ schemaVersion: 0 }, BASE_TS)).toEqual({ kind: 'corrupt' });
    expect(parseStarPromptPersistedFile({ schemaVersion: 1.5 }, BASE_TS)).toEqual({ kind: 'corrupt' });
    expect(parseStarPromptPersistedFile({ schemaVersion: STAR_PROMPT_SCHEMA_VERSION + 1 }, BASE_TS)).toEqual({
      kind: 'futureVersion',
      version: STAR_PROMPT_SCHEMA_VERSION + 1,
    });
    expect(parseStarPromptPersistedFile({ state: 'pending' }, BASE_TS).kind).toBe('ok');
    expect(parseStarPromptPersistedFile({ schemaVersion: STAR_PROMPT_SCHEMA_VERSION, state: 'starred' }, BASE_TS).kind).toBe('ok');
  });

  it('未来/非法日历日期收敛，防止 activeDays 永久冻结；snoozed 缺时间戳自愈', () => {
    expect(sanitizeStarPromptPersisted({ lastActiveDate: '9999-99-99' }, BASE_TS).lastActiveDate).toBeNull();
    expect(sanitizeStarPromptPersisted({ lastActiveDate: '2026-02-30' }, BASE_TS).lastActiveDate).toBeNull();
    expect(sanitizeStarPromptPersisted({ lastActiveDate: '2099-01-01' }, BASE_TS).lastActiveDate).toBe(localDateKey(BASE_TS));

    const healedNoTimestamps = sanitizeStarPromptPersisted(
      {
        state: 'snoozed',
        activeDays: 5,
        completedTurns: 30,
        promptCount: 0,
        snoozedUntil: null,
        lastPromptedAt: null,
        turnsAtLastPrompt: 999,
      },
      BASE_TS,
    );
    expect(healedNoTimestamps.state).toBe('pending');
    expect(healedNoTimestamps.snoozedUntil).toBeNull();
    expect(healedNoTimestamps.turnsAtLastPrompt).toBe(0);
    expect(isStarPromptEligible(healedNoTimestamps, BASE_TS)).toBe(true);

    const capped = sanitizeStarPromptPersisted({ state: 'pending', promptCount: STAR_PROMPT_MAX_PROMPTS }, BASE_TS);
    expect(capped.state).toBe('dismissed');

    const keptStarred = sanitizeStarPromptPersisted({ state: 'starred', promptCount: STAR_PROMPT_MAX_PROMPTS }, BASE_TS);
    expect(keptStarred.state).toBe('starred');
  });
});
