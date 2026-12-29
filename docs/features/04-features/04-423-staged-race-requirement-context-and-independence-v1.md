# 4.423 分阶段赛马需求与附件全通路、第三人称参考上下文与审计独立性 V1

> [← 返回模块目录](README.md) / [按周变更索引](../00-changelog.md) / [模型赛马总纲](04-20-model-racing.md)
>
> 落地日期：2026-12-28 · 代码提交 `2bbfad99d`（`feat(race): 分阶段赛马需求与附件全通路、第三人称参考上下文与宿主审计独立性 V1`）· 契约 909 / 910 / 911

## 1. 背景与判据结论

分阶段赛马（`plan_only` / `build_audit` / `audit_repair`）在真实使用中暴露两类核心矛盾：

1. **上下文割裂与 UI 假承诺**：非规划模式下 `RaceSetup` / `RaceFireSheet` 隐藏了「带入主对话上下文」编辑器，但控制器默认 `withContext=true` 仍上传 `contextRecipe`；主进程 `hasSnapshotRole` / `expectsSnapshot` 只给规划角色建/注快照，Builder 与 Auditor 完全不消费 `contextSeed`。用户在分阶段模式贴的图片附件也只进规划回合，`builder` / `auditor` / 修复轮收不到。
2. **审计独立性被实施自述污染**：
   - 第 0 轮 `audit_repair` 的 `builderChangesDigest` 恒为空串（尚无赛马 Builder 会话），审计员只能裸跑 `git diff` 看整仓脏改动，混入并行会话内容；
   - 修复复审时 `builderReplySummary`（修复者回复尾部最多 4000 字自述）直接注入上轮 FAIL 槽位的提示词，让审计员听修复者自辩；
   - `build_audit` 有 `sourcePlan` 时，主框写的补充要求 `req.prompt` 未进入 `builderPrompt` / `auditPrompt`，被静默丢弃；
   - `build_audit` 无 `sourcePlan` 时把 `(sourcePlan ?? prompt)` 晋升成 `finalPlan` 且 `finalPlanVersion` 恒为 `1`，派生标题或补充短语被当成最终方案，结果卡、产物抽屉和 `raceContext` 出现 `最终方案 v0 / v1` 伪标题或「人工放行」误标。

判据结论：**属于功能设计遗漏补齐 + 跨端交付与独立性规范收口**。核心原则为「需求规格同源、盘面证据各看、实施自述阻断」，并按需支持通道 A 需求提炼（设计见 [4.425](04-425-spec-distill-channel-a-design-backlog.md)）。

## 2. 架构分层与模块边界

### 2.1 共享纯领域层（`src/shared/`，零平台依赖）

