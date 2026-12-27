# 4.419 双端代码编辑器护眼语法配色与交互叠加层重构

> 关联契约：887（双端编辑器语法高亮中性主墨留白、容器标签前置与 CodeMirror 防泄露契约）、648（白色肤高亮去黄）、64（代码块折叠高度与剩余行数对账）、833（Markdown 代码块语法高亮共享内核）。代码提交 `4acaa4b34`（首轮配色） / `7efa9ca7c`（残留收口 §4–§6）。

## 背景与判据

用户反馈文件编辑器「蓝色太多太亮」（暗色下 `import { ... }` 与变量声明几乎整屏亮蓝），随后又反馈浅色模式下文件编辑器「配色太浅」，并以同级目录 VS Code 源码主题（`theme-defaults/themes/` 下的 `dark_vs.json` / `dark_plus.json` / `dark_modern.json` / `2026-dark.json` / `light_vs.json` / `light_plus.json` / `light_modern.json`）及 VS Code 浅色截图作为参考。

核查定位到两类根因：

1. **暗色大面积误染高饱和蓝**：旧版 `CM_HIGHLIGHT` 把 `tags.definition(tags.variableName)` 与 `tags.name` 归入 `--code-title`（`#66b3ff`，HSL 饱和度 100%、CIELAB `C*≈44.8`），导致 `import` 符号、`let/const` 变量与形参整屏发蓝；普通变量又被归入偏红的 `--code-attr`，缺乏主墨留白。
2. **浅色低对比浅绿/浅橙 + 中文注释斜体发虚**：浅色档 `--code-string` 为 `#2e9e63`（暖底 `#fcfbfa` 对比度仅 **3.28:1**）、`--code-number` 为 `#b76b01`（**3.97:1**）、对象属性 `#c5493f` 偏粉红；同时注释走 `var(--ink-faint)` 且 `font-style: italic`，中文合成斜体笔画发虚、在开头长注释块密集区域尤其显浅。
3. **CodeMirror 6 级联与 DOM 层级隐患**：`.cm-matchingBracket` 仅写单类选择器，特异性 `(0,2,0)` 低于 `@codemirror/language` 内置 `baseTheme` 的 `&.cm-focused .cm-matchingBracket` `(0,3,0)`（聚焦态漏出原生青绿底 `#328c8252`）；`theme="none"` 使 CodeMirror 始终挂 `&light` baseTheme 类，`.cm-button` 残留浅灰渐变 `background-image`、`.cm-panels` 残留 `color: black`；容器继承标签（`quote` / `heading` / `link` / `content` / `special(string)`）若排在叶子之后会把 Markdown 列表/引用/链接及 JS 模板插值内部 token 覆写洗白；桌面只读预览 `.pv-find-match` 与 `.hljs-code` 缺少 CSS 规则，导致预览搜索高亮退回浏览器荧光黄默认样式。

判据：**代码编辑器配色与交互可读性设计收口（功能优化 + 预览/编辑多端一致性设计遗漏补齐）**。

## 关键实现

### 1. 双端同源 10-token 语法色板（契约 887）

桌面 `src/renderer/src/styles/index.css`（`:root` 暖浅 / `[data-mode='white']` 纯白 / `[data-mode='dark']` 暗色）与移动端 `mobile/src/styles/index.css`（`:root` / `[data-mode='light']` / `[data-mode='dark']`）统一扩展为 10 个语法/行号 token，并新增 6 个 `--code-diff-*` 成对 token：

