/**
 * sessionStartGate — 按引擎代价分档的启动并发闸与空闲挂起选择器。
 *
 * 从 `SessionRuntimeLifecycle` 抽离，既保持主协调器复杂度在 arch-budget 上限内，
 * 又让重进程（antigravity/omp/codex/pi）与共享宿主/轻量进程（kimi/dsh/opencode/claude）
 * 严格隔离并发槽、800ms 节流与常驻驱逐预算。
 */

import { enginePlugin, type EngineRuntimePolicy } from '../plugins';
import type { LiveSession } from './sessionTypes';

export const DEFAULT_ENGINE_RUNTIME_POLICY: EngineRuntimePolicy = {
  processModel: 'per-session',
  idleTtlMs: 10 * 60 * 1000,
  restartCost: 2,
};

export function runtimePolicyOf(engine: string): EngineRuntimePolicy {
  return enginePlugin(engine)?.runtimePolicy ?? DEFAULT_ENGINE_RUNTIME_POLICY;
}

export interface IdleSuspendLimits {
  readonly maxPerSession: number;
  readonly maxSharedHost: number;
}

export function shouldDetachStandbyOnPressure(reason: string): boolean {
  return reason === 'memory pressure' || reason === 'child process bloat';
}

export function shouldEvictOnSuspend(
  reason: string,
  evictMode?: 'sync' | 'defer-dirty' | 'none',
): boolean {
  const mode = evictMode ?? (reason === 'idle-sweep' ? 'defer-dirty' : 'none');
  return mode !== 'none';
}

export interface ExtraSuspendGuardHost {
  readonly worktreeOpsBusy?: ReadonlySet<string>;
  readonly seedInflight?: { has(id: string): boolean };
  turnRetryOf?: (sessionId: string) => unknown;
  readonly isDispatching: (sessionId: string) => boolean;
  readonly hasPendingDispatchAbort: (sessionId: string) => boolean;
  readonly hasPendingSteer: (sessionId: string) => boolean;
  readonly steerEcho: { hasPending: (sessionId: string) => boolean };
  readonly undoingSessions: ReadonlySet<string>;
  readonly compactingSessions?: ReadonlySet<string>;
  readonly turnOpen: ReadonlySet<string>;
  readonly goalStatus: ReadonlyMap<string, string>;
  hasActiveSwarm?: (sessionId: string) => boolean;
  readonly messageStore: {
    isResident: (sessionId: string) => boolean;
    unsettledIdsOfIfResident?: (sessionId: string) => ReadonlySet<string> | undefined;
  };
  readonly getMessages: (sessionId: string) => import('@shared/types').UnifiedMessage[];
}

export function canSuspendAdapterCore(
  host: ExtraSuspendGuardHost,
  s: LiveSession,
  opts: {
    ignoreDesktopFocus: boolean;
    isDesktopActive: boolean;
    isHandovering: boolean;
    suspendablePolicy: boolean;
    bgAnyActive: boolean;
    hasUnsettledTools: (msgs: import('@shared/types').UnifiedMessage[]) => boolean;
    keepsResident: (msgs: import('@shared/types').UnifiedMessage[]) => boolean;
  },
): boolean {
  if (!s.adapter || s.starting || s.meta.status !== 'idle') return false;
  const id = s.meta.id;
  if (!opts.ignoreDesktopFocus && opts.isDesktopActive) return false;
  if (opts.isHandovering || !opts.suspendablePolicy) return false;
  if (
    host.isDispatching(id) ||
    host.hasPendingDispatchAbort(id) ||
    host.hasPendingSteer(id) ||
    host.steerEcho.hasPending(id) ||
    host.undoingSessions.has(id) ||
    host.compactingSessions?.has(id) ||
    hasExtraSuspendBlocker(host, id) ||
    host.turnOpen.has(id) ||
    (host.goalStatus.get(id) && host.goalStatus.get(id) !== 'complete') ||
    opts.bgAnyActive ||
    host.hasActiveSwarm?.(id)
  ) {
    return false;
  }
  const unsettled = host.messageStore.unsettledIdsOfIfResident?.(id);
  if (unsettled !== undefined) {
    if (unsettled.size > 0) return false;
  } else if (host.messageStore.isResident(id)) {
    const msgs = host.getMessages(id);
    if (opts.hasUnsettledTools(msgs) || opts.keepsResident(msgs)) {
      return false;
    }
  }
  return true;
}

/** 额外运行时阻塞保护：worktree 操作/seed 注入/回合重试中均不得挂起适配器。 */
export function hasExtraSuspendBlocker(host: ExtraSuspendGuardHost, sessionId: string): boolean {
  return Boolean(
    host.worktreeOpsBusy?.has(sessionId) ||
      host.seedInflight?.has(sessionId) ||
      host.turnRetryOf?.(sessionId),
  );
}

