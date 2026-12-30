/**
 * starPrompt — 桌面端「克制 GitHub Star 引导」的共享纯逻辑（零依赖，主进程与渲染层共用）。
 *
 * 隐私与克制不变量：
 *  1. 全流程纯本地判定：零网络请求、零遥测、零凭据探测；唯一外链是用户主动点击后的裸仓库 URL
 *     （不附加任何 UTM / ref 追踪参数）。
 *  2. 最小化落盘：只记录计数、单个最近活跃自然日（YYYY-MM-DD，不存日期轨迹）与状态枚举；
 *     绝不存对话内容、路径或设备标识。
 *  3. 双路径阈值：活跃 ≥5 天且成功完成 ≥30 轮用户对话，或活跃 ≥3 天且成功交付 ≥2 次赛马。
 *  4. 严格频控：全生命周期主动展示硬上限 2 次；只要曾经展示过（无论是否点收尾按钮）冷却期均需
 *     同时满足 ≥30 天且新增 ≥20 轮成功对话；点击 Star 或「不再提示」即进入永久终态，升级不重置。
 */

export const STAR_PROMPT_SCHEMA_VERSION = 1 as const;

/** 常规路径阈值：本地去重活跃天数与正常完成的用户回合数。 */
export const STAR_PROMPT_MIN_DAYS_STANDARD = 5;
export const STAR_PROMPT_MIN_TURNS_STANDARD = 30;

/** 赛马爽点捷径阈值：本地去重活跃天数与成功交付的赛马次数。 */
export const STAR_PROMPT_MIN_DAYS_RACE = 3;
export const STAR_PROMPT_MIN_RACES = 2;

/** 「稍后再说」/ 自动收起 / 首次展示后直接重启的统一冷却：至少 30 天且期间至少新增 20 轮成功对话。 */
export const STAR_PROMPT_SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;
export const STAR_PROMPT_SNOOZE_MIN_NEW_TURNS = 20;

/** 全生命周期主动浮出硬上限（达到后自动归入 dismissed 终态）。 */
export const STAR_PROMPT_MAX_PROMPTS = 2;

/** 启动保护期（绝不在刚打开应用首屏弹出）。 */
export const STAR_PROMPT_STARTUP_GRACE_MS = 15_000;

/** 成功交付后的安静沉降等待时长（期间有新活动/报错即取消）。 */
export const STAR_PROMPT_SETTLE_DELAY_MS = 2_500;

/** 轻浮卡自动收起时长（悬停/失槽/页面隐藏期间冻结剩余时长）。 */
export const STAR_PROMPT_AUTO_HIDE_MS = 20_000;

export type StarPromptStatus = 'pending' | 'snoozed' | 'starred' | 'dismissed';

export type StarPromptUserAction = 'open' | 'snooze' | 'dismiss' | 'hide';

/** 落盘在 `userData/star-prompt.json` 的极简本地状态（可人工审计，零 PII）。 */
export interface StarPromptPersisted {
  schemaVersion: typeof STAR_PROMPT_SCHEMA_VERSION;
  state: StarPromptStatus;
  activeDays: number;
  /** 最近一次活跃的本地自然日 `YYYY-MM-DD`（只保留最新一天用于判重，不留历史序列）。 */
  lastActiveDate: string | null;
  completedTurns: number;
  completedRaces: number;
  promptCount: number;
  lastPromptedAt: number | null;
  snoozedUntil: number | null;
  turnsAtLastPrompt: number;
}

/** 读盘分类结果：用于区分正常 / 未来高版本（只读禁覆写）/ 格式损坏。 */
export type StarPromptParseResult =
  | { kind: 'ok'; persisted: StarPromptPersisted }
  | { kind: 'futureVersion'; version: number }
  | { kind: 'corrupt' };

/** 渲染层消费的派生快照（主进程权威全量推送）。 */
export interface StarPromptState {
  /** 候选已就绪、等待渲染层拿到顶部槽位并确认可见（此时尚未递增 promptCount）。 */
  candidateReady: boolean;
  /** 卡片已允许渲染（若带 revealToken，需在真正绘制后回传 confirmReveal 才递增 promptCount）。 */
  cardVisible: boolean;
  /** 临时展示令牌（绘制确认前不落盘扣次；确认或撤销后清空）。 */
  revealToken?: string;
  status: StarPromptStatus;
  /** 裸 GitHub 仓库页 URL（已校验，不含任何追踪查询串）；仓库未配置时为空串。 */
  repoUrl: string;
}

