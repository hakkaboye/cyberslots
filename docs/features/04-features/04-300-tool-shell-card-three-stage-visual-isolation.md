# 04-300 工具调用命令卡三段式视觉隔离与独立标头及复制收口

## 1. 概述与用户诉求

在查看工具调用执行结果（特别是 `execute` shell 脚本或命令行调用）时，用户附实拍截图提问：
> 「工具调用执行结果的查看卡。工具名字和结果中间也没有个样式的分隔。现在浑然一体。怎么设计呢？」

展开卡片后，由于缺乏结构分割与标头定义，长脚本输入代码直接与标准输出日志流堆叠在一起，导致以下痛点：
1. **输入与输出黏连无界**：用户无法直观分辨哪一部分是 AI 发起的调用指令/脚本源码，哪一部分是真实操作系统或进程打印的执行回执与结果。
2. **缺乏状态警示与信息标头**：命令有 `COMMAND` 标签，但结果输出没有任何标识，且执行失败或非零退出码（如 Exit 1）时，错误信息完全淹没在普通文本流中。
3. **缺乏独立提取手段**：排查问题时，用户常需单独复制输入脚本以在本地终端复现，或单独提取错误日志以进行搜索，此前必须手动全选拖拽滑动，极易发生误选。

本功能点对桌面端与移动端双端工具命令卡（`ShellCard`）展开区的信息架构与视觉层次进行系统级三段式重构与体验收口。

---

## 2. 根因分析（功能设计遗漏）

1. **分割线反向抹除逻辑**：
   - 展开区渲染结果时原代码写为：
     ```tsx
     className={`... ${cmd ? '' : 'border-t'} border-line bg-bg-panel px-3 py-2 ...`}
     ```
   - 当同时存在输入命令（`cmd`）与输出结果（`out`）这一最常见的场景时，两者之间的上分割线（`border-t`）被反向显式清空，导致两个 `<pre>` 文本块在同一个 `bg-bg-panel` 背景下无缝贴合。
2. **输出标头完全缺席**：
   - 顶部虽然渲染了 `Command` 微标头，但紧随其后的输出区没有任何对应的 `Output` 标头，视线从代码行尾直接坠入首行输出结果，输入因与输出果浑然一体。
3. **材质缺乏视觉对比度**：
   - 输入命令与输出日志散落在完全相同的单调底色上，字体颜色均为次墨色 `text-ink-soft`，缺乏“输入源码”与“控制台日志流”的材质区分。

---

## 3. 设计方案与落地实现

### ① 三段式终端架构（Header / Command / Output）

将命令卡展开区解耦为清晰的三段式结构：

```
┌────────────────────────────────────────────────────────────────────────┐
│  >_  [js] full app repro with mocks...          Ran · 0.4s   v         │ ← 1. 卡头 (Tool Header)
├────────────────────────────────────────────────────────────────────────┤
│  COMMAND                                                      [复制]   │ ← 2. 输入区 (Input/Command)
│  ┌──────────────────────────────────────────────────────────────────┐  │
│  │ const u = String(this.__u || ''); const m = this.__m;            │  │   独立内嵌底衬代码框
│  │ const isApi = u.includes('/aiApiPrefix')...                      │  │   (bg-bg + border-line/50)
│  └──────────────────────────────────────────────────────────────────┘  │
├────────────────────────────────────────────────────────────────────────┤
│  OUTPUT                                                       [复制]   │ ← 3. 结果区 (Output/Result)
│  Opened tab "app-repro" on spawned chrome.exe (pid 1100)               │   控制台日志流文本
│  URL: https://example.local/auth/realms/sample-realm-1                 │   非零退出码展示 [Exit 1]
│  Title: Sign in to sample-realm-1                                      │
└────────────────────────────────────────────────────────────────────────┘
```

### ② 物理分割线与双标头体系（`MessageItem.tsx`、`TurnParts.tsx`）
- **物理分割线贯穿**：彻底移除 `${cmd ? '' : 'border-t'}`，命令输入区与输出日志区各自以顶层容器 `border-t border-line` 严格分割。
- **对称式大写微标头**：
  - 左侧统一采用风格化大写微标头：`text-[10px] font-semibold uppercase tracking-wider text-ink-faint`（`COMMAND` 与 `OUTPUT`）。
- **状态点睛（Exit code）**：
  - 当执行返回非零退出码时，在 `OUTPUT` 标头右侧紧跟醒目的红底红字状态药丸：
    `<span className="rounded bg-err/10 px-1 py-0.5 font-mono text-[9.5px] font-medium leading-none text-err">Exit {exit}</span>`
  - 若状态标记为 `failed` 且无具体退出码，标头跟注 `Failed`，排查一目了然。

