/**
 * svgExport — 渲染层通用的矢量 SVG 测宽、高清 PNG 光栅化与文件下载工具。
 *
 * 设计要点：
 *  - 字体栈直接复用 `@shared/svgTextLayout` 的 `SVG_FONT_SANS` / `SVG_FONT_MONO`，与 SVG 渲染唯一同源；
 *  - `createCanvasTextMeasurer`：非 Canvas 环境或 jsdom 下优雅返回 `undefined` 回落估算器；
 *  - `svgToPngBlob`：校验 `scale` 合法性、按 2× Retina 渲染至离屏 Canvas、产出后立即清空画布释放显存，
 *    对象 URL 在 `finally` 中严格回收；
 *  - `downloadBlob` & `buildExportFilename`：复用 `@shared/dates#two` 与 `@shared/text#cutText`。
 */

import { two } from '@shared/dates';
import { SVG_FONT_MONO, SVG_FONT_SANS, type SvgTextMeasureFn } from '@shared/svgTextLayout';
import { cutText } from '@shared/text';

/** 创建浏览器真实字体测宽回调；无 Canvas 2D 能力或 jsdom 环境下优雅返回 `undefined`（自动回落纯估算）。 */
export function createCanvasTextMeasurer(): SvgTextMeasureFn | undefined {
  if (typeof document === 'undefined') return undefined;
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return undefined;
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    const canvas = document.createElement('canvas');
    ctx = canvas.getContext('2d');
  } catch {
    ctx = null;
  }
  if (!ctx || typeof ctx.measureText !== 'function') return undefined;
  const activeCtx = ctx;
  return (text: string, fontSize: number, fontWeight = 400, mono = false): number => {
    activeCtx.font = `${fontWeight} ${fontSize}px ${mono ? SVG_FONT_MONO : SVG_FONT_SANS}`;
    return activeCtx.measureText(text).width;
  };
}

/** 将自包含 SVG 字符串以指定倍率（默认 2×）光栅化为 PNG Blob。 */
export async function svgToPngBlob(
  svgMarkup: string,
  width: number,
  height: number,
  scale = 2,
): Promise<Blob> {
  if (
    !svgMarkup.trim() ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(scale) ||
    width <= 0 ||
    height <= 0 ||
    scale <= 0
  ) {
    throw new Error('Invalid SVG dimensions, scale, or empty markup');
  }
  const svgBlob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(svgBlob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode SVG image'));
      el.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, width, height);
    const pngBlob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((blob) => resolve(blob), 'image/png');
    });
    // 立即归零画布尺寸释放 GPU/位图缓冲
    canvas.width = 0;
    canvas.height = 0;
    if (!pngBlob) throw new Error('Failed to encode PNG blob');
    return pngBlob;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 触发浏览器 Blob 文件下载并在延迟后安全释放对象 URL（5s 兜底，避免慢磁盘下载被提前撤销）。 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** 生成带本地时间戳的安全导出文件名（复用 `@shared/dates#two` 与 `@shared/text#cutText`）。 */
export function buildExportFilename(
  title: string,
  ext: 'png' | 'md' | 'svg',
  prefix = 'cyberslots-race',
  now = new Date(),
): string {
  const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}`;
  const cleaned = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '');
  const slug = cutText(cleaned, 48).replace(/^-+|-+$/g, '');
  return slug ? `${prefix}-${slug}-${stamp}.${ext}` : `${prefix}-${stamp}.${ext}`;
}
