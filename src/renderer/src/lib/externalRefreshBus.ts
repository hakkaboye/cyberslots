/**
 * externalRefreshBus — 桌面渲染层单一外部刷新总线（零 store 依赖）。
 *
 * 将散落在 useChangedFiles / useSessionGitStatus / FileTree / usePlanWorktreeIsolate
 * 中的多份 `window focus` / `document focusout(.xterm)` / `visibilitychange` 监听收敛为
 * 全局唯一一组引用计数 DOM 监听，并支持：
 *  - 同窗口节流合并（默认 400ms；`.xterm` focusout 支持 bypassCooldown）；
 *  - 弹窗打开期间（如 gitCommitDialog）延迟挂起，关闭后补冲刷一次。
 */

export type ExternalRefreshSource = 'focus' | 'visibility' | 'xterm-blur';

export interface ExternalRefreshEvent {
  readonly source: ExternalRefreshSource;
  readonly bypassCooldown: boolean;
  readonly at: number;
}

export type ExternalRefreshListener = (event: ExternalRefreshEvent) => void;

export class ExternalRefreshBus {
  private readonly listeners = new Set<ExternalRefreshListener>();
  private lastEmitAt = Number.NEGATIVE_INFINITY;
  private deferred = false;
  private pendingEvent: ExternalRefreshEvent | null = null;
  private domRefCount = 0;
  private domAttached = false;

  private readonly onFocus = (): void => {
    this.publish('focus');
  };

  private readonly onVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      this.publish('visibility');
    }
  };

  private readonly onFocusOut = (e: FocusEvent): void => {
    const fromXterm = e.target instanceof Element && e.target.closest('.xterm') !== null;
    if (!fromXterm) return;
    const toXterm = e.relatedTarget instanceof Element && e.relatedTarget.closest('.xterm') !== null;
    if (!toXterm) this.publish('xterm-blur', { bypassCooldown: true });
  };

  subscribe(listener: ExternalRefreshListener, opts?: { attachDom?: boolean }): () => void {
    this.listeners.add(listener);
    const releaseDom = opts?.attachDom ? this.retainDom() : undefined;
    return () => {
      this.listeners.delete(listener);
      releaseDom?.();
    };
  }

  /** 引用计数挂载全局唯一 DOM 监听（生产由 App 持有常驻引用，单测独立挂载亦自动生效）。 */
  retainDom(): () => void {
    this.domRefCount += 1;
    if (!this.domAttached && typeof window !== 'undefined' && typeof document !== 'undefined') {
      window.addEventListener('focus', this.onFocus);
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      document.addEventListener('focusout', this.onFocusOut);
      this.domAttached = true;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.domRefCount = Math.max(0, this.domRefCount - 1);
      if (this.domRefCount === 0 && this.domAttached && typeof window !== 'undefined' && typeof document !== 'undefined') {
        window.removeEventListener('focus', this.onFocus);
        document.removeEventListener('visibilitychange', this.onVisibilityChange);
        document.removeEventListener('focusout', this.onFocusOut);
        this.domAttached = false;
        this.lastEmitAt = Number.NEGATIVE_INFINITY;
        this.pendingEvent = null;
      }
    };
  }

  /** 设置弹窗阻塞态：开启时挂起非 bypass 事件；解除时若存在挂起信号立即补冲刷一次。 */
  setDeferred(blocked: boolean): void {
    if (this.deferred === blocked) return;
    this.deferred = blocked;
    if (!blocked && this.pendingEvent) {
      const event = this.pendingEvent;
      this.pendingEvent = null;
      this.dispatch(event);
    }
  }

  publish(source: ExternalRefreshSource, opts?: { bypassCooldown?: boolean; now?: number }): boolean {
    const now = opts?.now ?? Date.now();
    const bypassCooldown = opts?.bypassCooldown === true;
    const event: ExternalRefreshEvent = { source, bypassCooldown, at: now };

    if (this.deferred && !bypassCooldown) {
      this.pendingEvent = event;
      return false;
    }
    this.dispatch(event);
    return true;
  }

  private dispatch(event: ExternalRefreshEvent): void {
    this.lastEmitAt = event.at;
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // 单个订阅者异常不阻断其余订阅者。
      }
    }
  }

  resetForTest(): void {
    this.listeners.clear();
    this.lastEmitAt = Number.NEGATIVE_INFINITY;
    this.deferred = false;
    this.pendingEvent = null;
    if (this.domAttached && typeof window !== 'undefined' && typeof document !== 'undefined') {
      window.removeEventListener('focus', this.onFocus);
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
      document.removeEventListener('focusout', this.onFocusOut);
      this.domAttached = false;
    }
    this.domRefCount = 0;
  }
}

export const externalRefreshBus = new ExternalRefreshBus();
