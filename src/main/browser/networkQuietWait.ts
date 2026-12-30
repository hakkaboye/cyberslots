/**
 * networkQuietWait —— `waitUntil: "network-quiet"` 独立叶子模块（Step 3.1）。
 *
 * 纪律：
 * - 在导航动作发起**前**调用 `beginNetworkQuietTracker(page)` 挂接请求监听；
 * - 仅追踪本动作新触发的 `document` / `xhr` / `fetch` 请求，排除长连接与后台信标
 *   （`eventsource` / `websocket` / `ping` / `beacon`）；
 * - 导航到达后等待全部被追踪请求结束并连续静默 `quietMs`（默认 500ms）；
 * - 超过 `timeoutMs`（默认 5000ms）降级返回 `{ quiet: false, partial: true, stage, inFlightRequests }`，
 *   绝不抛错打断已到达的页面导航；所有监听器与定时器在 `finally`/`dispose` 中严格回收。
 */

import type { Page } from "playwright-core";

import { redactUrlForTool } from "../util/urlRedact";

export const NETWORK_QUIET_IDLE_MS = 500;
export const NETWORK_QUIET_DEFAULT_TIMEOUT_MS = 5_000;

const IGNORED_RESOURCE_TYPES = new Set([
  "eventsource",
  "websocket",
  "ping",
  "beacon",
]);

const TRACKED_RESOURCE_TYPES = new Set(["document", "xhr", "fetch"]);

export interface InFlightRequestSummary {
  readonly method: string;
  readonly url: string;
  readonly resourceType: string;
  readonly elapsedMs: number;
}

export interface NetworkQuietResult {
  readonly quiet: boolean;
  readonly partial: boolean;
  readonly stage: "settled" | "network-quiet" | "aborted" | "page-closed";
  readonly waitedMs: number;
  readonly trackedCount: number;
  readonly inFlightCount: number;
  readonly inFlightRequests: readonly InFlightRequestSummary[];
}