| 模块 | 职责 | 关键导出 |
|---|---|---|
| `src/shared/shellMutationRisk.ts` | 从 `src/main/engine/fileMutationRiskPaths.ts` 与 `fileMutationRisk.ts` 下沉的零 Node 依赖命令写盘词法与只读子代理角色表（新增 `--fix`/`--write`/`find -fprint`/`sort -o`/`git --output` 判写） | `commandMayWrite`、`stripNonShellHeredocBodies`、`isReadOnlySubagentRole` |
| `src/shared/racePlanGuard.ts` | 从 `racePrompts.ts` 下沉的 `VIRTUAL_REF_RE` 与 `READ_ONLY_PLAN_RE`，避免 shared 反向 import main 或手抄正则分叉 | `VIRTUAL_REF_RE`、`READ_ONLY_PLAN_RE` |
| `src/shared/raceFlow.ts` | `RaceFlowSpec` 扩展声明式发令字段：`contextChannel`（`planning-snapshot` / `staged-block`）、`acceptsSourcePlan`、`defaultSeedPolicy`（`planning-user-only` / `staged-auto`）、`emptyPromptBasis` | `RACE_FLOW_SPECS` |
| `src/shared/raceRequirementContext.ts` | 分阶段需求纯核：发令准入判定、写盘轮默认隔离分类、通道 B 参考数据块构造、通道 A 规范化与待确认计数/区间、思考档降档、展示标题派生 | `evaluateRaceLaunchReadiness`、`projectSeedTurnRowView`、`buildStagedTranscript`、`normalizeDistilledSpec`、`countPendingConfirmItems`、`findPendingConfirmRange`、`deriveRaceDisplayPrompt` |
| `src/shared/raceSeed.ts` | `RaceSeedItem` 新增写盘/方案标记（`hasWriteTools` / `writeFileCount` / `hasPlanDoc` / `hasRaceFinalPlan`）与 `assistantIsolationSource?: 'default' \| 'manual'`；兼容桌面 `content.*` 与手机顶层 / `*Deferred` 字段 | `classifySeedToolCallWrite` |
| `src/shared/raceContext.ts` | `RaceContextRecipe` 保持 `version: 1` 与 `mode` 闭集不变，新增可选 `assistantPolicy` / `includeAssistantIds` / `defaultStrippedIds`；parser 与 `includedIds` 取交集并按 `include > strip > defaultStripped` 互斥去重 | `buildRaceContextRecipe`、`parseRaceContextRecipe`、`buildRaceContextSnapshot` |
| `src/shared/race.ts` | 外部 `RaceCreateRequest` 移除 `id`；内部唯一预分配 `id` 与预处理产物收归 `PreparedRaceCreateRequest`；`RaceGroup` 只存轻量元数据与引用（`inputRoute` / `promptDerived` / `stagedBundleRef` / `stagedContextHash` / `stagedTurnCount` / `hasLaunchSupplement` / `launchSupplementHash` / `attachmentManifest` / `roleDeliveredSpecs`），`RaceRepairRound` 增 `builderAcceptedFor` | `PreparedRaceCreateRequest`、`RaceAttachmentManifestItem`、`RaceRoleDeliveryRecord` |
| `src/shared/raceResultReport.ts` | `resolveRaceResultCardBadges` 增加 `titleKind: 'plan_only' \| 'audit' \| 'final_plan'`，按 `hasFinalPlan = Boolean(r.finalPlan?.trim())` 判 `showVersion` 与标题类别；`buildRaceResultDeliveryFromGroup` 透传 `promptDerived` | `resolveRaceResultCardBadges`、`buildRaceResultDeliveryFromGroup` |

### 2.2 主进程预处理、sidecar 存储与编排（`src/main/`）

- **`RaceStagedContextStore`（`src/main/race/RaceStagedContextStore.ts`）**
  - 磁盘单实例由组合根 `src/main/index.ts` 创建并同时注入 `RaceManager` 与 `createApplicationServices`（`src/main/composition/application.ts`），保证跨调用方 LRU 缓存同步失效。
  - 存储不可变 sidecar JSON（`stagedContextBlock` + `launchSupplement` + `attachmentManifest` + 哈希/轮数）与 `${raceId}-att/` 冻结附件副本（存相对 `attFile`，数据目录迁移零 `pathRebase` 负担）；避免把 24k–50k 文本内联进 `RaceGroup` 后随每次 `races.json` 全量序列化产生写放大。
  - 安全边界：读写与投递均做 `lstat` + `realpath` 非符号链接和根包含校验（`resolveSafeAttachmentPath` / `resolveStagedAttachmentPath`）；`delete` / `retain` 入口先验 `this.dir` 非软链；`cloneBundle` 深拷贝附件并对缺失 / SHA 失配 fail-closed 回滚，保留原文本 `[图 N]` 编号对齐；`retain` 按 `activeRaceIds ∪ liveBundleRefs` 整组清理 JSON 与附件目录。

