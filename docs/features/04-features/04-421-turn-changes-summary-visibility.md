# 4.421 本轮文件变更入口按回合确有变更双端显隐（2026-12-28）

> [← 返回模块目录](README.md) / [按周变更索引](../00-changelog.md)

## 1. 背景与问题

工作模式主会话的「本轮文件变更」能力（`TurnChangesPopover` / 移动端 `ⓘ` 信息卡内折叠入口）早期采用**点击后懒加载（零预取）**：桌面端在回合统计行 `ⓘ` 右侧常驻外露 `FileDiff` 小图标，移动端在 `ⓘ` 信息卡内常驻展示「本轮文件变更」行。

入口是否显示仅由前端 `buildTurnPromptIds(messages, sessionCreatedAt)` 决定——只要消息段里存在非 steer、非 `sentAsGoal`、非继承（`isInheritedTurnEnd`）的用户提问，对应 `turn_end` 就绑定 `promptMessageId` 并渲染入口，**完全不区分该轮是否真的改过文件**。

后果：
- 纯问答、只读探索、无文件产出的工具调用回合同样常驻显示入口，用户点开后只看到「本轮未记录到文件变更」；
- 同一回合内新建临时文件后又删除（净变更为空 `netNoop`）的回合也会显示入口；
- 用户明确要求：**该轮有文件变更，才显示按钮；双端一起；按钮/入口保持原样。**

判据：**功能设计遗漏补齐（入口可见性与回合真实产出对齐）**——既有设计只按「是否有可查询的用户提问 mark」外露入口，未设计「按该轮实际非零净变更台账记录过滤入口」的链路。

## 2. 显隐判据（唯一口径）

双端统一复用主进程 `changeTracker` 台账作为唯一权威（严禁用消息流里的 `Edit`/`Write` 工具卡代替——Bash/脚本/MCP 也能改文件，失败编辑也不一定产生净变更）：

- **显示**：该提问 `messageId` 在主进程台账 `s.marks` 中有匹配，且其匹配到的已落账物理回合记录（`s.turns`）聚合分桶（`buildTurnFileBuckets`）后**至少存在 1 个非 `netNoop` 的文件桶**（`!(firstStatus === 'added' && lastStatus === 'deleted')`）。
- **隐藏**：
  - 纯问答 / 无 `turns` 落账记录（`no-record`）；
  - `unsettled`（刚结束、`scanTurnEnd` 尚未落账；结算完成后由失效推送自动补显）；
  - `expired`（超出 `MAX_MARKS = 100` / `MAX_TURNS = 200` 保留上限）；
  - 纯 `netNoop` 回合（同轮新建又删除，混合回合中只要还有任一非 `netNoop` 文件仍显示）；
  - 破坏性快照拒因 `shadow-disabled`（`drive-root` / `too-large`）；
  - 非工作模式、Sidechat、赛马会话、XAgent / raceRole 派生子会话或无 `cwd` 会话（`isTurnChangesEligible` 与 RPC `requireTurnChangesWorkSession` 双重把关）；
  - `buildTurnPromptIds` 已排除的 steer、Goal（`sentAsGoal`）、继承回合、重试/后台续跑无新提问回合。

## 3. 关键实现

### 3.1 主进程：零 git 子进程的会话级台账摘要
- `src/main/engine/changeTrackerTurnChanges.ts`：
  - 抽出 `matchMarkTurnRecords`（按 `turnSeq` 或时间窗口匹配 `TurnRecord`）与 `isBucketNetNoop` 供 `resolveTurnWindow` / `projectBucketToFile` 与新摘要函数同源复用，避免两套判据漂移；
  - 新增 `runTurnChangesSummary(host, sessionId, root)`：`awaitRebind` → `ensureLoaded` → `ensureCanonicalPaths` → `shadowCheckForRoot`（仅破坏性拒因短路空集）→ 遍历 `s.marks` 去重，逐个复用 `buildTurnFileBuckets` 判是否存在非 `netNoop` 桶，返回 `TurnChangesSummaryResult`（`{ messageIds: string[] }`）。**全程零 git 子进程、零锁竞争、只读台账**（区别于逐轮 `turnChanges` 列表查询可能携带的 `unverifiedTurn` 标记，摘要不因 `unverifiedTurn` 排除已有落账记录的回合）。
