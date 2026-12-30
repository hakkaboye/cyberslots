# 4.427 自定义 ACP 本地 CLI 引擎：本机自动发现、动态控制面与通用 ACP 基座

> 关联变更记录：[2026-W53](../changelog/2026-W53.md) · 返回 [模块目录](README.md) / [功能总指引](../index.md)
> 代码提交（本对话链）：基座 `e94e56d0a`；自动发现与默认模型/思考档 `02ef39275`；Tier1+2 能力与用量 `e6e00c8b2` / `10e3a474a`；防御性修复 `d37b92139`；Node 运行时与退出详情 `3478e4ece`；底座排雷 v2.3 `1c8e20ae8`；设置页错误态与 Harness 隔离 `069b6d890`。

## 1. 定位与产品边界

自定义 ACP（引擎 id `acp`，`kind: 'custom-acp'`，T2 清单 `src/shared/engines/acp.manifest.ts`）用于接入用户本机已安装、遵循 **Agent Client Protocol（ACP）v1** 的外部 CLI（如 Qoder CLI、CodeBuddy、Qwen Code、TRAE CLI、Cursor Agent、Gemini CLI、Cline、GitHub Copilot CLI、goose、Kiro CLI、Kilo 等）。

- **一等公民可见性**：启用后的配置出现在「新建对话」引擎选择器、「切换引擎」菜单、侧栏与消息流引擎徽标、引擎列表与「用量统计」顶栏筛选器中。名称、字母徽章与强调色按 Profile 配置展示（或通用 ACP 图标）。
- **明确的非目标（Phase 1 安全与能力边界，非缺陷）**：
  - 不参与**赛马**、**定时任务（Cron）**、**跨引擎子代理 / XAgent**、**Sidechat**、**Worktree 隔离创建**与**手机远程会话**（`sessionCustomAcpGuards.ts` 集中守卫，远端投影仅暴露脱敏只读信息）。
  - 不注入 `mcpServers`（`mcpToolSupport: 'unsupported'`，`builtinMcpTransport: 'none'`），不声明宿主 `fs` / `terminal` 回调代理（`clientCapabilities.fs = false`、`terminal = false`）。
  - **明确不做** `session/list`（发现/导入 CLI 自身历史会话），由用户在设置页手动管理 Profile，历史会话经 CyberSlots 自身会话记录续接。

## 2. 本机已安装 CLI 自动发现与一键添加（零隐式下载）

实现位置：`src/shared/customAcpCatalog.ts` + `src/main/engine/acp-custom/discoverCustomAcp.ts` + 设置页 `src/renderer/src/components/SettingsCustomAcp.tsx`。

1. **两梯队预设目录（43 项）**：预置命令名、别名（如 `qoderclicn`/`qodercli`、`codebuddy`/`cbc`）、启动参数（`--acp`、`acp`、`acp serve`、`agent stdio` 等）、默认安全环境变量（如 Kiro 的 `KIRO_NO_AUTO_UPDATE=1`）与官网链接。内置 8 引擎（`claude`/`codex`/`kimi`/`opencode`/`omp`/`pi`/`dsh`/`antigravity`）命令全部排除，目录内**零 `npx -y` / `uvx` 隐式联网拉包**。
2. **只读并发扫描（零子进程）**：扫描 `PATH`（含登录 Shell PATH 水合）与跨平台常见安装目录（`~/.local/bin`、`~/.grok/bin`、`~/.minimax-code`、npm/pnpm/yarn/bun/volta/fnm/mise、Homebrew、Windows `%LOCALAPPDATA%` 常见 CLI 目录等），并叠加 `*-acp` / `*-acp-server` 命名启发式（标记「疑似 ACP」，提示添加后验证握手）。
3. **严格可执行入口解析**：统一走 `resolveCliEntry({ strictShimUnwrap: true, unwrappedShimPolicy: 'reject', rejectUnc: true })`。Windows 下复杂 shim 无法安全解包或无法定位真实 `.exe`/`.js` 时，候选如实标 `runnable: false`（显示「选择真实文件」打开预填表单），不拿未解包 `.cmd` 盲启。
4. **包身份核验（防同名误配）**：预设可声明 `expectedNpmPackages` / `rejectedNpmPackages`。例如 `grok`（Grok Build，`grok agent stdio`）仅接受官方 `@xai-official/grok` 包或独立原生二进制；命中社区包 `@vibe-kit/grok-cli`（不支持 `agent stdio`）时自动跳过并继续扫描后续 `PATH` 候选。
5. **手动兜底与浏览**：「添加自定义 ACP 引擎」表单支持裸命令名（自动按 `PATH` 解析）、绝对路径或点「浏览…」调原生 `dialog.showOpenDialog` 选择文件。支持默认环境变量合并、图标（字母徽章或通用 ACP 图标）与强调色自定义。