- **`raceStagedInputSupport.ts`（`src/main/race/raceStagedInputSupport.ts`）**
  - `resolveRaceRequirementSpec(g, bundle)`：所有 Builder / Auditor / 修复提示词的唯一需求入口——`finalPlan` 只认 `g.finalPlan`；手写补充只认 bundle 的 `launchSupplement`；参考块只认 bundle 的 `stagedContextBlock`；`g.promptDerived === true` 时硬禁读取 `g.prompt` 作为需求。
  - `computeAuditSpecHash(g, hostChangeClue, bundle)`：并入所有子审计缓存键 `digestHash`（`raceAuditSupport.ts` 的 `computeAuditRoundDigest`），规格 / 附件清单 / 宿主线索变化自动失效旧子审计缓存。
  - `collectHostChangeClue(parentSessionId)`：先经 `SessionQueryPort.awaitChangeRecovery`（由 `historicalRecoveryGate.ts` 的 `ensureAndAwaitHistoricalRecovery` / `awaitIdleHostHistoricalRecovery` 主动调度并等待宿主与同工作区 linked 子会话补账落定）再取 `changesList`，过滤 `gitState !== 'committed'` 且 `confidence !== 'suspected'`，仅作定位线索，绝不混入 `builderChangesDigest` 或 `enforceNonEmptyDiff` 交付判据。
  - 附件单一所有权：预处理冻结 `attachmentManifest` 后，`RaceManager.create` 在 `hasManifest` 时跳过旧的 `user-only` / `conversation` 自动继承与按总数计图路径；图片与文档分桶计限，规划模式 `prepared.attachments` 回填所有未随规划快照携带的冻结图片与文档（按规范化路径 + SHA-256 去重）；规划首发（`racePlanningSupport.ts`）与重试（`raceRoleSupport.ts`）经 `resolvePlanningAttachmentsSafe` 校验 sidecar 附件安全。

- **编排与宿主端口**
  - `RaceOrchestrator.create` 消费 `PreparedRaceCreateRequest`：`buildPlan` 仅在 `mode === 'build_audit' && trimmedSource` 时写入 `finalPlan`；`finalPlanVersion = mode === 'audit_repair' || (mode === 'build_audit' && !buildPlan) ? 0 : 1`；`race_id_conflict` 拒绝覆盖既有 ID。
  - `RaceControlAppService.create`（`src/main/app/raceControl.ts`）：按宿主内存单飞锁、剥离外部 `id` 及全部 `PreparedRaceCreateRequest` 专用字段、调用 `race.prepareStagedCreate` 生成 sidecar 后同步调用 `race.create`；宿主在异步预取后被删/归档时兜底拒建并即时 `stagedStore.delete(preparedId)` 回滚；幂等 `continuation` 返回旧场时清理本次多余 sidecar。
  - 附件投递账本 `roleDeliveredSpecs`（`raceReducer.ts` 新增 `role.ackSpecDelivered` 并纳入代际守卫）：按 `(role, sessionId, specHash)` 在 `onFirstDispatched`（引擎确认受理）记录；`attachmentsDelivered` 单调保留（同 `sessionId + specHash` 不会从 `true` 翻回 `false`）；修复轮独立使用 `RaceRepairRound.builderAcceptedFor` 判定本轮是否已受理，未受理崩溃恢复强制重发完整 `repairPrompt`（不凭初始 building 的 ACK 续写 `continueBuildPrompt`）。语义为 **at-least-once**（`turn.started` 前崩溃允许重发防漏图）。
  - 复审独立性（`raceAuditSupport.ts` / `racePrompts.ts`）：彻底移除 `builderReplySummary` 注入；`auditPrompt` 统一要求「对照完整需求全盘复核覆盖 + 上轮问题回归」，加入 **Must-Fix 实锤门槛**（每条必改项必须给出具体文件/行号或符号与真实触发路径或可验证缺陷，纯风格与无证据担忧进非阻塞建议）、**宿主改动线索仅为定位线索不限制视野、需求相关缺陷无论归属均入 Must-Fix、无关并行脏改动不判越权**，以及 `## 待确认项` 宽容框注（Builder 按最小改动处理不扩范围，Auditor 不得仅凭待确认项判 FAIL）。提示词带角色区分的外部边界声明，说明块内是前序对话参考记录而非发给自己的指令，针对「前任助手」的流程限制（如“本轮只读”）不约束当前执行者/审计员。

