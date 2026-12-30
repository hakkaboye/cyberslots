/**
 * toolArgSpecs/mediaPerfArgs —— screencast_* 与 performance_* 参数校验、格式推断与摘要纯叶子（L0）。
 */

import { extname } from "node:path";

import { pathBaseName } from "@shared/remote";

import { L } from "../../i18n";
import { PERF_ANALYZE_SECTIONS } from "../toolDefs/extendedToolDefs";

export type RecordingFormat = "html" | "mjpeg" | "mp4" | "webm" | "frames" | "png";

export function isRecordingFormat(raw: unknown): raw is RecordingFormat {
  return (
    raw === "html" ||
    raw === "mjpeg" ||
    raw === "mp4" ||
    raw === "webm" ||
    raw === "frames" ||
    raw === "png"
  );
}

export function inferRecordingFormat(filePath: string | undefined, explicitFormat: unknown): RecordingFormat {
  if (isRecordingFormat(explicitFormat)) return explicitFormat;
  if (filePath) {
    const ext = extname(filePath).toLowerCase();
    if (ext === ".mp4") return "mp4";
    if (ext === ".webm") return "webm";
    if (ext === ".png") return "png";
    if (ext === ".mjpeg" || ext === ".mjpg") return "mjpeg";
    if (ext === ".html" || ext === ".htm") return "html";
    if (!ext) return "frames";
  }
  return "html";
}

export function validateScreencastStartArgs(args: Record<string, unknown>): string | undefined {
  if (args.format !== undefined && !isRecordingFormat(args.format)) {
    return L("screencast_start 的 format 需为 html/mjpeg/mp4/webm/frames/png", "screencast_start format must be html/mjpeg/mp4/webm/frames/png");
  }
  if (
    args.filePath !== undefined &&
    (typeof args.filePath !== "string" || !args.filePath.trim() || args.filePath.includes("\0"))
  ) {
    return L("screencast_start 的 filePath 需为非空合法路径", "screencast_start filePath must be a valid non-empty path");
  }
  const intRange = (val: unknown, name: string, min: number, max: number): string | undefined => {
    if (val === undefined) return undefined;
    if (typeof val !== "number" || !Number.isInteger(val) || val < min || val > max) {
      return L(`screencast_start 的 ${name} 需为 ${min}-${max} 的整数`, `screencast_start ${name} must be an integer between ${min} and ${max}`);
    }
    return undefined;
  };
  return (
    intRange(args.maxWidth, "maxWidth", 160, 3840) ??
    intRange(args.maxHeight, "maxHeight", 120, 2160) ??
    intRange(args.quality, "quality", 10, 100) ??
    intRange(args.intervalMs, "intervalMs", 50, 5000) ??
    (args.showOverlay !== undefined && typeof args.showOverlay !== "boolean"
      ? L("screencast_start 的 showOverlay 需要布尔值", "screencast_start showOverlay must be a boolean")
      : undefined)
  );
}

export function validateScreencastStopArgs(args: Record<string, unknown>): string | undefined {
  if (args.format !== undefined && !isRecordingFormat(args.format)) {
    return L("screencast_stop 的 format 需为 html/mjpeg/mp4/webm/frames/png", "screencast_stop format must be html/mjpeg/mp4/webm/frames/png");
  }
  if (
    args.filePath !== undefined &&
    (typeof args.filePath !== "string" || !args.filePath.trim() || args.filePath.includes("\0"))
  ) {
    return L("screencast_stop 的 filePath 需为非空合法路径", "screencast_stop filePath must be a valid non-empty path");
  }
  return undefined;
}

export function summarizeScreencastArgs(toolName: string, args: Record<string, unknown>): string {
  const fmt = typeof args.format === "string" ? args.format : undefined;
  const path = typeof args.filePath === "string" && args.filePath.trim() ? args.filePath.trim() : undefined;
  const extra = [
    fmt,
    path ? `file=${pathBaseName(path)}` : undefined,
    fmt === "frames" ? undefined : L("+首末帧", "+first/last frames"),
  ].filter(Boolean).join(" ");
  if (toolName === "screencast_start") {
    return extra
      ? L(`开始录制页面视频（${extra}）`, `Start page screencast (${extra})`)
      : L("开始录制页面视频", "Start page screencast");
  }
  return extra
    ? L(`停止录制并导出视频（${extra}）`, `Stop screencast & export (${extra})`)
    : L("停止录制并导出视频", "Stop screencast & export");
}

