/**
 * builtinTracing —— Builtin 模式 Electron `contentTracing` 性能 Trace 兜底（契约 448 叶子）。
 *
 * Electron WebContentsDebugger 页面级会话通常不开放 CDP `Tracing.start`，调用会报
 * 'Tracing' wasn't found / not supported；本模块围绕注入的 Electron `contentTracing` 驱动
 * 与 `NativeTraceTempAllocator`（由 BuiltinBrowserHost 注入 `ArtifactBroker.allocateNativeTempFile`）
 * 实现等价采样：彻底消除 `os.tmpdir()`，保持 `builtinTracing.test.ts` 零 Electron 可测；
 * 若宿主返回的 `recordedPath` 归属校验失败，拒绝读取且 `finally` 仅清理本次分配的 `targetFile`（绝不误删外部文件）。
 */

import { L } from "../i18n";
import type { TraceEventRaw } from "./performanceTool";

export interface ContentTracingDriver {
  startRecording(options: Record<string, unknown>): Promise<void>;
  stopRecording(resultFilePath?: string): Promise<string>;
}

export interface AllocatedTraceTempFile {
  readonly filePath: string;
  readonly tmpDirReal: string;
}

export interface NativeTraceTempAllocator {
  allocate(sessionId: string): Promise<AllocatedTraceTempFile>;
  readVerified(allocated: AllocatedTraceTempFile, reportedPath?: string): Promise<string>;
  cleanup(allocated: AllocatedTraceTempFile): Promise<void>;
}

export interface BuiltinTraceOutput {
  events: TraceEventRaw[];
  truncated: boolean;
  rawTraceJson?: string;
}

const DEFAULT_MAX_EVENTS = 150_000;

export function parseContentTracePayload(
  rawText: string,
  maxEvents = DEFAULT_MAX_EVENTS,
): { events: TraceEventRaw[]; truncated: boolean } {
  const parsed = JSON.parse(rawText) as { traceEvents?: TraceEventRaw[] } | TraceEventRaw[];
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.traceEvents)
      ? parsed.traceEvents
      : [];
  if (list.length <= maxEvents) {
    return { events: list, truncated: false };
  }
  return { events: list.slice(0, maxEvents), truncated: true };
}

export class BuiltinTracingCoordinator {
  private activeSessionId: string | undefined;
  private activeTemp: AllocatedTraceTempFile | undefined;

  constructor(
    private readonly driver: ContentTracingDriver,
    private readonly allocator: NativeTraceTempAllocator,
  ) {}

  isRecording(): boolean {
    return this.activeSessionId !== undefined;
  }

  activeOwnerSession(): string | undefined {
    return this.activeSessionId;
  }

  async start(sessionId: string, categories: readonly string[]): Promise<void> {
    if (this.activeSessionId !== undefined) {
      throw new Error(
        this.activeSessionId === sessionId
          ? L(
              "TRACE_ALREADY_ACTIVE: 当前会话已在进行性能 Trace",
              "TRACE_ALREADY_ACTIVE: Current session already has an active performance trace",
            )
          : L(
              "TRACE_BUSY: 宿主 contentTracing 正在被另一会话占用，请稍后再试",
              "TRACE_BUSY: Host contentTracing is currently in use by another session; retry shortly",
            ),
      );
    }
    this.activeSessionId = sessionId;
    let allocated: AllocatedTraceTempFile | undefined;
    try {
      allocated = await this.allocator.allocate(sessionId);
      this.activeTemp = allocated;
      await this.driver.startRecording({
        included_categories: [...categories],
      });
    } catch (err) {
      this.activeSessionId = undefined;
      this.activeTemp = undefined;
      if (allocated) {
        await this.allocator.cleanup(allocated).catch(() => undefined);
      }
      throw err;
    }
  }

  async stop(
    sessionId: string,
    opts?: { maxEvents?: number; keepRawJson?: boolean },
  ): Promise<BuiltinTraceOutput> {
    if (this.activeSessionId !== sessionId) {
      throw new Error(
        L(
          "TRACE_NOT_OWNER: 当前会话未持有宿主性能 Trace",
          "TRACE_NOT_OWNER: Current session does not own an active host performance trace",
        ),
      );
    }
    const allocated = this.activeTemp;
    try {
      if (!allocated) {
        return { events: [], truncated: false };
      }
      const recordedPath = await this.driver.stopRecording(allocated.filePath);
      const reported =
        typeof recordedPath === "string" && recordedPath.trim()
          ? recordedPath.trim()
          : undefined;
      const rawText = await this.allocator.readVerified(allocated, reported);
      const { events, truncated } = parseContentTracePayload(
        rawText,
        opts?.maxEvents ?? DEFAULT_MAX_EVENTS,
      );
      return {
        events,
        truncated,
        ...(opts?.keepRawJson ? { rawTraceJson: rawText } : {}),
      };
    } finally {
      this.activeSessionId = undefined;
      this.activeTemp = undefined;
      // 严禁清理外部未知 outputFile：只清理本次分配的 targetFile。
      if (allocated) {
        await this.allocator.cleanup(allocated).catch(() => undefined);
      }
    }
  }

  async cancelIfOwned(sessionId: string): Promise<void> {
    if (this.activeSessionId !== sessionId) return;
    await this.stop(sessionId).catch(async () => {
      this.activeSessionId = undefined;
      const allocated = this.activeTemp;
      this.activeTemp = undefined;
      if (allocated) {
        await this.allocator.cleanup(allocated).catch(() => undefined);
      }
    });
  }
}
