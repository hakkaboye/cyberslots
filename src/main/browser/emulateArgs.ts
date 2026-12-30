/**
 * emulateArgs —— `emulate` 常量、预设、参数校验与摘要纯叶子（L0：零 electron / playwright / fs）。
 */

import { isPlainRecord } from "@shared/jsonNarrow";

import { L } from "../i18n";

export type ColorSchemeMode = "dark" | "light" | "auto";
export type ForcedColorsMode = "active" | "none" | "auto";
export type ContrastMode = "more" | "less" | "custom" | "no-preference" | "auto";
export type ReducedMotionMode = "reduce" | "no-preference" | "auto";
export type NetworkPresetName =
  | "No emulation"
  | "Offline"
  | "Slow 3G"
  | "Fast 3G"
  | "Slow 4G"
  | "Fast 4G";

export interface EmulationState {
  colorScheme?: "dark" | "light";
  forcedColors?: "active" | "none";
  prefersContrast?: "more" | "less" | "custom" | "no-preference";
  prefersReducedMotion?: "reduce" | "no-preference";
  networkConditions?: NetworkPresetName;
  cpuThrottlingRate?: number;
  hasTouch?: boolean;
  isLandscape?: boolean;
  geolocation?: { latitude: number; longitude: number; accuracy?: number };
  userAgent?: string;
  extraHttpHeaderNames?: string[];
  viewport?: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean };
  emulateFocus?: boolean;
}

export interface NetworkPresetConfig {
  offline: boolean;
  latency: number;
  downloadThroughput: number;
  uploadThroughput: number;
  connectionType?: "none" | "cellular3g" | "cellular4g";
}

export const NETWORK_PRESETS: Readonly<Record<NetworkPresetName, NetworkPresetConfig>> = {
  "No emulation": {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  },
  Offline: {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0,
    connectionType: "none",
  },
  "Slow 3G": {
    offline: false,
    latency: 2000,
    downloadThroughput: 50_000,
    uploadThroughput: 50_000,
    connectionType: "cellular3g",
  },
  "Fast 3G": {
    offline: false,
    latency: 563,
    downloadThroughput: 180_000,
    uploadThroughput: 84_375,
    connectionType: "cellular3g",
  },
  "Slow 4G": {
    offline: false,
    latency: 150,
    downloadThroughput: 400_000,
    uploadThroughput: 150_000,
    connectionType: "cellular4g",
  },
  "Fast 4G": {
    offline: false,
    latency: 40,
    downloadThroughput: 1_125_000,
    uploadThroughput: 375_000,
    connectionType: "cellular4g",
  },
};

export const EMULATE_KEYS = [
  "colorScheme",
  "forcedColors",
  "prefersContrast",
  "prefersReducedMotion",
  "networkConditions",
  "cpuThrottlingRate",
  "geolocation",
  "userAgent",
  "extraHttpHeaders",
  "viewport",
  "hasTouch",
  "isLandscape",
  "reset",
  "emulateFocus",
] as const;

const COLOR_SCHEMES = new Set(["dark", "light", "auto"]);
const FORCED_COLORS = new Set(["active", "none", "auto"]);
const CONTRAST_MODES = new Set(["more", "less", "custom", "no-preference", "auto"]);
const REDUCED_MOTION_MODES = new Set(["reduce", "no-preference", "auto"]);
const RESETTABLE_KEYS = new Set([
  "geolocation",
  "userAgent",
  "extraHttpHeaders",
  "viewport",
  "all",
]);

export function normalizeNetworkPreset(value: unknown): NetworkPresetName | undefined {
  if (typeof value !== "string") return undefined;
  if (value === "none") return "No emulation";
  if (Object.prototype.hasOwnProperty.call(NETWORK_PRESETS, value)) {
    return value as NetworkPresetName;
  }
  return undefined;
}

