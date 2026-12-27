# 4.413 停靠内置浏览器即隐统一路由与单一 IPC 写者
> 2026-12-24：用户反馈「对话右侧打开内置浏览器网页，切对话或切到用量统计里，右侧网页总是慢半拍，画面都进入新页面了右侧网页才消失」。根因不是帧率，而是**功能设计遗漏**：原生 `WebContentsView`（WCV）的显隐没有单一路由真源与唯一写者，靠 passive effect 与「目标窗口黑名单枚举」事后收尾。本模块记录双正交轴路由真源、唯一槽位控制器与主进程不变量收口；属**功能设计遗漏补齐 + 架构根治**（非单纯时序 bug）。
>
> 2026-12-25：多轮独立审核收口（代码提交 `37e00a6b1`）—— 在不改设计方向前提下补齐主进程跨窗迁移/生命周期绑定/边界校验、控制器冻帧在途与回执乱序隔离、壳层原子切换与通知解档顺序，并新增 `airspace-guard` Rule C 静态守卫与 `docked-webview-airspace` 接缝包。

## 一、问题与判据

- **旧架构（黑名单枚举 + 多写者）**：`WebBrowserPanel` 在 `useEffect`（绘制之后）调用 `hideBounds`，整页视图（`view.usage` / `view.settings` / `view.scheduled` / `view.archived` / `view.race`）虽覆盖全屏、冻帧根本不可见，仍经 `useWebFreezeFrame` 先排微任务再等 `capturePage()`（最长 120ms）才 `setBounds(OFF)`；切会话则等新对话完成 React 渲染与绘制后才在卸载 cleanup 发 `webSetBounds(sessionId, null)`。同时 `chatStore.subscribe` 里的 `hideDockedWebViewOnStoreChange`、`airspaceStore.register(kind:'view')` 各自枚举 `settingsOpen || usageOpen || cronOpen || archivedOpen` / `dashboardOpen`，且 `dashboardOpen` 在 `selectSession()` 后从不清零，导致从总控台进对话的正常启动路径下判据静默早退。
- **主进程单可见不变量漏洞**：`setBounds(sid, null)` 也先遍历归零其他会话，旧会话迟到的 `null` 会误关新会话已显示的网页；`hideAll()` 与单可见循环只置 `OFF` / `visible=false` 而不清 `g.dockRect` / `g.dockCssRect`，后台 `activateTab()` / `recreateTab()` 走 `mountTabImpl` 时按残留矩形把已隐藏网页重弹到新页面上；`hideAll()` 未跳过 `g.popped`；渲染层重载 `dom-ready` 未清理孤儿视图。
- **判据结论**：应改问「**当前唯一允许占用右侧原生槽位的是谁**」，而非枚举「切到了哪些目标页面」；由单一路由白名单 + 单一 IPC 写者统一控制。

## 二、双正交轴路由真源（`src/renderer/src/store/shellRoute.ts`）

彻底删除 `settingsOpen` / `settingsFocusEngine` / `settingsFocusCategory` / `usageOpen` / `cronOpen` / `cronAttachSessionId` / `cronListSessionId` / `cronEditTask` / `archivedOpen` / `dashboardOpen` 共 10 个分散字段（零半迁移），收敛为：

- **`shellView: ShellView | null`**：覆盖在 `<main>` 之上的互斥壳层视图（`settings` 带 `focusEngine`/`focusCategory`、`usage`、`archived`、`cron` 带判别式 `scope: all | list | attach | edit`），关闭时无损显露底层 `<main>`（保留滚动/草稿/dock 状态）。`closeShellView(expectedKind?)` 原子清空整个变体与附属载荷，避免旧关闭误关新开的兄弟视图。
- **`homeView: 'dashboard' | 'new-session'`**：仅在 `activeSessionId === null && activeRaceId === null` 时生效，消灭 `dashboardOpen` 优先级倒挂；归档/删除当前会话时显式置 `homeView: 'new-session'`。
- **保持独立**：`activeRaceId`（留 `raceStore`，保留 `raceViews` 回忆与 DAG 零环）、`sidebarSearchOpen`、`onboardingOpen`、`worktreeDeleteConfirm`、`worktreeMergeSessionId`、`missionZoomSessionId`（契约 159 豁免项与弹窗/子模态各归其位）。
- **纯函数派生**：`resolveMainSurface` 按 `race > chat > homeView` 计算 `<main>` 主视图；`resolveEffectiveRoute` 叠加 `shellView`；唯一白名单出口 `resolveActiveChatSessionId(chat, activeRaceId)` **仅当顶层路由恰为 `chat(sessionId)` 时返回该会话，否则 `null`**；共享选择器 `selectIsShellViewOpen` / `selectWindowOverlayOpen` / `selectIsDashboardActive` / `selectShellViewKind` 供 `App.tsx`、`shortcuts.ts`、`desktopEventProjector.ts`、`UsageQuota.tsx`、`SessionUsageChip.tsx`、`BrowserActivityPanel.tsx` 等消费。`SettingsView` / `UsageView` 切 `useLayerTransition(open)`，关闭 280ms 离场期不闪断 `view.*` reason；`closeNavigationOverlays(nextShellView)` 在单次原子更新内关闭搜索/切入新壳层/清理会话作用域模态（无瞬态 `shellView: null`），`ScheduledView` 跳转走 `closeShellView('cron')` 原子清空整个 cron scope 载荷，并以 `cronShellView` 专属引用 + `useRef<Set>` 去重（解耦全局 `navigationEpoch`，StrictMode 首挂 `edit`/`attach` 不重复 `loadCron`）；`activateSessionFromNotification` 对已归档普通会话先 `await archiveSession` 再关覆盖层（fail-closed，避免异步等待期闪露底层会话与停靠 WCV）；`SettingsView` 将 `isEngine` 上移消除 `settings === null` 深链 TDZ 并把 `settingsReady` 纳入量测 effect 依赖。

