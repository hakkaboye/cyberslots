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
import type { SessionChangeEntry } from '@shared/ipc';

export interface ChangesListFlightGate<T = SessionChangeEntry[]> {
  run(key: string, compute: () => Promise<T>): Promise<T>;
  invalidate(key?: string): void;
  invalidateSession(sessionId?: string): void;
}

interface FlightEntry<T> {
  readonly promise: Promise<T>;
  readonly localEpoch: number;
  readonly externalEpoch: number;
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
  getExternalEpoch?: () => number | undefined,
): ChangesListFlightGate<T> {
  const flights = new Map<string, FlightEntry<T>>();
  const starting = new Set<StartingFrame>();
  let localEpoch = 0;
  let globalInvalidationEpoch = 0;

  const readExternalEpoch = (): number => getExternalEpoch?.() ?? 0;

  return {
    run(key: string, compute: () => Promise<T>): Promise<T> {
      const externalEpoch = readExternalEpoch();
      const existing = flights.get(key);
      if (
        existing &&
        !existing.invalidated &&
        existing.localEpoch >= globalInvalidationEpoch &&
        existing.externalEpoch === externalEpoch
      ) {
        return existing.promise;
      }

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
        invalidated: frame.invalidated || startLocalEpoch < globalInvalidationEpoch,
      };
      if (!entry.invalidated && readExternalEpoch() === externalEpoch) {
        flights.set(key, entry);
      }
      return tracked;
    },

    invalidate(key?: string): void {
      localEpoch += 1;
      if (key === undefined) {
        globalInvalidationEpoch = localEpoch;
        for (const entry of flights.values()) entry.invalidated = true;
        flights.clear();
        for (const frame of starting) frame.invalidated = true;
        return;
      }
      const existing = flights.get(key);
      if (existing) {
        existing.invalidated = true;
        flights.delete(key);
      }
      for (const frame of starting) {
        if (frame.key === key) frame.invalidated = true;
      }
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
