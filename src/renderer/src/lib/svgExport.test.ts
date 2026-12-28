// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildExportFilename, createCanvasTextMeasurer, downloadBlob, svgToPngBlob } from './svgExport';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('buildExportFilename', () => {
  it('formats timestamped safe filenames and strips forbidden characters', () => {
    const fixed = new Date(2026, 11, 28, 9, 5);
    const name = buildExportFilename('重构: a/b*c? "Plan"', 'png', 'cyberslots-race', fixed);
    expect(name).toBe('cyberslots-race-重构_-a_b_c_-_Plan_-20261228-0905.png');

    const empty = buildExportFilename('   ', 'md', 'cyberslots-race', fixed);
    expect(empty).toBe('cyberslots-race-20261228-0905.md');
  });
});

describe('svgToPngBlob', () => {
  it('rejects empty markup, non-positive dimensions, or invalid scale', async () => {
    await expect(svgToPngBlob('', 880, 500)).rejects.toThrow();
    await expect(svgToPngBlob('<svg/>', 0, 500)).rejects.toThrow();
    await expect(svgToPngBlob('<svg/>', 880, 500, 0)).rejects.toThrow();
    await expect(svgToPngBlob('<svg/>', 880, 500, Number.NaN)).rejects.toThrow();
  });

  it('rasterizes SVG at 2x scale, zeros canvas backing store, and always revokes the object URL', async () => {
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-svg');
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const drawImage = vi.fn();
    const scale = vi.fn();
    const fakeBlob = new Blob(['png-bytes'], { type: 'image/png' });
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage, scale }),
      toBlob: (cb: (b: Blob | null) => void) => cb(fakeBlob),
    };
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag === 'canvas') return fakeCanvas as unknown as HTMLCanvasElement;
      return origCreate(tag);
    }) as typeof document.createElement);

    const OrigImage = globalThis.Image;
    globalThis.Image = function MockImage(this: { onload?: () => void; src?: string }) {
      Object.defineProperty(this, 'src', {
        set: () => {
          queueMicrotask(() => this.onload?.());
        },
      });
    } as unknown as typeof Image;

    try {
      const out = await svgToPngBlob('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 880, 600, 2);
      expect(out).toBe(fakeBlob);
      expect(scale).toHaveBeenCalledWith(2, 2);
      expect(drawImage).toHaveBeenCalledTimes(1);
      // 导出后主动归零释放 GPU 缓冲
      expect(fakeCanvas.width).toBe(0);
      expect(fakeCanvas.height).toBe(0);
      expect(createUrl).toHaveBeenCalledTimes(1);
      expect(revokeUrl).toHaveBeenCalledWith('blob:mock-svg');
    } finally {
      globalThis.Image = OrigImage;
    }
  });

  it('revokes temporary object URL even when image decoding or toBlob fails', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:err-svg');
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const OrigImage = globalThis.Image;
    globalThis.Image = function FailImage(this: { onerror?: () => void; src?: string }) {
      Object.defineProperty(this, 'src', {
        set: () => {
          queueMicrotask(() => this.onerror?.());
        },
      });
    } as unknown as typeof Image;

    try {
      await expect(svgToPngBlob('<svg/>', 400, 300)).rejects.toThrow('Failed to decode SVG image');
      expect(revokeUrl).toHaveBeenCalledWith('blob:err-svg');
    } finally {
      globalThis.Image = OrigImage;
    }
  });
});

describe('downloadBlob & createCanvasTextMeasurer', () => {
  it('triggers anchor download and revokes object URL after 5s delay', () => {
    vi.useFakeTimers();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:dl-1');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    downloadBlob(new Blob(['hello'], { type: 'text/plain' }), 'report.md');
    expect(click).toHaveBeenCalledTimes(1);
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5000);
    expect(revoke).toHaveBeenCalledWith('blob:dl-1');
  });

  it('returns undefined in jsdom and uses Canvas 2D measureText in non-jsdom browsers', () => {
    // jsdom 默认 UA 下跳过未实现 getContext
    expect(createCanvasTextMeasurer()).toBeUndefined();

    const origUa = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', { value: 'Chrome/134.0', configurable: true });
    const measureText = vi.fn((t: string) => ({ width: t.length * 8 }));
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag === 'canvas') {
        return { getContext: () => ({ font: '', measureText }) } as unknown as HTMLCanvasElement;
      }
      return origCreate(tag);
    }) as typeof document.createElement);

    try {
      const measurer = createCanvasTextMeasurer();
      expect(measurer).toBeTypeOf('function');
      expect(measurer!('Hello', 12, 600, true)).toBe(40);
      expect(measureText).toHaveBeenCalledWith('Hello');
    } finally {
      Object.defineProperty(navigator, 'userAgent', { value: origUa, configurable: true });
    }
  });
});
