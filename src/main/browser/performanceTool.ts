/**
 * performanceTool —— Core Web Vitals 性能 Trace 录制与 Insights 分析（Deliverable 9A）。
 *
 * 工具集：`performance_start_trace` / `performance_stop_trace` / `performance_analyze_insight`
 *  - 主链路：CDP `Tracing.start` + `Tracing.end` + `IO.read` 读流（同时兼容 `Tracing.dataCollected`）
 *  - 双路融合：结合页内 `PerformanceObserver` / `PerformanceNavigationTiming` / `paint` / `resource`
 *    实测值（在 headless/mock CDP 缺少某些 trace mark 时提供精确 CWV 指标与资源瀑布）
 *  - 隐私与资源上限：trace URL 经 `redactUrlForTool` 脱敏；内存缓冲限制 150,000 事件；原文件
 *    只在传 `filePath`（经 `admitSavePath`）或 `saveRawTrace=true` 时写入。
 */

import type { WriteStream } from "node:fs";

import type { CDPSession, Page } from "playwright-core";

import type { SaveTargetLike } from "../infra/approvalGate";
import { withTimeout } from "../util/async";
import {
  allocateIsolatedOutputPath,
  createSafeWriteStream,
  type SavePathDeps,
} from "./artifactBroker";
import { settleDomQuiet } from "./domQuiet";
import { textResult, type PageToolResult } from "./toolResult";
import { L } from "../i18n";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import {
  PERF_ANALYZE_SECTIONS,
  PERFORMANCE_ANALYZE_INSIGHT_TOOL_DEF,
  PERFORMANCE_START_TRACE_TOOL_DEF,
  PERFORMANCE_STOP_TRACE_TOOL_DEF,
} from "./toolDefs";
import {
  summarizePerfArgs,
  validatePerfAnalyzeArgs,
  validatePerfStartArgs,
  validatePerfStopArgs,
} from "./toolArgSpecs/mediaPerfArgs";
export {
  PERF_ANALYZE_SECTIONS,
  PERFORMANCE_ANALYZE_INSIGHT_TOOL_DEF,
  PERFORMANCE_START_TRACE_TOOL_DEF,
  PERFORMANCE_STOP_TRACE_TOOL_DEF,
  summarizePerfArgs,
  validatePerfAnalyzeArgs,
  validatePerfStartArgs,
  validatePerfStopArgs,
};
import type {
  PerfCriticalChain,
  PerfInsightFinding,
  PerfLcpBreakdown,
  PerfNavigationPhaseTiming,
  PerfResourceTimingInput,
} from "./perfInsights";
import { sliceCustomTrackReport } from "./performanceCustomTrack";
import {
  MAX_TRACE_EVENTS,
  PERF_IO_CLOSE_TIMEOUT_MS,
  analyzeTraceEvents,
  raceTraceAbort,
  readTraceStream,
  type ActivePerfTrace,
  type BuiltinTracingHooks,
  type LivePerfVitals,
  type PerfTraceReport,
  type TraceEventRaw,
} from "./performanceTraceParse";

export type {
  ActivePerfTrace,
  BuiltinTracingHooks,
  LivePerfVitals,
  PerfCriticalChain,
  PerfInsightFinding,
  PerfLcpBreakdown,
  PerfNavigationPhaseTiming,
  PerfResourceTimingInput,
  PerfTraceReport,
  TraceEventRaw,
};
export { analyzeTraceEvents, readTraceStream };

const TRACE_COMPLETE_TIMEOUT_MS = 10_000;
const PERF_LIVE_PROBE_TIMEOUT_MS = 3_000;

export const DEFAULT_TRACE_CATEGORIES = [
  "-*",
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "loading",
  "blink.user_timing",
  "v8.execute",
] as const;

export interface PerformanceToolHost {
  cdpSession: (ref: PageRuntimeSession, page: Page) => Promise<CDPSession>;
  refreshPageInfo: (ref: PageRuntimeSession, page: Page) => Promise<void>;
  spill?: (tool: string, text: string) => string | Promise<string>;
  builtinTracing?: BuiltinTracingHooks;
}

