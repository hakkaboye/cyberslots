# 4.335 浅色暖黄主题全场景纯白消除与输入/终端阶梯色彩收口（契约 476）

## 背景与用户诉求

在桌面客户端浅色模式（默认米色/暖黄色阅读调）下，用户反馈多处核心交互界面的底色严重发白，与整体暖色调产生强烈割裂：
1. 「浅色模式的terminal，新建对话里的各个选择框，对话输入框感觉还是纯白色的呢，和整体暖黄色不符合」；
2. 「还有设置页里各个菜单，用量小窗。你需要全面排查」；
3. 「设置的搜索框还有问题」；
4. 用户附带内置网页调试抽屉（WebDebugDrawer）控制台级别下拉菜单（「全部 ∨」）的实拍图并追问「这个小下拉框也是白色？」；
5. 用户附带全屏实拍图（左侧为暖黄会话正文与输入框，右侧为全高内置终端 Terminal，底部为 PowerShell 命令行）明确指出：「浅色模式下，输入框和terminal应该改成匹配浅黄色吗，现在是白色」。

## 根因与色度学分析

属**功能设计遗漏与视觉交互收口**：
项目设计规范（`src/renderer/src/styles/index.css`）明文确立了色彩设计准则：
> *“浅色 = 与暗色对称的「暖色相单一明度阶梯」：全部锚定 `--bg` 奶油色的黄相（$\approx 48^\circ$），只用小步明度差分层。**禁止混入中性灰白/纯白 —— 色温打架会让卡片块状割裂**”*

然而在既有实现中，存在三处具体设计偏差：
1. **全局 `--bg-input` 变量数值严重过亮**：原代码在 `:root` 中将 `--bg-input` 定义为 `#fffef8`（明度高达 **$98.6\%$**，RGB 蓝光分量高达 $248$，相对亮度 $Y = 0.989$）。在人眼视觉感知中，该值与 `#ffffff` 冷纯白几乎完全一致，色相偏移到了 $51.4^\circ$。由于全应用 90% 以上的输入框、数字选择框、`<Select>` 下拉框及其展开的弹出菜单（`role="listbox"`）、会话用量小窗（`SessionUsageChip`）、上下文占用弹窗（`ContextRing`）等均统一消费 `bg-bg-input`，导致全应用所有输入与弹出菜单区域呈现出突兀刺眼的纯白孤岛；
2. **TerminalPanel 终端背景读取 `--bg-input`**：终端面板外层容器挂载 `bg-bg-input`，内部 xterm.js 实例在 `readTheme()` 中读取 `v('--bg-input')`。由于旧变量为 `#fffef8`，导致右侧整面占据半屏的终端区域变成大面积冷白强反光块，与左侧主会话的奶油色背景（`--bg: #fffcf0`）剧烈对立；
3. **设置页侧栏搜索框层级错配**：设置页左侧侧栏处于画布层（`--bg-canvas: #f0ecdf`，明度 $90.8\%$），此前搜索框直接挂载了 `bg-bg-input`，造成高达 $+7.8\%$ 的明度跳变，破坏了侧栏与主侧栏（`Sidebar.tsx`）的同级视觉平滑节奏。

### 阶梯色彩对账（修复前后对比）

