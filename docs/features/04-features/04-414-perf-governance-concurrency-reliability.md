# 4.414 全链路性能治理与并发可靠性工程（Linux/Windows 双端实证 · 多轮对抗审核收敛）

> 归属：主进程 / 渲染层 / 引擎探针 / 影子 Git / Worktree / 日志与性能监控。代码提交 `30bf601ab`（70 文件，含单测）。纯文档功能归档，不改代码。

## 背景与判据

基于 Linux 9 天日志（2026-12-16 ~ 12-24）与 Windows 1.3.1/1.3.2 分段日志（含 42.2s 主进程冻结现场）联合诊断，定位出双端共性热点：主线程长卡顿、`session:changes-list` 秒级到数十秒延迟、消息快照写放大、Worktree 重复预检、4 并发引擎 CLI 更新雪崩、日志通道名脱敏盲区、启动影子 Git 维护与活跃仓争锁、内置浏览器 512KB 流缓冲 $O(N^2)$ 拷贝。

判据：**功能设计遗漏补齐 + 共性架构能力提取**。按「高内聚低耦合、类型压死错误、能提取公共件则提取」重构为 5 个公共原语 + 1 个纯策略核 + 多处分域内聚收口，历经 DSH / Kimi / Gemini Neon / Codex 多轮跨引擎红队与 4 轮复审收敛至 0 P0/P1。

## 关键落地

### 1. 公共原语与底座
- `src/main/util/concurrency.ts`：`createAsyncSemaphore`（安全 run-with-slot + `AbortSignal` + 幂等释放）、`createKeyedMutex`（FIFO + 空闲即删键 + `isLocked` + `tryRunIfIdle`）、`createLatestWinsGate`（闭包代次闸）。全部闭包隔离，避开 P7 顶层无界缓存门禁。
- `src/main/util/gitPathspec.ts`：`chunkPathspecs`（条数 ∧ 字符双闸 + 单条 4KB 硬拒 + `PathspecTooLongError`）、`parsePorcelainV1Z`（保空白、`R`/`C` 双 NUL `origPath`）。
- `src/main/util/pathIdentity.ts`：`createScopedDirRealpathCache()`（请求作用域祖先目录负缓存，仅 Windows 折叠大小写，保留叶节点 `realpathSync.native`）。
- `src/main/config/engineProbeStore.ts`：16 槽 `(tier, engine)` 无策略存储底座，子集重探绝不写回未请求 `unknown` 占位，代次闸防乱序倒灌；接入 `src/main/ipc/engine.ipc.ts`（10s TTL + `fast`/`full` + `cliUpdateDeps.readCurrent` 单引擎强制现查）与 `src/main/cron/cronRunSupport.ts`。
- `src/main/engine/messageSnapshotPolicy.ts`：标量纯函数快照冷却/截止合并策略，将 `messageStore.ts` 分支从 387 降至 379，`desktopEventProjector.ts` 保持 400/400 零新增分支（`touchActivity` 秒级量化落 `chatStoreHelpers.ts`）。
- `src/main/webbrowser/netBuffer.ts`：`BoundedStreamRing`（O(1) 环形入队/淘汰、延迟物化与延迟脱敏）、`NetLogIndex`（数组+Map 严格同步）、`ByteWatermarkGate`（64KiB 水位门控），100% 兼容既有导出，供后续浏览器抗洪接入。
- `src/renderer/src/hooks/createSharedKeyedQuery.ts` + `useWorktreeMergePrecheck.ts`：`useSyncExternalStore` + `BoundedLruCache(8)` + `requestSeq` 身份校验 + `onEvict` 延后通知，StrictMode 双挂去重、错误保留旧值不死循环；`WorktreeMergeBar` / `WorktreeBranchChip` / `WorktreeMergePanel` 共享单一预检缓存，写后 `invalidate` 防旧态回写。