export const VITALS_INIT_SCRIPT = `(() => {
  const prevObservers = Array.isArray(window.__csVitalsObservers) ? window.__csVitalsObservers : [];
  for (const obs of prevObservers) {
    try { obs && typeof obs.disconnect === 'function' && obs.disconnect(); } catch {}
  }
  const observers = [];
  window.__csVitalsObservers = observers;
  const reset = () => {
    window.__csVitals = {
      lcp: null,
      lcpLoadTime: 0,
      lcpEl: null,
      lcpUrl: null,
      cls: 0,
      clsWinStart: 0,
      clsWinPrev: 0,
      clsWinSum: 0,
      inpById: Object.create(null),
      longTasks: [],
    };
    return window.__csVitals;
  };
  window.__csVitalsReset = reset;
  window.__csVitalsInstalled = true;
  const st = reset();
  if (typeof PerformanceObserver !== 'function') return;
  const reg = (opts, cb) => {
    try {
      const po = new PerformanceObserver(cb);
      po.observe(opts);
      observers.push(po);
    } catch {}
  };
  reg({ type: 'largest-contentful-paint', buffered: true }, (list) => {
    for (const e of list.getEntries()) {
      window.__csVitals.lcp = e.startTime;
      window.__csVitals.lcpLoadTime = typeof e.loadTime === 'number' && e.loadTime > 0 ? e.loadTime : 0;
      if (typeof e.url === 'string' && e.url) window.__csVitals.lcpUrl = e.url;
      const el = e.element;
      window.__csVitals.lcpEl = el && el.tagName ? el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') : window.__csVitals.lcpEl;
    }
  });
  reg({ type: 'layout-shift', buffered: true }, (list) => {
    for (const e of list.getEntries()) {
      if (e.hadRecentInput) continue;
      const val = Number(e.value) || 0;
      if (val <= 0) continue;
      const cs = window.__csVitals;
      const t = Number(e.startTime) || 0;
      if (cs.clsWinSum > 0 && t - cs.clsWinPrev <= 1000 && t - cs.clsWinStart <= 5000) {
        cs.clsWinSum += val;
      } else {
        cs.clsWinStart = t;
        cs.clsWinSum = val;
      }
      cs.clsWinPrev = t;
      if (cs.clsWinSum > cs.cls) cs.cls = cs.clsWinSum;
    }
  });
  reg({ type: 'event', durationThreshold: 16, buffered: true }, (list) => {
    for (const e of list.getEntries()) {
      const iid = e.interactionId;
      if (!iid) continue;
      const map = window.__csVitals.inpById;
      if (!(iid in map) || e.duration > map[iid]) map[iid] = e.duration;
    }
  });
  reg({ type: 'longtask', buffered: true }, (list) => {
    for (const e of list.getEntries()) {
      if (window.__csVitals.longTasks.length < 50) {
        window.__csVitals.longTasks.push({ name: e.name || 'longtask', durationMs: e.duration, startOffsetMs: e.startTime });
      }
    }
  });
  void st;
})();`;