| Token | 暗色「黑金羊皮纸」 | 浅色「宣纸墨韵」 | 语义 |
|---|---|---|---|
| `--code-comment` | `#84a176`（苔绿，正体） | `#5b6645`（橄榄苔绿，正体，对比度 **5.92:1**） | 注释与引用正文（去除斜体） |
| `--code-keyword` | `#879ccb`（低饱和板蓝，`C*≈26.8`） | `#3c4d8f`（石板靛蓝） | 声明关键字、修饰符、布尔/空值、`this` |
| `--code-control` | `#c48faf`（柔雾梅紫，仅桌面 CM6） | `#8c3d79`（柔雾梅紫，仅桌面 CM6） | `import`/`export`/`from`/`return`/`if`/`for`/`await` 等控制流与模块关键字 |
| `--code-title` | `#dbc38a`（香槟金） | `#825712`（古铜金） | 函数声明/调用、宏、转义符、标题、CSS 选择器 |
| `--code-type` | `#6cbda5`（青瓷） | `#166b6b`（深青瓷） | 类型、类、标签名、注解、链接文本 |
| `--code-string` | `#ce9d82`（暖陶土） | `#a34527`（深陶土，对比度 **5.91:1**，替换原 `3.28:1` 浅绿） | 字符串、属性值、正则、Markdown 行内代码 |
| `--code-number` | `#b9ce9f`（淡苔绿） | `#236f38`（松绿，对比度 **5.97:1**，替换原 `3.97:1` 浅橙） | 数字、单位、颜色字面量、常量 |
| `--code-attr` | `#8fbcd4`（雾天青） | `#0f5f87`（深天青，对比度 **6.76:1**） | JSON 键、对象属性、HTML/JSX 属性名 |
| `--code-punct` | `#9e9990`（暖石灰） | `#66625a`（暖石炭，纯白 `#5f6770`、移动浅 `#5b636e`） | 括号、分隔符、标点；运算符用 `--ink-soft` |
| `--code-gutter` | `#7c7870` | `#8a867e`（纯白 `#7f8792`、移动浅 `#728094`） | 非活跃行号与各皮肤行号列，稳定落在约 `3.51–3.99:1` 柔和退阶 |

- **中性主墨留白**：`tags.variableName` / `tags.definition(tags.variableName)` 与普通导入绑定统一映射到 `var(--ink)`（约 60% 视觉留白），不再误染亮蓝；不显式声明 `tags.content` 的 `color`，由编辑器根节点继承 `--ink`。
- **全皮肤 WCAG AA 与色差保障**：全部 5 套皮肤的 9 个语法 token 在基准底、活跃行（`--code-active-line`）、选区（`--code-selection-bg`）、搜索命中（`--code-match-*`）、`::selection`（`@bg` 与 `@panel`）及 diff 行底上均满足 **WCAG AA ≥ 4.5:1**；成对最小 CIEDE2000 色差 `ΔE00 ≥ 12.6`（浅色）/ `≥ 13.17`（暗色），暗色全档色度 `C* ≤ 32`（实际最高 `31.77`）。
- **注释去斜体**：双端 `.hljs-comment` / `.hljs-quote` 与 `CM_HIGHLIGHT` 均去掉 `font-style: italic`（并在测试中同时禁止 `italic` / `oblique`），保障中文长注释清晰不发虚。

### 2. `CM_HIGHLIGHT` 声明顺序与 `CM_THEME` 特异性收口

位于 `src/renderer/src/components/workspace/filePreviewCodeMirror.ts`：

