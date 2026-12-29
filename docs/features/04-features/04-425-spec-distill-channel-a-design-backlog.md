# 4.425 分阶段赛马 V2 通道 A 需求提炼器（设计冻结备忘 · 尚未实施）

> [← 返回模块目录](README.md) / [按周变更索引](../00-changelog.md) / [前置 V1 模块](04-423-staged-race-requirement-context-and-independence-v1.md)
>
> 状态：**设计已完成 7 轮三路 XAgent 终审并收敛 3/3 `PASS`（0 P0 / 0 P1），但截至 2026-12-28 尚未写业务代码**。本文件仅作设计决策留档，防止后续会话重复设计或遗漏已审定的安全边界；实现落地后再更新为正式功能章节并移出「未实施」标识。

## 1. 产品定位与交互定稿（用户已拍板）

- **定位**：作为 V1 通道 B（第三人称参考数据块直发，零额外等待）的可选补充，解决几十轮反复推翻的长对话下参考块冗长的问题；**不取代通道 B，不做「通道 0 / A / B」切换器**。
- **触发与按钮**：主框工具行单个无框文字按钮「✦ 从对话提炼需求」，**纯手动点击**（不自动跑）；有 `sourcePlan` 摘要卡或无勾选历史时隐藏。经 Opus 提示词红队评审，4 档模式（含 `full` / `plan_only`）均可开放，按 `mode` 注入不同侧重块 `{{MODE_BLOCK}}`。
- **切走画面 / 关弹窗不取消**：提炼任务绑定宿主会话后台运行；用户关弹窗、切其他对话或手机切后台都不中止，只有主动点 `[停止]` 才取消。回到该对话重新打开面板时，若仍在跑则原地接进度；若已跑完则按归属校验处理。A 对话的提炼结果绝不自动写进 B 对话面板。
- **结果追加与撤销**：提炼结果**一律追加到主框用户手写文字后面**（空一行分隔），不问「替换 / 追加」。点「重新提炼」时只替换上次插入的提炼段（保留用户手写前缀），若用户在提炼段内手改过文字，把改动作为 `<user_edits>` 最高优先级回传给提炼器并提示确认，不静默冲掉用户修改。
- **提炼后防双注与保图**：提炼草稿填入后，原对话文本上下文自动收起（显示一行「✓ 已从 N 轮对话提炼 · 随行 M 张参考图 · 撤销」），避免规格与原始对话双重注入；**选中轮次的参考图片独立保留为附件随行**（提炼文本里用 `[图 N]` 编号占位，编号顺序与随行附件严格一致；**不把图片本体发给提炼器**，防止它看图脑补文字未说明的细节）。
- **待确认项展示**：仅通道 A 由提炼模型产出 `## 待确认项`（三类：① AI 提了方案用户未拍板；② 前后说法矛盾未说明作废哪条；③ 用户引用的关键数值/规则在勾选文本中缺失或被截断）。正文在主框末尾可直接编辑，下方暖色提示行 `含 N 项待确认` **只提醒不拦截发令**，点击定位到该节（控制器只输出字符区间，不碰 DOM ref，守 R7-P）。
- **每轮摘录开关（已在 V1 落地）**：左边复选框管用户原话，下方独立开关管该轮 AI 回复（默认隔离 vs 带入），点旁边灰字就地展开预览（不加单独「预览」按钮）。

## 2. 提炼器由谁执行（安全与归属铁律）

