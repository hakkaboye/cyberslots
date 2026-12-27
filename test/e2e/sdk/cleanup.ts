import type { Harness } from './harness';

export type CleanupTask = () => Promise<unknown> | unknown;

/**
 * 保留的 Harness 内部 localStorage 键：严禁在用例清理中直接调用 `localStorage.clear()`，
 * 否则会重置 AX uid 计数器并导致跨快照 uid 碰撞。
 */
export const HARNESS_PRESERVED_LOCAL_STORAGE_KEYS = [
  '__CS_HARNESS_UID_NEXT__',
  '__CS_HARNESS_UID_STATE__',
] as const;

/**
 * LIFO 资源回收器：按注册逆序执行所有清理步骤，失败时通过 AggregateError 聚合全部错误而不吞错。
 */
export class Scope {
  private readonly disposers: Array<{ label: string; fn: CleanupTask }> = [];

  defer(label: string, fn: CleanupTask): void {
    this.disposers.push({ label, fn });
  }

  trackSession(harness: Harness, sessionId: string): string {
    this.defer(`sessionDelete:${sessionId}`, async () => {
      const list = await harness.api('sessionList');
      if (list.some((item) => item.id === sessionId)) {
        await harness.api('sessionDelete', sessionId);
      }
    });
    return sessionId;
  }

  trackPrompt(harness: Harness, promptId: string): string {
    this.defer(`promptsDelete:${promptId}`, async () => {
      const list = await harness.api('promptsList');
      if (list.some((item) => item.id === promptId)) {
        await harness.api('promptsDelete', promptId);
      }
    });
    return promptId;
  }

  trackTerminal(harness: Harness, terminalId: string): string {
    this.defer(`terminalDispose:${terminalId}`, async () => {
      await harness.api('terminalDispose', terminalId);
    });
    return terminalId;
  }

  trackRace(harness: Harness, raceId: string): string {
    this.defer(`raceCancel:${raceId}`, async () => {
      const list = await harness.api('raceList');
      if (list.some((item) => item.id === raceId)) {
        await harness.api('raceCancel', raceId);
      }
    });
    return raceId;
  }

  async dispose(): Promise<void> {
    const errors: unknown[] = [];
    while (this.disposers.length > 0) {
      const entry = this.disposers.pop()!;
      try {
        await entry.fn();
      } catch (error) {
        errors.push(new Error(`Cleanup step "${entry.label}" failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error }));
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, `E2E Scope cleanup failed (${errors.length} errors)`);
    }
  }
}

/**
 * 白名单清理浏览器存储：清空 sessionStorage，并清空除 Harness 内部 UID 键之外的所有 localStorage 键。
 */
export async function clearLocalStoragePreservingHarness(
  harness: Harness,
  extraKeepKeys: readonly string[] = [],
): Promise<void> {
  const keep = [...new Set([...HARNESS_PRESERVED_LOCAL_STORAGE_KEYS, ...extraKeepKeys])];
  await harness.eval((keysToKeep) => {
    const keepSet = new Set(keysToKeep);
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (key !== null && !keepSet.has(key)) localStorage.removeItem(key);
    }
    sessionStorage.clear();
  }, keep);
}
