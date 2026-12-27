# 4.371 运行期会话设置切换单一写出口与生效语义真源（8 引擎 × 双端 × 模型 / 思考档 / 权限 / 子代理）

## 1. 用户诉求与背景

用户在执行中的 Codex 会话里改模型 / 思考深度，只看到一句中性的「操作成功」，而其他引擎有「当前回合仍用旧档 / 下一条消息起生效」这类说明，追问「这块各个引擎都有的功能该如何（收口）」。随后要求「架构最优」，派 Kimi 子代理出一版权威架构方案，并拍板三件事：滑块改为「拖动只预览、松手单次提交」；工作树里 8 份在途 `effortSwitchEffect` 直接清掉；Step 1–4 全量推进。实现完成后再走多轮只读审核（Kimi 10 轮 + Claude Code 2 轮）直到 `Approve`。

## 2. 判据：功能设计遗漏（生效语义只按「单端 + 单入口 + 三轴」规划）

不是某一处写错，而是「**这条设置轴 × 这个引擎 × 此刻**，到底什么时候生效、该不该告诉用户」从未被统一描述过，也没有唯一写出口：

- **入口各自拼装**：桌面主抽屉自己算 `effectBusy` 并弹卡，`Ctrl+M` / `Ctrl+E` 直接写 store 完全绕过提示；手机端模型有生效说明、思考深度却无条件 `onToast('success')`；权限切换在手机端还有一条直连 RPC 的绕过路径。
- **生效文案丢失目标档**：`opencode` / `dsh` 从 `auto` / `yolo` 降回 `default` 属「已弹出授权卡仍需手动确认」（`live-pending`），旧实现只按引擎取固定文案，仍会宣称「挂起卡自动放行」。
- **忙碌口径四处分叉**：桌面只看 `running/awaiting`；手机主会话传 `turnBusy`（含 `sending` / `dispatching`），权限入口又用 `sessionRunning`；Sidechat 用含 `starting` 的 `running`。
- **子代理 pending 真值缺口**：Claude 适配器 `subagents.update({ applied:false })` 之后再重启应用，编排层不认这条账，`sessionPending=false` 会被当成「已生效」。
- **滑块一帧一次 RPC**：拖动过程中每次 `pointermove` 都直接提交，拖动 A→B→A 仍会写入并弹提示。

属「运行期设置切换只按『能写进去』规划，漏了『生效语义单一真源 + 单写出口 + 真值回执』」的功能设计遗漏补齐。

## 3. 分层设计

```
桌面抽屉 / Ctrl+M·Ctrl+E / 独立 Picker / Sidechat
手机复合抽屉 / EffortPicker / ModeSwitch / Sidechat
                    │
                    ▼
   各端唯一 sessionSettingController（用户动作层：同值 noop、
   点击时冻结 effect、乐观上屏、串行写、失败按权威对账、通知去重）
                    │
        ┌───────────┼──────────────┐
        ▼           ▼              ▼
@shared 静态纯判定   IPC / RPC 写入   通知槽（SettingEffectToast / toast）
                    │
                    ▼
   SessionManager / SubagentRoleAppService（主进程权威写入 + 串行 +
   最后已确认值 + 广播）+ 8 引擎适配器
                    │
                    ▼
   session.meta / runtime / subagents.applyStatus → 双端重新水合
```

主进程不再解释 UI 文案，渲染层也不按引擎名猜动态子代理状态。

## 4. 共享层：生效语义单一真源

