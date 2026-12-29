/**
 * ACP 子进程壳 —— 只做「spawn + stdio 字节流 + stderr 环 + 整树清理」。
 *
 * 协议栈（SDK `ClientSideConnection` / 手写 NDJSON）在 `acpChannel.ts`：
 * 这里不解析任何 JSON，只把 stdin/stdout 暴露为 WHATWG 流，让两家 ACP 引擎
 * 复用同一套 OS 生命周期口径（契约 173 的 stderr 尾巴、契约 200 的 `killTree`
 * 共享件、契约 408 的数组参数直传）。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

import { log } from '../../log/logger';
import {
  managedChildPathHint,
  registerDarwinManagedChild,
  unregisterDarwinManagedChild,
} from '../../platform/processOwnership';
import { isolateLinuxChildProcess } from '../../platform/linuxChildIsolation';
import { awaitEngineTreeExit, killEngineTree } from '../killTree';

export interface AcpProcessExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: readonly string[];
  error?: Error;
}

/** 帧级观测（录制器专用接缝）：原样透传 NDJSON 分片，只读、不改收发行为。 */
export interface AcpFrameTap {
  onWrite?: (chunk: Uint8Array) => void;
  onRead?: (chunk: Uint8Array) => void;
}

export interface AcpProcessSpawnOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  shell?: boolean;
  /** POSIX 上以独立进程组启动（默认非 win32）；与 `treeKillGroup` 配套。 */
  detached?: boolean;
  /** 整树杀是否按进程组（默认等于 `detached`，保持两家现状）。 */
  treeKillGroup?: boolean;
  tap?: AcpFrameTap;
  /** stderr 环形缓冲行数（默认 60，两家一致）。 */
  stderrTailLines?: number;
  /** stderr 环形缓冲总字节上限（默认 16 KiB）。 */
  stderrTailMaxBytes?: number;
  /** 可选行级脱敏钩子（用于自定义 ACP 防止密钥进 stderrTail）。 */
  redactStderrLine?: (line: string) => string;
  /** 跳过内部 WHATWG ReadableStream 消费（交由调用方直接监听 `child.stdout` 施加真背压）。 */
  rawStdioOnly?: boolean;
  /** 可选：主进程 `exit` 后若 `close` 迟迟未到（如遗留子孙进程继承 stdio 句柄），超过此宽限毫秒后先冲刷 stderr 再强毁管道并结算 drain（默认关闭）。 */
  destroyPipesAfterExitGraceMs?: number;
  onExit?: (info: AcpProcessExitInfo) => void;
  /** 进程级告警的日志 scope（如 `engine.antigravity`）。 */
  logScope?: string;
}

export interface AcpProcess {
  readonly pid: number | undefined;
  readonly child?: ChildProcessWithoutNullStreams;
  readonly stderrTail: readonly string[];
  /** 进程是否已退出或已释放（供温备池摘除与健康校验用）。 */
  readonly exited?: boolean;
  /** 写给引擎的 NDJSON 字节流（已挂 `tap.onWrite`）。 */
  readonly writable: WritableStream<Uint8Array>;
  /** 引擎回写的 NDJSON 字节流（已挂 `tap.onRead`）。 */
  readonly readable: ReadableStream<Uint8Array>;
  /** 运行期重绑退出回调（1:1 温备池移交/回收用）。 */
  setOnExit?(onExit: ((info: AcpProcessExitInfo) => void) | undefined): void;
  /** 运行期重绑帧级观测 tap（1:1 温备池移交/回收时隔离跨会话帧）。 */
  setTap?(tap: AcpFrameTap | undefined): void;
  /** 清空 stderr 环形尾（按代际/复用清零，守契约 173）。 */
  clearStderrTail?(): void;
  /**
   * 等待子进程退出且 stdio（尤其 stderr）排空完成（`close` / `error`），在有界超时内返回完整退出信息。
   * 若超时前进程仍未退出则返回 `undefined`；若已 `exit` 但 `close` 未到则返回已观测的退出码与当前 stderr 尾。
   */
  waitForExitAndDrain?(timeoutMs?: number): Promise<AcpProcessExitInfo | undefined>;
  dispose(): Promise<void>;
}

const DEFAULT_STDERR_TAIL_LINES = 60;
const DEFAULT_STDERR_TAIL_MAX_BYTES = 16 * 1024;
const MAX_STDERR_CARRY_CHARS = 4 * 1024;

