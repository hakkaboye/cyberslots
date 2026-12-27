export interface WaitForOptions<T> {
  timeoutMs?: number;
  intervalMs?: number;
  label?: string;
  formatLast?: (value: T | undefined) => string;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_INTERVAL_MS = 100;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function summarize(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return value.length > 240 ? `${value.slice(0, 240)}...` : value;
  try {
    const json = JSON.stringify(value);
    return json.length > 240 ? `${json.slice(0, 240)}...` : json;
  } catch {
    return String(value);
  }
}

export type Truthy<T> = Exclude<T, false | null | undefined | 0 | ''>;

/**
 * 轮询条件直到返回 truthy 值（或断言抛错停止前持续观察），失败时输出最后一次观测值与耗时。
 * 统一替代散落在场景里的短周期固定 `for (...) await sleep(...)` 假预算。
 */
export async function waitFor<T>(
  predicate: () => Promise<T> | T,
  options: WaitForOptions<T> = {},
): Promise<Truthy<T>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const label = options.label ?? 'condition';
  const formatLast = options.formatLast ?? summarize;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let lastValue: T | undefined;
  let lastError: unknown;
  let attempts = 0;

  for (;;) {
    attempts += 1;
    try {
      const value = await predicate();
      lastValue = value;
      lastError = undefined;
      if (value) return value as Truthy<T>;
    } catch (error) {
      if (
        error instanceof TypeError ||
        error instanceof ReferenceError ||
        error instanceof SyntaxError ||
        (error && typeof error === 'object' && (error as { code?: unknown }).code === 'CS_HARNESS_DENIED')
      ) {
        throw error;
      }
      lastError = error;
    }
    if (Date.now() >= deadline) {
      const elapsedMs = Date.now() - startedAt;
      const tail = lastError !== undefined
        ? `lastError=${lastError instanceof Error ? lastError.message : String(lastError)}`
        : `lastValue=${formatLast(lastValue)}`;
      throw new Error(`waitFor("${label}") timed out after ${elapsedMs}ms (${attempts} attempts); ${tail}`);
    }
    await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
  }
}