## 三、唯一 IPC 写者（`src/renderer/src/web/dockedWebViewController.ts`）

全渲染层仅 `DockedWebViewController` 调用 `webSetBounds`，并经 `useWebFreezeFrame.ts` 的 `startWebFreezeCapture` 调用 `webFreezeFrame`（旧 `useWebFreezeFrame` Hook 已彻底删除防半迁移〔契约 202〕，该文件只保留单次结算的纯底层 `startWebFreezeCapture`；契约 843 冻帧规则保持有效）。静态守卫 `scripts/airspace-guard.mjs` Rule C 全仓扫描 `src/renderer/src/**/*.{ts,tsx}`（`popup/**` 仅免 Rule A/B、仍守 Rule C），仅豁免 `dockedWebViewController.ts` 单一写者；`docked-webview-airspace` 接缝包在改动相关文件时自动触发回归。`WebBrowserPanel` 只经 `useDockedWebView` 登记占位 div（或 `blocking` 时的 `null` 宿主）并消费冻帧快照，移除直接 `sidebarCollapsed`/`sidebarWidth` 订阅与 bounds effect/cleanup（零 React 重渲染）。

期望模式按固定优先级（顺序不可颠倒）：

1. `detached`：无宿主、无视图 / `status === 'off'` / `popped` → 零无效 IPC、不碰独立弹出窗（契约 771 / 794）。
2. `hidden-immediate`：`resolveActiveChatSessionId !== host.sessionId`（切会话、设置/用量/定时/归档/赛马/总控台/新建页）、`activeTab !== 'web'`、故障态（`crashed`/`unresponsive`/`error`）、任一 `airspace.reason.kind === 'view'`（覆盖壳层视图 280ms 离场期）→ **store 变化瞬间同步**取消在途冻帧并 `webSetBounds(sid, null)`（t=0ms，不等 React 绘制）。
3. `hidden-freeze`：仅 `overlay` / `popover` reason → 经 120ms 预算 `webFreezeFrame` 抓变暗冻帧后归零；仅当上次已上屏才抓图（避开启动 `boot-overlay` 误抓），在途升级为 `hidden-immediate` 用 `opSeq` 丢弃迟到回包，在途恢复经 rAF；在途期间页签/组代次变化（后台切 tab / `resetKey` 变更）在 store 订阅内 t=0ms 作废冻帧并同步归零，`updateResetKey` 追平已生效 `tabKey` 时不误杀合法冻帧。
4. `visible`：rAF 逐帧按 `visibleRectOf(el)`（X/Y 轴独立 overflow 裁剪、祖先 border 内缩、`position: fixed` 截断与视口四边裁剪）报 CSS px 矩形（保留左缘 4px `col-resize` 把手），收敛窗口按时间 ≥380ms（兼顾 144Hz 屏、24 帧下限）；`formatDockedWebTabKey` / `formatDockedWebResetKey` 统一 `epoch ?? 0` 口径；`boundsSeq` / `inFlightShowCount` / `confirmedShownSessionId` 隔离乱序回执与瞬态失败重试，`'0x0'` 归零同步推进 `opSeq` 防止旧回执复活，`view.epoch` 变化自动清缓存重报；**恢复显示一律经 rAF**，同步期只做隐藏不做显示；不判 `panel.open`，让 `DockReveal` 280ms 滑出时持续跟手裁剪，中途切路由/会话/tab 则立即归零；`DockReveal` 追踪内外双 rAF、`transitionend` 校验 `target === currentTarget` 与属性名并补 350ms 兜底卸载。控制器在 HMR `dispose` 时先安全隐藏已上屏视图，`useDockedWebView` 依赖控制器引用自动重挂。

## 四、主进程不变量（`src/main/webbrowser/WebBrowserService.ts`）