const LIVE_VITALS_PROBE_EXPR = `(() => {
  const out = {};
  const rd = (v) => Math.round(v * 10) / 10;
  try {
    const nav = performance.getEntriesByType('navigation')[0];
    if (nav) {
      if (Number.isFinite(nav.responseStart) && nav.responseStart >= 0) out.ttfbMs = rd(nav.responseStart);
      if (Number.isFinite(nav.domContentLoadedEventEnd) && nav.domContentLoadedEventEnd > 0) out.domContentLoadedMs = rd(nav.domContentLoadedEventEnd);
      if (Number.isFinite(nav.loadEventEnd) && nav.loadEventEnd > 0) out.loadMs = rd(nav.loadEventEnd);
      const navT = {};
      if (nav.redirectEnd > nav.redirectStart) navT.redirectMs = rd(nav.redirectEnd - nav.redirectStart);
      if (nav.domainLookupEnd > nav.domainLookupStart) navT.dnsMs = rd(nav.domainLookupEnd - nav.domainLookupStart);
      if (nav.connectEnd > nav.connectStart) navT.tcpMs = rd(nav.connectEnd - nav.connectStart);
      if (nav.secureConnectionStart > 0 && nav.connectEnd > nav.secureConnectionStart) navT.tlsMs = rd(nav.connectEnd - nav.secureConnectionStart);
      if (nav.responseStart >= nav.requestStart && nav.requestStart > 0) navT.ttfbMs = rd(nav.responseStart - nav.requestStart);
      else if (Number.isFinite(nav.responseStart) && nav.responseStart >= 0) navT.ttfbMs = rd(nav.responseStart);
      if (nav.responseEnd > nav.responseStart && nav.responseStart > 0) navT.docDownloadMs = rd(nav.responseEnd - nav.responseStart);
      if (Object.keys(navT).length > 0) out.navigationTiming = navT;
    }
    const paints = performance.getEntriesByType('paint');
    const fcp = paints.find((p) => p.name === 'first-contentful-paint');
    if (fcp) out.fcpMs = rd(fcp.startTime);
    const cs = window.__csVitals;
    if (cs) {
      if (typeof cs.lcp === 'number') out.lcpMs = rd(cs.lcp);
      if (typeof cs.lcpLoadTime === 'number' && cs.lcpLoadTime > 0) out.lcpLoadTimeMs = rd(cs.lcpLoadTime);
      if (typeof cs.lcpEl === 'string') out.lcpElement = cs.lcpEl;
      if (typeof cs.lcpUrl === 'string' && cs.lcpUrl) out.lcpUrl = cs.lcpUrl;
      if (typeof cs.cls === 'number') out.cls = Math.round(cs.cls * 10000) / 10000;
      if (cs.inpById) {
        const durs = Object.values(cs.inpById).filter((v) => typeof v === 'number' && v > 0).sort((a, b) => b - a);
        if (durs.length > 0) out.inpMs = rd(durs[Math.min(durs.length - 1, Math.floor(durs.length / 50))]);
      }
      if (Array.isArray(cs.longTasks) && cs.longTasks.length) out.longTasks = cs.longTasks;
    }
    const rawRes = performance.getEntriesByType('resource');
    const picked = rawRes.slice(0, 200);
    if (cs && typeof cs.lcpUrl === 'string' && cs.lcpUrl && rawRes.length > 200) {
      let lcpNorm = cs.lcpUrl;
      try { const u = new URL(cs.lcpUrl); u.hash = ''; lcpNorm = u.toString(); } catch {}
      const seen = new Set(picked);
      let extra = 0;
      for (let i = 200; i < rawRes.length && extra < 5; i++) {
        const r = rawRes[i];
        let rNorm = r.name;
        try { const u = new URL(r.name); u.hash = ''; rNorm = u.toString(); } catch {}
        if (rNorm === lcpNorm && !seen.has(r)) {
          picked.push(r);
          extra++;
        }
      }
    }
    const resources = picked.map((r) => {
      const timings = {};
      if (r.domainLookupStart > r.startTime) timings.queueMs = rd(Math.max(0, (r.requestStart || r.connectStart || r.domainLookupStart) - r.startTime));
      if (r.domainLookupEnd > r.domainLookupStart) timings.dnsMs = rd(r.domainLookupEnd - r.domainLookupStart);
      if (r.connectEnd > r.connectStart) timings.tcpMs = rd(r.connectEnd - r.connectStart);
      if (r.secureConnectionStart > 0 && r.connectEnd > r.secureConnectionStart) timings.tlsMs = rd(r.connectEnd - r.secureConnectionStart);
      if (r.responseStart > 0 && r.requestStart > 0 && r.responseStart >= r.requestStart) timings.ttfbMs = rd(r.responseStart - r.requestStart);
      if (r.responseEnd > r.responseStart && r.responseStart > 0) timings.downloadMs = rd(r.responseEnd - r.responseStart);
      return {
        url: r.name,
        initiatorType: r.initiatorType || 'other',
        durationMs: rd(r.duration || 0),
        transferSize: Number(r.transferSize) || 0,
        startTimeMs: rd(r.startTime || 0),
        responseEndMs: rd(r.responseEnd || 0),
        ...(typeof r.encodedBodySize === 'number' ? { encodedBodySize: r.encodedBodySize } : {}),
        ...(typeof r.decodedBodySize === 'number' ? { decodedBodySize: r.decodedBodySize } : {}),
        ...(typeof r.nextHopProtocol === 'string' && r.nextHopProtocol ? { protocol: r.nextHopProtocol } : {}),
        ...(typeof r.renderBlockingStatus === 'string' ? { renderBlockingStatus: r.renderBlockingStatus } : {}),
        ...(Object.keys(timings).length > 0 ? { timings } : {}),
      };
    });
    out.resources = resources;
  } catch {}
  return out;
})()`;

const RAW_TRACE_WRITE_TIMEOUT_MS = 30_000;

