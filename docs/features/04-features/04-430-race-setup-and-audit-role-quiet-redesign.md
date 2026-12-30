# 4.430 双端赛马发令台、设置与审计角色预设「静谧」重设计

> 让「发起赛马 → 配角色 → 发令」这条主链路不再被分屏、套框与叠线切碎：桌面发令台回到单列自上而下的一张纸，审计与选手角色行单行直显职责与模型，修复轮次与采纳策略从笨重控件退成一行轻触发器，手机端同体例对齐。
>
> 关联代码提交：`2cd593f40`（本功能）、`b82ae4752` / `0ad61408f` / `aef303afc`（同轮纯实现缺陷修复与 E2E 收口，见末节）。

## 1. 背景与判据

- 发令台此前是 `min-[900px]:grid-cols-[388px_minmax(0,1fr)]` 双栏分屏，左任务/右角色各自滚动，任务输入框无边框无底色，与背景融为一体，看不出是输入区；发令按钮里嵌着 `Ctrl↵` / `⌘↵` 角标。
- 多角色审计落地后，审计角色与选手角色行层层套框、行间再挂分隔线，职责说明被折成多行或藏进弹窗；配置面与角色配置面体例不一致。
- 「最大修复轮次」沿用旅行箱密码锁式 `NumberRollerPicker`：截获弹窗滚轮、带 36px 渐变遮罩，视觉重量压过内容本身；「预置采纳策略」平铺 6–8 个方框 tag 占满整行。
- 判据：**功能优化（交互与视觉收口）**——不改赛马编排语义、不改数据契约，只把双端配置面收成一条可读的纵轴。

## 2. 关键落地

### ① 桌面发令台单列收口（`src/renderer/src/components/race/RaceSetup.tsx`）

- 弹窗收窄为 `w-[min(680px,94vw)]`，移除 `min-[900px]` 双栏网格与中缝竖线，按**任务输入 → 上下文 → 角色配置**自上而下统一滚动。
- 附件预览、输入框（`min-h-[108px] max-h-[260px] resize-y`）与底部幽灵工具栏（附件 / 提示词 / 提炼需求）整体包入 `rounded-xl border border-line bg-bg-input`，聚焦切 `focus-within:border-accent/80`；内部按钮保持无框幽灵态，避免 Box-in-Box。
- 发令按钮移除 `Ctrl↵` / `⌘↵` 角标，`Ctrl/⌘ + Enter` 键盘提交行为保留（`RaceSetup.test.tsx` 断言按钮文本不含 `Ctrl` / `⌘` / `↵`，且输入容器带 `border-line` + `bg-bg-input`）。

### ② 「携带本对话上下文」默认收起（`src/renderer/src/components/race/ContextSeedEditor.tsx`）

- `expanded` 默认 `false`，发令台每次重开经 `seedEditorKey` 递增强制回到收起态，收起态只留一行摘要与模式分段。
- 展开态双模式分段器补齐 `data-surface-role="segmented"`，使 `.seg-track` / `.seg-pill` 的高光阴影被几何 Lint 正确识别为分段控件，不再误报 D4 `stacked-divider`。

### ③ 审计 / 选手角色行单行直显（`RaceRoleRows.tsx`、`AuditRolePicker.tsx`、`AuditRoleManagerDialog.tsx`）

- 每行一条纵轴：角色名 + 职责文案单行直显（`roleExtra`）+ 引擎/模型/思考深度尾槽，去套框、去行间线，列表显隐交回父栈单一推导。
- 审计角色管理器与审计角色选择器统一同一体例，与设置页赛马区块（`SettingsRace.tsx`）对齐，不再各自一套卡片。

### ④ 修复轮次步进器共享件（`src/shared-ui/components/RaceRepairRoundStepper.tsx` + 桌面 / 手机薄壳）

- 顶替 `NumberRollerPicker` 的密码锁式滚轮：**不再截获弹窗滚轮、不再有 36px 渐变遮罩**。
- 透明轻底衬 + 极弱 `−` / `+` 细线按钮（hover / active 才微亮），静止态视觉重心落在 `5 轮`。
- 保留完整 `spinbutton` ARIA 语义与 `ArrowLeft/Right/Up/Down/Home/End` 键盘操控；`variant: 'compact' | 'touch'` 双档，桌面与手机共用同一逻辑（`RaceRepairRoundStepper.test.tsx` 覆盖边界禁用与键盘步进）。
- 桌面与手机本体各留一层 5–13 行的薄壳（`src/renderer/src/components/race/RaceRepairRoundStepper.tsx`、`mobile/src/components/RaceRepairRoundStepper.tsx`），只做文案与尺寸适配。

### ⑤ 采纳策略单行分组下拉（`src/renderer/src/components/race/RaceAdoptStrategySelect.tsx`）

- 复用 `Select` 的 items 分组模式，顶替 6–8 个平铺方框 tag：按「融合采纳 / 直接采纳」两组渲染，`prefer*` 归融合、其余归直接。
- 保留直白中文文案（「以 A 为准，结合其余」/「采纳 A」）。
- **失效态不静默回退**：关闭选手 C 后若残留 `adoptC`，以暖琥珀提示重新选择，而不是悄悄改写成别的策略。

### ⑥ 移动端同体例对齐（`mobile/src/components/**`）

- `RaceFireSheet.tsx`、`RaceSettingsPanel.tsx`、`race/MobileAuditRoleManagerSheet.tsx`、`race/RaceRoleConfigList.tsx`、`MobileContextSeedEditor.tsx`、`MessageBubble.tsx` 与桌面共用同一分组卡与文案体例；新增 `raceAdoptGroupMerge` / `raceAdoptGroupDirect` 等键在中英 `i18n/{zh,en,types}.ts` 同步。
- 双端共享件登记进 `scripts/shared-ui-registry.json`，防止移动端另写一套步进器。