- **`src/shared/settingSwitchEffect.ts`（新增）** —— `resolveStaticSettingEffect` 按轴解析：`model` / `permission` / `effort` 三轴均复用 `EngineManifest` 穷举字段（`modelSwitchEffect` / `permissionSwitchEffect` / `effortSwitchEffect`，不建第二份真源；2026-12-26 起 `effort` 已由平台不变量升级为按引擎 manifest + 运行时回执，见 §12）；`resolveSettingEffectDecision` 把「是否变更 / 是否忙碌 / 冻结的 effect / 是否需要提示」一次算清；`isSettingEffectBusy(status, explicitBusy?)` 统一走 `@shared/sessionActivity.isSessionTurnActive`（仅 `running || awaiting`），Sidechat 由调用方显式注入层内 `turnActive`。
- **8 份引擎 manifest 清退在途字段（2026-12-26 已恢复 `effortSwitchEffect`）** —— 原删除 `codex` / `claude` / `kimi` / `opencode` / `omp` / `pi` / `dsh` / `antigravity` 上无消费者的 `effortSwitchEffect`；2026-12-26 起重新在 8 份 manifest 穷举声明该字段（见 §12）；`EngineManifest.permissionEffectKey` 收窄为 `PermissionEffectI18nKey`，写错键直接类型报错。
- **共享文案基座（`src/shared/i18n/settingEffects.ts` 新增）** —— 9 条双端共用键（含 `settingEffectEffortNextTurn` 与 `settingEffectPermLivePending`）下沉 `@shared/i18n`，桌面 `settings` 域与手机 `zh` / `en` / `types` 不再各存一份；手机端保留的紧凑措辞只许放 `mobile/src/i18n/overrides.ts`（`reason: 'compact'`，必须与基座不同），`test/i18nParity.test.ts` 守「共享键不得在端内重复定义」。

## 5. 桌面端：唯一写控制器 + 冻结 effect 的提示卡

- **`src/renderer/src/store/sessionSettingController.ts`（新增）** —— `changeSessionModel` / `changeSessionEffort` / `changeSessionPermissionMode` / `changeSessionSubagentModel` 四个入口统一承担：同值（同时比对显示值与已存档值）直接 `{ ok: true, changed: false }` 零 IPC 零提示；**点击时刻**先算 `busy` 与 `effect` 并冻结（权限带 `to`，降档不丢目标态）；写入被主进程接受后才弹通知；`model` 失败不跑 effort 收敛、成功则用 `resolveClampForModel` 收敛受支持档（`Ctrl+M` 同受益）；`effort` 按会话单调序号 + 串行写链，失败弹 `switchEffortFailed` 并 `sessionList()` 对账权威值（不硬回滚旧值、不覆盖更新的选择）；`permission` 按 `sessionId` 串行并比对主进程实际生效档，失败走 `reconcileSettledSessionMode` 回补；子代理写回 `applyStatus` 与 `sessionPending`。
- **`SettingEffectToast.tsx`** —— 改为消费 `SettingEffectNotice.effect`（登记表新增 `sessionId` / `effect` / `subagentOutcome` / `pending`），`EFFORT_BODY_KEYS` / `MODEL_BODY_KEYS` / `PERM_BODY_KEYS` 全 `Record<...>` 穷举；权限档与引擎静态默认一致时仍用逐引擎专属文案，出现跨档分支（`opencode` / `dsh` → `live-pending`、`omp` → `omp-yolo`）时按冻结 timing 路由。
- **入口收口** —— `useModelPicker.ts` / `permissionModes.ts` / `useComposerMenusAndHotkeys.ts`（`Ctrl+M` / `Ctrl+E`）全部改调控制器；`Composer.tsx` 里的独立 `EffortPicker` 抽到 `components/composer/EffortPicker.tsx`（改用 `PopoverSurface` 满足浮层 airspace 规则），`Composer.tsx` 只留一行 re-export。

## 6. 手机端：唯一 RPC 出口 + 忙碌口径统一