- **独立临时「书记员」角色**：绝不能由刚写完代码的主对话原地自我总结，也不走 `titleGen.ts`（未配置覆盖率低、硬编码 15s 超时与 512 token 上限装不下规格书）。
- **默认引擎/模型**：沿用宿主会话引擎与模型，思考档用 `stepDownEffort(supportedEfforts, currentEffort)` 按有序目录降一档（返回 `undefined` 时回落默认，不写死引擎/档位字面量）；预留 `DistillTargetResolver` 解析策略（请求覆盖 → 设置项 → 宿主默认）。
- **三层防读代码与防锚定（L0/L1/L2）**：
  - **L0 空目录与零项目规则注入**：在工作区外的空临时 `scratchDir` 启动（防止 Claude/Codex 自动加载项目 `AGENTS.md` / `CLAUDE.md` / skills 诱发执行项目命令），`mcpServers: []` 不挂任何 MCP（包括内置 browser/computer 与 xagent），权限审批/提问自动拒绝且不外发。
  - **L1 真实工具禁用能力分级**（对齐 7 轮架构审核实锤，不虚构引擎参数）：
    - Claude：`--tools ""`，同步放宽 `ClaudeAdapter.assertReadOnlyEnforced()` 对空 `--tools` 的断言（`toolMode: 'tools-disabled'`）；
    - OMP：仅传 `--no-tools`（省略 `--tools=...`）；Pi：沿用既有 `--no-tools`；
    - OpenCode：在 `subagentConfig.ts`（分支余量充足）提供全拒绝规则集，`OpencodeAdapter.ts` 净增 0 分支透传；
    - DSH / Codex / Kimi / Antigravity：保持各自只读沙箱/OS 权限面，**不虚构 DSH 工具权限表**（且 `DshAdapter.ts` 398/400 分支零增分支）。
    - 所有 6 处 `readOnlySystemInstruction()` 注入点（`sessionConstraints.ts`、`codex.plugin.ts`、`ClaudeAdapter.ts`、`ompWire.ts`、`piAdapterInputs.ts`、`antigravityReadOnly.ts`）必须统一按 `readOnlyPromptProfile === 'sidechat'` 门控——提炼会话 `readOnlyPromptProfile: 'none'`，**禁止注入鼓励“读文件/搜索/向用户提问”的 `READONLY_SYSTEM_INSTRUCTION`**。
  - **L2 工具帧与交互污染监测**：监听本地 `tool.upsert` 与交互请求，一旦模型尝试读文件/搜索/shell/联网或触发 `permission.request` / `ask_user`，直接判为「被污染」：在 `queueMicrotask` 中取消并销毁临时会话（**禁止在 `SessionEventRouter.onEngineEvent` 同步栈内调 `answerPermission`**，否则适配器随后执行 `setStatus('awaiting') + pauseWatchdog()` 造成永久 `awaiting` 死锁），在新空目录重试 1 次；再犯则报错并允许用户选择「仍要使用（可能受当前实现影响）」或退回通道 B。

## 3. 会话生命周期、可见性、用量与账本（架构审核闭环项）

- **`DerivedSessionKind` 增 `'specDistill'` 并全仓收口可见性**：现有全仓 15+ 处写死 `derivedKind !== 'xagent'`（桌面侧栏、`projectMetasForBroadcast`、`isDesktopSessionVisible` / `isRemoteVisible` / `isRemoteEventVisible`、总控台看板 `boardSessions`、全局搜索、系统托盘、系统通知 `sessionNotifier` 等）必须全部改为消费 `sessionPolicyFor(m).hidden`（统一导出 `isHiddenDerivedSession` / `isSilentDerivedSession` 挂入 R1 denylist），`SessionMcpRole` 与 `sessionMcpRoleOf` 穷举 `specDistill`（禁内置与外部 MCP）。桌面与手机的 `SessionMeta.derivedKind` 类型联合统一引用 `DerivedSessionKind`。
- **`ephemeral` 持久化隔离与 `spec-distill-state.json` 单写者账本**：
  - `specDistill` 跳过 `sessions.json`（`persistMetasNow` 过滤 `!policy.ephemeral`）与 `messages/*.json` 落盘（在 `messageJournalBuffer.ts` 加 `isEphemeral` 短路 + 恒免 LRU 淘汰，守住 `messageStore.ts` 399/400 分支红线）；`meta.parentId = undefined`（避免 `computeFamilyTimestamps` 冒泡刷新宿主排序时间）。
  - 持久化单写者原子账本 `userData/spec-distill-state.json` 记录 `inflightScratch`（`taskId` / `hostSessionId` / `tempSessionId` / `startedAt`）与 `usageRecords`（键为 **`${taskId}:${tempSessionId}`** 复合键，L2 重试换新 `tempSessionId` 时先 `snapshotSessionUsage` 落账再销毁旧会话，两次尝试用量不互相覆盖）。
  - 崩溃恢复 `sweepStranded()`：不信任账本里的绝对路径字符串，仅用安全白名单 `tempSessionId` 经 `SessionManager` 公开的 `scratchDirOf(tempSessionId)` 派生目标，并通过 `scratchRoot()` 直接子级、`lstat`/`realpath` 非符号链接、未被活跃会话占用四重校验后才递归删除；非法记录拒删保留；`sessions.json` 历史残留只经 `SessionManager.delete` 单写者清理，绝不直接读写 `sessions.json`。
  - 用量归属：向 `SessionManager` 注册 `registerDerivedSessionsResolver('specDistill', ...)` 与 `registerDerivedUsageResolver('specDistill', ...)` 归集到宿主 `hostSessionId`（参考 `derivedCostRollup.ts` 的 `snapshotKey`/`derivedSessionId` 去重，全局 `usageStats` 不双计）。
