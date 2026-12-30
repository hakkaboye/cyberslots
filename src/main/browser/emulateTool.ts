/**
 * emulateTool —— `emulate` 工具实现（多维浏览器仿真：媒体特性 / 网络节流 / CPU 降速 /
 * 地理定位 / User-Agent / Extra HTTP Headers / 视口与触控方向）。
 * 兼顾 Playwright 受管与接管模式，以及内置浏览器后台 0×0 标签页保护。
 */

import type { CDPSession, Page } from "playwright-core";
import { isPlainRecord } from "@shared/jsonNarrow";
import { WEB_AGENT_DEFAULT_VIEWPORT } from "@shared/webBrowser";
import { L } from "../i18n";
import { formatPageTargetTag } from "./actionTargetEcho";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import { clearSnapshotBoxes, getPinnedPageViewport, setPinnedPageViewport } from "./pageRuntime";
import { textResult, type PageToolResult } from "./toolResult";
import {
  NETWORK_PRESETS,
  normalizeNetworkPreset,
  summarizeEmulateArgs,
  validateEmulateArgs,
  type ColorSchemeMode,
  type ContrastMode,
  type EmulationState,
  type ForcedColorsMode,
  type NetworkPresetConfig,
  type NetworkPresetName,
  type ReducedMotionMode,
} from "./emulateArgs";
export { EMULATE_TOOL_DEF } from "./toolDefs";
export {
  NETWORK_PRESETS,
  normalizeNetworkPreset,
  summarizeEmulateArgs,
  validateEmulateArgs,
  type ColorSchemeMode,
  type ContrastMode,
  type EmulationState,
  type ForcedColorsMode,
  type NetworkPresetConfig,
  type NetworkPresetName,
  type ReducedMotionMode,
};

export interface EmulateToolHost {
  cdpSession: (ref: PageRuntimeSession, page: Page) => Promise<CDPSession>;
  setPageViewport: (
    sessionId: string,
    ref: PageRuntimeSession,
    page: Page,
    opts: { width: number; height: number; deviceScaleFactor?: number; mobile?: boolean },
  ) => Promise<void>;
  isBackgroundAgentPage: (sessionId: string, ref: PageRuntimeSession, page: Page) => boolean;
  applyBuiltinBackgroundViewport: (sessionId: string, ref: PageRuntimeSession, page: Page) => void;
  clearViewportOverride?: (sessionId: string, ref: PageRuntimeSession, page: Page) => boolean | void | Promise<boolean | void>;
  pageId?: string;
  pageTitle?: string;
}

function buildMediaFeatures(state: EmulationState): Array<{ name: string; value: string }> {
  const features: Array<{ name: string; value: string }> = [];
  if (state.colorScheme) features.push({ name: "prefers-color-scheme", value: state.colorScheme });
  if (state.forcedColors) features.push({ name: "forced-colors", value: state.forcedColors });
  if (state.prefersContrast) features.push({ name: "prefers-contrast", value: state.prefersContrast });
  if (state.prefersReducedMotion) {
    features.push({ name: "prefers-reduced-motion", value: state.prefersReducedMotion });
  }
  return features;
}

