/**
 * screencastTool —— `screencast_start` / `screencast_stop` 交互录像导出（Deliverable 8）。
 *
 * 复用 `BrowserScreencast` 的 CDP 推流与离屏轮询兜底链路，独立维护在 `ref.recording`，
 * 与手机端远程观测流 `this.screencasts` 互不抢占。
 *
 * 导出格式：
 *  - `html`（默认）：零外部依赖的自包含交互式视频回放器（含时间轴拖动/倍速/逐帧步进）
 *  - `mjpeg`：标准 multipart Motion-JPEG 流
 *  - `frames`：目录形式（`frame-0001.jpg ...` + `manifest.json`）
 *  - `mp4` / `webm`：探测系统 `ffmpeg` 编码；若本机未安装 `ffmpeg`，自动降级生成同源 `.html`
 *    回放器并明确标注 `fallbackReason`。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, delimiter, dirname, extname, join } from "node:path";

import type { Page } from "playwright-core";

import type { SaveTargetLike } from "../infra/approvalGate";
import {
  ArtifactDriftError,
  ArtifactSecurityError,
  allocateIsolatedOutputPath,
  allocateSameDirTempFile,
  cleanupSameDirTempFile,
  ensureOutputDirectory,
  publishSameDirTempFile,
  uniqueNonCollidingPath,
  writeAtomic,
  type SavePathDeps,
  type WriteAtomicOptions,
} from "./artifactBroker";
import { BrowserScreencast, jpegSize, redactUrlForMeta, type ScreencastProfile } from "./browserScreencast";
import type { CapturedImageResult, ScreenshotCaptureOptions } from "./screenshot";
import { textResult, type PageToolResult } from "./toolResult";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import { L } from "../i18n";
import { killProcessTree } from "../platform/processTree";
import {
  inferRecordingFormat,
  isRecordingFormat,
  summarizeScreencastArgs,
  validateScreencastStartArgs,
  validateScreencastStopArgs,
  type RecordingFormat,
} from "./toolArgSpecs/mediaPerfArgs";
export { SCREENCAST_START_TOOL_DEF, SCREENCAST_STOP_TOOL_DEF } from "./toolDefs";
export {
  inferRecordingFormat,
  summarizeScreencastArgs,
  validateScreencastStartArgs,
  validateScreencastStopArgs,
  type RecordingFormat,
};

const MAX_RECORDING_FRAMES = 600;
const MAX_RECORDING_BYTES = 64 * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 25_000;

export interface AgentRecordingFrame {
  data: Buffer;
  ts: number;
  width: number;
  height: number;
  url?: string;
  source?: "cast" | "poll" | "fallback";
}

export interface ScreencastVisualCodec {
  decodeImage: (buffer: Buffer) => { width: number; height: number; bitmap?: Uint8Array; data?: Uint8Array };
  encodePng: (image: { width: number; height: number; bitmap: Buffer }) => Buffer;
}

export interface AgentRecordingSession {
  cast: BrowserScreencast;
  page: Page;
  startedAt: number;
  profile: ScreencastProfile;
  frames: AgentRecordingFrame[];
  totalBytes: number;
  droppedFrames: number;
  defaultFilePath?: string;
  defaultSaveApproval?: SaveTargetLike;
  defaultSaveAdmitDeps?: SavePathDeps;
  defaultSaveIsolatedRoot?: string;
  defaultFormat: RecordingFormat;
  explicitStartFormat?: boolean;
  captureImage?: ScreencastToolHost["captureImage"];
  visualCodec?: ScreencastVisualCodec;
  activeChild?: ChildProcess;
  disposed?: boolean;
  stopping?: boolean;
  abortEncode?: () => void;
  stop: () => Promise<void>;
}

export type SavePathAdmitter = (
  candidatePath: string,
  allowDirectory?: boolean,
  requireDirectory?: boolean,
) => { ok: true; realPath: string } | { ok: false; reason: string };

export interface ScreencastToolHost {
  rectByUid: (
    ref: PageRuntimeSession,
    page: Page,
    uid: number,
  ) => Promise<{ x: number; y: number; width: number; height: number } | undefined>;
  pointerCoords: (ref: PageRuntimeSession, args: Record<string, unknown>) => { x: number; y: number };
  captureImage?: (
    ref: PageRuntimeSession,
    page: Page,
    opts?: ScreenshotCaptureOptions,
  ) => Promise<CapturedImageResult>;
  visualCodec?: ScreencastVisualCodec;
}

function isPngBuffer(buf: Buffer): boolean {
  return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
}

function pngOrJpegSize(buf: Buffer): { width: number; height: number } | undefined {
  if (isPngBuffer(buf) && buf.length >= 24) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  return jpegSize(buf);
}

function decimateFrames(frames: AgentRecordingFrame[]): { kept: AgentRecordingFrame[]; bytes: number; dropped: number } {
  // 隔帧抽样保留首帧与最新帧，避免超长录制丢光开头上下文
  const kept: AgentRecordingFrame[] = [];
  let bytes = 0;
  let dropped = 0;
  for (let i = 0; i < frames.length; i++) {
    if (i === 0 || i === frames.length - 1 || i % 2 === 0) {
      const f = frames[i]!;
      kept.push(f);
      bytes += f.data.byteLength;
    } else {
      dropped++;
    }
  }
  return { kept, bytes, dropped };
}

function appendFrameBounded(rec: AgentRecordingSession, frame: AgentRecordingFrame): void {
  rec.frames.push(frame);
  rec.totalBytes += frame.data.byteLength;
  while (rec.frames.length > MAX_RECORDING_FRAMES || rec.totalBytes > MAX_RECORDING_BYTES) {
    if (rec.frames.length <= 2) {
      while (rec.frames.length > 1 && rec.totalBytes > MAX_RECORDING_BYTES) {
        const removed = rec.frames.shift();
        if (removed) {
          rec.totalBytes -= removed.data.byteLength;
          rec.droppedFrames++;
        }
      }
      break;
    }
    const { kept, bytes, dropped } = decimateFrames(rec.frames);
    rec.frames = kept;
    rec.totalBytes = bytes;
    rec.droppedFrames += dropped;
  }
}

export function renderHtmlReplay(frames: readonly AgentRecordingFrame[], startedAt: number): string {
  const metaFrames = frames.map((f) => ({
    t: Math.max(0, f.ts - startedAt),
    w: f.width,
    h: f.height,
    u: f.url ?? "",
    d: f.data.toString("base64"),
  }));
  const payload = JSON.stringify(metaFrames)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>CyberSlots Screencast Replay (${frames.length} frames)</title>
<style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #111318; color: #e5e7eb; display: flex; flex-direction: column; align-items: center; min-height: 100vh; padding: 16px; box-sizing: border-box; }
  .bar { display: flex; gap: 10px; align-items: center; margin-bottom: 12px; width: min(1280px, 100%); flex-wrap: wrap; }
  button { background: #2563eb; color: #fff; border: 0; border-radius: 6px; padding: 6px 12px; cursor: pointer; font-weight: 600; }
  input[type=range] { flex: 1; min-width: 180px; }
  .stage { width: min(1280px, 100%); background: #000; border-radius: 8px; overflow: hidden; box-shadow: 0 12px 32px rgba(0,0,0,.5); display: flex; justify-content: center; }
  img { max-width: 100%; height: auto; display: block; }
  .meta { font-size: 12px; color: #9ca3af; font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
<div class="bar">
  <button id="toggle">Pause</button>
  <button id="prev">-1</button>
  <button id="next">+1</button>
  <input id="scrub" type="range" min="0" max="${Math.max(0, frames.length - 1)}" value="0" />
  <span class="meta" id="info"></span>
</div>
<div class="stage"><img id="view" alt="screencast frame" /></div>
<script>
const FRAMES = ${payload};
let idx = 0, playing = true, timer = null;
const view = document.getElementById('view');
const scrub = document.getElementById('scrub');
const info = document.getElementById('info');
const toggle = document.getElementById('toggle');
function show(i) {
  if (!FRAMES.length) return;
  idx = ((i % FRAMES.length) + FRAMES.length) % FRAMES.length;
  const f = FRAMES[idx];
  view.src = 'data:image/jpeg;base64,' + f.d;
  scrub.value = String(idx);
  info.textContent = (idx + 1) + '/' + FRAMES.length + ' · ' + (f.t / 1000).toFixed(2) + 's · ' + f.w + 'x' + f.h + (f.u ? ' · ' + f.u : '');
}
function tick() {
  if (!playing || FRAMES.length <= 1) return;
  const cur = FRAMES[idx], nxt = FRAMES[(idx + 1) % FRAMES.length];
  const delay = idx + 1 < FRAMES.length ? Math.max(40, Math.min(1000, nxt.t - cur.t)) : 800;
  timer = setTimeout(() => { show(idx + 1); tick(); }, delay);
}
toggle.onclick = () => { playing = !playing; toggle.textContent = playing ? 'Pause' : 'Play'; if (timer) clearTimeout(timer); if (playing) tick(); };
document.getElementById('prev').onclick = () => { playing = false; toggle.textContent = 'Play'; if (timer) clearTimeout(timer); show(idx - 1); };
document.getElementById('next').onclick = () => { playing = false; toggle.textContent = 'Play'; if (timer) clearTimeout(timer); show(idx + 1); };
scrub.oninput = () => { playing = false; toggle.textContent = 'Play'; if (timer) clearTimeout(timer); show(Number(scrub.value)); };
show(0);
if (playing) tick();
</script>
</body>
</html>`;
}

export function buildMjpegBuffer(frames: readonly AgentRecordingFrame[]): Buffer {
  const parts: Buffer[] = [];
  for (const f of frames) {
    const header = Buffer.from(
      `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${f.data.byteLength}\r\n\r\n`,
      "ascii",
    );
    parts.push(header, f.data, Buffer.from("\r\n", "ascii"));
  }
  return Buffer.concat(parts);
}

async function writeFfmpegFrames(
  stdin: NodeJS.WritableStream | null,
  frames: readonly AgentRecordingFrame[],
  isSettled: () => boolean,
): Promise<void> {
  if (!stdin) return;
  for (const f of frames) {
    if (isSettled()) return;
    if (!stdin.write(f.data)) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          stdin.off("drain", done);
          stdin.off("error", done);
          stdin.off("close", done);
          resolve();
        };
        stdin.once("drain", done);
        stdin.once("error", done);
        stdin.once("close", done);
      });
    }
  }
  if (!isSettled()) stdin.end();
}

function resolveFfmpegSpawn(): { command: string; shell: boolean } {
  if (process.platform === "win32") {
    const pathVar = process.env.PATH ?? process.env.Path ?? "";
    for (const dir of pathVar.split(delimiter).filter(Boolean)) {
      for (const ext of [".exe", ".com"]) {
        const exe = join(dir, `ffmpeg${ext}`);
        if (existsSync(exe)) return { command: exe, shell: false };
      }
      for (const ext of [".cmd", ".bat"]) {
        const cmd = join(dir, `ffmpeg${ext}`);
        if (existsSync(cmd)) return { command: `"${cmd}"`, shell: true };
      }
    }
  }
  return { command: "ffmpeg", shell: false };
}

async function encodeWithFfmpeg(
  session: AgentRecordingSession,
  frames: readonly AgentRecordingFrame[],
  format: "mp4" | "webm",
  targetPath: string,
  fps: number,
  writeOpts?: WriteAtomicOptions,
): Promise<void> {
  const tempHandle = await allocateSameDirTempFile(targetPath, ".cs-rec", format, writeOpts);
  const tmpOut = tempHandle.tmpPath;
  const cleanupTmp = (): void => {
    void cleanupSameDirTempFile(tempHandle);
  };
  await new Promise<void>((resolve, reject) => {
    const codecArgs =
      format === "mp4"
        ? ["-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart"]
        : ["-c:v", "libvpx-vp9", "-b:v", "1M"];
    const args = [
      "-y",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "-framerate",
      String(fps),
      "-i",
      "-",
      ...codecArgs,
      tmpOut,
    ];
    const spawnSpec = resolveFfmpegSpawn();
    const spawnArgs = spawnSpec.shell
      ? args.map((a) => (/[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
      : args;
    let settled = false;
    const child = spawn(spawnSpec.command, spawnArgs, {
      shell: spawnSpec.shell,
      windowsHide: true,
      stdio: ["pipe", "ignore", "pipe"],
    });
    session.activeChild = child;
    child.stdin?.on("error", () => undefined);
    let stderr = "";
    let published = false;
    const finishAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.activeChild = undefined;
      session.abortEncode = undefined;
      try {
        killProcessTree(child);
      } catch {
        /* ignore */
      }
      cleanupTmp();
      reject(new Error(L("录制已中止", "Recording aborted")));
    };
    session.abortEncode = finishAbort;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      session.activeChild = undefined;
      session.abortEncode = undefined;
      killProcessTree(child);
      cleanupTmp();
      reject(new Error("ffmpeg encoding timed out"));
    }, FFMPEG_TIMEOUT_MS);

    if (session.disposed) {
      finishAbort();
      return;
    }

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 1024) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.activeChild = undefined;
      session.abortEncode = undefined;
      cleanupTmp();
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) {
        // Windows 下强杀子进程后首次 cleanup 可能撞句柄 EBUSY，待子进程真正退出后再补清理一次。
        if (!published) cleanupTmp();
        return;
      }
      settled = true;
      clearTimeout(timer);
      session.activeChild = undefined;
      session.abortEncode = undefined;
      if (session.disposed) {
        cleanupTmp();
        reject(new Error(L("录制已中止", "Recording aborted")));
        return;
      }
      if (code === 0) {
        publishSameDirTempFile(tempHandle).then(
          () => {
            published = true;
            resolve();
          },
          (pubErr) => {
            if (pubErr instanceof ArtifactDriftError || pubErr instanceof ArtifactSecurityError) {
              reject(pubErr);
            } else {
              reject(
                new ArtifactSecurityError(
                  L(
                    `录制视频发布失败：${pubErr instanceof Error ? pubErr.message : String(pubErr)}`,
                    `Failed to publish encoded screencast: ${pubErr instanceof Error ? pubErr.message : String(pubErr)}`,
                  ),
                ),
              );
            }
          },
        );
      } else {
        cleanupTmp();
        reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`));
      }
    });
    void writeFfmpegFrames(child.stdin, frames, () => settled);
  });
}

async function defaultOutputPath(sessionId: string, format: RecordingFormat, defaultSaveDir?: string): Promise<string> {
  const ext = format === "frames" ? "frames" : format;
  return (await allocateIsolatedOutputPath(sessionId, "screencast", ext, defaultSaveDir)).filePath;
}

export async function runScreencastStart(
  host: ScreencastToolHost,
  sessionId: string,
  ref: PageRuntimeSession,
  page: Page,
  args: Record<string, unknown>,
  approvedSavePath?: string,
  saveTarget?: SaveTargetLike,
  saveAdmitDeps?: SavePathDeps,
  saveIsolatedRoot?: string,
): Promise<PageToolResult> {
  if (ref.recording) {
    return textResult(
      L(
        "当前会话已有录制进行中，请先调用 screencast_stop 导出或结束当前录制",
        "A recording is already in progress in this session; call screencast_stop first",
      ),
      true,
    );
  }
  const profile: ScreencastProfile = {
    maxWidth: typeof args.maxWidth === "number" ? args.maxWidth : 1280,
    maxHeight: typeof args.maxHeight === "number" ? args.maxHeight : 800,
    quality: typeof args.quality === "number" ? args.quality : 70,
    intervalMs: typeof args.intervalMs === "number" ? args.intervalMs : 200,
  };
  const explicitStartFormat = isRecordingFormat(args.format);
  const format = inferRecordingFormat(approvedSavePath, args.format);
  const startedAt = Date.now();
  const session: AgentRecordingSession = {
    cast: undefined as unknown as BrowserScreencast,
    page,
    startedAt,
    profile,
    frames: [],
    totalBytes: 0,
    droppedFrames: 0,
    defaultFilePath: approvedSavePath,
    defaultSaveApproval: saveTarget,
    defaultSaveAdmitDeps: saveAdmitDeps,
    defaultSaveIsolatedRoot: saveIsolatedRoot,
    defaultFormat: format,
    explicitStartFormat,
    captureImage: host.captureImage,
    visualCodec: host.visualCodec,
    stop: async () => undefined,
  };

  const cast = new BrowserScreencast(
    {
      resolvePage: async () => page,
      getMeta: () => ({ title: ref.pageTitle, url: redactUrlForMeta(page.url()) }),
      origin: ref.bucket.origin,
      ...(args.showOverlay === false
        ? {}
        : {
            overlay: {
              origin: ref.bucket.origin,
              uidBox: (p, uid) => host.rectByUid(ref, p, uid).catch(() => undefined),
              point: (a) => host.pointerCoords(ref, a),
            },
          }),
    },
    profile,
    (frame) => {
      if (ref.recording !== session || session.stopping || session.disposed) return;
      appendFrameBounded(session, {
        data: frame.jpeg ?? Buffer.from(frame.data, "base64"),
        ts: Date.now(),
        width: frame.width,
        height: frame.height,
        url: frame.url,
        source: frame.captureSource ?? "cast",
      });
    },
    () => undefined,
  );
  session.cast = cast;
  session.stop = () => cast.stop();
  ref.recording = session;
  try {
    await cast.start();
  } catch (err) {
    if (ref.recording === session) ref.recording = undefined;
    await cast.stop().catch(() => undefined);
    return textResult(
      L(
        `启动录制失败：${err instanceof Error ? err.message : String(err)}`,
        `Failed to start screencast: ${err instanceof Error ? err.message : String(err)}`,
      ),
      true,
    );
  }
  if (session.disposed || ref.recording !== session) {
    if (ref.recording === session) ref.recording = undefined;
    await cast.stop().catch(() => undefined);
    return textResult(
      L(
        "录制启动期间会话已关闭或切换，动作已中止",
        "Session closed or switched while starting screencast; action aborted",
      ),
      true,
    );
  }

  return textResult(
    JSON.stringify({
      recording: true,
      startedAt,
      format,
      profile,
    }),
  );
}

function abortedScreencastResult(): PageToolResult {
  return textResult(
    L("录制导出已因会话回收或页签关闭而中止", "Screencast export aborted due to session cleanup or tab closure"),
    true,
  );
}

export async function runScreencastStop(
  sessionId: string,
  ref: PageRuntimeSession | undefined,
  args: Record<string, unknown>,
  approvedSavePath?: string,
  defaultSaveDir?: string,
  admitFinalSave?: SavePathAdmitter,
  stopSaveTarget?: SaveTargetLike,
  stopSaveAdmitDeps?: SavePathDeps,
  stopSaveIsolatedRoot?: string,
): Promise<PageToolResult> {
  const session = ref?.recording;
  if (!ref || !session) {
    return textResult(
      L("当前没有进行中的录制，请先调用 screencast_start", "No active recording; call screencast_start first"),
      true,
    );
  }
  if (session.stopping) {
    return textResult(
      L("当前录制正在停止与导出，请稍后再试", "Screencast is currently stopping and exporting; retry shortly"),
      true,
    );
  }
  session.stopping = true;
  try {
    await session.cast.stop().catch(() => undefined);
    if (session.disposed) return abortedScreencastResult();

    const chosenPath = approvedSavePath ?? session.defaultFilePath;
    let format: RecordingFormat = isRecordingFormat(args.format)
      ? args.format
      : approvedSavePath
        ? inferRecordingFormat(approvedSavePath, undefined)
        : session.explicitStartFormat
          ? session.defaultFormat
          : chosenPath
            ? inferRecordingFormat(chosenPath, undefined)
            : session.defaultFormat;
    if (
      !approvedSavePath &&
      chosenPath &&
      format === "frames" &&
      session.defaultSaveAdmitDeps?.requireDirectory !== true &&
      session.defaultFormat !== "frames"
    ) {
      return textResult(
        L(
          "screencast_start 仅审批了单个文件路径，不能在 screencast_stop 复用该路径导出 frames 目录；请显式传入 filePath 与 format='frames' 重新审批",
          "screencast_start approved a single file path and cannot be reused to export a frames directory; pass explicit filePath with format='frames' for approval",
        ),
        true,
      );
    }

    if (session.frames.length === 0 && !session.page.isClosed()) {
      try {
        const wantPng = format === "png";
        let buf: Buffer | undefined;
        if (session.captureImage) {
          try {
            const captured = await session.captureImage(ref, session.page, {
              format: wantPng ? "png" : "jpeg",
              ...(wantPng ? {} : { quality: session.profile.quality }),
            });
            buf = captured.buffer;
          } catch {
            /* 非 builtin 环境允许回落 page.screenshot 兜底 */
          }
        }
        if (!buf && ref.bucket.origin !== "builtin") {
          buf = await (
            session.page as unknown as {
              screenshot?: (opts: { type: "jpeg" | "png"; quality?: number }) => Promise<Buffer>;
            }
          ).screenshot?.(wantPng ? { type: "png" } : { type: "jpeg", quality: session.profile.quality });
        }
        if (session.disposed) return abortedScreencastResult();
        if (buf && buf.byteLength > 0) {
          const size = pngOrJpegSize(buf);
          session.frames.push({
            data: buf,
            ts: Date.now(),
            width: size?.width ?? session.profile.maxWidth,
            height: size?.height ?? session.profile.maxHeight,
            url: redactUrlForMeta(session.page.url()),
            source: "fallback",
          });
        }
      } catch {
        /* 兜底单帧失败则继续判空 */
      }
    }
    if (session.disposed) return abortedScreencastResult();
    if (session.frames.length === 0) {
      return textResult(
        L("录制结束，但未捕获到任何画面帧", "Recording finished, but no frames were captured"),
        true,
      );
    }

    const admitOrFallback = (
      candidate: string,
      allowDir: boolean,
      hasUserPath: boolean,
      requireDir = false,
    ): { ok: true; path: string } | { ok: false; reason: string } => {
      if (!hasUserPath || !admitFinalSave) return { ok: true, path: candidate };
      const v = admitFinalSave(candidate, allowDir, requireDir);
      return v.ok ? { ok: true, path: v.realPath } : { ok: false, reason: v.reason };
    };

    const effectiveSaveTarget = approvedSavePath ? stopSaveTarget : session.defaultSaveApproval;
    const effectiveAdmitDeps = approvedSavePath ? stopSaveAdmitDeps : session.defaultSaveAdmitDeps;
    const effectiveIsolatedRoot = approvedSavePath ? stopSaveIsolatedRoot : session.defaultSaveIsolatedRoot;
    // 缺省审批上下文一律 fail-closed 视为非隔离且禁止静默覆写（绝不以 undefined 推断安全）。
    let usingIsolatedOutput = !chosenPath || effectiveSaveTarget?.isolated === true;
    let outputSaveTarget: SaveTargetLike | undefined = chosenPath ? effectiveSaveTarget : undefined;
    let outputAdmitDeps: SavePathDeps | undefined = chosenPath ? effectiveAdmitDeps : undefined;
    let outputIsolatedRoot: string | undefined = chosenPath ? effectiveIsolatedRoot : defaultSaveDir;
    let forceNonOverwriteOutput = !chosenPath || !effectiveSaveTarget || !effectiveSaveTarget.exists;

    let outPath = chosenPath ?? (await defaultOutputPath(sessionId, format, defaultSaveDir));
    if (chosenPath) {
      const check = admitOrFallback(outPath, format === "frames", true, format === "frames");
      if (!check.ok) {
        return textResult(
          L(`保存录制文件被拒绝（${check.reason}）`, `Saving screencast rejected (${check.reason})`),
          true,
        );
      }
      outPath = check.path;
    }
    let fallbackReason: string | undefined;

    const durationMs = Math.max(0, (session.frames[session.frames.length - 1]?.ts ?? Date.now()) - session.startedAt);
    const fps = Math.max(1, Math.min(30, Math.round(1000 / Math.max(33, session.profile.intervalMs))));

    if (format === "mp4" || format === "webm") {
      try {
        await encodeWithFfmpeg(session, session.frames, format, outPath, fps, {
          isolated: usingIsolatedOutput,
          ...(outputSaveTarget ? { saveTarget: outputSaveTarget } : {}),
          ...(outputAdmitDeps ? { admitDeps: outputAdmitDeps } : {}),
          ...(outputIsolatedRoot ? { isolatedRoot: outputIsolatedRoot } : {}),
          ...(forceNonOverwriteOutput ? { allowOverwrite: false } : {}),
        });
      } catch (err) {
        if (session.disposed) return abortedScreencastResult();
        // 目标漂移或安全拒写严禁伪装成 ffmpeg 不可用静默降级落 .html！
        if (err instanceof ArtifactDriftError || err instanceof ArtifactSecurityError) {
          return textResult(err.message, true);
        }
        fallbackReason = L(
          `ffmpeg 编码不可用（${err instanceof Error ? err.message : String(err)}），已自动降级为独立 HTML 回放器`,
          `ffmpeg encoding unavailable (${err instanceof Error ? err.message : String(err)}); fell back to standalone HTML replay`,
        );
        format = "html";
        const htmlCandidate = /\.(mp4|webm)$/i.test(outPath) ? outPath.replace(/\.(mp4|webm)$/i, ".html") : `${outPath}.html`;
        if (chosenPath) {
          // 1) 先保留 admitFinalSave 显式拒绝语义（如 fsGuard/越界直接返回错误）
          const htmlCheck = admitOrFallback(htmlCandidate, false, true);
          if (!htmlCheck.ok) {
            return textResult(
              L(
                `ffmpeg 编码失败且降级 HTML 保存被拒绝（${htmlCheck.reason}）`,
                `ffmpeg encoding failed and fallback HTML save was denied (${htmlCheck.reason})`,
              ),
              true,
            );
          }
          // 2) 仅当有效审批目标明确为隔离目录时，才允许在原目录按非覆写规则落 .html；
          //    非隔离路径（工作区/下载/省略上下文）一律改落 <payloadDir> 隔离目录，严禁静默写工作区未审批 .html。
          if (effectiveSaveTarget?.isolated === true) {
            outPath = await uniqueNonCollidingPath(htmlCheck.path);
            usingIsolatedOutput = true;
            outputSaveTarget = undefined;
            outputAdmitDeps = effectiveAdmitDeps;
            outputIsolatedRoot = effectiveIsolatedRoot ?? defaultSaveDir;
            forceNonOverwriteOutput = true;
          } else {
            outPath = (await allocateIsolatedOutputPath(sessionId, "screencast-fallback", "html", defaultSaveDir)).filePath;
            usingIsolatedOutput = true;
            outputSaveTarget = undefined;
            outputAdmitDeps = undefined;
            outputIsolatedRoot = defaultSaveDir;
            forceNonOverwriteOutput = true;
            fallbackReason += L(
              "（因目标非隔离目录且未单独审批 .html，已安全改存至会话隔离目录）",
              " (redirected to isolated session directory because non-isolated .html output was not separately approved)",
            );
          }
        } else {
          outPath = await uniqueNonCollidingPath(htmlCandidate);
          usingIsolatedOutput = true;
          outputSaveTarget = undefined;
          outputAdmitDeps = undefined;
          outputIsolatedRoot = defaultSaveDir;
          forceNonOverwriteOutput = true;
        }
      }
    }

    if (session.disposed) return abortedScreencastResult();

    let writtenFramePaths: string[] | undefined;
    let exportedManifestPath: string | undefined;
    let pngSizeOverride: { width: number; height: number } | undefined;

    const captureModes = { cast: 0, poll: 0, fallback: 0 };
    for (const f of session.frames) {
      captureModes[f.source ?? "cast"] += 1;
    }

    const mainWriteOpts: WriteAtomicOptions = {
      isolated: usingIsolatedOutput,
      ...(outputSaveTarget ? { saveTarget: outputSaveTarget } : {}),
      ...(outputAdmitDeps ? { admitDeps: outputAdmitDeps } : {}),
      ...(outputIsolatedRoot ? { isolatedRoot: outputIsolatedRoot } : {}),
      ...(forceNonOverwriteOutput ? { allowOverwrite: false } : {}),
      tmpPrefix: ".cs-rec",
    };

    if (format === "html") {
      await writeAtomic(outPath, Buffer.from(renderHtmlReplay(session.frames, session.startedAt), "utf8"), mainWriteOpts);
    } else if (format === "mjpeg") {
      await writeAtomic(outPath, buildMjpegBuffer(session.frames), mainWriteOpts);
    } else if (format === "png") {
      const lastCandidate = session.frames[session.frames.length - 1]!;
      let pngBuf: Buffer = lastCandidate.data;
      if (!isPngBuffer(pngBuf) && !session.page.isClosed()) {
        try {
          if (session.captureImage) {
            const cap = await session.captureImage(ref, session.page, { format: "png" });
            if (cap?.buffer && cap.buffer.byteLength > 0) pngBuf = cap.buffer;
          } else if (ref.bucket.origin !== "builtin") {
            const shot = await (
              session.page as unknown as { screenshot?: (opts: { type: "png" }) => Promise<Buffer> }
            ).screenshot?.({ type: "png" });
            if (shot && shot.byteLength > 0) pngBuf = shot;
          }
        } catch {
          /* 若实时 PNG 补抓失败，尝试本地解码转码 */
        }
      }
      if (session.disposed) return abortedScreencastResult();
      if (!isPngBuffer(pngBuf) && session.visualCodec) {
        try {
          const decoded = session.visualCodec.decodeImage(pngBuf);
          const rawPixels = decoded.bitmap ?? decoded.data;
          if (decoded.width > 0 && decoded.height > 0 && rawPixels) {
            const bitmapBuf = Buffer.isBuffer(rawPixels)
              ? rawPixels
              : Buffer.from(rawPixels.buffer, rawPixels.byteOffset, rawPixels.byteLength);
            const encodedPng = session.visualCodec.encodePng({
              width: decoded.width,
              height: decoded.height,
              bitmap: bitmapBuf,
            });
            if (isPngBuffer(encodedPng)) pngBuf = encodedPng;
          }
        } catch {
          /* 转码失败时由下方严格格式守卫拒绝写入错位文件 */
        }
      }
      if (!isPngBuffer(pngBuf)) {
        return textResult(
          JSON.stringify({
            errorCode: "SCREENSHOT_FAILED",
            error: L(
              "screencast_stop format='png' 无法生成有效 PNG 帧（末帧非 PNG 且补抓/转码失败），已拒绝写入错位文件",
              "screencast_stop format='png' could not produce a valid PNG frame (live capture and transcode failed); refused to write mismatched file",
            ),
          }),
          true,
        );
      }
      pngSizeOverride = pngOrJpegSize(pngBuf);
      await writeAtomic(outPath, pngBuf, mainWriteOpts);
    } else if (format === "frames") {
      await ensureOutputDirectory(outPath, {
        isolated: usingIsolatedOutput,
        ...(outputSaveTarget ? { saveTarget: outputSaveTarget } : {}),
        ...(outputAdmitDeps ? { admitDeps: outputAdmitDeps } : {}),
        ...(outputIsolatedRoot ? { isolatedRoot: outputIsolatedRoot } : {}),
      });
      const frameFileAdmitDeps = outputAdmitDeps
        ? { ...outputAdmitDeps, allowDirectory: false, requireDirectory: false }
        : undefined;
      writtenFramePaths = [];
      const manifest: Array<{
        file: string;
        ts: number;
        width: number;
        height: number;
        url?: string;
        source?: "cast" | "poll" | "fallback";
      }> = [];
      for (let i = 0; i < session.frames.length; i++) {
        const f = session.frames[i]!;
        const name = `frame-${String(i + 1).padStart(4, "0")}.jpg`;
        let framePath = join(outPath, name);
        if (chosenPath) {
          const v = admitOrFallback(framePath, false, true);
          if (!v.ok) {
            return textResult(
              L(`保存帧文件被拒绝（${v.reason}）`, `Saving frame file rejected (${v.reason})`),
              true,
            );
          }
          framePath = v.path;
        }
        await writeAtomic(framePath, f.data, {
          isolated: usingIsolatedOutput,
          allowOverwrite: false,
          ...(frameFileAdmitDeps ? { admitDeps: frameFileAdmitDeps } : {}),
          ...(outputIsolatedRoot ? { isolatedRoot: outputIsolatedRoot } : {}),
          tmpPrefix: ".cs-frame",
        });
        writtenFramePaths.push(framePath);
        manifest.push({
          file: name,
          ts: f.ts,
          width: f.width,
          height: f.height,
          ...(f.url ? { url: f.url } : {}),
          ...(f.source ? { source: f.source } : {}),
        });
      }
      let manifestPath = join(outPath, "manifest.json");
      if (chosenPath) {
        const mv = admitOrFallback(manifestPath, false, true);
        if (!mv.ok) {
          return textResult(
            L(`保存录制清单被拒绝（${mv.reason}）`, `Saving screencast manifest rejected (${mv.reason})`),
            true,
          );
        }
        manifestPath = mv.path;
      }
      exportedManifestPath = manifestPath;
      await writeAtomic(
        manifestPath,
        Buffer.from(
          JSON.stringify(
            {
              startedAt: session.startedAt,
              durationMs,
              frameCount: session.frames.length,
              captureModes,
              frames: manifest,
            },
            null,
            2,
          ),
          "utf8",
        ),
        {
          isolated: usingIsolatedOutput,
          allowOverwrite: false,
          ...(frameFileAdmitDeps ? { admitDeps: frameFileAdmitDeps } : {}),
          ...(outputIsolatedRoot ? { isolatedRoot: outputIsolatedRoot } : {}),
          tmpPrefix: ".cs-manifest",
        },
      );
    }

    const first = session.frames[0]!;
    const last = session.frames[session.frames.length - 1]!;
    let firstFramePath: string;
    let lastFramePath: string;
    if (format === "frames") {
      firstFramePath = writtenFramePaths?.[0] ?? join(outPath, "frame-0001.jpg");
      lastFramePath =
        writtenFramePaths?.[writtenFramePaths.length - 1] ??
        join(outPath, `frame-${String(session.frames.length).padStart(4, "0")}.jpg`);
    } else if (format === "png") {
      firstFramePath = outPath;
      lastFramePath = outPath;
    } else {
      const outName = basename(outPath);
      const outExt = extname(outName);
      const stem = outExt && outExt.length < outName.length ? outName.slice(0, -outExt.length) : outName;
      const base = join(dirname(outPath), stem);
      firstFramePath = `${base}.first.jpg`;
      lastFramePath = `${base}.last.jpg`;
      const sidecarFailure = (message: string): PageToolResult =>
        textResult(JSON.stringify({ error: message, filePath: outPath, partialSuccess: true }), true);
      const shouldAdmitSidecar = Boolean(chosenPath) && !usingIsolatedOutput;
      for (const [index, candidate, frame] of [[0, firstFramePath, first], [1, lastFramePath, last]] as const) {
        try {
          let target = await uniqueNonCollidingPath(candidate);
          if (shouldAdmitSidecar) {
            const checked = admitOrFallback(target, false, true);
            if (!checked.ok) {
              return sidecarFailure(
                L(`保存样本帧被拒绝（${checked.reason}）`, `Saving sample frame rejected (${checked.reason})`),
              );
            }
            target = checked.path;
          }
          await writeAtomic(target, frame.data, {
            allowOverwrite: false,
            isolated: usingIsolatedOutput,
            ...(outputAdmitDeps ? { admitDeps: { ...outputAdmitDeps, allowDirectory: false, requireDirectory: false } } : {}),
            ...(outputIsolatedRoot ? { isolatedRoot: outputIsolatedRoot } : {}),
            tmpPrefix: ".cs-sample",
          });
          if (index === 0) firstFramePath = target;
          else lastFramePath = target;
        } catch (err) {
          return sidecarFailure(
            L(
              `保存样本帧失败：${err instanceof Error ? err.message : String(err)}`,
              `Failed to save sample frame: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        }
      }
    }
    const maxListedFrames = 100;
    return textResult(
      JSON.stringify({
        ok: true,
        filePath: outPath,
        format,
        frameCount: format === "png" ? 1 : session.frames.length,
        droppedFrames: session.droppedFrames,
        captureModes,
        durationMs,
        width: pngSizeOverride?.width ?? last.width,
        height: pngSizeOverride?.height ?? last.height,
        firstFramePath,
        lastFramePath,
        sampleFramePath: lastFramePath,
        ...(writtenFramePaths
          ? {
              framePaths: writtenFramePaths.slice(0, maxListedFrames),
              ...(writtenFramePaths.length > maxListedFrames ? { framePathsTruncated: true } : {}),
            }
          : {}),
        ...(exportedManifestPath ? { manifestPath: exportedManifestPath } : {}),
        ...(fallbackReason ? { fallbackReason } : {}),
      }),
    );
  } finally {
    if (ref.recording === session) ref.recording = undefined;
  }
}

export async function disposeAgentRecording(ref: PageRuntimeSession): Promise<void> {
  const rec = ref.recording;
  if (!rec) return;
  rec.disposed = true;
  ref.recording = undefined;
  rec.abortEncode?.();
  try {
    rec.activeChild?.kill("SIGKILL");
  } catch {
    /* ignore */
  }
  await rec.stop().catch(() => undefined);
}