- **`mobile/src/services/sessionSettingController.ts`（新增）** —— 手机端唯一 `session.setModel|setEffort|setMode|setSubagentModel` 调用点：按 `sessionId:axis` 维护请求序号与串行写链（模型 / 思考档 / 权限各自成链，迟到回包与迟到失败都不得覆盖新选择）；写前乐观更新 runtime，写时捕获 `expectedPushGen` 防旧快照倒灌；**旧桌面兼容**：`session.setEffort` 回 `{}` 时保留本地 `thinking.current` 并照常提示；回包走 `isValidRuntimeView` 全形状校验（畸形回包不整帧覆盖）；失败统一 `loadRuntime` 权威对账；执行中成功按轴弹 `settingEffect*`（4.5s），空闲保留中性「操作成功」。
- **手机组件拆分** —— `EffortPicker.tsx` / `ModeSwitch.tsx` 从 `SessionToolbar.tsx` 抽出并由后者 re-export（生产入口仍是复合 `ModelEffortPicker` 与 `MobilePermissionTrigger`，两者保留 `@deprecated` 兼容导出）；`permissionSwitch.ts` 退化为薄委托，不再自己发 RPC 与判 timing。
- **忙碌口径统一** —— 主会话底部 `ModelEffortPicker` 传 `sessionRunning`（`running || awaiting`，不含 `sending` / `dispatching`），`ContextRing` 仍用 `turnBusy`；Sidechat 传层内 `turnActive = running && !starting`，并补齐实时 `starting` 同步（`branch` / `getMeta` / 流事件 / `doSend` 同源）与 `getMeta` 请求序号 + 回合代次（过期的成功回包、过期的 4004、`turnEnded` 之后迟到的无 `turnId` `toolActivity` 都不得改写进行态或误关浮层）。

## 7. 主进程：串行写 + 最后已确认值 + 子代理真值

- **模型 / 权限串行化（`sessionSubagentCoordinator.ts`）** —— 每个会话一条写链与目标令牌：适配器成功即提交真实结果（即便已被后续请求超越），被超越的旧任务不写回；最新请求失败时回滚到**任务开始时的真实值**（= 上一个已确认成功值），不再回滚到爆发前的旧值；`await` 返回后再次校验会话仍在 `sessions` 里，已删除会话不再写 `meta`、不再补广播、不再重建 runtime 快照，延迟广播表也在 `finally` 正确清理。权限轴同形（A→B 成功被 C 超越、C 失败时最终停在 B）。
- **子代理下发真值（`sessionSubagentCoordinator` / `sessionEventHandlers` / `sessionRouterTypes` / `sessionManagerState` / `sessionLifecycleReset`）** —— 新增独立于「编排层挂起队列」的 `adapterSubagentApplyPending`：仅 `hotApply` 引擎（当前 Claude）接收 `subagents.update({ applied:false })` 建 pending、`applied:true` 清 pending 并记证据；按 `key` 拒绝过期 ACK；`degraded:true` 记 `assumed` 且不播「已生效」；回合前恢复原配置的 `reverted:true` 记一次性标记，抑制「引擎已按新配置重启」提示；关闭 / 删除 / 销毁三处统一清理。
- **IPC 透传** —— `CyberSlotsApi.sessionSetSubagentModel` 返回真实 `SessionSubagentModelResult`（`applyStatus` / `sessionPending`），渲染层不再靠猜；远端 RPC 形状与 `REMOTE_PROTOCOL_VERSION = 1` 保持不变（旧桌面 `{}` 回包仍被手机端兼容）。

## 8. 共享滑块交互（`src/shared-ui/hooks/useEffortSliderController.ts` 新增）

只依赖 React、不碰 store / RPC / i18n：拖动只改局部预览，`pointerup` 单次提交（A→B→A 净变化为 0 不写不提示），`pointercancel` / 窗口失焦 / 丢失捕获一律清预览不提交；点击与方向键 / `Home` / `End` 立即提交；`followDefault` 下左 / 下键按单档递减（不再一跳到底）；只认主键与首个 `pointerId`，零宽轨道不产生 `NaN`，档位收缩时提交前重新夹紧；`disabled` 时不进入拖动。桌面 `ComposerBars.tsx` 与手机 `EffortPicker.tsx` 共用该状态机，视觉与触觉反馈仍留端内（手机按档位落点给 `haptics`）。

## 9. 门禁与回归锚点

