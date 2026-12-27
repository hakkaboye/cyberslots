# 4.417 手机端尾窗可变消息定向刷新、终态 taskProgress 回放与叠加层单调收敛

> 2026-12-25 落地 · 针对 `f21d5a89` 锁屏唤醒后 3 张已完成子代理卡永久停在运行态、卡面进度行冻结在旧命令、点开详情先闪旧步再跳新步的全链路收口。

## 背景与判据

- **事故链**：3 张运行中子代理卡内联 ~4.14 MiB 转录，把手机端 `pageLimitBySession` 自适应压到 3；锁屏后 `session.invalidate` 未被隐藏态抑制，后台空跑 6 次 `refetch` 再次压死页长；桌面子代理完成后手机断连休眠，重连已 `resume: 'stale'`，`getMessagesTail(limit=3)` 只回末尾 3 条，`mergeTailWindow` 保留旧 `prefix` 中的 3 张 `in_progress` 旧卡且再无路径回刷；`taskProgressOverlay` 又用锁屏前的旧 `line` 覆盖了新转录；点开抽屉先渲染旧 114 步，约 1 秒后 `session.workflowTranscript` 返回 137 条 / 115 步才跳变。
- **判据**：**功能设计遗漏补齐 + 公共能力提取** —— `mergeTailWindow` 假设 `tailStart` 之前的 `prefix` 永不原地变化；`SessionPage` / `SideChatOverlay` / 赛马泳道各自拼装尾窗刷新；终态 `session.taskProgress` 被回放折叠与隐藏抑制吞掉；客户端回前台 `hidden:false` 解锁不对称。修复涉及新增协议可选字段、跨端共享判据与多视图统一编排，并非单点代码 bug。

## 1. 跨端可变消息判据与协议字段单一真源

- `src/shared/remoteMessageRefresh.ts`：双端共享 `isMutableMessage` 与限额常量（`MAX_TAIL_REFRESH_IDS=32`、原始数组硬上限 256、单 ID ≤128、单帧预算 `MAX_TAIL_REFRESH_BYTES=2 MiB`、`estimateRemotePayloadBytes` 轻量估算不 `JSON.stringify`）。覆盖 `tool_call`（`pending`/`in_progress`/`proposed` 与活跃 `workflow`，刻意保留 `bgFallbackSettled` 在途卡）、`streaming` 文本/思考、未实施 `planDoc`、未完成 `plan`（跳过 `sessionLevel`）、未答 `permission`/`ask_user`、未终止 `error.retry`、未交付/已重开 `raceResult`。
- `session.getMessagesTail` 与 `race.messages(tail:true)` 新增可选 `refreshIds` + `refreshSettledOnly`，响应新增可选 `refreshed` + `remainingRefreshIds`；旧桌面忽略新字段、旧客户端不传则线网逐字节不变。`refreshSettledOnly:true` 跳过仍在途大卡（常规高频 `refetch` 零大卡重下，一旦转终态被契约 225 自动 defer 到 ~2 KB 立即随拍带回）。
- 服务端切片 `src/main/remote/sessionMessageReads.ts` / `raceMessageReads.ts` 复用同一 `resolveTailRefreshedSlice` 与既有异步冷读 + 3 次戳校验（契约 863），不新增 RPC 路由、不动 `rpcHandler.ts` 枢纽；单帧按 2 MiB 估算预算拆批并保证至少推进 1 条，溢出 ID 经 `remainingRefreshIds` 交客户端续拉。

## 2. 手机端共享尾窗编排与原地 patch