export function validatePerfStartArgs(args: Record<string, unknown>): string | undefined {
  for (const key of ["reload", "autoStop", "ignoreCache"] as const) {
    if (args[key] !== undefined && typeof args[key] !== "boolean") {
      return L(
        `performance_start_trace 的 ${key} 需要布尔值`,
        `performance_start_trace ${key} must be a boolean`,
      );
    }
  }
  if (
    args.waitMs !== undefined &&
    (typeof args.waitMs !== "number" || !Number.isInteger(args.waitMs) || args.waitMs < 0 || args.waitMs > 15000)
  ) {
    return L(
      "performance_start_trace 的 waitMs 需为 0-15000 的整数",
      "performance_start_trace waitMs must be an integer between 0 and 15000",
    );
  }
  if (args.categories !== undefined) {
    if (!Array.isArray(args.categories) || args.categories.some((c) => typeof c !== "string" || !c.trim())) {
      return L(
        "performance_start_trace 的 categories 需为非空字符串数组",
        "performance_start_trace categories must be a non-empty string array",
      );
    }
  }
  return undefined;
}

export function validatePerfStopArgs(args: Record<string, unknown>): string | undefined {
  if (
    args.filePath !== undefined &&
    (typeof args.filePath !== "string" || !args.filePath.trim() || args.filePath.includes("\0"))
  ) {
    return L(
      "performance_stop_trace 的 filePath 需为非空合法路径",
      "performance_stop_trace filePath must be a valid non-empty path",
    );
  }
  if (args.saveRawTrace !== undefined && typeof args.saveRawTrace !== "boolean") {
    return L(
      "performance_stop_trace 的 saveRawTrace 需要布尔值",
      "performance_stop_trace saveRawTrace must be a boolean",
    );
  }
  return undefined;
}

export function validatePerfAnalyzeArgs(args: Record<string, unknown>): string | undefined {
  if (args.section !== undefined && !(PERF_ANALYZE_SECTIONS as readonly string[]).includes(String(args.section))) {
    return L(
      `performance_analyze_insight 的 section 仅支持 ${PERF_ANALYZE_SECTIONS.join("/")}`,
      `performance_analyze_insight section only supports ${PERF_ANALYZE_SECTIONS.join("/")}`,
    );
  }
  if (
    args.limit !== undefined &&
    (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50)
  ) {
    return L(
      "performance_analyze_insight 的 limit 需为 1-50 的整数",
      "performance_analyze_insight limit must be an integer between 1 and 50",
    );
  }
  if (
    args.offset !== undefined &&
    (typeof args.offset !== "number" || !Number.isInteger(args.offset) || args.offset < 0)
  ) {
    return L(
      "performance_analyze_insight 的 offset 需为非负整数",
      "performance_analyze_insight offset must be a non-negative integer",
    );
  }
  for (const key of ["trackName", "trackGroup"] as const) {
    if (args[key] !== undefined && (typeof args[key] !== "string" || !args[key].trim() || args[key].length > 200)) {
      return L(
        `performance_analyze_insight 的 ${key} 需为 1-200 字符的非空字符串`,
        `performance_analyze_insight ${key} must be a non-empty string of at most 200 characters`,
      );
    }
  }
  return undefined;
}

export function summarizePerfArgs(toolName: string, args: Record<string, unknown>): string {
  if (toolName === "performance_start_trace") {
    const bits = [args.reload === true ? "reload" : undefined, args.autoStop === true ? "autoStop" : undefined].filter(Boolean);
    return bits.length
      ? L(`启动性能 Trace（${bits.join(", ")}）`, `Start performance trace (${bits.join(", ")})`)
      : L("启动性能 Trace", "Start performance trace");
  }
  if (toolName === "performance_stop_trace") {
    return typeof args.filePath === "string" && args.filePath.trim()
      ? L(
          `停止性能 Trace 并保存（file=${pathBaseName(args.filePath.trim())}）`,
          `Stop performance trace & save (file=${pathBaseName(args.filePath.trim())})`,
        )
      : L("停止性能 Trace 并分析 CWV", "Stop performance trace & analyze CWV");
  }
  const section = typeof args.section === "string" ? args.section : "all";
  return L(`查看性能 Trace 洞察（${section}）`, `Analyze performance trace insights (${section})`);
}
