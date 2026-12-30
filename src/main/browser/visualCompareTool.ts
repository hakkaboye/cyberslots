import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

import type { CDPSession, Page } from "playwright-core";

import { freshCaptureDiag, type BuiltinCaptureDiagnostics } from "../util/captureSurfacePolicy";
import { redactUrlForTool } from "../util/urlRedact";
import { markSkipErrorEnvProbe, probePageEnvironment } from "./pageEnvironment";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import {
  classifyScreenshotError,
  type CapturedImageResult,
  type ScreenshotCaptureOptions,
} from "./screenshot";
import {
  buildScreenshotErrorPayload,
  classifyScreenshotMode,
  computeBufferMd5,
} from "./screenshotProvenance";
import { applyStabilizeStyle, removeStabilizeStyle } from "./pixelSample";
export { applyStabilizeStyle, removeStabilizeStyle };
import {
  resolveSelectorElementClip,
  resolveUidElementClip,
} from "./screenshotTool";
export { validateVisualCompareArgs } from "./toolArgSpecs/visualArgs";
import type { SaveTargetLike } from "../infra/approvalGate";
import { writeAtomic, type SavePathDeps } from "./artifactBroker";
import { textResult, type PageToolResult } from "./toolResult";
import { L, mainLang } from "../i18n";
import {
  compareVisualImages,
  VISUAL_COMPARE_MAX_IMAGE_BYTES,
  VISUAL_COMPARE_MAX_PIXELS,
  type BitmapImage,
  type DiffRegionAttribution,
  type VisualCompareOptions,
  type VisualComparison,
  type VisualDiffRegion,
  type VisualMaskRect,
} from "./visualDiffEngine";

export {
  compareVisualImages,
  VISUAL_COMPARE_MAX_IMAGE_BYTES,
  VISUAL_COMPARE_MAX_PIXELS,
  type BitmapImage,
  type DiffRegionAttribution,
  type VisualCompareOptions,
  type VisualComparison,
  type VisualDiffRegion,
  type VisualMaskRect,
};

interface MaskArgItem {
  uid?: number;
  selector?: string;
  clip?: { x: number; y: number; width: number; height: number; scale?: number };
}

export interface VisualCompareHost {
  captureImage(ref: PageRuntimeSession, page: Page, opts?: ScreenshotCaptureOptions): Promise<CapturedImageResult>;
  decodeImage(buffer: Buffer): BitmapImage;
  encodePng(image: BitmapImage): Buffer;
  admitReadPath(sessionId: string, candidate: string): { ok: true; realPath: string } | { ok: false; reason: string };
  cdpSession?: (ref: PageRuntimeSession, page: Page) => Promise<CDPSession>;
  maxInlineChars: number;
  pageIdOf?: (page: Page) => string | undefined;
  captureDiagnostics?: (ref: PageRuntimeSession, page: Page) => BuiltinCaptureDiagnostics | undefined;
}

function validateBitmapBuffer(buffer: Buffer, label: string): void {
  if (buffer.byteLength === 0) throw new Error(L(`${label}_EMPTY: 图片为空`, `${label}_EMPTY: Image is empty`));
  if (buffer.byteLength > VISUAL_COMPARE_MAX_IMAGE_BYTES) {
    throw new Error(
      L(
        `${label}_TOO_LARGE: 图片超过 ${VISUAL_COMPARE_MAX_IMAGE_BYTES} 字节上限`,
        `${label}_TOO_LARGE: Image exceeds ${VISUAL_COMPARE_MAX_IMAGE_BYTES} byte limit`,
      ),
    );
  }
}



async function readScrollOffset(page: Page): Promise<{ scrollX: number; scrollY: number }> {
  try {
    const res = (await page.evaluate(
      `(() => ({ scrollX: window.scrollX || 0, scrollY: window.scrollY || 0 }))()`,
    )) as { scrollX?: number; scrollY?: number } | null;
    return {
      scrollX: typeof res?.scrollX === "number" && Number.isFinite(res.scrollX) ? res.scrollX : 0,
      scrollY: typeof res?.scrollY === "number" && Number.isFinite(res.scrollY) ? res.scrollY : 0,
    };
  } catch {
    return { scrollX: 0, scrollY: 0 };
  }
}