export async function runEmulateTool(
  h: EmulateToolHost,
  sessionId: string,
  ref: PageRuntimeSession,
  page: Page,
  args: Record<string, unknown>,
): Promise<PageToolResult> {
  const cdp = await h.cdpSession(ref, page);
  const state: EmulationState = (ref.emulation ??= {});
  const applied: string[] = [];
  const resetSet = new Set(Array.isArray(args.reset) ? args.reset.map(String) : []);
  const resetAll = resetSet.has("all");

  // 1) CSS Media Features（按属性增量合并，'auto' 或 reset:['all'] 清除对应项）
  let mediaDirty = false;
  if (args.colorScheme !== undefined) {
    if (args.colorScheme === "auto") delete state.colorScheme;
    else state.colorScheme = args.colorScheme as "dark" | "light";
    mediaDirty = true;
    applied.push(`colorScheme=${String(args.colorScheme)}`);
  } else if (resetAll && state.colorScheme !== undefined) {
    delete state.colorScheme;
    mediaDirty = true;
    applied.push("colorScheme=auto");
  }
  if (args.forcedColors !== undefined) {
    if (args.forcedColors === "auto") delete state.forcedColors;
    else state.forcedColors = args.forcedColors as "active" | "none";
    mediaDirty = true;
    applied.push(`forcedColors=${String(args.forcedColors)}`);
  } else if (resetAll && state.forcedColors !== undefined) {
    delete state.forcedColors;
    mediaDirty = true;
    applied.push("forcedColors=auto");
  }
  if (args.prefersContrast !== undefined) {
    if (args.prefersContrast === "auto") delete state.prefersContrast;
    else {
      state.prefersContrast = args.prefersContrast as
        | "more"
        | "less"
        | "custom"
        | "no-preference";
    }
    mediaDirty = true;
    applied.push(`prefersContrast=${String(args.prefersContrast)}`);
  } else if (resetAll && state.prefersContrast !== undefined) {
    delete state.prefersContrast;
    mediaDirty = true;
    applied.push("prefersContrast=auto");
  }
  if (args.prefersReducedMotion !== undefined) {
    if (args.prefersReducedMotion === "auto") delete state.prefersReducedMotion;
    else state.prefersReducedMotion = args.prefersReducedMotion as "reduce" | "no-preference";
    mediaDirty = true;
    applied.push(`prefersReducedMotion=${String(args.prefersReducedMotion)}`);
  } else if (resetAll && state.prefersReducedMotion !== undefined) {
    delete state.prefersReducedMotion;
    mediaDirty = true;
    applied.push("prefersReducedMotion=auto");
  }
  if (mediaDirty) {
    await cdp.send("Emulation.setEmulatedMedia", {
      features: buildMediaFeatures(state),
    });
  }

  // 2) Network Conditions
  if (args.networkConditions !== undefined || (resetAll && state.networkConditions !== undefined)) {
    const presetName =
      args.networkConditions !== undefined
        ? normalizeNetworkPreset(args.networkConditions)!
        : "No emulation";
    const preset = NETWORK_PRESETS[presetName];
    await cdp.send("Network.enable").catch(() => undefined);
    await cdp.send("Network.emulateNetworkConditions", preset);
    if (presetName === "No emulation") delete state.networkConditions;
    else state.networkConditions = presetName;
    applied.push(`networkConditions=${presetName}`);
  }

  // 3) CPU Throttling
  if (typeof args.cpuThrottlingRate === "number" || (resetAll && state.cpuThrottlingRate !== undefined)) {
    const rate = typeof args.cpuThrottlingRate === "number" ? args.cpuThrottlingRate : 1;
    await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    if (rate === 1) delete state.cpuThrottlingRate;
    else state.cpuThrottlingRate = rate;
    applied.push(`cpuThrottlingRate=${rate}`);
  }

  // 4) Geolocation
  if (args.geolocation === null || (args.geolocation === undefined && (resetAll || resetSet.has("geolocation")))) {
    await cdp.send("Emulation.clearGeolocationOverride");
    delete state.geolocation;
    applied.push("geolocation=cleared");
  } else if (args.geolocation !== undefined) {
    const g = args.geolocation as { latitude: number; longitude: number; accuracy?: number };
    const geo = {
      latitude: g.latitude,
      longitude: g.longitude,
      accuracy: g.accuracy ?? 100,
    };
    await cdp.send("Emulation.setGeolocationOverride", geo);
    state.geolocation = geo;
    applied.push(`geolocation=(${geo.latitude}, ${geo.longitude})`);
  }

  // 5) User-Agent
  if (args.userAgent !== undefined || resetAll || resetSet.has("userAgent")) {
    const ua = typeof args.userAgent === "string" ? args.userAgent : "";
    await cdp.send("Emulation.setUserAgentOverride", { userAgent: ua });
    if (!ua) {
      delete state.userAgent;
      applied.push("userAgent=cleared");
    } else {
      state.userAgent = ua;
      applied.push("userAgent=overridden");
    }
  }

  // 6) Extra HTTP Headers（回执与日志仅记录 header 名，绝不回显/落盘 header 值）
  if (args.extraHttpHeaders !== undefined || resetAll || resetSet.has("extraHttpHeaders")) {
    const headers = isPlainRecord(args.extraHttpHeaders)
      ? (args.extraHttpHeaders as Record<string, string>)
      : {};
    await cdp.send("Network.enable").catch(() => undefined);
    await cdp.send("Network.setExtraHTTPHeaders", { headers });
    const names = Object.keys(headers);
    if (names.length === 0) {
      delete state.extraHttpHeaderNames;
      applied.push("extraHttpHeaders=cleared");
    } else {
      state.extraHttpHeaderNames = names;
      applied.push(`extraHttpHeaders=[${names.join(", ")}]`);
    }
  }

  // 7) Viewport / Touch / Landscape Orientation
  const vpRaw = args.viewport;
  const effectiveTouch =
    isPlainRecord(vpRaw) && typeof vpRaw.hasTouch === "boolean"
      ? vpRaw.hasTouch
      : typeof args.hasTouch === "boolean"
        ? args.hasTouch
        : resetAll && state.hasTouch !== undefined
          ? false
          : undefined;
  const effectiveLandscape =
    isPlainRecord(vpRaw) && typeof vpRaw.isLandscape === "boolean"
      ? vpRaw.isLandscape
      : typeof args.isLandscape === "boolean"
        ? args.isLandscape
        : undefined;

  if (vpRaw === null || (vpRaw === undefined && (resetAll || resetSet.has("viewport")))) {
    setPinnedPageViewport(ref, page, undefined);
    delete state.isLandscape;
    const handled = await h.clearViewportOverride?.(sessionId, ref, page);
    if (h.isBackgroundAgentPage(sessionId, ref, page)) {
      // 内置后台 0×0 标签页清除手动视口后必须恢复后台虚拟视口，避免回退成 0×0 假黑屏。
      h.applyBuiltinBackgroundViewport(sessionId, ref, page);
    } else if (handled !== true) {
      await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
    }
    applied.push("viewport=cleared");
  } else if (isPlainRecord(vpRaw)) {
    const vpOpts = {
      width: vpRaw.width as number,
      height: vpRaw.height as number,
      ...(typeof vpRaw.deviceScaleFactor === "number"
        ? { deviceScaleFactor: vpRaw.deviceScaleFactor }
        : {}),
      ...(typeof vpRaw.mobile === "boolean" ? { mobile: vpRaw.mobile } : {}),
    };
    delete state.isLandscape;
    await h.setPageViewport(sessionId, ref, page, vpOpts);
    setPinnedPageViewport(ref, page, vpOpts);
    applied.push(`viewport=${vpOpts.width}x${vpOpts.height}`);
  }

  if (effectiveTouch !== undefined) {
    await cdp.send("Emulation.setTouchEmulationEnabled", {
      enabled: effectiveTouch,
      maxTouchPoints: effectiveTouch ? 5 : 1,
    });
    if (!effectiveTouch && resetAll && args.hasTouch === undefined && !isPlainRecord(vpRaw)) {
      delete state.hasTouch;
    } else {
      state.hasTouch = effectiveTouch;
    }
    applied.push(`hasTouch=${effectiveTouch}`);
  }

  if (effectiveLandscape !== undefined) {
    const orientation = effectiveLandscape
      ? ({ type: "landscapePrimary", angle: 90 } as const)
      : ({ type: "portraitPrimary", angle: 0 } as const);
    const vpSize = page.viewportSize?.();
    const pinnedVp = getPinnedPageViewport(ref, page);
    const size =
      (vpSize && vpSize.width > 0 && vpSize.height > 0 ? vpSize : undefined) ??
      pinnedVp ??
      (h.isBackgroundAgentPage(sessionId, ref, page) ? WEB_AGENT_DEFAULT_VIEWPORT : undefined);
    if (size && size.width > 0 && size.height > 0) {
      const ok = await cdp
        .send("Emulation.setDeviceMetricsOverride", {
          width: size.width,
          height: size.height,
          deviceScaleFactor: pinnedVp?.deviceScaleFactor ?? 1,
          mobile: pinnedVp?.mobile ?? false,
          screenOrientation: orientation,
        })
        .then(() => true)
        .catch(() => false);
      if (ok) {
        state.isLandscape = effectiveLandscape;
        clearSnapshotBoxes(ref);
        applied.push(`isLandscape=${effectiveLandscape}`);
      }
    }
    if (applied.length === 0) {
      return textResult(
        L("当前页视口尺寸未知，无法单独应用 isLandscape", "Current page viewport size is unknown; cannot apply isLandscape alone"),
        true,
      );
    }
  }

  if (typeof args.emulateFocus === "boolean") {
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: args.emulateFocus });
    if (args.emulateFocus) state.emulateFocus = true;
    else delete state.emulateFocus;
    applied.push(`emulateFocus=${args.emulateFocus}`);
  } else if (resetAll && state.emulateFocus !== undefined) {
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
    delete state.emulateFocus;
    applied.push("emulateFocus=false");
  }

  const targetTag =
    h.pageId !== undefined || h.pageTitle !== undefined
      ? formatPageTargetTag(page, h.pageId, h.pageTitle)
      : "";
  return textResult(
    L(`已应用仿真设置：${applied.join("、")}`, `Applied emulation settings: ${applied.join(", ")}`) +
      targetTag,
  );
}