const VALID_STATES: ReadonlySet<string> = new Set<StarPromptStatus>(['pending', 'snoozed', 'starred', 'dismissed']);
const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const REPO_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const REPO_NAME_RE = /^(?!\.+$)[A-Za-z0-9_.-]+$/;

function isValidNow(now: number): boolean {
  return typeof now === 'number' && Number.isFinite(now) && now >= 0;
}

/** 按本地时区格式化自然日 `YYYY-MM-DD`（非法时间戳返回空串）。 */
export function localDateKey(now: number): string {
  if (!isValidNow(now)) return '';
  const d = new Date(now);
  const y = String(d.getFullYear()).padStart(4, '0');
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 校验真实公历自然日（拒绝 `9999-99-99`、`2026-02-30` 等假日期）。 */
function isValidDateKey(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const m = DATE_KEY_RE.exec(raw);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const day = Number(m[3]);
  if (mo < 1 || mo > 12 || day < 1 || day > 31) return false;
  const d = new Date(y, mo - 1, day);
  return d.getFullYear() === y && d.getMonth() === mo - 1 && d.getDate() === day;
}

/** 构造纯裸 GitHub 仓库页 URL（零查询串、零追踪参数）；非法 slug 返回空串。 */
export function starRepoPageUrl(repo: string): string {
  const trimmed = repo.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || trimmed.indexOf('/', slash + 1) !== -1) return '';
  const owner = trimmed.slice(0, slash);
  const name = trimmed.slice(slash + 1);
  if (!REPO_OWNER_RE.test(owner) || !REPO_NAME_RE.test(name)) return '';
  return `https://github.com/${owner}/${name}`;
}

export function defaultStarPromptPersisted(): StarPromptPersisted {
  return {
    schemaVersion: STAR_PROMPT_SCHEMA_VERSION,
    state: 'pending',
    activeDays: 0,
    lastActiveDate: null,
    completedTurns: 0,
    completedRaces: 0,
    promptCount: 0,
    lastPromptedAt: null,
    snoozedUntil: null,
    turnsAtLastPrompt: 0,
  };
}

function nonNegInt(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
}

function finiteTimestamp(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : null;
}

/** 读盘分类解析：高版本 schema 显式返回 futureVersion，防止降级运行覆盖终态。 */
export function parseStarPromptPersistedFile(raw: unknown, now = Date.now()): StarPromptParseResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { kind: 'corrupt' };
  }
  const r = raw as Record<string, unknown>;
  if (r.schemaVersion !== undefined) {
    if (typeof r.schemaVersion !== 'number' || !Number.isInteger(r.schemaVersion) || r.schemaVersion < 1) {
      return { kind: 'corrupt' };
    }
    if (r.schemaVersion > STAR_PROMPT_SCHEMA_VERSION) {
      return { kind: 'futureVersion', version: r.schemaVersion };
    }
  }
  return { kind: 'ok', persisted: sanitizeStarPromptPersisted(r, now) };
}