/**
 * 按引擎分档 TTL 与重启代价挑选本轮应挂起的空闲适配器：
 * 1. 各引擎独立按 `policy.idleTtlMs` 判过期（antigravity/omp 30min，其余 10min）；
 * 2. 独立子进程与共享宿主引擎分池计上限，避免轻量共享适配器挤占重进程名额；
 * 3. 超上限时按 `restartCost ASC, adapterLastUsedAt ASC` 优先淘汰低重启代价引擎。
 */
export const IDLE_CAP_MIN_GRACE_MS = 60_000;

export function selectIdleAdaptersToSuspend(
  idle: readonly LiveSession[],
  now: number,
  limits: IdleSuspendLimits,
): LiveSession[] {
  if (idle.length === 0) return [];
  const selected = new Set<LiveSession>();
  const perSessionAlive: LiveSession[] = [];
  const sharedHostAlive: LiveSession[] = [];

  for (const s of idle) {
    const policy = runtimePolicyOf(s.meta.engine);
    if (now - s.adapterLastUsedAt >= policy.idleTtlMs) {
      selected.add(s);
      continue;
    }
    if (policy.processModel === 'shared-host') sharedHostAlive.push(s);
    else perSessionAlive.push(s);
  }

  const evictOverCap = (pool: LiveSession[], cap: number): void => {
    const excess = pool.length - cap;
    if (excess <= 0) return;
    pool.sort((a, b) => {
      const costDiff = runtimePolicyOf(a.meta.engine).restartCost - runtimePolicyOf(b.meta.engine).restartCost;
      if (costDiff !== 0) return costDiff;
      return a.adapterLastUsedAt - b.adapterLastUsedAt;
    });
    let picked = 0;
    for (let i = 0; i < pool.length && picked < excess; i++) {
      const candidate = pool[i]!;
      // 常规 cap 淘汰须满足 60s 最小空闲宽限，避免刚结束回合的热会话被立刻杀掉重建。
      if (now - candidate.adapterLastUsedAt < IDLE_CAP_MIN_GRACE_MS) continue;
      selected.add(candidate);
      picked += 1;
    }
  };
  evictOverCap(perSessionAlive, limits.maxPerSession);
  evictOverCap(sharedHostAlive, limits.maxSharedHost);

  return [...selected];
}

export interface StartGateAcquireOptions {
  readonly engine: string;
  readonly minHeavyGapMs: number;
  readonly getLastHeavySpawnAt: () => number;
  readonly setLastHeavySpawnAt: (ts: number) => void;
}

export interface StartGatePermit {
  readonly queueMs: number;
  readonly gapMs: number;
  release(): void;
}

/** 双通道启动并发闸：重进程受 2 并发 + 800ms 节流，共享宿主与低代价引擎走独立轻量通道不互堵。 */
export class SessionStartGate {
  private activeHeavy = 0;
  private heavyQueue: Array<() => void> = [];
  private activeLight = 0;
  private lightQueue: Array<() => void> = [];

  constructor(
    private readonly maxHeavy: number,
    private readonly maxLight: number,
  ) {}

  async acquire(opts: StartGateAcquireOptions): Promise<StartGatePermit> {
    const policy = runtimePolicyOf(opts.engine);
    const isHeavy = policy.processModel === 'per-session' && policy.restartCost >= 2;
    const tQueue = Date.now();
    if (isHeavy) {
      if (this.activeHeavy >= this.maxHeavy) {
        await new Promise<void>((resolve) => this.heavyQueue.push(resolve));
      } else {
        this.activeHeavy += 1;
      }
      const queueMs = Date.now() - tQueue;
      const tGap = Date.now();
      const now = Date.now();
      const rawLast = opts.getLastHeavySpawnAt();
      // 预留发射时刻与并发槽同步完成；若检测到系统时钟回拨（远大于当前时刻），收敛回当前节流基线防长时阻塞。
      const last = rawLast > now + opts.minHeavyGapMs * 2 ? now - opts.minHeavyGapMs : rawLast;
      const spawnAt = Math.max(now, last + opts.minHeavyGapMs);
      opts.setLastHeavySpawnAt(spawnAt);
      const waitGap = spawnAt - now;
      if (waitGap > 0) await new Promise<void>((resolve) => setTimeout(resolve, waitGap));
      const gapMs = Date.now() - tGap;
      let released = false;
      return {
        queueMs,
        gapMs,
        release: () => {
          if (released) return;
          released = true;
          const next = this.heavyQueue.shift();
          if (next) next();
          else this.activeHeavy -= 1;
        },
      };
    }

    if (this.activeLight >= this.maxLight) {
      await new Promise<void>((resolve) => this.lightQueue.push(resolve));
    } else {
      this.activeLight += 1;
    }
    const queueMs = Date.now() - tQueue;
    let released = false;
    return {
      queueMs,
      gapMs: 0,
      release: () => {
        if (released) return;
        released = true;
        const next = this.lightQueue.shift();
        if (next) next();
        else this.activeLight -= 1;
      },
    };
  }
}