- **`scripts/session-setting-write-guard.mjs`（新增，AST）** —— S1 桌面 IPC 单写（只许 `chatStoreSessionActions.ts` / `chatStoreRuntime.ts`）；S2 桌面组件零绕行（`useChatStore` 选择 / `getState()` 取写方法，含别名与 `.bind`、不误报局部 `useState`）；S3 手机 RPC 单写（只许 `mobile/src/services/sessionSettingController.ts`）；S4 生效反馈 UI / 控制器零引擎名字面量分支。带 `--selftest`（S1–S4 正反例 + 别名 / 解构 / spread / `var` 提升 / 默认值 / 不可达子树等边界 + `package.json` 与 `run-gates` 接线不变量），并已挂进 `typecheck:web` 与 `run-gates.mjs` 的 `ci-static`。
- **`test/conformance/engineCompatibilityEffortSwitch.test.ts`（新增）** —— 共享门面按 8 引擎静态表解析 `effortSwitchEffect`（omp/pi/opencode/dsh/claude=`hot`，codex/kimi/antigravity=`next-turn`）；真实 `SessionManager` 生命周期：在途 `setEffort` 按引擎真实能力热切并回传实际 `effect`（或零发帧返回 `next-turn`）、`steer` 不携带新档、出队排期与 `turnRetry` 自动读取 `meta.effort`；再逐个驱动 8 个**真实适配器**（fake CLI / fake server / fake channel）断言在途 `setEffort` 行为与下条 prompt 的出站载荷（2026-12-26 扩展为热切回执，见 §12）。
- 其余锚点：`engineCompatibilityModelSwitch.test.ts` 补全 8 引擎 `MODEL_SWITCH_EFFECT` 显式断言；`engineAdapterFacet.test.ts` 补齐 23 个 facet 守卫并钉 `EffortSyncable` 实现集合（claude / codex / omp / opencode / dsh / pi 实现，kimi / antigravity 不实现）；`test/engineParity.matrix.ts` 登记 `fallback.settingSwitchEffect*`；`SessionManager.setModel.test.ts` / `SessionManager.subagentApplyEvents.test.ts` 钉三态竞态、销毁期与 `applied/reverted/key` 状态机；双端 `sessionSettingController.test.ts`、`SettingEffectToast.engineCopy.test.tsx`、`SessionToolbar.modelSwitchNotice/effortFollowDefault`、`SideChatOverlay.turnActive`、`useEffortSliderController.test.tsx` 覆盖入口 / 文案 / 忙碌 / 拖动语义。

## 10. 验证与待实测