- **宿主删除/归档/关闭级联与任务单飞**：订阅 `domainEvents` 的 `onSessionDeleted` / `onSessionArchived` / `onSessionClosed` 清理该宿主提炼任务；同一 `hostSessionId` 同一时刻最多 1 个活跃提炼任务（新 `start` 先取消并回收旧 `taskId` 再启新任务），事件 `race.distill` 的 `keyFields` 为 `['hostSessionId', 'taskId']`（payload 顶层平铺同名字段，兼容 `dedupeKeyForRemoteEvent`）。
- **面板竞态隔离（`launchRunId` + `taskId` + 源指纹）**：`useRaceLaunchController` 已有 `launchRunId`（打开、切模式、`resetFromPrefill`、换宿主时递增）。自动追加到主框必须满足 `job.launchRunId === current.launchRunId && job.taskId === activeTaskId && !hasSourcePlan`；面板已重开或切模式后的迟到旧结果只显示「有上次提炼结果，点击采用」，绝不自动污染新表单。

## 4. 提示词与解析器定稿要点（经 Claude Opus 5.5 红队审定）

- **输入构造**：专用序列化（预算 48k，不直接吃选手 24k 摘录格式），用全局编号的 `[图 N]` 与 `[第 N 轮 · 角色]` 显式角色标签；把主框用户手写稿放入独立 `<user_draft-{nonce}>` 数据块（最高优先级、不重复写、已回答的问题不再列待确认）；**重提炼绝不把上次提炼段当成手写稿回灌**。
- **实施轮定向回填（4 条件同时满足）**：仅对「系统默认隔离（非用户手动排除）+ 后面紧跟有被勾选的用户轮 + 取该轮最后一条纯文本（去工具轨迹与 `涉及文件：` 行）+ 限 1200 字头 25% 尾 75%」的回填，标签为 `[第 N 轮 · 助手（实施汇报 · 仅供解析后续用户回应）]`。最后一轮实施汇报后面没有用户回应时直接丢弃。V1 的 `buildStagedTranscript` 已内置该 4 条件回填函数供通道 A 复用。
- **5 段输出骨架与模式侧重**：
  - `## 任务目标`（首行必须是它，空结果兜底除外）→ `## 已确认的需求与方案` → `## 约束与明确不做项` → `## 验收标准` → `## 待确认项`（除任务目标外空节整节省略）；
  - `MODE_BLOCK` 按模式分：执行并审计偏可施工规格；审计现有改动偏可证伪验收判据（“在 X 条件下必须呈现 Y”）且不写改了什么；完整赛马不替选手定路线；仅出方案不规定未拍板的实现细节。
  - 关键纪律：按议题收敛（后决胜前议）、**不对称采纳**（等价方案“行/选 B”算采纳，缩范围/降级/延后必须点名认可，“好的/继续”不算）、展开指代、保留硬标识符不翻译、排障对话保留现象/复现/一行报错签名但不把助手猜的根因当事实、剔除针对前任助手的流程指令（“本轮只读/先别改文件”防触发 `READ_ONLY_PLAN_RE` 与 Builder 停工）但把“删掉某文件/改某提示词”等真需求照实记录、敏感值占位脱敏、禁止写 `local://` 工件、历史赛马卡已交付只写增量/未交付压缩未完成要点。