## 3. Node.js 运行时四级解析（修复原生模块 ABI 失配）

实现位置：`src/main/config/customAcpRuntime.ts` + `src/main/platform/cliExecutable.ts` 的 `extractShimBundledInterpreters` / `extractShimNpmPackageHint`。

- **背景根因**：`mcode.cmd` 等包装脚本解包成 `.js` 入口后，若默认以 `process.execPath` + `ELECTRON_RUN_AS_NODE=1`（Electron 内嵌 Node 24，ABI 149）执行，会无法加载按随附 Node 22（ABI 127）编译的 `better-sqlite3` 原生模块而启动即崩；即使改用系统 PATH Node 24（ABI 137）同样不匹配。
- **严格优先级（全部零子进程探测，最后一步 spawn 除外）**：
  1. **用户显式 `profile.nodeRuntime`**：校验路径存在、非 UNC、非脚本 shim（必须是真实 `node`/`node.exe` 二进制）；无效则 fail-closed 报错，**绝不静默回退 Electron**。修改 `nodeRuntime` 计入 `execConfigChanged`：递增 `configRevision`、吊销该 Profile 旧信任记录、纳入信任披露与 `configFingerprint`。
  2. **随附 / 同目录 Node**：shim 文本锚定的解释器路径（如 `SET "_prog=%dp0%\node.exe"`、`$basedir/node$exe`）→ shim 同目录 `node(.exe)` → 私有安装根（如 `~/.minimax-code` 下的 `runtime/`、`node/`、`node-v22.*` 等，避开全局共享目录且有界扫描）→ 目标 `.js` 同目录直邻 `node(.exe)`。
  3. **系统 PATH 原生 `node(.exe)`**：跳过 `.cmd`/`.ps1` 包装脚本与 Electron 自身可执行文件。
  4. **Electron 内置运行时兜底**：仅此分支注入 `ELECTRON_RUN_AS_NODE=1`（守契约 652）。
- **UI 支持**：编辑表单提供「Node.js 运行时（可选）」输入框与「浏览…」按钮；发现卡片展示检测到的随附运行时路径；`lastError` / `stderrSummary` 命中 `NODE_MODULE_VERSION` 时展示「原生模块 Node ABI 不匹配」提示，引导用户指定随附 Node。

## 4. 探针验证、退出详情持久化与诊断闭环

- **两种探针模式**（`src/main/engine/acp-custom/probeCustomAcp.ts`）：
  - `handshake`：完成 `initialize`（校验 ACP v1 协议版本与认证要求）即返回。
  - `session`：追加 `session/new` 实测会话可用性与 `sessionCapabilities`（`loadSession`/resume、fork、close、图片/内嵌上下文能力），并提取可用模型数、当前模型、思考深度档位列表供设置页卡片展示模型数/档数徽章与默认模型 `<datalist>` 联想。
