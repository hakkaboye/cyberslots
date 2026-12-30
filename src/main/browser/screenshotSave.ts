/**
 * screenshotSave —— `take_screenshot` 落盘编码转换与证据封装叶子（从 screenshotTool.ts 拆出以解除分支悬崖）。
 *
 * 所有磁盘写盘均委托 `artifactBroker.ts` `writeAtomic`（零同步 fs / 零本地写原语，B5 合规）。
 */

import { extname } from "node:path";

import { pathBaseName } from "@shared/remote";
import type { Page } from "playwright-core";

import { L } from "../i18n";
import type { SaveTargetLike } from "../infra/approvalGate";
import type { BuiltinCaptureDiagnostics } from "../util/captureSurfacePolicy";
import { writeAtomic, type SavePathDeps } from "./artifactBroker";
import { markSkipErrorEnvProbe, type PageEnvironment } from "./pageEnvironment";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import type { CapturedImageResult, ScreenshotFormat } from "./screenshot";
import {
  buildScreenshotErrorPayload,
  computeBufferMd5,
  type ScreenshotMode,
} from "./screenshotProvenance";
import { textResult, type PageToolResult } from "./toolResult";

export interface ScreenshotSaveCodec {
  decodeImage?: (buf: Buffer) => { width: number; height: number; bitmap?: Uint8Array; data?: Uint8Array };
  encodePng?: (img: { width: number; height: number; bitmap: Buffer }) => Buffer;
  isCurrent: (ref: PageRuntimeSession, page: Page) => boolean;
}

export interface SaveScreenshotToFileParams {
  h: ScreenshotSaveCodec;
  ref: PageRuntimeSession;
  page: Page;
  args: Record<string, unknown>;
  approvedSavePath: string;
  saveTarget?: SaveTargetLike;
  admitDeps?: SavePathDeps;
  isolatedRoot?: string;
  captured: CapturedImageResult;
  md5: string;
  captureMd5: string;
  captureFormat: ScreenshotFormat;
  targetKey: string;
  beforePageId?: string;
  builtinTargetId?: string;
  capturedUrl: string;
  capturedAt: number;
  screenshotMode: ScreenshotMode;
  env?: PageEnvironment;
  diag?: BuiltinCaptureDiagnostics;
  fullPage: boolean;
  clip?: unknown;
  captureBeyondViewport?: boolean;
  downgradedToViewport: boolean;
  clipCoordHint: string;
  fallbackWarnPrefix: string;
  extraBlock: string;
  buildEvidence: (hash: string) => string;
  buildStructuredEvidence: (opts: {
    md5: string;
    delivery: "file" | "spill" | "inline";
    size: number;
    format: ScreenshotFormat;
    filePath?: string;
    artifactId?: string;
  }) => Record<string, unknown>;
}