- 应用层与服务层：
  - `src/main/engine/session/turnChangesOps.ts`：`runSessionTurnChangesSummary` 复用 `isTurnChangesEligible` 门禁；
  - `src/main/engine/session/sessionLifecycleOpsCoordinator.ts`、`src/main/engine/SessionManager.ts`：`turnChangesSummary(sessionId)` 薄透传；
  - `src/main/engine/changeTracker.ts`：`ChangeTracker.turnChangesSummary(sessionId, root)`。

### 3.2 通道：IPC / Preload / 远程 RPC / Dev Harness 隔离
- `src/shared/ipc.ts`：`IPC.sessionTurnChangesSummary = 'session:turn-changes-summary'`，`CyberSlotsApi.sessionTurnChangesSummary(sessionId)`；
- `src/preload/index.ts` 与 `src/main/ipc/session.ipc.ts`：桥接并委托 `sessions.turnChangesSummary(sessionId)`；
- `src/main/remote/rpcWorktreeFsHandlers.ts` / `src/main/remote/rpcWorktreeRoutes.ts`：新增 `session.turnChangesSummary`，抽出 `requireTurnChangesWorkSession` 供 `sessionTurnChanges` / `sessionTurnChangesSummary` / `sessionTurnFileDiff` 三处共用（允许已归档 work 会话回查，拒绝 `sidechat` / 非 `work` / `xagent` / `raceRole`）；
- `src/main/devHarness/isolationPolicy.ts`：加入 `ownedSessionChannels` 与 `ownedRpcMethods`，走 `requireOwnedSession` 沙盒归属校验。

### 3.3 共享纯函数与桌面端
- `src/shared/turnChanges.ts`：
  - `normalizeTurnChangesSummaryResult(raw)`：防御式校验载荷，剔除空白、超长（>128 字符）、非字符串并去重为 `Set<string>`；
  - `filterTurnPromptIds(turnPromptIds, changedIds)`：仅保留 `promptId` 在 `changedIds` 中的 `turn_end.id → promptMessageId` 映射；
  - `stringSetsEqual(a, b)`：按内容比较字符串集合。
- `src/renderer/src/hooks/useTurnChangedPromptIds.ts`：
  - 仅在 `allowTurnChanges`（桌面 `meta?.chatMode === 'work' && Boolean(meta?.cwd) && !meta?.sidechat && !meta?.raceId`）时调用一次 `sessionTurnChangesSummary`，并订阅 `chatStore.changesRefreshTick[sessionId]`（由既有 `sessionChangesInvalidated` → `refreshSessionChanges` 驱动）自动刷新；
  - 切会话当帧即返回空 `Set`（`state.sessionId === sessionId` 校验），杜绝旧会话按钮闪现；`genRef` 代次守卫防迟到响应覆写；
  - 内容相等时复用旧 `Set` 引用；同会话瞬态请求失败保留旧集合，仅换会话失败回空；摘要拉取失败通过 `rlog.warn('turnChanges', ...)` 记录摘要日志。
- `src/renderer/src/components/MessageList.tsx`：`rawTurnPromptIds`（`buildTurnPromptIds`）经 `filterTurnPromptIds` 过滤后再下发 `promptMessageId`；`TurnStats` 已有的 `hasTurnChanges` 折行测量依赖与 `TurnChangesPopover` 外观均未改动。

