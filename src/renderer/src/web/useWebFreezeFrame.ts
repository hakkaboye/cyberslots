/**
 * useWebFreezeFrame — 主窗网页面板 airspace 隐藏时的瞬时冻帧抓取封装。
 *
 * 仅导出纯底层调用包装 `startWebFreezeCapture`，由唯一 IPC 写者
 * `DockedWebViewController` 驱动（契约 843 / 877）；旧 React Hook 已彻底移除防半迁移（契约 202）。
 */

/** 同步启动一次冻帧抓取（兼容同步 throw 与 reject），回调必定至多触发一次。 */
export function startWebFreezeCapture(
  sessionId: string,
  freezeFn: (sessionId: string) => Promise<string | null>,
  onSettled: (src: string | null) => void,
): void {
  let settled = false;
  const done = (src: string | null): void => {
    if (settled) return;
    settled = true;
    onSettled(src);
  };
  let pending: Promise<string | null>;
  try {
    pending = Promise.resolve(freezeFn(sessionId));
  } catch {
    pending = Promise.resolve(null);
  }
  // 先在独立 .then 中把 reject 归一化为 null，再调 done：避免 onSettled 自身抛错触发二次回调。
  void pending.then((src) => src ?? null, () => null).then(done);
}
