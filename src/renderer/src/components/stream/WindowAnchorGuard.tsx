/**
 * WindowAnchorGuard — 覆盖全渐进挂载宿主（main / sidechat / mission-zoom）的同帧单事务锚点守卫。
 *
 * 与仅监控 `messages` 前插的 `PrependAnchorGuard` 不同，本守卫同时捕获：
 *  1. 向上渐进补挂导致顶部占位缩减 + 新前缀节点插入；
 *  2. 向下滚动触发双向回收导致的顶部节点卸载 + 顶部占位增高。
 * 在 React 提交 DOM 前（`getSnapshotBeforeUpdate`）抓拍视口内最上方仍存活消息行位置，
 * 提交后同帧（`componentDidUpdate`）按实测位移补偿 `scrollTop` 并同步 `useStickToBottom` 基准，
 * 根除双向窗口滑动时的阅读跳变。
 */

import { Component, type ReactNode, type RefObject } from 'react';
import {
  applyPrependSnapshot,
  capturePrependSnapshot,
  type PrependSnapshot,
} from '../mission/prependScrollAnchor';

export interface WindowAnchorGuardProps {
  enabled: boolean;
  sessionId: string;
  /** 窗口起点下标：仅当同会话非重置状态下 `windowStart` 变化（前插或顶部回收）时触发单帧锚点补偿。 */
  windowStart: number;
  /** 本帧是否处于会话重置/搜索或跳转重定位（重定位由调用方主动滚动，禁止锚点反向拉回）。 */
  skipCompensation: boolean;
  /** 贴底跟随态交给 useStickToBottom 写底，不做离底锚点补偿。 */
  atBottom: boolean;
  scrollRef: RefObject<HTMLDivElement>;
  contentRef: RefObject<HTMLDivElement>;
  onAfterShift?: (wasNotScrollable: boolean) => void;
  children: ReactNode;
}

export class WindowAnchorGuard extends Component<WindowAnchorGuardProps> {
  override getSnapshotBeforeUpdate(prevProps: WindowAnchorGuardProps): PrependSnapshot | null {
    if (
      !this.props.enabled ||
      this.props.skipCompensation ||
      this.props.atBottom ||
      prevProps.sessionId !== this.props.sessionId ||
      prevProps.windowStart === this.props.windowStart
    ) {
      return null;
    }
    return capturePrependSnapshot(this.props.scrollRef.current, this.props.contentRef.current);
  }

  override componentDidUpdate(
    _prevProps: WindowAnchorGuardProps,
    _prevState: unknown,
    snapshot: PrependSnapshot | null,
  ): void {
    if (!snapshot) return;
    const el = this.props.scrollRef.current;
    const beforeTop = el?.scrollTop ?? 0;
    const result = applyPrependSnapshot(
      el,
      this.props.contentRef.current,
      snapshot,
    );
    const afterTop = el?.scrollTop ?? 0;
    if (result.applied && Math.abs(afterTop - beforeTop) >= 0.5) {
      this.props.onAfterShift?.(result.wasNotScrollable);
    }
  }

  override render(): ReactNode {
    return this.props.children;
  }
}
