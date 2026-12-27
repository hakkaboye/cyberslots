# OMP 1 MiB 出站单帧字节闸与闭合回合副本分叉

> 归属：会话种子与分叉（`src/main/engine/session/sessionSeedShrink.ts`、`src/main/engine/session/sessionForkHelpers.ts`）+ omp 插件与转录读写（`src/main/engine/plugins/omp.plugin.ts`、`src/main/engine/compactionReaders.ts`）
> 相关契约：849（交接估算双闸单位分离）、850（`contextSeed` 外置落盘）、876（出站单帧字节闸与闭合回合文件副本）、895（延迟落盘引擎会话锚点与降级公告防自污染）
> 代码提交：`c5a660f33`（字节闸与 title-first 头部解析）、`debc199c4`（title-first 校验与分叉）、`188816743`（延迟落盘与降级公告自污染全链收口）

## 背景

用户报障：超长对话（中文正文 / 大量工具输出）切 sidechat 或 fork 时，omp 首问直接失败，日志报「消息超过单帧上限」。omp 出站 RPC 按 UTF-8 字节硬限 1 MiB 且**不分片**，而交接种子此前只有两道闸：窗口 token 闸与 `handoverSinglePromptLimit` 字符闸（契约 849）。中文一字 3 字节、JSON 转义再把引号/换行放大到 2–6 字节，字符数远低于上限时字节早已越界。

第二处缺口在文件级分叉：源 omp 会话忙态（回合在跑）或发生中断收敛时，转录尾部可能停在悬空 `toolCall`（没有对应 `toolResult`）或未闭合回合，原实现整文件复制，副本首问即被引擎判为非法续接；fork 快照校验或提交失败时已写出的 `.jsonl` 副本也没人清理，形成孤儿文件；sidechat 删除后其专属转录同样残留。

判据：属**功能设计遗漏补齐** —— 交接种子只规划了字符 / token 两道闸，未规划「出站单帧 UTF-8 字节」这道物理硬闸；fork 只规划了冷态整文件复制，未规划忙态 / 中断收敛时「副本必须停在闭合回合边界」。不是实现与既定设计相悖的纯代码 bug。

## 落地

### ① 字节硬限声明与预算单一真源

- `EngineManifest` 新增可选 `handoverSinglePromptByteLimit`（`src/shared/engines/manifest.ts`），omp manifest 声明 `1_048_576`（`src/shared/engines/omp.manifest.ts`）；只允许「出站按字节限帧且不分片」的引擎声明，其余引擎该字段缺省、返回 `undefined`，原字符 / token 路径零行为变化。
- `historySeed.ts` 新增 `jsonStringPayloadBytes(text)`（`JSON.stringify` 后 UTF-8 字节数 −2，精确计入转义）与 `handoverSeedByteBudget(engine)`（硬限 − `SEED_FRAME_RESERVE_BYTES` = 64 KiB，预留信封 / 工作区事实 / 只读约束 / 附件注记 / 用户提问），`textSeedFits` 在字符闸之外同步执行字节闸。
- `serializeHandoverForEngine` 统一从 manifest 推导字节预算并向下传递，各调用点不再各自推导。

### ② 序列化二次收敛与存量种子硬截断

- `serializeHandoverHistory(messages, budgetChars, { maxJsonBytes })`：先按字符预算序列化，字节仍超限则按「当前字符预算 × 字节上限 / 实测字节 × 0.96」迭代收敛（≤ 8 轮），保证返回文本落在字节闸内；剩余预算连 `<history>` 信封固定开销都装不下时返回空种子，绝不返回超限空壳。
- 钉住的压缩摘要自身超预算时按字符 + 字节双限硬截断，并保留 `HISTORY_SEED_CLOSER` 收尾锚点，保证后续 `stripPriorHistorySeed` 能干净剥离整段旧种子。
- `clipSeedToJsonBytes(seed, maxJsonBytes)` 处理**存量已卡死**的 `contextSeed`：二分查找 + `cutText` 截断，优先保留带「历史种子超出单帧上限已截断」标记与 `<history>` 头的形态。
- `sessionForkHelpers.serializeSeedWithSuffixReserve` 在拼接尾部附注（如隔离注记）时，先按附注字符数与 UTF-8 字节预留，再给种子分配剩余预算；附注自身占满预算时直接放弃种子，不发半截内容。

### ③ 运行期自愈（`src/main/engine/session/sessionSeedShrink.ts`）