### ③ 代码 vs 日志流材质对比
- **Command 区**：命令代码外层包裹独立内嵌代码框（`rounded border border-line/50 bg-bg px-2.5 py-2`），代码文本采用主墨色 `text-ink`，呈现严谨、有边界的“输入源码”质感。
- **Output 区**：保留控制台原生的开放式单色文本流（`text-ink-soft`），保留 `outRef` 滚动同步机制，执行中动态流式输出继续享受自动贴底（`scrollTop = scrollHeight`）。

### ④ 双端快捷复制闭环（接入 `useCopyFeedback`）
- 在 Command 与 Output 标头行右侧分别增设快捷微型复制按钮：
  - 桌面端：`<button onClick={() => copy(..., key)}>`，悬停微高亮，点击后文字与图标即时变为绿色对勾 `<Check size={11} className="text-ok" />` + `已复制` / `Copied`，1.5 秒后平滑复位。
  - 移动端：同构接入触觉反馈 `haptics.notification('success')` 与短文案 `copiedShort`。
  - 单槽状态机保障：多 key（`cmd` / `out`）接棒互斥，组件卸载自动清理定时器，杜绝内存泄漏。

---

## 4. 关键改动文件

- `src/renderer/src/components/MessageItem.tsx`（桌面端 `ShellCard` 展开区重构）
- `mobile/src/components/TurnParts.tsx`（移动端 `ShellCard` 展开区同构移植与触觉/复制对齐）
- `src/renderer/src/components/MessageItem.shellCard.test.tsx`（桌面端单测与契约 203 断言覆盖）
- `mobile/src/components/TurnParts.shellCard.test.tsx`（移动端单测与契约 203 断言覆盖）
- `AGENTS.md`（沉淀第 290 条契约）

---

## 5. 验证结果

1. **单元测试**：
   - 桌面端 `MessageItem.shellCard.test.tsx`：4/4 测试全绿（覆盖 Command/Output 分立、独立标头与复制按钮、纯命令、纯输出、非零退出码状态及契约 203 可失败性自检：临时移除 Output 标头后断言精准变红，恢复后复绿）。
   - 移动端 `TurnParts.shellCard.test.tsx`：4/4 测试全绿。
2. **全量工程门禁**：
   - `npm run typecheck`（Node + Web + Mobile + 4 道 AST 守卫）：100% 零错误通过。
   - `npm run scope:check`：改动严格收敛在声明的允许面内。

---

## 6. 2026-11-05 追加：卡头进行态收口（去同位叠线 · 轻背景微标签 · 星芒代文字）

### 6.1 用户诉求与判据

用户附 `npm run typecheck` 执行中截图：「底下那条线本来就有边框，有叠加一层流光线条，就变得很粗，不好看」；随后追问「里面 in background、dispatched 也有边框，大边框套小边框不好看，改成轻背景的 tag？running 有必要加文字吗？」

判据：**交互设计收口**（三条既有规范早已定规，命令卡漏网，非新功能）：

| 现象 | 既有规范 | 命令卡的实际实现 |
| --- | --- | --- |
| 卡底缘「边框 + 流光」叠成粗线 | 契约 51：小卡片外层已具边框时严禁内层再叠同色系 1px 扫描线（`EditCard` 已遵守） | 卡头 `button` 仍挂 `card-sweep`，`::after` 恰好落在 `bottom: 0`，与外框 1px 底边框**同位重叠** |
| `in background` / `dispatched` 大框套小框 | 契约 2：去嵌套框，次级容器只用轻柔无边框底衬 | 微标签用 `border border-line` 实线框 |
| 进行态只有 `Running…` 文字 | 契约 356：图形信号充足即去同义文字，文字只在无动画的终态作唯一出口 | 无任何图形动效，只能靠文字表达在途 |

### 6.2 落地

1. **去同位流光叠线（`src/renderer/src/components/stream/leaves/ShellCard.tsx` / `mobile/src/components/activityLeaves.tsx`）**
   - 删除卡头 `card-sweep`；进行态由外框微金描边 `border-accent/35` + 柔焦底衬光晕 `shadow-[0_2px_12px_rgba(212,168,83,0.06)]` 承载（移动端外框改用同名 shadow，描边仍走 `color-mix(in srgb, var(--accent) 35%, transparent)`）。
   - 底缘恢复单层纤细边框，圆角不再被平直流光切出生硬直边。