| Token | Hex 色值 | RGB | 色相 $H$ | 明度 $L$ | 相对亮度 $Y$ | 与正文 `--ink` 对比度 | 视觉定位与修复说明 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`--bg-canvas`**（画布） | `#f0ecdf` | $(240, 236, 223)$ | $45.9^\circ$ | $90.8\%$ | $0.838$ | $10.37:1$ | 底层浅驼暖灰（标题条、侧栏） |
| **`--bg`**（内容主底） | `#fffcf0` | $(255, 252, 240)$ | $48.0^\circ$ | $97.1\%$ | $0.972$ | $11.93:1$ | 奶油浅暖底（会话列浮层、弹窗卡片） |
| **`--bg-panel`**（面板） | `#f9f6ea` | $(249, 246, 234)$ | $48.0^\circ$ | $94.7\%$ | $0.920$ | $11.33:1$ | 浅面板奶黄（设置搜索框、RightDock 侧栏） |
| **旧 `--bg-input`** 🔴 | `#fffef8` | $(255, 254, 248)$ | $51.4^\circ$ | **$98.6\%$** | **$0.989$** | $12.14:1$ | **旧值：刺眼冷纯白，造成全场景白块突兀** |
| **新 `--bg-input`** 🟢 | `#fcf8ec` | $(252, 248, 236)$ | $45.0^\circ$ | **$95.7\%$** | **$0.939$** | $11.55:1$ | **新值：居于主底与面板间的温润象牙暖纸阶梯** |
| **`--line`**（边框） | `#e9e4d3` | $(233, 228, 211)$ | $46.4^\circ$ | $87.1\%$ | $0.775$ | $9.64:1$ | 浅黄细线 |
| **`--ink`**（正文墨色）| `#37352f` | $(55, 53, 47)$ | $45.0^\circ$ | $20.0\%$ | $0.036$ | $1.00:1$ | 深褐墨 |

---

## 方案与实现

### 1. 全局 `--bg-input` 变量收敛至象牙暖纸阶梯（`src/renderer/src/styles/index.css`）
- 将 `:root` 浅色暖黄模式下的 `--bg-input` 由 `#fffef8` 替换为 `#fcf8ec`；
- **全场景自然受益**：
  - **对话输入框（`Composer.tsx`）**：主输入区与长文全屏放大输入框底色整体进入象牙暖纸色阶，文字输入体验柔和不刺眼；
  - **终端面板（`TerminalPanel.tsx`）**：外层容器与内部 xterm.js 自动重载为 `#fcf8ec`，大面积终端控制台输出转为护眼暖调纸张质感，彻底消除冷白反光；
  - **新建会话落地页（`NewSessionView.tsx`）**：Chat / Project / Workspace 三大引导卡、Projects 历史方块与 Workspaces 列表块全量收归暖色；
  - **通用主题化下拉组件（`Select.tsx`）**：所有下拉触发按钮与展开后的 `role="listbox"` 选项菜单浮层底色全部收归暖黄；
  - **用量与监控弹窗（`SessionUsageChip.tsx` / `UsageView.tsx`）**：顶栏 token 用量明细卡、日期范围选择浮层、数据点气泡等全部收归暖黄；
- **内置浏览器批注层跨进程对齐（`src/main/webbrowser/annotationLayer.ts`）**：同步将 `PALETTE.light.input` 更新为 `#fcf8ec`，保持注入页面的调色板与客户端主窗口像素级一致。

### 2. 设置页侧栏搜索框视觉层级矫正（`src/renderer/src/components/SettingsView.tsx`）
- 设置页左侧侧栏容器（`aside`）继承 `--bg-canvas: #f0ecdf`；
- 将搜索框的类名由 `bg-bg-input` 调整为 `bg-bg-panel`（`#f9f6ea`）；
- 将明度落差从 $+7.8\%$ 压缩至 $+3.9\%$，与左侧主导航栏（`Sidebar.tsx`）的 `+ 新会话` 按钮保持严格同级的微凸起节奏，消灭白斑断层；
- 严格保持 11 字节等长替换，通过 `arch-budget-guard` 架构棘轮门禁。

---

## 契约沉淀

