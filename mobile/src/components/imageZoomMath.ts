/**
 * imageZoomMath — 移动端图片双指缩放 / 双击 / 平移手势的共享纯几何数学。
 *
 * Lightbox（全屏灯箱）与 InlineImageZoom（文件预览抽屉内联画布）共用本模块，
 * 保证双指锚点缩放、高分辨率自适应倍率上限、边界夹紧与阻尼手感完全一致。
 */

export interface ImageTransform {
  scale: number;
  x: number;
  y: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export const INITIAL_IMAGE_TRANSFORM: ImageTransform = { scale: 1, x: 0, y: 0 };
export const IMAGE_MIN_SCALE = 1;
/** 小图 / 未测量尺寸时的保底最大倍率。 */
export const IMAGE_DEFAULT_MAX_SCALE = 6;
/** 超高分辨率大图（如 2×2 四格代码对比图）允许放大的硬上限。 */
export const IMAGE_HARD_MAX_SCALE = 12;
/** 双击快速放大倍率（对齐契约 55）。 */
export const IMAGE_DOUBLE_TAP_SCALE = 2.5;
/** 判定已处于放大态的阈值（避开浮点抖动）。 */
export const IMAGE_ZOOMED_THRESHOLD = 1.05;
/** 弹性超拉时默认边界阻尼系数。 */
export const IMAGE_EDGE_DAMPING = 0.35;
/** 手机端 fs.read 内联图片上限（与 src/main/remote/remoteFs.ts IMAGE_INLINE_MAX_BYTES 同值）。 */
export const MOBILE_IMAGE_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

/**
 * 按图片自然分辨率与 1× 基准渲染尺寸（支持宽高双轴，规避极窄竖图 clientWidth 舍入误差）
 * 动态推导最大缩放倍率：
 * - 普通图保底 6×（避免小图放大成马赛克）；
 * - 高分辨率宽图/多格对比图/长图最高放宽至 12×，确保能超过 1:1 原像素清晰看清细字。
 */
export function computeImageMaxScale(
  naturalWidth: number,
  baseWidth: number,
  naturalHeight = 0,
  baseHeight = 0,
): number {
  const ratioW =
    Number.isFinite(naturalWidth) && naturalWidth > 0 && Number.isFinite(baseWidth) && baseWidth > 0
      ? naturalWidth / baseWidth
      : 0;
  const ratioH =
    Number.isFinite(naturalHeight) && naturalHeight > 0 && Number.isFinite(baseHeight) && baseHeight > 0
      ? naturalHeight / baseHeight
      : 0;
  const nativeRatio = Math.max(ratioW, ratioH);
  if (nativeRatio <= 0) return IMAGE_DEFAULT_MAX_SCALE;
  return Math.max(IMAGE_DEFAULT_MAX_SCALE, Math.min(IMAGE_HARD_MAX_SCALE, nativeRatio * 2.5));
}

/** 计算给定倍率下的平移边界：仅在缩放后超出视口的轴放开平移并叠加安全区富余，未溢出轴锁 0 居中。 */
export function computeImagePanBounds(
  viewW: number,
  viewH: number,
  baseW: number,
  baseH: number,
  scale: number,
  padX = 10,
  padY = 20,
): { maxX: number; maxY: number } {
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const overflowX = baseW * safeScale - viewW;
  const overflowY = baseH * safeScale - viewH;
  return {
    maxX: overflowX > 0 ? overflowX / 2 + padX : 0,
    maxY: overflowY > 0 ? overflowY / 2 + padY : 0,
  };
}

/** 将平移坐标夹紧回允许区间。 */
export function clampImagePan(
  x: number,
  y: number,
  bounds: { maxX: number; maxY: number },
): Point2D {
  const sx = Number.isFinite(x) ? x : 0;
  const sy = Number.isFinite(y) ? y : 0;
  return {
    x: Math.max(-bounds.maxX, Math.min(bounds.maxX, sx)) || 0,
    y: Math.max(-bounds.maxY, Math.min(bounds.maxY, sy)) || 0,
  };
}

/** 越界单轴施加弹性阻尼，用于放大态单指拖拽贴边手感。 */
export function dampOutOfBounds(value: number, limit: number, damping = IMAGE_EDGE_DAMPING): number {
  if (!Number.isFinite(value)) return 0;
  if (value > limit) return limit + (value - limit) * damping;
  if (value < -limit) return -limit + (value + limit) * damping;
  return value;
}

/**
 * 双指捏合以中点为锚点的每帧变换：
 * 过程中允许短暂超出 [1, maxScale] 弹性区间，松手后由调用方弹性回弹夹紧。
 */
export function computePinchTransform(
  start: ImageTransform,
  d0: number,
  c0: Point2D,
  d1: number,
  c1: Point2D,
  center: Point2D,
  maxScale: number,
): ImageTransform {
  const ratio = d1 / Math.max(10, d0);
  const safeMax = Number.isFinite(maxScale) && maxScale >= IMAGE_MIN_SCALE ? maxScale : IMAGE_DEFAULT_MAX_SCALE;
  const elasticMax = Math.max(safeMax * 1.25, safeMax + 1);
  const newScale = Math.max(0.75, Math.min(elasticMax, start.scale * ratio));
  const k = newScale / Math.max(0.01, start.scale);
  return {
    scale: newScale,
    x: c1.x - center.x - (c0.x - center.x - start.x) * k,
    y: c1.y - center.y - (c0.y - center.y - start.y) * k,
  };
}

/** 双击以触点为锚点计算目标缩放位置（由调用方随后 clampImagePan）。 */
export function computeDoubleTapTransform(
  tapPoint: Point2D,
  center: Point2D,
  targetScale = IMAGE_DOUBLE_TAP_SCALE,
): ImageTransform {
  return {
    scale: targetScale,
    x: -(tapPoint.x - center.x) * (targetScale - 1) || 0,
    y: -(tapPoint.y - center.y) * (targetScale - 1) || 0,
  };
}

/** 格式化缩放倍率胶囊文案（如 `2.5×`）。 */
export function formatZoomBadge(scale: number): string {
  if (!Number.isFinite(scale) || scale <= 0) return '1.0×';
  return `${scale.toFixed(1)}×`;
}