- `setBounds` 的「单可见归零其余会话」循环移到 `!rect` 早退之后，旧会话迟到 `null` 不再误关当前会话；`resolveValidDockDipRect`（`src/main/webbrowser/webBoundsUtil.ts`）逐字段校验有限数/安全整数/int32 上界/负坐标与 CSS、DIP 宽高 >0，`setBounds` 与 `refitPopups` 统一走该单源并在校验通过后才 `touch`；归零与 `hideAll()` 统一走 `clearAndHideDocked(g)`，同步清 `dockRect` / `dockCssRect`（保留后台 agent 视口模拟用的 `lastKnownDockCssRect`）、跳过 `g.popped` 并 `bumpFreezeSeq`；`popOut` / `popIn` 同样清零 `dockRect` / `dockCssRect`，`recreateTab` 递增 `freezeSeq`；隐藏仍只 `setBounds(OFF)` 保持挂载（契约 814）。
- 主窗生命周期绑定收敛到 `bindMainWindowLifecycle`（`dom-ready` / `render-process-gone` / `did-navigate` 与窗口 `closed` → `rendererNeedsSync + hideAll()`，`minimize` / `restore` / `hide` / `show` 同步视口）并返回幂等解绑函数：`attach(sameWin)` 不重复绑定、不摘离重挂；`attach(newWin)` 经 `migrateDockedGroupsToWindow` 迁移非弹出组活动/后台 `zeroMounted` 页签，以及弹出组仍留在旧主窗的残留 `zeroMounted` 页签（不触碰存活 popup 内页签）；`dispose()` 先解绑监听、落盘并销毁各组，最后才清空 `this.win`。

## 五、关键文件与验证

- 路由：`src/renderer/src/store/shellRoute.ts`、`chatStoreTypes.ts`、`chatStore.ts`、`chatStoreSessionActions.ts`、`chatStoreManageActions.ts`、`desktopEventProjector.ts`、`sessionMemoryLifecycle.ts`、`airspaceStore.ts`、`App.tsx`、`shortcuts.ts`、`SettingsView.tsx`、`UsageView.tsx`、`ScheduledView.tsx`、`ArchivedView.tsx`。
- 控制器与守卫：`src/renderer/src/web/dockedWebViewController.ts`、`useDockedWebView.ts`、`useWebFreezeFrame.ts`、`src/renderer/src/components/WebBrowserPanel.tsx`、`src/main/webbrowser/WebBrowserService.ts`、`src/main/webbrowser/webBoundsUtil.ts`、`scripts/airspace-guard.mjs`、`scripts/airspace-allowlist.json`、`scripts/seam-packs.json`（`docked-webview-airspace`）。
- 回归锚点：`src/renderer/src/web/dockedWebViewController.test.tsx`（切会话/路由 t=0ms、离场动画持续隐藏、`DockReveal` 跟手与双 rAF/兜底、冻帧升级/取消/在途切 tab、`boundsSeq` 乱序与 `inFlightShowCount`、`epoch` 换代、token 隔离、blocking/popped/StrictMode/144Hz 收敛窗、`visibleRectOf` 裁剪、HMR）、`src/main/webbrowser/webBounds.test.ts`（边界校验、`refitPopups`、`popOut`/`popIn`、跨窗迁移、`dispose`）、`src/renderer/src/store/shellRoute.test.ts`（原子切换、通知解档顺序、归档回落）、`src/renderer/src/store/airspaceStore.test.tsx`、`src/renderer/src/components/WebBrowserPanel.airspace.test.tsx`、`scripts/airspace-guard.test.ts`（Rule C 正反例与 `--selftest`）。
- 验证（最终态 `37e00a6b1`，按契约 417 **未跑全量单测**）：完整 `npm run typecheck`（4 套 tsc + 全部治理守卫与 selftest）退出码 0，`oxlint` 21 个改动生产文件 0 warning / 0 error；20 个定向测试文件 186 例全绿；`run-seam-tests.mjs` 实跑 104 个 vitest 文件 1068 例 + 7 项守卫脚本全绿（12 个活体 E2E 默认未启动）。契约 445 与 session 契约 159/163/242/845/847 已同步最新口径，`contract-verify.json` 补齐 843 / 877 绑定（随文档批量提交）。
- **待用户实测**（真实 Electron 窗口）：总控台→对话 A 开网页→切对话 B 立即消失；进用量/设置/定时/归档及 280ms 退场无残影；收起右侧面板中途切路由/切会话立即消失；弹窗冻帧中 `Ctrl+,` 立即升级为即隐；切「文件」tab、拖侧栏、缩放时矩形紧跟；独立弹出窗隔离不受主窗切页影响；主窗关闭重开（macOS）或换窗后弹出组后台保活页签仍可回嵌。

## 六、行为口诀

**「停靠原生网页只认一条白名单路由：当前顶层恰为 `chat(sessionId)` 才允许上屏；隐藏同步即发、恢复交给 rAF、冻帧只给局部浮层；全渲染层只有一个 IPC 写者，主进程隐藏必清 `dockRect`」**。