async function writeChunkWithDrain(
  stream: WriteStream,
  chunk: string,
  deadlineAt: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw new Error(L("写入原始 Trace 已中止", "Raw trace write aborted"));
  if (stream.errored) throw stream.errored;
  if (stream.destroyed || stream.closed) {
    throw new Error(L("写入流已提前关闭", "Write stream closed prematurely"));
  }
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) {
    throw new Error(L("写入原始 Trace 超时", "Raw trace write timed out"));
  }
  if (stream.write(chunk, "utf8")) return;
  await new Promise<void>((resolve, reject) => {
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const onErr = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const onClose = (): void => {
      cleanup();
      reject(stream.errored ?? new Error(L("写入流已提前关闭", "Write stream closed prematurely")));
    };
    const onAbort = (): void => {
      cleanup();
      reject(new Error(L("写入原始 Trace 已中止", "Raw trace write aborted")));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(L("写入原始 Trace 背压超时", "Raw trace write backpressure timed out")));
    }, Math.max(1, remainingMs));
    (timer as { unref?: () => void }).unref?.();
    const cleanup = (): void => {
      clearTimeout(timer);
      stream.off("drain", onDrain);
      stream.off("error", onErr);
      stream.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    stream.once("drain", onDrain);
    stream.once("error", onErr);
    stream.once("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function writeRawTraceAtomic(
  targetPath: string,
  events: readonly TraceEventRaw[],
  opts?: {
    isolated?: boolean;
    saveTarget?: SaveTargetLike;
    admitDeps?: SavePathDeps;
    isolatedRoot?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<void> {
  const deadlineAt = Date.now() + Math.max(100, opts?.timeoutMs ?? RAW_TRACE_WRITE_TIMEOUT_MS);
  const handle = await createSafeWriteStream(targetPath, {
    encoding: "utf8",
    isolated: opts?.isolated,
    saveTarget: opts?.saveTarget,
    admitDeps: opts?.admitDeps,
    isolatedRoot: opts?.isolatedRoot,
    tmpPrefix: ".cs-trace",
  });
  const { stream } = handle;
  let streamErr: Error | undefined;
  stream.once("error", (err) => {
    streamErr = err;
  });

  try {
    if (streamErr) throw streamErr;
    await writeChunkWithDrain(stream, '{"traceEvents":[\n', deadlineAt, opts?.signal);
    const batch: string[] = [];
    for (let i = 0; i < events.length; i++) {
      batch.push((i > 0 ? ",\n" : "") + JSON.stringify(events[i]));
      if (batch.length >= 250) {
        if (streamErr) throw streamErr;
        await writeChunkWithDrain(stream, batch.join(""), deadlineAt, opts?.signal);
        batch.length = 0;
      }
    }
    if (batch.length > 0) {
      if (streamErr) throw streamErr;
      await writeChunkWithDrain(stream, batch.join(""), deadlineAt, opts?.signal);
    }
    if (streamErr) throw streamErr;
    await writeChunkWithDrain(stream, "\n]}\n", deadlineAt, opts?.signal);
    await new Promise<void>((resolve, reject) => {
      if (opts?.signal?.aborted) {
        reject(new Error(L("写入原始 Trace 已中止", "Raw trace write aborted")));
        return;
      }
      if (streamErr) {
        reject(streamErr);
        return;
      }
      const remaining = Math.max(1, deadlineAt - Date.now());
      const onErr = (err: Error): void => {
        cleanup();
        reject(err);
      };
      const onAbort = (): void => {
        cleanup();
        reject(new Error(L("写入原始 Trace 已中止", "Raw trace write aborted")));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(L("写入原始 Trace 结束刷新超时", "Raw trace stream finalization timed out")));
      }, remaining);
      (timer as { unref?: () => void }).unref?.();
      const cleanup = (): void => {
        clearTimeout(timer);
        stream.off("error", onErr);
        opts?.signal?.removeEventListener("abort", onAbort);
      };
      stream.once("error", onErr);
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
      stream.end(() => {
        cleanup();
        resolve();
      });
    });
    await handle.commit();
  } catch (err) {
    await handle.abort();
    throw err;
  }
}

async function stopActiveTraceAndAnalyze(
  sessionId: string,
  ref: PageRuntimeSession,
  active: ActivePerfTrace,
  opts: {
    approvedSavePath?: string;
    saveRawTrace?: boolean;
    defaultSaveDir?: string;
    saveTarget?: SaveTargetLike;
    admitDeps?: SavePathDeps;
    isolatedRoot?: string;
    signal?: AbortSignal;
  },
): Promise<PerfTraceReport | null> {
  const { cdp, page } = active;
  if (active.builtinStop) {
    active.endSent = true;
    const live = !page.isClosed?.() && !active.disposed
      ? await withTimeout(
          page.evaluate(LIVE_VITALS_PROBE_EXPR),
          PERF_LIVE_PROBE_TIMEOUT_MS,
          L("实时探针超时", "Live vitals probe timed out"),
        )
          .then((res) => (res ?? {}) as LivePerfVitals)
          .catch(() => ({} as LivePerfVitals))
      : {};
    const out = await active.builtinStop({ maxEvents: MAX_TRACE_EVENTS });
    if (active.disposed) return null;
    const warning = out.truncated
      ? L(`宿主 Trace 事件达到 ${MAX_TRACE_EVENTS} 上限，已截断`, `Host trace events hit ${MAX_TRACE_EVENTS} limit; truncated`)
      : undefined;
    const report = analyzeTraceEvents(out.events, live, page.url(), Date.now() - active.startedAt, {
      truncated: out.truncated,
      warning,
    });
    if (opts.approvedSavePath || opts.saveRawTrace) {
      const usingIsolated = !opts.approvedSavePath;
      const targetPath =
        opts.approvedSavePath ??
        (await allocateIsolatedOutputPath(sessionId, "trace", "json", opts.defaultSaveDir)).filePath;
      await writeRawTraceAtomic(targetPath, out.events, {
        isolated: usingIsolated,
        saveTarget: opts.saveTarget,
        admitDeps: opts.admitDeps,
        isolatedRoot: opts.isolatedRoot,
        signal: opts.signal,
      });
      report.rawTracePath = targetPath;
    }
    ref.lastPerfReport = report;
    return report;
  }
  let streamHandle: string | undefined;
  let frozenLive: LivePerfVitals = {};
  try {
    let completeResolve: ((ev: { stream?: string }) => void) | undefined;
    const completePromise = new Promise<{ stream?: string }>((resolve) => {
      completeResolve = resolve;
    });
    const onComplete = (ev: unknown): void => {
      completeResolve?.((ev as { stream?: string }) ?? {});
    };
    cdp.once?.("Tracing.tracingComplete", onComplete);
    let endOk = true;
    active.endSent = true;
    await withTimeout(cdp.send("Tracing.end"), TRACE_COMPLETE_TIMEOUT_MS, L("Tracing.end 超时", "Tracing.end timed out")).catch(() => {
      endOk = false;
    });
    // 在读取可能耗时的 IO 流前先冻结实时页面探针快照，保证停止边界一致
    const livePromise = !page.isClosed?.() && !active.disposed
      ? raceTraceAbort(
          withTimeout(
            page.evaluate(LIVE_VITALS_PROBE_EXPR),
            PERF_LIVE_PROBE_TIMEOUT_MS,
            L("实时探针超时", "Live vitals probe timed out"),
          ),
          active,
        )
          .then((res) => (res ?? {}) as LivePerfVitals)
          .catch(() => ({} as LivePerfVitals))
      : Promise.resolve({} as LivePerfVitals);

    let timer: NodeJS.Timeout | undefined;
    const abortStopPromise = new Promise<{ stream?: string }>((resolve) => {
      if (active.disposed) {
        resolve({});
        return;
      }
      const off = active.onAbortStop?.(() => resolve({}));
      void completePromise.finally(() => off?.());
    });
    const done = endOk
      ? await Promise.race([
          completePromise,
          abortStopPromise,
          new Promise<{ stream?: string }>((resolve) => {
            timer = setTimeout(() => resolve({}), TRACE_COMPLETE_TIMEOUT_MS);
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
          cdp.off?.("Tracing.tracingComplete", onComplete);
        })
      : await Promise.race([completePromise, abortStopPromise, Promise.resolve({} as { stream?: string })]).finally(
          () => {
            cdp.off?.("Tracing.tracingComplete", onComplete);
          },
        );
    streamHandle = done.stream;

    frozenLive = active.disposed ? {} : ((await livePromise) ?? {});
  } finally {
    active.offCollected();
    if (active.initScriptId) {
      const scriptId = active.initScriptId;
      active.initScriptId = undefined;
      await withTimeout(
        cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }),
        PERF_IO_CLOSE_TIMEOUT_MS,
        L("removeScriptToEvaluateOnNewDocument 超时", "removeScriptToEvaluateOnNewDocument timed out"),
      ).catch(() => undefined);
    }
  }

  if (active.disposed) return null;

  let events = active.events;
  let truncated = events.length >= MAX_TRACE_EVENTS;
  let warning: string | undefined = truncated
    ? L(`实时收集事件达到 ${MAX_TRACE_EVENTS} 上限，已截断`, `Live collected events hit ${MAX_TRACE_EVENTS} limit; truncated`)
    : undefined;

  if (streamHandle) {
    try {
      const streamRes = await readTraceStream(cdp, streamHandle, active);
      if (active.disposed) return null;
      if (streamRes.events.length > 0) {
        events = streamRes.events;
        truncated = streamRes.truncated;
        warning = streamRes.warning;
      } else if (streamRes.warning) {
        truncated = streamRes.truncated;
        warning = streamRes.warning;
      }
    } catch {
      /* 回落已收集的 Tracing.dataCollected 事件 */
    }
  }

  if (active.disposed) return null;

  const live = frozenLive;
  const report = analyzeTraceEvents(events, live, page.url(), Date.now() - active.startedAt, {
    truncated,
    warning,
  });

  if (opts.approvedSavePath || opts.saveRawTrace) {
    const usingIsolated = !opts.approvedSavePath;
    const targetPath =
      opts.approvedSavePath ??
      (await allocateIsolatedOutputPath(sessionId, "trace", "json", opts.defaultSaveDir)).filePath;
    await writeRawTraceAtomic(targetPath, events, {
      isolated: usingIsolated,
      saveTarget: opts.saveTarget,
      admitDeps: opts.admitDeps,
      isolatedRoot: opts.isolatedRoot,
      signal: opts.signal,
    });
    report.rawTracePath = targetPath;
  }

  ref.lastPerfReport = report;
  return report;
}

async function spillPerfTextAsync(
  tool: string,
  text: string,
  spill?: (tool: string, text: string) => string | Promise<string>,
): Promise<string> {
  return spill ? await spill(tool, text) : text;
}

function spillPerfText(
  tool: string,
  text: string,
  spill?: (tool: string, text: string) => string,
): string {
  return spill ? spill(tool, text) : text;
}

function waitAbortableMs(ms: number, active: ActivePerfTrace): Promise<void> {
  if (ms <= 0 || active.disposed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      if (active.abortWait === abort) active.abortWait = undefined;
      resolve();
    };
    const abort = (): void => {
      done();
    };
    const timer = setTimeout(done, ms);
    active.abortWait = abort;
  });
}