### 3.4 移动端
- `mobile/src/pages/session/mobileTurnChanges.ts`：
  - `resolveMobileTurnPromptIds` 新增可选 `changedPromptIds` 参数，保留既有 `MessageWindow.gap` 缺口分段防跨缺口错绑逻辑，分段合并后统一走 `filterTurnPromptIds`；
  - `useMobileTurnPromptIds(session, msgWindow, refreshTick = 0, fetchSummary?)`：在非工作模式 / 缺 `cwd` / 缺 `createdAt` / `msgWindow.sessionId` 不匹配时 fail-closed 返回空；带 `genRef` 代次守卫、切会话当帧清空、等值复用引用、失败保留同会话集合。
- `mobile/src/pages/SessionPage.tsx`：注入 `fetchTurnChangesSummary`（`client.call('session.turnChangesSummary', { sessionId }, 15_000)`），当 `connState === 'ready'` 时启用，并传入既有 `changesExternalTick`（由 `session.changesInvalidated`、前台恢复、终端面板关闭返回共同驱动）作为刷新信号。移动端 `TurnStats.tsx` 外观未改（`ⓘ` 内折叠入口按需显隐）。

## 4. 边界与交互行为说明

- **刚结束回合短暂延迟出现**：回合结束后 `scanTurnEnd` 异步落账完成前状态为 `unsettled`，入口先隐藏；落账后 `notifyChangesVisible` → `sessionChangesInvalidated` → `changesRefreshTick` / `changesExternalTick` 触发摘要重拉，入口自动出现（纯问答回合不闪烁）。
- **点击列表仍是懒加载**：摘要接口只返回 `messageId` 列表；用户点开 `TurnChangesPopover` / 移动端折叠行时才调用既有 `sessionTurnChanges` 拉文件清单与增删行数，展开行为、diff 预览与文案与之前完全一致。
- **不写进 `turn_end` 消息字段**：`undoRevert`、台账容量裁剪与后台补账都会改变台账事实，摘要从内存台账实时派生，避免持久化消息与台账失配。

## 5. 测试与验证

- 新增/扩展测试：
  - `src/shared/turnChanges.test.ts`：摘要载荷归一化、`filterTurnPromptIds` 过滤、`stringSetsEqual`；
  - `src/main/engine/changeTrackerTurnChanges.test.ts`：`runTurnChangesSummary` 对纯问答、纯 `netNoop`、混合文件、旧台账无 `turnSeq`、空 `stats`、重复 mark 与破坏性/瞬时快照拒因的分流；
  - `src/main/engine/session/turnChangesOps.test.ts`：`runSessionTurnChangesSummary` 对非 work / sidechat / race / xagent / 无 `cwd` 会话拒绝且不调用底层；
  - `src/renderer/src/hooks/useTurnChangedPromptIds.test.tsx`：禁用零 IPC、`changesRefreshTick` 刷新与等值引用保持、切会话当帧清空与迟到包丢弃、瞬态失败保留同会话集合；
  - `mobile/src/pages/session/mobileTurnChanges.test.ts`：`changedPromptIds` 过滤与缺口分段联动。
- 已执行（按契约 417 未跑全量）：上述定向 Vitest 与 `test/streamKernel.imports.test.ts`、`MessageItem.turnStats.test.tsx` 等全部通过（开发期将 Hook 从 `components/stream/` 迁至 `hooks/` 以满足 stream 内核依赖边界）；`oxlint` 0 警告 0 错误；`typecheck:node` / `typecheck:mobile`、`hooks-guard`、`ui-guard`、`rpc-wire-parity-guard`（`missing 0`）、`ipc-surface-parity-guard` 通过；`run-seam-tests.mjs` 152 文件 150 通过（余 2 项为并行会话改动所致）。
- **待用户实测**：桌面与移动端工作模式主会话分别发纯问答与改文件提问，确认前者底行 `ⓘ` 右侧（桌面）/ `ⓘ` 卡内（移动端）不出现「本轮文件变更」入口，后者在回合结算后自动出现且点开列表与 diff 预览正常；切会话无旧入口闪现。
