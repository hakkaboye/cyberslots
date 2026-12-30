/**
 * StarPromptService — 桌面端「克制 GitHub Star 引导」的传输无关应用服务（D9 守卫）。
 *
 * 隐私与克制契约：
 *  - 零后台网络请求、零遥测、零凭据探测；唯一外链是用户主动点击后的纯裸 GitHub 仓库 URL；
 *  - 持久态落盘在 `userData/star-prompt.json`（全异步 `fs/promises` + 原子写，绝不阻塞事件循环）；
 *  - 读盘遇到瞬时 I/O 错（EIO/EACCES/EMFILE）或高于当前 schemaVersion 的未来版本时进入只读静默态，
 *    绝不以默认态覆写已有文件而丢失终态；格式损坏使用 COPYFILE_EXCL 唯一留证并限留最近 5 份；
 *  - 三段式绘制确认浮出（杜绝跨进程 TOCTOU 未见先扣次）：
 *    1) 沉降 2.5s 后推 `candidateReady: true`（不扣次；遇瞬时不安静按有限退避重试）；
 *    2) 渲染层拿到顶部槽位且可见无模态后调 `claimReveal()`，主进程复核安静并下发临时 `revealToken`（仍不扣次）；
 *    3) 渲染层完成真实绘制后回传 `confirmReveal(revealToken)`，主进程核对令牌与代次后才递增 `promptCount` 并原子落盘；
 *  - 退出时经 `dispose()` 停止新候选，并由优雅退出流程 `await flush()` 排空所有在途操作与原子写。
 */

import { randomBytes } from 'node:crypto';
import { constants as fsConstants, promises as fsp } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { isHiddenDerivedSession } from '@shared/sessionPolicy';
import {
  applyStarPromptAction,
  defaultStarPromptPersisted,
  deriveStarPromptState,
  isStarPromptEligible,
  isStarPromptTerminal,
  markStarPromptShown,
  parseStarPromptPersistedFile,
  recordCompletedRace,
  recordCompletedTurn,
  STAR_PROMPT_SETTLE_DELAY_MS,
  STAR_PROMPT_STARTUP_GRACE_MS,
  starRepoPageUrl,
  type StarPromptPersisted,
  type StarPromptState,
} from '@shared/starPrompt';
import type { SessionMeta } from '@shared/types';
import { reportPersistError, writeFileAtomic } from '../util/atomicFile';
import type { DomainEventBus } from './domainEventBus';

export const STAR_PROMPT_SCOPE = 'starPrompt';
const MAX_CORRUPT_COPIES = 5;
const MAX_TRACKED_RACE_IDS = 200;
const QUIET_RETRY_DELAY_MS = 5_000;
const MAX_QUIET_RETRIES = 4;
const PENDING_BIND_TTL_MS = 10_000;
const MAX_PENDING_DISPATCHES = 8;

export type StarPromptLogLevel = 'debug' | 'info' | 'warn';
export type StarPromptLog = (
  level: StarPromptLogLevel,
  msg: string,
  data?: Record<string, unknown>,
  err?: unknown,
) => void;

export interface StarPromptOpenResult {
  ok: boolean;
  state: StarPromptState;
}

export interface StarPromptPorts {
  /** `owner/name`；空串或非法 slug 时不主动弹出、打开返回 false。 */
  repo: string;
  /** 持久态文件路径（`userData/star-prompt.json`）。 */
  filePath: string;
  /** 是否允许主动浮出（打包版且非测试 Harness 为 true；开发态默认静默）。 */
  canPrompt: () => boolean;
  /** 是否允许落盘终态/计数（生产接线与 canPrompt 同源，避免开发态污染打包版共享 userData）。 */
  canPersist?: () => boolean;
  /** 当前界面是否处于安静窗口（无在跑/等待/后台挂起会话、无 XAgent 在途/待回传、无活跃赛马、无在跑定时任务、主窗可见聚焦）。 */
  isQuiet: () => boolean;
  /** 仅在用户显式点击后调用系统浏览器打开纯裸仓库 URL。 */
  openExternal: (url: string) => void | Promise<void>;
  /** 状态变更推送出口（主 → 渲染层）。 */
  onState: (state: StarPromptState) => void;
  now?: () => number;
  startupGraceMs?: number;
  settleDelayMs?: number;
  log?: StarPromptLog;
}