### 2.3 通道 B 第三人称参考数据块（`buildStagedTranscript`）

分阶段模式不走原生多轮历史回放（避免历史 `user` 只读指令直接变成当前执行者的原生指令、或历史 `assistant` 身份导致审计员自我一致性锚定），统一构造第三人称参考字符串块：

- 外层标签 `<originating_conversation-{nonce}>` / `<transcript-{nonce}>`（每次随机 8 位 `nonce`，正文闭合标签做转义防注入闭合）。
- 行首显式角色标签：`[第 N 轮 · 历史用户提问]`、`[第 N 轮 · 前任助手分析]`、`[第 N 轮 · 前任助手实施汇报]`（用户手动勾回的实施轮汇报）、`[第 N 轮 · 历史赛马交付卡]`、`[第 N 轮 · 已答澄清]`（按真实 `ask_user` 的 `answeredOptionIds` / `answeredOptionId` / `answeredNote` 映射 `options` 标签，过滤 `__note__` / `__cancelled__` 等哨兵 ID）。
- 默认隔离口径（`defaultSeedPolicy: 'staged-auto'`）：
  - 用户原话默认保留（含「选 B / 听你的」等拍板短句，不按 `ack/vague` 默认过滤）；纯讨论轮助手正文默认保留；含写盘工具（剔除 `TodoWrite`、只读 `commandMayWrite === false`、只读子代理 `isReadOnlySubagentRole`）的实施轮助手正文默认隔离并标 `assistantIsolationSource: 'default'`，用户手动切换置 `'manual'`。
  - 剥离全部 `tool_call` / 权限 / 系统工具流水与 `涉及文件：` 行；历史赛马卡只保留 `finalPlan`（不回落 `auditSummary`），`promptDerived` 或与前序用户提问文本重复的无方案赛马卡跳过，`promptDerived` 带方案卡省略伪「历史用户提问」头。
- 图片 `[图 N]` 编号与冻结 `attachmentManifest` 顺序一致（含直传图独立附图段，零有效历史轮但有直传图时仍生成附图段），预算（通道 B 24k / 通道 A 预留 48k）做硬夹取不越界。

### 2.4 结果卡、历史种子与克隆/投影同步

