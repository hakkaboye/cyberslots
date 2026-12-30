/**
 * changesListFlightGate — `session.changesList` 按键在飞单飞闸（契约 116）。
 *
 * 设计约束：
 *  - 所有内部 Map/Set 收拢在工厂闭包内，禁止模块顶层无界 Map（perf-hygiene P7）；
 *  - 仅在「本地代次未被失效 ∧ 外部 `ChangeTracker.diffCacheEpoch` 未漂移」时复用同键在飞 Promise；
 *  - `finally` 按 Promise 身份严格比对后再删除表项，防止已失效旧飞行误删后续新飞行；
 *  - 写操作（revert / accept / undoRevert / undoToMessage / link / absorb / revertBuilderSessions）
 *    通过 `invalidateSession(sessionId)` 精确失效该会话全部 cwd 键，不影响其他会话并发复用。
 */
import {
  resolveChangesListMode,
  type ChangesListMode,
  type ChangesListOptions,
} from '@shared/changesVisibility';
import type { SessionChangeEntry } from '@shared/ipc';

export interface ChangesListFlightSpec {
  readonly mode: ChangesListMode;
  /** 是否需要在单飞闸层清除旧飞行与会话根缓存（revalidate / safetyGate）。 */
  readonly gateFresh: boolean;
  /** 是否向真实 Git 分类器要求原子双检安全闸（仅 safetyGate）。 */
  readonly classifyFresh: boolean;
  /** ShadowGit 写锁忙时是否允许快返上次好快照并异步收敛（cached / revalidate）。 */
  readonly allowStaleOnBusy: boolean;
}

/** 将外部 `ChangesListOptions` 解析为统一的三态执行规格（保持调用方零新增分支）。 */
export function resolveChangesListFlightSpec(opts?: ChangesListOptions): ChangesListFlightSpec {
  const mode = resolveChangesListMode(opts);
  return {
    mode,
    gateFresh: mode !== 'cached',
    classifyFresh: mode === 'safetyGate',
    allowStaleOnBusy: mode !== 'safetyGate',
  };
}

export interface ChangesListFlightRunOptions {
  /** 强制取代普通在飞计算并启动新一轮 fresh 计算；同代次并发 fresh 自动合并防踩踏。 */
  readonly fresh?: boolean;
  /** 安全闸模式（fail-closed）：绝不复用任何既有在飞 Promise（含 revalidate），强制失效旧飞行并开启全新探测。 */
  readonly safetyGate?: boolean;
  /** 在登记 fresh 飞行、快照 externalEpoch 前同步执行（如仅清理当前会话关联根缓存）。 */
  readonly prepareFresh?: () => void;
}

export interface ChangesListFlightGate<T = SessionChangeEntry[]> {
  run(key: string, compute: () => Promise<T>, opts?: ChangesListFlightRunOptions): Promise<T>;
  invalidate(key?: string): void;
  invalidateSession(sessionId?: string): void;
}

interface FlightEntry<T> {
  readonly promise: Promise<T>;
  readonly localEpoch: number;
  readonly externalEpoch: number | string;
  readonly fresh: boolean;
  readonly safetyGate: boolean;
  invalidated: boolean;
}

interface StartingFrame {
  readonly key: string;
  invalidated: boolean;
}

function matchesSessionKey(key: string, sessionId: string): boolean {
  return key === sessionId || key.startsWith(`${sessionId}\0`);
}

export function createChangesListFlightGate<T = SessionChangeEntry[]>(
  getExternalEpoch?: (key: string) => number | string | undefined,
): ChangesListFlightGate<T> {
  const flights = new Map<string, FlightEntry<T>>();
  const starting = new Set<StartingFrame>();
  let localEpoch = 0;
  let globalInvalidationEpoch = 0;

  const readExternalEpoch = (key: string): number | string => getExternalEpoch?.(key) ?? 0;

  const invalidateKeyInternal = (key: string): void => {
    localEpoch += 1;
    const existing = flights.get(key);
    if (existing) {
      existing.invalidated = true;
      flights.delete(key);
    }
    for (const frame of starting) {
      if (frame.key === key) frame.invalidated = true;
    }
  };

  return {
    run(key: string, compute: () => Promise<T>, opts?: ChangesListFlightRunOptions): Promise<T> {
      const wantSafetyGate = opts?.safetyGate === true;
      const wantFresh = opts?.fresh === true || wantSafetyGate;
      const preExternalEpoch = readExternalEpoch(key);
      const existing = flights.get(key);
      if (
        existing &&
        !existing.invalidated &&
        existing.localEpoch >= globalInvalidationEpoch &&
        existing.externalEpoch === preExternalEpoch &&
        (!wantFresh || existing.fresh) &&
        (!wantSafetyGate || existing.safetyGate)
      ) {
        return existing.promise;
      }

      if (wantFresh) {
        invalidateKeyInternal(key);
        opts?.prepareFresh?.();
      }

      // 在 prepareFresh 清理目标根缓存并推进 diffCacheEpoch 之后再捕获代次，
      // 确保随后的并发 fresh / normal 调用都能命中同一在飞 fresh Promise。
      const externalEpoch = readExternalEpoch(key);
      const startLocalEpoch = localEpoch;
      const frame: StartingFrame = { key, invalidated: false };
      starting.add(frame);
      let rawPromise: Promise<T>;
      try {
        rawPromise = compute();
      } catch (err) {
        starting.delete(frame);
        return Promise.reject(err);
      }
      starting.delete(frame);

      let tracked!: Promise<T>;
      tracked = (async () => {
        try {
          return await rawPromise;
        } finally {
          if (flights.get(key)?.promise === tracked) {
            flights.delete(key);
          }
        }
      })();

      const entry: FlightEntry<T> = {
        promise: tracked,
        localEpoch: startLocalEpoch,
        externalEpoch,
        fresh: wantFresh,
        safetyGate: wantSafetyGate,
        invalidated: frame.invalidated || startLocalEpoch < globalInvalidationEpoch,
      };
      if (!entry.invalidated && readExternalEpoch(key) === externalEpoch) {
        flights.set(key, entry);
      }
      return tracked;
    },

    invalidate(key?: string): void {
      if (key === undefined) {
        localEpoch += 1;
        globalInvalidationEpoch = localEpoch;
        for (const entry of flights.values()) entry.invalidated = true;
        flights.clear();
        for (const frame of starting) frame.invalidated = true;
        return;
      }
      invalidateKeyInternal(key);
    },

    invalidateSession(sessionId?: string): void {
      if (!sessionId) return;
      localEpoch += 1;
      for (const [key, entry] of flights) {
        if (matchesSessionKey(key, sessionId)) {
          entry.invalidated = true;
          flights.delete(key);
        }
      }
      for (const frame of starting) {
        if (matchesSessionKey(frame.key, sessionId)) frame.invalidated = true;
      }
    },
  };
}