- **容器标签前置**：`tags.quote`、`tags.heading`、`tags.link`、`tags.meta`、`tags.special(tags.string)` 放在数组最顶部，让内部叶子标签覆盖它们；`underline` 仅挂在 `tags.url` 上；`tags.contentSeparator` 归入 `--code-punct`。
- **交互叠加与特异性**：
  - 括号配对使用 `'&.cm-focused .cm-matchingBracket, .cm-matchingBracket'`（特异性 `(0,3,0)`）压过 `baseTheme`，`.cm-nonmatchingBracket` 同步用透明底 + `var(--err)` 轮廓覆盖；
  - 当前搜索命中使用 `.cm-searchMatch.cm-searchMatch-selected` 且强于普通 `.cm-searchMatch`；`.cm-searchMatch .cm-selectionMatch` 显式清 `background-color: transparent; outline: none` 消除双 `1px` 轮廓叠加，`.cm-searchMatch-selected .cm-selected-mark` 清除选区底防止双重叠亮；括号匹配背景设为 `transparent`（靠清晰轮廓标识，不压暗选区上的语法色）；
  - `.cm-panels` 显式设 `color: var(--ink)` 与 `border: 'none'`；`.cm-button` / `:hover` / `:active` 显式 `backgroundImage: 'none'`，底色混色限制在 `8%` 保证三肤均 ≥ 4.5:1；
  - 10–11px 可读 UI 文本（`.cm-completionDetail`、`.cm-foldPlaceholder`、`.pv-fold-pill`、`.cm-vsf-toggle`、`.cm-vsf-count`、`EditorStatusBar`）统一使用 `--ink-soft`（三肤 ≥ 4.58:1），不把行号色 `--code-gutter` 用于正文文本；
  - `.cm-foldSlot` 与 `.cm-foldMarker` 宽度设为 **`14px`**（与预览态 `w-3.5` 对齐，消除编辑↔预览切换行号宽度抖动）；`.cm-foldMarker` 不显式设 `color`，常规行继承 `.cm-gutters` 的 `--code-gutter`、活跃行继承 `.cm-activeLineGutter` 的 `--ink`。
- **纯白肤去黄（契约 648）**：`[data-mode='white']` 下 `--code-selection-bg`、`--code-match-*`、`--code-bracket-*`、`--code-ui-accent*` 与 `--selection-bg` 全部改走低饱和冷蓝/冷灰（`--info` 系），`.cm-tooltip-autocomplete ul li[aria-selected]` 使用 `var(--code-ui-accent-soft)` 而非暖米色 `--accent-soft`。

### 3. 跨代码展示面一致性

- **编辑 ↔ 只读预览同源**：预览态 `.pv-find-match` / `.pv-find-match-current` 补齐 CSS 规则并消费 `--code-match-*` / `--code-match-current-*`（替换原 UA 荧光黄）；桌面 `NumberedSource`（`FilePreviewPanels.tsx`）与 `DiffView.tsx` 行号消费 `var(--code-gutter)`；Sticky Bar 文字提为 `text-ink-soft`（纯白肤从 `3.04:1` 升至 `6.11:1`），并修正 `FilePreview.tsx` 中 Sticky Bar `<Tip key={s.ln}>` 的 key 位置。
- **`.hljs-*` 规则双端 1:1 同步**：
  - 补齐 `.hljs-code`（Markdown 代码）、`.hljs-char.escape_`（转义符，走 `--code-title`）、`.hljs-meta-keyword`、`.hljs-operator`（`--ink-soft`）等；
  - `.hljs-section` 与 `--code-title` 加粗对齐，`.hljs-link` 走 `--code-type` 加下划线，`.hljs-title.class_` / `.hljs-type` / `.hljs-built_in` / `.hljs-name` 走 `--code-type`，CSS `selector-*` 统一走 `--code-title`；
  - `.hljs-addition` / `.hljs-deletion` 与 `.md-diff-add` / `.md-diff-del` / `.md-diff-hunk` 改消费 `--code-diff-*`（五肤对比度 `5.44–6.47:1`），保留 `display: inline` 严守契约 64。
- **移动端**：补齐 `::selection { background: var(--selection-bg) }`；`CodeViewer`（`.pv-gutter`）、`CodeEditor` 的 `Gutter` 与 `ChangeDiffView` 行号改用 `var(--code-gutter)`。

### 4. `&light` baseTheme 残留面补全与不配对括号轮廓（2026-12-26，`7efa9ca7c`）

`theme="none"` 只表示不加载官方亮/暗主题，CodeMirror 仍会挂 `&light` baseTheme 类。首轮已覆盖 `.cm-panels` / `.cm-button` / `.cm-tooltip-section`，逐面复查仍查到四处露原生浅色，均在 `filePreviewCodeMirror.ts` 的 `CM_THEME` 内补齐：