- **总预算与收尾纪律（排雷加固）**：默认 **25s 单一总截止预算**覆盖 `initialize`、`session/new`、延迟目录等待与 `session/close`（每步显式检查剩余预算，严禁把 `0` 传给禁用超时的 `channel.request`）；`session/update` handler 在 `initialize` 前注册，按与适配器一致的合并语义接收早到配置推送；仅预设声明 `lateCatalogWait: true`（如 Qoder CLI、Kiro）且模型候选列表为空时，在剩余预算内有界（≤3s）等晚到的 `config_option_update`，收到可用模型即提前结束；缺 `sessionId` 禁报 `session-ready`；支持 `closeSession` 时以 ≤1.5s 超时发送 `session/close` 清理空会话；默认叠加 `NO_BROWSER=true`（大小写不敏感去重，不覆盖用户显式配置）防止探测时弹出浏览器 OAuth 窗口。
- **退出码与 stderr 排空落盘**：`src/main/engine/acp/acpProcess.ts` 提供 `waitForExitAndDrain` 等待 `close`/`error` 完成 stderr 排空（可选 `destroyPipesAfterExitGraceMs` 防孙进程持有管道导致流不关闭，仅自定义 ACP 开启，Antigravity 默认关闭）。探针与适配器早退/EOF 时采集脱敏后的 `exitCode`、`exitSignal`、`stderrSummary`（含非 JSON stdout 报错尾）并持久化到 `lastProbe`，**重启后设置页仍完整显示**；只投影到 `AdminCustomAcpProfile`（`lastExitCode`/`lastExitSignal`/`lastStderrSummary`），严格不进 `PublicCustomAcpProfile`。
- **结构化日志**：`custom-acp:probe` IPC 绑定 `summarizeCustomAcpProbeArgs`（慢日志/错误日志记录 `{ profileId, mode }`），`engine.acp-custom` scope 记录带 `profileId`、`runtimeSource`、`pid`、退出码与耗时的 spawn/exit 日志（不落消息正文或密钥）。

## 5. 动态模型、思考深度、权限模式与 Plan 模式

实现位置：`src/main/engine/acp-custom/CustomAcpAdapter.ts`、`customAcpControls.ts`、`src/main/engine/acp-custom/dialect/jsonRpc.ts`、`acpWireDecoder.ts`。

### 5.1 运行时选项解析与回执驱动切换

- **配置源解析**：支持 `session/new`、`session/load`、`session/resume` 回执与运行期 `config_option_update` 通知中的 `configOptions`（兼容平铺 `{ id, options: [...] }`、分组 `{ options: [{ group, options: [...] }] }` 与 `values` 三种形状），以及 `models.availableModels` 和 `modes`。
- **模型与思考深度定位**：
  - 模型项在 `category === 'model'` 候选中优先 `id === 'model'` 避免 `fx` 等多模型类控件误选 `provider`；回退 `models.availableModels`。
  - 思考深度项识别 `category` 为 `thought_level` / `thinking` / `thinking_level` / `reasoning_effort` / `reasoning` 或已知 ID 的项，要求 `type` 为 `select`（或未声明 `type`）且非纯 `true`/`false` 布尔开关（避免误抓 Cursor 的 boolean thinking 开关）；不在 `configOptions` 中存在的 `_meta` 提示档位一律不暴露为可点档位（守契约 334）。
  - `availableModels[].name` / `options[].name` 透传为 `models.update.labels`，模型选择器优先展示友好名称。
- **切换通道与回执真实性**：
  - `setModel()` 优先 `session/set_config_option`，无对应配置项时回退 `session/set_model`；成功返回 `'hot'` 并回读响应/最新 `config_option_update` 派生真实当前值刷新 `models.update` 与联动刷新的 `thinking.update`；`-32601`（不支持该方法）时若下轮仍不能确认生效则明确抛错回滚或仅在确实安排了 prompt 前重试时返回 `next-turn`，绝不「只改 meta 假报成功」；`-32602` 等显式拒绝抛错由 `SessionManager` 回滚。控制 RPC 带有限超时（默认 30s 可注入）防止无限悬挂堵塞串行写链。
  - `setEffort()`（实现 `EffortSyncable`）下发 `session/set_config_option` 并回传 `{ effect: 'hot', effective }`；清空思考档在有默认档选项时真实下发复位，不支持复位时返回 `next-turn` 并在下轮 prompt 前重试，失败发 `session.meta` patch 回写真实档位。`thinkingTier` 能力面声明为 `native`（有锚点单测）。

### 5.2 Profile 自定义默认模型 / 思考深度（替代「新对话记忆上次模型」）