### 2. 分域收口
- **Git/Changes**：`dirtyFilesFor` 改 `-z --no-renames` + `filterDepLinks` C-escape 解码（修非 ASCII/空格/软链误判）；`gitRead*` 叶子层共享只读信号量(6)，写路径不误包；`sessionGitState` 请求作用域 realpath 缓存与全树回落 fail-closed；`changeTracker.listMerged` 去双跑、`computeDiffScopeFor` 200/16K 双闸；`fsService` 统一 `--no-renames`。
- **Worktree / ShadowGit**：`WorktreeService.repoMutex` 与 `ShadowGit.lockRepo` 委托 `createKeyedMutex`（修 Map 永不删键泄漏）；`shadowGit.refusals` 规范化别名查键（修 Windows 下 `too-large` 2.6 万文件大仓反复重扫）；`runMergePrecheck` 写世代 + `activeWorktreeWriters` 屏障 + 0ms 在途单飞 + 有界漂移重试 + `Promise.all` 并行 entries；`ShadowGitGuard` `startup`-only `skipIfBusy` 两段检查 + `AbortSignal`（显式 `clean`/`gc`/`prune-archived` 绝不跳过，有跳过不推 7 天标记），经 `ChangeTracker.isShadowRepoLocked` → `sessionCoordinatorAssembly` → `SessionManager.shadowMaintenance(mode, opts?)` → `index.ts` 全链接通。
- **CLI 更新**：`globalCliUpdateSemaphore(1) -> withNpmPrefixLock` 固定锁序，`running + aborters` 初始化后获槽，排队取消即时清理、回滚先于释锁；新增独立并发单测。
- **日志与监控**：`logger.ts` 零依赖 `registerSafeLogFieldValues` + `ipcHandle.ts` 启动注入 `Object.values(IPC)`（修 `session:chan********` 盲区）、`sanitizeTrack` 删参考趟、统一 `admit()`、按日合批复用 `writeLine` 签名与失败隔离 ACK；`perfMonitor.noteMainActivity` 零分配有界 stall 归因（仅 `>=500ms` 附带 `activity`），受 `perfLoggingEnabled()` 门控；`memoryPressureRelief` 按既有 `PerfPressure['kind']` 补 `process bloat` 独立分级与冷却，`perfMonitor` 同步按 `processCount` / `processMemoryMb` 触发（**2026-12-25 v1.3.4 修订**：`process bloat` 仅作告警观测，不再由内存阈值触发、不再驱动 JS 堆清理，见下节）。
- **长尾**：`sessionGetUserImages` 切异步冷读 + `preStamp`/`postStamp` 3 次有界重试与 `5001` 降级；`usageLedger` 实例级 `bySessionId` 索引；`worktreeIsolateProbe` 复用单次 realpath 缓存；`repairMigratedWorktrees` 包入写世代。

## 验证与待实测

- 4 套串行 `typecheck`（4GB 堆）全部 PASS（0 errors）；定向 vitest 多轮累计 15+ 文件全绿（终轮 4 文件 54/54），**按契约 417 未跑全量**。
- `hooks-guard` / `perf-hygiene-guard` / `check-deps` / `ui-guard` / `arch-budget-guard`（本会话 0 越界）全绿。
- **待用户实测**：含中文/空格软链 Worktree 立即提交为 `noop`、预检报错时合流面板横幅可见且重试钮可点、启动忙仓 `shadow-git` 日志含 `skippedBusyRepos` 且不推 7 天标记、慢 IPC / 卡顿日志 `activity` 可见明文 `ipc:<channel>`。

## 行为口诀

**「并发先抽原语、缓存必带代次与失效边界；Git 路径一律 `-z` 与字符双闸；启动维护只让路不抢锁；日志白名单按字段精确豁免，解压城区先量化再下结论」**。

## v1.3.4 双端实证收口（2026-12-25 · 代码提交 `927ec0ea5`）

> 后续增量：基于 1.3.3 Linux 9.2h 与 Windows 8.5h 日志复核（`/perf-diagnostics` + 原始 JSONL 分段），在 4.414 底座上做第二轮收口（62 文件，含单测）。判据：**功能设计遗漏补齐 + 公共能力下沉**，经 5 轮独立只读对抗审核（R1–R5）收敛至 0 P0/P1。

### 1. 变更清单热点（`session.changesList`）
- 真因：`shadowGitStaging.ts` scoped `git add -A` 遇 `.gitignore` 路径（如 `AGENTS.md` 强制生成的 `.dev/scope*.json`）失败后，逐路径串行 spawn `git status`（83 路径 ≈ 1.4–3.6s，每 5s 重演，占今日慢样本 91%）。
- `filterScopedRetryPaths` 改 `chunkPathspecs` 分片批量 `git status --ignored --porcelain=v1 -z --untracked-files=all --no-renames`；严格解析器 `parseStrictPorcelainV1Z` 校验 XY 与 `R`/`C` 双 NUL 配对，单分片非零/畸形/无法确认路径 fail-closed 仅该分片退回逐路径；`PathspecTooLongError` 单条超限路径显式失败绝不塞回 argv（契约 737）。
- 新增 `src/main/engine/session/changesListFlightGate.ts`：按 `sessionId\0pathKey` 在飞单飞，绑定本地代次 + `ChangeTracker.diffCacheEpoch` 外部代次 + Promise 身份清理；`sessionLifecycleOpsCoordinator` 的 revert / accept / undoRevert / undoToMessage / link / absorb / revertBuilderSessions 与 `sessionWorktreeCoordinator` 写后/`finally` 精确 `invalidateSession`，消除写后搭车旧清单（契约 116）；`changeTracker.ts` / `changeTrackerList.ts` / `changeTrackerUndo.ts` 补齐 `noteEdit` / `noteToolTerminal` / `noteShellEvidence` / `scanTurnEnd` / `link` / `absorb` / `clearState` / `rebindRoot` / `onTurnStart` 等的 `diffCacheEpoch` 推进与 5s 缓存/在飞代次校验（`clearDiffCaches` 在 `finally` 收口）。