- `.cm-tooltip-autocomplete-disabled ul li[aria-selected]`：禁用态补全选中项原生为浅蓝底 + 深字，改 `background: var(--bg-hover)` + `color: var(--ink-soft)`（与可用态 `--code-ui-accent-soft` 区分但不刺眼）；
- `.cm-snippetField`：snippet 占位域原生浅黄底，改 `color-mix(in srgb, var(--code-ui-accent) 16%, transparent)`；
- 补全弹层箭头：`.cm-tooltip-above .cm-tooltip-arrow:before/:after` 与 `.cm-tooltip-below ...` 四个伪元素分别吃 `var(--line)` 与 `var(--bg-input)`，消除亮色白边三角；
- `.cm-nonmatchingBracket`：`outline` 由 `color-mix(in srgb, var(--err) 72%, transparent)` 收紧为 `1px solid var(--err)` —— 半透明轮廓压在深底上对比不足、三肤实测发灰，实色与 `.cm-specialChar` 同源。

配套测试断言由 `toContain('var(--err)')` 收紧为全等 `1px solid var(--err)`，并对上述四组规则逐项钉死声明值。

### 5. 双端 Diff 增删行色改不透明 token（2026-12-26，`7efa9ca7c`）

桌面 `DiffView.tsx`（`DiffRow` / `DiffPaneRow`）与移动端 `ChangeDiffView.tsx` 此前用 `bg-ok/10`、`bg-err/10` 和 `color-mix(--ok|--err 10%, transparent)` 当行底，行号列再叠一层绝对定位半透明色片当 gutter 背景 —— 横向滚动时代码字符会从半透明 sticky gutter 底下透出，`+` / `-` 符号前景对比也不足。现统一改为消费不透明 `--code-diff-add-bg` / `--code-diff-del-bg` 与 `--code-diff-add-fg` / `--code-diff-del-fg`（五套皮肤对比度 `5.44–6.47:1`），sticky gutter 直接吃同一行色（去掉叠片），与 `.md-diff-*`、`.hljs-addition` / `.hljs-deletion` 完全同源。

### 6. HTML 预览跟随 `<html data-mode>` 动态切换（2026-12-26，`7efa9ca7c`）

`MdHtmlPreview` 的已发布 iframe 只在文本 / 允许外部资源变化时重发请求，切主题后卡内仍停在旧配色（手机端与 MdMermaid 早已跟随）。新增 `MutationObserver` 观察 `document.documentElement` 的 `data-mode`，以 `mode|--bg|--ink` 组合键做去抖（`lastThemeKeyRef`）：仅组合键真实变化、面板可见、未被安全策略拦截且已发布过时才经 `publishRef` 重发，切主题零重建 iframe。

## 回归锚点

- `src/renderer/src/styles/themeTokens.test.ts`：
  - 校验双端 5 套皮肤全部 10 个 `--code-*` token、桌面 13 个编辑器叠加 token 及 6 个 `--code-diff-*` token 完备；
  - 校验所有语法 token 在基准面、`--code-active-line`、`--code-selection-bg`、`--code-match-*`、`::selection`（含 `--bg-panel` 合成色）、diff 底与 `selectionMatch@activeLine` 上 ≥ 4.5:1，暗色色度 `C* ≤ 32`，成对 `ΔE00` 下限，以及选区与搜索命中的色相分离；
  - 词法级 CSS 解析（`stripCssComments` 跳过字符串内注释符、支持递归 `@layer`/`@media`/`@supports`）比对桌面与移动端全部 `.hljs*` 规则（含作用域覆写与末尾胜出级联）零漂移，并检查 `.hljs-comment` 禁斜体及契约 648 纯白肤去黄。