- **存放位置**：每个 Profile 独立持久化 `defaultModel` / `defaultEffort`（设置页手填 + 探针结果 `<datalist>` 联想，清空保存即恢复跟随 CLI 默认）。修改这两项**不失效** `trustedGrants`、**不递增** `configRevision`。
- **生效优先级**：本次显式传入 > Profile `defaultModel` / `defaultEffort` > 留空跟随 CLI 默认。**会话内临时切换只写当前会话 `meta.modelId` / `meta.effort`，绝不回写 Profile**；新建会话不记忆上次选择的模型；**恢复历史会话**仍恢复该会话自身上次使用的模型与思考档。
- **不可用回退**：自定义默认值（或恢复的历史值）不在 CLI 可用列表、无配置通道或被 CLI 拒绝时，不阻断会话启动，自动回退到 CLI 默认并发送 `system.notice` 轻提示，且**不修改** Profile 保存的默认值。

### 5.3 权限模式与动态 Plan 开关

- **权限模式**：宿主对外只承诺 `default` / `yolo` 两档（`permissionSwitchEffect: 'live-allow-once'`），`strictAllowOnceOnly: true`；`setMode` 仅在 Agent **精确同名**暴露 `default` / `yolo` 时同步 `session/set_config_option(mode)` 或 `session/set_mode`，RPC 成功后才提交本地态并广播，异名高权限模式绝不盲发；`readOnly` 锁死与宿主两档审批把关不变。
- **原生 Plan 动态显隐**：`ACP_MANIFEST.planModeSupport` 保持静态声明，但渲染层 Plan 按钮与 `Ctrl+Tab`/`Shift+Tab` 快捷键以会话运行时 `modes.update.planSupported` 为准——仅当 Agent 的 `modes` / `configOptions` 真正暴露 `plan`（含 URI 后缀 `#plan`）时显示并启用。Plan 期间切换权限档只更新宿主目标 `permissionMode` 与 `prePlanModeTarget`（不打断在途 Plan）；退出 Plan（用户主动或 Agent 经 `current_mode_update` 退出）时按命名空间精确恢复到最新 `permissionMode` 并回写 Agent。

## 6. 其他 Tier 1+2 通用 ACP 能力

- **实时用量与回合用量**：`usage_update` → `usage.update`（窗口占用与 USD 成本实时展示；仅 USD 记 `costUsd`）；`PromptResponse.usage` 入账 `turn.ended` 与统一用量台账。
- **计划流**：`plan` / `plan_update` / `plan_removed` → `plan.update` 渲染计划进度卡。
- **斜杠命令目录**：`available_commands_update` → `commands.update`（`commandCatalog` 标为 `emulated` 并带刷新负锚点）。
- **原生分叉与优雅关闭**：实现 `Forkable`（契约 763：广告 `sessionCapabilities.fork` 时在源进程内 `session/fork`，拿到新 `sessionId` 后超时 1s 主动 `session/close` 关闭父侧分支句柄，失败/不支持返回 `null` 回落历史种子）；`dispose()` 时在有界超时内发送 `session/close`。
- **结构化提问表单 `elicitation/create`**：新增纯解析模块 `dialect/elicitation.ts` 将表单逐字段转为 `permission.request(isQuestion: true)` 提问卡，支持单选、多选、布尔与自由文本（`askUserFreeText` 能力为 `native`），严格满足 4 条命名配对条件时折叠单选伴随的 `*_other`/`__other`/`q<N>_custom` 自由文本字段。非法数字/必填留空返回 `{ ok: false, error }` 保留卡片（用户点 ✕ 或取消始终可关闭并回 `decline`），回合取消/销毁回 `cancel` 并清理待答项。
- **非图片附件**：按 `promptCapabilities.audio`（≤10MB）与 `promptCapabilities.embeddedContext`（≤256KB UTF-8 文本）能力声明内联，其余仍退化为 `[Attached file: path]` 路径引用。

## 7. 用量统计口径与如实上报

