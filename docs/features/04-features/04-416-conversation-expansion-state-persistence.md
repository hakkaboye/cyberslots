# 4.416 对话流展开现场保留与活动窗 → 摘要 → Worked for 交接

> 2026-12-25 落地：用户反馈「运行中点击展开的活动窗，工具执行完下面出正文时突然被收起」；经确认按用户拍板落地两条边界——① 出正文时保持展开、正文结束（`turn_end`）随 `Worked for` 一起收起；② 切会话再切回、子代理卡内 ↔ 大窗/抽屉切换保留展开现场。判据：**交互状态设计遗漏补齐 + 功能新增（纯内存展开现场）**。
>
> 关联：[契约 882](../../agents/ui.md)、代码提交 `a6a641da1`（前置活动窗完整历史回看见 [04-03-conversation.md](04-03-conversation.md) 与 issue #49 条目、滚动链收口 `79fc2b0b`）。

## 背景与判据

- 旧实现中，运行中活动窗的「点顶栏展开全部步骤」（`showAll`）与完成态摘要展开（`summaryOpen`）是两套互不相通的组件局部状态：工具执行完、下方开始出正文时 `windowOpen` 由 `true` 翻 `false`，`ActivityWindow` 卸载、`showAll` 丢失，随即播放 220ms `DampedCollapse` 把几十行明细收成一行摘要。
- 即使补住第一道关口，正文写完 `turn_end` 到达后整段过程会被 `foldFinishedTurns` 折进新挂载的 `Worked for`：外层默认折叠把刚保住的内容整块吞掉，且 `ToolGroup` 换父树重挂载会清空内部展开态与思考展开态；切会话再切回也会因组件卸载丢失现场。
- 判据：**功能设计遗漏补齐（交互状态未规划跨边界生命周期）+ 新增功能（纯内存展开现场缓存）**，不是纯代码 bug；不落盘、重启清空，历史/冷启动仍严格按标准档/详细过程档默认折叠。

## 一、双端共享纯内存展开缓存

- **存储真源**（`src/shared-ui/hooks/streamExpansionStore.ts`）：按 `(scopeKey, kind: 'group' | 'thinking' | 'worked', itemId)` 存 `boolean | null`（`null` = 跟随档位默认，`true`/`false` = 用户显式选择）；纯内存 `Map`，LRU 上限 2000（写入/刷新热点移到队尾，超限淘汰最冷项并通知订阅者），不写盘、刷新或重启自然清空。提供 `forgetStreamExpansionForSession(sessionId)` 清理主会话及旗下全部 `subagent` 作用域、`clearStreamExpansion()` 全清并递增 `resetGen`（供下游模块级观测快照自动复位，杜绝跨测试残留）。
- **作用域隔离**（`src/shared-ui/hooks/useStreamExpansion.ts`）：主会话用 `sessionId`；子代理转录用 `subagentExpansionScopeKey(sessionId, taskId)`（`${sessionId}\u0001subagent\u0001${taskId}`）；`StreamExpansionScopeContext` 可显式覆盖作用域，空串降级为组件局部态（防未命名子代理串到父会话）。
- **Hook 边界**：`useStreamExpansion` 在 `scopeKey`/`itemId` 为空时降级局部态，空作用域内切换 `itemId`/`kind` 或进入受管作用域即清空旧局部态，防复用实例 `'' → 's1' → ''` 或 `tools-1 → tools-2 → tools-1` 复活旧值；`useThinkingOverrides` 对输入思考 ID 去重并按 ID 精确订阅，快照对 `toString`/`__proto__` 等原型键安全，避免重复 ID 触发 `useSyncExternalStore` 无限重渲染。
- **稳定 `Worked for` 键**（`src/shared/turnFold.ts`、`src/shared-ui/hooks/streamExpansionStore.ts`）：`RenderItemOf` 的 `worked` 项新增 `anchorId` —— 单回合取 `${turn_end.id}${#uN 分段后缀}`，全量/切片/异步子代理卡并入同回合均不漂移；子代理转录合成的 `st-end` / `st-end-<seq>` 会在新波次到达时改名并把 `'st-end'` 挪给新波次，故改用该波次首个折叠过程项的稳定消息 ID（`st-wave:<id>`）防多波次漂移与碰撞。`resolveWorkedExpansionId` 优先级为「外层任务链 `workedKey` → `anchorId` → 末条消息 ID → 原始 key」；`src/shared/streamItems.ts` 的 `renderItemEqual` 同步比较 `anchorId`，保证 memo 不失配。
- **内存回收闭环**：
  - 桌面：`src/renderer/src/store/sessionMemoryLifecycle.ts` 在会话移除/列表对账回收时调用 `forgetStreamExpansionForSession`（仅回收已消失会话，存活 sidechat 豁免）。
  - 移动端：`forgetMobileInteractionSession`（删除归档）→ 清理目标会话；`clearMobileSidechatPromoteOpId`（Sidechat 删除及 promote 收到 4004 自删收敛）→ 清理分支；`resetMobileRuntimeCursors`（切换宿主/解绑/吊销）→ 全清并复位对账观测；`sessionListReconcile` 在 `resolveRefreshAllPatch` 的 `session.list` + `session.listArchived` 同轮均成功时按 `visible ∪ archived` 差集回收已消失受管会话（`isSessionBuried` 5s 归档墓碑保护；单表刷新、`!aR.ok` 失败回退、过期 `superseded` 回包与并发独立 `mergeVisibleSessions` 均不触发，避免归档/还原/抖动误清；赛马角色与 Sidechat 天然不在普通列表，不误伤）。