### ⑦ 同批行为收口

- **上下文默认隔离只认实施轮**（`src/shared-ui/hooks/useRaceSeedController.ts`）：分阶段模式默认隔离仅作用于带真实写盘/修改工具的汇报轮（`hasWriteTools`），纯讨论轮保留协商正文，防止赛后指代悬空；用户手动隔离的条目永不被模式切换覆盖。另支持 `prebuiltItems`，让手机端可直接消费服务端预构建的候选条目。
- **审计结果汇报头**（`src/shared/raceResultReport.ts`）：`deliveryKind === 'audit'` 或只有审计摘要时使用审计专用首行固定语（中英各一：「以下是刚完成的审计结果，请阅读了解：」），`detectRaceResultReportLang` 同时兼容历史方案汇报前缀，老消息仍能识别语言。
- **选择器与模型列表静谧化**（`Select.tsx`、`src/shared-ui/components/ModelList.tsx`）：触发器去实线框、分组标题轻量化，供发令台与设置页共用。

## 3. 同轮纯实现缺陷修复（不计入功能流水）

| 缺陷 | 判据 | 修复 |
|---|---|---|
| 提炼需求把提示词回显的内部 nonce 封装块（`transcript-*` / `originating_conversation-*` / `user_prefix-*` / `previous_draft-*` / `user_edits-*`）当成规格正文写入主框 | 实现与既定「三层容错解析」设计不符（`src/shared/raceRequirementContext.ts`） | 围栏感知地剥离封装块与前置引导行；`## 待确认项` 仅保留有效列表项；仅剩孤立待确认项而无实质需求节时判空产出，UI 报错并保留重试，主框保持空白 |
| Dev Harness 只读判定硬编码 `ctx.meta.sidechat`，`specDistill` 等只读会话在离线回显下被误判可写 | 实现与 `sessionPolicyFor` 单一真源设计不符（`src/main/devHarness/scriptedAdapter.ts`、`isolationRpcPolicy.ts`） | `assertReadOnlyEnforced` / `WRITE` 闸改按会话访问策略判定；放行 `race.distillStart` / `distillCancel` / `distillGet` 并复用宿主会话归属校验 |
| E2E 提示词插入场景在表单异步挂载窗口内误点主 Composer 触发器 | 测试场景选择器缺作用域（`test/e2e/scenarios/promptForms.scenario.ts`） | 先等待目标 `textarea` 挂载，再点击容器内 `triggerSelector`（SideChat 限侧栏、赛马限发令卡） |

## 4. 验证

按契约 417 未跑全量，均在最后一笔编辑后执行：

- 定向单测：`RaceSetup.test.tsx`（18/18）、`ContextSeedEditor.test.tsx`、`SettingsRace.piCatalog.test.tsx`、`useRaceSeedController.test.tsx`、`RaceRepairRoundStepper.test.tsx`、`raceResultReport.test.ts`、`raceFlow.test.ts`、`RaceRoleRows.test.tsx` 全绿；同批修复另跑 `raceRequirementContext.test.ts`、`scriptedAdapter.test.ts`、`isolationPolicy.test.ts`、`SpecDistillService.test.ts`、`useRaceDistillController.test.tsx`。
- 静态门禁：`node scripts/ui-guard.mjs`（U1–U13' 零违例）、`node scripts/harness/e2e-selectors-guard.mjs`、`npm run typecheck:quick`（node / web / mobile / tests 四套 tsc）全部通过。
- 隔离 Electron Dev Harness 实测（离线脚本引擎）：发令台 680px 单列、输入区有界、「携带本对话上下文」默认收起、发令按钮无快捷键角标；展开态 `layout` 几何神谕 `violations: []`；提炼空产出被拦截且主框保持空串、上下文勾选与重试入口保留；`layout.scenario.ts` 2/2、`prompts.scenario.ts` 1/1、`promptForms.scenario.ts` 3/3 通过。
- **待用户实测**：真实模型下「提炼需求」的正文质量（结构、指代展开、待确认项准确性），离线适配器只回显不生成真实规格，无法覆盖该项。

## 5. 关键文件

- 桌面：`src/renderer/src/components/race/{RaceSetup,ContextSeedEditor,RaceRoleRows,AuditRolePicker,AuditRoleManagerDialog,RaceAdoptStrategySelect,RaceRepairRoundStepper}.tsx`、`src/renderer/src/components/{SettingsRace,Select}.tsx`
- 共享：`src/shared-ui/components/{RaceRepairRoundStepper,ModelList,RaceSourcePlanBarView,RaceDistillReceiptView}.tsx`、`src/shared-ui/hooks/useRaceSeedController.ts`、`src/shared/{raceResultReport,raceRequirementContext}.ts`
- 手机：`mobile/src/components/{RaceFireSheet,RaceSettingsPanel,MobileContextSeedEditor,MessageBubble,RaceRepairRoundStepper}.tsx`、`mobile/src/components/race/{MobileAuditRoleManagerSheet,RaceRoleConfigList,raceRoleModel}.ts*`
- 测试：`RaceSetup.test.tsx`、`ContextSeedEditor.test.tsx`、`RaceRoleRows.test.tsx`、`RaceRepairRoundStepper.test.tsx`、`useRaceSeedController.test.tsx`、`raceResultReport.test.ts`、`raceRequirementContext.test.ts`、`scriptedAdapter.test.ts`、`isolationPolicy.test.ts`、`test/e2e/scenarios/promptForms.scenario.ts`