- **计入「用量总计」**：`usageStats` 不排除 `acp` 引擎。`UsageRow` 携带可选 `customAcpEngineId`（不进 `usageRowKey`/去重指纹），活会话、回退台账、删除台账与检查点台账均按此归属与筛选；「用量统计」窗口顶栏为每个已启用 Profile 显示专属筛选按钮，停用/删除当前选中 Profile 时自动回落「全部」。
- **未上报回合不伪造**：正常完成（排除 `error`/`cancelled`/`interrupted`/`userStopped`）但 `input + output + cached <= 0` 的回合计入 `unreportedTurns` 并在汇总卡显示「另 N 回合未上报 token」，绝不拿上下文水位 `used` 伪造 token；标记跨 undo/delete/checkpoint 生命周期保留。
- **费用统一本地费率估算**：与全部内置引擎一致，只按 `pricingTable()`（官方名义价 + 用户在「设置 → 费率」配的自定义单价）估算，未命中标 `—`/`≥`；**不**单独混入 `usage_update.costUsd` 会话累计差值，避免跨引擎费用口径混算。冷读 `degraded` 时拒绝写入空结果缓存（缓存版本升至 v9），`UsageView` 请求带单调序号防快速切换 Profile 时旧响应覆盖新结果。
- **`PromptResponse.usage` 双口径与四态拆解**：
  - ACP 官方 SDK 对该字段存在「本回合用量」与「会话累计」两种描述，实网 CLI 也分两类：默认按 **`per-turn`**（本回合增量，直接 `add` 并清空旧基线）；已知累计型 CLI 在预设标记 **`cumulative`**（如 GitHub Copilot，兼容存量 `id === 'copilot'` Profile 与无 mode 历史基线），允许 Profile `promptUsageMode` 显式覆盖，走 `addCumulative` 按 `customAcpPromptUsageBaseline` 差分。
  - 空 `usage` 保留原基线不清零；已有基线后任一累计轴下降视为计数器复位，将当前帧作为新周期增量入账；仅原生 fork 且在 `cumulative` 口径时继承父基线；切 Profile 或切离自定义 ACP 时同步清理基线与模式字段。
  - `acpCumulativeBreakdown` 按 6 级优先级做含/不含缓存与 `thoughtTokens` 的四态匹配（`totalTokens` 缺省保持 `I+O+C` 旧口径），保证 Antigravity 内置录制帧零偏移。

## 8. 底座健壮性排雷（v2.3，经多轮 XAgent 对抗审核收敛）

- **Step 0 结构拆分**：拆出 `customAcpControls.ts` 与 `customAcpInteractions.ts`，主文件 `CustomAcpAdapter.ts` 降至 ~289 分支（硬顶 400），三文件均 ≤320 分支，零值循环导入（D7）与零裸事件/裸 wire 旁路（G6）。
- **取消与看门狗生命周期**：`CANCEL_GRACE_MS = 3_000`（早于宿主 `TurnOrdering` 4s 静默窗）。普通用户取消用独立 `cancelGraceTimer` 保活适配器；看门狗 `onFire` 用独立 `watchdogGraceTimer` 并在 3s 超时或 `onKill` 时调用幂等 `retireRuntime` 回收僵死进程（共享 `teardownPromise` 供 `dispose()` 重入复用）。专属错误码 `custom-acp-watchdog-timeout` / `custom-acp-watchdog-kill` 均为 `transient: false` 并登记进 `scripts/engine-retry-codes.json`。`startCompleted` 之前通道断开只交 `start()` catch 报错，不误发 `engine-exited` 触发 `adapterEpoch` 递增吞掉启动失败。非可恢复（`acpResumable: false`）会话退出后进入 `closed`（`engine-exited`）并提示只读。
- **配置合并与模式竞态**：独立 `configOptionUpdateSeq` / `modeUpdateSeq`；`openRaw` 响应缺省/空数组时保留开会话期间已推送的 `configOptions`/`modes`，响应非空但期间有新推送时按 `id` 合并而非整包覆盖；权限模式 RPC 失败上抛不写成功态。
- **权限 Chooser 防误自动放行**：`planAcpPermission` 在 `strictAllowOnceOnly` 下仅当 `allow_once` 选项**恰好 1 个**时自动放行；多个 `allow_once`（如多方案选择器）或 0 个时，交互式 `yolo` 转人工审批卡，`unattended` 一律 fail-closed 取消不挂起。Antigravity 不传 `strictAllowOnceOnly`/`unattended` 保持原行为。
- **传输层超限行隔离与背压**：`NdjsonAcpChannel` 对超 16 MiB 单行采集 `head(2048B) + rolling tail(1024B)` 交 `inspectOversizedRpcFrame` 做顶层词法扫描（同时反扫顶层 `"id"` 与 `"method"`，遇内层 `}`/`]` 停止）：仅对命中 `pending` 的响应合成 `-32603` FIFO 结算，对请求回 `-32603`，其余非 JSON/通知/未知响应只丢弃记 warn 不误杀健康通道。入站队列按条数（128/32）与字节（16 MiB/4 MiB）双高/低水位背压。`msg.error.data` 递归脱敏并做有界深度/宽度/节点预算提取展示详情，不硬编码私有错误码 `-32003`/`-31001`（守契约 496）。
- **稀疏审批与孤儿清理**：`parseCustomAcpPermissionParams` 拆出 `explicitTitle`，审批卡缺标题时从已跟踪工具卡（非占位名）与原始参数摘要回填并全量脱敏，删除两处 4000 字截断守契约 225；工具进入终态时按结构化 `toolCallId` 清理对应挂起审批，终态通知先到再收到审批时直接回 `cancelled` 拒开孤儿卡；非回合所属 `sessionId` 的权限请求直接回 `cancelled`。
- **未请求取消与迟到 RPC**：非主动取消收到 `stopReason: 'cancelled'` 时在进程存活且非看门狗触发下做短窗口崩溃赛跑，进程退出则走 `retireRuntime` 报错而非报普通取消；回合结算与用量严格绑定捕获的 `turnId`，旧回合迟到回包不得结算或串账到新回合。