- `shrinkContextSeedIfNeeded` 区分「窗口预算」与「引擎物理单帧字节硬限」：物理超限时**即使 `contextSeedIsHandover` 也允许自愈收窄**（纯字符超窗时仍按原语义跳过交接种子）。
- `buildShrunkSeed` 从消息库重新切片，按窗口预算 + 可选 `maxJsonBytes` 重序列化；无消息源时退回 `clipSeedToJsonBytes` 硬截断存量种子。
- `applyShrunkSeed` 回写收窄后的种子并同步 `branchSeedTokens` 与水位快照；`frame-limit` 原因走 `persistMetasNow()` 立即落盘，避免下一问又拿到同一颗超限种子。
- `clampPromptSeedToFrameLimit` 在最终组帧前（已拼 `workspaceFacts` / 只读约束 / 附件注记 / 用户提问）再复核一次：按 `jsonStringPayloadBytes(engineText) + 附件注记 + 4096 字节信封余量` 估算，超限则按差值收窄种子并原位替换，种子被压空时 `seedAttached = false`，不发送半截种子。

### ④ fork 副本收敛到闭合回合（`sessionForkHelpers.ts` / `compactionReaders.ts`）

- 插件能力位 `supportsTrimmedFileFork`（omp = `true`）与统一判据 `resolveForkFileLevel`：仅当「文本种子分叉（`seedOnly`）+ 源不在压缩 + 账号槽未切换 + 运行时 ensure 未失败 + 无未消费种子 + 场景允许」时，才对副本追加 `{ trimToClosedTurn: true }`。
- `trimOmpLinesToClosedTurn` 沿活跃分支（`activePiFamilyBranch`）重放，记录最后一个**闭合回合**边界：回合内未完成的 `toolCall` 没有对应 `toolResult`、末条 assistant 仍在等结果都算未闭合；保留 `session` 头与 `title` 行，其余截到闭合边界；**零闭合回合直接返回 `undefined`**，让调用方回退文本种子，而不是产出引擎不认的副本。
- 源转录始终只读：副本用新 `uuidv7` 重写头部 `id` / `timestamp` / `cwd`，原子写入目标 cwd 的 omp 会话目录；副本判定、失败回滚（`rollbackFailedFork` / `commitForkOrRollback`）与文本种子构建（`buildForkTextSeed`）收口同一模块，普通 fork、sidechat、隔离 worktree 三入口共用。
- 副本在快照校验或提交失败时由 `removeOmpForkFile` 异步清理（`force: true`，失败只记 warn），不留孤儿 `.jsonl`。

### ⑤ sidechat 转录清理与恢复目标校验

- 插件能力位 `removeUnsharedSidechatTranscript` + `removeUnsharedSidechatOmpTranscript`：会话删除时只删「本会话 sidechat 专属、且没有其他会话仍解析到同一路径」的 omp 转录，路径必须落在 omp `sessionsRoot` 内且会话存储探测已验证（`storage.verified`），否则返回 `skipped`；删除失败只记 warn，不阻塞会话清理。
- `isMissingResumeTarget(engineSessionId, cwd)` 增加 `cwd` 入参（omp 会话文件按 cwd 定位），omp 实现先用 `resolveOmpResumeTarget` 定位、再用 `isValidOmpSessionFile` 校验文件头（按 8 KiB 块有界读、上限 1 MiB 对齐上游，`O_NONBLOCK` open + `fstat` 拦截 FIFO/目录）：物理首行至多 1 条合法 256 字节定宽 `type: 'title'` 槽（严格对齐 OMP `parseTitleSlotObject`，拒绝 BOM+title），其后首个非空记录必须是 `type: 'session'` 头；`forkOmpTranscript` / `trimOmpLinesToClosedTurn` 复用同一头部解析，保留前置 title 槽并重写 session 头的 `id` / `timestamp` / `cwd`。空串 / 缺失 / 空文件 / 坏头 / 非法前置一律判缺失，恢复前不再把坏文件当可续接目标，也不再把 OMP 19.x title-first 合法文件误判为缺失。

## ⑥ 延迟落盘会话锚点与降级公告防自污染（`188816743` · 契约 895）

- **延迟落盘严守契约 604**：OMP 19.x 与 Pi 同源存在 `#shouldHaveSessionFile()` 门，首条助手消息落盘前不会写出 `.jsonl`。`OmpAdapter` 新增 `setReportedSessionRef` / `syncPersistedSessionFile`，与 `OMP_PLUGIN.isMissingResumeTarget` 严格共用 `resolveOmpResumeTarget` + `isValidOmpSessionFile`：未落盘前 `start()` 一律上报空 `engineSessionId`（`approvalMode.hasSession()` 仍认 `rawSessionRef`，切审批档重启不携带不存在的 `--session`），落盘后补发一次 `session.meta({ engineSessionId })`。杜绝把未落盘路径写进 `sessions.json` 形成「空闲回收后无限降级重播」的幽灵锚点。
- **降级日志如实**：`sessionRuntimeLifecycle.ts` 的 `engine runtime ready` 中 `resumed` 改为 `continuedSession`（已内含 `!!priorEngineSessionId`），降级后如实记 `resumed: false`。
- **降级公告三重收口**：`historySeed.ts` 新增 `isSeedDowngradeSystemNotice` 并在 `renderEntry` 跳过，使 `⚠ ... 未能恢复自己的会话记录` 公告绝不回流 `<history>` 种子（此前每追加一条公告让种子递增 ~47 字符，击穿 `seedHistoryFor` 的 `existing.startsWith(seed)` 幂等守卫并持续堆叠）；`collapseDuplicateSeedDowngradeNotices` 在 `reconcilePersistedMessages` 加载期将同一静默区间（遇真实非 `system` 消息或 `⇄` 切引擎分割线即停）的连续重复降级公告收敛为最新 1 条并落盘自愈；`sessionRehome.upsertUnexpectedSeedDowngradeNote` 由 `announceSeedDowngrade` 调用，尾部遇同文早退、异文原位 `patchStoredSystemNote`，绝不越过 `⇄` 改写旧引擎公告。
- **回归锚点**：`OmpAdapter.test.ts` / `OmpAdapter.smoke.live.test.ts` / `SessionManager.seedDowngrade.test.ts` / `SessionManager.legacyNotes.test.ts` / `ompDriver.ts` / `journey.test.ts` / `omp.replay.test.ts` 补齐延迟落盘、半写 title 槽、`⇄` 边界、原位更新与冷读落盘自愈断言。

