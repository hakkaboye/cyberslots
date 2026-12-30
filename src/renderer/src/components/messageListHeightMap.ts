/**
 * messageListHeightMap — 顶层渲染项实测高度表与活跃选区保护区间计算。
 *
 * 解决问题：
 *  1. 静态 64px/项 + 4800px 封顶估算在万条会话双向回收时会导致滚动条比例严重失真；
 *     记录每个已挂顶层渲染项的真实 `offsetHeight`（按会话实例封装在类内部，遵守 P7），
 *     占位块高度对已测项累加真实高度、对未测项按会话均值估算；无任何实测数据时回落
 *     原有 `placeholderHeightPx`（保冷启动/jsdom 行为兼容）。
 *  2. 双向回收卸载前扫描当前非折叠 `window.getSelection()`，凡与激活选区相交的可见项
 *     纳入受保护区间 `[minIdx, maxIdx]`，严禁把用户正在选中的 DOM 节点卸载。
 */

import type { RenderItemOf, StreamMsg } from '@shared/turnFold';
import { placeholderHeightPx, PROGRESSIVE_PLACEHOLDER_ITEM_PX } from './messageListMountWindow';

const MAX_MEASURED_ENTRIES = 2048;
const MIN_AVG_HEIGHT_PX = 32;
const MAX_AVG_HEIGHT_PX = 240;
/** 高度更新滞回阈值（px），防止亚像素或微小样式抖动反复触发 ResizeObserver 震荡。 */
export const HEIGHT_MEASURE_HYSTERESIS_PX = 2;

export function renderItemHeightKey<T extends StreamMsg>(it: RenderItemOf<T>): string {
  if (it.type === 'msg') return `m:${it.msg.id}`;
  if (it.type === 'tools') return `t:${it.id}`;
  return `w:${it.key}`;
}

export class MeasuredHeightIndex {
  private readonly entries = new Map<string, number>();
  private totalHeight = 0;

  get size(): number {
    return this.entries.size;
  }

  record(key: string, heightPx: number): boolean {
    if (!Number.isFinite(heightPx) || heightPx <= 0) return false;
    const rounded = Math.round(heightPx);
    const prev = this.entries.get(key);
    if (prev !== undefined) {
      if (Math.abs(prev - rounded) < HEIGHT_MEASURE_HYSTERESIS_PX) return false;
      this.totalHeight += rounded - prev;
      this.entries.delete(key);
      this.entries.set(key, rounded);
      return true;
    }
    this.entries.set(key, rounded);
    this.totalHeight += rounded;
    if (this.entries.size > MAX_MEASURED_ENTRIES) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        const oldestVal = this.entries.get(oldestKey) ?? 0;
        this.entries.delete(oldestKey);
        this.totalHeight -= oldestVal;
      }
    }
    return true;
  }

  averageHeight(): number {
    if (this.entries.size === 0) return PROGRESSIVE_PLACEHOLDER_ITEM_PX;
    const avg = this.totalHeight / this.entries.size;
    return Math.max(MIN_AVG_HEIGHT_PX, Math.min(MAX_AVG_HEIGHT_PX, Math.round(avg)));
  }

  /**
   * 估算 `[start, end)` 隐藏区间的像素高度：
   *  - 无任何实测数据时回落 `placeholderHeightPx(end - start)`（兼容冷态/测试环境）；
   *  - 有实测数据时对已测项精确累加、对未测项按会话平均高度估算（解除 4800px 封顶）。
   */
  estimateRangePx<T extends StreamMsg>(items: readonly RenderItemOf<T>[], start: number, end: number): number {
    const count = Math.max(0, end - start);
    if (count === 0) return 0;
    if (this.entries.size === 0) return placeholderHeightPx(count);
    const avg = this.averageHeight();
    let sum = 0;
    for (let i = start; i < end; i += 1) {
      const it = items[i];
      if (!it) continue;
      const measured = this.entries.get(renderItemHeightKey(it));
      sum += measured ?? avg;
    }
    return Math.round(sum);
  }

  clear(): void {
    this.entries.clear();
    this.totalHeight = 0;
  }
}

export interface ProtectedIndexRange {
  readonly min: number;
  readonly max: number;
}

/**
 * 若滚动容器内存在非折叠原生文字选区，返回与选区相交的渲染项下标包络 `[min, max]`；
 * 双向回收严禁卸载该区间内的节点，防止跨项选择被中途截断。
 */
export function getSelectionProtectedItemRange(
  scroller: HTMLElement | null,
  effectiveStart: number,
  visibleCount: number,
): ProtectedIndexRange | null {
  if (!scroller || visibleCount <= 0 || typeof window === 'undefined' || typeof window.getSelection !== 'function') {
    return null;
  }
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  let range: Range;
  try {
    range = sel.getRangeAt(0);
  } catch {
    return null;
  }
  const container = range.commonAncestorContainer;
  if (!container || (!scroller.contains(container) && !container.contains(scroller))) {
    return null;
  }
  const content = scroller.firstElementChild;
  if (!content) return null;
  let min = Number.POSITIVE_INFINITY;
  let max = -1;
  let itemOffset = 0;
  const children = content.children;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i] as HTMLElement;
    if (!child.hasAttribute('data-msg-id') && !child.hasAttribute('data-worked-group') && !child.hasAttribute('data-tool-group')) {
      continue;
    }
    const idx = effectiveStart + itemOffset;
    itemOffset += 1;
    let intersects = false;
    try {
      intersects = typeof range.intersectsNode === 'function' ? range.intersectsNode(child) : child.contains(container);
    } catch {
      intersects = false;
    }
    if (intersects) {
      if (idx < min) min = idx;
      if (idx > max) max = idx;
    }
  }
  return max >= min ? { min, max } : null;
}

/** 计算尾挂态顶部有界回收的最小保护下标（合并文字选区、搜索高亮与非贴底视口首项）。 */
export function computeTailEvictProtectedMin(input: {
  scroller: HTMLElement | null;
  content: HTMLElement | null;
  effectiveStart: number;
  effectiveEnd: number;
  atBottom: boolean;
  highlightIndex: number;
}): number | undefined {
  const { scroller, content, effectiveStart, effectiveEnd, atBottom, highlightIndex } = input;
  const selRange = getSelectionProtectedItemRange(scroller, effectiveStart, effectiveEnd - effectiveStart);
  let viewportFirstIdx: number | undefined;
  if (!atBottom && scroller && content) {
    const rootTop = scroller.getBoundingClientRect().top;
    const children = content.children;
    let itemCursor = 0;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i] as HTMLElement;
      if (
        !child.hasAttribute('data-msg-id') &&
        !child.hasAttribute('data-worked-group') &&
        !child.hasAttribute('data-tool-group')
      ) {
        continue;
      }
      if (child.getBoundingClientRect().bottom > rootTop) {
        // 留 4 项视口上方缓冲，避免非贴底浏览时把刚滚过顶缘的项回收走。
        viewportFirstIdx = Math.max(0, effectiveStart + itemCursor - 4);
        break;
      }
      itemCursor += 1;
    }
  }
  const mins = [
    selRange?.min,
    highlightIndex >= 0 ? highlightIndex : undefined,
    viewportFirstIdx,
  ].filter((v): v is number => v !== undefined && v >= 0);
  return mins.length > 0 ? Math.min(...mins) : undefined;
}
