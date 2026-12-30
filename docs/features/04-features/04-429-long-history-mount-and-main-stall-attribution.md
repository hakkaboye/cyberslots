# 4.429 长历史锚点挂载、流式派生缓存与主进程卡顿归因收口

> 2026-12-29。代码提交 `464d2f830`（渲染层）、`84b37f054`（主进程归因）、`795771b00`（引擎预热异步化）、`ccad8abad`（Git/变更清单）、`21de59e5b`（OMP 背压与后台账本，属纯实现缺陷修复）。

## 背景

万条级历史会话在**总控台放大（Quick Zoom）**与**全局搜索跳转**两条入口上仍会一次性挂载全量消息，产生秒级长任务、渲染内存暴涨与假死观感；主进程的长停顿只记毫秒、不记「当时在干什么」，慢点无法归因；历史会话每次刷新都要重跑 `session:changes-list` 的 Git 分类。

本轮按「**源头限额 → 派生计算增量 → 观测可归因**」三层收口：前端只挂必要窗口并复用派生结果，主进程把在途操作与同步跨度随停顿一起上报，Git 分类对无变动连发直接命中缓存。

## ① 长历史锚点窗口挂载

- 新增 `src/renderer/src/components/messageListMountWindow.ts`：把「当前挂载窗口」抽成纯函数真源（锚点窗口、向上/向下双向扩展、回到底部并回尾部），`MessageList.tsx` 只消费其判定结果。
- 全局搜索跳转（`GlobalSearchDialog.tsx` → `ChatView.tsx` → `chatStore.ts`）不再从 `start=0` 全量挂载，而是以目标消息为锚点只挂其附近窗口，向上滚动分段加载更早历史，落点高亮与「回到底部」行为不变。

## ② 渐进挂载纳入单一 profile

- `src/renderer/src/components/stream/conversationSurface.ts` 把 `progressiveMount` 升为 `ConversationSurfaceProfile` 的一等字段，`main` / `sidechat` / `mission-zoom` 统一启用；仅 `mission-card` 因已限最近 2 轮显式关闭。
- `MissionControlQuickZoom.tsx` 透传 `skipCardDerivations`，`useSessionCardModel.ts` 据此跳过放大视图不消费的卡片摘要全表扫描（`planProgress` / `fileStats` / `finalReply` 等）。

## ③ 闭合回合的流式派生缓存

- 新增 `src/renderer/src/components/messageListDerivedCache.ts`：`buildTurnConclusions`、回合统计、费用请求与「切换前错误集合」改为**尾增快路径**——前缀引用一致时零分配复用，只在活跃回合尾部拼接/更新。
- `MessageList.tsx` 改为消费该缓存，消除流式帧（60Hz 级）反复对全表 O(n) 重算；`handleTurnMetrics` 的入参口径同时按共享 `UsageInfo` 校正。

## ④ 零正文性能埋点

- 新增 `src/renderer/src/log/searchNavPerf.ts` 与 `src/renderer/src/log/quickZoomPerf.ts`，只采集会话 ID、条目数、挂载节点数、`progressiveMount` 开关与毫秒耗时。
- 事件：搜索导航 `search-navigate-start/end`、`searchHighlight-start/end`、`selectSession` 耗时；Quick Zoom `quick-zoom-open`、`quick-zoom-first-mount`、30s 窗口与关闭时的 `quick-zoom-stream-summary`（`maxRenderMs ≥ 100` 升 `warn`）。
- 硬约束：**绝不落查询词、消息正文、工具输出**；不污染后台 Live 卡（仅 `perfSurface === 'mission-zoom'` 生效）。

## ⑤ 主进程卡顿归因与受控 CPU 采样

- `src/main/system/mainActivity.ts` 新增 `beginMainInFlight` / `recordMainSyncSpan`：长停顿日志附带在途操作集合与 ≥50ms 的同步跨度；冷加载区分 `async` / `sync`（`messageStoreStats.ts` 的 `recordColdLoadAndWarn` 增 `sync` 口径，同步冷读计入归因）。
- `src/main/system/mainStallProfiler.ts`：严重停顿（≥2000ms）以低频、可关闭、带节流的受控 V8 CPU profile 采样，落 `diagnostics` 目录，停机原因可回溯。
- `src/main/util/ipcHandle.ts`、`src/main/remote/rpcHandler.ts`、`src/main/log/logger.ts`、`src/main/notify/NotificationCenter.ts` 统一接入：IPC handler 登记在途与路由同步耗时，日志与通知的同步写盘也计入同步跨度。