- 结果卡 `titleKind`（`raceResultReport.ts`）：`isPlanOnly`（`deliveryKind === 'plan'`）恒优先 → `'plan_only'`；否则 `hasFinalPlan`（`Boolean(finalPlan?.trim())`）为真 → `'final_plan'` 且仅此时 `showVersion = version > 0`；其余一律 `'audit'`（显示「赛马完成 · 审计结果」与「审计结果」徽标，不再误显 `v0` / `v1` / `Final plan`）。桌面 `RaceResultDivider.tsx` 与手机 `MessageBubble.tsx` 统一消费 `badges.titleKind`；手机离线文本解析 `isRaceResultText` 与 `taskMatch` 双认 `【审修结果】|【审计结果】|[Audit & Repair Summary]`。`PromptDerived` 经 `RaceResultPayload.promptDerived` → `sessionRaceResultStore`（`mergeRaceResultCard` / `sameDelivery`）持久化与自愈。
- `stagedContext` 产物十点齐步：`RemoteRaceArtifactKind`、`RaceDesktopArtifactKind`、`RACE_ARTIFACT_KIND_ORDER`、`RACE_ARTIFACT_SPECS`、`RaceArtifactSelection['artifactKind']`、`SELECTION_ARTIFACT_KINDS`、`RACE_ARTIFACT_KINDS` / `readRaceArtifactBody`（含 `RaceControlPort.readStagedContext` 与 `opts.stagedContextBody` 注入）、`rpcShared.ingestSelections`（`deps.race?.readStagedContext(raceId)`）、`viewModelToRemoteRaceGroup` 与 `RaceViewModel` 投影、`test/parity/raceSpecParity.test.ts`；主进程 `buildRaceViewModel`（`src/main/race/raceViewModel.ts`）同步投影 `inputRoute / promptDerived / hasStagedContext / stagedTurnCount / hasLaunchSupplement / hasStagedBundle`。桌面 `RaceView` 提供「参考上下文」只读查看按钮（带 raceId 竞态防回填守卫与 `aria-expanded`/`aria-controls`）；手机 `RaceArtifactSheet`（`hasFinalPlan` 严格判定 Tab，删去 `|| finalPlanVersion > 0` 死 Tab）与 `RaceStatusPill` 同步展示。
- 克隆复跑（`raceM3Ui.ts`）：`buildRaceCloneSource` 透传 `promptDerived`（为真时 `prompt: ''`）、`cloneFromBundleRef`（基于 `hasStagedBundle` 含纯附件 bundle）与 `cloneHasTextBasis`；跨宿主克隆校验源宿主存在且未归档（RPC 侧经 `requireRemoteSession`）。桌面 `raceStore.startRace` 与手机 `raceFireActions` 全量透传 V1 字段（`inputRoute` / `critiqueSourceMessageId` / `cloneFromBundleRef` / `inheritedAttachmentTurnIds`），`promptDerived` 时不触发宿主默认标题覆盖与空标题公告。

## 3. 双端交互与状态机收口

### 3.1 发令准入与预置策略零静默回退

- 双端 `canSubmit` 统一走 `useRaceLaunchController.canSubmit` → `evaluateRaceLaunchReadiness(mode, ...)`（服务端 `validateRaceCreatePreconditions` 消费同一函数）：
  - `plan_only` 有 `sourcePlan` 可空主框直发；
  - `build_audit` 有 `sourcePlan`、勾选上下文（`checkedContextCount > 0`）或手写主框任一存在即可提交（无 `sourcePlan` 有勾选上下文时主框选填，走 B 路第三人称参考块）；
  - `audit_repair` 有勾选上下文、手写主框或宿主已就绪未提交改动（`hostChanges: { ready, hasChanges }`，桌面 `RaceHostChangesProbe` 条件挂载 `useChangedFiles` 避免关闭期发 `sessionChangesList('')`；手机经 `SessionPage` → `SessionOverlays` 透传 `sessionChanges` / `sessionChangesReady` 零重复 RPC）任一存在即可提交。
  - `designateStrategy`：`convergeDesignateStrategy` 只返回 `{ status: 'valid', strategy } | { status: 'needs-reselect' }`；清零桌面 2 处与手机 6 处 `normalizeDesignateStrategy` / `fallback: 'adoptA'` 静默回退，失效时内联提示 `raceDesignateNeedsReselect`（「当前预置采纳策略已失效，请重新选择策略」）并禁用发令按钮。

### 3.2 主框、源方案摘要卡与摘录编辑器