export interface NetworkQuietWaitOptions {
  quietMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface NetworkQuietTracker {
  waitQuiet(opts?: NetworkQuietWaitOptions): Promise<NetworkQuietResult>;
  dispose(): void;
}

interface PlaywrightRequestLike {
  resourceType?: () => string;
  method?: () => string;
  url?: () => string;
}

interface TrackedEntry {
  readonly method: string;
  readonly url: string;
  readonly resourceType: string;
  readonly startedAt: number;
}

function classifyTrackedType(req: PlaywrightRequestLike): string | undefined {
  try {
    const rt = typeof req.resourceType === "function" ? String(req.resourceType()).toLowerCase() : "";
    if (!rt || IGNORED_RESOURCE_TYPES.has(rt)) return undefined;
    return TRACKED_RESOURCE_TYPES.has(rt) ? rt : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 在导航动作发起前安装请求监听器，捕获本动作新触发的 Document/XHR/fetch 请求。
 */
export function beginNetworkQuietTracker(page: Page): NetworkQuietTracker {
  const inFlight = new Map<unknown, TrackedEntry>();
  let trackedCount = 0;
  let lastActivityAt = Date.now();
  let disposed = false;
  let onStateChange: (() => void) | undefined;

  const onRequest = (raw: unknown): void => {
    if (disposed || !raw || typeof raw !== "object") return;
    const req = raw as PlaywrightRequestLike;
    const resourceType = classifyTrackedType(req);
    if (!resourceType) return;
    const now = Date.now();
    const method = (() => {
      try {
        return typeof req.method === "function" ? String(req.method()).toUpperCase() : "GET";
      } catch {
        return "GET";
      }
    })();
    const url = (() => {
      try {
        return typeof req.url === "function" ? redactUrlForTool(String(req.url())) : "";
      } catch {
        return "";
      }
    })();
    inFlight.set(raw, { method, url, resourceType, startedAt: now });
    trackedCount += 1;
    lastActivityAt = now;
    onStateChange?.();
  };

  const onRequestDone = (raw: unknown): void => {
    if (disposed || !inFlight.delete(raw)) return;
    lastActivityAt = Date.now();
    onStateChange?.();
  };

  const pageEv = page as unknown as {
    on?: (ev: string, fn: (arg: unknown) => void) => void;
    off?: (ev: string, fn: (arg: unknown) => void) => void;
  };
  pageEv.on?.("request", onRequest);
  pageEv.on?.("requestfinished", onRequestDone);
  pageEv.on?.("requestfailed", onRequestDone);

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    onStateChange = undefined;
    pageEv.off?.("request", onRequest);
    pageEv.off?.("requestfinished", onRequestDone);
    pageEv.off?.("requestfailed", onRequestDone);
  };

  const snapshotInFlight = (now: number): InFlightRequestSummary[] => {
    const out: InFlightRequestSummary[] = [];
    for (const entry of inFlight.values()) {
      if (out.length >= 10) break;
      out.push({
        method: entry.method,
        url: entry.url,
        resourceType: entry.resourceType,
        elapsedMs: Math.max(0, now - entry.startedAt),
      });
    }
    return out;
  };

  const waitQuiet = (opts?: NetworkQuietWaitOptions): Promise<NetworkQuietResult> => {
    const quietMs =
      typeof opts?.quietMs === "number" && Number.isFinite(opts.quietMs) && opts.quietMs >= 0
        ? Math.round(opts.quietMs)
        : NETWORK_QUIET_IDLE_MS;
    const timeoutMs =
      typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? Math.round(opts.timeoutMs)
        : NETWORK_QUIET_DEFAULT_TIMEOUT_MS;
    const signal = opts?.signal;
    const waitStartedAt = Date.now();

    if (page.isClosed()) {
      dispose();
      return Promise.resolve({
        quiet: false,
        partial: true,
        stage: "page-closed",
        waitedMs: 0,
        trackedCount,
        inFlightCount: inFlight.size,
        inFlightRequests: snapshotInFlight(waitStartedAt),
      });
    }
    if (signal?.aborted) {
      dispose();
      return Promise.resolve({
        quiet: false,
        partial: true,
        stage: "aborted",
        waitedMs: 0,
        trackedCount,
        inFlightCount: inFlight.size,
        inFlightRequests: snapshotInFlight(waitStartedAt),
      });
    }

    return new Promise<NetworkQuietResult>((resolve) => {
      let quietTimer: ReturnType<typeof setTimeout> | undefined;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;

      const clearTimers = (): void => {
        if (quietTimer !== undefined) {
          clearTimeout(quietTimer);
          quietTimer = undefined;
        }
        if (deadlineTimer !== undefined) {
          clearTimeout(deadlineTimer);
          deadlineTimer = undefined;
        }
      };

      const finish = (
        quiet: boolean,
        stage: NetworkQuietResult["stage"],
      ): void => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (signal) signal.removeEventListener("abort", onAbort);
        pageEv.off?.("close", onClose);
        const now = Date.now();
        const inFlightRequests = quiet ? [] : snapshotInFlight(now);
        const inFlightCount = quiet ? 0 : inFlight.size;
        dispose();
        resolve({
          quiet,
          partial: !quiet,
          stage,
          waitedMs: Math.max(0, now - waitStartedAt),
          trackedCount,
          inFlightCount,
          inFlightRequests,
        });
      };

      const scheduleQuiet = (): void => {
        if (settled) return;
        if (quietTimer !== undefined) {
          clearTimeout(quietTimer);
          quietTimer = undefined;
        }
        if (inFlight.size > 0) return;
        const anchor = Math.max(waitStartedAt, lastActivityAt);
        const remainingQuiet = Math.max(0, anchor + quietMs - Date.now());
        if (remainingQuiet === 0) {
          finish(true, "settled");
          return;
        }
        quietTimer = setTimeout(() => {
          if (inFlight.size === 0) finish(true, "settled");
        }, remainingQuiet);
      };

      const onAbort = (): void => finish(false, "aborted");
      const onClose = (): void => finish(false, "page-closed");

      onStateChange = scheduleQuiet;
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      pageEv.on?.("close", onClose);

      deadlineTimer = setTimeout(() => {
        finish(false, "network-quiet");
      }, timeoutMs);

      scheduleQuiet();
    });
  };

  return { waitQuiet, dispose };
}

/** 仅在 `partial === true` 时输出结构化降级标记；成功静默返回空串。 */
export function formatNetworkQuietNotice(res: NetworkQuietResult | undefined): string {
  if (!res || !res.partial) return "";
  return ` [networkQuiet=${JSON.stringify({
    partial: true,
    stage: res.stage,
    waitedMs: res.waitedMs,
    inFlightCount: res.inFlightCount,
    inFlightRequests: res.inFlightRequests,
  })}]`;
}