export function spawnAcpProcess(options: AcpProcessSpawnOptions): AcpProcess {
  const detached = options.detached ?? process.platform !== 'win32';
  const child: ChildProcessWithoutNullStreams = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    shell: options.shell === true,
    detached,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (child.pid) {
    registerDarwinManagedChild({
      pid: child.pid,
      pathHint: managedChildPathHint(options.command, options.args, 'acp'),
      kind: 'acp',
    });
  }
  if (child.pid) {
    const tag = options.logScope?.replace(/^engine\./, '') || 'acp';
    void isolateLinuxChildProcess({ pid: child.pid, kind: 'engine-session', tag });
  }
  const stderrTail: string[] = [];
  let stderrBytes = 0;
  let stderrCarry = '';
  const maxStderrLines = options.stderrTailLines ?? DEFAULT_STDERR_TAIL_LINES;
  const maxStderrBytes = options.stderrTailMaxBytes ?? DEFAULT_STDERR_TAIL_MAX_BYTES;
  let disposePromise: Promise<void> | undefined;
  let exited = false;
  let closed = false;
  let lastExitCode: number | null = null;
  let lastExitSignal: NodeJS.Signals | null = null;
  let spawnError: Error | undefined;
  let settledExitInfo: AcpProcessExitInfo | undefined;
  const drainWaiters = new Set<(info: AcpProcessExitInfo) => void>();
  let pipeDestroyTimer: ReturnType<typeof setTimeout> | undefined;
  let currentOnExit = options.onExit;
  let currentTap = options.tap;

  const clearPipeDestroyTimer = (): void => {
    if (pipeDestroyTimer) {
      clearTimeout(pipeDestroyTimer);
      pipeDestroyTimer = undefined;
    }
  };

  const destroyPipesAndSettle = (): void => {
    if (closed) return;
    flushStderrCarry();
    try { child.stdin.destroy(); } catch { /* ignore */ }
    try { child.stdout.destroy(); } catch { /* ignore */ }
    try { child.stderr.destroy(); } catch { /* ignore */ }
    settleDrain({
      code: lastExitCode,
      signal: lastExitSignal,
      stderrTail: [...stderrTail],
      ...(spawnError ? { error: spawnError } : {}),
    });
  };

  // 防止进程早退或断管时 stdin/stdout/stderr 发射未捕获 EPIPE/ERR_STREAM_DESTROYED。
  const swallowStreamError = (streamName: string) => (err: Error): void => {
    log.debug(options.logScope ?? 'engine.acp', `ACP ${streamName} stream error`, {
      pid: child.pid,
      code: (err as NodeJS.ErrnoException).code,
    });
  };
  child.stdin.on('error', swallowStreamError('stdin'));
  child.stdout.on('error', swallowStreamError('stdout'));
  child.stderr.on('error', swallowStreamError('stderr'));

  const pushStderrLine = (rawLine: string): void => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    const safeLine = options.redactStderrLine ? options.redactStderrLine(trimmed) : trimmed;
    const bounded = safeLine.length > 1024 ? `${safeLine.slice(0, 1024)}…` : safeLine;
    stderrTail.push(bounded);
    stderrBytes += Buffer.byteLength(bounded, 'utf8');
    while (stderrTail.length > maxStderrLines || (stderrBytes > maxStderrBytes && stderrTail.length > 1)) {
      const removed = stderrTail.shift();
      if (removed !== undefined) stderrBytes = Math.max(0, stderrBytes - Buffer.byteLength(removed, 'utf8'));
    }
  };

  const flushStderrCarry = (): void => {
    if (!stderrCarry) return;
    const leftover = stderrCarry;
    stderrCarry = '';
    pushStderrLine(leftover);
  };

  const output = new WritableStream<Uint8Array>({
    write(chunk) {
      currentTap?.onWrite?.(chunk);
      return new Promise<void>((resolve, reject) => {
        child.stdin.write(chunk, (error) => (error ? reject(error) : resolve()));
      });
    },
  });
  const input = options.rawStdioOnly
    ? new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      })
    : new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            for await (const chunk of child.stdout) {
              currentTap?.onRead?.(new Uint8Array(chunk));
              controller.enqueue(new Uint8Array(chunk));
            }
            controller.close();
          } catch (error) {
            controller.error(error);
          }
        },
      });

  const settleDrain = (info: AcpProcessExitInfo): void => {
    clearPipeDestroyTimer();
    if (closed) return;
    closed = true;
    flushStderrCarry();
    settledExitInfo = { ...info, stderrTail: [...stderrTail] };
    for (const resolve of [...drainWaiters]) resolve(settledExitInfo);
    drainWaiters.clear();
  };

  const notifyExit = (info: AcpProcessExitInfo): void => {
    lastExitCode = info.code ?? lastExitCode;
    lastExitSignal = info.signal ?? lastExitSignal;
    if (info.error && !spawnError) spawnError = info.error;
    if (exited) return;
    exited = true;
    flushStderrCarry();
    if (child.pid) unregisterDarwinManagedChild(child.pid);
    currentOnExit?.({ ...info, stderrTail: [...stderrTail] });
  };

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    const combined = stderrCarry + chunk;
    const parts = combined.split(/\r?\n/);
    stderrCarry = parts.pop() ?? '';
    if (stderrCarry.length > MAX_STDERR_CARRY_CHARS) {
      pushStderrLine(stderrCarry.slice(0, MAX_STDERR_CARRY_CHARS));
      stderrCarry = '';
    }
    for (const line of parts) pushStderrLine(line);
  });
  child.stderr.on('end', () => {
    flushStderrCarry();
  });
  child.on('error', (error) => {
    log.warn(options.logScope ?? 'engine.acp', 'ACP process error', { pid: child.pid }, error);
    const info: AcpProcessExitInfo = { code: null, signal: null, stderrTail: [...stderrTail], error };
    notifyExit(info);
    settleDrain(info);
  });
  child.on('exit', (code, signal) => {
    notifyExit({ code, signal, stderrTail: [...stderrTail] });
    const destroyGraceMs = options.destroyPipesAfterExitGraceMs;
    if (!closed && !disposePromise && destroyGraceMs !== undefined && destroyGraceMs > 0 && !pipeDestroyTimer) {
      pipeDestroyTimer = setTimeout(() => {
        pipeDestroyTimer = undefined;
        destroyPipesAndSettle();
      }, destroyGraceMs);
      pipeDestroyTimer.unref?.();
    }
  });
  child.on('close', (code, signal) => {
    clearPipeDestroyTimer();
    const effectiveCode = code ?? lastExitCode;
    const effectiveSignal = signal ?? lastExitSignal;
    if (!exited) {
      notifyExit({ code: effectiveCode, signal: effectiveSignal, stderrTail: [...stderrTail], ...(spawnError ? { error: spawnError } : {}) });
    }
    settleDrain({
      code: effectiveCode,
      signal: effectiveSignal,
      stderrTail: [...stderrTail],
      ...(spawnError ? { error: spawnError } : {}),
    });
  });

  return {
    pid: child.pid,
    child,
    stderrTail,
    get exited() {
      return exited || disposePromise !== undefined;
    },
    writable: output,
    readable: input,
    setOnExit(onExit) {
      currentOnExit = onExit;
    },
    setTap(tap) {
      currentTap = tap;
    },
    clearStderrTail() {
      stderrTail.length = 0;
      stderrBytes = 0;
      stderrCarry = '';
    },
    waitForExitAndDrain(timeoutMs = 1_500) {
      if (settledExitInfo) return Promise.resolve(settledExitInfo);
      return new Promise<AcpProcessExitInfo | undefined>((resolve) => {
        const onSettled = (info: AcpProcessExitInfo): void => {
          clearTimeout(timer);
          drainWaiters.delete(onSettled);
          resolve(info);
        };
        const timer = setTimeout(() => {
          drainWaiters.delete(onSettled);
          if (settledExitInfo) {
            resolve(settledExitInfo);
            return;
          }
          if (exited) {
            flushStderrCarry();
            resolve({
              code: lastExitCode,
              signal: lastExitSignal,
              stderrTail: [...stderrTail],
              ...(spawnError ? { error: spawnError } : {}),
            });
            return;
          }
          resolve(undefined);
        }, Math.max(0, timeoutMs));
        timer.unref?.();
        drainWaiters.add(onSettled);
      });
    },
    dispose() {
      clearPipeDestroyTimer();
      if (disposePromise) return disposePromise;
      disposePromise = (async () => {
        try {
          child.stdin.end();
        } catch {
          // The process may already have closed its stdin.
        }
        killEngineTree(child, { group: options.treeKillGroup ?? detached });
        await awaitEngineTreeExit(child);
        if (
          !closed &&
          options.destroyPipesAfterExitGraceMs !== undefined &&
          options.destroyPipesAfterExitGraceMs > 0
        ) {
          destroyPipesAndSettle();
        }
      })();
      return disposePromise;
    },
  };
}