export async function runPerformanceStartTrace(
  host: PerformanceToolHost,
  sessionId: string,
  ref: PageRuntimeSession,
  page: Page,
  args: Record<string, unknown>,
  timeout: number,
): Promise<PageToolResult> {
  if (ref.perfTrace) {
    return textResult(
      L(
        "当前会话已有性能 Trace 进行中，请先调用 performance_stop_trace",
        "A performance trace is already active in this session; call performance_stop_trace first",
      ),
      true,
    );
  }
  const cdp = await host.cdpSession(ref, page);
  const categories =
    Array.isArray(args.categories) && args.categories.length > 0
      ? (args.categories as string[])
      : [...DEFAULT_TRACE_CATEGORIES];
  const reload = args.reload === true;
  const autoStop = args.autoStop === true;
  const ignoreCache = args.ignoreCache === true;
  const waitMs = typeof args.waitMs === "number" ? args.waitMs : reload ? 500 : 1000;

  const events: TraceEventRaw[] = [];
  const onCollected = (ev: unknown): void => {
    const val = (ev as { value?: TraceEventRaw[] })?.value;
    if (!Array.isArray(val) || events.length >= MAX_TRACE_EVENTS) return;
    const take = Math.min(val.length, MAX_TRACE_EVENTS - events.length);
    for (let i = 0; i < take; i++) {
      const item = val[i];
      if (item) events.push(item);
    }
  };
  cdp.on?.("Tracing.dataCollected", onCollected);

  let initScriptId: string | undefined;
  let cacheChanged = false;
  let tracingActive = false;
  let active: ActivePerfTrace | undefined;
  try {
    if (reload) {
      await cdp.send("Page.enable").catch(() => undefined);
      const reg = (await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: VITALS_INIT_SCRIPT }).catch(() => undefined)) as
        | { identifier?: string }
        | undefined;
      initScriptId = reg?.identifier;
      if (ignoreCache) {
        await cdp.send("Network.enable").catch(() => undefined);
        await cdp.send("Network.setCacheDisabled", { cacheDisabled: true }).catch(() => undefined);
        cacheChanged = true;
      }
    } else {
      await page.evaluate(VITALS_INIT_SCRIPT).catch(() => undefined);
    }

    let usedBuiltinTracing = false;
    try {
      await cdp.send("Tracing.start", {
        transferMode: "ReturnAsStream",
        traceConfig: { includedCategories: categories },
      });
    } catch (cdpErr) {
      if (ref.bucket.origin === "builtin" && host.builtinTracing) {
        await host.builtinTracing.start(sessionId, categories);
        usedBuiltinTracing = true;
      } else {
        throw cdpErr;
      }
    }
    tracingActive = true;

    const abortStopListeners = new Set<() => void>();
    active = {
      cdp,
      page,
      startedAt: Date.now(),
      categories,
      events,
      initScriptId,
      offCollected: () => cdp.off?.("Tracing.dataCollected", onCollected),
      onAbortStop: (cb) => {
        abortStopListeners.add(cb);
        return () => abortStopListeners.delete(cb);
      },
      abortStop: () => {
        for (const cb of [...abortStopListeners]) {
          try { cb(); } catch {}
        }
        abortStopListeners.clear();
      },
      ...(usedBuiltinTracing && host.builtinTracing
        ? {
            builtinStop: (opts?: { maxEvents?: number }) => host.builtinTracing!.stop(sessionId, opts),
            builtinCancel: () => host.builtinTracing!.cancel(sessionId),
          }
        : {}),
    };
    ref.perfTrace = active;

    if (reload) {
      await page.reload({ waitUntil: "domcontentloaded", timeout });
      if (active.disposed || page.isClosed?.()) {
        if (ref.perfTrace === active) ref.perfTrace = undefined;
        return textResult(
          L("性能 Trace 已因页面关闭或会话切换而中止", "Performance trace aborted due to page closure or session switch"),
          true,
        );
      }
      await settleDomQuiet(page);
      if (active.disposed || page.isClosed?.()) {
        if (ref.perfTrace === active) ref.perfTrace = undefined;
        return textResult(
          L("性能 Trace 已因页面关闭或会话切换而中止", "Performance trace aborted due to page closure or session switch"),
          true,
        );
      }
      await host.refreshPageInfo(ref, page);
    }

    if (autoStop) {
      if (waitMs > 0) await waitAbortableMs(waitMs, active);
      if (active.disposed || ref.perfTrace !== active || page.isClosed?.()) {
        if (ref.perfTrace === active) ref.perfTrace = undefined;
        return textResult(
          L("性能 Trace 已因页面关闭或会话切换而中止", "Performance trace aborted due to page closure or session switch"),
          true,
        );
      }
      active.stopping = true;
      tracingActive = false;
      try {
        const report = await stopActiveTraceAndAnalyze(sessionId, ref, active, {});
        if (!report) {
          return textResult(
            L("性能 Trace 已因页面关闭或会话切换而中止", "Performance trace aborted due to page closure or session switch"),
            true,
          );
        }
        const outText = JSON.stringify({ ok: true, autoStopped: true, ...report }, null, 2);
        return textResult(await spillPerfTextAsync("performance_start_trace", outText, host.spill));
      } finally {
        if (ref.perfTrace === active) ref.perfTrace = undefined;
      }
    }

    return textResult(
      JSON.stringify({
        tracing: true,
        startedAt: active.startedAt,
        reload,
        categories,
      }),
    );
  } catch (err) {
    if (ref.perfTrace === active) ref.perfTrace = undefined;
    cdp.off?.("Tracing.dataCollected", onCollected);
    if (tracingActive && !active?.disposed && !active?.endSent) {
      if (active) active.endSent = true;
      await withTimeout(cdp.send("Tracing.end"), PERF_IO_CLOSE_TIMEOUT_MS, L("Tracing.end 超时", "Tracing.end timed out")).catch(() => undefined);
    }
    const scriptId = active?.initScriptId ?? initScriptId;
    if (scriptId && !active?.disposed) {
      if (active) active.initScriptId = undefined;
      await withTimeout(
        cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }),
        PERF_IO_CLOSE_TIMEOUT_MS,
        L("removeScriptToEvaluateOnNewDocument 超时", "removeScriptToEvaluateOnNewDocument timed out"),
      ).catch(() => undefined);
    }
    return textResult(
      L(
        `启动性能 Trace 失败：${err instanceof Error ? err.message : String(err)}`,
        `Failed to start performance trace: ${err instanceof Error ? err.message : String(err)}`,
      ),
      true,
    );
  } finally {
    if (cacheChanged) {
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => undefined);
    }
  }
}

