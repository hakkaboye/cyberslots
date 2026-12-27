# BP-UI-031：window 捕获 drop 同步清 state 在 React 18 下卸载落区，onDrop 静默失效

- **症状**：会话拖入 Composer 时双落区浮层正常弹出并高亮，松手后无胶囊、无 toast、无报错、控制台干净；落区浮层正常消失，但落区 `onDrop` 与外层容器 `onDrop` 均 0 次触发（桌面端 read / dispatch 两条路径全部静默失效）。
- **根因**：
  1. `window.addEventListener('drop', clearDragOverlay, true)` 在捕获阶段先于 React root container 的监听执行，直接同步 `setDragZone(null)`（或释放卡片租约）。
  2. React 18 将原生 `drop` 判为离散事件（`DiscreteEventPriority` / SyncLane）；原生捕获监听返回后、React root 冒泡监听执行前，浏览器会运行 microtask checkpoint，SyncLane 更新在 microtask 内同步提交并 `flushPassiveEffects()` 卸载条件渲染的 `ComposerDropZones`，`detachDeletedInstance` 清掉落区 DOM 上的 fiber 指针。
  3. React root 监听真正执行时，`event.target` 已解析不到任何实例，`accumulateSinglePhaseListeners(null, …)` 空转，0 个 listener 静默返回。
- **修复模式**：全局兜底清理保留 `dragend` 同步清理；捕获阶段 `drop` 只调度 `setTimeout(..., 0)` 宏任务清理（严禁同步或 `queueMicrotask`），并在有效 `dragenter`/`dragover`、正常 `onDrop`、`dragend`、切会话与卸载时取消挂起定时器防误清。统一封装 `bindWindowDragEndOrDeferredDropCleanup`（`src/renderer/src/utils/sessionDrag.ts`），`Composer.tsx` 与 `useMissionCardSessionLink.ts` 复用。
- **错误示例**：
  ```ts
  window.addEventListener('drop', () => setDragZone(null), true);
  ```
- **正确实现**：
  ```ts
  const guard = bindWindowDragEndOrDeferredDropCleanup(() => setDragZone(null));
  // guard.cancelPendingDrop() 在有效 dragenter/dragover、正常 drop、切会话时调用；卸载时 guard.dispose()
  ```
- **回归锚点/守卫**：`src/renderer/src/components/sessionLink/sessionLinkUi.test.tsx`（`bindWindowDragEndOrDeferredDropCleanup` 单元契约 + 完整 `<Composer>` 双落区 read/dispatch 拖放 + 窗口外 drop 宏任务兜底 + 新 `dragenter` 取消旧定时器 + `useMissionCardSessionLink` 子落区时序）；真实 Electron 拖放已在隔离 Dev Harness 实测。
- **相关模式**：BP-UI-024（浮层锚点节点拆离/重建，同属「事件派发期 DOM 节点被提前卸载」但根因不同）。