/** 读盘消毒：缺失或异常字段一律安全收敛（防死锁、防绕过冷却、防未来日期冻结）。 */
export function sanitizeStarPromptPersisted(raw: unknown, now = Date.now()): StarPromptPersisted {
  const safeNow = isValidNow(now) ? Math.floor(now) : Date.now();
  const d = defaultStarPromptPersisted();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return d;
  const r = raw as Record<string, unknown>;
  const completedTurns = nonNegInt(r.completedTurns);
  const promptCount = Math.min(nonNegInt(r.promptCount), 100);
  const rawState = typeof r.state === 'string' && VALID_STATES.has(r.state) ? (r.state as StarPromptStatus) : d.state;
  const rawLastPromptedAt = finiteTimestamp(r.lastPromptedAt);
  let lastPromptedAt = rawLastPromptedAt === null ? null : Math.min(rawLastPromptedAt, safeNow);
  const rawSnooze = finiteTimestamp(r.snoozedUntil);

  let state: StarPromptStatus;
  let snoozedUntil: number | null = null;
  let forceTurnsAtPrompt = false;
  if (rawState === 'starred') {
    state = 'starred';
  } else if (rawState === 'dismissed' || promptCount >= STAR_PROMPT_MAX_PROMPTS) {
    state = 'dismissed';
  } else if (promptCount > 0 && rawSnooze === null && lastPromptedAt === null) {
    // 已有展示计数却丢失全部冷却时间戳：fail-closed 补 30 天保守冷却，防绕过冷却且不永久死锁。
    state = 'snoozed';
    lastPromptedAt = safeNow;
    snoozedUntil = safeNow + STAR_PROMPT_SNOOZE_MS;
    forceTurnsAtPrompt = true;
  } else if (rawState === 'snoozed') {
    if (rawSnooze !== null) {
      state = 'snoozed';
      // 防时钟异常曾超前把冷却锁死到遥远未来：上限收敛为 safeNow + 30 天。
      snoozedUntil = Math.min(rawSnooze, safeNow + STAR_PROMPT_SNOOZE_MS);
    } else if (lastPromptedAt !== null) {
      state = 'snoozed';
      snoozedUntil = Math.min(lastPromptedAt + STAR_PROMPT_SNOOZE_MS, safeNow + STAR_PROMPT_SNOOZE_MS);
    } else {
      // promptCount === 0 且既无 snoozedUntil 又无 lastPromptedAt：降级回 pending 解除死锁。
      state = 'pending';
    }
  } else {
    state = 'pending';
  }

  const today = localDateKey(safeNow);
  let lastActiveDate: string | null = isValidDateKey(r.lastActiveDate) ? r.lastActiveDate : null;
  // 未来日期收敛为今天，避免时钟超前或损坏日期永久冻结 activeDays。
  if (lastActiveDate !== null && today !== '' && lastActiveDate > today) {
    lastActiveDate = today;
  }

  const rawTurnsAtLastPrompt = nonNegInt(r.turnsAtLastPrompt);
  const turnsAtLastPrompt = forceTurnsAtPrompt
    ? completedTurns
    : state === 'pending' && promptCount === 0
      ? 0
      : Math.min(rawTurnsAtLastPrompt, completedTurns);

  return {
    schemaVersion: STAR_PROMPT_SCHEMA_VERSION,
    state,
    activeDays: nonNegInt(r.activeDays),
    lastActiveDate,
    completedTurns,
    completedRaces: nonNegInt(r.completedRaces),
    promptCount,
    lastPromptedAt,
    snoozedUntil,
    turnsAtLastPrompt,
  };
}

export function isStarPromptTerminal(state: StarPromptStatus): boolean {
  return state === 'starred' || state === 'dismissed';
}

/** 仅当本地自然日严格晚于 lastActiveDate 时递增活跃天数（防同日与时钟回拨/跨时区往返重计）。 */
function advanceActiveDay(persisted: StarPromptPersisted, now: number): { activeDays: number; lastActiveDate: string | null } {
  const today = localDateKey(now);
  if (!today) return { activeDays: persisted.activeDays, lastActiveDate: persisted.lastActiveDate };
  if (persisted.lastActiveDate !== null && today <= persisted.lastActiveDate) {
    return { activeDays: persisted.activeDays, lastActiveDate: persisted.lastActiveDate };
  }
  return { activeDays: persisted.activeDays + 1, lastActiveDate: today };
}

/** 记录 1 轮正常完成的用户对话；已进入终态或时间戳非法时原样返回。 */
export function recordCompletedTurn(persisted: StarPromptPersisted, now: number): StarPromptPersisted {
  if (isStarPromptTerminal(persisted.state) || !isValidNow(now)) return persisted;
  const day = advanceActiveDay(persisted, now);
  return {
    ...persisted,
    activeDays: day.activeDays,
    lastActiveDate: day.lastActiveDate,
    completedTurns: persisted.completedTurns + 1,
  };
}