## 验证

- **定向 Vitest（按契约 417 未跑全量）**：`compactionHistory.test.ts` 新增「中文与转义超长历史均钳制在单帧字节预算内，钉住摘要与 `clipSeedToJsonBytes` 可安全收窄」、`sessionCoordinators.unit.test.ts` 新增「`forkOmpTranscript(trimToClosedTurn)` 忙态副本回退至最后闭合回合、零闭合回合返回 `undefined`」「`isMissingResumeTarget` 空串 / 缺失 / 空文件 / 坏头判缺失，合法 session 头放行」、`worktreeBranchOut.test.ts` 新增 sidechat 转录清理断言；3 文件 **73 例**全过。
- **延迟落盘与公告去重回归（按契约 417 未跑全量）**：`OmpAdapter.test.ts`、`ompTurnLifecycle.test.ts`、`ompRuntimeSync.test.ts`、`SessionManager.seedDowngrade.test.ts`、`SessionManager.legacyNotes.test.ts`、`sessionRuntimeLifecycle.test.ts`、`SessionManager.engineRehome.test.ts`、`historySeed.test.ts`、`test/conformance/engineCompatibilityBypass.test.ts` 等终态均通过；私旁路守卫 `stock=107 baseline=107 added=0`。
- **静态检查**：`npm run typecheck:node` / `typecheck:mobile` / `typecheck:tests`、`oxlint`、`check-deps`、`perf-hygiene-guard` 与 `arch-budget-guard`（本任务改动文件 0 违规）均通过。
- **待用户实测**：超长中文对话切 sidechat / fork 后首问可正常发出；忙态 fork 的副本从最后闭合回合续接；删除 sidechat 后 omp 会话目录不残留专属 `.jsonl`；新建 OMP 会话未发消息前空闲回收再重开不再弹「未能恢复自己的会话记录」，首条助手回复落盘后空闲回收再重开按真实 `.jsonl` 路径续接，历史堆叠的重复降级公告自动收敛为 1 条。

## 行为口诀

**「字节闸不是字符闸：出站限帧的引擎必须在种子生成阶段就按 UTF-8 JSON 字节预算收敛，组帧前再复核一次；忙态 fork 的副本只能停在最后闭合回合，零闭合回合就回退文本种子，源转录永不改写、失败副本必须清理。」**

## 关键文件

- `src/shared/engines/manifest.ts` / `src/shared/engines/omp.manifest.ts`
- `src/main/engine/historySeed.ts`
- `src/main/engine/compactionHistory.ts` / `compactionHistory.test.ts`
- `src/main/engine/compactionReaders.ts`
- `src/main/engine/plugins/types.ts` / `src/main/engine/plugins/omp.plugin.ts`
- `src/main/engine/session/sessionSeedShrink.ts`
- `src/main/engine/session/sessionForkHelpers.ts`
- `src/main/engine/session/sessionPromptCoordinator.ts`
- `src/main/engine/session/sessionSwitchCoordinator.ts`
- `src/main/engine/session/worktreeBranchOut.ts` / `worktreeBranchOut.test.ts`
- `src/main/engine/session/sessionPersistenceHelpers.ts`
- `src/main/engine/session/sessionRuntimeLifecycle.ts`
- `src/main/engine/session/sessionCoordinators.unit.test.ts`
- `src/main/engine/omp/OmpAdapter.ts` / `ompTurnLifecycle.ts` / `OmpAdapter.test.ts` / `OmpAdapter.smoke.live.test.ts`
- `src/main/engine/sessionRehome.ts` / `sessionSwitchCoordinator.ts` / `sessionPersistenceHelpers.ts`
- `src/main/engine/SessionManager.seedDowngrade.test.ts` / `SessionManager.legacyNotes.test.ts`