2. **微标签改轻背景 tag**
   - 桌面 `ShellChip`：`border border-line px-1 py-px` → `bg-bg-hover px-1.5 py-0.5`；移动端两处内联 chip 同步去掉 `style.border`，改为同款 `rounded bg-bg-hover`。
   - 文字仍为 `text-[10px] leading-none text-ink-faint`，文案 `in background` / `dispatched` 与内联英文口径不变（不随界面语言）。

3. **`Running…` 让位品牌星芒**
   - 进行态右侧改 12px `BrandSpinner`（金色三星芒错峰脉冲）+ 耗时数字（仍保持「≥2s 才出」，避免 1s 内的数字闪烁）；容器从 `items-baseline` 改 `items-center self-center`，星芒与文字基线对齐。
   - 终态四态文字 `Ran` / `Exit N` / `Failed` / `Canceled` 一字未改 —— 终态无动画信号，文字就是唯一出口。
   - 副作用（正向）：单行命令卡省下约 55px，长命令如 `npm run typecheck` 不再被 `Running…` 挤到截断。

### 6.3 关键文件

- `src/renderer/src/components/stream/leaves/ShellCard.tsx`（桌面命令卡叶子）
- `mobile/src/components/activityLeaves.tsx`（移动端命令卡叶子）
- `src/renderer/src/components/MessageItem.shellCard.test.tsx`（桌面端三条守卫用例）
- `mobile/src/components/TurnParts.shellBg.test.tsx`（移动端三条守卫用例）

### 6.4 验证

- 定向 `npx vitest run mobile/src/components/TurnParts.shellBg.test.tsx src/renderer/src/components/MessageItem.shellCard.test.tsx test/streamKernel.imports.test.ts` → **3 文件 / 19 例全绿**。
- 可失败性（契约 203）：新增的「进行态严禁挂 `card-sweep`」「微标签必须 `bg-bg-hover` 且不含 `border`」「进行态不得出现 `Running…` 且星芒在位」三类断言，在改动前逐条精准转红（`card-sweep` / `1px solid var(--line)` / `Running…`），改动后复绿。
- `npm run typecheck`（node / web / mobile / tests 四配置 + 静态门禁链）通过；`oxlint` 本任务 4 个文件 0 告警；`scope:check` 通过。按契约 417 **未跑全量**。
- **待用户实测**：桌面与手机各触发一次 shell 命令，执行中底缘单线、右侧金色星芒 + 跳秒；带后台/派发标记的卡两个 tag 无实线框；结束后星芒消失、文字结局照旧。

### 6.5 行为口诀

**「边框只留外层一道，标签铺轻底；在途给星芒，终态才用字」**。

---

## 7. 2026-12-28 追加：等价 `cd <会话 cwd>` 前缀隐藏与「查看原文」切换

### 7.1 用户诉求与判据

用户附桌面命令卡截图反馈：「工具调用里，cd 本项目 cwd 的是否可以隐藏掉，没用而且把后面内容都挡住了」——引擎包装的 `cd <会话 cwd>;` 前缀占满展开区 Command 首行，真正的命令被挤到下一行并截断。

判据：**命令展示口径的功能设计遗漏补齐**。2026-09-18 的「命令卡标题展示标签清洗」只治理了卡面标题（`tool.upsert.title`），展开区 `Command` 段与工具行仍按原文整行渲染；而 `cd <会话 cwd>` 恰好是最长、最无信息量的前缀。更深一层是三处展示位（卡面标题 / 工具行摘要 / 展开区命令）必须给出同一个判定，否则会出现「标题已隐藏、展开区仍显示 `cd`」的分裂。

### 7.2 两套路径口径（`label` / `strict`）