### 2. 用量台账合批与 O(1) 查表
- `UsageLedger` 新增 `appendBatch(items, opts?)`（同 `writeChain` 一次读、按序合并、一次原子写与索引同步）、`getBySessionId` / `getAllBySessionId`（保留重复 `sessionId` 兜底、`Readonly` 防突变），`entries()` 仍保留全量口径（契约 708 完整缓存键不变）。
- 新增 `sessionUsageCheckpointBatch.ts`：抽 `collectInFlightCheckpointBatch` / `markCollectedCheckpointDispatched` / `rollbackCollectedCheckpointDispatched` / `recordCheckpointQuintuple`；`sessionUsageRuntimeCoordinator` 的 `sweepUsageCheckpoints` 与 `checkpointAllInFlight` 多会话走 `appendBatch`（单条仍走 `append` 保既有 spy），写盘失败按引用回滚 `lastWritten` 防丢检查点；`ownUsageCost` / `sessionMaxTurnId` / `authoritativeRowsFor` 改 O(1) 会话索引查表。
- `scripts/usage-timing-guard.mjs`：`appendBatch` 纳入拦截白名单；AST 补齐词法/块/类成员作用域、构造参数属性与 `#private` 字段、`let` 重赋值、参数解构与逆序别名传递跟踪，`--selftest` 补正/反例。

### 3. 引擎目录精准作废与探针底座
- `engineCatalogFacade.ts`：`invalidateEngineSettingsCatalog(opts?)` 新增 `{ engines?, invalidateConfigSnap? }`，拆分「目录作废」与「CLI 配置快照作废」；`invalidateKimiCatalogCaches({ invalidateConfigSnap? })` 同步；`index.ts` 的 `antigravity-account` / `opencode-watcher` / 槽位与目录事件、`rpcHandler.ts` 隐藏模型副作用均只清目录不连坐 8 引擎，仅 `kapHost.onServerOwnershipChange`、CLI 升级完成（按 `outcome.engine`）与设置/路径变更才清配置快照。
- `loadEngineConfigsSnap` / `loadSingleEngineConfigSnap` / `loadEngineConfigsSubsetSnap` 接入 `engineProbeStore`（`tier: 'full'`）：缺槽补探仅探缺失/过期/`unknown` 子集、子集只写请求槽；`unknown` 不落缓存（契约 863）；新增 `engineConfigGeneration(engine)` 单引擎代次与 `fullSnapMemo` / `LatestWinsGate` 守卫，防止合流旧快照配新 revision 或外部单引擎作废后仍搭车旧在途（契约 872）；`rpcSessionRoutes.ts` 水合守卫改用目标引擎单引擎代次，`engine.ipc.ts` 刷新后同步 `configGeneration`。
- `resolveOmp.ts`：`fetchOmpCatalogCached(false)` 改 60s SWR（过期先返旧目录并后台刷新，失败不写缓存）；`engineCatalogFacade` 对 `ompRaw` 加 `OMP_CATALOG_BUDGET_MS = 5_000` 硬预算（契约 173）；`ompRuntimeSync.ts` 对齐过期目录剔除已删模型语义。
- `metadataInvalidation.ts` 失效器签名透传 `opts.engines`，`engineCliUpdate.ts` 升级/回滚后精确作废目标引擎槽位。