export async function runPerformanceStopTrace(
  sessionId: string,
  ref: PageRuntimeSession | undefined,
  args: Record<string, unknown>,
  approvedSavePath?: string,
  defaultSaveDir?: string,
  spillResult?: (tool: string, text: string) => string | Promise<string>,
  saveTarget?: SaveTargetLike,
  saveAdmitDeps?: SavePathDeps,
  saveIsolatedRoot?: string,
  signal?: AbortSignal,
): Promise<PageToolResult> {
  const active = ref?.perfTrace;
  if (!ref || !active) {
    return textResult(
      L(
        "当前没有进行中的性能 Trace，请先调用 performance_start_trace",
        "No performance trace is running; call performance_start_trace first",
      ),
      true,
    );
  }
  if (active.stopping) {
    return textResult(
      L(
        "当前性能 Trace 正在停止，请稍后再试",
        "Performance trace is currently stopping; please retry shortly",
      ),
      true,
    );
  }
  active.stopping = true;
  active.abortWait?.();
  try {
    const report = await stopActiveTraceAndAnalyze(sessionId, ref, active, {
      approvedSavePath,
      saveRawTrace: args.saveRawTrace === true,
      defaultSaveDir,
      saveTarget,
      admitDeps: saveAdmitDeps,
      isolatedRoot: saveIsolatedRoot,
      signal,
    });
    if (!report) {
      return textResult(
        L("性能 Trace 已因页面关闭或会话切换而中止", "Performance trace aborted due to page closure or session switch"),
        true,
      );
    }
    const outText = JSON.stringify({ ok: true, ...report }, null, 2);
    return textResult(await spillPerfTextAsync("performance_stop_trace", outText, spillResult));
  } finally {
    if (ref.perfTrace === active) ref.perfTrace = undefined;
  }
}