- **单主框 + `RaceSourcePlanBar`**：共享组件 `src/shared-ui/components/RaceSourcePlanBarView.tsx`（已登记 `scripts/shared-ui-registry.json`）+ 双端薄包装 `src/renderer/src/components/race/RaceSourcePlanBar.tsx` 与 `mobile/src/components/RaceSourcePlanBar.tsx`。有 `sourcePlan` 时默认显示无框摘要条（可展开/收起、移除），展开才出现编辑框；`build_audit` 标签与占位符使用专属 `raceSourcePlanBuildLabel`（「待实施的最终方案（可选）」）而非审辩文案。桌面发令弹窗每次重开干净复位。
- **`useRaceSeedController`**：引入 `enabledTouched` / `modeTouched` / `assistantTouched` ref，每次 `buildSeedItems` / `mergeSeedItems` / 切模式后对未手动触碰的轮次执行 `applyDefaultTurnIsolation` 并清理滑出窗口的 ID；`reclassifySeedItems` 只消费 `userAuthoredPrompt`（为通道 A 程序化追加预留）；修复 `onToggleAllSeedItems` 不在 state updater 内写 ref。
- **`ContextSeedEditor`（桌面）/ `MobileContextSeedEditor`（手机）**：全 4 模式在有可带历史轮次时展示，收件人随模式动态切换（分阶段模式为 `builder` + 全部 `auditor*` 槽位），问号 Tip 在分阶段模式下隐藏 `✕ 执行者 · 审计` 矛盾文案并切换 `raceSeedTipWhyStaged`。
  - 每轮拆成两个同级独立控件：左侧复选框管「用户这句话」（补 `aria-label`），下方 AI 开关管「该轮助手回复」；旁边无框灰字（写盘轮 `改了 N 个文件 · 约 X 字`，纯讨论轮 `约 X 字`）点击就地展开/收起预览正文（`projectSeedTurnRowView` 统一派生，无单独「预览」按钮文案、无按钮嵌套、手机触控热区 `min-h-[44px]`）。
- **文案正名**：双端 `执行并审修` → `执行并审计`、`审修现有改动` → `审计现有改动`、`转执行并审修` → `转执行并审计`、`赛马完成 · 审修结果` → `赛马完成 · 审计结果`（内部报告正文凭历史解析双认，不破坏旧卡）。

## 4. 测试与验证

- 新增/扩展单测：
  - `src/shared/shellMutationRisk.test.ts`（写盘命令含 `--fix` / `-w` / `find -fprint` / `sort -o` / `git --output` 与只读命令边界）；
  - `src/shared/raceRequirementContext.test.ts`（`evaluateRaceLaunchReadiness`、`projectSeedTurnRowView`、24k 硬预算、定向回填、直传 `[图 N]`、CRLF 原串偏移、`ask_user` 哨兵过滤、`promptDerived` 赛马卡去重）；
  - `src/main/race/RaceStagedContextStore.test.ts`（bundle 读写、克隆深拷贝与缺失/SHA 回滚、软链逃逸拦截、共享单例 LRU 失效、规划图片+文档附件回填、`build_audit` 同目录自排除、纯附件 manifest）；
  - `src/shared/raceContext.test.ts`（配方 parser 三数组交集与优先级、`defaultStrippedIds` 快照过滤）；
  - `src/shared/raceFlow.test.ts`（`titleKind` / `showVersion` / `promptDerived` 结果卡矩阵）、`src/main/race/raceViewModel.test.ts`（6 个 V1 投影字段）、`src/main/race/RaceOrchestrator.multiAudit.test.ts`（复审不再包含执行者自述）。
- 实测记录：上述核心测试与 `JudgePanel.preJudge.test.tsx` 在收尾阶段复跑 **8 文件 / 67 用例全部通过**；此前 V1 开发阶段 5 轮 XAgent 代码审核回环收敛至 2/2 `PASS`（P0=0 / P1=0），`/dev-test` 两轮实测反馈（主进程 6 字段投影、`build_audit` 源方案框文案、摘录收件人说明、`titleKind` 与 `promptDerived` 回流）均已修复。
- **待用户实测项**：真机跑 `build_audit` B 路（空主框勾选讨论轮）与 `audit_repair`（空主框靠宿主未提交改动），确认执行者与 1–3 路审计员收到同源需求、图片附件与定位线索且不双注；桌面 `RaceStatusPill` 的 `'stagedContext'` 芯片在 `RaceStatusPill.tsx` 并行改动合流后补齐。