export class StarPromptService {
  private readonly repoUrl: string;
  private readonly now: () => number;
  private readonly startupGraceMs: number;
  private readonly settleDelayMs: number;
  private readonly startedAt: number;
  private readonly canPersist: () => boolean;

  private persisted: StarPromptPersisted = defaultStarPromptPersisted();
  private loaded = false;
  private readOnly = false;
  private dirEnsured = false;
  private loadPromise: Promise<void> | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private readonly pendingOps = new Set<Promise<unknown>>();
  private openInFlight: Promise<StarPromptOpenResult> | null = null;
  private candidateReady = false;
  private candidateGen = 0;
  private activityGen = 0;
  private quietRetries = 0;
  private cardVisible = false;
  private pendingRevealToken: string | undefined;
  private revealedThisLaunch = false;
  private disposed = false;
  private corruptSeq = 0;
  private settleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly ports: StarPromptPorts) {
    this.repoUrl = starRepoPageUrl(ports.repo);
    this.now = ports.now ?? (() => Date.now());
    this.startupGraceMs = ports.startupGraceMs ?? STAR_PROMPT_STARTUP_GRACE_MS;
    this.settleDelayMs = ports.settleDelayMs ?? STAR_PROMPT_SETTLE_DELAY_MS;
    this.startedAt = this.now();
    this.canPersist = ports.canPersist ?? (() => true);
  }

  /** 拉取当前状态快照（渲染层首帧初始化调用；零网络）。 */
  async getState(): Promise<StarPromptState> {
    await this.ensureLoaded();
    return this.deriveState();
  }

  /** 记录 1 轮正常完成的真实用户对话并评估安静窗口候选。 */
  noteTurnCompleted(): Promise<void> {
    const genAtEntry = this.activityGen;
    return this.trackOp(
      (async () => {
        await this.ensureLoaded();
        if (this.disposed || this.readOnly || !this.canPersist() || isStarPromptTerminal(this.persisted.state)) {
          return;
        }
        const next = recordCompletedTurn(this.persisted, this.now());
        if (next === this.persisted) return;
        this.persisted = next;
        await this.persistSnapshot(next);
        this.scheduleCandidate(genAtEntry);
      })(),
    );
  }

  /** 记录 1 次成功交付的多模型赛马并评估安静窗口候选。 */
  noteRaceCompleted(): Promise<void> {
    const genAtEntry = this.activityGen;
    return this.trackOp(
      (async () => {
        await this.ensureLoaded();
        if (this.disposed || this.readOnly || !this.canPersist() || isStarPromptTerminal(this.persisted.state)) {
          return;
        }
        const next = recordCompletedRace(this.persisted, this.now());
        if (next === this.persisted) return;
        this.persisted = next;
        await this.persistSnapshot(next);
        this.scheduleCandidate(genAtEntry);
      })(),
    );
  }

  /** 有新活动 / 错误 / 交互请求 / 非成功收尾 / 打开仓库时推进代次并撤回未盖章展示（零额度消耗）。 */
  noteActivity(): void {
    this.activityGen += 1;
    this.quietRetries = 0;
    this.clearSettleTimer();
    const hadUnconfirmed = this.candidateReady || this.pendingRevealToken !== undefined;
    if (!hadUnconfirmed) return;
    this.candidateReady = false;
    if (this.pendingRevealToken !== undefined) {
      this.pendingRevealToken = undefined;
      this.cardVisible = false;
    }
    this.emitState();
  }

  /** 第 2 段：渲染层拿到槽位且可见无模态后申请临时展示令牌（复核安静，仍不扣次）。 */
  claimReveal(): Promise<StarPromptState> {
    return this.trackOp(
      (async () => {
        await this.ensureLoaded();
        if (
          this.disposed ||
          this.readOnly ||
          this.revealedThisLaunch ||
          this.cardVisible ||
          !this.candidateReady
        ) {
          return this.deriveState();
        }
        const now = this.now();
        if (
          this.activityGen !== this.candidateGen ||
          !this.ports.canPrompt() ||
          !this.canPersist() ||
          !this.repoUrl ||
          now - this.startedAt < this.startupGraceMs ||
          !isStarPromptEligible(this.persisted, now) ||
          !this.safeIsQuiet()
        ) {
          this.candidateReady = false;
          return this.emitState();
        }

        const token = randomBytes(8).toString('hex');
        this.candidateReady = false;
        this.cardVisible = true;
        this.pendingRevealToken = token;
        return this.emitState();
      })(),
    );
  }

  /** 第 3 段：渲染层完成真实绘制后回传令牌，主进程校验一致后才正式递增 promptCount 并原子落盘。 */
  confirmReveal(token: string): Promise<StarPromptState> {
    return this.trackOp(
      (async () => {
        await this.ensureLoaded();
        if (
          this.disposed ||
          this.readOnly ||
          !this.canPersist() ||
          !this.cardVisible ||
          !token ||
          this.pendingRevealToken !== token
        ) {
          return this.deriveState();
        }
        if (this.activityGen !== this.candidateGen || !this.ports.canPrompt() || !this.repoUrl) {
          this.pendingRevealToken = undefined;
          this.cardVisible = false;
          return this.emitState();
        }
        const now = this.now();
        const next = markStarPromptShown(this.persisted, now);
        if (next === this.persisted) {
          this.pendingRevealToken = undefined;
          this.cardVisible = false;
          return this.emitState();
        }
        this.pendingRevealToken = undefined;
        this.revealedThisLaunch = true;
        this.persisted = next;
        this.ports.log?.('info', 'star prompt revealed', {
          promptCount: next.promptCount,
          activeDays: next.activeDays,
          completedTurns: next.completedTurns,
          completedRaces: next.completedRaces,
        });
        await this.persistSnapshot(next);
        return this.emitState();
      })(),
    );
  }

  /** 用户主动点击「去 GitHub 点 Star」（浮卡与关于页共用）：同步撤回候选并单飞防双击开双标签。 */
  openRepo(): Promise<StarPromptOpenResult> {
    if (this.openInFlight) return this.openInFlight;
    // 在任何 await 之前推进活动代次并撤回未确认候选，防止 openExternal 等待期间并发盖章。
    this.noteActivity();
    const task = this.trackOp(
      (async () => {
        await this.ensureLoaded();
        if (!this.repoUrl) {
          return { ok: false, state: this.deriveState() };
        }
        try {
          await this.ports.openExternal(this.repoUrl);
        } catch (err) {
          this.ports.log?.('warn', 'open github repository failed', undefined, err);
          return { ok: false, state: this.deriveState() };
        }
        this.candidateReady = false;
        this.pendingRevealToken = undefined;
        this.cardVisible = false;
        if (!this.readOnly && this.canPersist()) {
          const next = applyStarPromptAction(this.persisted, 'open', this.now());
          const changed = next !== this.persisted;
          this.persisted = next;
          if (changed) {
            await this.persistSnapshot(next);
            this.ports.log?.('info', 'star prompt action', { action: 'open', state: next.state });
          }
        }
        const state = this.emitState();
        return { ok: true, state };
      })(),
    );
    this.openInFlight = task;
    const clear = (): void => {
      if (this.openInFlight === task) this.openInFlight = null;
    };
    void task.then(clear, clear);
    return task;
  }

  /** 用户点击「稍后再说」：进入 30 天 + 20 轮冷却（达 2 次硬上限则永久静默）。 */
  snooze(): Promise<StarPromptState> {
    return this.handleCardAction('snooze');
  }

  /** 用户点击「不再提示」：永久静默（即使慢写盘期间刚点过 snooze/hide 仍生效）。 */
  dismiss(): Promise<StarPromptState> {
    return this.handleCardAction('dismiss');
  }

  /** 卡片自动收起（20s）或点击右上角关闭：按冷却/硬上限收敛。 */
  hideCard(): Promise<StarPromptState> {
    return this.handleCardAction('hide');
  }

  /** 停止接收新候选并撤回未盖章展示；已启动的落盘 / openRepo 仍由 flush() 排空。 */
  dispose(): void {
    this.disposed = true;
    this.activityGen += 1;
    this.quietRetries = 0;
    this.candidateReady = false;
    this.pendingRevealToken = undefined;
    this.clearSettleTimer();
  }

  /** 等待所有在途操作（含 openExternal 与异步落盘链）完全排空。 */
  async flush(): Promise<void> {
    if (this.loadPromise) await this.loadPromise;
    while (this.pendingOps.size > 0) {
      await Promise.allSettled([...this.pendingOps]);
    }
    await this.persistChain;
  }

  private trackOp<T>(promise: Promise<T>): Promise<T> {
    this.pendingOps.add(promise);
    const cleanup = (): void => {
      this.pendingOps.delete(promise);
    };
    void promise.then(cleanup, cleanup);
    return promise;
  }

  private safeIsQuiet(): boolean {
    try {
      return this.ports.isQuiet() === true;
    } catch (err) {
      this.ports.log?.('warn', 'star prompt isQuiet check threw; treating as busy', undefined, err);
      return false;
    }
  }

  private handleCardAction(action: 'snooze' | 'dismiss' | 'hide'): Promise<StarPromptState> {
    return this.trackOp(
      (async () => {
        await this.ensureLoaded();
        this.clearSettleTimer();
        // 对已展示过的显式 dismiss 即使 snooze/hide 刚把 cardVisible 置 false（慢写盘期间）也必须生效。
        const allowWhenHidden = action === 'dismiss' && this.revealedThisLaunch;
        if (!this.cardVisible && !allowWhenHidden) {
          if (this.candidateReady) {
            this.candidateReady = false;
            return this.emitState();
          }
          return this.deriveState();
        }
        const hadUnconfirmedToken = this.pendingRevealToken !== undefined;
        this.candidateReady = false;
        this.pendingRevealToken = undefined;
        this.cardVisible = false;
        // 令牌尚未绘制确认前用户主动点关闭/稍后再说/不再提示：仅显式 dismiss 落永久终态，snooze/hide 不耗额度。
        const shouldPersist =
          !this.readOnly && this.canPersist() && (!hadUnconfirmedToken || action === 'dismiss');
        if (shouldPersist) {
          const next = applyStarPromptAction(this.persisted, action, this.now());
          const changed = next !== this.persisted;
          this.persisted = next;
          if (changed) {
            this.emitState();
            await this.persistSnapshot(next);
            this.ports.log?.('info', 'star prompt action', {
              action,
              state: next.state,
              promptCount: next.promptCount,
            });
            return this.deriveState();
          }
        }
        return this.emitState();
      })(),
    );
  }

  private scheduleCandidate(genAtEntry: number, delayMs = this.settleDelayMs): void {
    if (this.disposed || this.readOnly) return;
    if (this.activityGen !== genAtEntry) return;
    if (!this.ports.canPrompt() || !this.canPersist() || !this.repoUrl) return;
    if (this.revealedThisLaunch || this.cardVisible || this.candidateReady) return;
    const now = this.now();
    if (now - this.startedAt < this.startupGraceMs) return;
    if (!isStarPromptEligible(this.persisted, now)) return;

    this.clearSettleTimer();
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined;
      this.markCandidateReady(genAtEntry);
    }, delayMs);
  }

  private markCandidateReady(genAtEntry: number): void {
    if (this.disposed || this.readOnly || this.revealedThisLaunch || this.cardVisible || this.candidateReady) return;
    if (this.activityGen !== genAtEntry) return;
    if (!this.ports.canPrompt() || !this.canPersist() || !this.repoUrl) return;
    const now = this.now();
    if (now - this.startedAt < this.startupGraceMs) return;
    if (!isStarPromptEligible(this.persisted, now)) return;
    if (!this.safeIsQuiet()) {
      // 瞬时失焦/短暂忙碌不立刻丢弃候选，按固定退避做有限次重试（任意新活动会清零并取消）。
      if (this.quietRetries < MAX_QUIET_RETRIES) {
        this.quietRetries += 1;
        this.scheduleCandidate(genAtEntry, QUIET_RETRY_DELAY_MS);
      }
      return;
    }

    this.quietRetries = 0;
    this.candidateReady = true;
    this.candidateGen = genAtEntry;
    this.emitState();
  }

  private clearSettleTimer(): void {
    if (this.settleTimer !== undefined) {
      clearTimeout(this.settleTimer);
      this.settleTimer = undefined;
    }
  }

  private deriveState(): StarPromptState {
    const canExpose = !this.readOnly && this.ports.canPrompt() && this.canPersist();
    return deriveStarPromptState(
      this.persisted,
      this.cardVisible,
      this.repoUrl,
      canExpose && this.candidateReady,
      this.pendingRevealToken,
    );
  }

  private emitState(): StarPromptState {
    const state = this.deriveState();
    this.ports.onState(state);
    return state;
  }

  private ensureLoaded(): Promise<void> {
    if (this.loaded) return Promise.resolve();
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromDisk();
    }
    return this.loadPromise;
  }

  private async loadFromDisk(): Promise<void> {
    let rawText: string;
    try {
      rawText = await fsp.readFile(this.ports.filePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        this.persisted = defaultStarPromptPersisted();
      } else {
        // 瞬时 I/O / 权限错误：禁止以默认态覆写原文件，保护既有终态。
        this.readOnly = true;
        this.persisted = defaultStarPromptPersisted();
        this.ports.log?.('warn', 'star prompt state temporarily unreadable; entering read-only silent mode', { code }, err);
      }
      this.loaded = true;
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch (err) {
      this.ports.log?.('warn', 'star prompt state corrupt JSON; retaining backup and resetting to defaults', undefined, err);
      await this.retainCorruptCopyAsync();
      this.persisted = defaultStarPromptPersisted();
      this.loaded = true;
      return;
    }

    const result = parseStarPromptPersistedFile(parsedJson, this.now());
    if (result.kind === 'futureVersion') {
      this.readOnly = true;
      this.persisted = defaultStarPromptPersisted();
      this.ports.log?.('warn', 'star prompt state has newer schemaVersion; entering read-only silent mode', {
        version: result.version,
      });
    } else if (result.kind === 'corrupt') {
      this.ports.log?.('warn', 'star prompt state has invalid shape; retaining backup and resetting to defaults');
      await this.retainCorruptCopyAsync();
      this.persisted = defaultStarPromptPersisted();
    } else {
      this.persisted = result.persisted;
    }
    this.loaded = true;
  }

  private async retainCorruptCopyAsync(): Promise<void> {
    const file = this.ports.filePath;
    let copied = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      this.corruptSeq = (this.corruptSeq + 1) % 1000;
      const nonce = randomBytes(4).toString('hex');
      const stamp = `${this.now()}-${String(this.corruptSeq).padStart(3, '0')}-${nonce}`;
      const dest = `${file}.corrupt-${stamp}`;
      try {
        await fsp.copyFile(file, dest, fsConstants.COPYFILE_EXCL);
        copied = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'EEXIST') continue;
        return;
      }
    }
    if (!copied) return;
    try {
      const dir = dirname(file);
      const prefix = `${basename(file)}.corrupt-`;
      const stale = (await fsp.readdir(dir))
        .filter((name) => name.startsWith(prefix))
        .sort()
        .reverse()
        .slice(MAX_CORRUPT_COPIES);
      await Promise.all(stale.map((name) => fsp.rm(join(dir, name), { force: true })));
    } catch {
      /* 清扫失败不阻塞主路径 */
    }
  }

  private persistSnapshot(snapshot: StarPromptPersisted): Promise<void> {
    if (this.readOnly || !this.canPersist()) return Promise.resolve();
    const payload = JSON.stringify(snapshot, null, 2);
    const task = this.persistChain.then(async () => {
      try {
        if (!this.dirEnsured) {
          await fsp.mkdir(dirname(this.ports.filePath), { recursive: true });
          this.dirEnsured = true;
        }
        try {
          await writeFileAtomic(this.ports.filePath, payload);
        } catch (err) {
          if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
            await fsp.mkdir(dirname(this.ports.filePath), { recursive: true });
            this.dirEnsured = true;
            await writeFileAtomic(this.ports.filePath, payload);
          } else {
            throw err;
          }
        }
      } catch (err) {
        this.ports.log?.('warn', 'star prompt persist failed', undefined, err);
        reportPersistError(STAR_PROMPT_SCOPE, this.ports.filePath, err);
      }
    });
    this.persistChain = task;
    return task;
  }
}