## 二、活动窗 → 摘要 → Worked for 交接

- **同一用户意图**（桌面 `src/renderer/src/components/MessageList.tsx`、移动端 `mobile/src/components/ActivityGroup.tsx`）：活动窗 `showAll` 与完成态摘要 `summaryUserOpen` 共用同一 `group` 键（`tools-${首条工具 id}`），活动窗点顶栏展开即写 `group = true`；点开后再主动收起回 3 行写回 `null`（撤销全展回到档位默认），不写 `false` 以免把后续切「详细过程」档误锁成折叠。
- **封口免收拢**：`windowOpen: true → false` 时若实际封口态保持展开（`baseSummaryOpen = summaryUserOpen ?? (hasExpandedThinking ? true : toolSummaryOpen)`）或命中定位高亮，则不播 `DampedCollapse`，同帧以展开态摘要落定，正在阅读的明细连续可见；若用户点开后已主动收起、或仅小窗滚轮上翻（桌面不点展开），仍正常播放 220ms 阻尼收拢。显式 `summaryUserOpen === false` 且仅存在 `hasExpandedThinking` 时不再误免收拢（按实际 `baseSummaryOpen` 判据）。
- **仅展开思考同样承接**：未点 `showAll`、仅点开组内某条思考正文时，封口/直接折入 `Worked for` 后仍保持组与思考展开；若该组此前在完成态被手动合上（`summaryUserOpen === false`），迟到流式重开活动窗时用户在窗内主动点开思考会覆盖旧 `false`，避免封口瞬间正文被折没。
- **随 `Worked for` 收起与原样复原**：`turn_end` 折入 `Worked for` 时，标准档下外层 `worked` 键未被点过仍按默认折叠收起；用户手动展开 `Worked for` 后，内部工具组与思考仍按之前保存的 `group`/`thinking` 偏好原样展开。移动端与桌面端同构，`WorkedForRow`/`WorkedFor` 均消费 `anchorId`。
- **定位瞬态不写穿缓存**：搜索高亮 `containsHighlight` 与移动端 `jumpTarget` 触发的展开只写组件局部瞬态（`locateOpen` / `locateShowAll` / `highlightMounted`），不写全局展开缓存；详细过程档下离屏 `WorkedFor` 被定位后，200ms 后 `searchHighlight` 清空仍保持真实明细挂载不回退占位块；手动合上定位临时展开项只清局部瞬态、不写 `false` 锁死详细档；进入档位默认展开（`baseOpen`）时清理 `locateOpen`，标准 ↔ 详细档往返不残留定位展开态。

## 三、子代理转录与卡内 ↔ 大窗 / 抽屉