## 9. 设置页错误态、存储只读保护与 Dev Harness 适配

- **加载/扫描错误可见**：`customAcpStore` 维护 `loadError` / `discoverError` 与请求序号守卫；加载或自动扫描失败时在对应区域渲染 `role="alert"` 错误卡片与「重试」按钮，**不再显示**「尚未配置 / 未在本机检测到」假空态；加载中显示 spinner 加载行。Profile 探针失败持久化与卸载/迟到回包保护已补齐。
- **存储损坏/版本过新只读保护**：`custom-acp-profiles.json` 解析失败、非对象或 `version !== STORE_VERSION` 时 `storeCorrupt = true`，快照投影 `storeCorrupt: true`，设置页顶部显示只读保护横幅、空态区显示只读说明，禁用添加、一键添加、分组锚点、启停、排序、编辑与删除按钮；写操作在存储层统一抛只读保护错误，原文件不被覆盖（损坏 JSON 另存保留副本）。
- **Dev Harness 隔离策略（`src/main/devHarness/isolationPolicy.ts`）**：
  - 放行 `customAcpList` / `customAcpUpsert` / `customAcpDelete` / `customAcpReorder` / `customAcpSetGroupAnchor` / `customAcpDiscover`（读写隔离 profile 的 `userdata`），`customAcpGetTrustSummary` 按非空 `profileId` 与沙盒路径（或 `<chat-only>`）受控放行。
  - `customAcpProbe`（外部子进程）与 `customAcpPickExecutable`（原生文件对话框）保持 `hardDenied` 硬拒；离线 Harness 的会话适配器仍统一走 `scriptedAdapter`。
  - 设置页识别 `CS_HARNESS_DENIED`：一键添加在配置写入成功而探针被禁用时弹 `info` 提示「已添加…（离线隔离测试模式不执行自动握手探测）」、禁用探针按钮并显示旁注，后续一键添加直接跳过探针；手动点握手测试被拒时弹 `info` 中文模式提示并禁用探针按钮，不弹原始英文堆栈错误。

## 10. 关键文件与测试

