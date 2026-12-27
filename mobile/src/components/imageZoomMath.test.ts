import { describe, expect, it } from 'vitest';

import {
  clampImagePan,
  computeDoubleTapTransform,
  computeImageMaxScale,
  computeImagePanBounds,
  computePinchTransform,
  dampOutOfBounds,
  formatZoomBadge,
  IMAGE_DEFAULT_MAX_SCALE,
  IMAGE_HARD_MAX_SCALE,
} from './imageZoomMath';

describe('imageZoomMath', () => {
  it('小图/无效尺寸保底 6x，高分辨率多格图自适应放宽至 12x', () => {
    expect(computeImageMaxScale(0, 375)).toBe(IMAGE_DEFAULT_MAX_SCALE);
    expect(computeImageMaxScale(NaN, 375)).toBe(IMAGE_DEFAULT_MAX_SCALE);
    expect(computeImageMaxScale(400, 375)).toBe(IMAGE_DEFAULT_MAX_SCALE);
    // 1200px 宽图渲染在 375px 视口：nativeRatio = 3.2 -> 3.2 * 2.5 = 8x
    expect(computeImageMaxScale(1200, 375)).toBeCloseTo(8, 2);
    // 2400px 四格代码图渲染在 375px 视口：封顶 12x
    expect(computeImageMaxScale(2400, 375)).toBe(IMAGE_HARD_MAX_SCALE);
    // 极窄竖长图按双轴最大比推导（宽度比小但高度自然比高）
    expect(computeImageMaxScale(200, 100, 3200, 800)).toBeCloseTo(10, 2);
  });

  it('双指捏合保持中点锚定，并支持超过旧 4x 上限', () => {
    const res = computePinchTransform(
      { scale: 1, x: 0, y: 0 },
      100,
      { x: 200, y: 300 },
      600,
      { x: 200, y: 300 },
      { x: 187.5, y: 333.5 },
      12,
    );
    expect(res.scale).toBeCloseTo(6, 3);
    // 锚点相对中心偏右 12.5px -> 放大 6x 后需向左补偿 12.5 * 5 = -62.5px
    expect(res.x).toBeCloseTo(-62.5, 2);
    // 锚点相对中心偏上 33.5px -> 放大 6x 后需向下补偿 33.5 * 5 = +167.5px
    expect(res.y).toBeCloseTo(167.5, 2);
  });

  it('平移边界仅对溢出轴放开，未溢出轴锁 0 居中', () => {
    const bounds = computeImagePanBounds(375, 667, 375, 250, 2, 10, 20);
    expect(bounds.maxX).toBeCloseTo((750 - 375) / 2 + 10, 2);
    expect(bounds.maxY).toBe(0);

    // 缩放后两轴均未超出视口（300*1.2=360 <= 375，200*1.2=240 <= 667）：不可偏离中心
    expect(computeImagePanBounds(375, 667, 300, 200, 1.2, 10, 20)).toEqual({ maxX: 0, maxY: 0 });

    expect(clampImagePan(500, -100, bounds)).toEqual({ x: bounds.maxX, y: 0 });
    expect(dampOutOfBounds(110, 100, 0.35)).toBeCloseTo(103.5, 2);
    expect(dampOutOfBounds(-120, 100, 0.35)).toBeCloseTo(-107, 2);
    expect(dampOutOfBounds(50, 100, 0.35)).toBe(50);

    const dt = computeDoubleTapTransform({ x: 287.5, y: 333.5 }, { x: 187.5, y: 333.5 }, 2.5);
    expect(dt).toEqual({ scale: 2.5, x: -150, y: 0 });
    expect(formatZoomBadge(2.5)).toBe('2.5×');
    expect(formatZoomBadge(NaN)).toBe('1.0×');
  });
});