### 4. 主进程归因、内存止血与预算
- 新增零 `electron`/`logger` 依赖叶子 `src/main/system/mainActivity.ts`：`noteMainActivity`（`perfLoggingEnabled()` 门控、命中既有键零分配、键数封顶 32、标签 ≤64 字）、`takeActivitySummary`、`recordLatestDiagnosisSummary` / `getLatestDiagnosisSummary`（10 分钟 TTL）；`perfMonitor.ts` 复导保持公开 API 不变，`perf.main event loop stall`（`>=500ms`）附带 `activity` 摘要，`perf.main window` 增 `managedChildCount` 与最近诊断子进程摘要。
- `remoteService.ts` 在认证与限流之后记 `rpc:<method>`；`messageStore.ts` 快照入口记 `store:snapshot`；`gitRunner.ts` 统一 `execGit` 叶子记聚合 `git`（防双计与 32 键溢出）；`shadowGit.ts` 记 `git`；`diagnostics.ts` 报告回填子进程摘要。
- `memoryPressureRelief.ts`：Windows 1.3.3 实证 `process bloat` 142 次 relief 中 103 次 0 回收（现有 reclaimers 仅清主进程 JS 堆缓存），移除 `PROCESS_MEMORY_WARN_MB` / `PROCESS_MEMORY_CRITICAL_MB` 阈值与 `process bloat` 的 JS 堆清理（保留 `classifyProcessPressureLevel` 按进程数分级与告警，`handlePressure` 对非 `memory pressure` 直接跳过），`perfMonitor` 同步只按 `processCount` 判定进程膨胀；契约 846 的 V8 堆/大对象治理不变。
- `channelPerfPolicy.ts`：`engine-cli:update` 与新增 `engine-cli:rollback` 的慢告警预算调至 `180_000ms`（串行外部 npm 升级/回滚天然分钟级，不再污染 2s 交互慢 IPC 榜）。

### 5. 浏览器流抗洪 Step 1 与渲染层降噪
- `webBrowserTypes.ts` / `netCapture.ts` / `webAgentBridgeHost.ts`：`netAgentStreams` 切 `BoundedStreamRing<NetAgentStreamFrame>`（常规帧 O(1) 入环、读时惰性脱敏；超 128KiB 单帧经自定义 `truncate` 先有界预截断脱敏再裁尾，守契约 846）；`frames` 为兼容读视图且注明未脱敏契约，所有消费经 `materializeStreamFrame`；`trimUtf8TailSafe` 统一从 `netBuffer.ts` 导入；`ByteWatermarkGate` 接入 `trimGlobalGroupsNetBodies`（64KiB 净增长门控），并修正 `shouldRun` 高水位之上 ratchet 死区（`clamped < lastCheckedBytes` 下调）。
- `App.tsx`：`web:sync-sessions` 按 `{id, root, archived}` 排序拓扑签名去重，IPC 瞬态失败仅当签名未前进时回滚签名以便重试。
- `desktopEventProjector.ts` / `chatStoreRuntime.ts` / `renderer/src/log/perfMonitor.ts` / `shared/perfBudgets.ts`：`ProjectorPerfTracker.wrapSet` 仅在函数式 updater 返回新引用（`!Object.is(next, s)`）时计有效 `set`；`unwrapProjectorSet` 供 `scheduleActivityFlush` / `scheduleEvictSessionHistories` 绑定原始 `set`；`noteBatch` 统计 `batches` 与 `activeSessions`；`projectorStorm` 预算改抓真实退化（`forcedRehydrates >= 1` / 合批失效 `envelopePerSet < 0.85` 或 `setsPerBatch > 2.5` / `sets >= 1800` 即 >60fps 上限），窗口因休眠/后台节流拉长时按 `windowMs/30s` 等比缩放（契约 686 / 757）；`kimiCatalogSync.ts` 幂等分支返回原 `state` 保持引用相等短路。

### 验证与待实测（按契约 417 未跑全量）
- 4 套串行 `typecheck`（4GB 堆；node / web 含全部门禁自检 / mobile / tests）全部 PASS；`typecheck:web` 链 40 项静态守卫与自检全部 PASS（`hooks-guard` / `arch-budget-guard` / `check-deps` / `check-engine-literals` / `contract-verify` / `usage-timing-guard` 含 `--selftest` / `perf-hygiene-guard` 等）。
- 定向 vitest 26 文件 **335 例**全绿；接缝包命中 13 包 215 文件 **3376/3377 例**通过（唯一失败为既有无关的 `engineCompatibilityModelSwitch.test.ts` codex 模型热切用例）；`oxlint` 68 个范围文件 0 错 0 警。
- **待用户实测**：含 `.gitignore` 路径会话打开变更面板不再出现秒级 `changes.list`、写/撤销后立即反映新态；设置 → 引擎单引擎刷新不连坐其他引擎；`process bloat` 不再每分钟刷屏空转；内置浏览器大流页面无内存膨胀且流条目超预算驱逐后不泄漏未脱敏原文；健康 1:1 流式推送不再误报 `projector storm`。

### 行为口诀

**「变更清单失败回退按分片批量、写后必换代次；台账检查点按批落盘、按会话查表；目录变化只清目录不连坐配置快照；进程膨胀无回收器不空转；流帧进环延迟脱敏、超限先脱敏再截断；投影风暴只认真实退化与 60fps 上限」**。