- **共享与清单**：`src/shared/customAcp.ts`、`src/shared/customAcpCatalog.ts`、`src/shared/engines/acp.manifest.ts`、`src/shared/engineCapabilities.ts`、`src/shared/domain/session.ts`。
- **主进程核心**：`src/main/config/customAcpProfileStore.ts`、`src/main/config/customAcpRuntime.ts`、`src/main/platform/cliExecutable.ts`、`src/main/engine/acp-custom/{CustomAcpAdapter,customAcpControls,customAcpInteractions,ndjsonAcpChannel,probeCustomAcp,discoverCustomAcp,acpWireDecoder}.ts`、`src/main/engine/acp-custom/dialect/{jsonRpc,elicitation}.ts`、`src/main/engine/acp/{acpWire,acpPermission,acpProcess}.ts`、`src/main/engine/plugins/acp.plugin.ts`、`src/main/engine/session/sessionCustomAcpGuards.ts`、`src/main/engine/session/sessionUsageLedgerCoordinator.ts`、`src/main/devHarness/isolationPolicy.ts`。
- **渲染层**：`src/renderer/src/components/SettingsCustomAcp.tsx`、`src/renderer/src/store/customAcpStore.ts`、`src/renderer/src/components/UsageView.tsx`、`src/renderer/src/components/Composer.tsx`、`src/renderer/src/components/composer/{useModelPicker,useComposerMenusAndHotkeys}.ts`。
- **测试锚点**：`customAcp.test.ts`、`acpCustomGates.test.ts`、`acpCustomReview.test.ts`、`customAcpDiscovery.test.ts`、`customAcpRuntime.test.ts`、`customAcpProfileStore.test.ts`、`customAcpProfileStoreTransaction.test.ts`、`cliExecutable.test.ts`、`acpPermission.test.ts`、`acpWire.test.ts`、`acpProcess.test.ts`、`isolationPolicy.test.ts`、`SettingsCustomAcp.test.tsx`、`UsageView.chart.test.tsx`、`SessionManager.usageGrouping.test.ts`、`test/conformance/capability.conformance.test.ts`、`test/engineCapabilityEmitParity.test.ts`、`src/main/engine/turnRetry.engineCodes.test.ts`。

## 11. 实测状态

- **已通过**：合并后隔离树 `tsc`（node/web/tests）零报错、自定义 ACP 定向 16 文件 211 用例全绿；Dev Harness 真实非 headless Electron 下设置页自动扫描、手动添加与重启持久化、用量页筛选与停用回落、损坏配置只读保护、Harness 探针禁用降级提示均实测通过，`layout` 0 违规、日志 ACK 无丢批；既有 E2E 场景（isolation/session/prompts/layout 等）与接缝回归通过。
- **待用户实测**：Windows 桌面真实外部 CLI（MiniMax Code 随附 Node 22 匹配与 `mcode --acp` 会话、官方 Grok Build `grok agent stdio` 或非官方包识别跳过、CodeBuddy/Qoder 等）的真实握手、多轮问答、模型/思考档/权限/Plan 切换、提问表单与分叉，以及非 Harness 模式下 `CustomAcpAdapter` 真进程会话与用量入账。

## 12. 共性研发规范沉淀（模块级约束，替代写入满额 `docs/agents/engine.md`）

> 因 `docs/agents/engine.md` 当前已顶在只减不增体积预算上限（169,888 B），且 `commit-then-doc` 禁止放宽基线，本对话的两条共性约束暂沉淀在本节；待后续契约文档治理精简腾出预算后，建议将其迁入 `docs/agents/engine.md` 并配 `scripts/contract-verify.json` 强绑定。

1. **自定义 ACP 控制面回执与 Profile 默认值真实生效约束**：模型与思考深度列表只来自运行期回执/通知（`configOptions` / `availableModels`，跳纯布尔开关），不暴露无写入通道的幽灵档位；`setModel`/`setEffort` 未确认生效不得假报热成功（`next-turn` 仅限已排定下轮 prompt 前重试并验证，显式拒绝须抛错回滚，清空有默认档时下发真实复位）。`defaultModel`/`defaultEffort` 存于 Profile 自身，新建会话仅取 Profile 默认、会话内切换不回写、历史恢复取原 `meta`，失败回退 CLI 默认并发提示且不覆写 Profile。Plan 按运行时真实 `plan`（含 `#plan`）显隐并在退出后同步最新权限档。
2. **自定义 ACP 取消/看门狗隔离与审批选择器防误放行约束**：普通取消与看门狗超时使用独立宽限定时器（普通取消保活，看门狗超时必须 `retireRuntime` 杀树并以 `closed` 收口，错误码 `transient: false`），启动完成前断连只走启动报错不发 `engine-exited`。`strictAllowOnceOnly` 下仅恰好 1 个 `allow_once` 才自动批准；多选一选择器在 `yolo` 转人工、在 `unattended` 下取消而不挂起。
