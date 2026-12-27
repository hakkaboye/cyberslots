# 4.420 几何 Lint 层叠遮挡过滤与 Dev Harness 停靠内置浏览器受控实测

> 2026-12-26 落地：修复全屏壳层覆盖停靠面板时几何 Lint 的 D4 误报，并在 Dev Harness 隔离边界内受控放行停靠内置浏览器所需的最小 `web:*` IPC 与 WCV 导航守卫，使隔离实例可实测网页显隐与冻帧行为。判据为**测试基础设施设计遗漏补齐 + 隔离边界收口（契约 894）**。代码提交 `c3e0c8db3`、`f57883470`。

## 一、几何 Lint 层叠遮挡过滤（`scripts/lib/layoutLintCore.mjs`）

- **根因**：`UsageView` / `SettingsView` 以 `absolute inset-0` 不透明全屏层覆盖仍挂载的 `ChatView` / `WebBrowserPanel`；`runLayoutLintInPage` 原来只按 `display` / `opacity` / `contentVisibility` / `visibility` / 折叠 `overflow` 过滤可见元素，不做层叠遮挡判定，导致底层 `WebBrowserPanel` 顶栏 `border-b` 与顶层用量卡片顶边在 1px 间距下误报 `D4 stacked-divider`。
- **判据**：`isOpaqueCover`（背景 alpha ≥ 0.99 且祖先链 opacity ≥ 0.99，WeakMap 缓存）+ `isStrictlyAboveInStackingOrder`（LCA 分支层叠顺序严格更高）+ `isPointOccluded` + 三点 `isSegmentOccluded`；feature-detect `doc.elementsFromPoint`，jsdom 无实现时安全退回。
- **防退化**：仅当线段全段被遮挡才跳过；半透明覆盖（`opacity: 0.5`）、局部遮挡仍报红；对 `pointer-events: none` 元素与伪元素（如 `.card-sweep::after`）额外要求严格更高层叠上下文证明，防止被同级静态实色背景误跳过。
- **回归**：`scripts/lib/layoutLintCore.test.ts` 补 5 组正反例；`node node_modules/electron/cli.js scripts/layout-lint.cjs --selftest` 交付态 0 违规 + 6 类活 DOM 变异反例全红。

## 二、Dev Harness 停靠 `web:*` 最小受控放行（`src/main/devHarness/isolationPolicy.ts`）

- **URL 白名单单一真源 `isHarnessWebUrlAllowed`**：非 Harness 直接放行；Harness 离线模式（默认）仅允许 `about:blank`、回环 HTTP(S)（`localhost` / `127.0.0.1` / `[::1]`）与物理位于 `sandboxDir` 内的 `file://`；`--live` 模式仍禁止沙盒外 `file://` 与 UNC host，危险协议（`data:` 等）一律拒绝。
- **IPC 最小集合**：仅对当前 boot/run 已登记的自有会话放行 `web:open` / `web:navigate` / `web:tab-new` / `web:close` / `web:tab-close|activate|freeze` / `web:go-back|forward` / `web:reload` / `web:set-bounds` / `web:freeze-frame` / `web:get-state` / `web:set-viewport`；`web:url-pool` 仅允许沙盒根，`web:open` / `web:tab-new` / `web:navigate` 额外按 `normalizeNavUrl` / `normalizeAddressBarInput` 校验 URL。Chrome 导入、外链捕获、证书信任、DevTools、密码、书签等 `web:*` 家族继续硬拒；并行会话新增的 `IPC.systemThemeGet` 白名单完整保留。

## 三、WCV 导航总闸门（`src/main/webbrowser/webSessionPartition.ts` / `WebBrowserService.ts`）

- **单一出口下沉**：`blockWebNavigation` 合并本地文件类型闸门（`isBlockedFileNavigation`）与 Harness URL 白名单，作为 `loadTabUrl` / `will-navigate` / `will-redirect` / `window.open` 唯一副作用出口；`WebBrowserService.blockFileNavigation` 改为薄委托，避免分支数超过 `arch-budget-guard` 400 上限。
- **越界处置**：命中 Harness 越界时写 `tab.status='error'` 与 `Blocked by Harness isolation policy` 并 `pushState`；`will-redirect` 子框架不置 tab 错误态。`attachHarnessFrameGuard` 仅在 Harness 下挂 `will-frame-navigate` 拦越界 iframe / 重定向；客窗弹窗（`trackGuestPopup`）同步接 `will-redirect` 与 `attachHarnessFrameGuard`，离线 Harness 下 `open-external` 禁止调用 `shell.openExternal`。
- **实测边界**：CDP `page.screenshot()` 只抓主渲染层，拍不到原生 sibling `WebContentsView` 本体；自动化可校验 `web:get-state`、`web:set-bounds` 归零时机与冻帧 `<img>` DOM，原生 WCV 像素遮挡仍需窗口级截屏或人工目视确认。

## 四、验证与行为口诀

- **定向单测**：`scripts/lib/layoutLintCore.test.ts`、`src/main/devHarness/isolationPolicy.test.ts`、`src/main/webbrowser/webSessionPartition.harness.test.ts`、`webBounds.test.ts`、`webBrowserIpc.test.ts`、`fileNavGuard.test.ts` 全绿（按契约 417 **未跑全量 `npm run test:full`**）。
- **门禁**：`scripts/layout-lint.cjs --selftest` ALL PASS；`NODE_OPTIONS=--max-old-space-size=4096 npm run typecheck` 全绿（含 `arch-budget-guard` 新增越界 0）；`oxlint` 0 warnings / 0 errors；`check-deps` 0 违规 / 0 环；接缝包 57 文件 / 625 用例 + 4 项守卫脚本全绿。
- **待用户实测**：Harness 实例内打开右栏停靠网页，对自有会话调用 `api webOpen` 访问回环地址或沙盒内 `.html` 应成功，访问 `https://example.com/` 应被 `[CS_HARNESS_DENIED]` 硬拒；打开 `UsageView` 后执行 `npm run dev:test -- layout --profile <profile>`，期望 `ok: true`、`violations: []`。
- **行为口诀** —— **「几何 Lint 只扫真正可见的层叠顶层：全段被不透明更高层盖住的线不算叠线；Harness 停靠网页只放自有会话的回环/沙盒 URL，导航总闸门与 frame-navigate 逐跳把关，绝不借测试之名放开外网与宿主文件」**。