/** 记录 1 次成功交付的赛马；已进入终态或时间戳非法时原样返回。 */
export function recordCompletedRace(persisted: StarPromptPersisted, now: number): StarPromptPersisted {
  if (isStarPromptTerminal(persisted.state) || !isValidNow(now)) return persisted;
  const day = advanceActiveDay(persisted, now);
  return {
    ...persisted,
    activeDays: day.activeDays,
    lastActiveDate: day.lastActiveDate,
    completedRaces: persisted.completedRaces + 1,
  };
}

/** 判断本地计数是否已满足双路径阈值之一。 */
export function meetsStarPromptThreshold(persisted: StarPromptPersisted): boolean {
  const standard =
    persisted.activeDays >= STAR_PROMPT_MIN_DAYS_STANDARD &&
    persisted.completedTurns >= STAR_PROMPT_MIN_TURNS_STANDARD;
  const raceShortcut =
    persisted.activeDays >= STAR_PROMPT_MIN_DAYS_RACE &&
    persisted.completedRaces >= STAR_PROMPT_MIN_RACES;
  return standard || raceShortcut;
}

/** 判断当前持久态是否允许触发一次主动浮出（只要 promptCount > 0，无论 pending 或 snoozed 均强制冷却）。 */
export function isStarPromptEligible(persisted: StarPromptPersisted, now: number): boolean {
  if (!isValidNow(now)) return false;
  if (isStarPromptTerminal(persisted.state)) return false;
  if (persisted.promptCount >= STAR_PROMPT_MAX_PROMPTS) return false;
  if (!meetsStarPromptThreshold(persisted)) return false;
  if (persisted.promptCount > 0 || persisted.state === 'snoozed') {
    const cooldownUntil =
      persisted.snoozedUntil ??
      (persisted.lastPromptedAt !== null ? persisted.lastPromptedAt + STAR_PROMPT_SNOOZE_MS : null);
    // 缺少全部冷却时间戳时 fail-closed 拒绝，绝不绕过 30 天冷却。
    if (cooldownUntil === null || now < cooldownUntil) return false;
    if (persisted.completedTurns - persisted.turnsAtLastPrompt < STAR_PROMPT_SNOOZE_MIN_NEW_TURNS) return false;
  }
  return true;
}

/** 渲染层真正完成绘制并经主进程确认后盖章：立即递增展示次数并归一 state/snoozedUntil。 */
export function markStarPromptShown(persisted: StarPromptPersisted, now: number): StarPromptPersisted {
  if (isStarPromptTerminal(persisted.state) || !isValidNow(now)) return persisted;
  return {
    ...persisted,
    state: 'pending',
    snoozedUntil: null,
    promptCount: persisted.promptCount + 1,
    lastPromptedAt: Math.floor(now),
    turnsAtLastPrompt: persisted.completedTurns,
  };
}

/** 消费用户决策或自动收起：终态单调不可互翻；snooze/hide 进冷却或达 2 次硬上限转 dismissed。 */
export function applyStarPromptAction(
  persisted: StarPromptPersisted,
  action: StarPromptUserAction,
  now: number,
): StarPromptPersisted {
  if (isStarPromptTerminal(persisted.state) || !isValidNow(now)) return persisted;
  if (action === 'open') {
    return {
      ...persisted,
      state: 'starred',
      snoozedUntil: null,
    };
  }
  if (action === 'dismiss') {
    return {
      ...persisted,
      state: 'dismissed',
      snoozedUntil: null,
    };
  }
  if (persisted.promptCount >= STAR_PROMPT_MAX_PROMPTS) {
    return {
      ...persisted,
      state: 'dismissed',
      snoozedUntil: null,
    };
  }
  return {
    ...persisted,
    state: 'snoozed',
    snoozedUntil: Math.floor(now) + STAR_PROMPT_SNOOZE_MS,
    turnsAtLastPrompt: persisted.completedTurns,
  };
}

export function deriveStarPromptState(
  persisted: StarPromptPersisted,
  cardVisible: boolean,
  repoUrl: string,
  candidateReady = false,
  revealToken?: string,
): StarPromptState {
  const allowed = repoUrl !== '' && !isStarPromptTerminal(persisted.state);
  const visible = allowed && cardVisible;
  return {
    candidateReady: allowed && !visible && candidateReady,
    cardVisible: visible,
    ...(visible && revealToken ? { revealToken } : {}),
    status: persisted.state,
    repoUrl,
  };
}