在 `docs/agents/ui.md` 沉淀契约 476，并经 `scripts/agents-md.mjs sync` 同步至根目录 `AGENTS.md`：
> **476. 浅色暖黄主题单一明度阶梯与输入/终端全场景禁纯白契约（强制）**：桌面浅色模式遵循单一色相暖黄米调（$H \approx 45^\circ \sim 48^\circ$），严禁混入纯冷白（`#ffffff` / `#fffef8`）破坏色温统一；`--bg-input` 必须严格收敛在温润象牙暖纸阶梯（`#fcf8ec`，明度 $L \approx 95.7\%$，居于主底 `--bg: #fffcf0` 与面板 `--bg-panel: #f9f6ea` 之间），全应用对话输入框（`Composer`）、全屏长文放大框、终端（`TerminalPanel` xterm 引擎与容器）、新建会话选择框（`NewSessionView`）、所有 `<Select>` 组件触发框与其弹出选项菜单（`role="listbox"`）、用量与上下文小窗等一律统一消费 `--bg-input`；处于画布层（`--bg-canvas: #f0ecdf`）的设置页侧栏搜索框等控件禁止使用 `--bg-input` 制造突兀白块，必须使用 `--bg-panel`（`#f9f6ea`）平滑融入侧栏底色。

---

## 关键文件与改动面

- `src/renderer/src/styles/index.css`（全局 `--bg-input` 调整为 `#fcf8ec`）
- `src/main/webbrowser/annotationLayer.ts`（内置浏览器批注层调色板同步）
- `src/renderer/src/components/SettingsView.tsx`（设置页搜索框调整为 `bg-bg-panel`）
- `docs/agents/ui.md`（契约 476 沉淀）
- `AGENTS.md`（契约 476 索引同步）

---

## 验证与测试记录

1. **色度学与对比度验证**：
   - 新 `--bg-input`（`#fcf8ec`）对正文墨色 `--ink`（`#37352f`）对比度为 **$11.55:1$**，远高于 WCAG AAA 级（$7.0:1$）标准，兼具极佳的可读性与温润护眼度。
2. **自动化测试与静态门禁**：
   - 运行定向单测套件：`Select.test.tsx`、`NewSessionView.test.tsx`、`Composer.modelPicker.test.tsx`、`SettingsView.modelVisibility.test.tsx`、`SessionUsageChip.disclosure.test.tsx`、`packGate.smoke.test.ts`，**全部通过**；
   - 运行架构门禁：`node scripts/agents-md.mjs check` 校验通过（459 条契约 / 9 大领域无漂移）；
   - 运行范围门禁：`scope:check` 验证通过，改动面 0 越界；
   - 运行构建与打包检查：`npm run build` 全量打包成功，CSS 产物确认生成 `--bg-input: #fcf8ec;`。
3. **实测说明**：
   - 用户当前屏幕上呈现的纯白色由于客户端为此前启动的旧实例，重新打包或重启后，输入框、终端、小下拉框与设置页将全部一致转为浅暖黄色。

---

## 终端内 CLI TUI 浅色可读性治理（Issue #53，2026-12-25）

> 属**功能设计遗漏补齐**：浅色主题只治理了终端容器与 ANSI 16 色，未覆盖 CLI TUI 的 24-bit TrueColor（`38;2;r;g;b`）与 256 色（`38;5;n`）输出，也未在 PTY 启动期传递浅色语义。

### 根因与借鉴

- GitHub issue #53 实测：浅底 `#fefdfc` 上 Claude Code 输出 `#a8a8a8`（2.34:1）/ `#888888`（3.49:1）、agy 输出 256 色 `#87afaf`（2.35:1）/ `#87afff`（2.15:1）；用户 Windows 浅色 `omp v19.8.14` 截图出现 `#121212` 深色状态栏与输入行 `#e5e5e7`（1.24:1）。
- 同级 VS Code（`src/vs/workbench/contrib/terminal/common/terminalConfiguration.ts:239-244`、`browser/xterm/xtermTerminal.ts:263,607,908-976`）采用 `terminal.integrated.minimumContrastRatio = 4.5`（WCAG AA）+ `@xterm/addon-webgl` 默认渲染 + `terminalEnvironment.ts` 注入 `COLORTERM=truecolor`/`TERM_PROGRAM` 并做 Windows 大小写无关 env 合并；VS Code 自身不设 `COLORFGBG`。
- `@lydell/node-pty@1.1.0` 在 `opt.env !== process.env` 时跳过 Unix `_sanitizeEnv`（`unixTerminal.js:48-50,249-262`），且 `terminal.js:178-185` 的 `_parseEnv` 会把 `undefined` 拼成字符串 `"KEY=undefined"`；克隆 env 必须自行补回清洗并过滤 `undefined`。
- `@xterm/xterm@5.5.0` DOM 渲染器存在框线符 Span 合并漏检 `treatGlyphAsBackgroundColor`（`DomRendererRowFactory.ts:167-196,450`），且对 `SGR 7` 反显格 `bgOverride` 覆盖导致 `ensureContrastRatio` 以自身为底恒 `undefined`（`DomRendererRowFactory.ts:350-362,456`）；WebGL 渲染器按单字形独立求色，规避该缺陷。