| 口径 | 出口 | 用途 | 关键差异 |
| --- | --- | --- | --- |
| `label` | `shellCommandTitle`（历史行为，保持不变） | 卡面标签宽松清洗 / 公告标题回退 | 剥 `$ ` 提示符与 `pwsh -Command` / `bash -c` 包装、容忍残缺单边引号、`/d/foo` ≡ `D:\foo` |
| `strict` | `stripExactLeadingCd`（新增） | 展开区 Command、卡面标题、工具行 | 不剥解释器包装与提示符、引号必须成对、cwd 必须绝对且不静默 trim、引号内不 trim、未加引号目标含 `\` 一律不剥 |

两套口径的共同底线：目标路径必须与会话 cwd 等价才剥，最多连剥 3 段，剥完为空则不剥；**不相等就是模型自己的换目录，属命令语义，原样保留**。`strict` 下 POSIX 路径大小写敏感、不做反斜杠归一与 MSYS 盘符折叠。

### 7.3 落地

1. **判据层（`src/shared/shellCommand.ts`）**：新增 `ShellPathMode = 'label' | 'strict'` 与 `stripExactLeadingCd`，并在同批修掉裸盘符 `D:`、引号内空白误 trim、`///` 误折、相对 cwd、复合分隔符（`;;` / `;&` / `&&&`）与「`cd` 后接换行」等误剥 / 漏剥边界。
2. **视图模型层（新增 `src/shared/shellCardCommand.ts`）**：零环叶模块导出 `resolveShellCardCommand(msg, cmd, cwd, showRaw)` → `{ rawCommand, hiddenCommand, canHideCd, displayedCommand, displayTitle }`；双端卡面标题、工具行、展开区共用这一份口径，**剪贴板复制恒用 `rawCommand`**，隐藏只作用于展示。
3. **交互层（双端 `ShellCard`）**：`Command` 微标头旁新增 `查看原文` / `隐藏 cd` 微开关（`data-shell-toggle-raw-cmd` 测试锚点；桌面提示走 `Tip` + `shellCdHiddenTip`），`canHideCd` 为假时不渲染开关；移动端同构。
4. **标题单点清洗（`src/shared/ompTool.ts` / `src/shared/turnFoldLabels.ts` / `src/main/engine/lifecycle/toolCardController.ts`）**：`resolveDirectToolLabel` 收为唯一清洗出口并新增 `singleLine` / `pathMode` 选项（`toolLabel` 统一 `singleLine: true` + `pathMode: 'strict'`）；`ToolCardController` 在同步 emit 前单点清洗标题并避免重复清洗。
5. **各引擎收口**：OMP `bash` 无 intent 时回退命令标题并阻断 stdout 首行覆写标题；OpenCode `input.command` 改写入 `content.command` 且 execute 类标题源优先取 command（避免误洗人写的 `description`）；Antigravity 后台命令追踪器支持可选 `getCwd`。
6. **移动端 cwd 来源**：新增 `mobile/src/hooks/useSessionCwd.ts` 并让 `raceMessages` RPC 随消息下发会话 cwd，赛马泳道 / SideChat / 主对话共用同一来源，不再因缺 cwd 而无法判定。

### 7.4 关键文件

- `src/shared/shellCommand.ts`（`ShellPathMode` / `stripExactLeadingCd`）
- `src/shared/shellCardCommand.ts`（双端同源视图模型）
- `src/shared/ompTool.ts`、`src/shared/turnFoldLabels.ts`（标题单点清洗出口与 `pathMode`）
- `src/main/engine/lifecycle/toolCardController.ts`（主进程标题单点清洗）
- `src/renderer/src/components/stream/leaves/ShellCard.tsx`、`mobile/src/components/activityLeaves.tsx`（双端命令卡与开关）
- `mobile/src/hooks/useSessionCwd.ts`、`src/main/remote/rpcRaceHandlers.ts`、`src/shared/remote.ts`（移动端 cwd 透传）
- `src/shared/shellCommand.test.ts`、`src/shared/shellCardCommand.test.ts`、`src/renderer/src/components/MessageItem.shellCard.test.tsx`、`mobile/src/components/TurnParts.shellCard.test.tsx`（契约 902 锚点）

### 7.5 验证

- 定向 `npx vitest run src/shared/shellCardCommand.test.ts src/shared/shellCommand.test.ts src/renderer/src/components/MessageItem.shellCard.test.tsx mobile/src/components/TurnParts.shellCard.test.tsx` → **4 文件 / 52 例全绿**（严格等价正反例、`ToolRow` ≡ `displayTitle` ≡ `displayedCommand` 一致性、双端开关显隐、复制取原文）。
- 上游升级引起的 omp / opencode 期望快照与 `scripts/engine-certification-ledger.json` 已按契约 543 同批复核刷新；按契约 417 **未跑全量**。
- **待用户实测**：桌面与手机各跑一次带 `cd <项目目录> && …` 的 shell 命令，卡面标题与工具行只显示核心命令、展开区 Command 首行不再被 `cd` 占满；点「查看原文」可切回全量命令行，且复制得到的始终是原文。

### 7.6 行为口诀

**「三步同判据：标题、工具行、展开区；隐藏只减展示，复制永远原文；`canHideCd` 为假就干脆不出现开关」**。