- **结果清洗与待确认计数**：插入前 `normalizeDistilledSpec`（剥 `<think>` 与开场白/外层围栏、统一标题变体、合并嵌套子项、跑 `READ_ONLY_PLAN_RE` 与 `VIRTUAL_REF_RE`）；`countPendingConfirmItems` / `findPendingConfirmRange`（已在 V1 `raceRequirementContext.ts` 落地）跳过代码块围栏、认中英标题、忽略 `- 无`、用户改为 `- [x]` 自动消账，且 CRLF 原文偏移不漂移。
- **重提炼/撤销双段锚点**：按最长公共前后缀 diff 维护 `[start, end]` 与 `insertedHash`；块边界外输入默认归属块外（用户后缀不被重提炼替换或撤销误删），跨边界粘贴/IME 组合等失配时保持原文并提示确认；克隆填入、STT、外部粘贴使旧锚点失效；`reclassifySeedItems` 只消费 `userAuthoredPrompt`（V1 已支持）。

## 5. 跨端协议与门禁登记清单（实施时逐项对照）

- **数据契约放 `src/shared`**：`RaceDistillStartRequest` / `RaceDistillJobSnapshot` / `RaceDistillEvent` 必须定义在 `src/shared`（如 `src/shared/raceDistill.ts` 或 `ipc.ts`），不能放在 `src/main/app/raceControl.ts`（否则 preload / renderer / mobile 反向依赖 main 违反 D1）。
- **端口与 AppService**：定义 `RaceDistillPort`（`start(hostSessionId, input)` → `{ taskId }`、`cancel(hostSessionId)`、`get(hostSessionId)`），`RaceControlAppDeps.distill` 在组合根注入 `SpecDistillService`，`RaceControlAppService` 暴露 `distillStart / distillCancel / distillGet`；IPC/RPC 一律经 `RaceControlAppService`（守 D12），`SpecDistillService` 位于 `src/main/race/` 不 import `remote/**`（守 D11），事件推送走 `DomainEventBus`（`MainDomainEvent` 联合登记 `race.distill`）→ `DesktopShellSubscriber`（发 IPC `race:distill-event`）与 `RemoteProjectionSubscriber`（`remote.push('race.distill', ...)`）。
- **精确通道名**：
  - IPC：`IPC.raceDistillStart`（`race:distill-start`）、`IPC.raceDistillCancel`（`race:distill-cancel`）、`IPC.raceDistillGet`（`race:distill-get`）、`IPC.raceDistillEvent`（`race:distill-event`，需同时有 `ipc.ts` 常量、preload `invoke/on`、`race.ipc.ts` handler 与发送方，`ipc-surface-parity-guard` 强制三端闭合）；
  - RPC：`race.distillStart` / `race.distillCancel` / `race.distillGet`，放独立 `src/main/remote/rpcRaceDistillHandlers.ts`（不进 `raceRaceHandlers.ts` 以免分支膨胀），在 `rpcRaceRoutes.ts` 与 `RpcHandler` 聚合，手机调用写静态字符串字面量（`rpc-wire-parity-guard`），handler 经 `requireRemoteSession` 校验宿主可见性；Dev Harness 若需覆盖需在 `isolationPolicy.ts` 白名单登记。
  - 事件契约：`remoteEventContracts.ts` 同时登记 `RemoteEventMap['race.distill']` 与 `REMOTE_EVENT_CONTRACTS['race.distill']`（`replay: { kind: 'entity-latest', keyFields: ['hostSessionId', 'taskId'] }`），手机在 `mobile/src/store/remoteStoreEvents.ts` 的 event switch 消费（不在 `remoteStore.ts` 加分支）。
  - `channelPerfPolicy.ts`：上述快速返回的 `distillStart/Cancel/Get` 与事件 `race.distill` 均**不添加** override（`scripts/lib/channelPerfPolicy.mjs` 会拦不存在的通道覆写）。
- **UI 与 Hook**：无头控制器 `src/shared-ui/hooks/useRaceDistillController.ts`（守 R7-P：仅 import `react` 与 `@shared/*`，禁 DOM/store/`useT`）+ 共享组件 `RaceDistillReceiptView.tsx`（须登记 `scripts/shared-ui-registry.json` 的 `shared/desktop/mobile/exports/adapter`，包装器 ≤40 行 / 8 语句 / 260 tokens）。桌面与手机测试钉死非命令通道的 `raceSpecParity` 对齐用例（仿 `handoffToHost` 用例）。