### 关键落地（设计层面）

- **双端共享纯函数** `src/shared/terminalTheme.ts`（严格守 `check-reuse.mjs` R2 零外部依赖 / 零 DOM 全局）：`TERMINAL_MINIMUM_CONTRAST_RATIO = 4.5`、`TerminalColorScheme`、`colorSchemeFromMode`（`dark` → `dark`，`light`/`white`/未解析 → `light`）、`colorFgBgForScheme`（`0;15` / `15;0`）、明暗 ANSI 16 色与配套兜底色；浅色 `brightWhite` 调为 `#a5a198`（与 `black #37352f` 达 4.76:1，消除原 1.00:1 撞色）。
- **桌面 `TerminalPanel.tsx` + `terminalWebgl.ts`**：开启 `minimumContrastRatio: 4.5`；`@xterm/addon-webgl: "0.18.0"` 入 `devDependencies`；离屏 WebGL2 预探测、首次可见懒加载保活、`useLayoutEffect` 提前同步挂载、6 槽 LRU + `IntersectionObserver` 停帧、3 步安全销毁（先 `addon._renderer?.handleBlur?.()` 清 `0.18.0` 漏注册的 600ms 闪烁定时器，再解绑 `webglcontextlost` 监听后 `addon.dispose()`，最后 `WEBGL_lose_context.loseContext()` 并归零画布）、`document.fonts.ready` 清图集、`onContextLoss` 有界 2 次重试、失败自动回落 DOM。
- **手机 `TerminalOverlay.tsx`**：保持 DOM 渲染器与契约 130 触控滚动；开启 `minimumContrastRatio: 4.5`；补齐带 `disposed` 守卫的 `data-mode` `MutationObserver` 与 `terminal.open` `colorScheme` 透传。
- **主进程 PTY 语义** `src/main/terminal/terminalEnv.ts` + `TerminalService.ts` + `src/main/index.ts` + `rpcDeviceHandlers.ts`：浅拷贝不改 `process.env`、过滤 `undefined`、补回 Unix 8 键 `_sanitizeEnv`、清洗 Electron/Snap/GDK/VSCode 与外层终端身份标识（含 `WT_SESSION`、`VTE_VERSION`、`ZELLIJ*`、`CONEMU*`、`ANSICON` 等）；Windows 大小写无关覆写 `COLORTERM=truecolor`、`COLORFGBG=0;15|15;0`、`TERM_PROGRAM=CyberSlots` 与 `TERM_PROGRAM_VERSION`，保留 `NO_COLOR`/`FORCE_COLOR`；桌面 `IPC.terminalCreate` 签名零变动。

### 对比度实算（`@xterm/xterm@5.5.0` `Color.ts` 算法，`minimumContrastRatio = 4.5`）