/** 预热前检查该会话当前模型是否已触发连续失败上限。 */
export function isWarmUpBlockedByModelFailures(
  s: LiveSession,
  supportsModelNotFoundHeal: boolean,
): boolean {
  if (!s.modelFailureCount || !s.meta.modelId) return false;
  const limit = supportsModelNotFoundHeal ? 2 : 1;
  return (s.modelFailureCount.get(s.meta.modelId) ?? 0) >= limit;
}

export interface StartEnqueueSnapshot {
  readonly genAtEnqueue: number;
  readonly epochAtEnqueue: number;
  readonly closedAtEnqueue: boolean;
}

/** 在任何 await / 排队之前捕获启动代际与关闭态快照。 */
export function captureStartEnqueueSnapshot(s: LiveSession): StartEnqueueSnapshot {
  return {
    genAtEnqueue: s.runtimeGen ?? 0,
    epochAtEnqueue: s.adapterEpoch ?? 0,
    closedAtEnqueue: s.closedByUser === true,
  };
}

/** 校验排队/preflight 期间会话代际、关闭态与宿主成员身份是否仍未变化。 */
export function isStartEnqueueStillCurrent(params: {
  readonly session: LiveSession;
  readonly currentSession: LiveSession | undefined;
  readonly isShuttingDown: boolean;
  readonly isClosing: boolean;
  readonly snapshot: StartEnqueueSnapshot;
}): boolean {
  if (params.isShuttingDown || params.isClosing) return false;
  if (params.currentSession !== params.session) return false;
  if (
    (params.session.runtimeGen ?? 0) !== params.snapshot.genAtEnqueue ||
    (params.session.adapterEpoch ?? 0) !== params.snapshot.epochAtEnqueue
  ) {
    return false;
  }
  if (!params.snapshot.closedAtEnqueue && params.session.closedByUser === true) return false;
  return true;
}

/** 筛选某 Antigravity 账号槽位上当前可安全挂起的空闲适配器。 */
export function selectIdleAdaptersForAntigravitySlot(
  sessions: Iterable<LiveSession>,
  slot: number,
  isSupportedEngine: (engine: string) => boolean,
  canSuspend: ((s: LiveSession) => boolean) | undefined,
): LiveSession[] {
  if (!canSuspend) return [];
  const out: LiveSession[] = [];
  for (const s of sessions) {
    if (!isSupportedEngine(s.meta.engine) || !s.adapter) continue;
    if ((s.meta.antigravityAccountSlot ?? 1) !== slot) continue;
    if (canSuspend(s)) out.push(s);
  }
  return out;
}

export interface RuntimeReadyTimingInput {
  readonly sessionId: string;
  readonly engine: string;
  readonly engineSessionId: string | undefined;
  readonly resumed: boolean;
  readonly startTs: number;
  readonly readyNow: number;
  readonly outerTiming?: {
    readonly outerStartTs: number;
    readonly preflightMs: number;
    readonly queueMs: number;
    readonly gapMs: number;
  };
  readonly startupFactsMs: number;
  readonly buildMs: number;
  readonly adapterStartMs: number;
}

/** 构造 `engine runtime ready` 阶段耗时拆解日志负载。 */
export function buildRuntimeReadyLogPayload(input: RuntimeReadyTimingInput): Record<string, unknown> {
  const innerMs = input.readyNow - input.startTs;
  return {
    sessionId: input.sessionId,
    engine: input.engine,
    engineSessionId: input.engineSessionId,
    resumed: input.resumed,
    ms: innerMs,
    totalMs: input.outerTiming ? input.readyNow - input.outerTiming.outerStartTs : innerMs,
    ...(input.outerTiming
      ? {
          preflightMs: input.outerTiming.preflightMs,
          queueMs: input.outerTiming.queueMs,
          gapMs: input.outerTiming.gapMs,
        }
      : {}),
    startupFactsMs: input.startupFactsMs,
    buildMs: input.buildMs,
    adapterStartMs: input.adapterStartMs,
  };
}