export function validateViewportArg(vp: unknown): string | undefined {
  if (vp === undefined || vp === null) return undefined;
  if (!isPlainRecord(vp)) return L("viewport 需为对象或 null", "viewport must be an object or null");
  if (
    typeof vp.width !== "number" ||
    !Number.isInteger(vp.width) ||
    vp.width < 1 ||
    vp.width > 4096 ||
    typeof vp.height !== "number" ||
    !Number.isInteger(vp.height) ||
    vp.height < 1 ||
    vp.height > 4096
  ) {
    return L("viewport width/height 需为 1-4096 的整数", "viewport width/height must be integers between 1 and 4096");
  }
  if (
    vp.deviceScaleFactor !== undefined &&
    (typeof vp.deviceScaleFactor !== "number" ||
      !Number.isFinite(vp.deviceScaleFactor) ||
      vp.deviceScaleFactor < 0.25 ||
      vp.deviceScaleFactor > 4)
  ) {
    return L("deviceScaleFactor 需在 0.25-4 之间", "deviceScaleFactor must be between 0.25 and 4");
  }
  if (vp.mobile !== undefined && typeof vp.mobile !== "boolean") return L("mobile 需为布尔值", "mobile must be a boolean");
  if (vp.hasTouch !== undefined && typeof vp.hasTouch !== "boolean") return L("hasTouch 需为布尔值", "hasTouch must be a boolean");
  if (vp.isLandscape !== undefined && typeof vp.isLandscape !== "boolean") {
    return L("isLandscape 需为布尔值", "isLandscape must be a boolean");
  }
  return undefined;
}

export function validateGeoAndHeaders(args: Record<string, unknown>): string | undefined {
  if (args.geolocation !== undefined && args.geolocation !== null) {
    if (!isPlainRecord(args.geolocation)) return L("geolocation 需为对象或 null", "geolocation must be an object or null");
    const { latitude, longitude, accuracy } = args.geolocation;
    if (
      typeof latitude !== "number" ||
      !Number.isFinite(latitude) ||
      latitude < -90 ||
      latitude > 90
    ) {
      return L("geolocation.latitude 需在 -90 到 90 之间", "geolocation.latitude must be between -90 and 90");
    }
    if (
      typeof longitude !== "number" ||
      !Number.isFinite(longitude) ||
      longitude < -180 ||
      longitude > 180
    ) {
      return L("geolocation.longitude 需在 -180 到 180 之间", "geolocation.longitude must be between -180 and 180");
    }
    if (
      accuracy !== undefined &&
      (typeof accuracy !== "number" || !Number.isFinite(accuracy) || accuracy < 0)
    ) {
      return L("geolocation.accuracy 需为非负有限数字", "geolocation.accuracy must be a non-negative finite number");
    }
  }
  if (args.userAgent !== undefined && args.userAgent !== null) {
    if (typeof args.userAgent !== "string") return L("userAgent 需为字符串或 null", "userAgent must be a string or null");
    if (/[\r\n]/.test(args.userAgent) || args.userAgent.length > 1024) {
      return L("userAgent 不允许换行或超过 1024 字符", "userAgent must not contain newlines or exceed 1024 characters");
    }
  }
  if (args.extraHttpHeaders !== undefined && args.extraHttpHeaders !== null) {
    if (!isPlainRecord(args.extraHttpHeaders))
      return L("extraHttpHeaders 需为键值对象或 null", "extraHttpHeaders must be a key-value object or null");
    for (const [k, v] of Object.entries(args.extraHttpHeaders)) {
      if (!k || /[\r\n:]/.test(k) || typeof v !== "string" || /[\r\n]/.test(v)) {
        return L(
          "extraHttpHeaders 键名与值必须为合法单行字符串",
          "extraHttpHeaders keys and values must be valid single-line strings",
        );
      }
    }
  }
  return undefined;
}