| 场景 | 原始前景 | 背景 | 原对比度 | 修正后前景 | 修正后对比度 |
|---|---|---|---|---|---|
| Claude Code 深灰 1 | `#a8a8a8` | `#fefdfc` | 2.34:1 | `#6c6c6c` | 5.17:1 |
| Claude Code 深灰 2 | `#888888` | `#fefdfc` | 3.49:1 | `#6d6d6d` | 5.09:1 |
| agy 256 色 `109` | `#87afaf` | `#fefdfc` | 2.35:1 | `#577171` | 5.16:1 |
| `omp` 暗色输入正文 | `#e5e5e7` | `#fefdfc` | 1.24:1 | `#6c6c6c` | 5.17:1 |
| 纯白字压纯白底 | `#ffffff` | `#ffffff` | 1.00:1 | `#6c6c6c` | 5.25:1 |
| 浅色 `brightWhite` 前景 | `#a5a198` | `#fefdfc` | 2.54:1 | `#77746d` | 4.59:1 |
| 深色 ANSI `black` / `red` | `#3a3733` / `#d14d41` | `#211f1e` | 1.39 / 3.79:1 | `#8c8a89` / `#db6f66` | 4.78 / 5.06:1 |

### 验证与待用户实测（按契约 417 未跑全量）

三轮双路独立只读对抗审核（代码库/契约/门禁 + VS Code/xterm WebGL/PTY 协议）均收敛至 0 P0/P1 签字放行；落地实现经多轮只读代码复审闭环（代码提交 `ba3f386e0`）。仍需用户实测：Windows 浅色/纯白模式新开终端运行 `omp` / `claude` / `agy` 输入与状态行清晰可读；多个终端 tab 反复切换无黑屏/闪烁/WebGL 上下文告警；手机端浅色查看桌面深色终端文字可读且随主题实时刷新。

---

## 终端运行时主题热切与销毁/回放安全收口（Issue #53 二阶段，2026-12-26）

> 属**功能设计遗漏补齐与收口**（代码提交 `ba3f386e0`）：一阶段解决了「启动期浅色 CLI 配色」与「xterm 前景对比度」，但漏了「运行中切换桌面深/浅/纯白主题时，终端内 CLI TUI 必须同步换肤」这一协议通道；同时实测暴露出终端 IPC 被拒未捕获、xterm 5.5.0 延迟回调在卸载后读取已销毁 renderer 崩溃两类稳定性缺口。

### 1. 现象与根因（深色一块白 / 浅色一块黑，切对话再切回来才正常）

- `omp`（`pi-tui`）按终端报告的明暗选择主题：深色模式里 `hi` 用户消息气泡出现浅色 `#f1f1f1` 白块（`userMessageBg`），或切到浅色后气泡仍是 `titanium` 深色的 `#0f1216` 黑块，直到切换会话再切回来才恢复。
- 根因：桌面主题切换只改了 `term.options.theme`（xterm 底色与 ANSI 调色板），未把配色变化通知给 PTY 内的 TUI。`@xterm/xterm@5.5.0` **原生未实现 DEC Mode 2031（颜色方案通知）**（`CSI ?2031$p` 被当作未识别模式回报 `0$y`，或完全不回）；而切会话重挂载时旧回放缓存里的 `OSC 11;?` 被新 xterm 用新背景色重新应答，才“碰巧”触发 TUI 重绘换肤。
- 若简单在回放时直接回放 `OSC 11;?`，又会让历史查询向已回到 shell 的存活 PTY 注入脏应答（终端打印 `]11;rgb:...`）；若只存组件闭包，切会话期间改主题或超 4 MB `REPLAY_CAP` 截尾后重挂载就会丢失同步。

### 2. DEC Mode 2031 / DSR 996 协议补齐与回放安全（桌面 `TerminalPanel.tsx`）