## ⑥ 引擎预热异步化

- `src/main/engine/systemNode.ts`、`cliVersionProbe.ts` 及 `pi` / `opencode` / `kimi` / `dsh` / `antigravity` 的解析与 warmup 路径改异步，消除启动期 `spawnSync` 与消息库冷读、UI 首帧叠加造成的秒级停顿；残留同步段仍计入归因。
- 新增 `src/main/engine/engineWarmupNoSyncSpawn.test.ts` 静态回归：预热链路再引入同步 spawn 直接红。

## ⑦ Git 探测与变更清单缓存

- `gitRunner.ts` / `shadowGit.ts`：git 子进程统一登记在途窗口，慢探测可与 IPC 慢调用对齐。
- `sessionGitState.ts`：非 `fresh` 的 `classifySessionChangeGitStatesDetailed` 增加 2s TTL 有界 LRU（复用 `@shared/boundedCache` 的 `BoundedLruCache`，≤32 条 / 2MiB），并用异步 `fs/promises` 校验 `.git/HEAD`、分支 ref、`packed-refs`、`index`、`config` 与变更条目 stat 指纹；无变动连发零子进程，`fresh: true` 或显式失效立即穿透。
- `useChangedFiles.ts`：活跃 `running` / `awaiting` 会话的 `fileToolTick` 只发单次查询，不再叠加扫尾重试；回合由忙转闲与闲态刷新仍保留重试兜底。

## ⑧ 渲染层常驻缓存淘汰

- `chatStoreRuntime.ts`：`evictSessionHistories` 在字节超预算时**优先淘汰单项即超预算的巨型闲置会话**，不再一次扫空多个小型温热会话；`running` 中的放大放大会话（`missionZoomSessionId`）避让不淘汰。

## 关键文件

`messageListMountWindow.ts`、`messageListDerivedCache.ts`、`MessageList.tsx`、`ChatView.tsx`、`GlobalSearchDialog.tsx`、`stream/conversationSurface.ts`、`stream/StreamViewport.tsx`、`mission/MissionControlQuickZoom.tsx`、`mission/useSessionCardModel.ts`、`log/searchNavPerf.ts`、`log/quickZoomPerf.ts`、`store/chatStore.ts`、`store/chatStoreRuntime.ts`、`system/mainActivity.ts`、`system/mainStallProfiler.ts`、`system/perfMonitor.ts`、`util/ipcHandle.ts`、`log/logger.ts`、`notify/NotificationCenter.ts`、`worktree/gitRunner.ts`、`worktree/sessionGitState.ts`、`engine/shadowGit.ts`、`engine/omp/rpcTransport.ts`、`engine/omp/ompBackgroundJobs.ts`。

## 测试与验证

- `npm run typecheck` 四段全绿（含 45+ 静态/架构/契约/perf-hygiene/engine-compatibility 守卫）。
- `npx oxlint --deny warnings`：本轮 63 个文件 0 告警。
- 定向 Vitest 19 套件 **354/354**，含新增 `messageListMountWindow.test.ts`、`messageListDerivedCache.test.ts`、`searchNavPerf.test.ts`、`quickZoomPerf.test.ts`、`mainStallProfiler.test.ts`、`engineWarmupNoSyncSpawn.test.ts`；`test/conformance/conversationSurfaces.conformance.test.ts` 6/6。
- 接缝包回归 `node scripts/run-seam-tests.mjs --files <本轮生产文件>`：命中 9 个接缝包，133 套件 / 1,895 例全绿。

## 验收（待用户实测）

1. **大历史 Quick Zoom**：总控台放大 5,000–10,000+ 条消息的会话并发送插话——首帧不假死，`renderer-*.jsonl` 出现 `quick-zoom-first-mount` 且 `mountedItems` 远小于 `totalItems`。
2. **搜索跳转**：全局搜索命中早期消息——落点准确居中，向上滚动分段加载更早历史，回到底部一次到位。
3. **变更清单**：活跃会话连续改动文件期间，`session:changes-list` 不再出现 4–8s 积压；回合结束或外部 `git commit/reset` 后状态仍准确。
4. **常驻缓存**：打开 25MB+ 巨型会话后切回小型活跃会话，不再出现一次淘汰多个温热会话的 `resident thrash`。