- **类型与静态门禁**：`npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0；`run-gates.mjs --selftest`、`check-reuse --dupes/--parity`、`airspace-guard`、`hooks-guard`、`ui-guard`、`arch-budget-guard`、`oxlint`（改动文件）全绿。
- **定向单测（按契约 417 未跑全量）**：核心 16 个文件 / 166 例全绿（含 8 引擎 effort conformance 10 例）；审核方另以只读方式独立复跑 14 + 5 + 2 组套件（121 + 31 + 33 例）全绿。
- **审核闭环**：Kimi XAgent 对架构与实现做了 10 轮「审核 → 修复 → 复审」（累计收敛模型 / 权限写竞态、Sidechat 代次、子代理 `assumed/reverted`、移动端回包校验与 AST 守卫别名 / `var` / 解构 / 默认值 / 不可达分支等边界），第 10 轮 `Approve`；Claude Code XAgent 两轮独立只读审核，第 1 轮 4 项 P2 全部修复，第 2 轮 `Approve`（0 P0/P1/P2）。
- **待用户实测**：① 执行中在桌面主抽屉 / 独立 Picker / `Ctrl+E` 分别改 Codex 思考档 → 三处同一句「当前回合（含引导）仍用旧档，下一条普通消息与自动重试起用新档」；② 手机执行中改思考档 → 不再只有「操作成功」，立即显示新档，失败弹提示并对账；③ 手机连旧桌面（`{}` 回包）仍可改档、提示与显示；④ `opencode` / `dsh` 从 `auto` / `yolo` 降回 `default` 不再宣称挂起卡自动放行；⑤ Sidechat `starting` 不弹「执行中等待生效」，真正 `running` / `awaiting` 才弹；⑥ 滑块拖动只发一次最终写，A→B→A 不写不提示；⑦ Claude 子代理改模型后，下条 prompt 重启完成前显示 pending，回合前改回不弹「已生效」。

## 11. 模型热切收口：DSH / OpenCode 即时切换与 Codex 当前回合（2026-12-23，契约 874）

背景：引擎升级后静态 `modelSwitchEffect` 登记与实际协议面出现偏差 —— DSH 已先下发 `session/selectModel` 且失败上抛却仍登记 `next-turn`；OpenCode v2 每个 step 重读会话模型，适配器仍把 `POST /api/session/:id/model` 推迟到下一条 prompt；Codex 0.155+ 已有 `turn/settings/update`，但受 `step_model_switching` 默认关闭约束。判据为**功能设计遗漏补齐**（非纯代码 bug）。

- **DSH / OpenCode 升格 `hot`**：`dsh.manifest.ts` / `opencode.manifest.ts` 的 `modelSwitchEffect` 改为 `hot`；`OpencodeAdapter.setModel` 在已建会话时立即 `POST /api/session/:id/model`（沿用最近一次 `syncSessionSelection` 记下的 `selectedEffort` 作为 `variant`，失败上抛由 `SessionManager` 回滚，成功后才翻本地 `modelId` 并广播 `models.update`），`parseModel` 支持按入参解析目标模型。
- **Codex 当前回合双通道**：`CodexAdapter.setModel` 始终写 `thread/settings/update`（保留旧版失败静默与下回合 `turn/start` 兜底），并在存在活跃 `activeCodexTurnId` 时追加 `turn/settings/update`；仅当回执 `status === 'applied'` 且 `activeCodexTurnId` 仍为原 `turnId` 时返回 `hot`，`targetUnavailable`、特性关闭、`-32601`、超时或回合已结束一律返回 `next-turn`（未知状态记 `protocol-mismatch` 审计）。
- **实际生效时机回传与双端覆盖**：`EngineAdapter.setModel` 返回 `ModelSwitchEffect | void`，经 `SessionSubagentCoordinator`（适配器未返回时回落 `modelSwitchEffect(engine)` 静态值）→ `SessionManager` / `sessionPort` → IPC `sessionSetModel` / 手机 RPC `session.setModel` 回传 `effect`；`@shared/settingSwitchEffect` 新增 `withActualModelSwitchEffect`，双端控制器以当次返回覆盖点击时刻冻结的静态判定（无回执 / 旧主进程回落静态表），Codex 因此只在真实 `applied` 时显示「已热切」。
- **测试与验证**：`OpencodeAdapter.test.ts` 新增即时下发 / 保留 variant / 拒绝不广播 3 例；`CodexAdapter.notifications.test.ts` 覆盖空闲、`applied`、`targetUnavailable`、旧版 / 特性拒绝、回合切换后迟到 `applied`、未知状态 6 例；`engineCompatibilityModelSwitch.test.ts` 公开管线与 8 引擎表同步（`dsh` / `opencode` → `hot`，`codex` 默认 `next-turn`）；`SessionManager.setModel.test.ts` / `settingSwitchEffect.test.ts` / 双端 `sessionSettingController.test.ts` 覆盖回传与覆盖。四套 tsc 通过；隔离 Dev Harness 实测 OpenCode 执行中显示热切提示、Codex 默认显示下条消息提示（截图 `.dev/test-runs/hot-model-opencode.png` / `hot-model-codex.png`）。全量测试 2177 文件 / 25417 用例中本会话 11 个测试文件全绿，17 个失败文件与本会话声明面交集为 0。**待用户实测**：DSH 真实目录执行中切换、OpenCode 真机同回合多 step 切模、Codex 开启 `step_model_switching` 后真机热切、手机端真机 Toast。

## 12. 思考深度热切收口与生效时机真源（2026-12-26，契约 890）

背景：用户反馈 OMP 运行中切思考深度提示变成「下次提问生效」，追问是否下一次模型调用就生效。经同级 `engines/` 开源源码核对与真实 CLI（Claude Code `2.1.357` / Kimi Code `2.11.0`）实测确认：omp / pi / opencode / dsh 原生支持回合内思考档热切；claude `apply_flag_settings { effortLevel }` 支持同回合生效（`set_max_thinking_tokens` 仍为下回合）；codex 仅在开启 `step_model_switching` 且 `turn/settings/update` 返回 `applied` 时热切；kimi 因 `TurnProcess` 构造时快照 `requester`，`POST /profile` 只影响下一回合；antigravity 闭源保守按 `next-turn`。判据为**功能设计遗漏补齐**（思考档沿用模型切模的「静态默认 + 当次实际回执」口径）。

- **单一真源与运行时回执**：新增 `src/shared/effortSwitchEffect.ts`（`EffortSwitchEffect = 'hot' | 'next-turn'`、`EFFORT_SWITCH_EFFECT_MAP`、`effortSwitchEffect(engine)`），8 引擎 manifest 穷举 `effortSwitchEffect`（omp/pi/opencode/dsh/claude=`hot`，codex/kimi/antigravity=`next-turn`）；`@shared/settingSwitchEffect` 复用 `withActualEffortSwitchEffect` 覆盖静态默认；`EngineAdapter.EffortSyncable.setEffort` 返回 `Promise<EffortSyncResult | EffortSwitchEffect | void>`（`EffortSyncResult = { effect, effective? }`），无回执时回落静态表。新增 `settingEffectEffortHot` 共享文案（中英）与手机端紧凑覆写。
- **编排层串行与真值**：`SessionSubagentCoordinator.setEffort` 改为按会话串行写链 + 目标令牌（与 `setModel` 共用 `configWriteChains`，消除 opencode / dsh / pi 跨轴覆盖），失败回滚到本次任务开始时的真实值、`adapterStable` 门控 `effective` 与 `hot` 回执、被超越时跳过中间 `session.meta` 广播、`finally` 释放令牌；`SessionManager.setEffort` / `sessionProviderSwitch.setEffortDirect` / `applySidechatSessionDefaults` / xagent 端口统一 `await` 提交。
- **适配器接入**：omp（`setThinkingLevelLive` 回读校验，忽略抛错、钳制回填 `effective`）、pi（`setEffort` 钳制并回填 `effective`）、opencode（`setEffort` 立即 `POST /model` 携带 variant，失败不改 `selectedEffort`）、dsh（`setEffort` 沿当前路由 `session/selectModel` 携带 `reasoningEffort`，瞬态无连接仍更新本地 `this.effort` 并 `emitThinking`）、claude（`pushEffortLive` 走 `apply_flag_settings`，进程退出 / `resetOnSpawn` / `onModelChanged` 结清在途并递增 `effortPushGen`，清回默认 / 拒绝 / 超时回落 `next-turn`）、codex（仅活跃回合 `turn/settings/update`，不写不可逆 `thread/settings/update` effort 默认值）；kimi `modelSwitchEffect` 由 `hot` 修正为 `next-turn`；抽取 `src/main/engine/settingSwitchHelpers.ts` 收敛 `normalizeEffortInput` / `settingSwitchError` / `effortEffectFromSent` 等公共小件（DshAdapter 同时提取 `activeModelSlug`，两适配器分支数回落 400 内）。
- **双端链路**：IPC `sessionSetEffort` 返回 `EffortSwitchEffect`，手机 RPC `session.setEffort` 在 runtime 视图附带 `effect`（旧桌面 `{}` 仍兼容），双端 `sessionSettingController` 用 `withActualEffortSwitchEffect` 覆盖提示；手机端 `expectedPushGen` 延后至 `startWrite` 内捕获防 A→B 突发丢权威回包；`SettingEffectToast` 路由 `settingEffectEffortHot` / `settingEffectEffortNextTurn`；`scripts/engine-setting-switch-audit.json` 移除平台级 effort 条目并登记 kimi model/effort 与 antigravity effort 降级原因，`engine-scenario-coverage.mjs` 仅在登记 `platformDefaults.effort` 时解析旧平台常量。
- **测试与验证（按契约 417 未跑全量）**：新增 `SessionManager.setEffort.test.ts`（串行 / 回滚 / A→B→A / 删除会话 / 与 setModel 共用写链 / `effective` 回填 / RPC 透传）、`rpcSessionControlHandlers.setEffort.test.ts`，扩充 `ClaudeAdapter.effortFollowDefault.test.ts`、`ompRuntimeSync.test.ts`、`PiAdapter.test.ts`、`OpencodeAdapter.test.ts`、`DshAdapter.createSession.test.ts`、`CodexAdapter.notifications.test.ts` 与双端控制器 / Toast / conformance 测试；三轮独立只读对抗审核收敛至 `APPROVE (0 P0/P1/P2)`；`npm run typecheck` 四套、`npm run lint`、`session-setting-write-guard`、`engine-scenario-coverage`、`scope-guard` 与 5 个定向测试文件 253 例全绿；Dev Harness 离线实测运行中切思考档弹出 `settingEffectEffortNextTurn` 文案并落盘 `meta.effort`（截图 `.dev/test-runs/devtest-effort-hot-switch-final.png`）。**待用户实测**：`--live` 下 omp / pi / opencode / dsh / claude 运行中切思考档显示「已热切」、kimi 运行中切模型显示「下次提问生效」、手机端连点突发与真机 Toast。

## 14. Antigravity 模型切换生效时机实测校正（2026-12-26，代码提交 `b68b2cff7`）

用户核对 Antigravity 的 ACP 模型 / 思考深度热切能力时，双端此前按 `modelSwitchEffect: 'hot'` 显示「已热切」，与上游实际行为不符。以本机 `agy acp --stdio`（`Antigravity ACP Server@1.6.4`）双回合探针核对 `transcript_full.jsonl` 的 `model` 字段：在 `request_permission` 暂停期发起 `session/set_model`（`gemini-4-hydrogen → gemini-4-neon`）与 `session/set_config_option(thought_level)`（`low → xhigh`），两者均即时返回 `config_option_update` 且当前回合 `stopReason=end_turn`，但**同回合下一步仍为 `gemini-4-hydrogen-low`**，仅下一条 `session/prompt` 才变为 `gemini-4-neon-low` / `gemini-4-hydrogen-xhigh`。判据：**生效语义真源与实测不符（功能设计遗漏收口）**，思考深度原 `next-turn` 判定不变；工具链仍保留在途 `session/set_model` 不中断执行与延迟 `session/resume|load` 的保护（见 [04-342](04-342-antigravity-acp-boundary.md) §23），仅对外生效时机登记与双端文案按真实时机收口。

- **单一真源**：`src/shared/engines/antigravity.manifest.ts` 的 `modelSwitchEffect` 由 `hot` 改为 `next-turn`，`src/shared/modelSwitchEffect.ts` 注释记下实测判据；桌面 `SettingEffectToast` 与手机 `SessionToolbar` / `sessionSettingController` 均经 `@shared/settingSwitchEffect` / `@shared/modelSwitchEffect` 自动显示「下次提问生效」，不再谎报「已热切」。
- **回归锚点**：`src/shared/modelSwitchEffect.test.ts`、`src/renderer/src/components/SettingEffectToast.engineCopy.test.tsx`、`mobile/src/services/sessionSettingController.test.ts`、`mobile/src/components/SessionToolbar.modelSwitchNotice.test.tsx` 与 `test/conformance/engineCompatibilityModelSwitch.test.ts` 同步将 `antigravity` 移入 `next-turn` 清单。
- **验证与待用户实测（按契约 417 未跑全量）**：定向 Vitest 7 文件 / 77 例全绿；`scope-guard` 7 文件全在允许面内；`typecheck` 四套与相关静态守卫通过；接缝包 `engine-pipeline-conformance` 131/132 文件通过（唯一红项来自其他会话 `SessionManager.seedDowngrade.test.ts` 新增私有旁路）。**待用户实测**：真实 agy 会话执行中切模型应提示「下次提问生效」、当前回合不中断、下一条提问才用新模型。

## 15. 行为口诀

**「生效时机只能由一条共享判据回答 —— 引擎差在 manifest，平台不变量写在门面，组件只许消费」**；**「写设置只有端内一个出口：先冻结 effect、再写、被接受才提示，失败按权威对账」**；**「忙碌只认 running / awaiting，Sidechat 的 starting 不是进行中」**；**「适配器说没应用就是没应用 —— pending / assumed / reverted 都不许播『已生效』」**；**「模型切模的实际生效时机以适配器当次回执为准，静态 manifest 只是默认值，拿不到回执才回落」**；**「思考档与模型切模同构：静态默认看 manifest，实际生效看适配器当次回执；清空档位/无进程/拒绝一律回落 next-turn；跨轴写共用一条会话串行链」**。

> [← 返回总览](../index.md)
