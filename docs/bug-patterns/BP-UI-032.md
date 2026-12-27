# BP-UI-032：xterm 5.5.0 销毁后 Viewport / IME 延迟回调读空 renderer 崩溃

- **症状**：关闭终端 tab、切换会话或 React 18 `<StrictMode>` 双挂载模拟卸载后，`window.onerror` / `unhandledrejection` 收到 `TypeError: Cannot read properties of undefined (reading 'dimensions')`，堆栈指向 `Viewport.syncScrollArea` 或 `CompositionHelper.updateCompositionElements`，污染 Dev Harness `errors.ndjson` 与生产错误监控。
- **根因**：`@xterm/xterm@5.5.0` 多处调度了**未注册到 `Disposable`、不随 `term.dispose()` 清理**的异步回调：
  1. `src/browser/Viewport.ts:84` 构造函数裸写 `setTimeout(() => this.syncScrollArea())`；`reset()`（L100）裸写 `requestAnimationFrame(() => this.syncScrollArea())`。
  2. `Viewport._refresh()`（L116）写入 `_refreshAnimationFrame` 后，`dispose()` 不取消该 rAF；回调 `_innerRefresh()` 读 `_renderDimensions` 与 `_bufferService`。
  3. `src/browser/input/CompositionHelper.ts:153` 与 `L243` 裸写 `setTimeout`：`updateCompositionElements(true)` 在 `_isComposing === true` 时读取 `this._renderService.dimensions.css.cell.height`；`_finalizeComposition` 的 `setTimeout` 若 `_isSendingComposition` 仍为 `true` 还会在卸载后触发 `triggerDataEvent`。
  - `term.dispose()` 后 `RenderService._renderer.value` 被释放置为 `undefined`（`RenderService.ts` getter `this._renderer.value!.dimensions`），延迟回调一触发即抛 TypeError。在 `setTimeout` 未触发的窗口内 `term.write(replay)` 或 `clear()` 还会走到 `Viewport.reset()` → 再次排入 rAF `syncScrollArea`。
- **修复模式**：双端共用 `src/shared/terminalTheme.ts` 的 `disposeXtermSafely(term)`，**严格在 `term.dispose()` 之前**对当前实例做无害化（不 monkey-patch 全局 `setTimeout` / `requestAnimationFrame`，不改 `node_modules`，零裸 DOM 全局引用以守 `check-reuse.mjs` R2）：
  1. `viewport.syncScrollArea = () => undefined`（拦截构造期 `setTimeout`、`reset()` rAF 及 xterm 内部对已排队回调的再次调用）；
  2. 若 `typeof viewport._refreshAnimationFrame === 'number'`，用 `cancelAnimationFrame.call(core?._coreBrowserService?.window, rafId)` 显式绑定 `window` receiver 取消（避免浏览器 `Illegal invocation`），并置 `viewport._refreshAnimationFrame = null`；
  3. 若存在 `core._compositionHelper`，置 `_isComposing = false`、`_isSendingComposition = false`（同时阻断 `updateCompositionElements` 读尺寸与 `_finalizeComposition` 迟发输入）；
  4. 最后调用 `term.dispose()`；桌面端须先释放 `webglCtrl.dispose()` 再 `disposeXtermSafely(term)`。

### 错误示例

```ts
// 只调 term.dispose()：构造期 setTimeout 与 IME setTimeout 仍在宏任务队列里
term.dispose();
```

### 正确实现

```ts
// 详见 src/shared/terminalTheme.ts 的 disposeXtermSafely
const core = (term as unknown as {
  _core?: {
    viewport?: { syncScrollArea?: () => void; _refreshAnimationFrame?: number | null };
    _coreBrowserService?: { window?: { cancelAnimationFrame?: (id: number) => void } };
    _compositionHelper?: { _isComposing?: boolean; _isSendingComposition?: boolean };
  };
})._core;
const viewport = core?.viewport;
if (viewport) {
  if (typeof viewport.syncScrollArea === 'function') viewport.syncScrollArea = () => undefined;
  const rafId = viewport._refreshAnimationFrame;
  const cancelRaf = core?._coreBrowserService?.window?.cancelAnimationFrame;
  if (typeof rafId === 'number' && typeof cancelRaf === 'function') {
    cancelRaf.call(core?._coreBrowserService?.window, rafId);
    viewport._refreshAnimationFrame = null;
  }
}
if (core?._compositionHelper) {
  core._compositionHelper._isComposing = false;
  core._compositionHelper._isSendingComposition = false;
}
term.dispose();
```

- **回归锚点/守卫**：`src/shared/terminalTheme.test.ts`（`disposeXtermSafely` 断言 `cancelAnimationFrame` 以 `window` 为 receiver 被调、`_refreshAnimationFrame` 归零、组字标志复位、no-op 后调用不抛错）；`src/renderer/src/components/TerminalPanel.keepAlive.test.tsx`（卸载顺序先 WebGL 后 Terminal）；契约 891。
- **相关模式**：无同根因旧 ID（区别于 BP-UI-025 独立窗 CSS 变量、BP-UI-026 浮层 z-index）。