- `mobile/src/pages/messageWindow.ts`：`collectMutableWindowIds` 优先采集 gap 前缀 / `tailHint` 之前的前缀可变卡（防尾窗突发项饿死前缀），`patchWindowMessages` 按 `id` 原地替换且不改 `start`/`total`/`gap`/顺序，`mergeTailWithRefreshed` 合并尾窗与窗外刷新。
- `mobile/src/store/tailWindowSync.ts`（新共享编排层，严禁 import `remoteStore.ts`）：统一服务 `SessionPage`（`useSessionMessages` / `useSessionActions`）、`SideChatOverlay` 与赛马泳道；`runSessionTailRefreshSync` 负责 `refreshIds` 构造、`adaptive` 页账本只度量 `items`、溢出拆批续拉、`dirtySessionIds`/`stale` 水位自动升级、`reqSeq` / `committedReqSeq` / `committedFullReqSeq` / `resetGen` 乱序与跨会话隔离、`activeRequests` + `activeDrains` 协同保活 `itemUpdatedSeq`、`guardTailAgainstFresherItems` 防慢回包倒覆新终态、`coveringDrainSeq` / `coveringDirtyCutoff` 防同水位常规刷新自升级掐断续拉；拆批遇瞬时网络错返回 `false` 驱动前台重试。
- `mobile/src/services/remoteRpc.ts`：`loadTailWindow` / `loadRaceTailWindow` 透传刷新参数并归一 `refreshed`/`remainingRefreshIds`；`drainRemainingRefreshIds` 强守前向推进（剩余长度严格递减）与最大轮次上限。
- 接线：`useSessionMessages.ts` 的 `refetch` 走共享编排（`messagesInvalidated` 在页面 hidden 时跳过、`client.onRefresh` 触发前台 `stale` 重连对账）；`useSessionActions.ts` 的 undo 对账改走 `refs.refetchRef.current()`；`SideChatOverlay.tsx` 复用共享编排并跳过 `forkSeedCount` 父种子；`raceMessageWindow.ts` 维护 `laneCommittedTailSeq`/`laneCommittedFullSeq` 与 `laneCovering`，先到成功包照常提交、仅被已提交更新包取代才淘汰旧包。

## 3. 终态 taskProgress 回放、隐藏态与可见性对称

- `src/shared/remoteEventContracts.ts`：显式终态白名单 `completed | failed | canceled`（`isTerminalTaskProgressEvent`），`stripTaskProgressTranscriptForResume` 剥离 `transcript`（不截断），`taskProgressEntityKey` / `taskProgressReplayDedupeKey` 供回放环同卡去重，`isCompactHiddenTaskProgress` 限定 ≤16 KiB 轻量终态放行；`session.taskProgress` 的 `replay.kind` 仍保持 `stream-fold`（守契约 638 与 W6 守卫）。
- `src/main/remote/remoteSessionResume.ts`：终态 `session.taskProgress` 除继续折叠 `session.invalidate` 外，另以剥离 `transcript` 的轻量帧入回放环；同卡重开（Wave 2 / `runEpoch` 重试）驱逐旧终态条目；隐藏连接放行轻量终态但仍登记 `dirtyByConn`，回放倒序去重按卡片实体留末条。
- `mobile/src/rpc/client.ts`：新增 `clientSessionDirtyCutoffMap`（`readClientSessionDirtyCutoff` / `consumeClientSessionDirtyCutoff` compare-and-delete）与 `readClientStaleResumeAt`；`setPageVisible(false)` 仅旧桌面 `-32601` 才清 `sentHiddenToHost`，`ensureForegroundConnection` 补齐 `hidden:false` 对称解锁并用 `visibilitySeq` 防乱序回包覆写。

## 4. 叠加层单调性与权威收敛