/** 校验目标扩展名与编码格式一致（必要时 PNG 无损转码），并经 ArtifactBroker.writeAtomic 安全落盘。 */
export async function saveScreenshotToFile(
  p: SaveScreenshotToFileParams,
): Promise<PageToolResult> {
  const { h, ref, page, args, approvedSavePath, captured } = p;
  let writeBuf = captured.buffer;
  let writeFormat = captured.format;
  let writeBase64 = captured.base64;

  const ext = extname(approvedSavePath).toLowerCase();
  const expectedExtFormat: ScreenshotFormat | undefined =
    ext === ".png" ? "png" : ext === ".jpg" || ext === ".jpeg" ? "jpeg" : ext === ".webp" ? "webp" : undefined;

  if (expectedExtFormat && expectedExtFormat !== writeFormat) {
    let converted = false;
    if (expectedExtFormat === "png" && h.decodeImage && h.encodePng) {
      try {
        const decoded = h.decodeImage(writeBuf);
        const rawPixels = decoded.bitmap ?? decoded.data;
        if (decoded.width > 0 && decoded.height > 0 && rawPixels) {
          const bitmapBuf = Buffer.isBuffer(rawPixels)
            ? rawPixels
            : Buffer.from(rawPixels.buffer, rawPixels.byteOffset, rawPixels.byteLength);
          const pngBuf = h.encodePng({ width: decoded.width, height: decoded.height, bitmap: bitmapBuf });
          if (pngBuf.byteLength > 0) {
            writeBuf = pngBuf;
            writeFormat = "png";
            writeBase64 = pngBuf.toString("base64");
            converted = true;
          }
        }
      } catch {
        converted = false;
      }
    }
    if (!converted) {
      return markSkipErrorEnvProbe(
        textResult(
          JSON.stringify(
            buildScreenshotErrorPayload({
              code: "SCREENSHOT_FAILED",
              message: L(
                `保存路径扩展名 (${ext}) 与实际截图编码格式 (${writeFormat}) 不匹配且无法无损转换，已拒绝写入错位文件`,
                `Save path extension (${ext}) does not match actual screenshot format (${writeFormat}) and conversion failed; refused to write mismatched file`,
              ),
              pageId: p.beforePageId,
              targetId: p.builtinTargetId,
              url: p.capturedUrl,
              screenshotMode: p.screenshotMode,
              env: p.env,
              diag: p.diag,
            }),
          ),
          true,
        ),
      );
    }
  }

  const finalMd5 = writeFormat !== captured.format ? computeBufferMd5(writeBuf) : p.md5;
  await writeAtomic(approvedSavePath, writeBuf, {
    ...(p.saveTarget ? { saveTarget: p.saveTarget } : {}),
    ...(p.admitDeps ? { admitDeps: p.admitDeps } : {}),
    ...(p.isolatedRoot ? { isolatedRoot: p.isolatedRoot } : {}),
    tmpPrefix: ".cs-shot",
  });

  ref.lastScreenshotProvenanceRecord = {
    targetKey: p.targetKey,
    // 保留原始采集帧的 md5 与 format，避免缩放或转存 .png/.webp 后下次采得原始帧无法命中 stale 判定
    md5: p.captureMd5,
    domSignature: p.env?.domSignature,
    domSignatureComplete: p.env?.domSignatureComplete,
    domSignatureTruncated: p.env?.domSignatureTruncated,
    screenshotMode: p.screenshotMode,
    format: p.captureFormat,
    url: p.capturedUrl,
    capturedAt: p.capturedAt,
  };

  if (
    h.isCurrent(ref, page) &&
    writeFormat === "jpeg" &&
    !p.clip &&
    !p.fullPage &&
    !p.captureBeyondViewport
  ) {
    ref.screenshot = `data:image/jpeg;base64,${writeBase64}`;
    ref.screenshotUrl = page.url();
    ref.screenshotAt = Date.now();
  }

  const sc = ref.shotScale;
  const regionZh = p.downgradedToViewport
    ? "视口降级"
    : typeof args.uid === "number"
      ? `元素 uid=${args.uid}`
      : p.fullPage
        ? "整页"
        : "区域";
  const regionEn = p.downgradedToViewport
    ? "viewport fallback"
    : typeof args.uid === "number"
      ? `element uid=${args.uid}`
      : p.fullPage
        ? "full-page"
        : "region";
  const note =
    typeof args.uid === "number" || p.fullPage || p.clip || p.captureBeyondViewport
      ? L(
          `[screenshot] 已保存${regionZh}截图 [${writeFormat}, ${writeBuf.byteLength} bytes] 至 ${approvedSavePath}（${p.clipCoordHint}）。`,
          `[screenshot] Saved ${regionEn} screenshot [${writeFormat}, ${writeBuf.byteLength} bytes] to ${approvedSavePath} (${p.clipCoordHint}).`,
        )
      : sc
        ? L(
            `[screenshot] 已保存截图 [${writeFormat}, ${writeBuf.byteLength} bytes] 至 ${approvedSavePath}（像素 ${sc.shotW}x${sc.shotH}，CSS 视口 ${sc.cssW}x${sc.cssH}）。`,
            `[screenshot] Saved screenshot [${writeFormat}, ${writeBuf.byteLength} bytes] to ${approvedSavePath} (${sc.shotW}x${sc.shotH} px, CSS viewport ${sc.cssW}x${sc.cssH}).`,
          )
        : L(
            `[screenshot] 已保存截图 [${writeFormat}, ${writeBuf.byteLength} bytes] 至 ${approvedSavePath}`,
            `[screenshot] Saved screenshot [${writeFormat}, ${writeBuf.byteLength} bytes] to ${approvedSavePath}`,
          );
  const savedEvidence = p.buildStructuredEvidence({
    md5: finalMd5,
    delivery: "file",
    size: writeBuf.byteLength,
    format: writeFormat,
    filePath: approvedSavePath,
    artifactId: pathBaseName(approvedSavePath),
  });
  return textResult(
    `${p.fallbackWarnPrefix}${note}\n${p.buildEvidence(finalMd5)}${p.extraBlock}\n[screenshotEvidence] ${JSON.stringify(savedEvidence)}`,
  );
}