export function validateEmulateArgs(args: Record<string, unknown>): string | undefined {
  const hasAny = EMULATE_KEYS.some((k) => args[k] !== undefined);
  if (!hasAny) return L("emulate 至少需要提供一个仿真参数", "emulate requires at least one parameter");

  if (args.colorScheme !== undefined && !COLOR_SCHEMES.has(String(args.colorScheme))) {
    return L("colorScheme 需为 dark/light/auto", "colorScheme must be dark/light/auto");
  }
  if (args.forcedColors !== undefined && !FORCED_COLORS.has(String(args.forcedColors))) {
    return L("forcedColors 需为 active/none/auto", "forcedColors must be active/none/auto");
  }
  if (args.prefersContrast !== undefined && !CONTRAST_MODES.has(String(args.prefersContrast))) {
    return L(
      "prefersContrast 需为 more/less/custom/no-preference/auto",
      "prefersContrast must be more/less/custom/no-preference/auto",
    );
  }
  if (
    args.prefersReducedMotion !== undefined &&
    !REDUCED_MOTION_MODES.has(String(args.prefersReducedMotion))
  ) {
    return L("prefersReducedMotion 需为 reduce/no-preference/auto", "prefersReducedMotion must be reduce/no-preference/auto");
  }
  if (
    args.networkConditions !== undefined &&
    normalizeNetworkPreset(args.networkConditions) === undefined
  ) {
    return L(
      "networkConditions 不受支持（支持 No emulation/Offline/Slow 3G/Fast 3G/Slow 4G/Fast 4G/none）",
      "Unsupported networkConditions (expected No emulation/Offline/Slow 3G/Fast 3G/Slow 4G/Fast 4G/none)",
    );
  }
  if (
    args.cpuThrottlingRate !== undefined &&
    (typeof args.cpuThrottlingRate !== "number" ||
      !Number.isFinite(args.cpuThrottlingRate) ||
      args.cpuThrottlingRate < 1 ||
      args.cpuThrottlingRate > 20)
  ) {
    return L("cpuThrottlingRate 需在 1-20 之间", "cpuThrottlingRate must be between 1 and 20");
  }
  if (args.hasTouch !== undefined && typeof args.hasTouch !== "boolean") {
    return L("hasTouch 需为布尔值", "hasTouch must be a boolean");
  }
  if (args.isLandscape !== undefined && typeof args.isLandscape !== "boolean") {
    return L("isLandscape 需为布尔值", "isLandscape must be a boolean");
  }
  if (args.emulateFocus !== undefined && typeof args.emulateFocus !== "boolean") {
    return L("emulateFocus 需为布尔值", "emulateFocus must be a boolean");
  }
  const vpErr = validateViewportArg(args.viewport);
  if (vpErr) return vpErr;
  if (isPlainRecord(args.viewport)) {
    if (
      args.hasTouch !== undefined &&
      args.viewport.hasTouch !== undefined &&
      args.hasTouch !== args.viewport.hasTouch
    ) {
      return L("top-level hasTouch 与 viewport.hasTouch 冲突", "top-level hasTouch conflicts with viewport.hasTouch");
    }
    if (
      args.isLandscape !== undefined &&
      args.viewport.isLandscape !== undefined &&
      args.isLandscape !== args.viewport.isLandscape
    ) {
      return L(
        "top-level isLandscape 与 viewport.isLandscape 冲突",
        "top-level isLandscape conflicts with viewport.isLandscape",
      );
    }
  }
  if (args.reset !== undefined) {
    if (!Array.isArray(args.reset) || args.reset.length === 0) {
      return L("reset 需为非空数组", "reset must be a non-empty array");
    }
    for (const key of args.reset) {
      if (typeof key !== "string" || !RESETTABLE_KEYS.has(key)) {
        return L(
          "reset 仅支持 geolocation/userAgent/extraHttpHeaders/viewport/all",
          "reset only supports geolocation/userAgent/extraHttpHeaders/viewport/all",
        );
      }
    }
  }
  return validateGeoAndHeaders(args);
}

export function summarizeEmulateArgs(args: Record<string, unknown>): string {
  const parts: string[] = [];
  if (args.colorScheme !== undefined) parts.push(`color=${String(args.colorScheme)}`);
  if (args.forcedColors !== undefined) parts.push(`forcedColors=${String(args.forcedColors)}`);
  if (args.prefersContrast !== undefined) parts.push(`contrast=${String(args.prefersContrast)}`);
  if (args.prefersReducedMotion !== undefined) {
    parts.push(`motion=${String(args.prefersReducedMotion)}`);
  }
  if (args.networkConditions !== undefined) parts.push(`net=${String(args.networkConditions)}`);
  if (args.cpuThrottlingRate !== undefined) parts.push(`cpu=${String(args.cpuThrottlingRate)}x`);
  if (args.geolocation !== undefined) {
    parts.push(args.geolocation === null ? "geo=clear" : "geo=set");
  }
  if (args.userAgent !== undefined) {
    parts.push(args.userAgent ? "ua=override" : "ua=clear");
  }
  if (args.extraHttpHeaders !== undefined) {
    const names = isPlainRecord(args.extraHttpHeaders)
      ? Object.keys(args.extraHttpHeaders)
      : [];
    parts.push(names.length > 0 ? `headers=[${names.join(",")}]` : "headers=clear");
  }
  if (args.viewport !== undefined) {
    parts.push(
      isPlainRecord(args.viewport)
        ? `vp=${String(args.viewport.width)}x${String(args.viewport.height)}`
        : "vp=clear",
    );
  }
  if (args.hasTouch !== undefined) parts.push(`touch=${String(args.hasTouch)}`);
  if (args.isLandscape !== undefined) parts.push(`landscape=${String(args.isLandscape)}`);
  if (Array.isArray(args.reset) && args.reset.length > 0) {
    parts.push(`reset=[${args.reset.map(String).join(",")}]`);
  }
  if (args.emulateFocus !== undefined) parts.push(`focus=${String(args.emulateFocus)}`);
  return parts.join(" ");
}