interface DispatchedTurnState {
  pendingBind: boolean;
  dispatchedAt: number;
  turnId?: number;
  errored: boolean;
}

/** 仅认可显式正常收尾值 `end_turn`（拒绝 failed / aborted / cancelled / error / background / max_tokens / 未知值）。 */
export function isStarPromptSuccessStopReason(stopReason: string): boolean {
  return stopReason === 'end_turn';
}

/** 订阅主进程领域总线：FIFO 队列 + pendingBind TTL 精确匹配真实用户成功回合与去重交付赛马。 */
export function attachStarPromptDomainBus(
  bus: DomainEventBus,
  service: StarPromptService,
  metaOf: (sessionId: string) => SessionMeta | undefined,
  now: () => number = () => Date.now(),
): () => void {
  const dispatchedBySession = new Map<string, DispatchedTurnState[]>();
  const countedRaceIds = new Set<string>();

  const pruneExpiredPending = (queue: DispatchedTurnState[], ts: number): DispatchedTurnState[] =>
    queue.filter((entry) => !entry.pendingBind || ts - entry.dispatchedAt <= PENDING_BIND_TTL_MS);

  const recordCountedRace = (raceId: string): boolean => {
    if (countedRaceIds.has(raceId)) return false;
    countedRaceIds.add(raceId);
    if (countedRaceIds.size > MAX_TRACKED_RACE_IDS) {
      const oldest = countedRaceIds.values().next().value;
      if (oldest !== undefined) countedRaceIds.delete(oldest);
    }
    return true;
  };

  const unsubs = [
    bus.on('session.userTurnDispatched', ({ sessionId }) => {
      const ts = now();
      const queue = pruneExpiredPending(dispatchedBySession.get(sessionId) ?? [], ts);
      // 不覆写在途已绑定 turnId 的条目，按 FIFO 追加待绑定标记。
      queue.push({ pendingBind: true, dispatchedAt: ts, turnId: undefined, errored: false });
      if (queue.length > MAX_PENDING_DISPATCHES) queue.shift();
      dispatchedBySession.set(sessionId, queue);
      service.noteActivity();
    }),
    bus.on('session.closed', ({ sessionId }) => {
      dispatchedBySession.delete(sessionId);
    }),
    bus.on('session.deleted', ({ sessionId }) => {
      dispatchedBySession.delete(sessionId);
    }),
    bus.on('session.eventsBatch', ({ batch }) => {
      for (const env of batch) {
        const ev = env.event;
        if (ev.type === 'turn.started') {
          service.noteActivity();
          const rawQueue = dispatchedBySession.get(env.sessionId);
          if (!rawQueue) continue;
          const queue = pruneExpiredPending(rawQueue, now());
          const pendingIdx = queue.findIndex((e) => e.pendingBind);
          if (pendingIdx >= 0) {
            const target = queue[pendingIdx]!;
            // 绑定 turnId 时保留已到达的 errored 标记，绝不抹除早期报错。
            target.pendingBind = false;
            target.turnId = ev.turnId;
          }
          // 清理与当前 turnId 不符且更旧的过期已绑定记录，避免遗留吞掉后续回合。
          const cleaned = queue.filter((e) => e.pendingBind || e.turnId === undefined || e.turnId >= ev.turnId);
          if (cleaned.length > 0) dispatchedBySession.set(env.sessionId, cleaned);
          else dispatchedBySession.delete(env.sessionId);
          continue;
        }
        if (ev.type === 'error' || ev.type === 'session.contextLost') {
          service.noteActivity();
          const rawQueue = dispatchedBySession.get(env.sessionId);
          if (!rawQueue) continue;
          for (const entry of rawQueue) {
            const sameTurn =
              ev.type === 'session.contextLost' ||
              ev.turnId === undefined ||
              entry.turnId === undefined ||
              entry.turnId === ev.turnId;
            if (sameTurn) entry.errored = true;
          }
          continue;
        }
        if (ev.type === 'permission.request') {
          service.noteActivity();
          continue;
        }
        if (ev.type !== 'turn.ended') continue;

        const rawQueue = dispatchedBySession.get(env.sessionId);
        let matchedUserTurn = false;
        let turnErrored = false;
        if (rawQueue) {
          const queue = pruneExpiredPending(rawQueue, now());
          const boundIdx = queue.findIndex((e) => e.turnId !== undefined && e.turnId === ev.turnId);
          if (boundIdx >= 0) {
            const [hit] = queue.splice(boundIdx, 1);
            matchedUserTurn = true;
            turnErrored = hit!.errored;
          } else {
            const pendingIdx = queue.findIndex((e) => e.pendingBind && e.turnId === undefined);
            if (pendingIdx >= 0) {
              const [hit] = queue.splice(pendingIdx, 1);
              matchedUserTurn = true;
              turnErrored = hit!.errored;
            }
          }
          const remaining = queue.filter((e) => e.pendingBind || e.turnId === undefined || e.turnId > ev.turnId);
          if (remaining.length > 0) dispatchedBySession.set(env.sessionId, remaining);
          else dispatchedBySession.delete(env.sessionId);
        }

        const isSuccess =
          matchedUserTurn &&
          !turnErrored &&
          isStarPromptSuccessStopReason(ev.stopReason) &&
          ev.userStopped !== true &&
          ev.quotaExhausted !== true &&
          ev.backgroundPending !== true &&
          ev.completionDeferred !== true;
        if (!isSuccess) {
          service.noteActivity();
          continue;
        }
        const meta = metaOf(env.sessionId);
        if (!meta || isHiddenDerivedSession(meta)) {
          service.noteActivity();
          continue;
        }
        void service.noteTurnCompleted().catch(() => undefined);
      }
    }),
    bus.on('race.updated', ({ raceId, event }) => {
      if (event.type === 'race.done') {
        if (event.delivered === true && event.overridden !== true) {
          if (recordCountedRace(raceId)) void service.noteRaceCompleted().catch(() => undefined);
        } else {
          service.noteActivity();
        }
      } else if ((event.type === 'race.stage' && event.stage !== 'done') || event.type === 'race.error') {
        service.noteActivity();
      }
    }),
  ];
  return () => {
    for (const unsub of unsubs) unsub();
    dispatchedBySession.clear();
    countedRaceIds.clear();
  };
}
