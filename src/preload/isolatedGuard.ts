/**
 * isolatedGuard preload —— 隔离页签与隔离客窗（含全部子帧）出生期零 IPC 剪贴板守卫（Wave 4 Step 4.1）。
 *
 * 严格安全红线（由 `scripts/browser-arch-guard.mjs` 静态 AST 硬守）：
 * - 零 `import` / `require`、零共享 Rollup chunk、零 IPC、零密码管理器权限；
 * - 仅挂载于带 `partitionOverride` 的隔离页签与隔离客窗（`sandbox: true`、`contextIsolation: true`、
 *   `nodeIntegration: false`、`nodeIntegrationInSubFrames: true`）；
 * - 职责边界双通道分工：
 *   1) 本 preload 在隔离世界的 `window` 上以 `{ capture: true }` 拦截 `copy` / `cut` 事件，
 *      阻断 `document.execCommand('copy' | 'cut')`、快捷键与右键复制外带；
 *   2) `navigator.clipboard.writeText()` / `write()` 由主进程 `webSessionPartition.ts`
 *      在隔离分区出生期拒绝全部 `isClipboardPermission`（含 `clipboard-sanitized-write`）承担。
 */

interface IsolatedGuardEvent {
  preventDefault(): void;
  stopImmediatePropagation(): void;
}

declare const window: {
  addEventListener(
    type: string,
    listener: (e: IsolatedGuardEvent) => void,
    options?: { capture?: boolean },
  ): void;
};

const blockClipboardEvent = (e: IsolatedGuardEvent): void => {
  e.preventDefault();
  e.stopImmediatePropagation();
};

window.addEventListener('copy', blockClipboardEvent, { capture: true });
window.addEventListener('cut', blockClipboardEvent, { capture: true });