interface ResolvedClipInfo {
  clip: { x: number; y: number; width: number; height: number; scale?: number };
  beyondViewport: boolean;
}

async function resolveCssMaskRects(
  h: VisualCompareHost,
  ref: PageRuntimeSession,
  page: Page,
  masks: readonly MaskArgItem[],
  fullPage: boolean,
  targetClip: ResolvedClipInfo | undefined,
): Promise<{ ok: true; rects: VisualMaskRect[] } | { ok: false; error: string }> {
  if (masks.length === 0) return { ok: true, rects: [] };

  let cdp: CDPSession | undefined;
  const needDocCoords = fullPage || Boolean(targetClip?.beyondViewport);
  const { scrollX, scrollY } = await readScrollOffset(page);

  const originX = targetClip ? targetClip.clip.x : 0;
  const originY = targetClip ? targetClip.clip.y : 0;

  const rects: VisualMaskRect[] = [];
  for (let i = 0; i < masks.length; i++) {
    const item = masks[i]!;
    if (typeof item.uid === "number") {
      if (!cdp) {
        if (!h.cdpSession) {
          return {
            ok: false,
            error: L(
              `visual_compare mask[${i}] 需要 cdpSession 以解析 uid`,
              `visual_compare mask[${i}] requires cdpSession to resolve uid`,
            ),
          };
        }
        cdp = await h.cdpSession(ref, page);
      }
      const probe = await resolveUidElementClip(cdp, ref, item.uid, { scrollIntoView: false });
      if (!probe.ok || !probe.clip) {
        return {
          ok: false,
          error: L(
            `mask[${i}] (uid=${item.uid}) 解析失败：${probe.reason ?? "元素不可见"}`,
            `mask[${i}] (uid=${item.uid}) resolution failed: ${probe.reason ?? "element not visible"}`,
          ),
        };
      }
      const mx = needDocCoords
        ? (probe.beyondViewport ? probe.clip.x : probe.clip.x + scrollX)
        : (probe.beyondViewport ? probe.clip.x - scrollX : probe.clip.x);
      const my = needDocCoords
        ? (probe.beyondViewport ? probe.clip.y : probe.clip.y + scrollY)
        : (probe.beyondViewport ? probe.clip.y - scrollY : probe.clip.y);
      rects.push({ x: mx - originX, y: my - originY, width: probe.clip.width, height: probe.clip.height });
      continue;
    }

    if (typeof item.selector === "string") {
      const probe = await resolveSelectorElementClip(page, item.selector, { scrollIntoView: false });
      if (!probe.ok || !probe.clip) {
        return {
          ok: false,
          error: L(
            `mask[${i}] (selector=${item.selector}) 解析失败：${probe.reason ?? "元素不可见"}`,
            `mask[${i}] (selector=${item.selector}) resolution failed: ${probe.reason ?? "element not visible"}`,
          ),
        };
      }
      const mx = needDocCoords
        ? (probe.beyondViewport ? probe.clip.x : probe.clip.x + scrollX)
        : (probe.beyondViewport ? probe.clip.x - scrollX : probe.clip.x);
      const my = needDocCoords
        ? (probe.beyondViewport ? probe.clip.y : probe.clip.y + scrollY)
        : (probe.beyondViewport ? probe.clip.y - scrollY : probe.clip.y);
      rects.push({ x: mx - originX, y: my - originY, width: probe.clip.width, height: probe.clip.height });
      continue;
    }

    if (item.clip) {
      // 用户传入的 clip mask 默认处于与待捕获坐标系一致的空间（若未裁剪则相对于视口/整页）。
      rects.push({
        x: item.clip.x - originX,
        y: item.clip.y - originY,
        width: item.clip.width,
        height: item.clip.height,
      });
    }
  }
  return { ok: true, rects };
}