export function runPerformanceAnalyzeInsight(
  ref: PageRuntimeSession | undefined,
  args: Record<string, unknown>,
  spillResult?: (tool: string, text: string) => string,
): PageToolResult {
  const report = ref?.lastPerfReport;
  if (!report) {
    return textResult(
      L(
        "当前会话尚无已完成的性能 Trace 报告，请先调用 performance_start_trace / performance_stop_trace",
        "No completed performance trace report in this session yet; call performance_start_trace / performance_stop_trace first",
      ),
      true,
    );
  }
  const section = typeof args.section === "string" ? args.section : "all";
  const limit = typeof args.limit === "number" ? args.limit : 15;
  let outText: string;
  switch (section) {
    case "cwv":
      outText = JSON.stringify({ traceId: report.traceId, url: report.url, cwv: report.cwv, ...(report.lcpBreakdown ? { lcpBreakdown: report.lcpBreakdown } : {}) }, null, 2);
      break;
    case "lcp-breakdown":
      outText = JSON.stringify({ traceId: report.traceId, url: report.url, lcpMs: report.cwv.lcpMs, lcpBreakdown: report.lcpBreakdown ?? null }, null, 2);
      break;
    case "long-tasks":
      outText = JSON.stringify({ traceId: report.traceId, tbtMs: report.cwv.tbtMs, longTasks: report.longTasks.slice(0, limit) }, null, 2);
      break;
    case "layout-shifts":
      outText = JSON.stringify({ traceId: report.traceId, cls: report.cwv.cls, layoutShifts: report.layoutShifts.slice(0, limit) }, null, 2);
      break;
    case "breakdown":
      outText = JSON.stringify({ traceId: report.traceId, durationMs: report.durationMs, mainThreadBreakdown: report.mainThreadBreakdown }, null, 2);
      break;
    case "network":
      outText = JSON.stringify({ traceId: report.traceId, networkSummary: report.networkSummary }, null, 2);
      break;
    case "critical-chain":
      outText = JSON.stringify({ traceId: report.traceId, criticalChain: report.criticalChain ?? null }, null, 2);
      break;
    case "insights":
      outText = JSON.stringify({ traceId: report.traceId, insights: report.insights.slice(0, limit) }, null, 2);
      break;
    case "custom-track":
      outText = JSON.stringify(
        {
          traceId: report.traceId,
          ...sliceCustomTrackReport(report.customTrack, {
            trackName: typeof args.trackName === "string" ? args.trackName : undefined,
            trackGroup: typeof args.trackGroup === "string" ? args.trackGroup : undefined,
            offset: typeof args.offset === "number" ? args.offset : undefined,
            limit,
          }),
        },
        null,
        2,
      );
      break;
    default:
      outText = JSON.stringify(
        {
          ...report,
          longTasks: report.longTasks.slice(0, limit),
          layoutShifts: report.layoutShifts.slice(0, limit),
        },
        null,
        2,
      );
      break;
  }
  return textResult(spillPerfText("performance_analyze_insight", outText, spillResult));
}

export async function disposePerfTrace(ref: PageRuntimeSession): Promise<void> {
  const active = ref.perfTrace;
  if (!active) return;
  ref.perfTrace = undefined;
  active.disposed = true;
  active.abortWait?.();
  active.abortStop?.();
  active.offCollected();
  if (!active.endSent) {
    active.endSent = true;
    if (active.builtinCancel) {
      await active.builtinCancel().catch(() => undefined);
    } else {
      await withTimeout(active.cdp.send("Tracing.end"), PERF_IO_CLOSE_TIMEOUT_MS, L("Tracing.end 超时", "Tracing.end timed out")).catch(
        () => undefined,
      );
    }
  }
  if (active.initScriptId) {
    const scriptId = active.initScriptId;
    active.initScriptId = undefined;
    await withTimeout(
      active.cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }),
      PERF_IO_CLOSE_TIMEOUT_MS,
      L("removeScriptToEvaluateOnNewDocument 超时", "removeScriptToEvaluateOnNewDocument timed out"),
    ).catch(() => undefined);
  }
}