- **共享纯函数序列（`src/shared/terminalTheme.ts`）**：新增 `colorSchemeReportSeq(scheme)`（`dark` → `\x1b[?997;1n`，`light` → `\x1b[?997;2n`）与 `decrpm2031ReplySeq(enabled)`（`\x1b[?2031;1$y` / `\x1b[?2031;2$y`），零外部依赖（R2）。
- **公开 `term.parser` 扩展（不 monkey-patch 私有解析器，卸载统一 `dispose`）**：
  - `DECRQM`（`CSI ? 2031 $ p`）：回报 `mode2031` 开关状态（1 已开 / 2 可设置）；
  - `DECSET` / `DECRST`（`CSI ? ... h/l`）：跟踪 `mode2031` 开关（`mode2031` 刚开启时若 OSC 11 探测后已切主题则立即补发 `997`）；
  - `DSR 996`（`CSI ? 996 n`）：立即回 `colorSchemeReportSeq`；
  - `RIS`（`ESC c`）/ `DECSTR`（`CSI ! p`）：复位 `mode2031` 与 `lastReportedScheme`；
  - **多参数与子参数精确识别**：`hasStandaloneParam` 排除子参数数组（`CSI ? 2031:0 h` 不视为开启 2031）；多参数序列（如 `CSI ? 1004;2031 h`）在自身 handler 处理 2031 后返回 `false` 交还 xterm 处理其余模式；DECRQM 仅单参数且等于 2031 才消费；
  - **`OSC 11` / `OSC 10` 精确槽位判定与回放静默**：仅当 `OSC 11` 首槽 `slots[0] === '?'` 时视为背景查询（`OSC 11;rgb:...;?` 不误判）；**纯查询 `OSC 11;?`（`slots.length === 1`）在 `replaying` 期返回 `true` 抑制回复**，链式 `OSC 11;?;rgb:...` 返回 `false` 保留设置语义但不覆写 `lastReportedScheme`；`OSC 10` 检查 `slots[1] === '?'`（支持堆叠背景查询 `OSC 10;fg;?`）。
- **跨重挂载状态记忆与回放后补发**：
  - 在 `rightPanelMemoryStore.ts` 的 Tier A `SessionRightPanelMemory` 下新增 `terminalColorSchemeById`（存 `{ cwd, mode2031, lastReportedScheme }` 纯结构化数据，零落盘，符合契约 812），随 `deleteTerminalMemory` 与会话销毁同步回收；挂载时按 `savedSchemeMem.cwd === cwd` 恢复。
  - 回放前锚定 `replayStartScheme = currentScheme()`；回放期间不提前写记忆库、不提前发 `997`（`CSI ?2031h` 优先保留已记忆 `lastReportedScheme`，无记忆才锚定 `replayStartScheme`）。
  - `flushAfterReplay` 先将 `replaying = false`，在冲刷 `pending` 实时输出**之前**比对 `currentScheme() !== lastReportedScheme`：有差异立即补发一次 `997` 并持久化；随后按序合入 `pending` 与滚动位置恢复。这样卸载期改主题、切会话后改主题、4 MB 截尾甚至空 `replay` 重挂载都能自动追平。
- **桌面 `data-mode` `MutationObserver`**：更新 `term.options.theme` 后，若 `mode2031` 开启、非回放态且明暗语义变化（`light → white` 同属 `light` 不重复发），立即向 PTY 发送 `colorSchemeReportSeq(nextScheme)`；`omp` 收到 `CSI ?997;1|2n` 后即时切主题并在 100ms 防抖后重查 `OSC 11;?`。
- **移动端边界**：`TerminalOverlay` 不主动向共享桌面 PTY 推 `997`（避免手机浅色与桌面深色不同主题并发抢写同一 PTY），保持契约 130 DOM 渲染器与触控穿透，继续享受 `minimumContrastRatio: 4.5` + `MutationObserver` 本地 xterm 配色刷新与 `terminal.open` `colorScheme` 上报。

### 3. xterm 5.5.0 延迟回调销毁安全与 IPC 异常治理（纯实现收口）