export async function runVisualCompareTool(
  h: VisualCompareHost,
  sessionId: string,
  ref: PageRuntimeSession,
  page: Page,
  args: Record<string, unknown>,
  approvedDiffPath?: string,
  saveTarget?: SaveTargetLike,
  saveAdmitDeps?: SavePathDeps,
  saveIsolatedRoot?: string,
): Promise<PageToolResult> {
  const baselinePath = String(args.baselinePath ?? "").trim();
  const verdict = h.admitReadPath(sessionId, baselinePath);
  if (!verdict.ok) {
    return textResult(
      L(`读取基线图片被拒绝（${verdict.reason}）`, `Baseline image read denied (${verdict.reason})`),
      true,
    );
  }
  if (approvedDiffPath && resolve(verdict.realPath) === resolve(approvedDiffPath)) {
    return textResult(
      L(
        "visual_compare 的 filePath 不得与 baselinePath 相同，避免差异图覆盖基线",
        "visual_compare filePath must differ from baselinePath to avoid overwriting the baseline",
      ),
      true,
    );
  }
  let baselineBuffer: Buffer;
  try {
    const stats = statSync(verdict.realPath);
    if (!stats.isFile()) {
      throw new Error(
        L("BASELINE_IMAGE_DECODE_FAILED: 基线不是普通文件", "BASELINE_IMAGE_DECODE_FAILED: Baseline is not a regular file"),
      );
    }
    if (stats.size > VISUAL_COMPARE_MAX_IMAGE_BYTES) {
      throw new Error(
        L(
          `BASELINE_IMAGE_TOO_LARGE: 图片超过 ${VISUAL_COMPARE_MAX_IMAGE_BYTES} 字节上限`,
          `BASELINE_IMAGE_TOO_LARGE: Image exceeds ${VISUAL_COMPARE_MAX_IMAGE_BYTES} byte limit`,
        ),
      );
    }
    baselineBuffer = readFileSync(verdict.realPath);
    validateBitmapBuffer(baselineBuffer, "BASELINE_IMAGE");
  } catch (err) {
    return textResult(err instanceof Error ? err.message : String(err), true);
  }

  const fullPage = args.fullPage === true;
  let targetClip: ResolvedClipInfo | undefined = args.clip
    ? {
        clip: args.clip as { x: number; y: number; width: number; height: number; scale?: number },
        beyondViewport: args.captureBeyondViewport === true,
      }
    : undefined;
  let captureBeyondViewport =
    typeof args.captureBeyondViewport === "boolean" ? args.captureBeyondViewport : undefined;

  if (typeof args.uid === "number") {
    if (!h.cdpSession) {
      return textResult(
        L(
          "visual_compare 使用 uid 参数需要宿主提供 cdpSession",
          "visual_compare with uid requires host to provide cdpSession",
        ),
        true,
      );
    }
    const cdp = await h.cdpSession(ref, page);
    const probe = await resolveUidElementClip(cdp, ref, args.uid);
    if (!probe.ok || !probe.clip) {
      return textResult(
        JSON.stringify({
          errorCode: "INVALID_CLIP",
          error: L(
            `元素比对失败（uid=${args.uid}）：${probe.reason ?? "元素不可见或已卸载"}`,
            `Element compare failed (uid=${args.uid}): ${probe.reason ?? "element not visible or detached"}`,
          ),
        }),
        true,
      );
    }
    targetClip = { clip: probe.clip, beyondViewport: Boolean(probe.beyondViewport) };
    if (probe.beyondViewport && captureBeyondViewport === undefined) {
      captureBeyondViewport = true;
    }
  } else if (typeof args.selector === "string" && args.selector.trim()) {
    const probe = await resolveSelectorElementClip(page, args.selector.trim());
    if (!probe.ok || !probe.clip) {
      return textResult(
        JSON.stringify({
          errorCode: "INVALID_CLIP",
          error: L(
            `元素比对失败（selector=${args.selector.trim()}）：${probe.reason ?? "元素不可见或不存在"}`,
            `Element compare failed (selector=${args.selector.trim()}): ${probe.reason ?? "element not visible or not found"}`,
          ),
        }),
        true,
      );
    }
    targetClip = { clip: probe.clip, beyondViewport: Boolean(probe.beyondViewport) };
    if (probe.beyondViewport && captureBeyondViewport === undefined) {
      captureBeyondViewport = true;
    }
  }

  const masksInput = Array.isArray(args.mask) ? (args.mask as MaskArgItem[]) : [];
  let cssMaskRects: VisualMaskRect[] = [];
  if (masksInput.length > 0) {
    const maskRes = await resolveCssMaskRects(h, ref, page, masksInput, fullPage, targetClip);
    if (!maskRes.ok) {
      return textResult(JSON.stringify({ errorCode: "INVALID_MASK", error: maskRes.error }), true);
    }
    cssMaskRects = maskRes.rects;
  }

  const stabilize = args.stabilize === true;
  // 安全准则：稳定化绝不在 user tab 暂停 VirtualTime，仅使用可即时撤销的临时样式表。
  let stabilizedApplied = false;
  const captureOpts: ScreenshotCaptureOptions = {
    format: "png",
    ...(fullPage ? { fullPage: true } : {}),
    ...(targetClip ? { clip: targetClip.clip } : {}),
    ...(captureBeyondViewport !== undefined ? { captureBeyondViewport } : {}),
    ...(typeof args.fromSurface === "boolean" ? { fromSurface: args.fromSurface } : {}),
  };

  const pageId = h.pageIdOf?.(page);
  const builtinTargetId = ref.bucket.builtinPageMeta?.get(page)?.targetId;
  let baseline: BitmapImage;
  try {
    baseline = h.decodeImage(baselineBuffer);
  } catch (err) {
    return textResult(
      L(
        `基准图解码失败：${err instanceof Error ? err.message : String(err)}`,
        `Baseline image decode failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
      true,
    );
  }
  let current!: CapturedImageResult;
  let currentImage!: BitmapImage;
  let diag: BuiltinCaptureDiagnostics | undefined;
  let downgradeDetected = false;
  let captureErr: unknown;
  let hasCaptureErr = false;
  const attemptStartedAt = Date.now();
  try {
    if (stabilize) {
      stabilizedApplied = await applyStabilizeStyle(page);
    }
    current = await h.captureImage(ref, page, captureOpts);
    diag = freshCaptureDiag(h.captureDiagnostics?.(ref, page), attemptStartedAt);
    downgradeDetected =
      Boolean(fullPage || targetClip || captureBeyondViewport) &&
      Boolean(
        diag?.fallbackToViewportClip ||
          diag?.fullPageCompositeFailed ||
          (fullPage && diag?.fallbackMethod === "screencast"),
      );
    if (!downgradeDetected) {
      validateBitmapBuffer(current.buffer, "CURRENT_IMAGE");
      currentImage = h.decodeImage(current.buffer);
    }
  } catch (err) {
    captureErr = err;
    hasCaptureErr = true;
  } finally {
    if (stabilizedApplied) {
      await removeStabilizeStyle(page);
    }
  }
  if (hasCaptureErr) {
    const { code, message } = classifyScreenshotError(captureErr);
    const errDiag = freshCaptureDiag(h.captureDiagnostics?.(ref, page), attemptStartedAt);
    const env = await probePageEnvironment(page, { pageId, tabVisible: errDiag?.tabVisible });
    return markSkipErrorEnvProbe(
      textResult(
        JSON.stringify(
          buildScreenshotErrorPayload({
            code,
            message,
            pageId,
            targetId: builtinTargetId,
            url: typeof page.url === "function" ? page.url() : "",
            screenshotMode: classifyScreenshotMode(args, errDiag),
            fromSurface: typeof args.fromSurface === "boolean" ? args.fromSurface : undefined,
            env,
            diag: errDiag,
            captureFailed: true,
          }),
          null,
          2,
        ),
        true,
      ),
    );
  }
  if (downgradeDetected) {
    const envEarly = await probePageEnvironment(page, { pageId, tabVisible: diag?.tabVisible });
    return markSkipErrorEnvProbe(
      textResult(
        JSON.stringify(
          buildScreenshotErrorPayload({
            code: "CAPTURE_TIMEOUT",
            message: L(
              "CAPTURE_TIMEOUT: 整页或区域截图降级为视口裁剪，无法可靠作为 visual_compare 对照图",
              "CAPTURE_TIMEOUT: Full-page or clipped capture degraded to viewport clip; cannot reliably compare visually",
            ),
            pageId,
            targetId: builtinTargetId,
            url: current.pageUrl ?? (typeof page.url === "function" ? page.url() : ""),
            screenshotMode: classifyScreenshotMode(args, diag),
            fromSurface: typeof args.fromSurface === "boolean" ? args.fromSurface : undefined,
            env: envEarly,
            diag,
            captureFailed: true,
          }),
          null,
          2,
        ),
        true,
      ),
    );
  }

  const md5 = computeBufferMd5(current.buffer);
  const screenshotMode = classifyScreenshotMode(args, diag);
  const env = await probePageEnvironment(page, { pageId, tabVisible: diag?.tabVisible });
  const scaleX = targetClip
    ? currentImage.width / targetClip.clip.width
    : !fullPage && env?.innerWidth && env.innerWidth > 0
      ? currentImage.width / env.innerWidth
      : env?.devicePixelRatio && env.devicePixelRatio > 0
        ? env.devicePixelRatio
        : 1;
  const scaleY = targetClip
    ? currentImage.height / targetClip.clip.height
    : !fullPage && env?.innerHeight && env.innerHeight > 0
      ? currentImage.height / env.innerHeight
      : env?.devicePixelRatio && env.devicePixelRatio > 0
        ? env.devicePixelRatio
        : 1;

  const pixelMasks: VisualMaskRect[] | undefined =
    cssMaskRects.length > 0
      ? cssMaskRects.map((rect) => ({
          x: rect.x * scaleX,
          y: rect.y * scaleY,
          width: rect.width * scaleX,
          height: rect.height * scaleY,
        }))
      : undefined;

  const threshold = typeof args.threshold === "number" ? args.threshold : 0.1;
  const maxDiffRatio = typeof args.maxDiffRatio === "number" ? args.maxDiffRatio : 0;
  const ignoreAntialiasing = args.ignoreAntialiasing !== false;

  let comparison: VisualComparison;
  try {
    comparison = compareVisualImages(baseline, currentImage, {
      threshold,
      maxDiffRatio,
      ignoreAntialiasing,
      ...(pixelMasks ? { mask: pixelMasks } : {}),
      ...(ref.lastSnapshotBoxes ? { snapshotBoxes: ref.lastSnapshotBoxes } : {}),
      ...(targetClip ? { clipOffset: { x: targetClip.clip.x, y: targetClip.clip.y } } : {}),
      scaleX,
      scaleY,
      lang: mainLang(),
    });
  } catch (err) {
    return textResult(err instanceof Error ? err.message : String(err), true);
  }

  let diffPath: string | undefined;
  let diffBase64: string | undefined;
  if (comparison.diff && (approvedDiffPath || !comparison.matched)) {
    const encoded = h.encodePng(comparison.diff);
    if (approvedDiffPath) {
      await writeAtomic(approvedDiffPath, encoded, {
        ...(saveTarget ? { saveTarget } : {}),
        ...(saveAdmitDeps ? { admitDeps: saveAdmitDeps } : {}),
        ...(saveIsolatedRoot ? { isolatedRoot: saveIsolatedRoot } : {}),
        tmpPrefix: ".cs-vdiff",
      });
      diffPath = approvedDiffPath;
    } else {
      const base64 = encoded.toString("base64");
      if (base64.length <= h.maxInlineChars) diffBase64 = base64;
    }
  }

  const provenance =
    diag?.fallbackMethod === "screencast"
      ? "cdp-screencast"
      : (current.provenance ?? ref.lastScreenshotProvenance);
  const payload = {
    ...comparison,
    diff: undefined,
    baseline: { width: baseline.width, height: baseline.height },
    current: { width: currentImage.width, height: currentImage.height },
    threshold,
    maxDiffRatio,
    ignoreAntialiasing,
    ...(stabilize ? { stabilized: stabilizedApplied } : {}),
    ...(targetClip && (typeof args.uid === "number" || typeof args.selector === "string")
      ? { elementClip: targetClip.clip }
      : {}),
    ...(pageId ? { pageId } : {}),
    ...(builtinTargetId ? { targetId: builtinTargetId } : {}),
    md5,
    screenshotMode,
    ...(diag?.fallbackFormatUsed
      ? { fallbackFrom: diag.fallbackFormatFrom ?? "png", fallbackFormat: diag.fallbackFormatUsed }
      : {}),
    ...(diag?.fallbackToViewportClip
      ? { fallbackToViewportClip: true, fullPageCompositeFailed: true }
      : {}),
    ...(diag?.fallbackMethod ? { fallbackMethod: diag.fallbackMethod } : {}),
    ...(diag?.hostLocked ? { hostLocked: true } : {}),
    url: redactUrlForTool(current.pageUrl ?? page.url()),
    ...(current.capturedAt !== undefined ? { capturedAt: current.capturedAt } : {}),
    surface: current.surface ?? ref.lastScreenshotSurface ?? "unknown",
    ...(provenance ? { provenance } : {}),
    envProbeTiming: "after",
    ...(env ? { env } : {}),
    ...(env?.zeroViewport || (env?.readyState && env.readyState !== "complete")
      ? {
          evidenceWarnings: [
            L(
              "页面视口为 0 或尚未完成加载，当前视觉差异不能直接归因为产品缺陷",
              "Page viewport is 0 or document load is incomplete; visual differences cannot be attributed to a UI defect yet",
            ),
          ],
        }
      : {}),
    ...(diffPath ? { diffPath } : {}),
    ...(approvedDiffPath && comparison.matched
      ? {
          diffPathSkipped: L(
            "matched：本次未生成差异图，既有文件未改动",
            "matched: no diff image generated; existing file unchanged",
          ),
        }
      : {}),
    ...(comparison.diff && !diffPath && !diffBase64 && !comparison.matched
      ? {
          diffOmitted: L(
            "diff 图片超过内联预算，请传 filePath 保存差异图",
            "Diff image exceeded inline budget; pass filePath to save it to disk",
          ),
        }
      : {}),
    interpretation: comparison.matched
      ? L("当前页面与基线在阈值内一致", "Current page matches baseline within threshold")
      : comparison.status === "dimension-mismatch"
        ? L(
            "基线与当前图尺寸不同，未做拉伸或伪造像素对齐",
            "Baseline and current images have different dimensions; no stretching or synthetic alignment performed",
          )
        : L(
            "存在视觉差异；红色像素为差异位置，可结合 diffRegions 定位到对应 UI 元素",
            "Visual differences detected; red pixels highlight diffs—use diffRegions to locate matching UI elements",
          ),
  };
  const text = JSON.stringify(payload, null, 2);
  if (diffBase64) {
    return {
      content: [
        { type: "image", data: diffBase64, mimeType: "image/png" },
        { type: "text", text },
      ],
    };
  }
  return textResult(text);
}