- `src/renderer/src/components/workspace/filePreviewCodeMirror.highlight.test.ts`（新增）：
  - 通过 `@codemirror/language-data` 加载 JS/TS/TSX/JSON/Markdown/CSS/HTML/Python/Rust/YAML/C++/SQL/Go/Shell 共 14 门真实 Lezer 解析器与 `markdown({ codeLanguages: languages })` 嵌套代码块解析，走 `highlightTree` 真实管线并按末尾胜出 CSS 级联合并声明；
  - 校验变量声明与引用回归 `--ink`、函数调用走 `--code-title`、控制流/声明分层、模板插值与 Markdown 列表/引用/链接内部不被祖先容器标签遮蔽、注释正体；
  - 精确匹配 `CM_THEME` 选择器声明，校验括号匹配特异性、双 outline/双选区清理、`&light` `background-image` 防泄露、`.cm-foldSlot` 14px 与折叠/补全文本色；2026-12-26 补钉禁用态补全选中项、`.cm-snippetField`、补全弹层上下箭头四伪元素与非配对括号实色轮廓。
- `src/renderer/src/components/MdHtmlPreview.test.tsx`（2026-12-26 补）：断言切 `<html data-mode>` 后按新主题自动重发一次（`theme.mode` 同步）、同值重复写不重复发布。
- 周边组件回归：`FilePreview.selection.test.ts`、`FilePreview.toolbarAndDiffOverview.test.tsx`、`FilePreviewPanels.mdHtml.test.tsx`、移动端 `CodeViewer.test.tsx` / `CodeEditor.test.tsx` / `FilePreviewView.mdHtml.test.tsx`。

## 验证与待用户实测

- **自动验证（按契约 417 未跑全量）**：上述定向 Vitest 8 个文件 **64 个用例全部通过**；`oxlint` 改动 TS/TSX 文件 0 warnings / 0 errors；`typecheck:mobile`、`typecheck:tests`、`hooks-guard`、`ui-guard`、`check-reuse`、`z-layer-guard` 全部通过；`agents-md check` 与 `contract-verify` 通过。全量 `typecheck:node` / `tsc web` 在验证时仅因并发会话在途文件（如 `webBounds.test.ts` 等）报错，与本改动无关。
- **多轮对抗复审**：开发过程中经过 5 轮「双路独立只读子代理对抗审核 → 核实修复」闭环，最终两路复审均收敛为 `VERDICT: ZERO P0 / ZERO P1`。
- **2026-12-26 残留收口复测（按契约 417 未跑全量）**：`filePreviewCodeMirror.highlight.test.ts` / `themeTokens.test.ts` / `MdHtmlPreview.test.tsx` 定向全绿；其中 `themeTokens.test.ts` 的 CSS 解析器本轮补了 `!important` 优先级与「目标类必须落在最右复合选择器」两条口径（防 `@layer` / 后代规则污染基态断言），并把 `.cm-button:hover/:active` 的 accent 混色占比从 `filePreviewCodeMirror.ts` 源码正则取出参与对比度计算，防占比被改大而断言假绿。
- **视觉离线渲染**：已用 headless Chrome 渲染暗色/暖浅/纯白 JS、JSON、Markdown 与 diff 叠加预览图，并与 `HEAD` 旧代码及 VS Code Light+ 对照核查对比度。
- **待用户实测**（未在实时 Electron 客户端窗口真机截图验收）：
  1. 桌面三肤打开 `init-resource-permission.js` 与长中文注释块文件（如 `第一期完整问答示例.js`），确认普通变量/导入名不再整屏亮蓝、注释正体苔绿清晰、字符串与数字对比足够；
  2. 聚焦编辑器检查括号匹配无青绿底/双框，拖选与 `Ctrl+F` 切换命中确认选区与搜索色区分明确、当前命中突出；
  3. 纯白肤检查自动补全选中项、查找切换钮与选区/搜索高亮均为冷蓝无黄框；切换预览/编辑模式确认行号列宽度与色阶无跳变；
  4. 移动端浅色/暗色检查 `CodeViewer` / `CodeEditor` / `ChangeDiffView` 行号、diff 行与长按选区颜色。