- **`disposeXtermSafely(term)`（`src/shared/terminalTheme.ts`，桌面与移动双端共用）**：上游 `@xterm/xterm@5.5.0` 在 `Viewport` 构造（`setTimeout`）、`reset()`（`rAF`）、`Viewport._refreshAnimationFrame` 与 `CompositionHelper`（`setTimeout` 组字延迟提交/更新光标）中调度了未登记到 `Disposable` 的回调；在 React StrictMode 双挂载、打开即关 tab 或中文输入法组字中关 tab 时，回调会读已置空的 `_renderService._renderer.value` 抛 `TypeError: Cannot read properties of undefined (reading 'dimensions')`。销毁前统一：① 将 `core.viewport.syncScrollArea` 置为 no-op；② 以 `_coreBrowserService.window` 为 receiver 调 `cancelAnimationFrame` 取消 `viewport._refreshAnimationFrame` 并置 `null`；③ 复位 `core._compositionHelper` 的 `_isComposing = false` 与 `_isSendingComposition = false`；最后 `term.dispose()`。不改全局定时器、不 patch `node_modules`，且通过 `check-reuse.mjs` R2 零裸全局检查。
- **`formatTerminalErrorLine(message)`**：终端错误提示统一经共享纯函数剥离 OSC（7/8-bit）、DCS/SOS/PM/APC、CSI（7/8-bit）、ESC 序列（含 `\x1bc` RIS、`\x1b(B`）及剩余 C0/DEL/C1 控制字符，换行归一化为 `\r\n`，再由红色 SGR 包裹输出，防止后端异常文本里的转义序列污染终端状态。桌面 `TerminalPanel` 与移动 `TerminalOverlay` 均已接入。
- **PTY / 主题 IPC 拒绝全部兜底**：`TerminalPanel` 的 `terminalCreate` / `terminalInput` / `terminalResize`、`chatStore.removeTerminal` 与 `sessionMemoryLifecycle` 的 `terminalDispose`（兼容测试桩返回 `undefined` 的 `Promise.resolve(...).catch`）、`App.tsx` 的 `themeSync` 均补 `.catch` + `rlog.warn`（3 参合规），不再产生 `unhandledrejection`（`pageerror`）。`TerminalPanel` 内用 `alive` / `createFailed` 守卫阻断卸载后日志与失败后的二次写入；`terminalResize` 去重缓存仅在非 `createFailed`、非 `[CS_HARNESS_DENIED]` 且发送尺寸仍为最新时回滚以支持瞬态重试，且 `terminalCreate` resolve 后清零缓存补同步一次，修复 macOS 冷启动 `waitForDarwinLoginShellEnv` 期间先发 resize 被丢弃导致 PTY 卡在 80×24 的竞态。

### 4. 关键文件与测试锚点

- **源码**：`src/shared/terminalTheme.ts`、`src/renderer/src/components/terminalWebgl.ts`、`src/renderer/src/components/TerminalPanel.tsx`、`mobile/src/components/TerminalOverlay.tsx`、`src/main/terminal/terminalEnv.ts`、`src/main/terminal/TerminalService.ts`、`src/main/index.ts`、`src/main/remote/rpcDeviceHandlers.ts`、`src/renderer/src/store/rightPanelMemoryStore.ts`、`src/renderer/src/store/chatStore.ts`、`src/renderer/src/store/sessionMemoryLifecycle.ts`、`src/renderer/src/App.tsx`。
- **测试**：`src/shared/terminalTheme.test.ts`、`src/renderer/src/components/terminalWebgl.test.ts`、`src/renderer/src/components/TerminalPanel.keepAlive.test.tsx`、`src/renderer/src/components/TerminalPanel.test.ts`、`src/main/terminal/terminalEnv.test.ts`、`src/main/terminal/TerminalService.test.ts`、`src/main/remote/remoteService.terminal.test.ts`、`mobile/src/components/TerminalOverlay.reconnect.test.tsx`、`src/renderer/src/store/sessionMemoryLifecycle.test.ts`。
- **已知上游边界**：`@xterm/xterm@5.5.0` 对 `SGR 2`（faint/dim）按 `minimumContrastRatio / 2 = 2.25` 判定，原对比度 ≥ 2.25:1 时仍叠加 `0.5` alpha（与 VS Code 原版行为一致）；`omp` 等 TUI 的输入正文与状态行均为普通 SGR 不走 `dim`，可正常拉深至 ≥4.5:1。