- **桌面子代理**（`src/renderer/src/components/stream/TranscriptItem.tsx`、`TranscriptPane.tsx`、`SubagentTranscript.tsx`、`TaskCard.tsx`、`TaskLegacyMembers.tsx`、`ExecTranscriptModalHost.tsx`、`src/renderer/src/store/execTranscriptStore.ts`）：`SubagentTranscriptBody` 接收 `expansionScopeKey` 并向下透传至 `TranscriptPane` / `WorkedRow` / `ActivityWindow` / `ThinkingBlock`；`TaskCard` 内联转录与 `ExecTranscriptModalHost` 大窗共享 `subagentExpansionScopeKey(sessionId, msgId)`（单成员卡）/ `msgId:agentId`（legacyBatch 成员），卡内展开后打开大窗直接处于同一展开态，切不同成员严格隔离。
- **首帧/瞬态保键**：`ExecTranscriptTarget` 新增 `batchMember`（`TaskLegacyMembers` 与 `TaskCard` 卡头首成员入口传入），使首帧 `msg` 未水合时作用域仍按 `${msgId}:${agentId}` 计算；`ExecTranscriptModalHost` 以 `shown ? sessionId : matchedSnapshot?.sessionId` 与对应 `expansionScopeKey` 渲染，非权威态瞬时 `msg` 缺失或关窗离场帧都不闪回旧目标、不丢 `:agentId`；`SubagentTranscriptBody` 在作用域切换时按 `key` 重挂载防跨作用域复用实例残留。Workflow / Swarm / Race 赛道分别使用独立 `subagentExpansionScopeKey` 前缀，互不串态。
- **移动端子代理与入口**（`mobile/src/components/SubagentTranscript.tsx`、`TurnParts.tsx`、`StreamItems.tsx`、`TurnStats.tsx`、`WorkflowRailPill.tsx`、`SwarmPill.tsx`、`RaceLaneSheet.tsx`、`activityLeaves.tsx`）：`WorkflowCard` / `WorkflowAgentRow` / `SwarmPill` / `RaceLaneSheet` 等脱离父 `SessionIdContext` 的入口显式传入 `sessionId` 或覆盖作用域；legacyBatch 多成员按 `${msg.id}:${memberId}` 隔离；子代理活动窗/思考展开态随 `TurnParts` 透传，`WorkedRow` 消费 `anchorId`。

## 四、回归与验证

- **定向回归（按契约 417 未跑全量）**：21 个关联测试文件 / **452 例通过** —— 共享缓存 7 例（跨卸载保留、作用域隔离、空作用域换键/往返、重复 ID 与原型键、LRU 热点、清理、锚点键）、桌面主对话（活动窗展开承接正文/主动收起对照/随 Worked for 收起与跨会话/仅展开思考直折/定位不写穿与切档往返/迟到重开思考/异步卡并入/详细档离屏定位）、桌面子代理（活动窗与多波次 `st-wave` 锚点）、卡内 ↔ 大窗共享与 legacyBatch 成员隔离、移动端主对话与子代理对等、移动端清理生命周期与真实 `resolveRefreshAllPatch` 全矩阵、`streamItems` 相等性。
- **静态与接缝**：完整 `npm run typecheck`（`typecheck:node` / `typecheck:web` 含全部门禁与自检 / `typecheck:mobile` / `typecheck:tests`）exit 0；40 个改动文件 `oxlint` 0 warning 0 error；接缝包命中 4 个（115 个测试文件 / 1803 例，其中无关的 codex 模型热切用例在满载并发下抖动，单独重跑 24/24 通过）。
- **待用户实测**（本终端未做真实 Electron 桌面窗与手机 PWA 交互验收）：
  1. 发起含 ≥4 步工具与思考的回合，运行中点击活动窗顶栏箭头展开全部（或点开某条思考）→ 等工具完成、下方开始流式输出正文：应不播放收拢动画、保持展开明细；另开一轮点开后再主动收起回 3 行，出正文应正常收拢且切详细过程档仍可展开。
  2. 等回合结束：正文上方折进 `Worked for Xm Xs` 并默认收起；点开 `Worked for` 后内部刚才展开的工具组与思考保持原样；切到其他会话再切回本会话，现场保留且不串会话。
  3. 桌面单成员子代理卡内展开 `Worked for` 与工具组后点 `⤢` 打开大窗（手机内联卡 ↔ 全屏抽屉）：直接处于同一展开态；对多成员 Workflow / Swarm / 批量 Task 卡切换不同成员应各自隔离。

> [← 返回总览](../index.md)