- `mobile/src/store/taskProgressOverlay.ts`：`compareOverlayGeneration` 与 `applyTaskProgressEvent` 统一把缺省 `runEpoch`/`wave` 归一为 1；`isBaseTranscriptAhead` 让 `progressLine` 与 `activity` 仅在该源更靠前时覆盖（禁止陈旧 `overlay.line` 倒压新转录）；`msgTerminal && !overlayTerminal` 时屏蔽旧 `in_progress` overlay 转录（已完成 deferred 卡直接走按需拉取，不再先闪旧步）；修双非终态分支 `bgFallbackSettled`/`status` 倒退；新增 `reconcileTaskProgressWithMessages`（仅遍历新拉回的权威消息，保留 `overlayAhead` / 已展开终态 deferred 卡，清除过期代次、陈旧活跃态、已内联终态与已被权威转录领先的 overlay）与 `pruneTaskProgressBefore`，`collectOverlayActiveMessageIds` 供 `refreshIds` 采集领先 Wave 2 overlay 卡。
- `mobile/src/store/remoteStoreEvents.ts`：宿主重启 / 热重置换代按 `gateEpochChangedAt` 单次消费 + 活连接 `producerEpoch` 换代取最大水位裁剪旧 overlay，首轮 `session.list` 失败时同步 `remoteSyncGate.getAuthoritativeEpoch()` 防恢复轮次二次误剪。
- `mobile/src/store/syncRequestGate.ts`：暴露 `getEpochChangedAt` / `getPullStartedAt` / `getAuthoritativeEpoch` 支撑精准换代水位。

## 5. 关键文件

- 共享与主进程：`src/shared/remoteMessageRefresh.ts`、`src/shared/remoteEventContracts.ts`、`src/main/remote/sessionMessageReads.ts`、`src/main/remote/raceMessageReads.ts`、`src/main/remote/rpcSessionReadHandlers.ts`、`src/main/remote/rpcRaceHandlers.ts`、`src/main/remote/remoteSessionResume.ts`。
- 移动端：`mobile/src/pages/messageWindow.ts`、`mobile/src/services/remoteRpc.ts`、`mobile/src/store/tailWindowSync.ts`、`mobile/src/store/taskProgressOverlay.ts`、`mobile/src/store/remoteStoreEvents.ts`、`mobile/src/store/raceMessageWindow.ts`、`mobile/src/store/syncRequestGate.ts`、`mobile/src/rpc/client.ts`、`mobile/src/pages/session/useSessionMessages.ts`、`mobile/src/pages/session/useSessionActions.ts`、`mobile/src/components/SideChatOverlay.tsx`。

## 6. 验证与待实测

- 定向 24 个测试文件 **366 例**全绿（含新增 `tailWindowSync.test.ts`、`SessionPage.staleSubagentReconcile.test.tsx` 与 `sessionMessageReads` / `remoteSessionResume` / `remoteStore.taskProgress` / `raceMessageWindow` / `client.pingFailover` 回归）；接缝包命中 5 包 74 文件 **981 例** + 8 项守卫脚本全绿；`typecheck:mobile` / `typecheck:tests` 通过，本会话 18 个生产文件 `oxlint` 0 警告 0 错误，`arch-hub-guard` / `rpc-wire-parity-guard` / `check-deps` / `perf-hygiene-guard` / `hooks-guard` 等静态门禁通过（按契约 417 **未跑全量**；`typecheck:node` / `typecheck:web` 的临时报错均落在其他并行会话在途文件）。
- **待用户实测**：① 桌面运行多张重转录子代理卡，手机锁屏/切后台，待子代理全部完成并继续输出多条新消息后解锁回前台，期望无需切会话即原地收敛为终态、旧进度行消失且不丢历史；② 多张 >2 MiB 在途前缀卡在持续输出中被拆批续拉时，期望逐张平滑收敛不卡死；③ SideChat / 赛马「执行过程」抽屉锁屏恢复与主会话 Undo 回退后，幸存前缀活跃卡同步更新。

## 7. 行为口诀

**「尾窗前缀不是不可变：可变卡随 `refreshIds` 定向回传、按 2 MiB 拆批原地 patch；终态 taskProgress 剥转录进回放环、轻量帧放行隐藏连接但仍记脏水位；overlay 只认代次与转录领先，旧的线不许盖新的步」**。
